/** Runs in the real shell module graph in both Chromium and the queued phone check. */
export async function launcherSearchCheck() {
  const s = await importShim('./state.ts');
  const search = await importShim('./search.ts');
  const screens = await importShim('./screens.ts');
  const old = { query: s.query.value, drawer: s.drawer.value, screens: screens.screens.value, target: screens.screenTarget.value };
  const wait = async (f) => { for (let i = 0; i < 60; i++) { if (f()) return; await new Promise(r => setTimeout(r, 50)); } throw Error('search timed out'); };
  const failures = [];
  let off;
  try {
    s.drawer.value = 1;
    await checkAppIcons(s, search, wait);
    s.query.value = 'dock position';
    await wait(() => search.searchResults.value.filter(r => r.source === 'Settings').length === 3);
    await wait(() => document.querySelectorAll('[data-search-result^="settings:style:"]').length === 3);
    document.querySelector('[data-search-result="settings:style:desktop dock position"]').click();
    await wait(() => document.activeElement?.dataset.setting === 'desktop dock position');
    failures.push(...highlightFailures(document.activeElement));
    const box = document.activeElement.getBoundingClientRect();
    if (box.top < 0 || box.bottom > innerHeight) failures.push('setting opened outside viewport');
    if (s.drawer.value !== 0 || screens.screens.value.at(-1) !== 'style') failures.push('setting did not open');
    await checkDockTargets(search, screens);
    await checkGestureTargets(screens);
    await checkNativeSettings(s, search, wait);
    await checkUnmatchedChat(s, search, wait);
    screens.closeScreens();
    let opened = false;
    off = search.registerSearchProvider({ id: 'search-test', async search(q) {
      await new Promise(r => setTimeout(r, q === 'oldresult' ? 350 : 20));
      return [{ id: q, label: q, source: 'Test app', open() { opened = true; } }];
    }});
    s.query.value = 'oldresult';
    await new Promise(r => setTimeout(r, 150));
    s.query.value = 'newresult';
    await wait(() => search.searchResults.value.some(r => r.id === 'newresult'));
    await new Promise(r => setTimeout(r, 400));
    if (!hasCurrentResult(search.searchResults.value)) failures.push('stale result replaced new query');
    search.openSearchResult(search.searchResults.value.find(r => r.id === 'newresult'));
    if (!opened) failures.push('provider destination did not open');
    off(); off = null;
    s.query.value = 'dock position'; s.drawer.value = 1;
    await wait(() => search.searchResults.value.some(r => r.source === 'Settings'));
    const best = search.searchResults.value[0];
    document.querySelector('.home > .bar').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    if (screens.screenTarget.value !== best.label) failures.push('Enter did not open best setting');
  } catch (e) { failures.push(String(e)); }
  finally { off?.(); screens.screens.value = old.screens; screens.screenTarget.value = old.target; s.query.value = old.query; s.drawer.value = old.drawer; }
  return failures;
}

function hasCurrentResult(results) {
  return results.some(r => r.id === "newresult") && !results.some(r => r.id === "oldresult");
}

async function checkDockTargets(search, screens) {
  for (const entry of search.settingDestinations.filter(s => s.label.includes('dock position'))) {
    screens.openScreen(entry.screen, entry.target);
    await waitForSetting(entry.target);
  }
}

async function waitForSetting(target) {
  for (let i = 0; i < 60; i++) {
    if (document.activeElement?.dataset.setting === target) return;
    await new Promise(r => setTimeout(r, 50));
  }
  throw Error(`missing setting target: ${target}`);
}

async function checkNativeSettings(state, search, wait) {
  const { powos } = await importShim('./bridge.ts');
  const pages = await powos.qs.destinations?.().catch(() => []) ?? [];
  for (const page of pages.filter(p => ['VPN', 'Wi-Fi', 'Bluetooth', 'Accessibility', 'Screen refresh rate'].includes(p.label))) {
    state.query.value = page.label === 'Wi-Fi' ? 'wifi' : page.label;
    await wait(() => search.searchResults.value.some(r => r.id === `android-settings:${page.id}`));
  }
}

async function checkGestureTargets(screens) {
  for (const side of ['left', 'right']) {
    screens.openScreen('gestures', `${side} edge/handle`);
    for (let i = 0; i < 60; i++) {
      const active = document.activeElement;
      if (active?.dataset.setting === 'handle' && active.closest('section')?.dataset.setting === `${side} edge`) break;
      if (i === 59) throw Error(`wrong ${side} gesture search target`);
      await new Promise(r => setTimeout(r, 50));
    }
  }
}

function highlightFailures(element) {
  return element.dataset.searchHighlight === 'true' ? [] : ['setting opened without highlight'];
}

async function checkUnmatchedChat(state, search, wait) {
  state.query.value = '__powos_unmatched_chat_814765';
  await wait(() => !search.searchPending.value && search.searchResults.value.length === 0);
  state.query.value = 'search android settings';
  await wait(() => !search.searchPending.value);
  if (search.searchResults.value.some(r => r.id === 'android-settings:settings-search')) throw Error('generic settings action stole chat input');
}

/**
 * Typing in the launcher's chat (the user, 2026-10-28 17:05 and 19:53: "launcher chat refreshes every keypress"): in a
 * chat the pill is the next message, never a search. Five keys must run no search, flip no searchPending, replace no
 * node of the drawer or the chat, re-render none of its messages and leave its scroll where it was. Returns
 * [failures, counts].
 */
export async function launcherChatTypingCheck() {
  const s = await importShim('./state.ts');
  const search = await importShim('./search.ts');
  const { effect } = await importShim('@preact/signals');
  const frame = () => new Promise(r => requestAnimationFrame(() => setTimeout(r, 0)));
  const wait = async (f) => { for (let i = 0; i < 60; i++) { if (f()) return; await new Promise(r => setTimeout(r, 50)); } throw Error('chat typing: timed out'); };
  const counts = { searches: 0, pendingFlips: 0, drawerReplaced: 0, chatReplaced: 0, messagesChanged: 0, scrollMoved: 0 };
  const off = search.registerSearchProvider({ id: 'chat-typing-probe', search() { counts.searches++; return []; } });
  let stop = () => {};
  const observers = [];
  try {
    s.query.value = '';
    s.drawer.value = 1;
    s.ask('hi');
    // The mock's turn (bridge.ts ai.send) streams for ~1 s and its events replace the chat: the keys come after it.
    await wait(() => s.chat.value.items.some(i => i.kind === 'assistant') && !s.chat.value.busy);
    // A history longer than the panel, so its scroll can be checked.
    const said = Array.from({ length: 30 }, (_, i) => ({ kind: 'user', text: `line ${i} of an earlier chat` }));
    s.chat.value = { ...s.chat.value, busy: false, items: said };
    await wait(() => s.chatting.value && document.querySelector('.drawer .chat'));
    await frame(); await frame();
    const drawer = document.querySelector('.drawer');
    const chat = drawer.querySelector('.chat');
    chat.scrollTop = Math.max(0, Math.floor((chat.scrollHeight - chat.clientHeight) / 2));
    const top = chat.scrollTop;
    let pending = search.searchPending.value;
    stop = effect(() => { const p = search.searchPending.value; if (p !== pending) { counts.pendingFlips++; pending = p; } });
    const drawerKids = [...drawer.children];
    observers.push(watchChat(drawer, chat, counts));
    for (const ch of 'hello') {
      s.query.value += ch;
      await new Promise(r => setTimeout(r, 160)); // past search.ts's 100 ms debounce, as a typist's keys are
      if (chat.scrollTop !== top) counts.scrollMoved++;
    }
    await frame();
    if (drawer.querySelector('.chat') !== chat) counts.chatReplaced++;
    if (drawerKids.some(n => !n.isConnected)) counts.drawerReplaced++;
  } finally {
    observers.forEach(o => o.disconnect());
    stop(); off();
    s.query.value = '';
    s.closeDrawer();
  }
  const failures = chatTypingFailures(counts);
  failures.push(...await noMatchTypingFailures(s, search, wait, counts));
  return [failures, counts];
}

/**
 * A new chat message (not yet `chatting`; the user, 2026-10-29: "im typing in the launcherchat and it triggers a search
 * even after no search results"): once the text found nothing, more letters - even an app's name, which the probe here
 * would match - neither search nor show results, nor does deleting letters; the "↵ ask" line still shows the text;
 * an emptied pill searches again from scratch.
 */
async function noMatchTypingFailures(s, search, wait, counts) {
  const app = s.apps.value[0]?.label ?? 'Settings';
  const probe = { searches: 0, shown: 0 };
  const off = search.registerSearchProvider({ id: 'chat-nomatch-probe', search(text) {
    probe.searches++;
    return text.toLocaleLowerCase().includes(app.toLocaleLowerCase()) ? [{ id: `probe:${text}`, label: text, source: 'Probe', open() {} }] : [];
  } });
  const key = async (ch) => {
    s.query.value += ch;
    await new Promise(r => setTimeout(r, 160)); // past search.ts's 100 ms debounce
    probe.shown += search.searchResults.value.length || document.querySelectorAll('[data-search-result]').length ? 1 : 0;
  };
  try {
    s.closeDrawer();
    s.drawer.value = 1;
    for (const ch of 'zqxw') await key(ch);
    await wait(() => !search.searchPending.value);
    const chattingAlready = s.chatting.value;
    Object.assign(probe, { searches: 0, shown: 0 });
    for (const ch of ` open ${app}`) await key(ch);
    Object.assign(counts, { noMatchSearches: probe.searches, noMatchShown: probe.shown });
    await new Promise(r => requestAnimationFrame(() => setTimeout(r, 0)));
    const asked = document.querySelector('.msg.ask')?.textContent.includes(app);
    // Deleting back past the text that found nothing searches again (the user, 2026-10-29: "if I delete so that it
    // should have results it still shows the chat").
    const head = app.slice(0, 3).toLowerCase();
    s.query.value = '';
    for (const ch of `${head}zq`) await key(ch);
    await wait(() => !search.searchPending.value);
    const noneFound = !search.searchResults.value.length;
    s.query.value = head;
    await wait(() => !search.searchPending.value);
    const backToResults = search.searchResults.value.length > 0;
    const afterDelete = probe.searches;
    s.query.value = '';
    await key('z');
    await wait(() => !search.searchPending.value);
    return [
      [chattingAlready, 'chatting was already set, the case is not tested'],
      [noneFound && !backToResults, `deleting "${head}zq" back to "${head}" kept the chat, no results`],
      [probe.searches === afterDelete, 'an emptied pill did not search again'],
      [counts.noMatchSearches, `${counts.noMatchSearches} searches after the text found nothing`],
      [counts.noMatchShown, `results shown on ${counts.noMatchShown} keys after the text found nothing`],
      [!asked, 'no "↵ ask" line for the text'],
    ].filter(([bad]) => bad).map(([, m]) => `no-match typing: ${m}`);
  } finally {
    off();
    s.closeDrawer();
  }
}

/** Counts, into [counts], the drawer's children replaced and every change inside the chat but its "↵ ask" line. */
function watchChat(drawer, chat, counts) {
  const inHint = (n) => !!(n.nodeType === 1 ? n : n.parentElement)?.closest?.('.msg.ask');
  const hintOnly = (r) => [...r.addedNodes, ...r.removedNodes].every(inHint) && (r.addedNodes.length + r.removedNodes.length > 0 || inHint(r.target));
  const mo = new MutationObserver((recs) => {
    for (const r of recs) {
      if (r.target === drawer && r.type === 'childList') counts.drawerReplaced += r.removedNodes.length;
      else if (!hintOnly(r)) counts.messagesChanged++;
    }
  });
  mo.observe(drawer, { childList: true });
  mo.observe(chat, { childList: true, subtree: true, characterData: true, attributes: true });
  return mo;
}

function chatTypingFailures(counts) {
  const said = [
    [counts.searches, `typing ran ${counts.searches} searches`],
    [counts.pendingFlips, `typing flipped searchPending ${counts.pendingFlips} times`],
    [counts.drawerReplaced || counts.chatReplaced, `typing replaced the drawer's nodes ${counts.drawerReplaced}x, the chat ${counts.chatReplaced}x`],
    [counts.messagesChanged, `typing re-rendered the messages (${counts.messagesChanged} DOM changes)`],
    [counts.scrollMoved, `typing moved the chat's scroll on ${counts.scrollMoved} of 5 keys`],
  ];
  return said.filter(([n]) => n).map(([, m]) => `launcher chat: ${m}`);
}

async function checkAppIcons(state, search, wait) {
  const apps = state.apps.value.filter(a => a.icon);
  if (!apps.length) throw Error('no apps to verify search icons');
  for (const kind of new Set(apps.map(a => a.kind))) {
    const app = apps.find(a => a.kind === kind);
    state.query.value = app.label;
    await wait(() => search.searchResults.value.some(r => r.id === `app:${app.key}`));
    const result = search.searchResults.value.find(r => r.id === `app:${app.key}`);
    if (result.icon !== app.icon) throw Error(`${kind} search lost the app icon`);
    await wait(() => [...document.querySelectorAll('[data-search-result]')].some(row => {
      const img = row.querySelector('.app-icon img');
      return row.dataset.searchResult === result.id && img?.complete && img.naturalWidth > 0;
    }));
  }
}

/**
 * E2E 194: the launcher's search finds the drawer's Linux apps (Kate first for "kate"; an Android app still found by
 * its name), and orders by the launcher's alignment - bottom: the best match nearest the bar (the app tiles last, under
 * the settings/action cards, the best card lowest); top: the apps first. Each app result is a
 * [data-search-result="app:<key>"] button - the e2e journeys' probe (e2e-lib.sh searchresult).
 */
export async function launcherSearchOrderCheck() {
  const s = await importShim('./state.ts');
  const search = await importShim('./search.ts');
  const align = await importShim('./ui/align.ts');
  const old = { query: s.query.value, drawer: s.drawer.value, align: align.alignTry.value };
  const off = search.registerSearchProvider({ id: 'order-test', search: (q) => q === 'kate' ? ['a', 'b'].map((g) => (
    { id: `order-test:${g}`, label: `kate card ${g}`, source: 'Test', group: { id: `order-${g}`, label: `Order ${g}` }, open() {} })) : [] });
  const failures = [];
  try {
    const kate = s.apps.value.find(a => a.kind === 'linux' && a.label === 'Kate');
    const android = s.apps.value.find(a => a.kind === 'android' && /^[a-z]{4,}$/i.test(a.label));
    if (!kate || !android) return [`E2E194: mock apps lack Kate (linux) or an Android app (${!!kate}/${!!android})`];
    s.drawer.value = 1;
    for (const want of ['bottom', 'top']) failures.push(...await searchOrderFor(want, kate, { s, search, align, old }));
    s.query.value = android.label.toLowerCase();
    await waitFor(() => document.querySelector(appResult(android.key))).catch(() => failures.push(`E2E194: the Android app ${android.label} is not in the search results`));
  } catch (e) { failures.push(String(e)); }
  finally { off(); align.alignTry.value = old.align; s.query.value = old.query; s.drawer.value = old.drawer; }
  return failures;
}

const appResult = (key) => `.drawer-list.results [data-search-result="app:${key}"]`;
async function waitFor(f) {
  for (let i = 0; i < 60; i++) { if (f()) return; await new Promise(r => setTimeout(r, 50)); }
  throw Error('timed out');
}

/** Every finite animation under [el] finished (the arrivals start in the render's layout effect, so they're running). */
async function settled(el) {
  const finite = (el?.getAnimations({ subtree: true }) ?? []).filter(a => Number.isFinite(a.effect?.getComputedTiming().endTime));
  await Promise.all(finite.map(a => a.finished.catch(() => {})));
}

/** "kate" searched with the launcher aligned [want]: Kate the first app, and where it and the two cards sit. */
async function searchOrderFor(want, kate, { s, search, align, old }) {
  align.alignTry.value = { ...old.align, launcher: want };
  s.query.value = '';
  await new Promise(r => setTimeout(r, 50));
  s.query.value = 'kate';
  await waitFor(() => document.querySelector(appResult(kate.key)) && document.querySelectorAll('.drawer-list.results [data-search-group^="order-"]').length === 2)
    .catch(() => { throw Error(`E2E194 ${want}: no Kate and 2 cards for "kate"`); });
  // The rows slide in on the spring (notifmotion.ts arrive): measure where they settle, once their animations end.
  await settled(document.querySelector('.drawer-list.results'));
  const fails = [];
  const first = search.searchSections.value.apps[0];
  if (first?.id !== `app:${kate.key}`) fails.push(`E2E194 ${want}: the first app result for "kate" is ${first?.id}, not Kate`);
  return [...fails, ...orderFails(want, kate)];
}

/** Bottom: Kate under the best card, it under the next, the list at its foot; top: the other way round. */
function orderFails(want, kate) {
  const [tile, a, b] = [appResult(kate.key), '[data-search-group="order-a"]', '[data-search-group="order-b"]'].map(q => document.querySelector(q).getBoundingClientRect());
  const where = `Kate ${Math.round(tile.top)}, best card ${Math.round(a.top)}, next ${Math.round(b.top)}`;
  if (want === 'top') return tile.bottom <= a.top + 1 && a.bottom <= b.top + 1 ? [] : [`E2E194 top: not top-down (${where})`];
  const fails = tile.top >= a.bottom - 1 && a.top >= b.bottom - 1 ? [] : [`E2E194 bottom: not bottom-up - the best match must sit nearest the bar (${where})`];
  const list = document.querySelector('.drawer-list.results');
  if (list.scrollTop + list.clientHeight < list.scrollHeight - 2) fails.push('E2E194 bottom: the results did not open scrolled to their foot (the bar)');
  return fails;
}

/**
 * launcher-search-instant (the user, 12-09: "the launch search result for apps are really slow to show up ... if I
 * search wal then wallet should be the first bottom left ... all should show instantly"; then: "if I close the launcher
 * we should keep the results until a timeout"):
 *  - each keystroke's app tiles are in the DOM, visible (no arrival fade), by the end of the same task as the input
 *    event (timed: before any timer or frame callback), never behind the providers' debounce;
 *  - "wal": Wallet is the bottom-left tile (lowest row, leftmost cell), the next best to its right;
 *  - prefix beats word prefix beats substring (the mock's "te": Telegram, Terminal before Kate; "set": Settings first);
 *  - closed (a dismissal, a launch) and opened again within KEEP_SEARCH_MS: the same "wal" and tiles; past it: empty.
 */
export async function launcherSearchInstantCheck() {
  const s = await importShim('./state.ts');
  const search = await importShim('./search.ts');
  const align = await importShim('./ui/align.ts');
  const old = { query: s.query.value, drawer: s.drawer.value, align: align.alignTry.value };
  const wallet = s.apps.value.find((a) => a.label === 'Wallet');
  if (!wallet) return ['launcher-search-instant: the mock apps lack Wallet (bridge.ts mock names)'];
  const fails = [];
  try {
    align.alignTry.value = { ...old.align, launcher: 'bottom' };
    s.closeDrawer(true);
    s.drawer.value = 1;
    await new Promise((r) => setTimeout(r, 100));
    const field = document.querySelector('.bar textarea');
    if (!field) return ['launcher-search-instant: no bar field in the launcher'];
    for (const typed of ['w', 'wa', 'wal']) fails.push(...await typedInstantly(field, typed, search));
    fails.push(...walletBottomLeft(wallet));
    fails.push(...await gridFromFoot(s));
    fails.push(...await prefixFirst(s));
    fails.push(...await powosPagesFound(s));
    fails.push(...await keptOnReopen(s, wallet));
  } catch (e) { fails.push(`launcher-search-instant: ${e}`); }
  finally { align.alignTry.value = old.align; s.closeDrawer(true); s.query.value = old.query; s.drawer.value = old.drawer; }
  return fails;
}

const instantTiles = () => [...document.querySelectorAll('.drawer-list.results .scr-apps [data-search-result^="app:"]')];
const tileLabel = (el) => el?.querySelector('.scr-row-text')?.firstChild?.textContent;
const frame = () => new Promise((r) => requestAnimationFrame(() => r()));

/** [typed] into the overlay's own field, as a key does: every app tile there by the end of this task, none fading in. */
async function typedInstantly(field, typed, search) {
  const t0 = performance.now();
  field.value = typed;
  field.dispatchEvent(new Event('input', { bubbles: true }));
  // Preact flushes its render in a microtask: no timer, no frame in between.
  await Promise.resolve();
  await Promise.resolve();
  const ms = performance.now() - t0;
  const found = instantTiles();
  const want = search.searchSections.value.apps.length;
  const fails = [];
  if (!want || found.length !== want) fails.push(`launcher-search-instant: "${typed}" had ${found.length}/${want} app tiles right after the input event (${ms.toFixed(1)} ms; must render in the same task)`);
  const fading = found.filter((el) => el.getAnimations().some((a) => a.playState !== 'finished'));
  if (fading.length) fails.push(`launcher-search-instant: "${typed}": ${fading.length} app tiles animate in (they must show at once)`);
  return fails;
}

/** The tiles as read from the bar: bottom row first, each left to right ("label@x,y"). */
function readFromBar() {
  return instantTiles().map((el) => ({ el, r: el.getBoundingClientRect() }))
    .sort((a, b) => (Math.abs(a.r.top - b.r.top) > a.r.height / 2 ? b.r.top - a.r.top : a.r.left - b.r.left))
    .map((x) => `${tileLabel(x.el)}@${Math.round(x.r.left)},${Math.round(x.r.top)}`);
}

/** "wal": Wallet the first tile read from the bar - the bottom-left cell. */
function walletBottomLeft(wallet) {
  const read = readFromBar();
  return read[0]?.startsWith(`${wallet.label}@`) ? [] : [`launcher-search-instant: "wal" has ${read[0] ?? 'nothing'} bottom-left, not Wallet (${read.join(' ')})`];
}

/**
 * The rows fill from the foot (the user, 12-11: "they should start left and expand to the right starting from the
 * bottom with the 1st result. Moving right, thwn above it row 2"), read in DOM = rank order, N = the real
 * columns: result 1 bottom-left (no tile lower, none left of it), result 2 right of it on the same row, result N+1
 * directly above result 1, the top row the only partial one.
 */
async function gridFromFoot(s) {
  s.query.value = 's';
  await frame();
  const tiles = instantTiles();
  // The real columns: the tiles on result 1's row (the results wrap as a flex row, there is no grid template to read).
  const top = tiles[0]?.getBoundingClientRect().top;
  const cols = tiles.filter((el) => Math.abs(el.getBoundingClientRect().top - top) < 2).length;
  const fails = cols < 2 || tiles.length <= cols
    ? [`launcher-search-grid: "s" needs more than one row to check (${tiles.length} tiles, ${cols} columns)`]
    : [...gridOrderFails(tiles, cols), ...gridFitFails(tiles, cols)];
  s.query.value = 'wal';
  await frame();
  return fails;
}

/**
 * [tiles] laid out [cols] per row: as many per row as the home grid's columns (12-11 "WHY IS IT ONLY 3 IN WIDTH??": 76 px
 * cells fit 3 on the S25), and the best match seen whole above the pill (12-11: with no dock the drawer's window ran
 * 72 px under it).
 */
function gridFitFails(tiles, cols) {
  const grid = document.querySelector('.drawer-list.results .scr-apps');
  const want = Number(grid && getComputedStyle(grid).getPropertyValue('--scols')) || 0;
  const b1 = tiles[0].getBoundingClientRect(), bt = document.querySelector('.home > form.bar')?.getBoundingClientRect().top;
  return [
    want && cols !== want && `${cols} per row, not the home grid's ${want} columns`,
    bt !== undefined && b1.bottom > bt + 1 && `result 1 ends at ${Math.round(b1.bottom)}, under the search pill (top ${Math.round(bt)})`,
  ].filter(Boolean).map((f) => `launcher-search-grid: ${f}`);
}

/** [tiles] in DOM (rank) order on a grid of [cols] columns: the failures of the from-the-foot reading. */
function gridOrderFails(tiles, cols) {
  const r = tiles.map((el) => el.getBoundingClientRect());
  const where = tiles.map((el, i) => `${i + 1}:${tileLabel(el)}@${Math.round(r[i].left)},${Math.round(r[i].top)}`).join(' ');
  const same = (a, b) => Math.abs(a - b) < 2;
  const rows = new Set(r.map((x) => Math.round(x.top))).size;
  return [
    r.some((x) => x.top > r[0].top + 1 || x.left < r[0].left - 1) && 'result 1 is not the bottom-left tile',
    (!same(r[1].top, r[0].top) || r[1].left < r[0].right - 1) && 'result 2 is not right of result 1 on its row',
    (!same(r[cols].left, r[0].left) || r[cols].bottom > r[0].top + 1) && `result ${cols + 1} is not directly above result 1 (${cols} columns)`,
    rows !== Math.ceil(tiles.length / cols) && `${rows} rows for ${tiles.length} tiles in ${cols} columns`,
  ].filter(Boolean).map((f) => `launcher-search-grid: ${f} (${where})`);
}

/** The mock's "te": Telegram, Terminal (prefix) before Kate (substring); "set": Settings before System Settings (word prefix). */
async function prefixFirst(s) {
  const fails = [];
  for (const [typed, want] of [['te', ['Telegram', 'Terminal', 'Kate']], ['set', ['Settings', 'System Settings']]]) {
    s.query.value = typed;
    await frame();
    const got = readFromBar();
    const at = want.map((l) => got.findIndex((g) => g.startsWith(`${l}@`)));
    if (at.some((i, k) => i < 0 || (k && i < at[k - 1]))) fails.push(`launcher-search-instant: "${typed}" reads ${got.join(', ')} - want ${want.join(' before ')} (prefix > word prefix > substring)`);
  }
  s.query.value = 'wal';
  await frame();
  return fails;
}

/**
 * PowOS apps (a page of their own, from the registry - not Android apps) in the instant ranking: App API for "api" and
 * "app api", Lights for "lights" - found by the e2e journey's own probe (tools/phone/verify/e2e-lib.sh searchresult:
 * `.drawer-list.results [data-search-result="app:p:<id>"]`), the exact name bottom-left. E2E 304 (12-09) "no App API in
 * the search results" ran on the emulator, which has no PowOS apps installed; this keeps the product side proven.
 */
async function powosPagesFound(s) {
  const P = await importShim('./apps/pages.ts');
  const before = P.installedApps.value;
  const page = JSON.stringify({ page: { entry: 'pages/main.js' } });
  const row = (id, name) => ({ id, name, version: '0.1.0', database: id.replace('.', '-'), tier: 0, manifest: page });
  const fails = [];
  try {
    P.installedApps.value = [...before.filter((a) => a.id !== 'local.app-api' && a.id !== 'local.lights'), row('local.app-api', 'App API'), row('local.lights', 'Lights')];
    for (const [typed, id, label, first] of [['api', 'local.app-api', 'App API', false], ['app api', 'local.app-api', 'App API', true], ['lights', 'local.lights', 'Lights', true]]) {
      s.query.value = typed;
      await frame();
      const el = document.querySelector(`.drawer-list.results [data-search-result="app:p:${id}"]`);
      const read = readFromBar();
      if (!el) fails.push(`launcher-search-instant: "${typed}": no ${label} (p:${id}) in the results (${read.join(', ') || 'none'})`);
      else if (first && !read[0]?.startsWith(`${label}@`)) fails.push(`launcher-search-instant: "${typed}": ${read[0] ?? 'nothing'} bottom-left, not ${label} (${read.join(', ')})`);
    }
  } finally { P.installedApps.value = before; }
  s.query.value = 'wal';
  await frame();
  return fails;
}

/** A tap on the bar - its focus first, then the click opens the launcher - selects the kept text all the same. */
async function selectedOnTap(s) {
  await new Promise((r) => setTimeout(r, 50));
  const field = document.querySelector('.bar textarea');
  field.focus();
  field.closest('.bar').click();
  await frame();
  await frame();
  const { selectionStart: from, selectionEnd: to } = field;
  const open = s.drawer.value > 0;
  s.closeDrawer();
  if (!open) return ["launcher-search-instant: a tap on the bar didn't open the launcher"];
  return to - from === 3 ? [] : [`launcher-search-instant: tapped open again, "wal" isn't selected (${from}-${to})`];
}

/** Closed and opened again within KEEP_SEARCH_MS: the same "wal" and Wallet; past it (the clock moved on): empty. */
async function keptOnReopen(s, wallet) {
  const fails = [];
  s.closeDrawer();
  await new Promise((r) => setTimeout(r, 50));
  s.drawer.value = 1;
  await frame();
  if (s.query.value !== 'wal') fails.push(`launcher-search-instant: reopened at once, the query is "${s.query.value}", not "wal"`);
  if (!instantTiles().some((el) => el.dataset.searchResult === `app:${wallet.key}`)) fails.push('launcher-search-instant: reopened at once, Wallet is not in the results');
  s.closeDrawer();
  fails.push(...(await selectedOnTap(s)));
  const now = Date.now;
  Date.now = () => now() + s.KEEP_SEARCH_MS + 1000;
  try {
    s.drawer.value = 1;
    await Promise.resolve();
  } finally { Date.now = now; }
  if (s.query.value !== '') fails.push(`launcher-search-instant: reopened after KEEP_SEARCH_MS, the query is "${s.query.value}", not empty`);
  return fails;
}

/**
 * The registry is live on this page (12-09: the pull launcher, index.html?mode=pull, never subscribed - only AppScreen
 * and PetOver started apps/registry.ts watchRegistry, so its installedApps stayed empty and PowOS apps were missing
 * from its search and drawer). Unlike powosPagesFound, nothing is written into installedApps: the host's own apps
 * (apps.local, no root) change, and App API / Lights must reach the results through the page's subscription alone.
 */
export async function powosRegistryLiveCheck() {
  const s = await importShim('./state.ts');
  const L = await importShim('./apps/localapps.ts');
  const page = JSON.stringify({ page: { entry: 'pages/main.js' } });
  const row = (id, name) => ({ id, name, version: '0.1.0', database: '', tier: 0, manifest: page });
  const old = { local: L.localApps.value, query: s.query.value, drawer: s.drawer.value };
  const fails = [];
  try {
    s.drawer.value = 1;
    L.localApps.value = { rooted: false, stdb: 'up', mb: null, apps: [row('local.app-api', 'App API'), row('local.lights', 'Lights')] };
    for (const [typed, id, label] of [['app api', 'local.app-api', 'App API'], ['lights', 'local.lights', 'Lights']]) {
      s.query.value = typed;
      let el = null;
      for (let i = 0; i < 20 && !el; i++) {
        await frame();
        el = document.querySelector(`.drawer-list.results [data-search-result="app:p:${id}"]`);
      }
      if (!el) fails.push(`powos-registry-live: "${typed}": no ${label} (p:${id}) in the results - this page never subscribed to the app registry (apps/registry.ts watchRegistry)`);
    }
  } catch (e) { fails.push(`powos-registry-live: ${e}`); }
  finally { L.localApps.value = old.local; s.query.value = old.query; s.drawer.value = old.drawer; }
  return fails;
}
