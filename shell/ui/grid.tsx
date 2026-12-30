/**
 * The home pages: widgets, pinned apps and folders on a grid, edited like a phone's home screen.
 *
 * - Tap an app to open it, a folder to open it. Pages slide with the finger (gesture.ts); an empty page always
 *   follows the last.
 * - Long-press a tile to lift it and drag it at once (hold it at a side to turn the page); release without moving to
 *   select it instead: a selected widget shows a handle to resize it, and the tile its actions.
 * - Drop an app on an app or a folder to put them in one folder.
 * - Long-press an app in the drawer and drag it: the drawer gives way and the app lands where it's dropped
 *   (startCarry, called from apps.tsx).
 * - Other apps' Android widgets are tiles too (appwidget.tsx): their frames, the finger's touches sent to them.
 *
 * Everything carried follows window-level pointer events, so a drag outlives the element it started on - the drawer
 * closes under the finger, a page turns.
 */
import { AppIcon } from "./apps.tsx";
import { tick } from "./haptics.ts";
import { tapTaken } from "./taps.ts";
import { memo } from "./memo.ts";
import type { ComponentChildren } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { computed, signal } from "@preact/signals";
import { byKey, carry, dockAim, editing, folder, heldDuringFold, home, launch, page, pages, searchInDock, selected, setDocked, type Carry } from "../state.ts";
import { addHome, dropOnDock, hoverDock } from "./dockdrop.ts";
import { dropOut, hoverOut, outAim } from "./dockout.tsx";
import { powos } from "../bridge.ts";
import { applyTrack, drawerOpen, eventTime, held } from "./gesture.ts";
import { LibraryPage } from "./library.tsx";
import { provideHomeGrid, underWindows, WebWindowsOn } from "./webwindows.tsx";
import { FolderView } from "./folderview.tsx";
import { addToHome, isShellTile, panelOfApp } from "./powtiles.ts";
import { FolderFace, folderable, morphing, folderName, groupIntoFolder, loadFolderNames } from "./folders.tsx";
import { chosen, isChosen, marquee, MARQUEE_DWELL, partyCells, partyOf, startMarquee, toggleChosen } from "./homeselect.ts";
import { OwlWidget } from "./owl.tsx";
import { AppWidgetFace, picker } from "./appwidget.tsx";
import { DeskPanelFace, isDeskPanel } from "./deskpanels.tsx";
import { Island } from "./island.tsx";
import { AgentsPanel } from "./agents.tsx";
import { migrateRecents, RecentsPanel } from "./recentwidget.tsx";
import { dropSearchOnFoot, hoverFoot, placeItem, putBackInBar, SEARCH_KEY, SearchPanel, undockSearch } from "./searchwidget.tsx";
import { openAgents } from "../agents.ts";
import { creationIdOf, creationWidgets, discardWidgetCreation, watchCreations } from "./creationwidgets.tsx";
import { PendingDetailSheet, SkeletonWidgetTile } from "./pending.tsx";
import { canStack, dropOnStack, homeView, loadStacks, membersOf, stackHooks, StackFaces, startAddToStack, editStack } from "./stacks.tsx";
import { stackable } from "./stackmodel.ts";
import type { Cell, HomeItem } from "../types.ts";
import { noteRows } from "../hosts/flowsync.ts";
import { sidewaysHome, wideHome } from "../hosts/wide.ts";
import { halfRows, splitRow, toCell, toView } from "./sideways.ts";

const LONG_PRESS_MS = 420;
const SLOP = 10;
const PAGE_TURN_MS = 600;
const EDGE = 28;
const MAX_SQUARE_ROWS = 24;

interface Geometry {
  left: number;
  top: number;
  width: number;
  height: number;
  cellW: number;
  cellH: number;
  rows: number;
  pad: number;
  /** Turned sideways folded: each page's first row of its right half (ui/sideways.ts); null: a page is one grid. */
  split: Map<number, number> | null;
}

/**
 * The grid's geometry, measured from the pages element: what carried tiles and drops are computed in. As the Compose
 * launcher lays it out (HomeGrid.kt Grid), so both show one home: as many rows as fit square cells, or more if the
 * tiles reach further down; the rows then share the height.
 */
export const geometry = signal<Geometry>({ left: 0, top: 0, width: 0, height: 0, cellW: 0, cellH: 0, rows: 0, pad: 12, split: null });

/** Rows the tiles on every page reach down to (apps count as 1x1). */
const usedRows = () => Math.max(0, ...home.value.items.filter((i) => i.cell).map((i) => (i.resizable ? i.cell!.y + i.cell!.h : i.cell!.y + 1)));

function measure(el: HTMLElement, columns: number) {
  // Layout sizes, not the box on screen: closing, the launcher scales home's content back up (shell.css .home-content)
  // and its box on screen grows every frame of that - a new grid, every tile re-rendered, each frame.
  const r = el.getBoundingClientRect();
  const size = { width: el.offsetWidth, height: el.offsetHeight };
  // Hidden (an app in front, maybe at another size and orientation): never laid out at that size - measured again
  // when home is shown (Pages).
  if (!size.width || !size.height || document.hidden) return;
  const root = getComputedStyle(document.documentElement);
  const pad = parseFloat(root.getPropertyValue("--edge")) || 16;
  // The grid is laid out for home at rest, not for this frame: the dock folding away under the launcher and the
  // keyboard sliding in give the pages more or less height while they animate, and measuring that re-laid-out (and
  // resized) every tile and widget each frame - the flicker as the launcher closes. So the height the dock has
  // folded away and the room the keyboard takes are counted back in: the same grid in every frame of either.
  const height = size.height - dockFolded(root) + keyboardRoom(root) + barRoom();
  const across = size.width - 2 * pad;
  const down = height - 2 * pad;
  const { viewCols, rows, split } = laidOut(columns, across, down);
  const next = { left: r.left, top: r.top, width: size.width, height, cellW: across / viewCols, cellH: down / rows, rows, pad, split };
  // The same grid again: no new value, so no render (the launcher settling shut animates the dock back every frame;
  // the folded height counted back in leaves the grid as it was). Where the grid is on screen (left, top: read by a
  // drop, never by a render) is kept current without one.
  const g = geometry.peek();
  // Within a pixel and a half: the layout height is whole pixels, the dock's folded height isn't - their sum wobbles by
  // a fraction each frame of the dock's animation.
  // The columns too (cellW): home relaid in another column count at the same size (wide <-> narrow, back from an app
  // that ran in landscape) kept the other count's cell width - tiny tiles squashed at the top.
  const same = sameGrid(g, next);
  if (!same) geometry.value = next;
  else {
    g.left = next.left;
    g.top = next.top;
  }
}

/** The columns, rows and split home shows [columns] in, on [across] x [down] px. */
function laidOut(columns: number, across: number, down: number) {
  const square = (cols: number) => Math.max(1, Math.min(MAX_SQUARE_ROWS, Math.floor(down / (across / cols))));
  if (sidewaysHome.peek()) return { viewCols: columns * 2, ...halved(square(columns * 2)) };
  // The rows a page of this screen holds, for the other screen's edits to flow into (hosts/flowsync.ts).
  noteRows(wideHome.peek(), square(columns));
  return { viewCols: columns, rows: Math.max(square(columns), usedRows()), split: null };
}

/** Every page's split at [square] rows, and the rows the tallest half needs (at least [square]). */
function halved(square: number) {
  const split = new Map<number, number>();
  let rows = square;
  for (const n of pages.peek()) {
    const cells = itemsOn(n).map(own);
    const at = splitRow(cells, square);
    split.set(n, at);
    rows = Math.max(rows, halfRows(cells, at));
  }
  return { rows, split };
}
const sameSplit = (a: Geometry["split"], b: Geometry["split"]) => a === b || (!!a && !!b && a.size === b.size && [...a].every(([n, at]) => b.get(n) === at));

/** Page [n]'s split row while home shows in halves, else null. */
const splitOf = (n: number) => {
  const { split, rows } = geometry.value;
  return split && (split.get(n) ?? rows);
};
/** Page [n]'s stored cell [c] where it shows. */
const inView = (c: Cell, n: number): Cell => {
  const at = splitOf(n);
  return at === null ? c : toView(c, at, home.value.columns);
};
/** The rows a page holds, as stored (the least of any page: a new tile goes where every page has room). */
export const storedRows = (g: Geometry) => (g.split ? g.rows + Math.min(g.rows, ...g.split.values()) : g.rows);

const sameGrid = (g: Geometry, next: Geometry) =>
  sameSplit(g.split, next.split) && g.rows === next.rows && g.pad === next.pad && Math.abs(g.cellW - next.cellW) < 0.5 && Math.abs(g.width - next.width) < 1.5 && Math.abs(g.height - next.height) < 1.5;

/** How much of its resting height (the strip's; it sits flush on the bar, no margin) the dock has folded away right now. */
function dockFolded(root: CSSStyleDeclaration) {
  const dock = document.querySelector<HTMLElement>(".home .dock");
  if (!dock) return 0;
  const rest = parseFloat(root.getPropertyValue("--strip-height")) || 0;
  const now = dock.getBoundingClientRect().height + (parseFloat(getComputedStyle(dock).marginBottom) || 0);
  return Math.max(0, rest - now);
}

/** The height the keyboard takes from home beyond the navigation bar's inset (it lifts the bar and the dock). */
function keyboardRoom(root: CSSStyleDeclaration) {
  const kb = parseFloat(root.getPropertyValue("--inset-keyboard")) || 0;
  const nav = parseFloat(root.getPropertyValue("--inset-bottom")) || 0;
  return Math.max(0, kb - nav);
}

/**
 * The height home's bar takes while it is up in the dock button's place (docksearch.tsx buttonMorph: the launcher open,
 * PowOS AI's page): at rest the button is home's foot and the bar has no room. Counted back in as the folded dock is: a
 * drag up re-laid home 12 -> 11 rows under the launcher, every tile re-rendered at its start and again at its end
 * (gate drawer-drag-renders; device 11-02 18:13: Tile 102 renders in a launcher open).
 */
function barRoom() {
  const bar = document.querySelector<HTMLElement>(".home.button-morph > .bar");
  if (!bar) return 0;
  const cs = getComputedStyle(bar);
  return bar.offsetHeight + (parseFloat(cs.marginTop) || 0) + (parseFloat(cs.marginBottom) || 0);
}

/** A cell's box ([seen], [inView]), in the page's coordinates. */
function box(c: Cell) {
  const g = geometry.value;
  return { left: g.pad + c.x * g.cellW, top: g.pad + c.y * g.cellH, width: c.w * g.cellW, height: c.h * g.cellH };
}

const overlaps = (a: Cell, b: Cell) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

/** Items on the page number [n] (home.pages' numbers, not indices). */
/** Page [n]'s placed items, plus any widget still being composed (creationwidgets.tsx: client-only until it's done, never through the host).
 * A widget stack is ONE item here, its top widget in the stack's slot (ui/stacks.tsx homeView): every drop, overlap,
 * join and glass computation sees the stack as the tile it shows. */
const itemsOn = (n: number) =>
  [...homeView.value, ...creationWidgets.value.items].filter((i) => i.page === n && i.cell && !searchHere(i));
/** The search widget where this screen has the search docked (searchwidget.tsx: one home item, a spot per screen). */
const searchHere = (i: HomeItem) => i.key === SEARCH_KEY && searchInDock.value;

/** A tile's own cell (its stored span): apps and folders are always 1x1. */
const own = (i: HomeItem): Cell => (i.resizable ? i.cell! : { ...i.cell!, w: 1, h: 1 });

/**
 * A tile's cell as shown and occupied: its own span. Merged widgets are never stretched to a common width: two tiles
 * merge only where their touching edges match exactly (joins, M1 of 2026-10-28 "the widget combiner looks ugly af if
 * the widgets arent the same width"); an unequal pair stays two separate tiles with the normal gap.
 */
const shown = (i: HomeItem): Cell => own(i);
/** [shown] where it is on the screen: what every box, seam and finger is computed with ([shown]: the stored cell). */
const seen = (i: HomeItem): Cell => inView(shown(i), i.page);

// WG1: a web window dragged on home fills the free region around the finger (webwindows.tsx regionAt): every placed
// tile's cells, as shown, bound it; where the grid sits on screen.
provideHomeGrid((n) => {
  const g = geometry.peek();
  return { cols: home.value.columns, rows: g.rows, taken: itemsOn(n).map(shown), left: g.left + g.pad, top: g.top + g.pad, cellW: g.cellW, cellH: g.cellH };
});

/**
 * Do cells [a] and [b] merge (M1)? Stacked, the same columns exactly; side by side, the same rows exactly - a shared
 * edge covered whole on both sides. Touching over part of an edge only (steam 6 wide over fetch 3 wide) isn't a merge.
 */
function matches(a: Cell, b: Cell): boolean {
  const stacked = a.x === b.x && a.w === b.w && (a.y + a.h === b.y || b.y + b.h === a.y);
  const beside = a.y === b.y && a.h === b.h && (a.x + a.w === b.x || b.x + b.w === a.x);
  return stacked || beside;
}

type Aim =
  | { group: string; page: number; cell?: undefined; stack?: undefined }
  | { cell: Cell; page: number; group?: undefined; stack?: undefined }
  // Let go on another widget (or a stack): stacked with it (ui/stacks.tsx).
  | { stack: HomeItem; page: number; cell?: undefined; group?: undefined };

/** The tile of [items] under the carrying finger. */
function underFinger(c: Carry, items: HomeItem[]) {
  const g = geometry.value;
  const finger = { x: (c.x - g.pad) / g.cellW, y: (c.y - g.pad) / g.cellH };
  return items.find((i) => {
    const s = seen(i);
    return finger.x >= s.x && finger.x < s.x + s.w && finger.y >= s.y && finger.y < s.y + s.h;
  });
}

/**
 * An app taken out of a folder, let go: back over its own folder it stays in; anywhere else on home it's out - where
 * it's let go, or the first free spot when there's no room there (the host's add takes it out of the folder).
 */
async function dropFromFolder(c: Carry, target: Aim | null) {
  if (underFinger(c, itemsOn(pages.value[page.value]))?.key === c.fromFolder) return;
  tick();
  await addToHome(c.app!, target?.page ?? pages.value[page.value], target?.cell);
}

/**
 * A drawer app let go on home: pinned at its cell, or on a home app or folder pinned and then grouped as a home tile is.
 * The host's add moves an app already on home rather than pinning it twice, so it leaves its old spot as a home -> home
 * drag would.
 */
async function addApp(app: string, target: Aim) {
  if (!target.group) return void (await addToHome(app, target.page, target.cell));
  await powos.home.group(await addToHome(app, target.page), target.group);
}

/** Where a drop at the finger would go: a free cell at the carried size, or an app or folder to group with. */
function aim(c: Carry): Aim | null {
  const n = pages.value[page.value];
  // The app library (the page after the last): nothing lands there.
  return n == null ? null : aimOn(c, n);
}

/** A home app or folder - not a shell tile (the Pow folder, a .pow app: powtiles.ts), which the host's folders don't take. */
const joinable = (i: HomeItem) => (i.kind === "app" || i.kind === "folder") && !isShellTile(i);
/** [c] carries a shell tile (powtiles.ts): from home, or the Pow folder / a .pow app from the launcher or the dock. */
const shellCarry = (c: Carry) => (c.item ? isShellTile(c.item) : !!c.app && !!panelOfApp(c.app));

/** Whether [c] let go on [under] makes (or joins) a folder. */
function groups(c: Carry, under: HomeItem): boolean {
  if (!joinable(under) || shellCarry(c)) return false;
  if (c.item) return c.item.kind === "app";
  // An app carried in from the drawer too (the user, 11-14: one let go on a home app was refused, so folders could only
  // be made from apps already on home). Not a dock or folder carry: their drops unpin / take out. Nor one let go on its
  // own home tile (an app already pinned): the cell check refuses that.
  return !!c.app && !c.fromDock && !c.fromFolder && under.app !== c.app;
}

/** The stored cell on page [n] for a tile let go at [v] on the screen's grid, kept inside the page (or its half). */
function cellAt(v: Cell, n: number): Cell {
  const { rows } = geometry.value, cols = home.value.columns, at = splitOf(n);
  if (at !== null) return toCell(v, at, cols, rows);
  return { ...v, x: Math.max(0, Math.min(cols - v.w, v.x)), y: Math.max(0, Math.min(rows - v.h, v.y)) };
}

/** [aim] on home page [n]. */
function aimOn(c: Carry, n: number): Aim | null {
  const g = geometry.value;
  const size = c.item?.resizable ? { w: c.item.cell!.w, h: c.item.cell!.h } : { w: 1, h: 1 };
  const others = itemsOn(n).filter((i) => i.key !== c.item?.key);
  const under = underFinger(c, others);
  if (under && groups(c, under)) return { group: under.key, page: n };
  if (under && canStack(c.item, under, minCells)) return { stack: under, page: n };
  const cell = cellAt({ x: Math.round((c.x - c.grab.x - g.pad) / g.cellW), y: Math.round((c.y - c.grab.y - g.pad) / g.cellH), ...size }, n);
  return others.some((i) => overlaps(shown(i), cell)) ? null : { cell, page: n };
}

/** The picked tiles carried with [c]'s item, and where each would land: null for a lone tile. */
function partyAim(c: Carry): { party: HomeItem[]; cells: Map<string, Cell> | null; page: number } | null {
  const n = pages.value[page.value];
  const party = partyOf(c.item, itemsOn(c.item?.page ?? n));
  if (!party || n == null) return null;
  const g = geometry.value;
  const lead = c.item!;
  const at = { ...own(lead), x: Math.round((c.x - c.grab.x - g.pad) / g.cellW), y: Math.round((c.y - c.grab.y - g.pad) / g.cellH) };
  // In halves the lead's own stored cell; one grid: as let go, partyCells keeps the party inside.
  const { x, y } = g.split ? cellAt(at, n) : at;
  const others = itemsOn(n).filter((i) => !party.some((p) => p.key === i.key)).map(shown);
  const cells = partyCells(party, { lead, cell: { ...lead.cell!, x, y } }, others, { columns: home.value.columns, rows: g.split ? g.rows + splitOf(n)! : g.rows, shown });
  return { party, cells, page: n };
}

/** Lets the carried party go: every tile to its cell (one after another: the host keeps one layout). */
async function dropParty(t: NonNullable<ReturnType<typeof partyAim>>) {
  if (!t.cells) return;
  tick();
  for (const [key, cell] of t.cells) await placeItem(key, cell, t.page);
}

/** The first free spot of [size] on page [n], its [rows] deep; never through the middle of a page shown in halves. */
function freeSpot(n: number, size: { w: number; h: number }, rows: number): Cell | null {
  const taken = itemsOn(n).map(shown);
  const cols = home.value.columns, at = splitOf(n) ?? 0;
  const across = cols - size.w + 1;
  for (let i = 0; i < across * (rows - size.h + 1); i++) {
    const cell = { x: i % across, y: Math.floor(i / across), ...size };
    const cut = cell.y < at && cell.y + cell.h > at;
    if (!cut && !taken.some((t) => overlaps(t, cell))) return cell;
  }
  return null;
}

/**
 * Where a new tile [wDp] x [hDp] goes (an Android widget from the picker): that many cells (at least one, at most the
 * grid), in the first free spot on the page on screen, else on a later page, else on a new page after the last; and
 * the tile's size in dp at those cells, as it will show.
 */
export function placeNew(wDp: number, hDp: number) {
  const g = geometry.value;
  const cols = home.value.columns;
  const cellW = g.cellW || 60;
  const cellH = g.cellH || 60;
  const rows = storedRows(g) || 8;
  const w = Math.max(1, Math.min(cols, Math.ceil(wDp / cellW)));
  const h = Math.max(1, Math.min(g.rows || 8, Math.ceil(hDp / cellH)));
  const gap = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--gap")) || 6;
  const size = { width: w * cellW - gap, height: h * cellH - gap };
  const used = home.value.pages.length ? home.value.pages : [1];
  const here = pages.value[page.value] ?? used[0];
  for (const n of [here, ...used.filter((p) => p > here)]) {
    const cell = freeSpot(n, { w, h }, rows);
    if (cell) return { page: n, cell, ...size };
  }
  return { page: Math.max(...used) + 1, cell: { x: 0, y: 0, w, h }, ...size };
}

/** [placeNew] in cells (a PowOS app's widget states its size in cells, ui/apppicker.tsx). */
export const placeNewCells = (w: number, h: number) => placeNew(w * (geometry.value.cellW || 60) - 1, h * (geometry.value.cellH || 60) - 1);
stackHooks.spot = placeNewCells;
stackHooks.openPicker = () => void (picker.value = true);

/** A widget's smallest size in cells (an Android widget's from its provider's dp minimum). */
const minCells = (i: HomeItem): [number, number] => (i.appWidget ? appWidgetMin(i) : i.minSize);

/**
 * Starts carrying [what] ({ item } or { app }) with the pointer of [e]: follows it on the window until it lifts, then
 * drops. [grab] is where the finger holds the tile.
 */
export function startCarry(what: { item?: HomeItem; app?: string; fromDock?: boolean; lifted?: boolean; toWindow?: boolean; fromFolder?: string }, e: PointerEvent, grab = { x: 0, y: 0 }) {
  const g = geometry.value;
  carry.value = { ...what, x: e.clientX - g.left, y: e.clientY - g.top, grab };
  // Setting the carry can end it at once: a press within FOLD_GRIP_MS of a fold change is the fold's grip (state.ts
  // endEditByFold clears carry and edit mode in an effect, synchronously) - nothing to follow then. Re-read, it was
  // null and hoverDock -> searchwidget.tsx aimSearch threw (shell inbox 12-06: "Cannot read properties of null").
  const lifted = carry.value;
  if (!lifted) return;
  hoverDock(lifted, e.clientX, e.clientY, false);
  const join = joinSnap();
  let edgeSince = 0;
  const turner = window.setInterval(() => {
    const c = carry.value;
    if (!c) return;
    const side = c.x < EDGE ? -1 : c.x > geometry.value.width - EDGE ? 1 : 0;
    if (!side) return (edgeSince = 0);
    if (!edgeSince) return (edgeSince = Date.now());
    if (Date.now() - edgeSince > PAGE_TURN_MS) {
      const next = page.value + side;
      if (next >= 0 && next < pages.value.length) {
        page.value = next;
      }
      edgeSince = Date.now() + PAGE_TURN_MS;
    }
  }, 50);
  const move = (ev: PointerEvent) => {
    if (ev.pointerId !== e.pointerId || !carry.value) return;
    const geo = geometry.value;
    carry.value = { ...carry.value, x: ev.clientX - geo.left, y: ev.clientY - geo.top };
    // The move can be the fold's grip too (a fold change under the finger mid-carry, state.ts): carry ended, up lets go.
    const c = carry.value;
    if (!c) return;
    // Over the dock, the dock makes room for it (an app; a widget or a folder passes over it).
    hoverDock(c, ev.clientX, ev.clientY);
    // Off the dock, a dock app's ghost shows the half (split screen) or the middle (a window) it would open in.
    hoverOut(c, ev.clientX, ev.clientY);
    hoverFoot(c, ev.clientX, ev.clientY);
    join(c);
  };
  const release = ownTouch(e);
  const up = async (ev: PointerEvent) => {
    if (ev.pointerId !== e.pointerId) return;
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    window.removeEventListener("pointercancel", up);
    release();
    clearInterval(turner);
    await letGo(carry.value, ev);
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
  window.addEventListener("pointercancel", up);
}

/**
 * The carried thing's touch is the carry's until it lifts: its moves are never a scroll (the returned function gives it
 * back). A tile in a pan-y list (the launcher's sections and a letter's apps, a folder's grid) carried mostly up or down
 * was taken by the browser as the list's scroll, which cancels the pointer - letGo saw a pointercancel and opened
 * nothing (e2e 1125-1924, launcher-letter: "dragging a:com.oplus.camera/.Camera out opened no window"; Recent's
 * sideways drag to the middle never showed it). Also on the touch's own target: it stays the target after the launcher
 * closes and unmounts it, and a detached node's touchmoves never reach window.
 */
function ownTouch(e: PointerEvent) {
  const own = (ev: TouchEvent) => void (ev.cancelable && ev.preventDefault());
  const target = e.target instanceof EventTarget && e.target !== window ? e.target : null;
  window.addEventListener("touchmove", own, { capture: true, passive: false });
  target?.addEventListener("touchmove", own as EventListener, { passive: false });
  return () => {
    window.removeEventListener("touchmove", own, true);
    target?.removeEventListener("touchmove", own as EventListener);
  };
}

/** The folder / stack zone under a carry (aim: a group or a stack): a tick as it snaps onto a new one (§7). */
function joinSnap() {
  let joining = "";
  return (c: Carry) => {
    const t = dockAim.peek() || outAim.peek() ? null : aim(c);
    const key = t?.group ?? t?.stack?.key ?? "";
    if (key && key !== joining) tick();
    joining = key;
  };
}

/** [c] let go at [ev] (startCarry): on the foot, the dock, a folder, or home's grid where the finger is. */
async function letGo(c: Carry | null, ev: PointerEvent) {
  // The search widget let go over the foot (the bar's slot, the dock or under it): back in the foot there.
  if (dropSearchOnFoot(c, ev)) return;
  // Picked tiles carried together: onto home only, all or none.
  const party = c && ev.type === "pointerup" ? partyAim(c) : null;
  if (ev.type !== "pointerup" || !c || party) {
    dockAim.value = null;
    outAim.value = null;
    carry.value = null;
    return party && dropParty(party);
  }
  // Let go over the dock: pinned there (dockdrop.ts) - not dropped on home under it.
  const docked = dropOnDock(c, ev.clientX, ev.clientY);
  // Over an app (the taskbar), a dock app let go off the dock opens there: split screen on a half, a window in the middle
  // (dockout.tsx).
  const out = !docked && dropOut(c, ev.clientX, ev.clientY);
  const target = docked || out ? null : aim(c);
  carry.value = null;
  if (docked || out) return;
  // Taken out of the dock and let go off it: unpinned, and on home where it's let go (if there's room there).
  if (c.fromDock && c.app) {
    setDocked(c.app, false);
    tick();
    if (target?.cell) await addHome(c.app, target.page, target.cell);
    return;
  }
  if (c.fromFolder) return dropFromFolder(c, target);
  if (!target) return;
  tick();
  if (c.app) await addApp(c.app, target);
  else if (target.group) await powos.home.group(c.item!.key, target.group);
  else if (target.stack) await dropOnStack(c.item!, target.stack);
  // The search (the dock's button, the foot's pill or its widget) let go on the grid: the bar widget there.
  else if (c.item!.key === SEARCH_KEY) await undockSearch(target.page, target.cell!);
  else await placeItem(c.item!.key, target.cell!, target.page);
}

/**
 * A tile's press: a tap opens, a long press lifts it (and selects it, if it's let go where it is).
 *
 * The hold is the tile's whatever its content does, as an Android launcher's (the razr's no-root log, 11-14: an app
 * island's controls stopPropagation() their pointerdown, as the app template tells them to, so a hold on one never
 * reached here and the widget could never be lifted or resized). So the hold is timed in the CAPTURE phase, before
 * any content handler can stop it; when it fires, the content's gesture is cancelled (a pointercancel to the element
 * that took the press, kept inside the tile) and the pointer moves to the tile, so the content never sees its up and
 * a button under the finger never gets its click. A TAP stays the content's: the tile's own tap needs the press to
 * have reached it in the bubble phase (`reached`), as before - a control that took its pointerdown keeps its taps.
 * Its own chrome (the actions pill, the resize handle) is never a hold.
 */
const TILE_CHROME = ".tile-actions, .resize-handle";
type Press = { x: number; y: number; long: boolean; timer: number; reached: boolean; id: number };
/** The synthetic pointercancel a lift sends the content: the tile keeps it to itself. */
const liftCancels = new WeakSet<Event>();
/** [item]'s hold came ([s], pressed by [e] on [at].target in [at].tile): the content's gesture ends, the pointer is the
 * tile's, the tile goes up. */
function liftTile(item: HomeItem, s: Press, e: PointerEvent, at: { tile: HTMLElement; target: Element | null; grab: { x: number; y: number } }) {
  const { tile, target } = at;
  s.long = true;
  if (target && target !== tile) {
    const c = new PointerEvent("pointercancel", { pointerId: e.pointerId, pointerType: e.pointerType, isPrimary: e.isPrimary, clientX: e.clientX, clientY: e.clientY, bubbles: true });
    liftCancels.add(c);
    target.dispatchEvent(c);
  }
  // A real pointer only (a synthetic one has no capture to move): its move/up now go to the tile, not the control.
  try {
    if (target?.hasPointerCapture?.(e.pointerId)) target.releasePointerCapture(e.pointerId);
    tile.setPointerCapture(e.pointerId);
  } catch {
    /* not an active pointer */
  }
  tick();
  // One of several picked: they go together (partyAim), none of them selected on its own.
  if (!partyOf(item, itemsOn(item.page))) selected.value = item.key;
  // Picking a tile up is editing home: the sheet and the empty page to move it to come with it.
  editing.value = true;
  startCarry({ item }, e, at.grab);
}

/** The press of [item]'s tile (the hold: above); [onTap] its own tap. */
function useTilePress(item: HomeItem, onTap: () => void) {
  const state = useRef<Press | null>(null);
  const disarm = () => {
    if (state.current) clearTimeout(state.current.timer);
  };
  const cancel = () => {
    disarm();
    state.current = null;
  };
  return {
    onPointerDownCapture: (e: PointerEvent) => {
      disarm();
      state.current = null;
      if (e.button || (e.target as Element | null)?.closest?.(TILE_CHROME)) return;
      const tile = e.currentTarget as HTMLElement;
      const r = tile.getBoundingClientRect();
      const at = { tile, target: e.target as Element | null, grab: { x: e.clientX - r.left, y: e.clientY - r.top } };
      const s: Press = { x: e.clientX, y: e.clientY, long: false, timer: 0, reached: false, id: e.pointerId };
      s.timer = window.setTimeout(() => state.current === s && liftTile(item, s, e, at), LONG_PRESS_MS);
      state.current = s;
    },
    // Reached in the bubble phase: no control of the content took the press, its tap is the tile's.
    onPointerDown: () => {
      if (state.current) state.current.reached = true;
    },
    onPointerMoveCapture: (e: PointerEvent) => {
      const s = state.current;
      // Moved before the hold: a swipe (pages, the drawer, a widget's own drag), not the tile's.
      if (s && !s.long && e.pointerId === s.id && Math.hypot(e.clientX - s.x, e.clientY - s.y) > SLOP) cancel();
    },
    // The finger is off before the hold: no lift, whoever takes the up.
    onPointerUpCapture: disarm,
    onPointerUp: (e: PointerEvent) => {
      const s = state.current;
      cancel();
      if (!s || s.long || !s.reached || Math.hypot(e.clientX - s.x, e.clientY - s.y) > SLOP) return;
      // An element of the widget took it (its own onTap, a terminal's focus).
      if (tapTaken(e)) return;
      if (selected.value) selected.value = null;
      // Editing home, a tap picks the tile (or puts it back): picked ones move together, apps make a folder.
      else if (editing.value) toggleChosen(item.key);
      else onTap();
    },
    onPointerCancelCapture: (e: PointerEvent) => {
      // The lift's own cancel to the content: not the tile's press ending.
      if (!liftCancels.has(e)) cancel();
    },
    onPointerCancel: (e: PointerEvent) => {
      // ...and it stays in the tile: home's carry (startCarry) and the page's other pointer watchers never see it.
      if (liftCancels.has(e)) e.stopPropagation();
    },
  };
}

function AppFace({ appKey, label }: { appKey: string; label?: string }) {
  const app = byKey.value.get(appKey);
  return (
    <div class="tile-app">
      {app ? <AppIcon src={app.icon} label={label ?? app.label} app={appKey} /> : <div class="app-icon initials">{(label ?? "?")[0]}</div>}
      <div class="app-label">{label ?? app?.label}</div>
    </div>
  );
}

/** Drawn on a box of its own (a .tile face): what merges with its neighbours. Apps, folders, Android widgets don't. */
// The search widget's pill is its own surface (no box around it, no page glass behind its cells).
const boxed = (i: HomeItem) =>
  i.kind === "widget" || (i.kind === "panel" && i.name !== "search") || (i.kind === "appwidget" && !!i.error);

/**
 * Neighbouring widgets as one surface: for each boxed tile on a page, which of its sides touch another boxed tile (no
 * gap there: the tile reaches its cells' edge) and which of its corners are inside a group (square) - only a group's
 * outer corners stay round. One pass over a grid of the page's cells; recomputed with the page's items.
 */
/** Which tile covers each cell ("x,y" -> key): the boxed ones. */
function cellOwners(items: HomeItem[]) {
  const at = new Map<string, string>();
  for (const i of items.filter(boxed)) {
    const c = seen(i);
    for (let y = c.y; y < c.y + c.h; y++) for (let x = c.x; x < c.x + c.w; x++) at.set(`${x},${y}`, i.key);
  }
  return at;
}

/** A tile's four outside edges as cell runs: top, right, bottom, left. */
function edgesOf(c: Cell) {
  return [
    { x: c.x, y: c.y - 1, dx: 1, dy: 0, n: c.w },
    { x: c.x + c.w, y: c.y, dx: 0, dy: 1, n: c.h },
    { x: c.x, y: c.y + c.h, dx: 1, dy: 0, n: c.w },
    { x: c.x - 1, y: c.y, dx: 0, dy: 1, n: c.h },
  ];
}

/** How many cells of [e] another tile than [key] covers. */
function coveredCells(at: Map<string, string>, key: string, e: { x: number; y: number; dx: number; dy: number; n: number }) {
  let k = 0;
  for (let i = 0; i < e.n; i++) {
    const o = at.get(`${e.x + e.dx * i},${e.y + e.dy * i}`);
    if (o != null && o !== key) k++;
  }
  return k;
}

/**
 * Merged per shared side, [at] holding [i] and only its exact-edge neighbours (joins, M1): a side covered WHOLE by
 * one reaches half the gutter towards it (--jX 1), so the two faces meet as one surface; a side touched over part of
 * it keeps its edge where an unjoined one is (seams then fill the gutter along the shared span, with a rounded inner
 * corner where a group turns). Corners are square where a neighbour continues.
 */
function joinOf(at: Map<string, string>, i: HomeItem): Record<string, number> | null {
  const c = seen(i);
  const edges = edgesOf(c);
  const cover = edges.map((e) => coveredCells(at, i.key, e));
  if (!cover.some((k) => k > 0)) return null;
  const other = (x: number, y: number) => (coveredCells(at, i.key, { x, y, dx: 0, dy: 0, n: 1 }) ? 1 : 0);
  const [r, b] = [c.x + c.w, c.y + c.h];
  const [jt, jr, jb, jl] = cover.map((k, n) => (k === edges[n].n ? 1 : 0));
  return {
    "--jt": jt,
    "--jr": jr,
    "--jb": jb,
    "--jl": jl,
    // The top's light edge only where nothing at all sits above (shell.css): a top touched over PART of it (--jt 0)
    // drew the light across the shared span too - a bright seam line inside the group (design audit, home gap 2).
    "--free-top": cover[0] === 0 ? 1 : 0,
    "--ctl": 1 - Math.max(other(c.x - 1, c.y), other(c.x, c.y - 1)),
    "--ctr": 1 - Math.max(other(r, c.y), other(r - 1, c.y - 1)),
    "--cbr": 1 - Math.max(other(r, b - 1), other(r - 1, b)),
    "--cbl": 1 - Math.max(other(c.x - 1, b - 1), other(c.x, b)),
  };
}

/**
 * A page's items and their joins, the very same objects while nothing they come from changed (the items themselves,
 * the mode): Pages re-renders on every page turn, and with a fresh array and Map each time every page's
 * PageGlass, GroupShadow, Seams and Tile rendered again with equal content (render scan, 10-30: about half their
 * renders in a page swipe needless, PageGlass ~9 ms each in the headless unfolded home).
 */
const pageCache = new Map<number, { items: HomeItem[]; joined: Map<string, Record<string, number>>; mode?: string; at: number | null }>();
function pageItems(n: number) {
  const items = itemsOn(n), mode = document.documentElement.dataset.mode, at = splitOf(n), c = pageCache.get(n);
  if (c && c.mode === mode && c.at === at && c.items.length === items.length && c.items.every((x, i) => x === items[i])) return c;
  const next = { items, joined: joins(items), mode, at };
  pageCache.set(n, next);
  return next;
}

function joins(items: HomeItem[]): Map<string, Record<string, number>> {
  // The desktop's home (powos-shell under Plasma): widgets stay separate surfaces, like plasmoids - never merged.
  if (document.documentElement.dataset.mode === "desktop") return new Map();
  const tiles = items.filter(boxed);
  const out = new Map<string, Record<string, number>>();
  for (const i of tiles) {
    // Only the neighbours whose touching edge matches i's exactly (M1): any other touching tile is a separate one,
    // the normal gap between them, no seam or square corner towards it.
    const mates = tiles.filter((o) => o !== i && matches(seen(i), seen(o)));
    if (!mates.length) continue;
    const j = joinOf(cellOwners([i, ...mates]), i);
    if (j) out.set(i.key, j);
  }
  return out;
}

/**
 * A page's glass (theme.css, ui/glass.ts): ONE frosted wallpaper layer per page, under its tiles, showing only through
 * their faces (a mask of the faces' rounded boxes, made when the page's tiles change - never per frame). The layer is
 * moved the other way as the pages slide (gesture.ts applyTrack, the same transition as the track's), so on the
 * compositor it stays where the wallpaper is while the tiles slide over it. Every page has its own, always: one mounted
 * as its page came near (going home moves home to its first page) had no picture for a frame or two - a blank
 * flash as home showed.
 */
const textured = (i: HomeItem) => boxed(i) || i.kind === "folder";

/** A tile's face on the page: its box less the half gutter on each side not merged whole (grid.tsx joins). */
function faceRect(i: HomeItem, j: Record<string, number>, half: number) {
  const b = box(seen(i));
  return {
    x0: b.left + half * (1 - (j["--jl"] ?? 0)),
    y0: b.top + half * (1 - (j["--jt"] ?? 0)),
    x1: b.left + b.width - half * (1 - (j["--jr"] ?? 0)),
    y1: b.top + b.height - half * (1 - (j["--jb"] ?? 0)),
  };
}

/** A piece of a merged group between two faces: the gutter along a shared span, or an inner corner's fillet. */
export interface Seam {
  kind: "bridge" | "fillet";
  x: number;
  y: number;
  w: number;
  h: number;
  /** fillet: the circle's centre, from the piece's top-left (the corner it rounds is the opposite one). */
  cx?: number;
  cy?: number;
  d: string;
}

/**
 * The pieces that merge two faces touching over PART of an edge (joins): the gutter between them along the shared
 * span only (both faces' extents: edges line up exactly with the faces), and at each end where one face goes on past
 * the other, a fillet rounding the inner corner of the L - so the group reads as one surface, its free edges level.
 */
type Face = { x0: number; y0: number; x1: number; y1: number };
const fx = (n: number) => +n.toFixed(1);

/** A fillet rounding the inner corner at (px, py), opening towards (sx, sy) - none where a face already is. */
function filletAt(p: { px: number; py: number; sx: number; sy: number; r: number }, faces: Face[]): Seam | null {
  const { px, py, sx, sy, r } = p;
  if (r < 1) return null;
  const x = sx > 0 ? px : px - r;
  const y = sy > 0 ? py : py - r;
  // A third tile already there (the corner is inside the group, not where it turns): no fillet over its face.
  if (faces.some((q) => q.x0 < x + r - 0.5 && x + 0.5 < q.x1 && q.y0 < y + r - 0.5 && y + 0.5 < q.y1)) return null;
  const sweep = sx * sy < 0 ? 1 : 0;
  const d = `M${fx(px)} ${fx(py)}L${fx(px + sx * r)} ${fx(py)}A${fx(r)} ${fx(r)} 0 0 ${sweep} ${fx(px)} ${fx(py + sy * r)}Z`;
  return { kind: "fillet", x, y, w: r, h: r, cx: sx > 0 ? r : 0, cy: sy > 0 ? r : 0, d };
}

/** Do B's cells start where A's end, under A (or right of it when [vertical]), overlapping along the seam? */
function meets(a: Cell, b: Cell, vertical: boolean) {
  if (vertical) return b.x === a.x + a.w && b.y < a.y + a.h && a.y < b.y + b.h;
  return b.y === a.y + a.h && b.x < a.x + a.w && a.x < b.x + b.w;
}

/** The pieces between faces A and B meeting over a seam: the gutter along the shared span, the inner corners' fillets. */
function seamPieces(fa: Face, fb: Face, vertical: boolean, ctx: { radius: number; faces: Face[] }): Seam[] {
  // Along the seam (u) and across it.
  const [a0, a1, b0, b1] = vertical ? [fa.y0, fa.y1, fb.y0, fb.y1] : [fa.x0, fa.x1, fb.x0, fb.x1];
  const [aEnd, bStart] = vertical ? [fa.x1, fb.x0] : [fa.y1, fb.y0];
  const u0 = Math.max(a0, b0);
  const u1 = Math.min(a1, b1);
  if (u1 - u0 < 1) return [];
  const out: (Seam | null)[] = [];
  const gap = bStart - aEnd;
  if (gap > 0.5) {
    const [x, y, w, h] = vertical ? [aEnd, u0, gap, u1 - u0] : [u0, aEnd, u1 - u0, gap];
    out.push({ kind: "bridge", x, y, w, h, d: `M${fx(x)} ${fx(y)}H${fx(x + w)}V${fx(y + h)}H${fx(x)}Z` });
  }
  // The ends: where A goes on past B, the inner corner is on B's side of A's edge; where B goes on, on A's side.
  const r = Math.min(ctx.radius, (u1 - u0) / 2);
  const at = (end: number, across: number, sAcross: number, s: number) =>
    filletAt(vertical ? { px: across, py: end, sx: sAcross, sy: s, r } : { px: end, py: across, sx: s, sy: sAcross, r }, ctx.faces);
  const aOn = [a0 < u0 - 0.5, a1 > u1 + 0.5];
  const bOn = [b0 < u0 - 0.5, b1 > u1 + 0.5];
  [u0, u1].forEach((end, k) => {
    const s = k ? 1 : -1;
    if (aOn[k] && !bOn[k]) out.push(at(end, aEnd, 1, s));
    if (bOn[k] && !aOn[k]) out.push(at(end, bStart, -1, s));
  });
  return out.filter((p): p is Seam => !!p);
}

/**
 * The pieces that merge two faces touching over PART of an edge (joins): the gutter between them along the shared
 * span only (both faces' extents: edges line up exactly with the faces), and at each end where one face goes on past
 * the other, a fillet rounding the inner corner of the L - so the group reads as one surface, its free edges level.
 */
function seams(items: HomeItem[], joined: Map<string, Record<string, number>>, lifted: string | undefined, geo: { half: number; radius: number }): Seam[] {
  const on = items.filter((i) => boxed(i) && i.key !== lifted && joined.has(i.key));
  const face = new Map(on.map((i) => [i.key, faceRect(i, joined.get(i.key)!, geo.half)]));
  const ctx = { radius: geo.radius, faces: [...face.values()] };
  const out: Seam[] = [];
  for (const A of on)
    for (const B of on)
      for (const vertical of [false, true])
        if (A !== B && matches(seen(A), seen(B)) && meets(seen(A), seen(B), vertical)) out.push(...seamPieces(face.get(A.key)!, face.get(B.key)!, vertical, ctx));
  return out;
}

/** The faces' rounded boxes on a page, as SVG path data: all of them, and those in a merged group; the extent. */
function faces(items: HomeItem[], joined: Map<string, Record<string, number>>, lifted: string | undefined) {
  const css = getComputedStyle(document.documentElement);
  const half = (parseFloat(css.getPropertyValue("--gap")) || 8) / 2;
  const radius = parseFloat(css.getPropertyValue("--radius")) || 12;
  let w = 1;
  let h = 1;
  const paths: string[] = [];
  const grouped: string[] = [];
  for (const i of items) {
    if (!textured(i) || i.key === lifted) continue;
    const j = joined.get(i.key) ?? {};
    const { x0, y0, x1, y1 } = faceRect(i, j, half);
    const [tl, tr, br, bl] = ["--ctl", "--ctr", "--cbr", "--cbl"].map((k) => radius * (j[k] ?? 1));
    const f = (n: number) => +n.toFixed(1);
    const d =
      `M${f(x0 + tl)} ${f(y0)}H${f(x1 - tr)}A${tr} ${tr} 0 0 1 ${f(x1)} ${f(y0 + tr)}V${f(y1 - br)}A${br} ${br} 0 0 1 ${f(x1 - br)} ${f(y1)}` +
      `H${f(x0 + bl)}A${bl} ${bl} 0 0 1 ${f(x0)} ${f(y1 - bl)}V${f(y0 + tl)}A${tl} ${tl} 0 0 1 ${f(x0 + tl)} ${f(y0)}Z`;
    paths.push(d);
    if (joined.has(i.key)) grouped.push(d);
    w = Math.max(w, Math.ceil(x1));
    h = Math.max(h, Math.ceil(y1));
  }
  // The seam pieces are face too: the picture shows through them, the group's shadow falls round them.
  for (const p of seams(items, joined, lifted, { half, radius })) {
    paths.push(p.d);
    grouped.push(p.d);
  }
  return { all: paths.join(""), grouped: grouped.join(""), w, h };
}

/** The seam pieces as surfaces (a .tile each: the compositor's glass region and the tint, as a face's). */
const Seams = memo(function Seams({ items, joined }: { items: HomeItem[]; joined: Map<string, Record<string, number>> }) {
  if (!joined.size) return null;
  const css = getComputedStyle(document.documentElement);
  const half = (parseFloat(css.getPropertyValue("--gap")) || 8) / 2;
  const radius = parseFloat(css.getPropertyValue("--radius")) || 12;
  const list = seams(items, joined, carry.value?.item?.key, { half, radius });
  return (
    <>
      {list.map((p) => (
        <div
          key={`${p.kind}${p.x},${p.y}`}
          class={`tile seam ${p.kind}`}
          style={{
            left: `${p.x}px`,
            top: `${p.y}px`,
            width: `${p.w}px`,
            height: `${p.h}px`,
            ...(p.kind === "fillet" ? { "--fx": `${p.cx}px`, "--fy": `${p.cy}px`, "--fr": `${p.w}px` } : {}),
          }}
        />
      ))}
    </>
  );
});

function faceMask(items: HomeItem[], joined: Map<string, Record<string, number>>, lifted: string | undefined) {
  const f = faces(items, joined, lifted);
  if (!f.all) return null;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${f.w}" height="${f.h}" viewBox="0 0 ${f.w} ${f.h}"><path d="${f.all}"/></svg>`;
  return { "--glass-mask": `url("data:image/svg+xml,${encodeURIComponent(svg)}")`, "--glass-mask-size": `${f.w}px ${f.h}px` };
}

/**
 * A merged group's --lift (theme.css) as one surface's: the shadow under the GROUP's outline, not under each tile
 * (each tile's own would fall on its neighbours, through them). One static SVG per page, drawn when its tiles change:
 * the group outlines, blurred and dropped, cut away wherever a face is. The light top edge is the tiles' own
 * (shell.css .home-tile.joined: only where a tile's top is the group's).
 */
function GroupShadow({ items, joined, id }: { items: HomeItem[]; joined: Map<string, Record<string, number>>; id: string }) {
  const f = faces(items, joined, carry.value?.item?.key);
  if (!f.grouped) return null;
  const W = f.w + 40;
  const H = f.h + 40;
  return (
    <svg class="group-shadow" width={W} height={H} viewBox={`0 0 ${W} ${H}`} aria-hidden="true">
      <defs>
        <filter id={`gs-${id}`} x="-10%" y="-10%" width="120%" height="120%">
          <feGaussianBlur stdDeviation="7" />
        </filter>
        {/* The faces cut out stroked too: two faces meeting at a fractional pixel each antialias their shared edge, and the
            shadow showed through between merged tiles as a dark hairline. */}
        <mask id={`gm-${id}`} maskUnits="userSpaceOnUse" x="0" y="0" width={W} height={H}>
          <rect width={W} height={H} fill="#fff" />
          <path d={f.all} fill="#000" stroke="#000" stroke-width="1" />
        </mask>
      </defs>
      <g mask={`url(#gm-${id})`}>
        <path d={f.grouped} fill="rgb(0 0 0 / 0.42)" transform="translate(0 7)" filter={`url(#gs-${id})`} />
      </g>
    </svg>
  );
}

function PageGlass({ items, joined }: { items: HomeItem[]; joined: Map<string, Record<string, number>> }) {
  // The gesture owns both transforms. Initialize newly mounted glass before paint without a render resetting a drag.
  useLayoutEffect(() => applyTrack());
  const mask = faceMask(items, joined, carry.value?.item?.key);
  if (!mask) return null;
  const g = geometry.peek();
  return (
    <div class="page-glass" style={mask}>
      <div class="page-glass-img" style={{ "--pg-left": `${g.left}px`, "--pg-top": `${g.top}px` }} />
    </div>
  );
}

/** A widget being composed: no drag/resize/edit-mode (it isn't a real home item yet), just a tap to see progress. */
function CreationTile({ item }: { item: HomeItem }) {
  const id = creationIdOf(item.key);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const state = id ? creationWidgets.value.byId.get(id) : undefined;
  const b = box(seen(item));
  if (!state) return null;
  return (
    <div
      class="home-tile panel"
      data-key={item.key}
      ref={ref}
      style={{ left: `${b.left}px`, top: `${b.top}px`, width: `${b.width}px`, height: `${b.height}px` }}
      onClick={() => setOpen(true)}
    >
      <SkeletonWidgetTile state={state} />
      {open && (
        <PendingDetailSheet
          anchor={ref.current}
          state={state}
          onClose={() => setOpen(false)}
          onDiscard={state.status === "failed" ? () => (setOpen(false), discardWidgetCreation(id!)) : undefined}
        />
      )}
    </div>
  );
}

/**
 * A page's own content, cut where its web windows' bodies are: its own component, so a window moved or resized
 * re-renders this one div's style - not Pages and with it every page's tiles (render scan 10-30: Pages, 8 Fragment and 6
 * AppCell renders on every frame of a window drag; its children are Pages' vnodes, unchanged, so Preact skips them).
 */
function PageUnder({ n, children }: { n: number; children: ComponentChildren }) {
  return (
    <div class="page-under" style={underWindows(n)}>
      <div class="page-under-in">{children}</div>
    </div>
  );
}

/** Dispatches a page's item to its tile (the map call site, never inside Tile itself - keeping Tile's own branching
 * where it already was, under the complexity lint). */
const renderTile = (item: HomeItem, join?: Record<string, number>) =>
  item.kind === "panel" && item.name === "creation" ? <CreationTile key={item.key} item={item} /> : <Tile key={item.stack ?? item.key} item={item} join={join} />;

/** A merged tile's classes: joined, and free-top when nothing sits above any of its top (shell.css: its light edge). */
const joinClass = (join?: Record<string, number>) => (!join ? "" : join["--free-top"] ? "joined free-top" : "joined");

/** An OWL widget's face: its error, its wait for Linux, or the widget. */
function WidgetFace({ item, isSelected }: { item: HomeItem; isSelected: boolean }) {
  const body = item.error ? (
    <>
      <div class="widget-name">{item.name}</div>
      <div class="widget-error">{item.error}</div>
    </>
  ) : item.linux ? (
    <LinuxWait item={item} />
  ) : (
    <OwlWidget widget={item.key} cells={shown(item)} />
  );
  return <div class={`tile widget-face ${isSelected ? "focused" : ""}`}>{body}</div>;
}

/** A shell panel's face, by name. */
function PanelFace({ item }: { item: HomeItem }) {
  if (item.name === "agents") return <AgentsPanel item={item} />;
  if (isDeskPanel(item.name)) return <DeskPanelFace item={item} />;
  if (item.name?.startsWith("app:")) return <Island item={item} />;
  if (item.name === "recents") return <RecentsPanel item={item} />;
  return item.name === "search" ? <SearchPanel /> : null;
}

/** What a tile shows inside its box, by kind (a stack's member draws the same, in the stack's slot). */
function TileFace({ item, isSelected }: { item: HomeItem; isSelected: boolean }) {
  switch (item.kind) {
    case "widget":
      return <WidgetFace item={item} isSelected={isSelected} />;
    case "appwidget":
      return <AppWidgetBody item={item} />;
    case "panel":
      return <PanelFace item={item} />;
    case "app":
      return <AppFace appKey={item.app!} label={item.label} />;
    case "folder":
      return <FolderFace item={item} />;
  }
}

/** A tile's classes: its kind, picked/selected/opened/lifted, merged. */
const tileClass = (item: HomeItem, at: { isSelected: boolean; lifted: boolean; join?: Record<string, number> }) =>
  `home-tile ${item.kind} ${at.isSelected ? "selected" : ""} ${isChosen(item.key) ? "chosen" : ""} ${morphing.value === item.key ? "opened" : ""} ${at.lifted ? "lifted" : ""} ${item.stack ? "stacked" : ""} ${joinClass(at.join)}`;

/** Is [item]'s tile carried (itself, or picked with the carried one)? */
const isLifted = (item: HomeItem) => {
  const c = carry.value;
  return c?.item?.key === item.key || (!!c?.item && isChosen(item.key) && isChosen(c.item.key));
};

/** A stack's members as its tiles: each in the stack's slot (the top's cell), its own item otherwise. */
const stackMembers = (top: HomeItem) => membersOf(top.stack!).map((m) => (m.key === top.key ? top : { ...m, cell: top.cell, page: top.page }));

function Tile({ item, join }: { item: HomeItem; join?: Record<string, number> }) {
  const press = useTilePress(item, () => {
    if (item.kind === "app") launch(item.app!);
    else if (item.kind === "folder") folder.value = item.key;
    // The widget's own onTap - a terminal's opens its screen, the shell full size.
    else if (item.kind === "widget") powos.widgets.tap(item.key);
    // The Agents widget: its screen (a line's tap opens it on that agent).
    else if (item.kind === "panel" && item.name === "agents") openAgents();
    // A PowOS app's island takes its own taps (ui/island.tsx).
    // An Android widget's taps are its own (appwidget.tsx).
  });
  const lifted = isLifted(item);
  const isSelected = selected.value === item.key;
  const b = box(seen(item));
  const chrome = isSelected && !lifted;
  return (
    <div
      class={tileClass(item, { isSelected, lifted, join })}
      /* Its key: what finds it from outside (the pet perches on a tile by it - ui/petperch.ts). */
      data-key={item.key}
      style={{ left: `${b.left}px`, top: `${b.top}px`, width: `${b.width}px`, height: `${b.height}px`, ...join }}
      {...press}
    >
      {item.stack ? <StackFaces id={item.stack} members={stackMembers(item)} face={(m) => <TileFace item={m} isSelected={isSelected} />} /> : <TileFace item={item} isSelected={isSelected} />}
      {chrome && <Actions item={item} inside={!roomAbove(item)} />}
      {chrome && item.resizable && <ResizeHandle item={item} />}
    </div>
  );
}

/**
 * Is the row just above [item] free (no tile over any of its columns, and not the page's top row, under the status
 * bar)? Its edit actions sit there then; otherwise inside its own top edge, so the pill never covers the widget above
 * (R3, 2026-10-28 "the remove pill covers the widget above").
 */
function roomAbove(item: HomeItem): boolean {
  const c = seen(item);
  if (c.y === 0) return false;
  const row = { x: c.x, y: c.y - 1, w: c.w, h: 1 };
  return !itemsOn(item.page).some((o) => o.key !== item.key && overlaps(seen(o), row));
}

function Actions({ item, inside }: { item: HomeItem; inside: boolean }) {
  return (
    <div class={`tile-actions tile ${inside ? "inside" : ""}`} onPointerDown={(e) => e.stopPropagation()} onPointerUp={(e) => e.stopPropagation()}>
      {item.appWidget?.reconfigurable && (
        <button
          onClick={() => {
            selected.value = null;
            powos.appWidgets.configure(item.appWidget!.id);
          }}
        >
          settings
        </button>
      )}
      {item.stack ? (
        <button
          onClick={() => {
            selected.value = null;
            editStack.value = item.stack!;
          }}
        >
          edit stack
        </button>
      ) : (
        stackable(item) && (
          <button onClick={() => startAddToStack(item.key)}>add to stack</button>
        )
      )}
      {item.key === SEARCH_KEY ? (
        // The search widget is never removed (the drawer needs it): it goes back to the bar.
        <button
          onClick={() => {
            selected.value = null;
            void putBackInBar();
          }}
        >
          put back in bar
        </button>
      ) : (
        <button
          class="danger"
          onClick={async () => {
            selected.value = null;
            await powos.home.remove(item.key);
          }}
        >
          remove
        </button>
      )}
    </div>
  );
}

/**
 * An Android widget's smallest size in this grid's cells: the fewest whose tile (cells less the gap) covers its
 * provider's minimum, as a launcher's ceil((dp + gap) / cell) - with the real cell size, which the host doesn't know.
 */
function appWidgetMin(item: HomeItem): [number, number] {
  const g = geometry.value;
  const gap = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--gap")) || 6;
  const [w, h] = item.appWidget!.minDp;
  const cells = (dp: number, cell: number) => Math.max(1, Math.ceil((dp + gap) / (cell || 60) - 0.05));
  return [cells(w, g.cellW), cells(h, g.cellH)];
}

/** Drag the corner: the widget grows or shrinks by whole cells, never under its minimum or onto another tile. */
function ResizeHandle({ item }: { item: HomeItem }) {
  const [size, setSize] = useState<Cell | null>(null);
  // From the span it shows, that's the corner under the finger.
  const cell0 = shown(item);
  // An Android widget: its provider's minimum, and only the sides its resize mode moves.
  const aw = item.appWidget;
  const min = aw ? appWidgetMin(item) : item.minSize;
  const fit = (e: PointerEvent): Cell | null => {
    const g = geometry.value;
    const b = box(inView(cell0, item.page));
    const at = splitOf(item.page);
    const foot = at === null ? g.rows : cell0.y < at ? at : at + g.rows;
    let w = Math.max(min[0], Math.min(home.value.columns - cell0.x, Math.round((e.clientX - g.left - b.left) / g.cellW)));
    let h = Math.max(min[1], Math.min(foot - cell0.y, Math.round((e.clientY - g.top - b.top) / g.cellH)));
    if (aw?.resize === "vertical") w = cell0.w;
    if (aw?.resize === "horizontal") h = cell0.h;
    const cell = { ...cell0, w, h };
    return itemsOn(item.page).some((i) => i.key !== item.key && overlaps(shown(i), cell)) ? null : cell;
  };
  const b = box(inView(cell0, item.page));
  const n = size && box(inView(size, item.page));
  // Kept out of the host's right edge handle (EdgeGestures.kt: a finger down within its width of the right edge, lower
  // half, is the native gesture monitor's - it pilfers the touch, so the handle got only a cancel): a tile at the
  // right column had its corner there. Shifted in until its right side clears the zone.
  // HACK: the zone's width is the default 18dp (+4 slack), not the user's setting (8-40dp); the real fix is the host
  // telling the shell its edge zones (or excluding the handle's rect, as homePull's exclude does for the pull).
  const inset = Math.max(0, geometry.value.left + b.left + b.width + 6 - (innerWidth - 22));
  return (
    <div
      class="resize-handle"
      style={inset ? { right: `${inset - 6}px` } : undefined}
      onPointerDown={(e) => {
        e.stopPropagation();
        (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => e.buttons && setSize(fit(e) ?? size)}
      onPointerUp={async (e) => {
        e.stopPropagation();
        const cell = fit(e) ?? size;
        setSize(null);
        if (cell) await placeItem(item.key, cell, item.page);
      }}
    >
      {n && <div class="resize-preview" style={{ width: `${n.width}px`, height: `${n.height}px`, left: `${-b.width + 18 + inset}px`, top: `${-b.height + 18}px` }} />}
    </div>
  );
}

/** Where a carried tile would land on home: its spot outlined (none over the dock - it goes there). */
function Preview() {
  const c = carry.value;
  if (!c) return null;
  const party = partyAim(c);
  if (party) return <>{[...(party.cells ?? new Map<string, Cell>()).entries()].map(([key, cell]) => <Spot key={key} cell={inView(shownCell(party.party, key, cell), party.page)} />)}</>;
  // Over the dock it goes there; aimed off it as a window (dockout.tsx's ghost) it opens there: no home spot either way.
  const target = dockAim.value || outAim.value ? null : aim(c);
  return target && <AimSpot target={target} />;
}

/** Where a drop lands: a free cell outlined, or - let go on a widget - that widget's box marked as a stack to be. */
function AimSpot({ target }: { target: Aim }) {
  const cell = target.stack ? seen(target.stack) : target.cell && inView(target.cell, target.page);
  if (!cell) return null;
  const b = box(cell);
  return <div class={`drop-spot ${target.stack ? "stack-aim" : ""}`} style={{ left: `${b.left}px`, top: `${b.top}px`, width: `${b.width}px`, height: `${b.height}px` }} />;
}

/** A picked tile's landing cell as it shows (apps and folders 1x1). */
const shownCell = (party: HomeItem[], key: string, cell: Cell) => shown({ ...party.find((i) => i.key === key)!, cell });

function Spot({ cell }: { cell: Cell }) {
  const spot = box(cell);
  return <div class="drop-spot" style={{ left: `${spot.left}px`, top: `${spot.top}px`, width: `${spot.width}px`, height: `${spot.height}px` }} />;
}

/**
 * What the picked tiles can do together, over them (under them when they're at the top): 2+ apps go into one folder,
 * opened at once so it can be named. Only at rest - not while a finger draws or carries.
 */
function ChosenActions() {
  // Edit mode first: outside it this reads nothing else, so a page change doesn't re-render it (render scan 11-23).
  if (!editing.value) return null;
  const n = pages.value[page.value];
  const items = itemsOn(n).filter((i) => isChosen(i.key));
  if (!editing.value || items.length < 2 || carry.value || marquee.value || !folderable(items)) return null;
  const boxes = items.map((i) => box(seen(i)));
  const top = Math.min(...boxes.map((b) => b.top));
  const bottom = Math.max(...boxes.map((b) => b.top + b.height));
  const left = Math.min(...boxes.map((b) => b.left));
  const above = top > 56;
  const stop = (e: Event) => e.stopPropagation();
  return (
    <div class="tile-actions tile chosen-actions" style={{ left: `${left}px`, top: above ? `${top - 52}px` : `${bottom + 4}px`, bottom: "auto" }} onPointerDown={stop} onPointerUp={stop}>
      <button
        class="group-folder"
        onClick={async () => {
          const made = await groupIntoFolder(items);
          chosen.value = [];
          if (made) folder.value = made;
        }}
      >
        group into folder
      </button>
    </div>
  );
}

/** The selection rectangle being drawn on empty space (homeselect.ts): only while a finger draws it. */
function Marquee() {
  const r = marquee.value;
  if (!r) return null;
  const [l, t] = [Math.min(r.x0, r.x1), Math.min(r.y0, r.y1)];
  return <div class="marquee" style={{ left: `${l}px`, top: `${t}px`, width: `${Math.abs(r.x1 - r.x0)}px`, height: `${Math.abs(r.y1 - r.y0)}px` }} />;
}

/** The other picked tiles carried with the lead one, where they sit beside it. */
function PartyGhosts({ c }: { c: Carry }) {
  const party = partyOf(c.item, itemsOn(c.item?.page ?? 0));
  if (!party) return null;
  const g = geometry.value;
  const lead = box(seen(c.item!));
  return (
    <>
      {party
        .filter((i) => i.key !== c.item!.key)
        .map((i) => {
          const b = box(seen(i));
          return (
            <div class="carried" key={i.key} style={{ transform: `translate3d(${g.left + c.x - c.grab.x + b.left - lead.left}px, ${g.top + c.y - c.grab.y + b.top - lead.top}px, 0) scale(1.06)`, width: `${b.width}px`, height: `${b.height}px` }}>
              <Face item={i} />
            </div>
          );
        })}
    </>
  );
}

/**
 * One page's content, re-rendered by its own items and windows only: a page change re-renders Pages (each page's
 * "away" class) and stops here - it used to rebuild every page's PageUnder, Seams and tile list on each swipe (render
 * scan 11-23, perf-1795459755191: Seams 37 of 38 renders needless, PageUnder 76, Fragment 429).
 */
const PageContent = memo(function PageContent({ n }: { n: number }) {
  const { items: on, joined } = pageItems(n);
  return (
    <>
      {/* The page's own content, cut where its web windows' bodies are (the app shows there, under home's
          pixels: ui/webwindows.tsx "Element model"); the windows are above it, in z by DOM order. */}
      <PageUnder n={n}>
        <PageGlass items={on} joined={joined} />
        <GroupShadow items={on} joined={joined} id={String(n)} />
        <Seams items={on} joined={joined} />
        {on.map((item) => renderTile(item, joined.get(item.key)))}
      </PageUnder>
      <WebWindowsOn page={n} />
    </>
  );
});

/** A carried tile's face: an app's icon, else its name on a plain face. */
function Face({ item }: { item: HomeItem }) {
  if (item.kind === "app") return <AppFace appKey={item.app!} label={item.label} />;
  return (
    <div class="tile widget-face focused">
      <div class="widget-name">{item.kind === "folder" ? folderName(item.key) : item.name}</div>
    </div>
  );
}

/** The open folder (ui/folderview.tsx), over all of home as Carried is: its frost covers the whole screen. */
export const Folders = () => <FolderView onHold={(app, from, e, grab) => startCarry({ app, fromFolder: from }, e, grab)} />;

/**
 * The carried tile itself, under the finger: a layer over all of home (home.tsx), not inside the pages, which clip
 * at their foot - an app carried down to the dock stays in sight over it.
 */
export function Carried() {
  const c = carry.value;
  if (!c) return null;
  const g = geometry.value;
  const size = c.item?.resizable ? c.item.cell! : { w: 1, h: 1 };
  return (
    <>
      <div
        class="carried"
        style={{ transform: `translate3d(${g.left + c.x - c.grab.x}px, ${g.top + c.y - c.grab.y}px, 0) scale(1.06)`, width: `${size.w * g.cellW}px`, height: `${size.h * g.cellH}px` }}
      >
        {c.app ? <AppFace appKey={c.app} /> : <Face item={c.item!} />}
      </div>
      <PartyGhosts c={c} />
    </>
  );
}

/** A press on the page itself, not on a tile. */
const onEmpty = (e: Event) => {
  const t = e.target as HTMLElement;
  return t.classList.contains("page") || t.classList.contains("page-track") || t.classList.contains("pages");
};

/**
 * Home's empty space: held, it's edit mode (state.ts editing - the home menu's sheet, an empty page to fill); a tap
 * ends a tile's edit, then edit mode, as on a stock launcher.
 */
/** [down]: the press's input timestamp (the event clock: a hold's timer can run late, the finger's events don't). */
type EmptyPress = { x: number; y: number; timer: number; long: boolean; at: number; armed: number; down: number };

/**
 * Editing, a finger moved on empty space draws the selection rectangle (homeselect.ts) when it was held still first
 * (then home's swipes hold off from that moment: gesture.ts held) or went up/down first; sideways at once it's the pages'.
 */
function marqueeFrom(p: EmptyPress, e: PointerEvent) {
  const dwelt = performance.now() - p.at >= MARQUEE_DWELL;
  if (!editing.value || !(dwelt || Math.abs(e.clientY - p.y) > Math.abs(e.clientX - p.x))) return;
  const g = geometry.value;
  const n = pages.value[page.value];
  // The app library has no tiles to pick.
  if (n == null) return;
  startMarquee(e, p, { origin: { left: g.left, top: g.top }, items: () => itemsOn(n), boxOf: (i) => box(seen(i)) });
}

function useEmptyPress() {
  const s = useRef<EmptyPress | null>(null);
  const cancel = () => {
    if (s.current) clearTimeout(s.current.timer);
    if (s.current) clearTimeout(s.current.armed);
    // Armed but never drawn: home's swipes are home's again.
    if (s.current?.armed && !marquee.value) held.value = false;
    s.current = null;
  };
  return {
    onPointerDown: (e: PointerEvent) => {
      if (e.button || !onEmpty(e) || drawerOpen.value) return;
      const p = { x: e.clientX, y: e.clientY, timer: 0, long: false, at: performance.now(), armed: 0, down: eventTime(e) };
      // Already editing: a hold arms the rectangle instead (nothing more to start).
      if (editing.value) p.armed = window.setTimeout(() => (held.value = true), MARQUEE_DWELL);
      else
        p.timer = window.setTimeout(() => {
          p.long = true;
          // Held with the fold changing (EM2), by the input's clock: the grip, not edit mode - its release is no tap either.
          if (heldDuringFold(p.down + LONG_PRESS_MS)) return;
          tick();
          selected.value = null;
          editing.value = true;
        }, LONG_PRESS_MS);
      s.current = p;
    },
    onPointerMove: (e: PointerEvent) => {
      const p = s.current;
      if (!p || Math.hypot(e.clientX - p.x, e.clientY - p.y) <= SLOP) return;
      // The hold's timer ran late (a busy main thread: the moves were queued behind it) - by the input's own clock the
      // finger moved before the hold, so it's the swipe it was, not edit mode (E2E1: a swipe up opened edit mode).
      if (p.long && eventTime(e) - p.down < LONG_PRESS_MS) (editing.value = false), (p.long = false);
      // Moved: a swipe (pages, the drawer), not a hold - or, editing, the rectangle.
      if (p.long) return;
      marqueeFrom(p, e);
      cancel();
    },
    onPointerUp: (e: PointerEvent) => {
      const p = s.current;
      cancel();
      if (!p || p.long || Math.hypot(e.clientX - p.x, e.clientY - p.y) > SLOP) return;
      if (selected.value) selected.value = null;
      else if (chosen.value.length) chosen.value = [];
      else if (editing.value) editing.value = false;
    },
    onPointerCancel: cancel,
  };
}

/**
 * The grid measured from the pages element: on a resize, and when home is shown again or turned/folded (back from an
 * app that ran in landscape the pages had been measured at its size while hidden) - at once and after the window settles.
 */
function useMeasured(el: { current: HTMLDivElement | null }) {
  useEffect(() => {
    const again = () => el.current && measure(el.current, home.value.columns);
    const ro = new ResizeObserver(again);
    ro.observe(el.current!);
    const shown = () => {
      if (document.hidden) return;
      again();
      requestAnimationFrame(() => requestAnimationFrame(again));
      setTimeout(again, 400);
    };
    document.addEventListener("visibilitychange", shown);
    addEventListener("pageshow", shown);
    addEventListener("orientationchange", shown);
    addEventListener("resize", shown);
    return () => {
      ro.disconnect();
      document.removeEventListener("visibilitychange", shown);
      removeEventListener("pageshow", shown);
      removeEventListener("orientationchange", shown);
      removeEventListener("resize", shown);
    };
  }, []);
}

/** An Android widget's tile body: the placeholder while it's being added, its error, or its frames. */
/**
 * A widget whose commands need Linux while it isn't there: what it needs, never an empty tile (2026-11-03: on a phone
 * without root every such widget drew nothing). "image": the PowOS Linux image isn't downloaded - the tile's tap
 * (powos.widgets.tap) opens the download; "starting": it's installed and on its way up.
 */
function LinuxWait({ item }: { item: HomeItem }) {
  const l = item.linux!;
  return (
    <div class="widget-linux">
      <div class="widget-name">{item.name}</div>
      {l.state === "image" ? (
        <>
          <div class="muted">needs the PowOS Linux image</div>
          <div class="widget-linux-get">{l.mb ? `Download (${l.mb} MB)` : "Download"}</div>
        </>
      ) : (
        <div class="muted">starting PowOS Linux…</div>
      )}
    </div>
  );
}

function AppWidgetBody({ item }: { item: HomeItem }) {
  if (item.pending) {
    return (
      <div class="tile widget-face">
        <div class="widget-name">{item.name}</div>
        <div class="widget-error">{item.pending}</div>
        <progress />
      </div>
    );
  }
  if (!item.error) return <AppWidgetFace item={item} />;
  return (
    <div class="tile widget-face">
      <div class="widget-name">{item.name}</div>
      <div class="widget-error">{item.error}</div>
    </div>
  );
}

export function Pages() {
  const el = useRef<HTMLDivElement>(null);
  const emptyPress = useEmptyPress();
  useMeasured(el);
  // Tiles reaching further down add rows: re-measure then. (Not on the drawer opening or closing: nothing of home's
  // layout changes with it - shell.css .launcher - and reading drawerOpen here re-rendered every page, its glass mask
  // rebuilt, at each open and close.)
  useEffect(() => void (el.current && measure(el.current, home.value.columns)), [home.value]);
  // Items without a cell yet (a widget from the store, an app pinned from a menu): the host gives them the first free
  // spot, once the grid's rows are known - as the Compose home does laying a page out.
  const rows = storedRows(geometry.value);
  useEffect(() => {
    if (rows > 0 && home.value.items.some((i) => !i.cell)) powos.home.arrange(home.value.columns, rows);
  }, [home.value, rows]);
  useEffect(loadFolderNames, []);
  useEffect(loadStacks, []);
  useEffect(watchCreations, []);
  // The recent apps row, once, as a widget of home's (ui/recentwidget.tsx), at the bottom of the first page.
  useEffect(() => void migrateRecents(rows), [rows]);
  // Also each render: a page's glass layer just mounted takes the track's place at once.
  useEffect(() => applyTrack());
  const list = pages.value;
  // The app library is the page after them (ui/library.tsx).
  if (page.value > list.length) page.value = list.length;
  // Widgets on the page on screen (and beside it) run their sources; the rest pause.
  useEffect(() => void powos.widgets.page(list[page.value] ?? 1), [page.value, list.join()]);
  return (
    <div class="pages" ref={el} {...emptyPress}>
      {/* Its position and transition are gesture.ts's (applyTrack), never a render's. */}
      <div class="page-track">
        {list.map((n, i) => (
          // Not the page on screen: its animations pause (shell.css .page.away).
          <div class={i === page.value ? "page" : "page away"} key={n}>
            <PageContent n={n} />
          </div>
        ))}
        <LibraryPage here={page.value === list.length} />
      </div>
      <Preview />
      <Marquee />
      <ChosenActions />
    </div>
  );
}
