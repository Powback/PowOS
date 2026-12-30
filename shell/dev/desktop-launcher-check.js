/**
 * The launcher driven the way a desktop drives it: the keyboard walks the results and opens one, the right button
 * opens the app menu where the pointer is, and a mouse drags an icon without holding it still first (ui/searchpick.ts,
 * ui/apps.tsx usePress). Runs in the real shell module graph, as every dev/*-check.js does.
 *
 *   PORT=9423 MODE=desktop python3 sources/powos-shell/dev/cdp-eval.py \
 *     '(await importShim("./dev/desktop-launcher-check.js")).desktopLauncherChecks()'
 */
const wait = async (f, what) => {
  for (let i = 0; i < 80; i++) {
    const v = f();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw Error(`timed out: ${what}`);
};

const key = (k, target) => (target ?? document.querySelector(".bar-pill textarea") ?? document.body)
  .dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));

/**
 * Arrow keys walk the results, Home/End jump, Enter opens the one highlighted - not the best match. The key that walks
 * AWAY from the pill is up where the results read bottom-up (the best match nearest the bar, align.ts) and down where
 * they read top-down: the arrow follows the list as it looks, so the check asks the list which way it is drawn.
 */
export async function keyboardPickCheck(prefix = "s") {
  const s = await importShim("./state.ts");
  const pick = await importShim("./ui/searchpick.ts");
  s.drawer.value = 1;
  s.query.value = prefix;
  const rows = await wait(() => pick.pickOrder().length >= 3 && pick.pickOrder(), `3 results for "${prefix}"`);
  const bottomUp = document.querySelector(".drawer-list.results").dataset.order === "bottom-up";
  const walk = { away: bottomUp ? "ArrowUp" : "ArrowDown", back: bottomUp ? "ArrowDown" : "ArrowUp" };
  const failures = [...walkFailures(pick, rows, walk), ...enterFailures(pick, walk)];
  // A new keystroke is a new list: the highlight starts again at none.
  s.query.value = `${prefix}x`;
  await wait(() => pick.picked.value === null, "the pick resets on a new query");
  s.query.value = "";
  return failures;
}

/** The arrows and the jumps: where each key leaves the highlight. */
function walkFailures(pick, rows, walk) {
  const failures = [];
  const idAt = (i) => pick.pickOrder().at(i)?.dataset.searchResult;
  key(walk.away);
  if (pick.picked.value !== rows[0].dataset.searchResult) failures.push(`the first arrow did not pick the best match (${pick.picked.value})`);
  key(walk.away);
  key(walk.away);
  if (pick.picked.value !== idAt(2)) failures.push(`three arrows stand on ${pick.picked.value}, not the third row`);
  if (!pick.pickOrder()[2].matches("[data-sel]")) failures.push("the highlighted row carries no data-sel mark");
  key(walk.back);
  if (pick.picked.value !== idAt(1)) failures.push(`the arrow back stands on ${pick.picked.value}, not the second row`);
  key("End");
  if (pick.picked.value !== idAt(-1)) failures.push("End did not jump to the last row");
  key("Home");
  if (pick.picked.value !== idAt(0)) failures.push("Home did not jump to the best match");
  return failures;
}

/** Enter opens what the keyboard stands on - the third row - not the best match the pill would have opened. */
function enterFailures(pick, walk) {
  const failures = [];
  key(walk.away);
  key(walk.away);
  const row = pick.pickOrder()[2];
  const want = row.dataset.searchResult;
  if (pick.picked.value !== want) failures.push(`the keyboard stands on ${pick.picked.value}, not the third row`);
  const opened = [];
  row.addEventListener("click", () => opened.push(want), { once: true });
  if (!pick.openPick()) failures.push("openPick found nothing to open");
  if (opened[0] !== want) failures.push(`Enter opened ${opened[0] ?? "nothing"}, not the highlighted ${want}`);
  return failures;
}

/** The right button opens the app menu at the pointer, with the rows a desktop menu has. */
export async function contextMenuCheck(want) {
  const s = await importShim("./state.ts");
  const failures = [];
  s.drawer.value = 1;
  s.query.value = "";
  const sel = want ? `.drawer .app[data-key="${want}"]` : ".drawer .app[data-key]";
  const app = await wait(() => document.querySelector(sel), `the app tile ${sel}`);
  app.scrollIntoView({ block: "center" });
  const at = app.getBoundingClientRect();
  const x = Math.round(at.left + 4);
  const y = Math.round(at.top + 4);
  app.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 2 }));
  const card = await wait(() => document.querySelector(".menu"), "the app menu");
  const rows = [...card.querySelectorAll(".menu-item")].map((b) => b.textContent.trim());
  if (!rows.includes("open")) failures.push(`the menu has no "open" row: ${rows.join(", ")}`);
  // Its left edge under the pointer, and under it - or over it where there is no room below (AppMenuCard "below").
  // The rect is read mid-animation (menu-in scales from 0.95), so a few px of slop either way.
  const box = card.getBoundingClientRect();
  const shortcuts = [...card.querySelectorAll(".menu-shortcut-label")].map((e) => e.textContent.trim());
  if (Math.abs(box.left - x) > 6) failures.push(`the menu opened at x=${Math.round(box.left)}, not at the pointer's ${x}`);
  if (box.top - y > 12 && y - box.bottom > 12) failures.push(`the menu opened at y=${Math.round(box.top)}..${Math.round(box.bottom)}, away from the pointer's ${y}`);
  return { failures, rows, shortcuts, at: [Math.round(box.left), Math.round(box.top)], key: app.dataset.key };
}

/** A mouse drag starts as the pointer leaves the icon - no 420 ms hold. */
export async function mouseDragCheck() {
  const s = await importShim("./state.ts");
  const failures = [];
  s.menu.value = null;
  s.drawer.value = 1;
  const app = await wait(() => document.querySelector(".drawer .app[data-key]"), "an app tile in the launcher");
  const at = app.getBoundingClientRect();
  const base = { bubbles: true, cancelable: true, pointerId: 7, pointerType: "mouse", button: 0, buttons: 1 };
  app.dispatchEvent(new PointerEvent("pointerdown", { ...base, clientX: at.left + 4, clientY: at.top + 4 }));
  app.dispatchEvent(new PointerEvent("pointermove", { ...base, clientX: at.left + 44, clientY: at.top + 24 }));
  // In the frame of the move, long before LONG_PRESS_MS.
  if (!s.carry.value) failures.push("a mouse drag did not start without the hold");
  const carried = s.carry.value?.app;
  if (s.carry.value) s.carry.value = null;
  return { failures, carried };
}

/**
 * The .desktop file's Actions as the menu's shortcut rows (apps.tsx hasShortcuts, widened from "Android only" to any
 * app the host answers for). The host call is stubbed here: /usr/bin/powos-shell answers "unsupported: apps.shortcuts"
 * until the binary carrying services.cpp's Actions is installed, and this proves the page's half either way.
 */
export async function desktopActionsCheck(k = "l:org.kde.konsole") {
  const s = await importShim("./state.ts");
  const b = await importShim("./bridge.ts");
  const failures = [];
  const started = [];
  const had = { shortcuts: b.powos.apps.shortcuts, start: b.powos.apps.startShortcut };
  b.powos.apps.shortcuts = async () => [
    { id: "new-window", label: "New Window", enabled: true },
    { id: "new-tab", label: "New Tab", enabled: true },
  ];
  b.powos.apps.startShortcut = async (key, id) => (started.push(`${key}/${id}`), true);
  try {
    s.menu.value = null;
    await contextMenuCheck(k);
    const rows = await wait(() => {
      const r = [...document.querySelectorAll(".menu-shortcut-label")].map((e) => e.textContent.trim());
      return r.length ? r : null;
    }, "the .desktop Actions as menu rows");
    if (rows.join() !== "New Window,New Tab") failures.push(`the menu shows ${rows.join(", ")}`);
    document.querySelectorAll(".menu-shortcut")[1].click();
    if (started[0] !== `${k}/new-tab`) failures.push(`clicking an action started ${started[0] ?? "nothing"}`);
    return { failures, rows };
  } finally {
    b.powos.apps.shortcuts = had.shortcuts;
    b.powos.apps.startShortcut = had.start;
    s.menu.value = null;
  }
}

/**
 * A character typed with the launcher open goes into the pill wherever the focus is, and a click into another window
 * puts the launcher away (drawer.tsx typeIntoPill, useCloseOnBlur). The page keeps the focus through a scripted blur,
 * so the check says what the window manager would: document.hasFocus() is false while another window has it.
 */
export async function typeAndBlurCheck() {
  const s = await importShim("./state.ts");
  const failures = [];
  s.query.value = "";
  s.drawer.value = 1;
  // The launcher's keys are listened for while it is open (useLauncherKeys): wait for it to be, then type.
  await wait(() => document.querySelector(".drawer.shown"), "the launcher open");
  document.querySelector(".bar-pill textarea").blur();
  await wait(() => {
    if (s.query.value !== "k") key("k", document.body);
    return s.query.value === "k";
  }, "a key typed outside the pill narrows the launcher");
  if (document.activeElement !== document.querySelector(".bar-pill textarea")) failures.push("the pill did not take the keyboard");
  const had = document.hasFocus.bind(document);
  try {
    document.hasFocus = () => false;
    dispatchEvent(new Event("blur"));
    await wait(() => s.drawer.value === 0, "the launcher closes when the desktop loses focus");
  } catch (e) {
    failures.push(String(e.message ?? e));
  } finally {
    document.hasFocus = had;
    s.query.value = "";
  }
  return failures;
}

export async function desktopLauncherChecks() {
  const out = {
    keyboard: await keyboardPickCheck(),
    menu: await contextMenuCheck(),
    actions: await desktopActionsCheck(),
    drag: await mouseDragCheck(),
    typing: await typeAndBlurCheck(),
  };
  return { ...out, failures: [...out.keyboard, ...out.menu.failures, ...out.actions.failures, ...out.drag.failures, ...out.typing] };
}
