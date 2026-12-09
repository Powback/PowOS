/**
 * DO1 (board folded-drawer-same-order-as-unfolded): the launcher's apps come in the same order on the cover screen and
 * the inner one - the same sections, the same apps in each, read the same way (left to right, row by row) - and the
 * search results top to bottom the same (the cover screen's read top-down while the inner one's read bottom-up: the
 * launcher's alignment default, top folded, decided it; align.ts resultsBottomUp) - and placed the same: the sections
 * stacked from the bar up on both screens (the user, 12-01, on the cover screen's launcher: "should be sorted like in
 * unfolded" - folded they hung from the top, unfolded they sat over the bar; align.ts DEFAULT_OF launcher).
 *
 * drawerOrder(): opens the launcher on its sections, on "All", on a letter and searching, and returns, per view, its sections in
 * order and the apps of each as the eye reads them (by their cells' rows, then across). The gate runs it folded and
 * unfolded over the same mock and compares the two.
 */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** [box]'s cells as read: row by row (top within half a cell), left to right. */
function readOrder(box) {
  const cells = [...box.querySelectorAll(":scope > .app[data-key]")].map((el) => ({ key: el.dataset.key, r: el.getBoundingClientRect() }));
  const h = Math.max(1, ...cells.map((c) => c.r.height)) / 2;
  return cells.sort((a, b) => (Math.abs(a.r.top - b.r.top) > h ? a.r.top - b.r.top : a.r.left - b.r.left)).map((c) => c.key);
}

/** The shown view: each grid's heading (its section or letter) and its apps as read. */
function snapshot() {
  const page = document.querySelector(".drawer-page .drawer-list");
  if (!page) return null;
  return [...page.querySelectorAll(".grid")].map((g) => {
    const s = g.closest(".launcher-section");
    const name = s?.dataset.section ?? s?.dataset.group ?? s?.dataset.letter ?? "grid";
    return { name, dom: [...g.querySelectorAll(":scope > .app[data-key]")].map((el) => el.dataset.key), read: readOrder(g) };
  });
}

/**
 * Where the shown view sits in the list: "bottom" (stacked over the bar, the room above), "top" (the room below) or
 * "fills" (no room to speak of: a list that scrolls).
 */
function placement() {
  const list = document.querySelector(".drawer-page .drawer-list");
  const kids = list ? [...list.children].map((k) => k.getBoundingClientRect()).filter((r) => r.height > 0) : [];
  if (!kids.length) return "none";
  const l = list.getBoundingClientRect();
  const above = Math.min(...kids.map((r) => r.top)) - l.top, below = l.bottom - Math.max(...kids.map((r) => r.bottom));
  return above > below + 24 ? "bottom" : below > above + 24 ? "top" : "fills";
}

/**
 * The search results for [typed] as read from the bar (the rows' ids): bottom row first, each row left to right - the app
 * tiles fill from the foot, best match bottom-left (the user, 12-09), so their DOM order follows the screen's columns.
 */
async function searched(S, typed) {
  S.query.value = typed;
  await sleep(1200);
  const rows = [...document.querySelectorAll(".drawer .drawer-list.results [data-search-result]")].map((el) => ({ el, r: el.getBoundingClientRect() }));
  const h = Math.max(1, Math.min(...rows.map((c) => c.r.height))) / 2;
  const read = rows.sort((a, b) => (Math.abs(a.r.top - b.r.top) > h ? b.r.top - a.r.top : a.r.left - b.r.left)).map((c) => c.el.dataset.searchResult);
  S.query.value = "";
  await sleep(300);
  return [{ name: `search "${typed}"`, dom: read, read }];
}

export async function drawerOrder() {
  const S = await importShim("./state.ts");
  const D = await importShim("./ui/drawer.tsx");
  const out = {};
  const place = {};
  for (const [view, letter] of [["sections", null], ["all", "All"], ["letter", "C"]]) {
    S.closeDrawer(true);
    await sleep(200);
    S.drawer.value = 1;
    await sleep(500);
    D.launcherLetter.value = letter;
    await sleep(400);
    out[view] = snapshot();
    place[view] = placement();
  }
  D.launcherLetter.value = null;
  out.search = await searched(S, "s");
  S.closeDrawer(true);
  return { ...out, place };
}

const names = (x) => x.map((g) => g.name).join(" | ");

/** One grid's differences: its apps folded [f] vs unfolded [u], and each read in its own list's order. */
function gridFails(view, f, u) {
  const fails = [];
  if (f.dom.join() !== u.dom.join()) fails.push(`DO1 ${view}/${f.name}: folded ${f.dom.join(", ")} vs unfolded ${u.dom.join(", ")}`);
  // A reflow that moved cells out of reading order differs here.
  for (const [side, x] of [["folded", f], ["unfolded", u]])
    if (x.read.join() !== x.dom.join()) fails.push(`DO1 ${view}/${f.name}: ${side} reads ${x.read.join(", ")}, its list is ${x.dom.join(", ")}`);
  return fails;
}

/** Each view placed differently folded ([f]) and unfolded ([u]): drawerOrder's place. */
const placeFails = (f = {}, u = {}) =>
  Object.keys(f).filter((v) => f[v] !== u[v]).map((v) => `DO1 ${v}: placed ${f[v]} folded vs ${u[v]} unfolded`);

/** The gate's comparison of [folded] and [unfolded] (drawerOrder's results): every difference, in words. */
export function compareOrders(folded, unfolded) {
  const fails = placeFails(folded.place, unfolded.place);
  for (const view of Object.keys(folded).filter((v) => v !== "place")) {
    const f = folded[view], u = unfolded[view];
    if (!f?.length || !u?.length || !f[0].dom.length) {
      fails.push(`DO1 ${view}: nothing shown (folded ${JSON.stringify(f)}, unfolded ${JSON.stringify(u)})`);
      continue;
    }
    if (names(f) !== names(u)) fails.push(`DO1 ${view}: sections folded ${names(f)} vs unfolded ${names(u)}`);
    f.forEach((g, i) => u[i] && fails.push(...gridFails(view, g, u[i])));
  }
  return fails;
}
