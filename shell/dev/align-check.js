/**
 * The theme's alignment per surface (ui/align.ts; the user, 2026-10-31 15:42-15:43): gate.mjs's align-* cases.
 * AL1: unfolded, each surface - the launcher (over home in place, and the overlay over an app), the notifications, the
 * control center - in each mode puts its content where it says: bottom, the content's foot within 24 px of the
 * surface's (its inset: padding, the header row); middle, centred within 24 px; top, from the surface's top as before.
 * AL2: unset, unfolded is bottom and folded top (the notifications top both modes, 11-01; the launcher bottom both, 12-01). AL3: a pick in the settings applies on the page at once, no reload.
 * AL4: the launcher reopened starts at its list's start in every mode, folded and unfolded (alignOpensAtStart).
 */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const frames = (n) => new Promise((r) => { const f = () => (--n <= 0 ? r() : requestAnimationFrame(f)); requestAnimationFrame(f); });
const TOL = 24;

const pad = (el, side) => parseFloat(getComputedStyle(el)[`padding${side}`]) || 0;
/** [r] clipped to [clip]'s top and bottom; full: its whole height. */
const shownPart = (r, clip) => ({ top: Math.max(r.top, clip.top), bottom: Math.min(r.bottom, clip.bottom), full: r.height });

/** The launcher's app grid (what shows of it in the list), the list's box less its padding, and its A-Z bar. */
function launcherBoxes() {
  const list = [...document.querySelectorAll(".drawer.shown .drawer-page > .drawer-list:not(.drawer-folders):not(.results)")].at(-1);
  // The launcher's content: its sections (or a letter's apps) as one block (ui/launcherview.ts), else the A-Z grid.
  const grid = list?.querySelector(":scope > [data-view]") ?? list?.querySelector(".grid.az");
  if (!grid) return null;
  const l = list.getBoundingClientRect();
  const area = { top: l.top + pad(list, "Top"), bottom: l.bottom - pad(list, "Bottom") };
  return { area, content: shownPart(grid.getBoundingClientRect(), l), bar: list.parentElement.querySelector(".letter-bar")?.getBoundingClientRect() };
}

/** The notifications' cards in their column, under its header. */
function shadeBoxes() {
  const col = document.querySelector(".notif-panel.shown .panel-body.two > .notif-col");
  const items = col?.querySelector(":scope > .notif-items");
  if (!items) return null;
  const c = col.getBoundingClientRect();
  const head = col.querySelector(":scope > .notif-bar")?.getBoundingClientRect();
  return { area: { top: head?.bottom ?? c.top, bottom: c.bottom }, content: shownPart(items.getBoundingClientRect(), c) };
}

/** The control center's body (all but its header) in its card, under the header. */
function controlBoxes() {
  const cc = document.querySelector(".notif-panel.shown .panel-body.two > .cc-col > .cc");
  const parts = cc ? [...cc.children].filter((el) => !el.classList.contains("notif-bar")).map((el) => el.getBoundingClientRect()).filter((r) => r.height > 0) : [];
  if (!parts.length) return null;
  const k = cc.getBoundingClientRect();
  const head = cc.querySelector(":scope > .notif-bar")?.getBoundingClientRect();
  const top = Math.min(...parts.map((r) => r.top)), bottom = Math.max(...parts.map((r) => r.bottom));
  return { area: { top: head?.bottom ?? k.top, bottom: k.bottom - pad(cc, "Bottom") }, content: { top, bottom, full: bottom - top } };
}

const BOXES = { launcher: launcherBoxes, shade: shadeBoxes, control: controlBoxes };
const r0 = (v) => Math.round(v);
/** Per mode: how far the content is off its place (px), and what that reads as. */
const OFF = {
  bottom: ({ area, content }) => [content.bottom - area.bottom, `the content ends at ${r0(content.bottom)}, the surface at ${r0(area.bottom)}`],
  middle: ({ area, content }) => {
    // Content taller than the surface fills it ("safe": from its top, scrolling) - nothing to centre.
    if (content.full >= area.bottom - area.top - 1) return [0, ""];
    const c = (content.top + content.bottom) / 2, a = (area.top + area.bottom) / 2;
    return [c - a, `the content's centre ${r0(c)}, the surface's ${r0(a)}`];
  },
  top: ({ area, content }) => [content.top - area.top, `the content starts at ${r0(content.top)}, the surface at ${r0(area.top)}`],
};

/** Where [s]'s content sits against [mode]'s edge: the failures. */
function placed(s, mode, at) {
  const b = BOXES[s]();
  if (!b) return [`${at}: ${s} not on screen`];
  const [off, why] = OFF[mode](b);
  const fails = Math.abs(off) > TOL ? [`${at}: ${why}`] : [];
  // The A-Z bar ends with the grid, bottom-aligned.
  if (mode === "bottom" && b.bar && Math.abs(b.bar.bottom - b.area.bottom) > TOL) fails.push(`${at}: the A-Z bar ends at ${r0(b.bar.bottom)}, the grid at ${r0(b.area.bottom)}`);
  return fails;
}

/** The surface open: [where] "home" (the launcher in place), "pull" (the overlay) or "shade". */
export async function alignOpen(where) {
  const S = await importShim("./state.ts");
  if (where === "home") S.openPanel("apps");
  else if (where === "pull") (window.__mockEvents.emit("pull.begin", { kind: "apps" }), window.__mockEvents.emit("pull.end", { open: true }));
  else S.notif.value = true;
  await sleep(600);
  return [];
}

/** [s] shown in [mode] (a check's try, not stored): its content at that edge. */
export async function alignAt(s, mode, at) {
  const A = await importShim("./ui/align.ts");
  A.alignTry.value = { ...A.alignTry.value, [s]: mode };
  await frames(3);
  await sleep(150);
  return attr(s) === mode ? placed(s, mode, at) : [`${at}: html shows ${s} ${attr(s)}, not ${mode}`];
}

const attr = (s) => document.documentElement.dataset[`align${s[0].toUpperCase()}${s.slice(1)}`];

/** One surface unset in [mode]: [want] shown; a pick of middle shown at once (where the page shows that mode). */
async function defaultsOf(A, s, mode, want) {
  const c = A.alignChoice(s, mode);
  const was = localStorage.getItem(`powos.align.${s}.${mode}`);
  c.value = "";
  await frames(2);
  const fails = c.value === want ? [] : [`${mode} ${s}: unset is ${c.value}, not ${want}`];
  // The launcher follows home's mode: not on the shade's page.
  if (s !== "launcher" || !document.querySelector(".shade-screen")) {
    if (attr(s) !== want) fails.push(`${mode} ${s}: html shows ${attr(s)} unset, not ${want}`);
    c.value = "middle";
    await frames(2);
    if (attr(s) !== "middle") fails.push(`${mode} ${s}: picked middle, html still shows ${attr(s)} (no live apply)`);
  }
  c.value = was ?? "";
  await frames(2);
  return fails;
}

/** AL2 + AL3: unset, this page's mode default ([mode]: "folded" | "unfolded"); a pick applies at once, then as it was. */
export async function alignDefaults(mode) {
  const A = await importShim("./ui/align.ts");
  A.alignTry.value = {};
  const fails = [];
  // The notifications: top both modes (the user, 11-01 16:47: "Let's move the notifications to the top"); the launcher
  // bottom both (12-01: "should be sorted like in unfolded").
  const want = (s) => (s === "launcher" ? "bottom" : mode === "unfolded" && s !== "shade" ? "bottom" : "top");
  for (const s of ["launcher", "shade", "control"]) fails.push(...(await defaultsOf(A, s, mode, want(s))));
  return fails;
}

const launcherList = () => [...document.querySelectorAll(".drawer.shown .drawer-page > .drawer-list:not(.drawer-folders):not(.results)")].at(-1);

/** The launcher's list just opened: at its start, long enough to tell, the first app in view - the failures. */
function atStart(list, at) {
  if (!list) return [`${at}: the launcher's list isn't shown after reopening`];
  const fails = [];
  if (list.scrollHeight <= list.clientHeight + 1) fails.push(`${at}: the list isn't long (${list.scrollHeight}/${list.clientHeight}) - nothing to check`);
  if (list.scrollTop > 1) fails.push(`${at}: opened scrolled to ${Math.round(list.scrollTop)} of ${list.scrollHeight - list.clientHeight}, not its start`);
  const first = list.querySelector(".grid.az > :first-child")?.getBoundingClientRect(), l = list.getBoundingClientRect();
  if (!first || first.top < l.top - 1 || first.top > l.bottom) fails.push(`${at}: the first app isn't in view on open`);
  return fails;
}

/**
 * AL4 (ask-1a198f5c13d, the user 11-01: "Why is the launcher always scrolled to bottom when I open it?"): in each mode,
 * the launcher opened again after being left scrolled to its end opens at its list's start - scrollTop 0, the first app
 * in view. Bottom only hugs a grid shorter than the panel low; it never pre-scrolls a long list. [where] as alignOpen.
 */
export async function alignOpensAtStart(where, at) {
  const S = await importShim("./state.ts");
  const A = await importShim("./ui/align.ts");
  const fails = [];
  for (const mode of ["top", "middle", "bottom"]) {
    A.alignTry.value = { ...A.alignTry.value, launcher: mode };
    await frames(2);
    // The mock's apps fit the panel: a capped list overflows like the phone's long one (the user's 1684 over 764).
    const before = launcherList();
    if (before) (before.style.maxHeight = "240px", before.scrollTop = before.scrollHeight);
    S.closeDrawer();
    await sleep(500);
    await alignOpen(where);
    const list = launcherList();
    if (list) (list.style.maxHeight = "240px", await frames(2));
    fails.push(...atStart(list, `${at} ${mode}`));
    if (list) list.style.maxHeight = "";
  }
  A.alignTry.value = {};
  return fails;
}

/**
 * SA1-SA3 (ask-1a198007bff / ask-1a198016ae4, the user 11-01: "position itself based on where it got activated ... if
 * I open it by swiping ... close to the bottom, then the notification center shows up close to the bottom" - "maybe it
 * should be an option, like a toggle"): on the shade's page, a pull's start ("shade.panel" { panel, y }) places the
 * panel's content. SA1: off (the default), a pull near the foot opens where it always did. SA2: on, a pull from the
 * status bar (the top) opens there too; one from the middle and one near the foot open with the finger's height inside
 * the content, lower each time, the content on screen. SA3: the same from the left half (notifications) and the right
 * (the control center). [at]: the run's label.
 */
/** The shade shut, then pulled from [panel]'s half at height [y] (0..1) and open: its content's top, or undefined. */
async function pulledTop(S, panel, y) {
  S.notif.value = false;
  await sleep(450);
  window.__mockEvents.emit("shade.panel", { panel, y });
  S.notif.value = true;
  await sleep(700);
  return document.querySelector(".notif-panel.shown > .panel-body > *")?.getBoundingClientRect().top;
}

/** A pull from height [y] opened with its content from [ty], after one that opened at [last] ([top0]: off's top): the failures. */
function aroundFinger({ ty, y, last, top0 }, at) {
  const H = innerHeight, finger = y * H;
  const fails = [];
  if (ty < last + 40) fails.push(`${at}: on, the content starts at ${r0(ty)} - not lower than ${r0(last)}`);
  if (ty > finger + TOL || finger > ty + H * 0.55 + TOL) fails.push(`${at}: the finger at ${r0(finger)} isn't by the content (from ${r0(ty)})`);
  if (ty > H * 0.45 + top0 + TOL) fails.push(`${at}: the content starts at ${r0(ty)}, partly off the screen's foot (${H})`);
  return fails;
}

/** SA2/SA3 for one half ([panel]): from the top as before ([top0]), then the middle and near the foot, lower each time. */
async function anchoredHalf(S, panel, top0, at) {
  const t = await pulledTop(S, panel, 0.01);
  const fails = Math.abs(t - top0) > 2 ? [`${at}: on, a pull from the top opens at ${r0(t)}, not ${r0(top0)} as before`] : [];
  let last = t;
  for (const y of [0.5, 0.9]) {
    const ty = await pulledTop(S, panel, y);
    fails.push(...aroundFinger({ ty, y, last, top0 }, `${at} ${y}`));
    last = ty;
  }
  return fails;
}

export async function anchorPulls(at) {
  const A = await importShim("./ui/align.ts");
  const S = await importShim("./state.ts");
  const was = A.anchorPull.value;
  const fails = [];
  A.anchorPull.value = "";
  if (localStorage.getItem("powos.align.anchor")) fails.push(`${at}: the toggle's off is stored, not unset`);
  const top0 = await pulledTop(S, "notifications", 0.02);
  if (top0 == null) return [`${at}: the shade's panel isn't shown`];
  const off = await pulledTop(S, "notifications", 0.9);
  if (Math.abs(off - top0) > 2) fails.push(`${at}: off, a pull near the foot moved the panel to ${r0(off)} (from ${r0(top0)})`);
  A.anchorPull.value = "on";
  fails.push(...(await anchoredHalf(S, "notifications", top0, `${at} left`)));
  fails.push(...(await anchoredHalf(S, "control", top0, `${at} right`)));
  A.anchorPull.value = was;
  S.notif.value = false;
  await frames(2);
  return fails;
}
