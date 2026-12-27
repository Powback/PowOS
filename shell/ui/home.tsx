/**
 * Home: the pages; the launcher panel - the recent apps bar, which a swipe up grows into the drawer: the recent row
 * rides the top edge as it follows the finger, and all the apps unfold under it - one component, the bar is the
 * launcher's head; the search bar; and under it the dock, the apps pinned to stay at hand (as on iOS).
 *
 * The panel's openness (gesture.ts) is one number, --p, on the stage: the frame's top edge and the clip that reveals
 * the drawer move with it in CSS, so a frame of the swipe moves an edge, not a re-laid-out list of apps.
 */
import { WidgetSheet } from "./widgetsheet.tsx";
import { useCallback, useEffect, useLayoutEffect, useRef } from "preact/hooks";
import { computed, effect, signal } from "@preact/signals";
import { powos } from "../bridge.ts";
import type { App, PageRect } from "../types.ts";
import { AppCell, AppMenu } from "./apps.tsx";
import { Bar } from "./bar.tsx";
import { DockSearchButton, buttonMorph, dockButton, grabPill, useButtonMorph } from "./docksearch.tsx";
import { nativeRects, NATIVE_FACE } from "./scrollown.ts";
import { chromeWay, drawerDragging, drawerOpen, followOpenness, homeGestures, launcherTakesHome, pageDrag, shadeTakesHome, widthOf, windowGestureActive } from "./gesture.ts";
import { tick } from "./haptics.ts";
import { PageDots } from "./pagedots.tsx";
import { Carried, Folders, Pages, startCarry } from "./grid.tsx";
import { StackSheet } from "./stacks.tsx";
import { DockOutGhost } from "./dockout.tsx";
import { buttonSlot, carriedApp, shownLess, slotPast } from "./dockdrop.ts";
import { ScreenPanel } from "./screen.tsx";
import { SessionScreen } from "./session.tsx";
import { TermPicker } from "./termpicker.tsx";
import { AppScreen } from "./appscreen.tsx";
import { RemoteScreen } from "./remote.tsx";
import { HdmiInScreen } from "./hdmiin.tsx";
import { hdmiView } from "../hdmiin.ts";
import { GlassesScreen } from "./glasses.tsx";
import { AgentsScreen } from "./agents.tsx";
import { Screens } from "./screens.tsx";
import { EditSheet } from "./editsheet.tsx";
import { AiView, PowAiPage } from "./powai.tsx";
import { Drawer } from "./drawer.tsx";
import { Pet } from "./pet.tsx";
import { markClass, pageFocus } from "./pagemarks.ts";
import { DockGroupCell, groupedKeys, unpinnedGroups } from "./dockgroups.tsx";
import { entryKey, PairCell, recentEntries } from "./pairs.tsx";
import { Recents } from "./recents.tsx";
import { appOf, dockTap } from "./desktops.ts";
import { overWindows } from "./panellift.ts";
import { SearchSpotMenu, openSpotMenu, pillBelow, searchClasses } from "./searchwidget.tsx";
import { wideHome } from "../hosts/wide.ts";
import { webWins, windowFrame, windowsGliding } from "./webwindows.tsx";
import { byKey, carry, dock, dockPosition, homeDockClasses, dockAim, dockDrag, drawer, editing, folder, menu, page, pageCount, pullKind, pullPanels, recent, screen, selected, sessionView, setDock, windows } from "../state.ts";
import { screens } from "../screens.ts";
import { appView } from "../apps/pages.ts";
import { remoteOpen } from "../remote.ts";
import { glassesOpen } from "../glasses/open.ts";
import { agentsView } from "../agents.ts";
import { springFast } from "./spring.ts";
import { viewport } from "./viewport.ts";

/**
 * A pull down on home is the system shade's (ShadeHost, the same window, pull and blur as over an app): home has no
 * notification panel of its own. While nothing is open over home's pages - and it isn't PowOS AI's page, whose up and
 * down are its own - the host takes a finger dragged down anywhere on home ("shade.homePull"); otherwise home keeps it.
 */
const homePullOk = computed(
  () =>
    page.value >= 0 &&
    drawer.value === 0 &&
    !drawerOpen.value &&
    !editing.value &&
    !menu.value &&
    !folder.value &&
    !selected.value &&
    !carry.value &&
    !screen.value.key &&
    !sessionView.value &&
    !appView.value &&
    !remoteOpen.value &&
    hdmiView.value !== "full" &&
    !glassesOpen.value &&
    !agentsView.value &&
    screens.value.length === 0,
);
const dockElement = signal<HTMLElement | null>(null);

/** The screen less its top and bottom edge strips (24 px at least, the status bar / gesture insets where taller). */
export function fullScreenAppRegion(): PageRect {
  const css = getComputedStyle(document.documentElement);
  const inset = (name: string) => parseFloat(css.getPropertyValue(name)) || 0;
  const top = Math.max(24, inset("--inset-top"));
  const bottom = Math.max(24, inset("--inset-bottom"));
  const view = viewport();
  return { left: 0, top, width: view.w, height: Math.max(0, view.h - top - bottom) };
}

function pageRect(r: DOMRect, shift = 0): PageRect {
  return { left: r.left - shift, top: r.top, width: r.width, height: r.height };
}

/**
 * How far (px) home and its page track still are from where they rest: a page swipe's settle (or the slide back from
 * PowOS AI's page) still in flight when the regions are read. The report runs right after the finger lets go, while
 * the track eases ~200 ms to its page - the rects read then were off by the rest of the slide, and stayed so until the
 * next report: a strip on home (the recent apps) wasn't where the host thought, so a drag on it was the shade's pull
 * (the user, 11-23: "scrolling the recent-apps bar on home SOMETIMES activates the notification screen"). Rects are
 * reported where they rest: [home] home's own slide, [track] its track's on top (for what's on the pages).
 */
function settleShift(): { home: number; track: number } {
  const home = document.querySelector(".home")?.getBoundingClientRect().left ?? 0;
  const track = document.querySelector(".page-track");
  const pages = document.querySelector(".pages");
  if (!track || !pages || page.value < 0) return { home, track: home };
  const p = pages.getBoundingClientRect();
  return { home, track: track.getBoundingClientRect().left - p.left + page.value * p.width + home };
}

/**
 * [el]'s scroll axes by its style (overflow auto / scroll): y, x, or none; [rev]: a column-reverse list (its top is
 * scrollTop -span). A style read only, never a layout one.
 */
function scrollAxes(el: Element): Axes | null {
  const s = getComputedStyle(el);
  const y = /auto|scroll/.test(s.overflowY);
  const x = /auto|scroll/.test(s.overflowX);
  return y || x ? { y, x, rev: s.flexDirection === "column-reverse" } : null;
}
type Axes = { y: boolean; x: boolean; rev: boolean };

/**
 * [el] (an up-and-down scroller, [axes] as the walk read them) has room toward its top: a finger dragged DOWN on it
 * scrolls it back, so it is the scroller's, never the host's shade pull - however big it is (the library's page, a
 * page-sized list). The user, 11-24: "scrolling DOWN works, but scrolling UP opens the notification center": a near
 * screen-sized scroller was left out of the regions (the empty home the pulls start from), so the host pulled on every
 * drag down on it while the page (scrollown.ts) gave it to the list. At its top it is left out again: a drag down from
 * there is the shade's, as a fresh drag at a scroller's edge passes on (scrollown.ts). Sizes only, no style read.
 */
function scrollsBack(el: Element, axes: Axes): boolean {
  if (!axes.y) return false;
  return axes.rev ? el.scrollTop > el.clientHeight - el.scrollHeight + 1 : el.scrollTop > 1;
}

/** Whether [el] (a scroller by its style) has more to show along an axis it scrolls. */
function hasMore(el: Element, axes: Axes): boolean {
  return (axes.y && el.scrollHeight > el.clientHeight + 1) || (axes.x && el.scrollWidth > el.clientWidth + 1);
}

/**
 * Home's scrollers by style - the elements that may scroll - found by one walk of home and kept until home's DOM changes
 * (a node added or removed, a class that isn't a swipe's own state). The user's trace perf-1794158824368 (11-08 18:27,
 * swiping home's pages): the walk ran on every page change, reading every element's scroll and client sizes and then
 * its style - "scrolls (ui/home.tsx:89)" 1200 ms of self time, 70-170 ms per run, right as each swipe settled. Now a
 * page change reads the few kept scrollers' sizes and rects; the walk reads style only (no layout).
 */
let scrollers: { el: Element; axes: Axes }[] | null = null;
/** The kept scrollers' axes by element (a scroll event's target looked up, never its style read). */
let axesOf = new WeakMap<Element, Axes>();
/** Class tokens a swipe or settle toggles (gesture.ts applyTrack, pagedots.tsx, grid.tsx): none sets an overflow. */
const SWIPE_STATE = new Set(["sliding", "dragging", "live", "away", "seated"]);
const tokens = (v: string | null) => new Set((v ?? "").split(/\s+/).filter(Boolean));
/** A class token in [a] but not [b] that isn't a swipe's own state. */
const gained = (a: Set<string>, b: Set<string>) => [...a].some((t) => !b.has(t) && !SWIPE_STATE.has(t));
/**
 * The windows' layer over a home page. A window is the host's as a whole ([claimWindows]), so nothing in it is one of
 * home's scrollers: not walked, and its changes start no walk. A drag of a window's edge adds and removes its shadow's
 * slices, and each of those made the whole walk run in the middle of the drag (the phone, 12-27: 2.5-10 ms a time).
 */
const WINDOWS_LAYER = ".page-windows";
/** Whether a mutation could change which elements scroll: a node added / removed, or a class beyond a swipe's state. */
function reshapes(m: MutationRecord): boolean {
  if ((m.target as Element).closest?.(WINDOWS_LAYER)) return false;
  if (m.type !== "attributes") return true;
  const was = tokens(m.oldValue);
  const now = tokens((m.target as Element).getAttribute("class"));
  return gained(was, now) || gained(now, was);
}
const shapeChanged = (ms: MutationRecord[]) => ms.some(reshapes);
const homeShape = new MutationObserver((ms) => {
  if (!scrollers || !shapeChanged(ms)) return;
  scrollers = null;
  reshaped();
});
/**
 * Home's scrollers may have changed (a recent app added, a widget's list grown): the host's regions are reported again
 * (at most every [RESHAPE_MS]) - before, only a page change or a resize did, and a strip that had just begun to scroll
 * was the shade's until then.
 */
const RESHAPE_MS = 300;
let reshapeTimer = 0;
function reshaped() {
  if (reshapeTimer) return;
  // RS10: the walk after that frame's layout (a resize drag's start adds its shadow's slices: in a task, the drag's
  // next move had written first - a forced layout over home's whole walk).
  reshapeTimer = setTimeout(() => afterLayout(() => ((reshapeTimer = 0), reportRegions?.(true))), RESHAPE_MS) as unknown as number;
}
let watched: Element | null = null;

/**
 * A scroller on home crossed its top (scrolled away from it, or back to it): whether a drag down on it is the list's or
 * the host's pull changed (scrollsBack), so the host's regions are reported again at once - the next frame, never the
 * [RESHAPE_MS] wait (a drag back down right after a scroll down must already be the list's). Two size reads per scroll
 * event of a kept scroller (its axes from the walk, no style read); a report only on a crossing.
 */
const atTop = new WeakMap<Element, boolean>();
let flipping = false;
function scrolledOnHome(e: Event) {
  const el = e.target instanceof Element ? e.target : null;
  const axes = el && reportRegions ? axesOf.get(el) : undefined;
  // After that frame's layout (RS10: in its rAF the walk read over the frame's fresh writes).
  if (!el || !axes?.y || !crossedTop(el, axes) || flipping) return;
  flipping = true;
  afterLayout(() => ((flipping = false), reportRegions?.(true)));
}

/** Whether [el] is now at its top when it wasn't, or the other way (first seen: only away from it counts). */
function crossedTop(el: Element, axes: Axes): boolean {
  const top = !scrollsBack(el, axes);
  const was = atTop.get(el);
  atTop.set(el, top);
  return was === undefined ? !top : was !== top;
}
if (!new URLSearchParams(location.search).get("mode")) addEventListener("scroll", scrolledOnHome, { capture: true, passive: true });

function homeScrollers(home: Element) {
  if (watched !== home) {
    homeShape.disconnect();
    homeShape.observe(home, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"], attributeOldValue: true });
    watched = home;
    scrollers = null;
  }
  // Changes not delivered yet (the observer's callback is a microtask away): seen here first.
  if (scrollers && shapeChanged(homeShape.takeRecords())) scrollers = null;
  if (scrollers) return scrollers;
  const found: { el: Element; axes: Axes }[] = [];
  axesOf = new WeakMap();
  // Hidden subtrees are walked too: an inline style that shows one again isn't a change this observer sees.
  const walk = document.createTreeWalker(home, NodeFilter.SHOW_ELEMENT, (n) =>
    (n as Element).matches(WINDOWS_LAYER) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT);
  while (walk.nextNode()) {
    const el = walk.currentNode as Element;
    const axes = scrollAxes(el);
    if (axes) found.push({ el, axes }), axesOf.set(el, axes);
  }
  homeShape.takeRecords();
  return (scrollers = found);
}

/**
 * Spec G-R: a drag that starts on a strip that scrolls is the strip's - never the shade's pull down nor the launcher's
 * swipe up. Every such region of home: the dock wherever it sits (bottom row, or the side column of `.home.dock-right`
 * / `.dock-left` with its recents, which scrolls up and down), its own scrollers, and each widget list that scrolls.
 * Home's pager and anything near screen-sized are left out: they're the empty home the pulls start from. The user,
 * 2026-10-29: "Trying to scroll the recent bar triggers the notification center or the launcher."
 */
/** A web window's resize zones reach this far outside its frame (screen px: the corners', shell.css .ww-edge). */
const WINDOW_ZONE = 48;

function claimFree(dockNode: HTMLElement | null): PageRect[] {
  return [...claimStatic(dockNode), ...claimWindows()];
}

/** The settle's shift for [el]'s rect: the track's for what's on the pages, else home's own. */
const shiftOf = (el: Element, shift: { home: number; track: number }) => (el.closest(".page-track") ? shift.track : shift.home);

/**
 * Home's scrollers (DOM ones with more to show, outside the dock) and its Android widgets' native ones, with their rects
 * and whether a drag down scrolls them back (scrollsBack: kept as a region however big).
 */
function homeScrollRects(home: Element, dockNode: HTMLElement | null): [DOMRect, Element, boolean][] {
  const dom = homeScrollers(home)
    .filter(({ el, axes }) => el.isConnected && !dockNode?.contains(el) && hasMore(el, axes))
    .map(({ el, axes }) => [el.getBoundingClientRect(), el, scrollsBack(el, axes)] as [DOMRect, Element, boolean]);
  return [...dom, ...nativeScrollRects(home).map(([r, el]) => [r, el, false] as [DOMRect, Element, boolean])];
}

/** The dock's and home's scrollers (the costly walk). */
function claimStatic(dockNode: HTMLElement | null): PageRect[] {
  const out: PageRect[] = [];
  const view = viewport();
  const big = view.w * view.h * 0.5;
  const shift = settleShift();
  const put = (r: DOMRect, el: Element, back = false) => {
    if (r.width > 0 && r.height > 0 && (r.width * r.height < big || back)) out.push(pageRect(r, shiftOf(el, shift)));
  };
  const add = (el: Element) => put(el.getBoundingClientRect(), el);
  if (dockNode) {
    add(dockNode);
    dockNode.querySelectorAll(".dock-pages, .dock-recent").forEach(add);
  }
  const home = document.querySelector(".home");
  if (home) for (const [r, el, back] of homeScrollRects(home, dockNode)) put(r, el, back);
  return out;
}

/** An Android widget's own scrollers (a sideways row, a list: AppWidgets.kt sends them with each frame), as the DOM's. */
function nativeScrollRects(home: Element): [DOMRect, Element][] {
  return [...home.querySelectorAll(NATIVE_FACE)].flatMap((face) => [...nativeRects(face, "x"), ...nativeRects(face, "y")].map((r) => [r, face] as [DOMRect, Element]));
}

/** Every web window shown, with its resize zones (cheap: one rect per window). */
function claimWindows(): PageRect[] {
  const out: PageRect[] = [];
  // A web window (ui/webwindows.tsx) whole - title bar, body, edges - whatever its size: dragging it moves the window,
  // and its body is the app's, never a pull (the user, 2026-10-30: "when i try to move the window it moves the whole page").
  // RZ5: with its resize zones outside the frame (32 dp edges, 48 dp corners: the rect grown by the corners'), kept out
  // of the status strip and the bottom gesture area - those stay the system's.
  const app = fullScreenAppRegion();
  const view = viewport();
  document.querySelectorAll(".page:not(.away) .webwindow").forEach((el) => {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return;
    const top = Math.max(app.top, r.top - WINDOW_ZONE);
    const bottom = Math.min(app.top + app.height, r.bottom + WINDOW_ZONE);
    const left = Math.max(0, r.left - WINDOW_ZONE);
    const right = Math.min(view.w, r.right + WINDOW_ZONE);
    if (bottom > top && right > left) out.push({ left, top, width: right - left, height: bottom - top });
  });
  // FL4: a full-screen Linux window (over all of home, no element on the page) is the app's everywhere but the edge
  // strips: the shade's pull only from the top strip, home / the launcher only from the bottom one.
  if (webWins.value.some((w) => w.full && w.key.startsWith("l:"))) out.push(fullScreenAppRegion());
  return out;
}
function followDock(el: HTMLElement | null) {
  followOpenness(el);
  dockElement.value = el;
}

/** How long a web window under a finger (moved, resized) holds still before home re-reports its pull regions. */
const REPORT_SETTLE_MS = 120;
/**
 * Runs [fn] once this frame is laid out - its rect reads find layout clean. Read in the rAF itself they forced a layout
 * over the swipe's fresh transforms (and the PowOS AI page it had just mounted): 10-14 ms forced, 3x in one swipe to
 * PowOS AI (perf-1793458433606, "FrameRequestCallback ui/home.tsx"). RS10 (12-09, gate ww-resize-cost): not in a task
 * after the frame either - a resize drag's next move (input, dispatched before the next frame) wrote first, and the
 * full report's walk forced a layout; now in a ResizeObserver callback, the rendering steps right after style and
 * layout ([whenLaidOut], as nativeglass.ts and the web windows' tick measure).
 * While a finger swipes the pages it waits for the swipe to end: nothing under it is a pull meanwhile (the pages are).
 */
function afterLayout(fn: () => void): () => void {
  let stop = () => {};
  const run = () => {
    if (pageDrag.peek() == null) return fn();
    const off = effect(() => {
      if (pageDrag.value != null) return;
      queueMicrotask(() => off());
      stop = whenLaidOut(fn);
    });
    stop = off;
  };
  const cancel = whenLaidOut(run);
  return () => { cancel(); stop(); };
}

/** [whenLaidOut]'s callbacks due after the next frame's layout. */
const laidDue = new Set<() => void>();
const laidOut = new ResizeObserver(() => {
  const due = [...laidDue];
  laidDue.clear();
  for (const f of due) f();
});
/**
 * Runs [fn] in the next frame right after its layout (a ResizeObserver's callback: observing the root again asks for
 * one). The root is observed again from a rAF, never right away: a caller inside another observer's callback (home's
 * dock observer -> afterLayout) made a new depth-0 observation in the middle of the loop, one it can't deliver -
 * "ResizeObserver loop completed with undelivered notifications" on every fold/resize (gate RO1, SG1). A rAF runs
 * before the frame's layout and observers, so that frame delivers it. Returns its cancel.
 */
function whenLaidOut(fn: () => void): () => void {
  laidDue.add(fn);
  if (!laidAsked)
    laidAsked = requestAnimationFrame(() => {
      laidAsked = 0;
      laidOut.unobserve(document.documentElement);
      laidOut.observe(document.documentElement);
    });
  return () => void laidDue.delete(fn);
}
let laidAsked = 0;

/** The dock's and scrollers' regions from the last full report, reused by the per-frame window-only ones. */
let staticRegions: PageRect[] = [];
/** The live effect's report (full: also re-walk home's scrollers), for the window-geometry effect below. */
let reportRegions: ((full: boolean) => void) | null = null;

// Home's page only (app.tsx imports this module in every mode).
if (!new URLSearchParams(location.search).get("mode")) effect(() => {
  const on = homePullOk.value;
  const mainPage = on && page.value === 0;
  pullPanels.value; // Re-report when the pull-up corners change.
  dockPosition.value; // Re-report when placement changes, even if its size stays the same.
  // Web windows aren't read here: their rects follow windowFrame (below), window-only - a move re-ran this whole walk.
  const dockNode = dockElement.value;
  const report = (full: boolean) => {
    const r = dockNode?.getBoundingClientRect();
    const exclude = r ? pageRect(r, settleShift().home) : undefined;
    if (full) staticRegions = claimStatic(dockNode);
    const regions = [...staticRegions, ...claimWindows()];
    powos.shade.homePull(on, exclude, mainPage, regions).then(
      (taken) => (shadeTakesHome.value = !!taken),
      () => (shadeTakesHome.value = false),
    );
    // Up is home's own: its launcher opens in place, adopting this dock and bar (state.ts homePage) - the host's pull
    // window over home would bring a second dock and bar. Told off, so a host that took it gives it back.
    const split = pullPanels.value === "on";
    (powos.pull.homePull?.(false, exclude, split, regions) ?? Promise.resolve(false)).then(
      (taken) => (launcherTakesHome.value = !!taken),
      () => (launcherTakesHome.value = false),
    );
  };
  // One full report per frame at most, however many observers fire in it (claimStatic walks home and reads computed
  // styles: a forced layout, 44 ms in perf-1793396392624).
  let cancel: (() => void) | null = null;
  const soon = () => {
    if (!cancel) cancel = afterLayout(() => ((cancel = null), report(true)));
  };
  soon();
  reportRegions = report;
  const observer = new ResizeObserver(soon);
  if (dockNode) observer.observe(dockNode);
  addEventListener("resize", soon);
  return () => { reportRegions = null; cancel?.(); observer.disconnect(); removeEventListener("resize", soon); };
});

/**
 * W-IN1 (the user, 10-31: "Try to interact with one of the floating windows I still activate the launcher or the search
 * or the AI page or the notifications"; "Seems like the window resized, but like the touch handlers ... didn't
 * realize"): a touch that starts in a window is the window's, so the host's exclusion regions follow the windows'
 * per-frame geometry (webwindows.tsx windowFrame: every move, resize, snap, open, close, raise, full screen, page swipe,
 * fold) - reported in the frame after it changes, window rects only (cheap); a transition's motion (a page switch) once
 * at its end (webwindows.tsx windowsGliding). Before, they were re-reported only when
 * webWins changed, and read before a snap / page swipe / resize had settled: stale until the next move.
 * While a finger moves or resizes a window, the report waits until it holds still: that finger is the window's anyway.
 */
if (!new URLSearchParams(location.search).get("mode")) {
  let pending = false;
  let timer = 0;
  const now = () => {
    if (!pending) (pending = true), afterLayout(() => ((pending = false), reportRegions?.(false)));
  };
  effect(() => {
    windowFrame.value;
    // N1: while a transition carries the windows (a page switch, the slide to PowOS AI, a snap) nothing is reported:
    // once, when it ends (this effect re-runs then). Per frame it was two bridge calls on the slide's own main thread.
    const gliding = windowsGliding.value;
    clearTimeout(timer);
    timer = 0;
    if (gliding) return;
    if (windowGestureActive()) timer = setTimeout(() => ((timer = 0), now()), REPORT_SETTLE_MS) as unknown as number;
    else now();
  });
  // The finger let go of a window it moved or resized: its final rect at once.
  const release = () => {
    if (!timer) return;
    clearTimeout(timer);
    timer = 0;
    setTimeout(now, 0);
  };
  for (const type of ["pointerup", "pointercancel"] as const) addEventListener(type, release, true);
}

/** How far above the dock a held app has to go to leave it for the home screen. */
const DOCK_EXIT = 48;

/**
 * Held and moved along the dock, a pinned app reorders it (the others make room as it passes); taken up out of it,
 * it's carried like a drawer app (grid.tsx startCarry): let go off the dock it's unpinned (and on home, where there's
 * room) - over an app it opens there instead, split screen or a window (dockout.tsx); brought back over the dock it goes
 * where it's let go (dockdrop.ts).
 */
/** A dock cell's tap (one handler for all: it takes the app; AppCell is memoised). */
const tapDock = (app: App) => dockTap(app.key);

function moveInDock(key: string, e: PointerEvent, dockEl: HTMLElement) {
  const vertical = dockPosition.value !== "bottom";
  const axis = (ev: PointerEvent) => vertical ? ev.clientY : ev.clientX;
  // The search button (docksearch.tsx) holds a slot of its own in the dock's middle: the apps' slots skip it.
  const n = dock.value.length;
  const cells = n + (dockButton.value ? 1 : 0);
  const slotOf = (x: number) => {
    const r = dockEl.getBoundingClientRect();
    const slot = vertical ? (x - r.top) / 56 : ((x - r.left) / r.width) * cells;
    return Math.max(0, Math.min(n - 1, slotPast(Math.floor(slot), n)));
  };
  menu.value = null;
  dockDrag.value = { key, x: axis(e), slot: slotOf(axis(e)) };
  const done = () => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    window.removeEventListener("pointercancel", cancel);
  };
  const move = (ev: PointerEvent) => {
    if (ev.pointerId !== e.pointerId) return;
    if (outsideDock(dockEl.getBoundingClientRect(), ev)) {
      done();
      dockDrag.value = null;
      return startCarry({ app: key, fromDock: true }, ev, { x: 30, y: 30 });
    }
    const slot = slotOf(axis(ev));
    dockDrag.value = { key, x: axis(ev), slot };
  };
  const up = (ev: PointerEvent) => {
    if (ev.pointerId !== e.pointerId) return;
    done();
    const d = dockDrag.value;
    dockDrag.value = null;
    if (d) {
      tick();
      setDock(order(d.key, d.slot));
    }
  };
  const cancel = (ev: PointerEvent) => {
    if (ev.pointerId !== e.pointerId) return;
    done();
    dockDrag.value = null;
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
  window.addEventListener("pointercancel", cancel);
}

/**
 * A dock app pressed and moved away from the dock (gesture.ts chromeWay "out": up from a bottom dock, in from a side one)
 * lifts out at once, no hold (the user, 10-31 15:12: "If I hold it I enter edit mode ... I shouldn't have to hold it, I
 * should just be able to drag it out"): a tick, and it's carried as a window's drag (dockout.tsx: a half splits, the
 * middle floats, back on the dock cancels). Along the dock it's the page swipe's (false); short of deciding, undefined.
 */
function liftOut(e: PointerEvent, dx: number, dy: number, app: App): boolean | undefined {
  const key = app.key;
  const way = chromeWay(dockPosition.value === "bottom" ? "dock" : "dock-side", dx, dy);
  if (way !== "out") return way === undefined ? undefined : false;
  menu.value = null;
  tick();
  startCarry({ app: key, fromDock: true, lifted: true }, e, { x: 30, y: 30 });
  return true;
}

function outsideDock(r: DOMRect, e: PointerEvent) {
  if (dockPosition.value === "left") return e.clientX > r.right + DOCK_EXIT;
  if (dockPosition.value === "right") return e.clientX < r.left - DOCK_EXIT;
  return e.clientY < r.top - DOCK_EXIT;
}

/** The dock's keys with [key] moved to [slot]. */
function order(key: string, slot: number) {
  const rest = dock.value.filter((k) => k !== key);
  return [...rest.slice(0, slot), key, ...rest.slice(slot)];
}

/**
 * The dock's icons glide to their new places when the row changes under a finger (one making room, one leaving):
 * each is drawn where it was and eased to where it is now.
 */
function useGlide(el: { current: HTMLDivElement | null }, keys: string) {
  const was = useRef(new Map<string, number>());
  useLayoutEffect(() => {
    const now = new Map<string, number>();
    for (const node of el.current?.querySelectorAll<HTMLElement>(".app[data-key]") ?? []) {
      const k = node.dataset.key!;
      const rect = node.getBoundingClientRect();
      const left = dockPosition.value === "bottom" ? rect.left : rect.top;
      now.set(k, left);
      const from = was.current.get(k);
      // The held one rides the finger (its own transform); a new one just appears.
      if (from == null || from === left || node.classList.contains("lifted")) continue;
      node.animate([{ transform: `translate${dockPosition.value === "bottom" ? "X" : "Y"}(${from - left}px)` }, { transform: "none" }], { duration: springFast.ms, easing: springFast.easing });
    }
    was.current = now;
  }, [keys]);
}

/**
 * The dock: pinned apps under the bar, folding away while the launcher is open (shell.css). An app carried over it
 * (dockdrop.ts) opens a gap where it would go - or, the dock full, marks the app it would swap out; one carried out of
 * it leaves no gap. With nothing pinned it's only there while an app is carried: a drop zone over the bar's foot.
 */
/**
 * After the dock's pinned page: the apps opened lately, last first, not those pinned (they're on the first) - all of
 * them in a row that scrolls on with the finger (momentum, the browser's own), past what a page holds.
 */
function DockRecents({ count }: { count: number }) {
  // An app with a floating window is in the pinned dock already (DockWindows): never twice in the dock.
  // DG1: nor an app of a window group (its group's cell is the dock's, DockWindows).
  const pinned = new Set([...dock.value, ...windowed.value.keys(), ...groupedKeys.value]);
  // A recent pair (ui/pairs.tsx) is one entry; not while it's a dock group (live: its group cell is the dock's).
  const grouped = groupedKeys.value;
  const shown = recentEntries(recent.value, pinned, (p) => p.keys.every((k) => grouped.has(k))).slice(0, count);
  return (
    <>
      {shown.map((e) =>
        e.pair ? (
          <PairCell key={entryKey(e)} pair={e.pair} />
        ) : (
          // The pinned cells' lift-out too (liftOut: a move away from the dock carries it as a window's drag; along the
          // dock it stays the row's scroll) - recent ones had only the hold's drag onto home (the user, 11-23: "the drag
          // to open as window works for the docked icons but not the recent ones").
          <AppCell key={e.app.key} app={e.app} labels={false} class={markClass(e.app.key)} draggable onMove={liftOut} onTap={tapDock} />
        ),
      )}
    </>
  );
}

/**
 * The floating app windows (unfolded home) by the app they're of: app key -> "running" | "minimised" (a dot under its
 * icon; a tap on it brings the window back - the host restores rather than launches, ShellBridge.launch).
 */
// The last value, kept while equal: a new Map on every webWins change re-rendered the dock (and each of its cells)
// on every frame of a web window's move or resize (render scan 10-30), where only a window's place changed.
let lastWindowed = new Map<string, string>();
const windowed = computed(() => {
  const out = new Map<string, string>();
  for (const w of windows.value) {
    const key = appOf(w);
    if (key && byKey.value.has(key) && !out.has(key)) out.set(key, w.minimised ? "minimised" : "running");
  }
  webWindowed(out);
  if (out.size === lastWindowed.size && [...out].every(([k, v]) => lastWindowed.get(k) === v)) return lastWindowed;
  return (lastWindowed = out);
});

/** Web windows (ui/webwindows.tsx) into [out]: a minimised one stays in the dock; its tap brings it back (launch -> openWebWindow). */
function webWindowed(out: Map<string, string>) {
  for (const w of webWins.value) if (byKey.value.has(w.key) && !out.has(w.key)) out.set(w.key, w.minimised ? "minimised" : "running");
}

/** The apps with a floating window that aren't in [pinned]: (key, "running" | "minimised"). */
function windowedOnly(pinned: string[]): [string, string][] {
  return [...windowed.value.entries()].filter(([k]) => !pinned.includes(k) && byKey.value.has(k));
}

/** How many cells DockWindows draws for [pinned]: a group's one (DG1) and each other window's app. */
function windowCells(pinned: string[]): number {
  const grouped = groupedKeys.value;
  return unpinnedGroups(pinned).length + windowedOnly(pinned).filter(([k]) => !grouped.has(k)).length;
}

/** After the pinned apps: the apps with a floating window that aren't pinned, so every window can be reached. */
function DockWindows({ pinned }: { pinned: string[] }) {
  // DG1 (ui/dockgroups.tsx): a window group is one cell, before the single windows; its apps get none of their own.
  const grouped = groupedKeys.value;
  const shown = windowedOnly(pinned).filter(([k]) => !grouped.has(k));
  return (
    <>
      {unpinnedGroups(pinned).map((g) => (
        <DockGroupCell key={`g ${g.native ? `split ${g.native.join()}` : g.ids.join()}`} group={g} />
      ))}
      {shown.map(([k, state]) => {
        const app = byKey.value.get(k);
        return app && <AppCell key={`w ${k}`} app={app} labels={false} class={`windowed ${state} ${markClass(k)}`} onMove={liftOut} onTap={tapDock} />;
      })}
    </>
  );
}

/** The held dock app at app slot [i] of [slots], its finger at [x]: drawn there (the search button's slot skipped). */
function heldStyle(row: HTMLElement, i: number, slots: number, x: number) {
  const vertical = dockPosition.value !== "bottom";
  const r = row.getBoundingClientRect();
  const button = dockButton.value ? 1 : 0;
  const at = button && i >= buttonSlot(slots) ? i + 1 : i;
  const slotCenter = vertical ? r.top + at * 56 + 28 : r.left + ((at + 0.5) * r.width) / (slots + button);
  return { transform: `translate${vertical ? "Y" : "X"}(${x - slotCenter}px)` };
}

/**
 * DK1 (the user, 2026-10-31: "The dock is the same size always" / "The docking should always have the set amount of
 * items"): with the search button in it the dock is the pinned apps and the button, fixed - the apps with a floating
 * window that aren't pinned go with the recent ones (their page folded, their section below a separator in a side
 * column, the tray unfolded), never into the pinned row where they narrowed its slots.
 */
// PD1 (the user, 2026-11-03: "the active windows should not show in the dock in mobile ... the dock should always
// just show the pinned ones. The open ones should just show at the front of the recent ones"): folded the dock is
// always the pinned apps (and the button, if home's search is one) - its open apps lead the recent section.
const pinnedOnly = () => dockButton.value || !wideHome.value;

/** Any recent app or (DK1) unpinned window to show in the dock's recent section. */
function hasRecents(): boolean {
  if (recent.value.some((k) => !dock.value.includes(k) && byKey.value.has(k))) return true;
  return pinnedOnly() && windowedOnly(dock.value).length > 0;
}

/** The dock's recent section: (DK1) the unpinned windows first, then the recent apps. */
function RecentSection({ held }: { held: boolean }) {
  return (
    <div class="dock-page dock-recent">
      {pinnedOnly() && !held && <DockWindows pinned={dock.value} />}
      <DockRecents count={30} />
    </div>
  );
}

/** Exported for the desktop's home (ui/desktop.tsx): the same dock under its pill. */
export function Dock() {
  const el = useRef<HTMLDivElement>(null);
  // One handler for every cell (it takes the app): AppCell is memoised, a closure per render re-rendered them all.
  const dragDock = useCallback((e: PointerEvent, _cell: HTMLElement, app: App) => el.current && moveInDock(app.key, e, el.current), []);
  const vertical = dockPosition.value !== "bottom";
  const d = dockDrag.value;
  const aim = dockAim.value;
  const c = carry.value;
  const carried = carriedApp(c);
  // The order shown: moved along the dock; with a carried app's gap (or its swap); or less the one carried out of it.
  let keys = d ? order(d.key, d.slot) : dock.value;
  let gap = -1;
  if (aim && !aim.swap) {
    keys = shownLess(aim.key);
    gap = aim.slot;
  } else if (c?.fromDock && c.app) keys = shownLess(c.app);
  const pinned = keys.map((k) => byKey.value.get(k)).filter((a) => a != null);
  const swapOut = aim?.swap ? pinned[aim.slot]?.key : undefined;
  useGlide(el, `${pinned.map((a) => a.key).join()}|${gap}`);
  // Nothing pinned AND no floating window either (not just the one carried out of it): no pinned page, only the drop
  // zone while carrying. A window with nothing pinned (possible with an empty dock, e.g. a fresh install - 2026-10-24
  // emulator FAIL "no dock cell for Calculator") still needs the pinned page: it's the only place DockWindows renders.
  // PD1: folded (pinnedOnly) a window is in the recent section, never the pinned page: nothing pinned is the ghost.
  const ghost = !dock.value.some((k) => byKey.value.has(k)) && (pinnedOnly() || windowed.value.size === 0);
  // Wide (unfolded), the recent apps are the bar's right end (DockTray): the dock is its pinned apps only.
  const wide = wideHome.value;
  const recents = (!wide || vertical) && hasRecents();
  // Home's search as a dock button (docksearch.tsx): the dock is there for it even with nothing pinned.
  const button = dockButton.value;
  if (ghost && !carried && !recents && !button) return null;
  // While an app is carried or moved along it, the dock is its pinned page only.
  const paged = !vertical && recents && !carried && !d && (!ghost || button);
  const slots = pinned.length + (gap >= 0 ? 1 : 0);
  // The pinned row's own windows (not with the search button: DK1, they're in the recent section).
  const ownWindows = !d && !carried && !pinnedOnly();
  const showRecents = recents && (paged || (vertical && !carried && !d) || (ghost && !carried));
  const cells = pinned.map((app, i) => {
    // The held one follows the finger from its new slot; the others have moved aside (a slot each, equal widths).
    const style = d?.key === app.key && el.current ? heldStyle(el.current, i, slots, d.x) : undefined;
    return (
      <AppCell
        key={app.key}
        app={app}
        labels={false}
        class={`${d?.key === app.key ? "lifted" : swapOut === app.key ? "swap-out" : ""} ${windowed.value.has(app.key) ? `windowed ${windowed.value.get(app.key)}` : ""} ${markClass(app.key)}`}
        style={style}
        onDrag={dragDock}
        onMove={liftOut}
        onTap={tapDock}
      />
    );
  });
  if (gap >= 0) cells.splice(gap, 0, <div key=" gap" class="app dock-gap" />);
  // The centre slot: as many apps left of it as right, an odd one more on the right (the user, 01:26: "3 | 3"); a side
  // column's end, right before its recent apps - its start when bottom-aligned, the recents above: the separator
  // between the two (buttonSlot, ui/dockalign.ts).
  if (button) cells.splice(buttonSlot(cells.length), 0, <DockSearchButton key=" search" />);
  const r = aim?.swap && el.current?.getBoundingClientRect();
  return (
    <>
      {/*
       * The pinned apps' page, then the recent apps in a row that scrolls on (the browser's own scroll, on the
       * compositor: momentum, snapping only near the two starts). No dots of its own: home's page dots are the one row
       * (design wave 2, DESIGN-LANGUAGE §1) - the recent row reads by what it shows.
       */}
      <div class={`dock ${ghost && carried ? "dock-ghost" : ""} ${aim ? "aimed" : ""} ${paged ? "paged" : ""} ${pageFocus.value ? "page-focus" : ""}`} data-p ref={followDock}>
        <div class="dock-pages">
          {(!ghost || carried || button) && (
            <div
              class="dock-page"
              // Wide, the cells share the bar's left end: more than six (the windows' apps after the pinned ones) get
              // narrower slots instead of running on under the pill (shell.css --cells; a Calculator window's icon
              // sat under the pill, its tap opened the drawer: dock-taskbar FAIL 2026-10-23).
              style={{ "--cells": String(slots + (ownWindows ? windowCells(dock.value) : 0)) }}
              ref={(node) => {
                el.current = node;
              }}
            >
              {ghost && gap < 0 && !button ? <div class="dock-empty">drop here to pin</div> : cells}
              {ownWindows && <DockWindows pinned={dock.value} />}
            </div>
          )}
          {/* DK2 (the user: "We need a separator between the docking and the recent items"): in a side column the
              search button, last in the pinned group, is that separator (13:31) - never one run of icons. */}
          {showRecents && <RecentSection held={!!d || !!carried} />}
        </div>
      </div>
      {r && (
        <div class="dock-hint tile" style={{ bottom: `${innerHeight - r.top + 6}px` }}>
          dock full - drop to swap
        </div>
      )}
    </>
  );
}

/**
 * The wide screen's bar (unfolded): one row at the foot - the dock's pinned apps on the left, the search pill in the
 * middle, and here on the right the apps opened lately (last first, not the pinned ones), a row that scrolls on with
 * the finger past what fits. It gives way with the dock as the launcher opens (a .dock: the same fade and slide).
 */
export function DockTray() {
  if (dockPosition.value !== "bottom") return null;
  const own = recent.value.some((k) => !dock.value.includes(k) && !windowed.value.has(k) && byKey.value.has(k));
  if (!own && !(pinnedOnly() && windowedOnly(dock.value).length)) return null;
  return (
    <div class={`dock dock-tray paged ${pageFocus.value ? "page-focus" : ""}`} data-p ref={followOpenness}>
      <div class="dock-pages">
        <RecentSection held={false} />
      </div>
    </div>
  );
}

/**
 * Home's position for its dots (pagedots.tsx): PowOS AI's page first (-1), then home's pages and the app library - as
 * the track and the screens slide (gesture.ts applyTrack), so the dot moves with the finger, not after the settle.
 */
function homeDotsAt(): [number, boolean] {
  const dx = pageDrag.value;
  const at = page.value;
  if (dx == null) return [at + 1, false];
  // Toward PowOS AI's page the whole screen slides; between home's pages, the pages' own width.
  const toAi = at === -1 || (at === 0 && dx > 0);
  // The viewport cached (viewport.ts): innerWidth read here, in the move's effects right after the track's write, was a
  // forced layout per move toward PowOS AI's page - homeDotsAt's 710 ms self time in perf-1794158824368 (11-08 18:27).
  const w = (toAi ? null : widthOf(document.querySelector(".pages"))) || viewport().w;
  return [Math.max(0, Math.min(pageCount.value, at + 1 - dx / w)), true];
}

/** Home's page dots: above the foot (the search pill and dock), centred on the pages - never under a side dock. */
function HomeDots() {
  return (
    <div class="home-dots" data-p ref={followOpenness}>
      <PageDots count={pageCount.value + 1} follow={homeDotsAt} />
    </div>
  );
}

/** The foot's pill, unless home's search is the dock's button (docksearch.tsx: it opens the launcher, with the pill). */
// OB1: on PowOS AI's page too - the button's bar is that page's input (bar.tsx seats it on the page's .ai-bar-slot).
// BM1: folded the button grows into it there and in the launcher, and back (docksearch.tsx useButtonMorph).
const HomeSearch = () => (useButtonMorph() ? <Bar /> : null);

let launcherUsed = false;
/** Home untouched this long and the page idle: the launcher is built then, not under the first swipe's finger. */
const LAUNCHER_WARM_MS = 1500;
const launcherWarm = signal(false);
/**
 * Each touch starts the wait anew: counted from home's start alone, the build (80 ms) landed in the middle of an early
 * swipe between the pages (12-27, gate home-swipes: its second swipe measured the glass again).
 */
function warmLauncher() {
  let timer = 0;
  let idle = 0;
  const down = () => (clearTimeout(timer), globalThis.cancelIdleCallback?.(idle));
  const warm = () => (stop(), void (launcherWarm.value = true));
  const wait = () => {
    down();
    // Safari has no requestIdleCallback.
    timer = window.setTimeout(() => ("requestIdleCallback" in window ? (idle = requestIdleCallback(warm)) : warm()), LAUNCHER_WARM_MS);
  };
  const on = { capture: true, passive: true };
  const stop = () => {
    down();
    removeEventListener("touchstart", down, true);
    for (const t of ["touchend", "touchcancel"]) removeEventListener(t, wait, true);
  };
  addEventListener("touchstart", down, on);
  for (const t of ["touchend", "touchcancel"]) addEventListener(t, wait, on);
  wait();
  return stop;
}

/**
 * Home's launcher (the user, 2026-10-31 15:45: "If the docking and recents is already available, we should just reuse
 * that"): the app grid (or PowOS AI's panel) in home's own page, the frost and the drawer rising behind and above the
 * dock and bar - the same elements, in place, with their state, recents, text and focus. No second dock or bar.
 */
function HomeLauncher() {
  useEffect(warmLauncher, []);
  // Mounted once home is up and idle, or on an open before that (a finger's pull or a tap), and kept. Not in home's own
  // first render, nor only on the first open: that swipe's first move took 80 ms, 60 of it building every app's cell
  // (12-24, lock1.pftrace; gate launcher-warm).
  // Read only until then: once mounted, a drag's start and end (drawerDragging, drawerOpen) re-rendered the launcher and
  // with it the drawer's every app (device 11-02 18:13: the first touchmove of a drag 107 ms, AppCell 211 renders).
  if (!launcherUsed && (launcherWarm.value || drawerOpen.value || drawerDragging.value)) launcherUsed = true;
  if (!launcherUsed) return null;
  return (
    <>
      <div class="launcher-frame tile" data-p ref={followOpenness} />
      <div class="launcher-clip" data-p ref={followOpenness}>
        <div class="launcher" data-p ref={followOpenness}>
          <div class="launcher-inner">
            <div class="drawer-clip">
              {pullKind.value === "ai" ? <AiView shown={drawerOpen.value} cls="ai-panel" pill={false} /> : <Drawer />}
            </div>
          </div>
        </div>
      </div>
    </>
  );
}

/** Home's search as the dock's button (docksearch.tsx). */
const searchDockClasses = () => `${dockButton.value ? "search-dock" : ""} ${buttonMorph.value ? "button-morph" : ""}`;

/**
 * A long press on home's own bar (not its mic: hold to talk), in edit mode only: the search's menu - bar | dock button
 * (searchwidget.tsx openSpotMenu refuses it outside edit mode: SE1). Outside it the press is the bar's own (no menu).
 */
function pillMenu(e: MouseEvent) {
  const t = e.target as HTMLElement;
  const pill = t.closest?.(".home > .bar");
  if (!pill || t.closest(".mic")) return;
  // Outside edit mode an unfocused bar's long press does nothing (no menu, no text selection); a focused field keeps
  // its own (paste, select).
  if (openSpotMenu(pill) || !pill.contains(document.activeElement)) e.preventDefault();
}

/**
 * Home's own element and its state classes. Its own component, so only it re-renders when one changes: the drag's start
 * and end (dragging, open) re-rendered Home and all under it - the pages, every tile, the dock (device 11-02 18:13: Node
 * 315, Tile 102 renders in a launcher open). Its [children] come from Home's last render, the same vnodes: Preact skips them.
 */
function HomeFrame({ children }: { children: preact.ComponentChildren }) {
  return (
    <div
      onPointerDownCapture={grabPill}
      onContextMenu={pillMenu}
      class={`home adopts ${homeDockClasses.value} ${wideHome.value ? "wide" : ""} ${pillBelow() ? "pill-below" : ""} ${searchClasses()} ${drawerDragging.value ? "dragging" : ""} ${drawerOpen.value ? "open" : ""} ${editing.value ? "editing" : ""} ${overWindows.value ? "over-windows" : ""} ${carriedApp(carry.value) ? "carry-app" : ""} ${searchDockClasses()}`}
    >
      {children}
    </div>
  );
}

export function Home() {
  // data-p: these follow the panel's openness (--p, written by gesture.ts, not through a render).
  return (
    <>
      {/* PowOS AI's page beside home: the two slide as one, so home's bar and dock go with it (gesture.ts applyScreens). */}
      <div class="screens" {...homeGestures()}>
        <PowAiPage />
        <HomeFrame>
          <div class="stage">
            <div class="home-content" data-p ref={followOpenness}>
              <Pages />
            </div>
            <HomeDots />
            {/* The launcher in place: only its grid layer moves; home's bar and dock below are its own (adopted). */}
            <HomeLauncher />
          </div>
          {/* Always the foot's pill: the launcher's face - a tap opens the overlay with its search (bar.tsx). With the
              search widget on the grid it's parked (shell.css .search-parked). */}
          {/* Or, as the user picked (Settings > style > home: "search: dock button"), no pill here: the dock's centre
              button, which expands into this bar in place (docksearch.tsx). */}
          <HomeSearch />
          <Dock />
          {wideHome.value && <DockTray />}
          <AppMenu />
          <SearchSpotMenu />
          <EditSheet />
        </HomeFrame>
      </div>
      {/* The pet (the agents' face): over home and PowOS AI's page, outside their swipes; the screens below cover it. */}
      <Pet />
      {/* Outside home: its touches never reach home's swipes. */}
      <ScreenPanel />
      <TermPicker />
      <SessionScreen />
      <AppScreen />
      <HdmiInScreen />
      <RemoteScreen />
      <GlassesScreen />
      <AgentsScreen />
      <Screens />
      {/* A widget's detail sheet (an island's long-pressed control): over home, its scrim taking the touches outside it. */}
      <WidgetSheet />
      {/* The switcher: a layer over all of home (a swipe up over an app builds it; the overview button shows it). */}
      <Recents />
      {/* A tile or app carried by a finger, over everything it can be dropped on (the pages, the dock). */}
      {/* An open folder: the tile grows into it, over everything (ui/folderview.tsx). */}
      <Folders />
      {/* A widget stack's edit sheet (ui/stacks.tsx): reorder, take out, add, unstack. */}
      <StackSheet />
      <Carried />
      <DockOutGhost />
    </>
  );
}
