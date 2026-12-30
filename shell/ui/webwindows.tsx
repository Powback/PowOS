// Web windows: an app's window as an ELEMENT of home's page (unfolded; on unless Settings.Global powos_web_windows =
// 0). docs/WEB_WINDOWS.md "Element model". The user, 2026-10-30: "the whole way we integrate windows is still hacky, it
// needs to be handled properly fully inside the powos web ui", "The apps were supposed to be working directly in the
// webview". This file is the window: its model (page, position, size, scale, z-order = list order = DOM order,
// minimised/maximised, tiles) AND its element - the title bar, buttons, edges, tile menu and dividers are DOM, plain
// web input. Only the app's pixels are native: the host (WebWindows.kt) puts the app's own buffers in a layer UNDER
// home's surface, exactly where this file measures the body every frame (position, clip, visibility, z), on the same
// draw. Over the body the page is transparent; anything above it in the DOM paints over the app and takes its taps.
import { computed, effect, signal } from "@preact/signals";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { geometryChannel, native, nextFrameId, sendGeometry } from "../apps/port.ts";
import { powos } from "../bridge.ts";
import { wideHome } from "../hosts/wide.ts";
// The shared spring's CSS vars (--spring / --spring-ms): a folded quick page's sheet rises on it.
import "./spring.ts";
import type { HostWebWindow, HostWebWindowsSnapshot, WebWindowRect } from "../types.ts";
import { Mark } from "./chrome.tsx";
import { forgetQuickReturn, QuickBar, quickGone, quickIconKeys, quickPlace, quickShown, QUICK, type QuickInfo, type QuickRect } from "./quickpage.tsx";
import { memo } from "./memo.ts";
import { fitAboveKeyboard, hasKeyboardButton, keyboardTop } from "./kbfit.ts";
import { applyHomeKeyboard, setWindowTyping } from "./kbhome.ts";
import { barReveal, edgeDown, edgeEnd, edgeMove, holdReveal, releaseReveal, revealGone, revealKept } from "./barreveal.ts";
import { usePresence } from "./reveal.tsx";
import { ContinueItem } from "./handoff.tsx";
import { confirm as hapticConfirm, tick as hapticTick } from "./haptics.ts";
import { dropAt, dropInto, freeRegion, insertAt, leaves, splitBox, tabAt, treeRects, zoneKey as dropKey, type Bar, type Tree, type Zone } from "./tiledrop.ts";

const TITLE = 36;
const RADIUS = 12;

export interface WebWin {
  id: number;
  key: string;
  label: string;
  /** The home page (its number, as pages lists them) it's pinned to. */
  page: number;
  /** Its frame in the page, CSS px. */
  x: number;
  y: number;
  w: number;
  h: number;
  /** Two fingers on its bar or edge zoom the whole window (the host's layer matrix; the app keeps its resolution). */
  scale?: number;
  /**
   * TS1: its app's CONTENT zoom (1 = the window's own density): a pinch on a tiled window's bar - the app shows less
   * (> 1) or more, the frame stays. The host's display dpi ("webwindows.zoom"). Its own property: no layout pass, tile,
   * float or swap touches it; a reload gets it back from "webwindows.list".
   */
  zoom?: number;
  /** Off its page, in the dock (a tap on the dock icon brings it back: openWebWindow). */
  minimised?: boolean;
  /**
   * PP1: its app left the window by itself (its own PiP / floating button: Android's PiP or a floating window,
   * "webwindows.pip"): no frame, no bar - the app is Android's window now; its switcher card says PiP. Expanded back,
   * the host says so and the window returns where it was.
   */
  pip?: boolean;
  /** Filling the work area (above the dock); the frame to go back to. */
  restore?: { x: number; y: number; w: number; h: number };
  /**
   * Its app is a real full-screen app on the main display now (its bar's full screen button, WebWindows.fullScreen):
   * the window is hidden, its place kept; "Back to window" on its switcher card brings it back here.
   */
  full?: boolean;
  /** Its app's task, once the host told it ("webwindows.full"). */
  task?: number;
  /**
   * TB1: its app asks its status bar hidden (immersive: a video full screen, a game) while the window is maximised
   * ("webwindows.immersive", WebWindows.immersiveScan): its bar auto-hides, the body takes its room, a pull from the
   * top slides it back in over the app ([barAutoHidden], ui/barreveal.ts).
   */
  immersive?: boolean;
  /**
   * FS1 (the user, 12-04: "The title bar still shows when a full screen video whatever is showing"): it was floating or
   * tiled when its app went immersive, so it was maximised for it ([immersiveChanged]) - its bar auto-hides as TB1's;
   * the app leaving immersive puts it back at [restore]. Dropped with [restore] (the user moved or restored it).
   */
  immersiveMax?: boolean;
  /** In a tile (see "Tiles" below): the floating frame it had before, where "float" puts it back. */
  untiled?: { x: number; y: number; w: number; h: number };
  /** Its app's content shows ("webwindows.live"): the body paints nothing; until then, the placeholder. */
  live?: boolean;
  /**
   * LW3: a Linux launch's window before KWin offers its toplevel - the placeholder at once, at its place (id < 0: the
   * host knows nothing of it, no geometry goes out). The first offer with its key takes it ([takePlaceholder]).
   */
  pending?: boolean;
  /** Its element's key: a placeholder's id, kept when KWin's window takes it (the same element: no jump). */
  el?: number;
  /**
   * "Couldn't start", with the reason - its body shows it and a close: its launch's process tree ended with no window
   * ("apps.launchfailed"), Steam's launch ended, or its offered window never drew in [LINUX_START].
   */
  failed?: string;
  /** A Linux launch's placeholder ([linuxPlaceholder]): when it was tapped (ms) - its "starting" line counts up from it. */
  since?: number;
  /**
   * SL1: a game Steam is launching (PowOS's tap or Steam's own UI, "apps.launching" - [steamLaunches]): Steam reports
   * its steps and its end, so it waits [STEAM_START] (a cold Proton start under FEX takes a minute), not [LINUX_START].
   */
  steam?: boolean;
  /** SL1: what the launch is doing now, in plain words ("Syncing saves", "Starting Proton", "Loading"): under its progress line. */
  phase?: string;
  /** SL1: minimised because Steam is asking something in its own window; back when the launch goes on. */
  asking?: boolean;
  /**
   * Its app draws its own complete frame (a Linux window with client-side decorations: Brave, Chrome, Steam, a GTK
   * header bar; kwin 0046 "decor ... own"): no PowOS bar over it (one bar, never two) - its own drag moves this frame
   * ("webwindows.moveresize"), a hold on that drag opens the tile menu.
   */
  ownFrame?: boolean;
  /** A quick page (ui/quickpage.tsx): one settings page as a compact card - no tiles, dock or recents; [QuickEl]. */
  quick?: QuickInfo;
  /**
   * The web window it belongs with (docs/WEB_WINDOWS.md §3.2 transients: KWin's "parent", kwin 0044 - a dialog such as
   * Dolphin's Properties or Steam's "Steam Dialog", a second window of the app): opened centred over it on its page
   * ([transientPlace]), kept just above it in z ([raise]), minimised and moved to a page with it ([withChildren]),
   * closed with it ([forget]).
   */
  parent?: number;
  /**
   * §3.2 T2b (kwin 0079): a modal dialog of its [parent] - a tap on the parent (or on any window between them) raises
   * this one at once, without waiting for KWin, and the parent's app takes no input while it is up ([modalOver]).
   */
  modal?: boolean;
  /** A real dialog of its [parent] (KWin's transient-for: its offer has a size), not a window only tied to it by its process. */
  dialog?: boolean;
  /** Minimised with the window it belongs with (that one's id): back when that one is ([withChildren]). */
  minimisedWith?: number;
}

/** An app's icon URL by its key (state.ts sets it: this file can't import that one), or undefined. */
let iconOf: (key: string) => string | undefined = () => undefined;
export function setIconOf(f: (key: string) => string | undefined) {
  iconOf = f;
}

/** The home page on screen (its number), as state.ts knows it: where the switcher's split screen tiles. */
let shownPage = () => 1;
export function setShownPage(f: () => number) {
  shownPage = f;
  tellLinuxFront();
}
/** The page number beside the one on screen ([side] -1 left, 1 right), or null: none that way (state.ts sets it). */
let pageBeside: (side: -1 | 1) => number | null = () => null;
export function setPageBeside(f: (side: -1 | 1) => number | null) {
  pageBeside = f;
}

/** Bottom first: the last one is on top. */
export const webWins = signal<WebWin[]>([]);

let checkedAt = 0;
let on = false;

async function enabled(): Promise<boolean> {
  const ww = powos.webwindows;
  if (!ww) return false;
  if (Date.now() - checkedAt > 5000) {
    on = await ww.enabled().catch(() => false);
    checkedAt = Date.now();
  }
  return on;
}

/** Web windows can open here (unfolded, the setting on): the switcher's split screen tiles instead of Android's split. */
export async function webWindowsOn(): Promise<boolean> {
  return wideHome.value && (await enabled());
}

/** App [key] has a live web window on this home (a minimised one too; a failed placeholder doesn't count). */
export const hasWebWindow = (key: string) => webWins.value.some((w) => w.key === key && !w.failed);

/** Opens an Android app as a home element on [page] (unfolded, the setting on): false leaves the launch to the caller. */
export async function openWebWindow(key: string, label: string, page: number): Promise<boolean> {
  if (key.startsWith("l:")) return (await linuxWindow(key, label, page)) != null;
  return (await openWindow(key, label, page)) != null;
}

/** [openWebWindow], with the window's id (null: not a window). A page tiling with an empty tile puts it there. */
/**
 * A Linux app ("l:"): its windows come from KWin ("webwindows.adopt" with a KWin id). One that has a web window already
 * comes to [page], on top, as an Android app's does; else (or that window couldn't start) the tap launches it with a
 * placeholder window on [page] at once (LW3: the user, 2026-10-30, "they shoulf have a splash screen"), which its first
 * toplevel takes. null: not one (the caller launches it as before).
 */
async function linuxWindow(key: string, label: string, page: number): Promise<number | null> {
  if (!wideHome.value || !(await enabled())) return null;
  // One that couldn't start goes: a tap is a new try (a stuck one never blocks the app: Dolphin, 2026-10-30 21:01).
  for (const w of webWins.value.filter((v) => v.key === key && v.failed)) close(w.id);
  return existingWindow(key, page) ?? linuxPlaceholder(key, label, page);
}

/**
 * How long a window KWin offered may take to draw its first frame: then "couldn't start". Never a bound on the launch
 * itself: a tap's placeholder waits while the launch's process tree runs (FEX apps take minutes; the user 12-05: "shown
 * as FAILED while it is still starting") and fails only when the host says the tree ended ("apps.launchfailed",
 * powos-open-task "failed: exited N"). The gate shortens it.
 */
export const LINUX_START = { ms: 20_000 };
let placeholders = 0;

/** A Linux launch's placeholder window (LW3) on [page], on top, and the launch itself (the host: powos-run). */
function linuxPlaceholder(key: string, label: string, page: number): number {
  const id = --placeholders;
  webWins.value = [...webWins.value, { id, el: id, key, label, page, ...cascade(), pending: true, since: Date.now() }];
  fillEmptyTile(page, id);
  reach(id);
  void powos.apps.launch(key).catch(() => update(id, { failed: "The launch failed." }));
  return id;
}

// The host: a Linux launch of [key] couldn't start (its command ended with no window, or never ran; Runtime.openRooted):
// its waiting window says so with the reason at once, not "loading" until [LINUX_START] (Dolphin, 2026-10-30 21:00).
powos.on("apps.launchfailed", ({ key, reason }: { key: string; reason?: string }) => {
  for (const w of webWins.value.filter((v) => v.key === key && !v.live && !v.failed)) update(w.id, { failed: `${(reason || "The launch failed").replace(/\.$/, "")}.` });
});
// Its window opened as an Android task of its own, not here (a full-screen game covered home): its waiting placeholder
// goes. Left there, it never ended and took every later tap for its running window (12-23 19:39, Kate and Dolphin).
powos.on("apps.launchedastask", ({ key }: { key: string }) => {
  for (const w of webWins.value.filter((v) => v.key === key && v.pending)) close(w.id);
});
// A Linux window whose content stopped and didn't come back after two rebinds (host ConsumerLane, 7d3bc624): its body
// says so instead of an endless placeholder (10-31 16:01 "Dolphin is loading forever").
powos.on("webwindows.failed", ({ id, reason }: { id: number; reason: string }) => update(id, { live: false, failed: reason }));

/**
 * Window [id] - KWin's window, or a Steam launch's placeholder - not live in [LINUX_START]: "couldn't start" - never
 * forever. A Steam game's ([WebWin.steam]) gets [STEAM_START] in all: Steam says itself when its launch ends
 * ([steamLaunches]). A tap's own placeholder has no deadline ([linuxPlaceholder]): the host ends it.
 */
function watchStart(id: number, ms = LINUX_START.ms) {
  setTimeout(() => {
    const w = webWins.value.find((v) => v.id === id);
    if (!w || w.live || w.failed) return;
    if (w.steam && ms < STEAM_START.ms) return watchStart(id, STEAM_START.ms - ms);
    update(id, { failed: w.pending ? "It opened no window." : "Its window never drew." });
  }, ms);
}

/** SL1: how long a Steam game's launch may take to show its window ([watchStart]); also how old a launch may be to get a placeholder. */
export const STEAM_START = { ms: 180_000 };

/** One game launch Steam runs, as the host reports it ("apps.launching": RunningApps.launchesFor, powos-sleep-gui SteamLaunches). */
interface SteamLaunch {
  /** The key its window will be offered as (the drawer entry that starts it, else "l:steam_app_<appid>"). */
  key: string;
  label: string;
  appid: string;
  /** launching (Steam's steps), asking (a question in Steam's window), running (the game's process), ended. */
  state: "launching" | "asking" | "running" | "ended";
  phase?: string;
  /** Why it ended (ended only). */
  reason?: string;
  /** When it started (epoch s). */
  since: number;
  /**
   * Its game's own Android task holds it (SteamLaunchTasks: folded - a fold mid-launch too - or its window opened as a
   * full-screen task): no placeholder here, and one waiting goes - the task shows the launch.
   */
  task?: boolean;
}

/**
 * SL1 (the user, 11-07: "if steam is launching a game why arent we seeing the splashscreen app placeholder window thing
 * we made? like everything should feel completely native and snappy"): a game Steam launches - from Steam's own UI
 * (Big Picture, its library) as well as PowOS's tap - shows the launch's placeholder window from its first step, as a
 * tap on a PowOS icon does (LW3), filling the work area like the game will, with Steam's phase under its progress line.
 * The game's window takes it when KWin offers it (adoptWebWindow -> takePlaceholder: the same element, no jump), and
 * its first frame ("webwindows.live") shows the game in it. Ended before its window: "couldn't start" with why and a
 * close. Steam asking something (a cloud conflict, the shader skip): the placeholder steps aside (minimised) so Steam's
 * window shows, and comes back when the launch goes on. A game with its window already: nothing to do.
 */
async function steamLaunches(list: SteamLaunch[]) {
  for (const l of list) await steamLaunch(l);
}

/** [steamLaunches] for one launch. */
async function steamLaunch(l: SteamLaunch) {
  const launch = `${l.appid}@${l.since}`;
  // Its game's window shows already: this launch is that window's (never a second placeholder for it, also once the
  // window closed and Steam's "ended" is still on its way).
  if (webWins.value.some((v) => v.key === l.key && v.live)) return void steamSeen.add(launch);
  const w = webWins.value.find((v) => v.key === l.key && (v.pending || v.failed || v.steam));
  if (l.task) return steamToTask(w, launch);
  if (w) return steamUpdate(w, l, launch);
  if (!newSteamLaunch(l, launch) || !(await webWindowsOn())) return;
  // Placed meanwhile (another event while the host answered).
  if (webWins.value.some((v) => v.key === l.key) || steamSeen.has(launch)) return;
  steamSeen.add(launch);
  steamPlaceholder(l);
}

/** A launch that gets a placeholder: going on, not seen yet, recent (not from before this page: a reload mid-game). */
const newSteamLaunch = (l: SteamLaunch, launch: string) =>
  (l.state === "launching" || l.state === "running") && !steamSeen.has(launch) && Date.now() - l.since * 1000 <= STEAM_START.ms;

/** Launch [l]'s step on its waiting window [w] (a placeholder, or the game's window before its first frame). */
function steamUpdate(w: WebWin, l: SteamLaunch, launch: string) {
  if (l.state === "ended") return steamEnded(w, l);
  // One that couldn't start before Steam said anything (LW3's own): a tap is its new try.
  if (w.failed && !w.steam) return;
  steamSeen.add(launch);
  // A PowOS tap's placeholder (LW3, cascaded) fills the work area as a game does.
  if (!w.steam && w.pending && !w.restore) toggleMaximise(w.id);
  const asking = l.state === "asking";
  update(w.id, { steam: true, phase: l.phase, failed: undefined, ...askingChange(w, asking) });
  if (!asking && w.asking) raise(w.id);
}

/** The launch is its game's task's now ([SteamLaunch.task]): a placeholder still waiting here goes (a fold mid-launch), never a second one. */
function steamToTask(w: WebWin | undefined, launch: string) {
  steamSeen.add(launch);
  if (w?.pending && w.id < 0) close(w.id);
}

/** Steam asking something ([asking]): the waiting window minimised so Steam's window shows; back once it goes on. */
const askingChange = (w: WebWin, asking: boolean): Partial<WebWin> => (asking !== !!w.asking ? { minimised: asking, asking: asking || undefined } : {});

/** Launch [l] ended before its window's first frame: [w] says why, with a close. */
function steamEnded(w: WebWin, l: SteamLaunch) {
  if (!w.failed) update(w.id, { failed: `${(l.reason || "It ended").replace(/\.$/, "")}.`, phase: undefined, minimised: false, asking: undefined });
}

/** SL1: the launches ("<appid>@<since>") that have their placeholder or window already. */
const steamSeen = new Set<string>();
powos.on("apps.launching", (list: SteamLaunch[]) => void steamLaunches(Array.isArray(list) ? list : []));

/** SL1: the placeholder window of a Steam launch on the page on screen, on top, filling the work area - no launch of its own (Steam runs it). */
function steamPlaceholder(l: SteamLaunch): number {
  const id = --placeholders;
  const page = shownPage();
  webWins.value = [...webWins.value, { id, el: id, key: l.key, label: l.label, page, ...cascade(), pending: true, steam: true, phase: l.phase }];
  toggleMaximise(id);
  watchStart(id);
  console.info(`[steam-launch] ${l.label} (${l.appid}): placeholder ${id} at ${l.phase ?? l.state}`);
  return id;
}

/**
 * A new window's default frame (page px): half the screen wide, cascaded: of 6 places 32 px apart, the next after
 * the newest window's where none stands, so that one's bar stays in sight. By their number alone, one opened after an
 * older one was closed lay exactly over the newest (window-bench's storm, 12-27: "no uncovered spot on its bar").
 */
export function cascade(): { x: number; y: number; w: number; h: number } {
  const steps = [0, 1, 2, 3, 4, 5];
  const taken = webWins.value.map((w) => steps.find((i) => w.x === 48 + 32 * i && w.y === 72 + 32 * i));
  const from = 1 + (taken.findLast((i) => i != null) ?? -1);
  const d = 32 * (steps.map((i) => (from + i) % 6).find((i) => !taken.includes(i)) ?? from % 6);
  return { x: 48 + d, y: 72 + d, ...cascadeSize() };
}

/**
 * KWin's toplevel [kwin] for placeholder [ph] (LW3): the host's window at the placeholder's body, then the same model
 * entry and element under the host's id (its frame, page, tile and z kept). Closed meanwhile: the window goes too.
 */
async function takePlaceholder(ph: WebWin, kwin: number, ownFrame?: boolean, size?: Size): Promise<boolean> {
  const bar = ownFrame ? 0 : TITLE;
  // The frame gets the app's own size while the placeholder still shows - not one the user sized meanwhile (WS1).
  if (size && atDefaultSize(ph)) followOwnSize(ph.id, size, bar);
  const rect = bodyRect(webWins.value.find((w) => w.id === ph.id) ?? ph, bar, !size);
  const id = await powos.webwindows!.open(ph.key, rect, undefined, kwin).catch(() => -1);
  if (id < 0) return false;
  if (!webWins.value.some((w) => w.id === ph.id)) {
    void powos.webwindows!.close(id);
    return true;
  }
  hostGave(id);
  becomes(ph.id, id, { pending: undefined, failed: undefined, ownFrame: ownFrame || undefined });
  takenAt.set(id, Date.now());
  watchStart(id);
  return true;
}

/** Placeholder [ph]'s body (viewport px) under a [bar]: as its element is ([drawn]), else by its frame. */
function bodyRect(ph: WebWin, bar: number, drawn: boolean): WebWindowRect {
  const b = drawn ? document.querySelector(`.webwindow[data-wwid="${ph.id}"] .webwindow-body`)?.getBoundingClientRect() : null;
  if (b?.width) return { left: b.left, top: b.top, width: b.width, height: b.height };
  const o = pageOrigin();
  return { left: ph.x + o.x, top: ph.y + o.y + bar, width: ph.w, height: ph.h - bar };
}

/** Window [from] is window [to] now, with [change]: the same element, place and tile (no jump). */
function becomes(from: number, to: number, change: Partial<WebWin>) {
  webWins.value = webWins.value.map((w) => (w.id === from ? { ...w, ...change, id: to, el: w.el ?? from } : w));
  const t = tiledOn(from);
  if (t != null) setTiling(t, { ...tilings.value[t], ids: tilings.value[t].ids.map((v) => (v === from ? to : v)) });
  if (tileMenu.value === from) tileMenu.value = to;
}

/** The frame size each window last got from its app ([followOwnSize]), by its element's key. */
const elOf = (w: WebWin) => w.el ?? w.id;
const appSized = new Map<number, { w: number; h: number }>();
/** Frame [w] has the size it was given by default ([cascade]) or by its app (a splash before this window): the user never sized it. */
const atDefaultSize = (w: WebWin) => [cascadeSize(), appSized.get(elOf(w))].some((s) => w.w === s?.w && w.h === s?.h);

/** When each launch's window took its placeholder (ms), and the last touch each window's app got ([betweenWindows]). */
const takenAt = new Map<number, number>();
const touchedAt = new Map<number, number>();
/** A launch's window that closed itself this soon was a splash or an updater: the app is still starting. */
const SPLASH_MS = 10_000;

/**
 * WS2 (the user, 12-30: "The loading indicator for Steam is bugged on the window"): Steam starts through several windows
 * (its logo 1.4 s, its updater 3.2 s, then the sign-in, with 0.9 s of nothing between - window-log 12-28 20:31); each
 * close took the frame away and the next one opened elsewhere. Launch window [id] closed by its app within [SPLASH_MS],
 * no finger of the user on it: its frame is the launch's placeholder again, which the next window takes. None within
 * [LINUX_START]: it goes, quietly.
 */
function betweenWindows(id: number) {
  const w = webWins.value.find((v) => v.id === id);
  const took = takenAt.get(id);
  const touched = touchedAt.get(id) ?? 0;
  takenAt.delete(id);
  touchedAt.delete(id);
  if (!w || took == null || w.since == null || Date.now() - took > SPLASH_MS || Date.now() - touched < 2000) return;
  if (webWins.value.some((v) => v.id !== id && v.key === w.key && !v.failed)) return;
  const ph = --placeholders;
  becomes(id, ph, { pending: true, live: undefined, failed: undefined, task: undefined, ownFrame: undefined });
  setTimeout(() => {
    if (webWins.value.some((v) => v.id === ph && v.pending)) close(ph);
  }, LINUX_START.ms);
}

// ---- WS1: a window has the size of what is in it (kwin 0090 "own-size") --------------------------------------------
//
// The user, 12-30: "The window is not following the resolution of the relevant windows". Every Linux window opened in
// the same half-screen frame: Steam's sign-in window (1575x990) in 1135x1364, cut off on the right and empty below.
// Its frame opens at the size its app gave it, follows when the app resizes itself, and one its app's size hints
// refuse becomes the nearest size they allow. A frame the user or the page owns (a tile, maximised, full screen, a
// resize under way) stays: KWin sizes the app to it, or shows a fixed-size one whole in it.

type Size = { width: number; height: number };

/** The default frame's size ([cascade]). */
const cascadeSize = () => ({ w: Math.round(innerWidth * 0.5), h: Math.round(innerHeight * 0.6) });

/**
 * The frame for an app's body [size] (CSS px) under a [bar], inside the work area, or null (no size). [refused]: the
 * app takes no other shape, so a too large one shrinks as a whole. Never smaller than its bar's buttons need.
 */
export function ownFrameSize(size: Size | undefined, bar: number, refused = false): { w: number; h: number } | null {
  if (!size || !(size.width > 0 && size.height > 0)) return null;
  const a = maxArea();
  const [aw, ah] = [a.right - a.left, a.bottom - a.top - bar];
  const k = refused ? Math.min(1, aw / size.width, ah / size.height) : 1;
  return { w: Math.max(Math.min(aw, size.width * k), 200), h: Math.max(Math.min(ah, size.height * k), 96) + bar };
}

/** The last size an app gave while its window's frame was being resized by hand: applied when the finger is up. */
const ownLater = new Map<number, { size: Size; refused: boolean }>();

/** Window [w] is gone: what its frame's size came from too. */
function forgetSizes(w: WebWin | undefined) {
  if (!w) return;
  appSized.delete(elOf(w));
  for (const m of [placedOn, ownLater, takenAt, touchedAt]) m.delete(w.id);
}

/** Window [w]'s frame is its own: no tile, not maximised, full screen, PiP or a quick page. */
const floats = (w: WebWin) => !w.restore && !w.full && !w.pip && !w.quick && tiledOn(w.id) == null;

/** Window [id]'s frame at its app's own body [size], its top left kept unless it would leave the work area. */
function followOwnSize(id: number, size: Size | undefined, bar: number, refused = false) {
  const w = webWins.value.find((v) => v.id === id);
  if (!w || !size || !floats(w)) return;
  if (resizing.has(id) || appDrags.has(id)) return void ownLater.set(id, { size, refused });
  const f = ownFrameSize(size, bar, refused);
  if (!f || Math.hypot(f.w - w.w, f.h - w.h) < 0.5) return;
  appSized.set(elOf(w), f);
  update(id, { ...f, ...wholeInside({ x: w.x, y: w.y, ...f }, w.scale ?? 1) });
}

/** Frame [f]'s place (page px) with all of it inside the work area, below the status bar. */
function wholeInside(f: Box, scale: number): { x: number; y: number } {
  const a = maxArea();
  const o = pageOrigin();
  const at = (v: number, size: number, lo: number, hi: number) => Math.max(lo, Math.min(v, hi - size));
  return { x: at(f.x + o.x, f.w * scale, a.left, a.right) - o.x, y: at(f.y + o.y, f.h * scale, a.top, a.bottom) - o.y };
}

powos.on("webwindows.ownsize", (m: { id: number; refused?: boolean } & Size) =>
  followOwnSize(m.id, m, webWins.value.find((w) => w.id === m.id)?.ownFrame ? 0 : TITLE, !!m.refused));

/** The resize of window [id] ended: the size its app gave meanwhile, if any. */
function ownSizeNow(id: number) {
  const s = ownLater.get(id);
  ownLater.delete(id);
  if (s) followOwnSize(id, s.size, webWins.value.find((w) => w.id === id)?.ownFrame ? 0 : TITLE, s.refused);
}

/**
 * App [key]'s window already (its id, brought to [page] - or to the front as its full-screen app), or null: none. The
 * ONE running-window lookup of every launch (dock, drawer, home icon, search, assist, overlays -> state.ts launch ->
 * openWebWindow), Android and Linux alike (the user 11-03: tapping Steam "launches a SECOND Steam instead of focusing the
 * running one"): a full-screen Linux window was skipped here, so a tap made a placeholder and a second launch.
 */
function existingWindow(key: string, page: number): number | null {
  // Already a window: it comes to this page, on top - never a second display for the same app (its task would move).
  // One that couldn't start is no running window (linuxWindow closes it and tries again).
  const open = webWins.value.find((w) => w.key === key && !w.failed);
  if (!open) return null;
  // A full-screen app now: it comes to the front as one (never a second window).
  if (open.full && powos.webwindows?.fullScreen) {
    void powos.webwindows.fullScreen(open.id);
    return open.id;
  }
  return cameHere(open.id, page);
}

/** Window [id] to [page], not minimised, on top: its id. */
function cameHere(id: number, page: number): number {
  showTab(id);
  toPageOf(id, page);
  // On its page and reachable: a window left outside every page (an x off by a page width) comes onto this one.
  const w = webWins.value.find((v) => v.id === id);
  const at = w && !w.full ? clampPlace(w.x, w.y, w.w) : null;
  update(id, { minimised: false, ...(at && (at.x !== w!.x || at.y !== w!.y) ? at : {}) });
  raise(id);
  return id;
}

/**
 * Window [id] onto [page]: tiled on ANOTHER page, it leaves that tiling first (the others close up) - never a tile kept
 * for a window that is gone (the user 11-03, Chrome dragged out onto another page: "It moved the old one and it broke the
 * grid" - its half stayed empty). On [page] it floats at its own frame, or takes an empty tile there.
 */
function toPageOf(id: number, page: number) {
  const was = webWins.value.find((w) => w.id === id)?.page;
  const tiled = tiledOn(id);
  if (tiled != null && tiled !== page) untile(id, "float");
  update(id, { page });
  if (was !== page) fillEmptyTile(page, id);
}

/**
 * Opens in flight by app key (the user, 10-31: "Sometimes it shows it as empty if it's opening two instances of the
 * app"): a second tap while the first open waits for the host gets THAT open's window, never a second bridge call.
 */
const opening = new Map<string, Promise<number | null>>();

/**
 * How long an Android window may stand with no task bound (never "live") before it goes: never left empty. [ms] counts
 * from the host's launch of its app ("webwindows.launched": its display made and mirrored, the activity started), not
 * from the open - the emulator, 12-03 03:06/03:14: the first show came 4571 / 3751 ms after the open, so a clock from
 * the open removed the window before its task could exist and the launch gave no window at all. [openMs]: the open's
 * own budget until that launch (a host that never launches - or predates the event - still loses the empty frame).
 * [ms] is only the page's safety net BEHIND the host's own bound: the host goes "live" once a task lands on the
 * window's display, and at the latest ESCAPE_CHECK_MS (3 s) + LIVE_AFTER_MS after the launch even with none
 * (WebWindows.liveWhenDrawn) - so a page clock of the same 3 s raced it and lost whenever the host was a little slow.
 * The emulator, 12-03 03:55 (ww-keyboard, a just-installed app's cold start, system_server's task lock contended):
 * launched 45.6, task on the display 46.06, "live" 51.0 - the page removed the window at 49.9 and the launch gave no
 * window at all. 10 s: well past the host's bound on a loaded device, still short of an empty frame left standing.
 */
export const BOUND = { ms: 10_000, openMs: 15_000 };

export async function openWindow(key: string, label: string, page: number): Promise<number | null> {
  const inFlight = opening.get(key);
  if (inFlight) {
    const id = await inFlight;
    return id == null || !webWins.value.some((v) => v.id === id) ? id : cameHere(id, page);
  }
  const p = openFresh(key, label, page);
  opening.set(key, p);
  try {
    return await p;
  } finally {
    opening.delete(key);
  }
}

async function openFresh(key: string, label: string, page: number): Promise<number | null> {
  // An Android app ("a:") or an installed .pow web app ("w:", the host's WebAppActivity on its site; issue #8).
  if (!wideHome.value || !(key.startsWith("a:") || key.startsWith("w:")) || !(await enabled())) return null;
  const had = existingWindow(key, page);
  if (had != null) return had;
  return openHost(key, label, page, false);
}

/**
 * The host's window for Android app [key] on [page]: a new one, or (one display per app task) the app's existing one,
 * which comes here. [another]: a second instance of an app that has a window (the host forces it for every app Android
 * lets run twice; a singleTask / singleInstance one answers with its existing window).
 */
async function openHost(key: string, label: string, page: number, another: boolean): Promise<number | null> {
  const { x, y, w, h } = cascade();
  // Its first rect is a guess; the element reports its real one on its first frame.
  const ww = powos.webwindows!;
  const rect = { left: x, top: y + TITLE, width: w, height: h - TITLE };
  const id = await (another && ww.openAnother ? ww.openAnother(key, rect) : ww.open(key, rect)).catch(() => -1);
  if (id < 0) return null;
  // The host's window for this app already (its task on another display or page, minimised, split): that one comes
  // here, never a second entry or display.
  if (webWins.value.some((v) => v.id === id)) return cameHere(id, page);
  hostGave(id);
  webWins.value = [...webWins.value, { id, key, label, page, x, y, w, h }];
  fillEmptyTile(page, id);
  reach(id);
  watchBound(id, key);
  return id;
}

// ---- the window the user is in: Back / Forward go to it (the host's WindowKeys.kt) ---------------------------------
// The user, 11-01 (Chrome floating over home): "when I use the back or forward button/gesture it doesn't do anything for
// the given window". A press on a window (its bar or body) makes it the user's at once; home is theirs again only after a
// whole press outside every window (its UP: the edge back gesture's own DOWN on home is cancelled, so it never takes
// the focus off the window it is meant for).
let focusedWin = -1;
/** [force]: tell the host even if the page last gave it [id] (the host may have moved it since: a dialog it opened). */
function focusWin(id: number, force = false) {
  if (id === focusedWin && !force) return;
  focusedWin = id;
  void powos.webwindows?.focus?.(id);
}
if (typeof addEventListener === "function") {
  let outside = false;
  addEventListener(
    "pointerdown",
    (e) => {
      const el = (e.target as Element | null)?.closest?.(".webwindow[data-wwid]");
      const id = el ? Number(el.getAttribute("data-wwid")) : NaN;
      outside = !Number.isFinite(id);
      if (!outside) focusWin(id);
    },
    { capture: true, passive: true },
  );
  addEventListener("pointerup", () => outside && focusWin(-1), { capture: true, passive: true });
  addEventListener("pointercancel", () => (outside = false), { capture: true, passive: true });
}

// ---- quick pages (ui/quickpage.tsx; the host: QuickPages.kt) --------------------------------------------------------

// The host started a quick page's launch: its card here, springing out of [anchor]; its page starts on the card's display.
powos.on("quickpage.show", (m: { token: string; pkg: string; label: string; anchor?: QuickRect | null }) => {
  void openQuick(m).then((id) => {
    if (id == null) {
      forgetQuickReturn();
      void powos.quickpage?.refused(m.token);
    } else quickShown(m.token);
  });
});

/**
 * Quick page [m]'s card on the page on screen (one at a time: an open one goes): its id, or null (the host's net runs).
 * Folded too - the web-window layer's first folded user (the manager, 11-01: "web windows being unfolded-only is no
 * excuse"): one card display, a sheet full width minus 16 rising above the bar. Every other window stays unfolded-only.
 */
export async function openQuick(m: { token: string; pkg: string; label: string; anchor?: QuickRect | null }): Promise<number | null> {
  if (!(await enabled())) return null;
  for (const w of webWins.value.filter((v) => v.quick)) close(w.id);
  const sheet = !wideHome.value || innerWidth < QUICK.folded;
  const p = quickPlace(m.anchor ?? undefined, workArea(), sheet, innerHeight);
  const key = `q:${m.token}`;
  const id = await powos.webwindows!.open(key, { left: p.x, top: p.y + TITLE, width: p.w, height: p.h - TITLE }).catch(() => -1);
  if (id < 0) return null;
  const o = pageOrigin();
  hostGave(id);
  const quick: QuickInfo = { token: m.token, pkg: m.pkg, anchor: m.anchor ?? undefined, sheet: sheet || undefined, origin: p.origin };
  webWins.value = [...webWins.value, { id, key, label: m.label, page: shownPage(), x: p.x - o.x, y: p.y - o.y, w: p.w, h: p.h, quick }];
  return id;
}

// A fold / unfold: an open quick page's card was placed for the other screen (a folded sheet, an unfolded card) - it goes.
let quickWide = wideHome.peek();
wideHome.subscribe((wide) => {
  if (wide === quickWide) return;
  quickWide = wide;
  for (const w of webWins.value.filter((v) => v.quick)) close(w.id);
});

/** Quick page [id] reopened in its app's normal window (the host closes the card and its task, then launches it). */
function popOut(win: WebWin) {
  const q = powos.quickpage;
  if (!q || !win.quick) return close(win.id);
  quickGone(win.quick.token, "popout");
  void q.popout(win.quick.token, win.id);
  webWins.value = webWins.value.filter((w) => w.id !== win.id);
}

/** A quick page's card: a scrim (a tap outside closes), the card on the backdrop glass with its small bar and the page. */
function QuickEl({ win, z }: { win: WebWin; z: number }) {
  const body = useRef<HTMLDivElement>(null);
  const fit = fitted(win);
  const frame = { position: "absolute", left: `${fit.x}px`, top: `${fit.y}px`, width: `${fit.w}px`, height: `${fit.h}px`, zIndex: 20 + z, display: "flex", flexDirection: "column", transformOrigin: win.quick?.origin } as const;
  return (
    <>
      <div class="quickpage-scrim" style={{ zIndex: 19 + z }} onPointerDown={(e) => (e.stopPropagation(), close(win.id))} />
      <div class={`webwindow quickpage${win.quick?.sheet ? " quick-sheet" : ""}${win.live ? " live" : ""}`} data-wwid={win.id} data-z={z} data-quick={win.quick?.token} style={frame}>
        <QuickBar label={win.label} icon={quickIconKeys(win.quick?.pkg).map(iconOf).find(Boolean) ?? iconOf(win.key)} height={TITLE} onPopOut={() => popOut(win)} onClose={() => close(win.id)} />
        <Body win={win} body={body} />
      </div>
    </>
  );
}

/** Each unbound window's pending removal ([watchBound]), by id: restarted by the host's launch. */
const boundTimers = new Map<number, ReturnType<typeof setTimeout>>();

/**
 * Window [id] with no task bound (never live) [BOUND.ms] after the host launched its app ("webwindows.launched"), or
 * [BOUND.openMs] after the open when no launch comes: removed, logged - never an empty frame.
 */
function watchBound(id: number, key: string, launched = launchedEarly.delete(id)) {
  clearTimeout(boundTimers.get(id));
  const ms = launched ? BOUND.ms : BOUND.openMs;
  boundTimers.set(
    id,
    setTimeout(() => {
      boundTimers.delete(id);
      const w = webWins.value.find((v) => v.id === id);
      if (!w || w.live || w.task != null || w.full) return;
      console.warn(`webwindows: window ${id} (${key}) has no task ${ms} ms after its ${launched ? "app's launch" : "open (no launch)"}: removed, not left empty`);
      close(id);
    }, ms),
  );
}

/** Launches the host reported before the page had the window's entry (its open's answer still on the way). */
const launchedEarly = new Set<number>();

/** The host started window [id]'s app (WebWindows.attach): the [BOUND] clock starts now, not at the open. */
powos.on("webwindows.launched", (id: number) => {
  const w = webWins.value.find((v) => v.id === id);
  if (w) {
    if (boundTimers.has(id)) watchBound(id, w.key, true);
  } else if (launchedEarly.add(id).size > 32) launchedEarly.delete(launchedEarly.values().next().value!);
});

/** Where an adopted window goes: its [body] (viewport CSS px) plus its [bar], else a default size centred in the work
 * area (kwin 0090: at the [size] its app opened it at); clamped into the work area (viewport px). */
function adoptPlace(body: WebWindowRect | undefined, bar: number, size?: Size): { vx: number; vy: number; w: number; h: number } {
  const a = workArea();
  const aw = a.right - a.left;
  const ah = a.bottom - a.top;
  const own = body ? null : ownFrameSize(size, bar);
  const w = own?.w ?? Math.max(Math.min(aw, Math.round(body ? body.width : innerWidth * 0.5)), 200);
  const h = own?.h ?? Math.max(Math.min(ah, Math.round(body ? body.height + bar : innerHeight * 0.6)), 160);
  const sx = body ? body.left : a.left + (aw - w) / 2;
  const sy = body ? body.top - bar : a.top + (ah - h) / 2;
  const vx = Math.round(Math.min(Math.max(sx, a.left), a.right - w));
  const vy = Math.round(Math.min(Math.max(sy, a.top), a.bottom - h));
  return { vx, vy, w, h };
}

/**
 * §3.2 transients: where a child window opens - centred over its [parent]'s frame (viewport px: the page frame plus
 * [o]), clamped into the work area as any adopted window. T2b: at its own [size] (the dialog's body as KWin sized it,
 * kwin 0079; its frame adds the [bar]), else at most the default size and a little smaller than the parent so its edges
 * show around it (an older KWin says no size).
 */
function transientPlace(
  parent: WebWin,
  o: { x: number; y: number },
  size?: { width: number; height: number },
  bar = TITLE,
): { vx: number; vy: number; w: number; h: number } {
  const a = workArea();
  const aw = a.right - a.left;
  const ah = a.bottom - a.top;
  const own = size && size.width > 0 && size.height > 0;
  const w = own ? Math.min(Math.round(size.width), aw) : Math.max(Math.min(Math.round(parent.w * 0.8), Math.round(innerWidth * 0.5), aw), 200);
  const h = own ? Math.min(Math.round(size.height) + bar, ah) : Math.max(Math.min(Math.round(parent.h * 0.8), Math.round(innerHeight * 0.6), ah), 160);
  const cx = parent.x + o.x + parent.w / 2;
  const cy = parent.y + o.y + parent.h / 2;
  const vx = Math.round(Math.min(Math.max(cx - w / 2, a.left), a.right - w));
  const vy = Math.round(Math.min(Math.max(cy - h / 2, a.top), a.bottom - h));
  return { vx, vy, w, h };
}

/**
 * An app's running task made a window here (the host's "webwindows.adopt": the switcher's "PowOS desktop window", the
 * system window menu's "Desktop window" - ShellBridge.toWebWindow is the one path): a new window on [page] holding THAT
 * task (moved onto the window's display, not launched again), at [body] (viewport CSS px: where the app floated, or its
 * last place by hand) inside the work area, else a default size centred in it. Home goes to [page], the window on top.
 * A tiling on [page] with an empty tile puts it there (fillEmptyTile), as [openWindow] does.
 */
/** The drawer key of KWin's stand-in window for an Android app ([adoptWebWindow]). */
const ANDROID_STAND_IN = "l:android-";

export async function adoptWebWindow(
  m: { task?: number; kwin?: number; key: string; label: string; body?: WebWindowRect; ownFrame?: boolean; alts?: string[]; parent?: number; size?: Size; own?: Size; modal?: boolean },
  page: number,
): Promise<boolean> {
  // Plan 2.4: one adoption per offer at a time - the event's and a snapshot's (its pendingLinux) are the same one. Once
  // it's done the host has taken the offer (a late snapshot's copy only gets "not offered" back: -1, nothing made).
  const kwin = m.kwin;
  if (kwin == null) return adoptNow(m, page);
  if (offersSeen.has(kwin)) return false;
  offersSeen.add(kwin);
  try {
    return await adoptNow(m, page);
  } finally {
    offersSeen.delete(kwin);
  }
}

/**
 * §3.2 transients: the web window offer [m] belongs with (KWin's "parent": a dialog, a second window of the app), shown
 * here - the new window is its child: on its page, centred over it, above it, never a launch's placeholder.
 */
function transientParent(m: { kwin?: number; parent?: number }): WebWin | undefined {
  if (m.kwin == null || m.parent == null) return undefined;
  return webWins.value.find((w) => w.id === m.parent && !w.pending && !w.minimised && !w.full);
}

/**
 * A Linux launch's placeholder waiting for offer [m]'s app (LW3; by its key - the host matched app_id to the .desktop -
 * or the key of an entry starting the same command, [alts]: System Settings' two .desktop files), if any.
 */
function launchPlaceholder(m: { kwin?: number; key: string; alts?: string[] }): WebWin | undefined {
  if (m.kwin == null) return undefined;
  return webWins.value.find((w) => w.pending && (w.key === m.key || !!m.alts?.includes(w.key)));
}

/** What a transient's page record says about it: modal (KWin 0079), and that it is a dialog (it came with its size). */
function dialogFlags(m: { modal?: boolean; size?: Size }) {
  return { modal: m.modal || undefined, dialog: !!m.size || undefined };
}

async function adoptNow(
  m: { task?: number; kwin?: number; key: string; label: string; body?: WebWindowRect; ownFrame?: boolean; alts?: string[]; parent?: number; size?: Size; own?: Size; modal?: boolean },
  page: number,
): Promise<boolean> {
  // KWin's stand-in for an Android app ("l:android-<package>", the Linux session's powos-android-tasks / scrcpy
  // window): the app's own window is it - never a second element (10-31 15:33, Termux's translucent ghost window).
  if (m.key.startsWith(ANDROID_STAND_IN)) return false;
  // A window that draws its own frame has no PowOS bar: its body is the whole frame.
  const bar = m.ownFrame ? 0 : TITLE;
  const ww = powos.webwindows;
  if (!ww) return false;
  const parent = transientParent(m);
  const ph = parent ? undefined : launchPlaceholder(m);
  if (ph) return takePlaceholder(ph, m.kwin!, m.ownFrame, m.own);
  const at = adoptAt(m.body, bar, page, { parent, size: m.size ?? m.own });
  const id = await ww.open(m.key, at.body, m.task, m.kwin).catch(() => -1);
  if (id < 0) return false;
  adopted(id, m, { ...at.win, ...(parent && dialogFlags(m)) });
  return true;
}

/**
 * Where [adoptNow]'s window goes: over its [parent] (§3.2 transients: on its page, centred over it, T2b at KWin's
 * [size] of it) or at [body] /
 * the default on [page]; the host's body rect (viewport px, below a [bar]) and the page's record (page px).
 */
function adoptAt(
  body: WebWindowRect | undefined,
  bar: number,
  page: number,
  { parent, size }: { parent?: WebWin; size?: { width: number; height: number } },
) {
  const o = pageOrigin();
  const { vx, vy, w, h } = parent ? transientPlace(parent, o, size, bar) : adoptPlace(body, bar, size);
  return {
    body: { left: vx, top: vy + bar, width: w, height: h - bar },
    win: { page: parent ? parent.page : page, x: vx - o.x, y: vy - o.y, w, h, parent: parent?.id },
  };
}

/**
 * [adoptNow]'s window [id] the host gave for offer [m]: on [at]'s page at its frame (page px), the child of its
 * [parent] window if it has one (§3.2 transients).
 */
function adopted(
  id: number,
  m: { task?: number; kwin?: number; key: string; label: string; ownFrame?: boolean },
  at: { page: number; x: number; y: number; w: number; h: number; parent?: number; modal?: boolean; dialog?: boolean },
) {
  const { page } = at;
  // The host gave the app's existing window (one display per app task): it comes to [page], no second entry.
  if (webWins.value.some((v) => v.id === id)) {
    cameHere(id, page);
    toPage(page);
    return;
  }
  hostGave(id);
  webWins.value = [...webWins.value, { id, key: m.key, label: m.label, ...at, task: m.task, ownFrame: m.ownFrame || undefined }];
  if (m.kwin != null) watchStart(id);
  // As any window opened on the page: a tiling there with an empty tile takes it (its floating frame kept for a float
  // out); otherwise it floats at that frame on top.
  fillEmptyTile(page, id);
  toPage(page);
}

/**
 * RL1 (the user, 10-31 14:19: "my widgets A window behind my widgets."): the page's list lives in memory only, and a
 * reload (a shell update) dropped it while the host kept the windows - their app layers under home with no frame, bar
 * or close.
 *
 * Plan 2.4 (docs/WEB_WINDOWS.md "The host snapshot: the contract"): THE sync with the host. It reads the host snapshot
 * ("webwindows.list" true) on load, on every "webwindows.changed <generation>" and when the native port reconnects, and
 * makes the page agree with it: a window the page lacks is added (at its layout record's page and frame when the host
 * has one, else on the page on screen at the host's last frame), a window the host no longer has goes, host-owned facts
 * (state, live, failed, ownFrame, task) are applied, a KWin offer the page never got is adopted, and tilings and
 * tab groups come back from the page records for the windows it added. One sync runs at a time (a change meanwhile
 * runs it once more after); a snapshot older than the last applied is ignored. The count of windows added.
 */
export function rebuildFromHost(): Promise<number> {
  if (syncRun) {
    syncAgain = true;
    return syncRun;
  }
  syncRun = (async () => {
    let added = 0;
    do {
      syncAgain = false;
      added += await syncOnce();
    } while (syncAgain);
    return added;
  })().finally(() => (syncRun = null));
  return syncRun;
}

let syncRun: Promise<number> | null = null;
let syncAgain = false;
/** The generation of the last snapshot applied (-1: none yet): an older one is ignored. */
let appliedGen = -1;
/** The host's windows as the last applied snapshot had them: a host fact is applied when it CHANGED since ([hostFacts]). */
let lastHost = new Map<number, HostWebWindow>();
/** When the host gave the page each window (an open, an adoption): one given after a snapshot was asked for isn't in it. */
const givenAt = new Map<number, number>();
/** KWin windows the page is adopting now ([adoptWebWindow]): a snapshot's pending offer in flight isn't adopted twice. */
const offersSeen = new Set<number>();

/** For the gate: the last generation applied. */
export const syncedGeneration = () => appliedGen;

async function syncOnce(): Promise<number> {
  const asked = performance.now();
  const got = await powos.webwindows?.list?.(true).catch(() => null);
  if (!got) return 0;
  // A host from before the snapshot (and the gate's RL1/GH1 hosts): the bare array - add what's missing, as before.
  if (Array.isArray(got)) return addMissing(got, new Map());
  if (!Array.isArray(got.windows)) return 0;
  if (got.generation < appliedGen) {
    console.info(`[ww-sync] snapshot ${got.generation} ignored: ${appliedGen} applied already`);
    return 0;
  }
  appliedGen = got.generation;
  return applySnapshot(got, asked);
}

/** Snapshot [s] (asked for at [asked]) made the page's: removes, updates, adds, offers, tilings and tabs. */
function applySnapshot(s: HostWebWindowsSnapshot, asked: number): number {
  const gone = removeUnlisted(s.windows, asked);
  const before = lastHost;
  lastHost = new Map(s.windows.map((h) => [h.id, h]));
  const updated = s.windows.filter((h) => hostFacts(h, before.get(h.id))).length;
  const added = addMissing(s.windows, layoutsOf(s.windows));
  if (added) restoreAdded(s.pages ?? {}, webWins.peek().slice(-added).map((w) => w.id));
  for (const o of s.pendingLinux ?? []) if (!offersSeen.has(o.kwin)) void adoptWebWindow({ ...o, label: o.label || o.key }, shownPage());
  if (gone + updated + added > 0) console.info(`[ww-sync] generation ${s.generation}: +${added} -${gone} ~${updated}`);
  return added;
}

/**
 * Page windows the snapshot [list] doesn't name, gone (a launch's placeholder is the page's own) - unless the host gave
 * it to the page after the snapshot was [asked] for (an open racing the read). The host's ids set. The count removed.
 */
function removeUnlisted(list: HostWebWindow[], asked: number): number {
  const listed = new Set(list.map((h) => h.id));
  const late = (id: number) => (givenAt.get(id) ?? -1) > asked;
  hostIds.value = new Set([...listed, ...[...givenAt.keys()].filter(late)]);
  const gone = webWins.peek().filter((w) => w.id >= 0 && !w.pending && !listed.has(w.id) && !late(w.id));
  gone.forEach((w) => forget(w.id));
  return gone.length;
}

/** Windows [ids] a sync just added: their page records' tilings and tabs back, then each brought into reach. */
function restoreAdded(pages: Record<string, string>, ids: number[]) {
  const added = new Set(ids);
  for (const [key, json] of Object.entries(pages)) {
    const r = parsePage(json);
    if (!r) continue;
    if (r.tiling) restoreTiling(Number(key), r.tiling, added);
    for (const g of r.tabs ?? []) restoreTabs(g, added);
  }
  // A record's frame from another screen (a fold since) comes back into reach, as a fold's own [reachAll] does.
  ids.forEach(reach);
}

function parsePage(json: string): PageLayout | null {
  try {
    const r = JSON.parse(json) as PageLayout;
    return r?.v === 1 ? r : null;
  } catch {
    return null;
  }
}

/** Page [page]'s recorded tiling [t] back, of the windows on that page and in no tiling - if it names one just [added] and the page has none. */
function restoreTiling(page: number, t: Tiling, added: Set<number>) {
  if (tilings.peek()[page] || !t.ids.some((id) => id != null && added.has(id))) return;
  const on = new Set(webWins.peek().filter((w) => w.page === page && tiledOn(w.id) == null).map((w) => w.id));
  const ids = t.ids.map((id) => (id != null && on.has(id) ? id : null));
  if (ids.filter((v) => v != null).length >= 2) setTiling(page, { ...t, ids });
}

/** Recorded tab group [g] back, of its windows that are here and in no group - if it names one just [added]. */
function restoreTabs(g: Stack, added: Set<number>) {
  if (!g.ids.some((id) => added.has(id))) return;
  const here = new Set(webWins.peek().map((w) => w.id));
  const ids = g.ids.filter((id) => here.has(id) && !stackOf(id));
  if (ids.length >= 2) setStacks([...stacks.peek(), { ids, active: ids.includes(g.active) ? g.active : ids[0] }]);
}

/** Host windows in [list] the page has no element for, added; [records]: their layout records by id. The count. */
function addMissing(list: HostWebWindow[], records: Map<number, WindowLayout>): number {
  if (!list.length) return 0;
  const have = new Set(webWins.peek().map((w) => w.id));
  const page = shownPage();
  // One element per host window and task: a host window whose task the page shows already, or KWin's stand-in for an
  // Android app, is not a second one.
  const tasks = new Set(webWins.peek().map((w) => w.task).filter((t) => t != null));
  const add = list
    .filter((h) => h.id >= 0 && !have.has(h.id) && !h.key.startsWith(ANDROID_STAND_IN) && !(h.task != null && h.task >= 0 && tasks.has(h.task)))
    .map((h) => withRecord(fromHost(h, page), records.get(h.id)));
  if (!add.length) return 0;
  add.forEach((w) => hostGave(w.id));
  webWins.value = [...webWins.peek(), ...add];
  if (add.some((w) => w.restore)) reachSoon(); // a kept maximised frame may be another screen's, or from before [maxArea]
  return add.length;
}

/** Each host window's layout record (plan 2.3, [WindowLayout] v1), parsed; a bad one is skipped. */
function layoutsOf(list: HostWebWindow[]): Map<number, WindowLayout> {
  const out = new Map<number, WindowLayout>();
  for (const h of list) {
    if (!h.layout) continue;
    try {
      const r = JSON.parse(h.layout) as WindowLayout;
      if (r?.v === 1 && r.frame && typeof r.page === "number") out.set(h.id, r);
    } catch {}
  }
  return out;
}

/** Entry [w] at its record [r]'s page and frame (and its maximise / tile / scale memory); host-owned state stays. */
function withRecord(w: WebWin, r: WindowLayout | undefined): WebWin {
  if (!r) return w;
  const { x, y, w: ww, h } = r.frame;
  return { ...w, page: r.page, x, y, w: ww, h, restore: r.restore, untiled: r.untiled, scale: r.scale };
}

/**
 * Host window [h]'s facts made the page's where they CHANGED since the last snapshot ([was]; undefined: the page never
 * saw it from a snapshot) and the page differs - the same paths as their per-fact events, so a late event and the
 * snapshot agree and either order ends the same (idempotent). A fact the host kept is never re-applied: the page's own
 * change on its way to the host (a minimise just tapped) isn't undone by a snapshot read before the host took it.
 * true: something changed.
 */
function hostFacts(h: HostWebWindow, was: HostWebWindow | undefined): boolean {
  const w = webWins.peek().find((v) => v.id === h.id);
  if (!w) return false;
  const moved = (k: keyof HostWebWindow) => !was || was[k] !== h[k];
  const change = factChange(w, h, moved);
  const any = Object.keys(change).length > 0;
  if (any) update(h.id, change);
  const state = moved("state") && pageState(w) !== h.state;
  if (state) toHostState(h.id, h.state, h.task);
  return any || state;
}

/**
 * [hostFacts]' field changes, as "webwindows.live" / ".failed" / ".frame" / ".full"'s task make them. Zoom is the
 * page's own call's (no event): the page's newer value is never taken back.
 */
function factChange(w: WebWin, h: HostWebWindow, moved: (k: keyof HostWebWindow) => boolean): Partial<WebWin> {
  const change: Partial<WebWin> = moved("live") || moved("failed") ? liveChange(w, h) : {};
  if (moved("ownFrame") && !!w.ownFrame !== !!h.ownFrame) change.ownFrame = h.ownFrame || undefined;
  const task = hostTask(h);
  if (moved("task") && task != null && w.task !== task) change.task = task;
  return change;
}

/** Host window [h]'s app task, undefined: none yet (-1). */
const hostTask = (h: HostWebWindow) => (h.task != null && h.task >= 0 ? h.task : undefined);

/** "webwindows.live" (true only) and ".failed" as the snapshot's [h] states them, where page window [w] differs. */
function liveChange(w: WebWin, h: HostWebWindow): Partial<WebWin> {
  if (h.failed) return w.failed === h.failed ? {} : { live: false, failed: h.failed };
  return h.live && !w.live ? { live: true } : {};
}

/** Window [w]'s state as the host names it. */
const pageState = (w: WebWin): HostWebWindow["state"] => (w.full ? "full" : w.pip ? "pip" : w.minimised ? "minimised" : "floating");

/** Window [id] to the host's [state], through the per-fact events' own paths (full, pip, state). */
function toHostState(id: number, state: HostWebWindow["state"], task?: number) {
  const w = webWins.peek().find((v) => v.id === id);
  if (!w) return;
  if (w.full && state !== "full") onFull({ id, on: false });
  if (w.pip && state !== "pip") onPip({ id, on: false });
  if (state === "full") return onFull({ id, on: true, task: task != null && task >= 0 ? task : undefined });
  if (state === "pip") return onPip({ id, on: true });
  onHostMinimised({ id, minimised: state === "minimised" });
}

/** Host window [h] as the page's entry on [page]: its frame (the body plus its bar) where the host last had it. */
function fromHost(h: HostWebWindow, page: number): WebWin {
  const bar = h.ownFrame ? 0 : TITLE;
  const body = h.body ?? (h.frame && { ...h.frame, top: h.frame.top + bar, height: h.frame.height - bar });
  const o = pageOrigin();
  const { vx, vy, w, h: hh } = adoptPlace(body, bar);
  return {
    id: h.id, key: h.key, label: h.label, page, x: vx - o.x, y: vy - o.y, w, h: hh,
    task: h.task != null && h.task >= 0 ? h.task : undefined,
    live: h.live || undefined, ownFrame: h.ownFrame || undefined,
    failed: h.failed || undefined,
    quick: h.key.startsWith("q:") ? { token: h.key.slice(2), pkg: "" } : undefined,
    ...stateOf(h),
    zoom: zoomOf(h),
  };
}

/** TS1: host window [h]'s content zoom, undefined at 1. */
/** Host window [h]'s state as the page's flags (minimised, full screen, PiP: PP1). */
const stateOf = (h: HostWebWindow) => ({ minimised: h.state === "minimised" || undefined, full: h.state === "full" || undefined, pip: h.state === "pip" || undefined });
const zoomOf = (h: HostWebWindow) => (h.zoom != null && h.zoom !== 1 ? h.zoom : undefined);
// Plan 2.4: the host says its snapshot moved on - read it unless this generation is applied already.
powos.on("webwindows.changed", (generation: number) => {
  if (typeof generation === "number" && generation <= appliedGen && !syncRun) return;
  void rebuildFromHost();
});
void rebuildFromHost();

/** The pointer kept by its element (a synthetic or already-ended pointer can't be: the drag still works). */
function capture(e: PointerEvent) {
  try {
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  } catch {}
}

export function update(id: number, change: Partial<WebWin>) {
  const was = change.minimised === undefined ? undefined : !!webWins.value.find((w) => w.id === id)?.minimised;
  // FS1: a window no longer maximised (moved, restored, tiled) isn't the immersive app's to put back any more.
  if ("restore" in change && !change.restore) change = { ...change, immersiveMax: undefined };
  const minimising = was !== undefined && was !== !!change.minimised;
  webWins.value = webWins.value.map((w) => (w.id === id ? { ...w, ...change } : w));
  if (minimising) minimisedChanged(id, !was);
  if (minimising || change.page != null) withChildren(id, change, minimising);
}

/**
 * §3.2 transients: window [id]'s dialogs go where it goes, as in Plasma - minimised and back with it (one the user had
 * minimised by itself stays so), and to its page. Before, a minimised window left its dialogs over the empty page.
 */
function withChildren(id: number, { page, minimised }: Partial<WebWin>, minimising: boolean) {
  const moves = (c: WebWin) => minimising && !!c.minimised !== !!minimised && (!c.minimised || c.minimisedWith === id);
  for (const c of childrenOf(id).filter((w) => w.dialog || w.modal)) {
    const change: Partial<WebWin> = { ...(page != null && { page }), ...(moves(c) && { minimised, minimisedWith: minimised ? id : undefined }) };
    if ((change.page ?? c.page) === c.page && !moves(c)) continue;
    webWins.value = webWins.value.map((w) => (w.id === c.id ? { ...w, ...change } : w));
    if (moves(c)) minimisedChanged(c.id, !!minimised);
  }
}

/**
 * MN1/MN2 (the user, 2026-10-30 22:52: "Click the minimize button on for example YouTube. It should act as if I swiped
 * home on it"): every minimise (bar button, dock toggle, a tile's drop) and every way back reaches the host, which gives
 * the app a home gesture's lifecycle (it may go picture-in-picture) and brings it back into its window.
 */
function minimisedChanged(id: number, on: boolean) {
  if (!native.value || id < 0) return;
  if (on) void powos.webwindows?.minimise?.(id);
  else void powos.webwindows?.restore?.(id);
}

export function raise(id: number) {
  const list = webWins.value;
  const win = list.find((w) => w.id === id);
  if (!win) return;
  // §3.2 transients: a window comes up with its children (dialogs) just above it, in their order - a parent raised
  // never covers its dialog. Already the top of the list in that order: nothing changes.
  const group = [win, ...childrenOf(id, list)];
  const ids = new Set(group.map((w) => w.id));
  if (list.slice(-group.length).every((w, i) => w.id === group[i].id)) return;
  webWins.value = [...list.filter((w) => !ids.has(w.id)), ...group];
}

/**
 * §3.2 T2b: the modal dialog window [id] waits on - the top (z) shown modal among its children and theirs (a dialog's
 * modal dialog is the one the whole chain waits on), or undefined: [id] takes input.
 */
export function modalOver(id: number, list = webWins.value): WebWin | undefined {
  return childrenOf(id, list).findLast((c) => c.modal && !c.minimised && !c.pending);
}

/**
 * §3.2 T2b modal parent: each window a modal dialog is up over, as "parent:modal" pairs in one string - a computed whose
 * value changes only when a modal comes, goes or changes owner, so a window's element ([AppWindowEl]) reads it without
 * re-rendering on every webWins write (a drag frame; RS5's memo).
 */
const modalPairs = computed(() => {
  const list = webWins.value;
  // Every window of a dialog chain with a modal above it waits (modalOver: its descendants' top modal).
  if (!list.some((w) => w.modal)) return "";
  return list.flatMap((v) => {
    const m = modalOver(v.id, list);
    return m ? [`${v.id}:${m.id}`] : [];
  }).join(",");
});
/** The modal dialog window [id] waits on, by id (from [modalPairs]: subscribes to it, not to webWins), or undefined. */
function modalIdOf(id: number): number | undefined {
  const hit = modalPairs.value.split(",").find((p) => p.startsWith(`${id}:`));
  return hit ? Number(hit.slice(hit.indexOf(":") + 1)) : undefined;
}

/**
 * §3.2 T2b: a press on window [id] while a modal dialog of its is up: the dialog comes up at once (its parent with it,
 * [raise]'s group order, then the dialog itself above any sibling) and gets the focus - the page's answer, no wait for
 * KWin's (kwin 0078 raises it too once the focus reaches the parent). True: the press is the dialog's, not the app's.
 */
function pressToModal(id: number): boolean {
  const modal = modalOver(id);
  if (!modal) return false;
  raise(id);
  raise(modal.id);
  focusWin(modal.id);
  return true;
}

/** §3.2 transients: window [id]'s children and theirs (a dialog's dialog), in [list] (z) order. */
export function childrenOf(id: number, list = webWins.value): WebWin[] {
  const out: WebWin[] = [];
  const seen = new Set([id]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const w of list) if (w.parent != null && seen.has(w.parent) && !seen.has(w.id)) (seen.add(w.id), out.push(w), (grew = true));
  }
  return list.filter((w) => out.includes(w));
}

/**
 * The host's window ids as its last "webwindows.alive" listed them, plus each one it gave the page since (an open, an
 * adoption); null: no list yet (the mock, a host before it). A window not in it has no host window: [WebWindowEl] gives
 * it its PowOS bar with a close button whatever its state (own frame, tiled), never a bare picture (10-31 03:05, "Clear
 * all": "like it's missing the title bar but it's not done properly").
 */
export const hostIds = signal<Set<number> | null>(null);
function hostGave(id: number) {
  givenAt.set(id, performance.now());
  const ids = hostIds.value;
  if (ids && !ids.has(id)) hostIds.value = new Set([...ids, id]);
}
/** Window [id] has no host window (the host's list doesn't name it): its bar shows, with a close button. */
export function orphaned(id: number): boolean {
  const ids = hostIds.value;
  return id >= 0 && ids != null && !ids.has(id);
}
/** Windows the user closed on the page ([userCloses]), until the host says they are gone. */
const userClosed = new Set<number>();
/**
 * §3.2 transients, window [id] gone: closed by the user, its dialogs close with it (T2b: a dialog's dialogs too; a second
 * close is a no-op). Closed by its app, they are the app's to close: one it leaves open is a window of its own now.
 * Steam opens its main window as a child of its sign-in window and then closes that one: closing the child too quit
 * Steam in the middle of its start, marked "closed by the user" (12-30 06:38:03; since 12-09).
 */
function partFromChildren(id: number) {
  if (userClosed.delete(id)) {
    for (const c of childrenOf(id)) (userClosed.add(c.id), void powos.webwindows?.close(c.id).catch(() => false));
    return;
  }
  if (!webWins.value.some((w) => w.parent === id)) return;
  webWins.value = webWins.value.map((w) => (w.parent === id ? { ...w, parent: undefined, modal: undefined, dialog: undefined } : w));
}
function forget(id: number) {
  partFromChildren(id);
  // T2b modal parent: a modal dialog closed gives its parent the focus back (it is the user's again; its scrim goes
  // with the dialog's entry, [modalPairs]).
  const gone = webWins.value.find((w) => w.id === id);
  if (gone?.modal && gone.parent != null) queueMicrotask(() => {
    const p = gone.parent!;
    if (webWins.value.some((w) => w.id === p) && !modalOver(p)) focusWin(p, true);
  });
  // A quick page's card closed: back to the search it was opened from (ui/quickpage.tsx returnAfterQuick).
  const token = webWins.value.find((w) => w.id === id)?.quick?.token;
  if (token) quickGone(token, "closed");
  leaveStack(id);
  untile(id, "gone");
  givenAt.delete(id);
  forgetSizes(gone);
  webWins.value = webWins.value.filter((w) => w.id !== id);
}
powos.on("webwindows.closed", (id: number) => {
  const ids = hostIds.value;
  if (ids?.has(id)) hostIds.value = new Set([...ids].filter((v) => v !== id));
  betweenWindows(id);
  forget(id);
});
/**
 * The host's windows, by id (each reconcile, at least every 2 s): an entry it has no window for is a ghost - it goes,
 * as on "webwindows.closed". Placeholders (negative ids, a Linux launch's) are the page's own.
 */
powos.on("webwindows.alive", (ids: number[]) => {
  const alive = new Set(ids);
  hostIds.value = alive;
  for (const w of webWins.value) if (!(w.id < 0 || w.pending || alive.has(w.id))) forget(w.id);
});
/** Home to a page (by its number, as pages lists them): state.ts sets it (it imports this file, not the reverse). */
let toPage: (page: number) => void = () => {};
export function onWebWindowPage(f: (page: number) => void) {
  toPage = f;
}

/** Window [id] shown where it was: not minimised, on top, home on its page. */
function bringBack(id: number) {
  showTab(id);
  const w = webWins.value.find((v) => v.id === id);
  if (!w) return;
  update(id, { minimised: false });
  // WC1: back from full screen / PiP / minimised - reachAll skips full-screen and PiP frames, so one kept across a
  // fold or rotation comes back on the old screen's coordinates.
  reach(id);
  raise(id);
  toPage(w.page);
}

/**
 * The dock's group cell tapped (ui/dockgroups.tsx; the user 10-31 03:18: "the homebar doesn't really show them as
 * docked together"): every window of the group [ids] shown and in front, in their order, home on [page]. A stack's
 * hidden tabs stay hidden (its shown tab is the one brought).
 */
export function bringGroup(ids: number[], page: number) {
  for (const id of ids) {
    if (hiddenTab(id) || !webWins.value.some((v) => v.id === id)) continue;
    update(id, { minimised: false });
    raise(id);
  }
  toPage(page);
}

/**
 * TB4 (the user, 2026-10-30: "If I click on the icon of an open window I should be able to minimize it that way"): a
 * dock tap on app [key] with web windows, taskbar style - one code path for Android and Linux windows. Its window in
 * front (the top-most one showing on the page on screen) minimises; with several windows of the app the tap cycles
 * instead (its bottom-most one comes to the front, so each gets its turn). Not in front - minimised, under another
 * window or on another page - its top-most window comes back in front on ITS page (home goes there). false: no window
 * here (folded, none, or only a full-screen one): the caller goes on as before (launch -> openWebWindow).
 */
export function dockToggle(key: string): boolean {
  if (!wideHome.value) return false;
  const mine = webWins.value.filter((w) => w.key === key && !w.full);
  if (!mine.length) return false;
  const here = shownPage();
  const front = webWins.value.filter((w) => w.page === here && !w.minimised && !w.full && !w.pip && !hiddenTab(w.id)).at(-1);
  if (front?.key === key) {
    if (mine.length === 1) minimise(front.id);
    else bringBack(mine[0].id);
    return true;
  }
  bringBack(mine[mine.length - 1].id);
  return true;
}

/** Its app became a full-screen app (the window hides, its place kept) or is back in the window (shown on its page). */
powos.on("webwindows.full", (m: { id: number; on: boolean; task?: number }) => onFull(m));
function onFull(m: { id: number; on: boolean; task?: number }) {
  // A tile going full screen leaves its tile (the others close up); back in a window, it floats at its old frame.
  if (m.on) untile(m.id, "float");
  update(m.id, { full: m.on, task: m.task ?? webWins.value.find((w) => w.id === m.id)?.task, minimised: false });
  if (!m.on) bringBack(m.id);
  resendGeometry();
}
/** The host lost or re-made layer state (a mirror made again, home's surface re-attached): every window's state again. */
powos.on("webwindows.resend", () => resendNow());
/** TB1: its app hides its status bar (immersive) or shows it again (WebWindows.immersiveScan). */
powos.on("webwindows.immersive", (m: { id: number; on: boolean }) => immersiveChanged(m.id, m.on));

/**
 * TB1 + FS1: window [id]'s app immersive [on] (a video's full screen, a game) or not. A floating or tiled window is
 * maximised for it first (FS1, the user 12-04: "The title bar still shows when a full screen video whatever is
 * showing"), so its bar auto-hides and the app gets the whole screen ([barAutoHidden]); immersive off, a window
 * maximised that way goes back to its frame. A window the user maximised stays maximised. An own-frame window (its
 * app's own decorations) is left as it is.
 */
export function immersiveChanged(id: number, on: boolean) {
  const w = webWins.value.find((v) => v.id === id);
  if (!w || !!w.immersive === on) return;
  update(id, { immersive: on || undefined });
  const how = on ? immersiveFit(id, w) : immersiveBack(id, w);
  reach(id); // maximised by the user: the whole screen while its app hides the status bar, below it again after
  if (!on) revealGone(id);
  console.info(`[ww] window ${id}: its app ${on ? "is immersive: its bar auto-hides" : "left immersive"}${how}`);
}

/** FS1: [w] (floating or tiled, a frame of PowOS's) maximised for its app's full screen; what was done, for the log. */
function immersiveFit(id: number, w: WebWin): string {
  if (w.restore || w.ownFrame || w.full || w.minimised || w.pip || w.quick) return "";
  toggleMaximise(id);
  if (!webWins.value.find((v) => v.id === id)?.restore) return "";
  update(id, { immersiveMax: true });
  return " (maximised for it, FS1)";
}

/** FS1: [w], maximised for its app's full screen and still so, back at its frame; what was done, for the log. */
function immersiveBack(id: number, w: WebWin): string {
  if (!w.immersiveMax || !w.restore) return "";
  toggleMaximise(id);
  return " (back to its frame, FS1)";
}
/** TB2: a full-screen Linux window's bar slid in by a pull from the top edge, or hidden again (WebWindows.revealFull). */
powos.on("webwindows.reveal", (m: { id: number; on: boolean }) => {
  if (m.on) fullReveal.value = m.id;
  else if (fullReveal.peek() === m.id) fullReveal.value = null;
});
/** Its app's first frame shows (WebWindows.liveWhenDrawn): the placeholder goes, the body is the app's. */
powos.on("webwindows.live", (id: number) => update(id, { live: true }));
/** Its app draws its own frame now, or no longer (WebWindows.linuxOwnFrame): its PowOS bar goes or comes. */
powos.on("webwindows.frame", (m: { id: number; own: boolean }) => update(m.id, { ownFrame: m.own || undefined }));
/**
 * Its app's own frame dragged (WebWindows.linuxMoveResize: its tab strip's drag, an edge of its own): the press on its
 * body that did it now moves ("move") or resizes (the edges) this frame, from the next pointer move on (Body).
 */
powos.on("webwindows.moveresize", (m: { id: number; edges: string }) => {
  appDrags.set(m.id, { edges: m.edges, start: null, moved: false, hold: 0 });
});
/**
 * The host's minimised state of window [m.id] (WebWindows.kt minimisedIs: the page's minimise or restore as the host
 * took it, its PiP expanded): the one source of [WebWin.minimised] - dockToggle reads what this set. Never told back to
 * the host (it is the host's). e2e round 193: Calculator (no PiP) stayed "floating" in the host's list after its
 * minimise, and Chrome came back in front behind the page's back.
 */
powos.on("webwindows.state", (m: { id: number; minimised: boolean }) => onHostMinimised(m));
function onHostMinimised(m: { id: number; minimised: boolean }) {
  const w = webWins.value.find((v) => v.id === m.id);
  if (!w || !!w.minimised === m.minimised) return;
  webWins.value = webWins.value.map((v) => (v.id === m.id ? { ...v, minimised: m.minimised } : v));
  if (!m.minimised) (reach(m.id), raise(m.id));
}
/** Its switcher card tapped (ShellBridge.openTask): back where it was, floating, on its page. */
powos.on("webwindows.show", (id: number) => bringBack(id));
/**
 * PP1 (the user, 11-01 15:48: "when I press PiP in Calculator, the PowOS title bar still sticks around"): its app went
 * to Android's PiP / a floating window by itself (WebWindows.kt pipEnter) - its frame and bar go at once; back
 * ([m.on] false: the PiP expanded) it shows where it was. Never the minimise path: the host already moved nothing.
 */
powos.on("webwindows.pip", (m: { id: number; on: boolean }) => onPip(m));
function onPip(m: { id: number; on: boolean }) {
  if (!!webWins.value.find((w) => w.id === m.id)?.pip === m.on) return;
  update(m.id, { pip: m.on || undefined });
  if (!m.on) bringBack(m.id);
}

// ---- the work area, and the host's events ----------------------------------------------------------------------------

/**
 * Where windows may be, viewport CSS px: the screen above home's foot (the dock and the bar - maximise and tiles stop
 * there, a desktop's reserved dock strip). A drag's is the one read at its start ([holdLayout]).
 */
export const workArea = (): Rect4 => heldLayout?.work ?? readWork();
type Rect4 = { left: number; top: number; right: number; bottom: number };
function readWork(): Rect4 {
  // The pages' own box (a side dock's column is not theirs: PS1, a maximised window never reaches the next page). The
  // box, not the page on screen: mid-swipe the area stays where the page rests.
  const pages = document.querySelector(".pages")?.getBoundingClientRect();
  const left = pages && pages.width > 0 ? Math.max(0, pages.left) : 0;
  const right = pages && pages.width > 0 ? Math.min(innerWidth, pages.right) : innerWidth;
  let bottom = innerHeight;
  for (const el of document.querySelectorAll<HTMLElement>(".home > .dock, .home > .bar")) {
    const r = el.getBoundingClientRect();
    if (r.height > 0 && r.top > innerHeight / 2) bottom = Math.min(bottom, r.top);
  }
  return { left, top: 0, right, bottom };
}

/**
 * What maximised window [w] fills: the work area below the status bar - its own title bar is under the clock and icons,
 * never over them (the user, 12-26: "fix the fullscreen size so that it didn't go over the titlebar"; until then the
 * two bars shared one row). An app that hides the status bar itself (a full-screen video, a game: [barAutoHidden]) gets
 * the whole screen, as there is no status bar then.
 */
export function maxArea(w?: Pick<WebWin, "immersive" | "ownFrame">): Rect4 {
  const a = workArea();
  if (w?.immersive && !w.ownFrame) return a;
  const inset = heldLayout?.inset ?? (parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--inset-top")) || 0);
  return { ...a, top: Math.max(a.top, inset) };
}

/**
 * Where tiles go: the work area below the status bar (a window's own bar under it couldn't be grabbed - the status
 * bar is a window above home's) and a gap above the dock.
 */
export function tileArea(): Area {
  if (heldLayout) return heldLayout.area;
  const a = workArea();
  const inset = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--inset-top")) || 0;
  return { ...a, top: Math.max(a.top, inset), bottom: a.bottom - TILE_GAP };
}

/**
 * RS5 (ww-resize.sh 11-08: 63-117 missed shell vsyncs per resize drag on the phone): the page-level layout that a
 * window's render reads - its pages' origin ([pageOrigin]), the tile area ([tileArea]) and the system strips - read
 * once per task and kept until the next one. Read in a render they forced a layout per read: each window's render runs
 * after the one before it wrote its frame's style, so every SwapHint's [aloneHalf] (a rect and a computed style) and
 * every Handles' [zoneKey] (8 zones x a rect and a computed style) laid the page out again - per pointer move, ~3 ms of
 * a gate frame's 3.5 (render scan: SwapHint 183 ms over 60 moves). None of the three moves with a window's own frame.
 */
type HeldLayout = { origin: { x: number; y: number }; area: Area; work: Area; inset: number; strips: { top: number; bottom: number } };
let layoutCache: HeldLayout | null = null;
function renderLayout(): HeldLayout {
  if (heldLayout) return heldLayout;
  if (layoutCache) return layoutCache;
  layoutCache = readLayout();
  setTimeout(() => (layoutCache = null), 0);
  return layoutCache;
}
function readLayout(): HeldLayout {
  const work = readWork();
  const strips = readStrips();
  const inset = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--inset-top")) || 0;
  return { origin: readOrigin(), work, inset, area: { ...work, top: Math.max(work.top, inset), bottom: work.bottom - TILE_GAP }, strips };
}

/**
 * RS9 (12-01 Kate edge trace, docs/WEB_WINDOWS.md N4: 108 layout updates a frame, the page's main thread over a 120 Hz
 * frame): a resize or bar drag reads no layout per move. The page's layout ([renderLayout], [clampPlace]'s) is read ONCE at
 * the drag's start and held until its end - nothing a drag does moves the pages' box, the dock or the insets; a screen
 * change mid-drag (a fold, a rotation: the window's "resize") reads it again.
 */
let heldLayout: HeldLayout | null = null;
let heldBy = 0;
function holdLayout(on: boolean) {
  heldBy = Math.max(0, heldBy + (on ? 1 : -1));
  heldLayout = heldBy ? (heldLayout ?? readLayout()) : null;
}
addEventListener("resize", () => void (heldLayout &&= readLayout()));

/**
 * The page on screen's top left AT REST (windows are page-local): its pages' box, never the page's own rect - that one
 * moves with the track's transform, so a window placed while the track slid (a page switch's spring: open from the
 * dock or switcher, cameHere + toPage) got up to a page width added to its x (11-03: Steam "on the very right side so
 * I can't work with it", Plasma's task at x 2136 on a 2268-wide screen).
 */
export const pageOrigin = (): { x: number; y: number } => heldLayout?.origin ?? readOrigin();
function readOrigin(): { x: number; y: number } {
  const page = document.querySelector(".page:not(.away)");
  const r = (page?.closest(".pages") ?? page)?.getBoundingClientRect();
  return r ? { x: r.left, y: r.top } : { x: 0, y: 0 };
}

/**
 * DB1 (the user, 2026-10-30: "We need to prevent windows from going up past the status bar"): a floating window's
 * place (page px) clamped so its bar never goes above the status bar's bottom and at least a third of the bar stays
 * on screen sideways and above the work area's bottom.
 */
export function clampPlace(x: number, y: number, w: number): { x: number; y: number } {
  // RS9: a resize drag's held layout (no read per move); else read now.
  const o = heldLayout?.origin ?? pageOrigin();
  const inset = heldLayout?.inset ?? (parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--inset-top")) || 0);
  const a = heldLayout?.work ?? workArea();
  // WC1: sideways against the work area, not the screen - a bar's third under the unfolded right dock is no grip (the
  // user 11-03: Steam "off the right edge ... couldn't be grabbed").
  const keep = Math.min(w / 3, a.right - a.left);
  const vx = Math.min(Math.max(x + o.x, a.left + keep - w), a.right - keep);
  const vy = Math.min(Math.max(y + o.y, inset), Math.max(inset, a.bottom - TITLE));
  return { x: vx - o.x, y: vy - o.y };
}

/**
 * WC1 (the user, 11-03: a window "off the right edge ... with no way to reach it"): window [w]'s frame change that
 * brings its bar back into reach ([clampPlace]), or null - it is reachable already. A maximised one fills the work area
 * NOW (a fold / rotation changed it), its floating frame kept; tiles (their tiling lays them out), full-screen, PiP and
 * quick windows are not floating frames.
 */
function reachOf(w: WebWin): Partial<WebWin> | null {
  if (w.quick || w.full || w.pip || tiledOn(w.id) != null) return null;
  return w.restore ? maxFillOf(w) : placeOf(w);
}

/** A maximised window's frame filling the work area now, or null: it does. */
function maxFillOf(w: WebWin): Partial<WebWin> | null {
  const a = maxArea(w);
  const o = pageOrigin();
  const fill = { x: a.left - o.x, y: a.top - o.y, w: a.right - a.left, h: a.bottom - a.top };
  const same = fill.x === w.x && fill.y === w.y && fill.w === w.w && fill.h === w.h;
  return same ? null : fill;
}

/** A floating window's place with its bar in reach, or null: it is. */
function placeOf(w: WebWin): Partial<WebWin> | null {
  const at = clampPlace(w.x, w.y, w.w * (w.scale ?? 1));
  const [x, y] = [Math.round(at.x), Math.round(at.y)];
  return x !== Math.round(w.x) || y !== Math.round(w.y) ? { x, y } : null;
}

/**
 * WS3 (the user, 12-28 02:30, folded: a window's right side ran under the dock): the frame each window had on the
 * screen it was placed on, and the one a screen change gave it. Untouched since, it gets its own back on that screen.
 */
const placedOn = new Map<number, { own: Box; got: Box; width: number }>();
const plain = (w: Box): Box => ({ x: w.x, y: w.y, w: w.w, h: w.h });
const sameBox = (a: Box, b: Box) => a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;

/** Floating window [w] on a screen of a new width (it was [from] wide): whole inside the work area, smaller where it must. */
function screenFit(w: WebWin, from: number): Partial<WebWin> | null {
  const was = placedOn.get(w.id);
  const kept = was && sameBox(plain(w), was.got) ? was : { own: plain(w), got: plain(w), width: from };
  const back = kept.width === innerWidth;
  const a = maxArea();
  const s = w.scale ?? 1;
  const size = { w: Math.min(kept.own.w, (a.right - a.left) / s), h: Math.min(kept.own.h, (a.bottom - a.top) / s) };
  const got = back ? kept.own : { ...size, ...wholeInside({ ...kept.own, ...size }, s) };
  if (back) placedOn.delete(w.id);
  else placedOn.set(w.id, { ...kept, got });
  return sameBox(got, plain(w)) ? null : got;
}

/** The screen's width at the last [reachAll]. */
let reachedWidth = innerWidth;
/** [reachOf], and on a screen of a new width [screenFit] for the floating ones. */
function screenReach(w: WebWin, from: number): Partial<WebWin> | null {
  return floats(w) && from !== innerWidth ? screenFit(w, from) : reachOf(w);
}

/** WC1: window [id] brought into reach (an open, a move or resize's end). */
export function reach(id: number) {
  const w = webWins.value.find((v) => v.id === id);
  const c = w && reachOf(w);
  if (c) update(id, c);
}

/** WC1: every window brought into reach - the screen changed (a fold / unfold, a rotation, a dock moving the work area). */
export function reachAll(): number {
  const from = reachedWidth;
  reachedWidth = innerWidth;
  const moved = webWins.value.map((w) => [w, screenReach(w, from)] as const).filter(([, c]) => c);
  if (!moved.length) return 0;
  const by = new Map(moved.map(([w, c]) => [w.id, c]));
  webWins.value = webWins.value.map((w) => (by.has(w.id) ? { ...w, ...by.get(w.id) } : w));
  console.info(`[reach] ${moved.length} window(s) back on screen at ${innerWidth}x${innerHeight}`);
  return moved.length;
}

// After the resize's layout (the work area is the new screen's in the next frame): a fold, a rotation, a size change.
let reachFrame = 0;
const reachSoon = () => void (reachFrame ||= requestAnimationFrame(() => ((reachFrame = 0), reachAll())));
addEventListener("resize", reachSoon);
wideHome.subscribe(reachSoon);

/** Fills its area ([maxArea]), or goes back to where it was. */
export function toggleMaximise(id: number) {
  // A tile goes full screen as a free window (its tile closes up); restore brings back its floating frame.
  if (tiledOn(id) != null) untile(id, "float");
  const w = webWins.value.find((v) => v.id === id);
  if (!w) return;
  if (w.restore) return update(id, { ...w.restore, ...clampPlace(w.restore.x, w.restore.y, w.restore.w), restore: undefined });
  const a = maxArea(w);
  const o = pageOrigin();
  update(id, { x: a.left - o.x, y: a.top - o.y, w: a.right - a.left, h: a.bottom - a.top, scale: 1, restore: { x: w.x, y: w.y, w: w.w, h: w.h } });
  raise(id);
}

/**
 * The window the user is in on home: the top one on the page on screen when it fills it (maximised, or its app full
 * screen) - or null (home, or a floating window over it). Over home the host names no task (a Linux window has none):
 * the switcher centres this one's card (ui/recents.tsx). The device, 11-02: opened over a maximised Dolphin, the
 * switcher centred on Lights.
 */
export function frontWindow(): WebWin | null {
  const page = shownPage();
  const top = webWins.value.findLast((w) => w.page === page && !w.minimised && !w.pip && !w.pending && !w.quick && !hiddenTab(w.id));
  return top && (top.restore || top.full) ? top : null;
}

export function minimise(id: number) {
  if (tiledOn(id) != null) return untile(id, "minimise");
  update(id, { minimised: true });
}

/** The host's maximise (a Linux window's full screen button, for now: WebWindows.fullScreen). */
powos.on("webwindows.control", (m: { id: number; action: string }) => {
  if (m.action === "minimise") minimise(m.id);
  else if (m.action === "maximise") toggleMaximise(m.id);
});

/** The windows pinned to home page [page] (not minimised), and its tiles' dividers: elements of that page, in z order. */
/**
 * RS5: the masks of [here]'s windows (bottom first) and their shadows in [box]: each one less the windows above it
 * ([holes]), written to its element's style when it changed - never by its render (a window under the one being
 * dragged keeps its vnode, its props unchanged). Preact never touches these properties (no render sets them).
 */
function cutAll(box: HTMLElement | null, here: WebWin[]) {
  if (!box) return;
  here.forEach((w, i) => {
    const over = here.slice(i + 1);
    const frame = box.querySelector<HTMLElement>(`.webwindow[data-wwid="${w.id}"]`);
    const f = fitted(w);
    // A window under its modal dialog is dimmed in the page (the scrim): square holes left the app's bright layer
    // showing round the dialog's corners, so its holes have the windows' own corners.
    const r = !w.quick && modalOver(w.id) ? cornerRadius() : 0;
    if (frame && !w.quick) setMask(frame, holes(over.filter((v) => holed(v, 1 + 2 * i)), { x: f.x, y: f.y, s: w.scale ?? 1 }, r));
    const shadow = box.querySelector<HTMLElement>(`.ww-shadow[data-wwid="${w.id}"]`);
    const b = frameBox(w);
    if (shadow) setMask(shadow, holes(over.filter((v) => holed(v, 2 + 2 * i)), { x: b.x - SHADOW_PAD, y: b.y - SHADOW_PAD, s: 1 }));
  });
}

const MASK_PROPS = ["maskImage", "maskSize", "maskPosition", "maskRepeat", "maskComposite"] as const;
/** The mask last written to each element (the same again is not written: no style change, no restyle). */
const maskOf = new WeakMap<HTMLElement, string>();
function setMask(el: HTMLElement, m: Record<string, string> | undefined) {
  const key = m ? MASK_PROPS.map((p) => m[p]).join("|") : "";
  if (maskOf.get(el) === key) return;
  maskOf.set(el, key);
  for (const p of MASK_PROPS) el.style[p] = m?.[p] ?? "";
}

/** The windows shown on home page [page], bottom first. */
const windowsHere = (page: number) => webWins.value.filter((w) => w.page === page && !w.minimised && !w.full && !w.pip && !hiddenTab(w.id));

/**
 * Whether the user is at a Linux window: one full screen, or the top one of the page that shows. KWin keeps its last
 * window focused when they turn to home, another page or an Android window, so its app never slept: a Steam window left
 * on page 1 drew at ~60% of a core for up to 15 min (the phone, 12-27). Told to the host on change.
 */
const isLinux = (w?: WebWin) => !!w?.key.startsWith("l:");
const atLinux = () => webWins.value.some((w) => w.full && isLinux(w)) || isLinux(windowsHere(shownPage()).at(-1));
function tellLinuxFront() {
  if (typeof location !== "undefined" && new URLSearchParams(location.search).get("mode")) return; // home's page only
  const front = computed(atLinux);
  effect(() => {
    const on = front.value;
    if (native.value) void powos.webwindows?.linuxFront?.(on);
  });
}

export function WebWindowsOn({ page }: { page: number }) {
  const here = windowsHere(page);
  const strips = parkedOn(page);
  const revealed = fullBarOn(page);
  if (!here.length && !strips.length && !revealed && parkView.value?.page !== page) return null;
  const t = tilings.value[page];
  const o = renderLayout().origin;
  const box = useRef<HTMLDivElement>(null);
  // RS5: each window's and shadow's cut (the windows above it) written here, after this render, not as their props: a
  // resize or move of the top window changes only ITS props, so the windows under it skip the frame (render scan
  // 11-08: all four windows' AppWindowEl and WindowShadow rendered on each move of one, for their masks alone).
  useLayoutEffect(() => cutAll(box.current, here));
  return (
    // Clipped to its page (PS2): a window bigger than its page never shows on the next one. "foot": down to home's bar too.
    <div class={`page-windows${here.some((w) => zoneIn(w, "s")) ? " foot" : ""}`} ref={box}>
      {here.map((w, i) => (
        <WebWindowEl key={w.el ?? w.id} win={w} z={webWins.value.indexOf(w)} focused={i === here.length - 1} />
      ))}
      {t && dividers(t, renderLayout().area).map((d) => <DividerEl key={d.ratio} page={page} d={d} o={o} />)}
      <Previews page={page} o={o} />
      {strips.map((p) => <ParkStrip key={p.id} p={p} o={o} />)}
      {revealed && <FullBar key={revealed.id} win={revealed} o={o} />}
    </div>
  );
}

/** TB2: page [page]'s full-screen window whose bar is slid in ([fullReveal]), or null. */
function fullBarOn(page: number): WebWin | null {
  const id = fullReveal.value;
  return id == null ? null : (webWins.value.find((w) => w.id === id && w.page === page && w.full) ?? null);
}

/**
 * TB2 (docs/WEB_WINDOWS.md "Title bar: native parity"): a full-screen Linux window's bar, slid in by a pull from the
 * top (WebWindows.revealFull: the host crops the app's layer under it - the app keeps its size - and hides it again
 * 2250 ms after the last touch on it). AOSP's immersive header: the app, then its keyboard (a Linux window's, as the
 * window bar's), back to a window and close.
 */
function FullBar({ win, o }: { win: WebWin; o: { x: number; y: number } }) {
  const press = (f: () => void) => ({ onPointerDown: (e: PointerEvent) => e.stopPropagation(), onClick: (e: MouseEvent) => (e.stopPropagation(), f()) });
  return (
    <div class="webwindow-title tile ww-full-bar" style={{ top: `${rootTokens().inset - o.y}px`, height: `${TITLE}px` }} onPointerDown={(e) => e.stopPropagation()}>
      <BarLabel win={win} aimed={null} />
      <div class="ww-spacer" />
      <div class="ww-controls">
        {hasKeyboardButton(win.key, !!native.value && !!powos.webwindows?.keyboard) && (
          <button class="ww-button" aria-label="Keyboard" {...press(() => void powos.webwindows?.keyboard?.(win.id))}>
            <Mark kind="keyboard" />
          </button>
        )}
        <button class="ww-button" aria-label="Back to window" {...press(() => void backInWindow(win.id))}>
          <Mark kind="restore" />
        </button>
        <button class="ww-button ww-close" aria-label="Close" {...press(() => close(win.id))}>
          <Mark kind="close" />
        </button>
      </div>
    </div>
  );
}

/** A drag's ghosts on [page]: its tile drop, edge snap or park (TG3a). */
function Previews({ page, o }: { page: number; o: { x: number; y: number } }) {
  const d = [dropView.value, snapView.value, parkView.value, placeView.value].find((v) => v?.page === page);
  return d ? <DropPreview d={d} o={o} /> : null;
}

// ---- tiles -------------------------------------------------------------------------------------------------------------
//
// PowOS's own split screen (the user, 2026-10-30: "lets take full control and replace that too so we can unlock our
// own splitscreen capabilities maybe with like 3 of 4 apps at once"). A tiling is a state of one page's windows: a
// layout and which window is in which tile (a window in one is "tiled", the rest float above or below as usual). The
// windows' frames are the tiles' rects (the model stays x/y/w/h, so the host needs nothing new to place them); the
// dividers between tiles are DOM handles here ([DividerEl]). docs/WEB_WINDOWS.md "Tiles".

/**
 * "2h" left | right, "2v" top / bottom, "3" one big left + two stacked right, "4" a 2x2 grid. GL1 (a window docked
 * beside a tile, [dock]): "3r" two stacked left + one big right, "3t" one wide top + two below, "3b" two above + one
 * wide bottom, "3c" three columns, "3s" three rows.
 */
export type Layout = "2h" | "2v" | "3" | "3r" | "3t" | "3b" | "3c" | "3s" | "4";
export interface Tiling {
  layout: Layout;
  /** Window per tile, in [SLOTS] order; null: an empty tile (the next window opened on the page goes there). */
  ids: (number | null)[];
  /** The vertical divider's place (share of the work area's width) and the horizontal one's (of its height). */
  rx: number;
  ry: number;
}
export type Slot = "left" | "right" | "top" | "bottom" | "tl" | "tr" | "bl" | "br" | "grid" | "float";
const SLOTS: Record<Layout, string[]> = {
  "2h": ["left", "right"],
  "2v": ["top", "bottom"],
  "3": ["left", "rtop", "rbottom"],
  "3r": ["ltop", "lbottom", "right"],
  "3t": ["top", "bleft", "bright"],
  "3b": ["tleft", "tright", "bottom"],
  "3c": ["c1", "c2", "c3"],
  "3s": ["r1", "r2", "r3"],
  "4": ["tl", "tr", "bl", "br"],
};
/** Every layout but "4" as nested splits (leaves: slot indices, in slot order; the ratio each split takes). */
type Spec = number | ["x" | "y", "rx" | "ry", Spec, Spec];
const SPECS: Record<Exclude<Layout, "4">, Spec> = {
  "2h": ["x", "rx", 0, 1],
  "2v": ["y", "ry", 0, 1],
  "3": ["x", "rx", 0, ["y", "ry", 1, 2]],
  "3r": ["x", "rx", ["y", "ry", 0, 1], 2],
  "3t": ["y", "ry", 0, ["x", "rx", 1, 2]],
  "3b": ["y", "ry", ["x", "rx", 0, 1], 2],
  "3c": ["x", "rx", 0, ["x", "ry", 1, 2]],
  "3s": ["y", "ry", 0, ["y", "rx", 1, 2]],
};
/** Between tiles (CSS px): home shows through, the host's divider handle sits in it. */
export const TILE_GAP = 8;

/** Per home page (its number, as pages lists them). */
export const tilings = signal<Record<number, Tiling>>({});

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}
type Area = ReturnType<typeof workArea>;

/**
 * Two apps split left | right unless the work area is clearly portrait: the unfolded screen (2268x2440) is portrait by
 * a hair and the user wants left | right there (2026-10-29: "two on top and bottom instead of one on the left, one on
 * the right" was the complaint about Android's split).
 */
const portrait = (a: Area) => a.bottom - a.top > 1.3 * (a.right - a.left);
const layoutFor = (n: number, a: Area): Layout => (n >= 4 ? "4" : n === 3 ? "3" : portrait(a) ? "2v" : "2h");

/** Each tile's rect, viewport CSS px, in [SLOTS] order. */
export function tileRects(t: Tiling, a: Area): Box[] {
  if (t.layout !== "4") {
    const rs = treeRects(treeOf(SPECS[t.layout], t, (i) => i), boxOf(a), TILE_GAP);
    return SLOTS[t.layout].map((_, i) => rs.get(i)!);
  }
  const g = TILE_GAP / 2;
  const xs = a.left + (a.right - a.left) * t.rx;
  const ys = a.top + (a.bottom - a.top) * t.ry;
  const r = (l: number, top: number, right: number, b: number): Box => ({ x: l, y: top, w: right - l, h: b - top });
  return [r(a.left, a.top, xs - g, ys - g), r(xs + g, a.top, a.right, ys - g), r(a.left, ys + g, xs - g, a.bottom), r(xs + g, ys + g, a.right, a.bottom)];
}

/**
 * A divider (viewport CSS px): a vertical one ("x") is the line at [pos] from [from] for [len]; [lo]..[hi] is the span
 * its ratio is of. [before]/[after]: the windows whose right (bottom) and left (top) edges follow it.
 */
export interface Divider {
  axis: "x" | "y";
  /** The tiling's ratio it sets. */
  ratio: "rx" | "ry";
  pos: number;
  from: number;
  len: number;
  lo: number;
  hi: number;
  before: number[];
  after: number[];
}

export function dividers(t: Tiling, a: Area): Divider[] {
  if (t.layout !== "4") return specDividers(SPECS[t.layout], t, boxOf(a));
  const at = (slots: number[]) => slots.map((i) => t.ids[i]).filter((v): v is number => v != null);
  const W = a.right - a.left;
  const H = a.bottom - a.top;
  const xs = a.left + W * t.rx;
  const ys = a.top + H * t.ry;
  const v = (before: number[], after: number[]): Divider => ({ axis: "x", ratio: "rx", pos: xs, from: a.top, len: H, lo: a.left, hi: a.right, before: at(before), after: at(after) });
  const h = (from: number, len: number, before: number[], after: number[]): Divider => ({ axis: "y", ratio: "ry", pos: ys, from, len, lo: a.top, hi: a.bottom, before: at(before), after: at(after) });
  return [v([0, 2], [1, 3]), h(a.left, W, [0, 1], [2, 3])];
}

const boxOf = (a: Area): Box => ({ x: a.left, y: a.top, w: a.right - a.left, h: a.bottom - a.top });

/** [spec] as a split tree of [t]'s ratios, its leaves [leaf](slot). */
function treeOf(spec: Spec, t: Tiling, leaf: (i: number) => number): Tree {
  if (typeof spec === "number") return leaf(spec);
  const [axis, r, a, b] = spec;
  return { axis, at: t[r], a: treeOf(a, t, leaf), b: treeOf(b, t, leaf) };
}

/** A spec'd layout's dividers: one per split, across its own box (the windows of each side before / after it). */
function specDividers(spec: Spec, t: Tiling, area: Box): Divider[] {
  const out: Divider[] = [];
  const ids = (s: Spec) => leaves(treeOf(s, t, (i) => i)).map((i) => t.ids[i]).filter((v): v is number => v != null);
  const walk = (s: Spec, b: Box) => {
    if (typeof s === "number") return;
    const [axis, ratio, a, c] = s;
    const x = axis === "x";
    const [lo, span] = x ? [b.x, b.w] : [b.y, b.h];
    const pos = lo + span * t[ratio];
    out.push({ axis, ratio, pos, from: x ? b.y : b.x, len: x ? b.h : b.w, lo, hi: lo + span, before: ids(a), after: ids(c) });
    const [ba, bc] = splitBox(b, axis, t[ratio], TILE_GAP);
    walk(a, ba);
    walk(c, bc);
  };
  walk(spec, area);
  return out;
}

/** The page whose tiling holds window [id], or null (it floats). */
export function tiledOn(id: number): number | null {
  for (const [p, t] of Object.entries(tilings.value)) if (t.ids.includes(id)) return Number(p);
  return null;
}

function setTiling(page: number, t: Tiling | null) {
  const next = { ...tilings.value };
  if (t) t = compact(t);
  if (t && t.ids.filter((v) => v != null).length >= 2) next[page] = t;
  else delete next[page];
  tilings.value = next;
  if (t) relayout(page);
}

/**
 * TG1 (the user, 10-31 00:17: "Why can't I expand grid further than a certain point? I mean, I guess it's expecting me
 * to have four apps"): never an empty tile. The grid follows the count - 2 apps fill the whole area (side by side, or
 * stacked when it is clearly portrait), 3 = one big + two, 4 = 2x2 - so a tiling with an empty slot (a corner snap, a
 * grid of fewer than four) is closed up to its windows, in slot order. Two left of a 2x2 grid in one column stack.
 */
function compact(t: Tiling): Tiling {
  if (!t.ids.includes(null)) return t;
  const at = t.ids.flatMap((v, i) => (v == null ? [] : [i]));
  const list = at.map((i) => t.ids[i] as number);
  if (list.length < 2) return { ...t, ids: list };
  const layout = compactLayout(t.layout, at);
  return { layout, ids: list, rx: layout === t.layout ? t.rx : 0.5, ry: layout === t.layout ? t.ry : 0.5 };
}

/** The layout for the windows left at slots [at] (2-4) of [was]: a 2-split keeps its direction, one column stacks. */
function compactLayout(was: Layout, at: number[]): Layout {
  if (at.length !== 2) return layoutFor(at.length, tileArea());
  if (was === "2h" || was === "2v") return was;
  return was === "4" && at[1] - at[0] === 2 ? "2v" : layoutFor(2, tileArea());
}

/** The page's tiled windows put at their tiles (full size, unzoomed, shown). */
function relayout(page: number) {
  const t = tilings.value[page];
  if (!t) return;
  const o = pageOrigin();
  const rects = tileRects(t, tileArea());
  webWins.value = webWins.value.map((w) => {
    const i = t.ids.indexOf(w.id);
    if (i < 0) return w;
    const r = rects[i];
    const untiled = w.untiled ?? w.restore ?? { x: w.x, y: w.y, w: w.w, h: w.h };
    return { ...w, x: Math.round(r.x - o.x), y: Math.round(r.y - o.y), w: Math.round(r.w), h: Math.round(r.h), scale: 1, restore: undefined, minimised: false, untiled };
  });
}

/** Floating windows on [page] other than [skip], topmost first. */
const floatingOn = (page: number, skip: number[]) =>
  webWins.value.filter((w) => w.page === page && !w.minimised && !w.full && !hiddenTab(w.id) && !skip.includes(w.id)).map((w) => w.id).reverse();

/**
 * Window [id] into tile [slot] of its page (the title bar's tile menu, a drag to a screen edge or corner): a half makes
 * a 2-split, a corner a 2x2 grid, "grid" tiles it with the page's other windows (2-4: the layout follows the count),
 * "float" takes it out. The page's other tiled windows keep a tile while there is one; an empty half of a new 2-split
 * takes the page's topmost floating window (two windows, one split - as Android's), an empty corner stays empty.
 */
export function tile(id: number, slot: Slot) {
  if (slot === "float") return untile(id, "float");
  const plan = slotPlan(id, slot);
  if (!plan) return;
  const { page, others, tiling } = plan;
  const { layout, ids } = tiling;
  // Alone: no tiling of one (SC1) - a half or a corner is just where it goes, a floating window at that tile's rect.
  if (plan.alone) return snapAlone(id, layout, ids.indexOf(id));
  // Tiled windows that found no tile float again.
  const left = others.filter((o) => !ids.includes(o));
  setTiling(page, tiling);
  for (const o of left) refloat(o);
  console.info(`[tiles] page ${page}: ${layout} [${ids.join(",")}] (${slot} for window ${id})`);
}

/** What [tile] (id, slot) makes, slot not "float": the page, its other tiled windows, the tiling (alone: no tiling of one). */
function slotPlan(id: number, slot: Slot) {
  const w = webWins.value.find((v) => v.id === id);
  if (!w || slot === "float") return null;
  const page = w.page;
  const others = (tilings.value[page]?.ids ?? []).filter((v): v is number => v != null && v !== id);
  const { layout, ids } = slot === "grid" ? gridOf(page, id, others) : slotOf(page, id, slot, others);
  const tiling: Tiling = { layout, ids, rx: 0.5, ry: 0.5 };
  return { page, others, tiling, alone: ids.filter((v) => v != null).length < 2 };
}

/** The rect (viewport CSS px) window [id] takes after [tile] (id, slot): its snap's preview ([snapView]). */
function slotRect(id: number, slot: Slot): Box | null {
  const plan = slotPlan(id, slot);
  if (!plan) return null;
  const t = plan.alone ? plan.tiling : compact(plan.tiling);
  return tileRects(t, tileArea())[t.ids.indexOf(id)] ?? null;
}

/** Window [id], the page's only one to tile, at tile [i] of [layout]'s rect (restore: its frame before). */
function snapAlone(id: number, layout: Layout, i: number) {
  const w = webWins.value.find((v) => v.id === id);
  if (!w || i < 0) return;
  const r = tileRects({ layout, ids: [], rx: 0.5, ry: 0.5 }, tileArea())[i];
  const o = pageOrigin();
  // Not "maximised" (no restore): a maximised window's bar sits at the work area's top ([maxArea]).
  update(id, { x: Math.round(r.x - o.x), y: Math.round(r.y - o.y), w: Math.round(r.w), h: Math.round(r.h), scale: 1, restore: undefined });
  raise(id);
  console.info(`[tiles] window ${id} alone: snapped to ${layout} tile ${i}, no tiling`);
}

/**
 * The switcher's split screen with web windows on (the user, 2026-10-30: "like 3 of 4 apps at once"): [apps] (2-4, by
 * key) opened as web windows on the home page on screen and tiled in that order. False when one can't be a web window
 * (not resizeable, ...): the caller uses Android's split.
 */
export async function tileApps(apps: { key: string; label: string }[]): Promise<boolean> {
  const page = shownPage();
  const ids: number[] = [];
  for (const a of apps.slice(0, 4)) {
    // TF1 (ask 1a1924af639, "I can't interact with this": Chrome and Discord full:true on the phone): a full-screen app
    // comes back into its window BEFORE openWindow - whose "to the front as its full-screen app" fired the host's
    // fullScreen again; its late "webwindows.full" on took the tile out, the last tile went full screen too (SC1), and
    // both apps sat full screen with no PowOS bar.
    const full = webWins.value.find((w) => w.key === a.key && w.full);
    if (full) await backInWindow(full.id);
    const id = await openWindow(a.key, a.label, page);
    if (id == null) {
      console.info(`[tiles] ${a.key} can't be a web window: Android's split instead`);
      return false;
    }
    ids.push(id);
  }
  tileWindows(page, ids);
  return true;
}

/** Full-screen app [id] back in its window (the host's toWindow; with none, the page's flag alone). */
async function backInWindow(id: number) {
  if (powos.webwindows?.toWindow) await powos.webwindows.toWindow(id).catch(() => false);
  update(id, { full: false });
}

/** "grid": [id] first, then the page's tiled windows, then its floating ones (topmost first), up to 4. */
function gridOf(page: number, id: number, others: number[]): { layout: Layout; ids: (number | null)[] } {
  const all = [id, ...others, ...floatingOn(page, [id, ...others])].slice(0, 4);
  const layout = all.length >= 2 ? layoutFor(all.length, tileArea()) : "4";
  return { layout, ids: SLOTS[layout].map((_, i) => all[i] ?? null) };
}

const HALVES: Record<string, Layout> = { left: "2h", right: "2h", top: "2v", bottom: "2v" };

/** A half or a corner: [id] there, the other tiled windows in the rest (a half: then the topmost floating one). The
 * empty corners close up ([compact]). */
function slotOf(page: number, id: number, slot: Slot, others: number[]): { layout: Layout; ids: (number | null)[] } {
  const layout = HALVES[slot] ?? "4";
  const ids: (number | null)[] = SLOTS[layout].map((s) => (s === slot ? id : null));
  // A corner takes the other tiled windows; with none, the topmost floating one (two corner snaps: a 2-split, TG1).
  const floating = floatingOn(page, [id, ...others]);
  const fill = layout !== "4" ? [...others, ...floating] : others.length ? others : floating.slice(0, 1);
  for (const o of fill) {
    const i = ids.indexOf(null);
    if (i < 0) break;
    ids[i] = o;
  }
  return { layout, ids };
}

/** Windows [ids] (2-4, in order) tiled on page [page]: the switcher's split screen. */
export function tileWindows(page: number, ids: number[]) {
  const list = ids.slice(0, 4);
  if (!list.length) return;
  const layout = layoutFor(Math.max(2, list.length), tileArea());
  for (const id of list) toPageOf(id, page);
  setTiling(page, { layout, ids: SLOTS[layout].map((_, i) => list[i] ?? null), rx: 0.5, ry: 0.5 });
  console.info(`[tiles] page ${page}: ${layout} [${list.join(",")}] (split screen)`);
}

/** Back to its floating frame, on top. */
function refloat(id: number) {
  const w = webWins.value.find((v) => v.id === id);
  if (!w) return;
  update(id, { ...(w.untiled ?? {}), untiled: undefined });
  // WC1: the floating frame kept from before its tile may be the old screen's (a fold / rotation while tiled).
  reach(id);
  raise(id);
}

/**
 * Window [id] out of its tiling: "float" back to its floating frame, "minimise" to the dock (its frame the floating
 * one), "keep" where it is now (dragged out), "gone" (closed). The others close up: 2-4 take the layout for their
 * count, a last one alone fills the work area (as Android's split ending: the other app full screen; restore gives
 * its floating frame back).
 */
function untile(id: number, how: "float" | "minimise" | "keep" | "gone") {
  const page = tiledOn(id);
  if (page == null) return;
  const t = tilings.value[page];
  const rest = t.ids.filter((v): v is number => v != null && v !== id);
  leave(id, how);
  if (rest.length >= 2) closeUp(page, t, rest);
  else {
    setTiling(page, null);
    // SC1 (the user, 10-31 00:06: "When there's only like one split-screen application left, it should return to like
    // a normal full-screen application"): no tiling of one - the last window goes full screen at once, the bar's way.
    if (rest.length) lastOfSplit(rest[0]);
  }
  console.info(`[tiles] window ${id} out of page ${page}'s tiles (${how}); ${rest.length} left`);
}

/** The leaving window's own frame (see [untile]). */
function leave(id: number, how: "float" | "minimise" | "keep" | "gone") {
  const w = webWins.value.find((v) => v.id === id);
  if (how === "float") refloat(id);
  else if (how === "minimise") update(id, { ...(w?.untiled ?? {}), untiled: undefined, minimised: true });
  else if (how === "keep") update(id, { untiled: undefined });
}

/** A 2-split's direction kept as one of its tiles goes: rows stay rows, columns columns. */
const TWO_OF: Partial<Record<Layout, Layout>> = { "2h": "2h", "2v": "2v", "3c": "2h", "3s": "2v" };

/** The [rest] (2-3) of [t] closed up: a 2-split keeps its direction, the split stays where it was if nothing moved. */
function closeUp(page: number, t: Tiling, rest: number[]) {
  const two = rest.length === 2 ? TWO_OF[t.layout] : undefined;
  const layout = two ?? layoutFor(rest.length, tileArea());
  const keep = layout === t.layout && !t.ids.includes(null);
  setTiling(page, { layout, ids: SLOTS[layout].map((_, i) => rest[i] ?? null), rx: keep ? t.rx : 0.5, ry: keep ? t.ry : 0.5 });
}

/**
 * The last window of a split: back at its floating frame (what "restore" gives back), then full screen as the bar's
 * button does it (F1: a real full-screen app on the host; with none, the work area).
 */
function lastOfSplit(id: number) {
  const w = webWins.value.find((v) => v.id === id);
  if (!w) return;
  update(id, { ...(w.untiled ?? {}), untiled: undefined, restore: undefined });
  fullScreen(id);
}

/**
 * A new window on [page] takes the first empty tile of its tiling - or, with no tiling there, the free half beside the
 * page's one window snapped to a left or right half (SF1, ask 1a1a1004151, 11-03: "When one window is docked to the
 * side and I open another window. It should be docked to other side."): the two become a real 2-split.
 */
function fillEmptyTile(page: number, id: number) {
  const t = tilings.value[page];
  if (!t) return fillOtherHalf(page, id);
  const i = t.ids.indexOf(null);
  if (i < 0) return;
  const ids = [...t.ids];
  ids[i] = id;
  setTiling(page, { ...t, ids });
}

/**
 * SF1: new window [id] on [page] (no tiling there) docked to the free side: when exactly one other shown window there
 * is snapped alone to a left or right half ([aloneHalf]), the two tile as a 2h split, the snapped one keeping its side
 * (its frame unchanged: a half of a 2h split at 0.5 is the same rect). A floating or maximised window, top/bottom
 * halves, or both halves taken (two lone halves): the new window floats as before.
 */
function fillOtherHalf(page: number, id: number) {
  const halves = floatingOn(page, [id]).flatMap((o) => {
    const w = webWins.value.find((v) => v.id === o);
    const half = w && aloneHalf(w);
    return half?.layout === "2h" ? [{ id: o, i: half.i }] : [];
  });
  if (halves.length !== 1) return;
  const [a] = halves;
  const ids = a.i === 0 ? [a.id, id] : [id, a.id];
  setTiling(page, { layout: "2h", ids, rx: 0.5, ry: 0.5 });
  raise(id);
  console.info(`[tiles] page ${page}: window ${id} opened beside window ${a.id}'s ${a.i ? "right" : "left"} half -> 2h [${ids.join(",")}]`);
}

// ---- GL1: a dragged window docked into the tiles (Golden Layout's model; the zones: ui/tiledrop.ts) -------------------

/** What a drop makes: the page's new tiling, the tiled windows it puts out (a swap), the dropped window's tile rect. */
interface Landing {
  page: number;
  id: number;
  rect: Box;
  tiling: Tiling;
  out: number[];
}

/** The drop in progress (a floating window's bar dragged over its page's tiles): its zone and landing ([DropPreview]). */
export const dropView = signal<(Landing & { zone: Zone }) | null>(null);
/** A bar drag's edge snap in progress (no tile or tab drop there): the rect window [id] would take ([DropPreview]). */
export const snapView = signal<{ id: number; page: number; slot: Slot; rect: Box } | null>(null);
/** A drag's previews gone (let go, cancelled). */
const clearAim = () => (dropView.value = tabView.value = snapView.value = parkView.value = placeView.value = null);

// ---- WG1: the free region around the finger as the snap target beside the widgets (ui/tiledrop.ts freeRegion) -------
//
// The user, 10-31 20:19: "fill out the space between the widgets ... And for the floating window, show a preview of
// where it will appear." One ghost ([DropPreview]) for both: the free region's rect, or the floating rect the window
// opens at; the drop lands exactly on the ghost.

/** Home's grid on a page, from ui/grid.tsx ([provideHomeGrid]: it imports this module, so it hands the grid in). */
export interface HomeGrid {
  cols: number;
  rows: number;
  /** The tiles' spans (cells). */
  taken: Box[];
  /** Cell (0, 0)'s top left on screen, viewport CSS px, and a cell's size. */
  left: number;
  top: number;
  cellW: number;
  cellH: number;
}
let homeGrid: ((page: number) => HomeGrid | null) | null = null;
export const provideHomeGrid = (f: (page: number) => HomeGrid | null) => void (homeGrid = f);
/** A cell span's rect on screen (viewport CSS px). */
const cellBox = (g: HomeGrid, c: Box): Box => ({ x: g.left + c.x * g.cellW, y: g.top + c.y * g.cellH, w: c.w * g.cellW, h: c.h * g.cellH });

/** A drop on home's free space: "region" (the free region around the finger) or "float" (where it floats). Viewport px. */
export interface Place {
  page: number;
  kind: "region" | "float";
  rect: Box;
}
/** A floating window's drag over home: the place it lands ([DropPreview]); [id]: the window. */
export const placeView = signal<(Place & { id: number }) | null>(null);

/** Page [page]'s grid where web windows are (unfolded); null folded or not measured yet. */
const gridOn = (page: number) => {
  const g = wideHome.value ? homeGrid?.(page) : null;
  return g && g.cellW > 0 && g.cellH > 0 ? g : null;
};

/** The free region around (x, y) on [page]: the tiles kept [TILE_GAP] off, inside the tile area; null if too small. */
function regionAt(page: number, x: number, y: number): Box | null {
  const g = gridOn(page);
  if (!g) return null;
  const a = tileArea();
  const bounds = { x: a.left + TILE_GAP, y: a.top + TILE_GAP, w: a.right - a.left - 2 * TILE_GAP, h: a.bottom - a.top - TILE_GAP };
  const r = freeRegion(bounds, g.taken.map((c) => cellBox(g, c)), { x, y }, TILE_GAP);
  return r && r.w >= MIN_W && r.h >= MIN_H ? r : null;
}

/**
 * Where a new window of [size] let go at (x, y) on [page] goes (the dock's drag-out, dockout.tsx): the free region
 * there, else floating at [size] centred under the finger, kept inside the tile area. null folded (no web windows).
 */
export function placeAt(page: number, x: number, y: number, size = cascade()): Place | null {
  if (!wideHome.value) return null;
  const region = regionAt(page, x, y);
  if (region) return { page, kind: "region", rect: region };
  const a = tileArea();
  const w = Math.min(size.w, a.right - a.left);
  const h = Math.min(size.h, a.bottom - a.top);
  const left = Math.min(Math.max(x - w / 2, a.left), a.right - w);
  const top = Math.min(Math.max(y - h / 2, a.top), a.bottom - h);
  return { page, kind: "float", rect: { x: left, y: top, w, h } };
}

/** Window [id]'s bar dragged to (x, y): the free region there, else where it floats now (its own frame); or null. */
function placeAim(id: number, x: number, y: number): (Place & { id: number }) | null {
  const w = webWins.value.find((v) => v.id === id);
  if (!w || !gridOn(w.page)) return null;
  const region = regionAt(w.page, x, y);
  if (region) return { id, page: w.page, kind: "region", rect: region };
  const o = pageOrigin();
  const s = w.scale ?? 1;
  return { id, page: w.page, kind: "float", rect: { x: w.x + o.x, y: w.y + o.y, w: w.w * s, h: w.h * s } };
}

/** Window [id] at [rect] (viewport px) exactly: its frame there, its zoom and scale kept, on top. */
export function placeWindow(id: number, rect: Box) {
  const w = webWins.value.find((v) => v.id === id);
  if (!w) return;
  const o = pageOrigin();
  const s = w.scale ?? 1;
  update(id, { x: rect.x - o.x, y: rect.y - o.y, w: rect.w / s, h: rect.h / s, restore: undefined });
  raise(id);
  console.info(`[place] window ${id} at ${Math.round(rect.x)},${Math.round(rect.y)} ${Math.round(rect.w)}x${Math.round(rect.h)}`);
}

/**
 * A NEW window of app [key] on [page] (the dock's drag-out, an icon's "new window"; the user 11-03: "if I want to open up
 * another chrome instance on this page I could"), where a tap fronts its window: with no window yet, as a tap; with one,
 * a second instance - Android: the host forces one for every app that can run twice (else the app's window moves here);
 * Linux: a second process with its own placeholder (a new toplevel takes only a waiting placeholder, never the running
 * window). Its id, or null (not a web window).
 */
export async function openNewWindow(key: string, label: string, page: number, desktop = false): Promise<number | null> {
  if (desktop) return desktopWindow(key, label, page);
  if (!webWins.value.some((w) => w.key === key && !w.failed)) return key.startsWith("l:") ? linuxWindow(key, label, page) : openWindow(key, label, page);
  if (!wideHome.value || !(await enabled())) return null;
  if (key.startsWith("l:")) return linuxPlaceholder(key, label, page);
  return key.startsWith("a:") ? openHost(key, label, page, true) : null;
}

/**
 * Plasma (App.desktop, "l:org.powos.plasma") carried out of the launcher or the dock (board dragging-plasma-out-of-the-
 * launcher-opens-it-in, 11-26: it took over the whole screen, "desktop 1", home stopped): its desktop activity on a
 * display of its own in a web window, as an Android app's - the host's "webwindows.open" for its key
 * (WebWindows.openDesktop); KWin's output follows that window's size. Never a Linux placeholder: Plasma opens no KWin
 * toplevel. Its window already: that one comes here (one desktop). A tap still opens it full screen (state.ts
 * openAsWebWindow). Null: not a web window here (folded, the setting off).
 */
async function desktopWindow(key: string, label: string, page: number): Promise<number | null> {
  if (!wideHome.value || !(await enabled())) return null;
  for (const w of webWins.value.filter((v) => v.key === key && v.failed)) close(w.id);
  return existingWindow(key, page) ?? openHost(key, label, page, false);
}

/** A new window for app [key] on [page] at [p] (the dock's drag-out; [desktop]: Plasma's): false when it can't be a web window. */
export async function openWindowAt(key: string, label: string, p: Place, desktop = false): Promise<boolean> {
  const id = await openNewWindow(key, label, p.page, desktop);
  if (id == null) return false;
  if (tiledOn(id) == null) placeWindow(id, p.rect);
  return true;
}

/** [t] as a split tree of its windows ("4": two columns of two). */
function treeOfTiling(t: Tiling): Tree {
  const id = (i: number) => t.ids[i] as number;
  if (t.layout !== "4") return treeOf(SPECS[t.layout], t, id);
  const col = (a: number, b: number): Tree => ({ axis: "y", at: t.ry, a: id(a), b: id(b) });
  return { axis: "x", at: t.rx, a: col(0, 2), b: col(1, 3) };
}

/** Window [id] dropped at [zone] of page [page]'s tiling: what it makes, or null (a fifth tile, an empty tile...). */
function landing(page: number, id: number, zone: Zone): Landing | null {
  const t = tilings.value[page];
  if (!t || t.ids.includes(null) || t.ids.includes(id)) return null;
  if (zone.kind !== "swap" && t.ids.length >= 4) return null;
  const target = zone.tile < 0 ? -1 : (t.ids[zone.tile] as number);
  const tiling = tilingOf(dropInto(treeOfTiling(t), zone, target, id));
  const rects = tileRects(tiling, tileArea());
  // As the dividers (TG2, the native split's minimum): a drop that would make a tile smaller than [MIN_TILE] is no zone.
  if (rects.some((r) => r.w < MIN_TILE.x || r.h < MIN_TILE.y)) return null;
  const rect = rects[tiling.ids.indexOf(id)];
  return rect ? { page, id, rect, tiling, out: zone.kind === "swap" ? [target] : [] } : null;
}

/** A split tree of 2-4 windows as a tiling (TG1: the layout follows the count; 4 is always the 2x2 grid). */
function tilingOf(tree: Tree): Tiling {
  const ids = leaves(tree);
  if (typeof tree === "number" || ids.length >= 4) return fourOf(tree);
  if (ids.length === 2) return tree.axis === "x" ? { layout: "2h", ids, rx: tree.at, ry: 0.5 } : { layout: "2v", ids, rx: 0.5, ry: tree.at };
  return threeOf(tree, ids);
}

/** Three windows: one beside a split of two ("3", "3r", "3t", "3b") or three in a row ("3c", "3s"). */
function threeOf(tree: Exclude<Tree, number>, ids: number[]): Tiling {
  const leafFirst = typeof tree.a === "number";
  const inner = (leafFirst ? tree.b : tree.a) as Exclude<Tree, number>;
  const row = inner.axis === tree.axis;
  const layout = THREES[`${tree.axis}${row ? "=" : leafFirst ? "<" : ">"}`];
  // Three in a row: as spec'd (the leaf first) its ratios; else the same lines as shares of the whole - the tiles not
  // split keep their size (the native split's way: a neighbour added never resizes the others).
  const first = tree.at * inner.at;
  const [r1, r2] = !row || leafFirst ? [tree.at, inner.at] : [first, (tree.at - first) / (1 - first)];
  return tree.axis === "x" ? { layout, ids, rx: r1, ry: r2 } : { layout, ids, ry: r1, rx: r2 };
}
/** A 3-tree's layout by its root's axis and its leaf's side ("<" first, ">" second, "=" the other two split the same way). */
const THREES: Record<string, Layout> = { "x<": "3", "x>": "3r", "y<": "3t", "y>": "3b", "x=": "3c", "y=": "3s" };

/** Four windows in the 2x2 grid, each in the quarter nearest where [tree] would put it (the dropped one where previewed). */
function fourOf(tree: Tree): Tiling {
  const want = treeRects(tree, boxOf(tileArea()), TILE_GAP);
  const grid = tileRects({ layout: "4", ids: [], rx: 0.5, ry: 0.5 }, tileArea());
  const far = (a: Box, b: Box) => Math.hypot(a.x + a.w / 2 - b.x - b.w / 2, a.y + a.h / 2 - b.y - b.h / 2);
  const cost = (p: number[]) => p.reduce((s, id, i) => s + far(want.get(id)!, grid[i]), 0);
  const best = perms(leaves(tree).slice(0, 4)).reduce((m, p) => (cost(p) < cost(m) ? p : m));
  return { layout: "4", ids: best, rx: 0.5, ry: 0.5 };
}

const perms = (a: number[]): number[][] => (a.length <= 1 ? [a] : a.flatMap((v, i) => perms([...a.slice(0, i), ...a.slice(i + 1)]).map((p) => [v, ...p])));

/**
 * Window [id]'s bar dragged to (x, y): the drop it would make there, previewed; a haptic tick as the target changes.
 * Another window's bar (floating or tiled: WT1) takes it as a tab; else, [docks] (a floating window's drag), the tiles'
 * zones (GL1).
 */
function aim(id: number, x: number, y: number, docks = true) {
  const a = aimAt(id, x, y, docks);
  const was: Aim = { next: dropView.value, tab: tabView.value, snap: snapView.value, park: parkView.value, place: placeView.value };
  if (aimKey(a) === aimKey(was)) return followFloat(a);
  if (a.next || a.tab || a.snap || a.park || a.place?.kind === "region") hapticTick();
  dropView.value = a.next;
  tabView.value = a.tab;
  snapView.value = a.snap;
  parkView.value = a.park;
  placeView.value = a.place;
}

/** What a bar drag at (x, y) aims at: a park, a tab drop, a tile drop, an edge snap or home's free cells (at most one). */
function aimAt(id: number, x: number, y: number, docks: boolean): Aim {
  // TG3a: a window dragged out of the tiles parks at the screen's very edge (beyond the snap) - before anything else.
  const none: Aim = { next: null, tab: null, snap: null, park: null, place: null };
  const park = docks ? null : parkAim(id, x);
  if (park) return { ...none, park };
  if (carryTo(x) != null) return none;
  const tab = tabTarget(id, x, y);
  if (tab) return { ...none, tab };
  const next = docks ? tileDrop(id, x, y) : null;
  if (next) return { ...none, next };
  const snap = snapAim(id, x, y);
  if (snap || !docks) return { ...none, snap };
  // WG1: no tile, tab or edge there - a floating window over home fills the free region there, else floats.
  return { ...none, place: placeAim(id, x, y) };
}
/** The same target as before: only a floating ghost moves (it follows the window); the rest stand still. */
function followFloat(a: Aim) {
  if (a.place?.kind === "float") placeView.value = a.place;
}

interface Aim {
  next: ReturnType<typeof tileDrop>;
  tab: ReturnType<typeof tabTarget>;
  snap: ReturnType<typeof snapAim>;
  park: ReturnType<typeof parkAim>;
  place: ReturnType<typeof placeAim>;
}
const placeKey = (p: Aim["place"]) => (p?.kind === "region" ? `${Math.round(p.rect.x)},${Math.round(p.rect.y)},${Math.round(p.rect.w)},${Math.round(p.rect.h)}` : (p?.kind ?? ""));
const aimKey = (a: Aim) => `${dropKey(a.next?.zone)}|${tabKey(a.tab)}|${a.snap?.slot ?? ""}|${a.park?.side ?? ""}|${placeKey(a.place)}`;

/** The edge snap window [id]'s bar makes let go at (x, y) ([release]'s fallback): its slot and rect, or null. */
function snapAim(id: number, x: number, y: number) {
  const slot = snapSlot(x, y);
  const rect = slot && slotRect(id, slot);
  const w = rect && webWins.value.find((v) => v.id === id);
  return w && slot && rect ? { id, page: w.page, slot, rect } : null;
}

/**
 * WT1: the tab drop window [id]'s bar makes at (x, y) - another window's bar there, or (WT3) anywhere on a maximised
 * window but the snap edges: the group stays maximised, the dropped one its shown tab ([joinStack]) - or null.
 */
function tabTarget(id: number, x: number, y: number) {
  const z = tabAt(x, y, barsUnder(id), snapSlot(x, y) == null);
  return z?.kind === "tab" ? { id, target: z.tile, at: z.at } : null;
}

/** GL1: the tile drop window [id] makes at (x, y) over its page's tiles (a tile's bar is the tab drop's), or null. */
function tileDrop(id: number, x: number, y: number) {
  const w = webWins.value.find((v) => v.id === id);
  const t = w && tilings.value[w.page];
  if (!w || !t) return null;
  const grid = { tiles: tileRects(t, tileArea()), area: boxOf(tileArea()), bar: TITLE };
  return dropAt(x, y, grid, (z) => (z.kind === "tab" ? null : landing(w.page, id, z)));
}

/** Let go of window [id]'s bar drag at (x, y): the previewed tab drop or tile drop, else an edge snap. */
function release(id: number, x: number, y: number) {
  const drop = dropView.value;
  const tab = tabView.value;
  const park = parkView.value;
  const place = placeView.value;
  clearAim();
  if (park?.id === id) return parkWindow(park);
  if (tab?.id === id) return joinStack(tab);
  // GL1: over the tiles, the previewed drop; with none (no tiles yet, a full grid), an edge snap as before.
  if (drop?.id === id) return dock(drop);
  const to = carryTo(x);
  if (to != null) return carry(id, to);
  const slot = snapSlot(x, y);
  if (slot) return tile(id, slot);
  landPlace(id, place);
}

/** Window [id] let go on home's free space: the free region's ghost filled; floating it stays (its frame is the ghost). */
function landPlace(id: number, place: (Place & { id: number }) | null) {
  if (place?.kind === "region" && place.id === id) placeWindow(id, place.rect);
  // WC1: a floating drag's end - the moves clamp the unscaled width, a pinch-zoomed frame can still end out of reach.
  reach(id);
}

/** The previewed drop made: the new tiling, a swapped-out window floating again, the tiles re-flowing ([reflow]). */
function dock(l: Landing) {
  reflow(l.page);
  setTiling(l.page, l.tiling);
  for (const o of l.out) refloat(o);
  holdAppSizes(l.tiling.ids);
  console.info(`[tiles] window ${l.id} docked: page ${l.page} ${l.tiling.layout} [${l.tiling.ids.join(",")}]`);
}

// ---- EC1: a window carried to the next page ---------------------------------------------------------------------------
//
// A window's bar let go at the screen's very left / right edge - or past the work area, over a side dock's column -
// goes to the page that way, and home with it (the old floating windows' "windows.edge", desktops.ts toEdge). E2E 194 step 38: the
// right edge never carried - a finger at the screen's edge was over the unfolded right dock, outside the work area,
// and only an edge snap (to the half) was ever made there (the left edge's "pass" was home already on page 0: it
// snapped to the half too). The zone: past the work area (over a side dock's column, from the dock's inner edge) or
// the screen's last [CARRY_PX] - a finger slid off the screen pins there. The edge snap keeps the strip inside the
// work area (WG1 drops at a.left/a.right +-4 still snap).
// No page that way: the edge snap, as before.

/** The finger this near the screen's left/right edge (CSS px), or past the work area's, carries the window that way. */
const CARRY_PX = 2;

/** The page a bar let go at [x] carries its window to, or null: not at an edge, or no page that way. */
function carryTo(x: number): number | null {
  const a = workArea();
  const side = x < a.left || x <= CARRY_PX ? -1 : x > a.right || x >= innerWidth - CARRY_PX ? 1 : 0;
  return side ? pageBeside(side) : null;
}

/** Window [id] onto page [to], floating, on top; home goes there with it. */
function carry(id: number, to: number) {
  if (tiledOn(id) != null) untile(id, "keep");
  cameHere(id, to);
  update(id, insideArea(id));
  console.info(`[windows] window ${id} carried to page ${to}`);
  toPage(to);
}

/**
 * Window [id]'s frame pulled whole inside the work area (page-local; every page rests at the same origin). E2E 197
 * step 39: a carry kept the frame where the bar was let go - past the screen's edge, its bar under the right dock - so
 * the next grab of its bar hit the dock's Chrome icon instead.
 */
function insideArea(id: number): Partial<WebWin> {
  const w = webWins.value.find((v) => v.id === id);
  if (!w) return {};
  const a = tileArea();
  const o = pageOrigin();
  const s = w.scale ?? 1;
  const [fw, fh] = [w.w * s, w.h * s];
  const x = Math.max(a.left, Math.min(w.x + o.x, a.right - fw));
  const y = Math.max(a.top, Math.min(w.y + o.y, a.bottom - fh));
  return { x: Math.round(x - o.x), y: Math.round(y - o.y) };
}

// ---- TG3a: the edge drawer - a tile parked at the screen's edge (the native split's SplitDrawer, FLOAT_PULL) ----------
//
// The user, 10-31 01:37: "There's more clues we can steal from the Android version of the grid. For example, the drawer
// stuff that we made, I think is really great." A tiled window's bar dragged so the finger is within [PARK_PX] of the
// screen's left or right edge (past the edge snap) and let go there parks it: out of the tiling (the rest close up as
// for any untile), minimised (its layer hidden, the app running: the minimise path), and a slim strip with its icon on
// that edge. A tap on the strip, or a drag from it inward, brings it back into the tiles on that side. Folded there
// are no tiles, so nothing parks.

/** The finger this near the screen's left / right edge (CSS px) parks a window dragged out of the tiles. */
const PARK_PX = 12;
/** A strip: [PARK_W] wide, [PARK_H] tall, [PARK_GAP] between strips stacked on one edge, vertically centred. */
const PARK_W = 28;
const PARK_H = 72;
const PARK_GAP = 8;

export interface Parked {
  id: number;
  page: number;
  side: "left" | "right";
}
/** The parked windows, in the order they were parked (one strip each, stacked per edge). */
export const parked = signal<Parked[]>([]);
/** A park in progress: the strip window [id] would get, previewed ([DropPreview]). */
export const parkView = signal<(Parked & { rect: Box }) | null>(null);

/** Page [page]'s strips: windows still there and still minimised (a dock tap that brought one back ends its strip). */
const parkedOn = (page: number) => parked.value.filter((p) => p.page === page && webWins.value.some((w) => w.id === p.id && w.minimised));

/** The strip rect (viewport CSS px) of the [i]th of [n] strips on [side]. */
function stripRect(side: Parked["side"], i: number, n: number): Box {
  const top = innerHeight / 2 - (n * PARK_H + (n - 1) * PARK_GAP) / 2 + i * (PARK_H + PARK_GAP);
  return { x: side === "left" ? 0 : innerWidth - PARK_W, y: Math.round(top), w: PARK_W, h: PARK_H };
}

/** The park window [id]'s bar makes with the finger at [x]: its edge and strip, or null (not at an edge). */
function parkAim(id: number, x: number) {
  const side = x <= PARK_PX ? "left" : x >= innerWidth - PARK_PX ? "right" : null;
  const w = side && webWins.value.find((v) => v.id === id);
  if (!w || !side) return null;
  const on = parkedOn(w.page).filter((p) => p.side === side && p.id !== id);
  return { id, page: w.page, side, rect: stripRect(side, on.length, on.length + 1) } as Parked & { rect: Box };
}

/** Window [p.id] parked: minimised (out of the tiles if it still is in them), a strip on its edge. */
function parkWindow(p: Parked) {
  minimise(p.id);
  parked.value = [...parked.value.filter((v) => v.id !== p.id), { id: p.id, page: p.page, side: p.side }];
  hapticConfirm();
  console.info(`[tiles] window ${p.id} parked on page ${p.page}'s ${p.side} edge`);
}

/**
 * A strip tapped (or dragged inward): its window back into the page's tiles on the side it was parked - a new full-height
 * column there when the page has a tiling, else a 2-split with the page's window (a full-screen one back in a window
 * first, as [tileApps]). The strip goes.
 */
export async function unpark(id: number) {
  const p = parked.value.find((v) => v.id === id);
  parked.value = parked.value.filter((v) => v.id !== id);
  const w = webWins.value.find((v) => v.id === id);
  if (!p || !w) return;
  update(id, { page: p.page, minimised: false });
  const l = tilings.value[p.page] && landing(p.page, id, { kind: "outer", tile: -1, side: p.side });
  if (l) return dock(l);
  for (const f of webWins.value.filter((v) => v.page === p.page && v.full && v.id !== id)) await backInWindow(f.id);
  tile(id, p.side);
  console.info(`[tiles] window ${id} unparked into page ${p.page}'s ${p.side} side`);
}

/** A parked window's strip: its icon on the shared glass; the accent outline while a finger is on it. */
function ParkStrip({ p, o }: { p: Parked; o: { x: number; y: number } }) {
  const [held, setHeld] = useState(false);
  const from = useRef<number | null>(null);
  const on = parkedOn(p.page).filter((v) => v.side === p.side);
  const r = stripRect(p.side, on.indexOf(p), on.length);
  const w = webWins.value.find((v) => v.id === p.id);
  const icon = w && iconOf(w.key);
  const style = { position: "absolute", left: `${r.x - o.x}px`, top: `${r.y - o.y}px`, width: `${r.w}px`, height: `${r.h}px`, zIndex: 1001, touchAction: "none" } as const;
  const end = (e: PointerEvent, cancelled: boolean) => {
    e.stopPropagation();
    setHeld(false);
    const x0 = from.current;
    from.current = null;
    // A tap, or a drag inward (away from its edge); a drag along the edge or outward is no ask.
    const inward = x0 == null ? 0 : (e.clientX - x0) * (p.side === "left" ? 1 : -1);
    if (!cancelled && x0 != null && (inward > SLOP || Math.abs(e.clientX - x0) <= SLOP)) void unpark(p.id);
  };
  return (
    <div
      class={`ww-park tile ${p.side}${held ? " ww-park-held" : ""}`}
      data-parked={p.id}
      style={style}
      onPointerDown={(e) => (e.stopPropagation(), capture(e), (from.current = e.clientX), setHeld(true))}
      onPointerUp={(e) => end(e, false)}
      onPointerCancel={(e) => end(e, true)}
    >
      {icon && <img class="ww-icon" src={icon} alt="" draggable={false} />}
    </div>
  );
}

// ---- tabs: windows stacked under one bar (WT1-WT3) -------------------------------------------------------------------
//
// The user, 10-31 01:30/01:31: "we should be able to like add tabs. So that I can like, group Dolphin and Chrome
// together." / "grab the title bar of Dolphin and drag it into the title bar of Chrome, and then they can share a title
// bar and they can tap between them." A stack is windows (Android or Linux alike) sharing one frame: its shown tab is a
// window like any other (moved, resized, tiled, paged, minimised as one), the others are hidden - not rendered, sent to
// the host as hidden entries of the same size ([hiddenEntry]) - and keep running. A switch hands the shown tab's frame,
// tile and z place to the new one ([showTab]). Held in a signal beside [tilings], with the same lifetime.

export interface Stack {
  /** Its windows, in tab order (2 or more: a stack of one is no stack). */
  ids: number[];
  /** The shown tab. */
  active: number;
}
export const stacks = signal<Stack[]>([]);
/** A drag's tab drop in progress: window [id] (with its stack) onto [target]'s bar, at tab index [at] (-1: the end). */
export const tabView = signal<{ id: number; target: number; at: number } | null>(null);
const tabKey = (v: { target: number; at: number } | null | undefined) => (v ? `tab:${v.target}:${v.at}` : "");

export const stackOf = (id: number) => stacks.value.find((s) => s.ids.includes(id));
/** Window [id] is a stack's hidden tab (not shown, running). */
export const hiddenTab = (id: number) => {
  const s = stackOf(id);
  return !!s && s.active !== id;
};
const setStacks = (next: Stack[]) => (stacks.value = next.filter((s) => s.ids.length >= 2));

/** Tab [id] shown: it takes the shown tab's frame, tile and place in the z order; that one is hidden (running). */
export function showTab(id: number) {
  const s = stackOf(id);
  if (!s || s.active === id) return;
  const from = webWins.value.find((w) => w.id === s.active);
  const me = webWins.value.find((w) => w.id === id);
  stacks.value = stacks.value.map((v) => (v === s ? { ...v, active: id } : v));
  if (!from || !me) return;
  const rest = webWins.value.filter((w) => w.id !== id);
  rest.splice(rest.indexOf(from) + 1, 0, me);
  webWins.value = rest;
  const p = tiledOn(from.id);
  if (p != null) tilings.value = { ...tilings.value, [p]: { ...tilings.value[p], ids: tilings.value[p].ids.map((v) => (v === from.id ? id : v)) } };
  if (tileMenu.value === from.id) tileMenu.value = null;
  const { page, x, y, w, h, scale, restore, untiled, minimised } = from;
  update(id, { page, x, y, w, h, scale, restore, untiled, minimised });
}

/** Window [id] out of its stack (closed, undocked): shown, its neighbour takes its place first. */
function leaveStack(id: number) {
  const s = stackOf(id);
  if (!s) return;
  const i = s.ids.indexOf(id);
  if (s.active === id) showTab(s.ids[i + 1] ?? s.ids[i - 1]);
  setStacks(stacks.value.map((v) => (v.ids.includes(id) ? { ...v, ids: v.ids.filter((t) => t !== id) } : v)));
}

/** The previewed tab drop made: window [id] (its whole stack, if it has one) into [target]'s tabs at [at], shown. */
function joinStack(t: { id: number; target: number; at: number }) {
  const moving = stackOf(t.id)?.ids ?? [t.id];
  const into = stackOf(t.target);
  const base = (into?.ids ?? [t.target]).filter((v) => !moving.includes(v));
  const at = t.at < 0 ? base.length : Math.min(t.at, base.length);
  const ids = [...base.slice(0, at), ...moving, ...base.slice(at)];
  setStacks([...stacks.value.filter((v) => v !== into && !v.ids.includes(t.id)), { ids, active: into?.active ?? t.target }]);
  showTab(t.id);
  hapticConfirm();
  console.info(`[tabs] window ${t.id} joined ${t.target}: [${ids.join(",")}]`);
}

/** Tab [id] dragged out of its stack's bar: a floating window of the stack's size, shown, on top (the drag goes on). */
function undock(id: number) {
  const s = stackOf(id);
  const from = s && webWins.value.find((w) => w.id === s.active);
  if (!from) return;
  const size = from.restore ?? from;
  leaveStack(id);
  update(id, { page: from.page, w: size.w, h: size.h, scale: from.scale, restore: undefined, untiled: undefined, minimised: false });
  reach(id);
  raise(id);
  hapticTick();
}

/** Tab [id] dragged along its bar to [x]: its place among the others' tabs (a tick as it changes). */
function reorder(id: number, shown: number, x: number) {
  const s = stackOf(id);
  if (!s) return;
  const els = [...document.querySelectorAll<HTMLElement>(`.webwindow[data-wwid="${shown}"] .ww-tab[data-tab]`)].filter((e) => Number(e.dataset.tab) !== id);
  const others = els.map((e) => Number(e.dataset.tab));
  const at = insertAt(els.map((e) => boxOfRect(e.getBoundingClientRect())), x);
  const ids = [...others.slice(0, at), id, ...others.slice(at)];
  if (ids.join() === s.ids.join()) return;
  stacks.value = stacks.value.map((v) => (v === s ? { ...v, ids } : v));
  hapticTick();
}

const boxOfRect = (r: DOMRect): Box => ({ x: r.left, y: r.top, w: r.width, h: r.height });

/** The other windows on [id]'s page (bottom first): their frames, bars and tabs, viewport px ([tabAt]). */
function barsUnder(id: number): Bar[] {
  const own = document.querySelector<HTMLElement>(`.webwindow[data-wwid="${id}"]`);
  const out: Bar[] = [];
  for (const el of own?.parentElement?.querySelectorAll<HTMLElement>(":scope > .webwindow[data-wwid]") ?? []) {
    const wid = Number(el.dataset.wwid);
    if (wid === id) continue;
    const bar = el.querySelector(".webwindow-title");
    const tabs = [...el.querySelectorAll(".ww-tab[data-tab]")];
    const list = tabs.length ? tabs : [...el.querySelectorAll(".ww-title-label")];
    const max = !!webWins.value.find((w) => w.id === wid)?.restore;
    out.push({ id: wid, frame: boxOfRect(el.getBoundingClientRect()), bar: bar ? boxOfRect(bar.getBoundingClientRect()) : undefined, tabs: list.map((t) => boxOfRect(t.getBoundingClientRect())), max });
  }
  return out;
}

/** How long the windows glide to their new tiles after a drop ("ww-reflow" in shell.css: the same time). */
const REFLOW_MS = 220;
/** The page whose windows are re-flowing (their frames transition), or null. */
const reflowing = signal<number | null>(null);
let reflowTimer = 0;
function reflow(page: number) {
  reflowing.value = page;
  clearTimeout(reflowTimer);
  reflowTimer = window.setTimeout(() => {
    reflowing.value = null;
    for (const id of held.splice(0)) resizing.delete(id);
    resendGeometry();
  }, REFLOW_MS);
}

/**
 * RS1 for the glide: each app relayouts ONCE, to its final tile (paced as a resize drag, never re-paced while the frame
 * moves), not on every frame of the transition; the end sends the bodies' own sizes.
 */
const held: number[] = [];
function holdAppSizes(ids: (number | null)[]) {
  for (const w of webWins.value) {
    if (!ids.includes(w.id) || resizing.has(w.id)) continue;
    resizing.set(w.id, { cw: w.w, ch: w.h - (w.ownFrame ? 0 : TITLE), frame: 0, last: Infinity, lastAt: Infinity, steps: 0, reqs: 0 });
    held.push(w.id);
  }
  if (held.length) kick();
}

/** The drop's preview: the tile the window would take, translucent; it glides between zones. */
export function DropPreview({ d, o }: { d: { rect: Box; zone?: Zone; slot?: Slot; kind?: Place["kind"] }; o: { x: number; y: number } }) {
  const r = d.rect;
  // A dragged window's floating ghost is its own frame: under the windows, never over the window it previews.
  const style = { left: `${r.x - o.x}px`, top: `${r.y - o.y}px`, width: `${r.w}px`, height: `${r.h}px`, zIndex: d.kind === "float" ? 0 : 999 };
  return (
    <div class={`ww-drop ${d.zone?.kind ?? d.kind ?? "snap"}`} data-zone={d.zone ? dropKey(d.zone) : d.kind ? `place:${d.kind}` : `snap:${d.slot}`} style={style}>
      {d.zone?.kind === "swap" && <span class="ww-drop-label tile">Swap</span>}
    </div>
  );
}

/**
 * TG2: a divider goes anywhere across the area - only a tile's minimum size ([MIN_TILE], CSS px along the divider's
 * axis) limits it, with a light pull to the half (within [HALF_PULL] px). Pushed past that minimum to within
 * [DROP_PX] of the edge, the squeezed side goes to the dock.
 */
export const MIN_TILE = { x: 160, y: 96 };
const HALF_PULL = 12;
export const DROP_PX = 32;
/** The divider's ratio of [span] px let go at [r]: a tile at least [MIN_TILE] each side, pulled to the half. */
export function dividerRatio(r: number, span: number, axis: "x" | "y"): number {
  const min = Math.min(0.5, MIN_TILE[axis] / span);
  const near = Math.abs(r - 0.5) * span < HALF_PULL ? 0.5 : r;
  return Math.min(1 - min, Math.max(min, near));
}

/**
 * A divider drag ended ([DividerEl]): "<page>:<axis>" at [ratio] (already snapped), or [drop]: the windows squeezed to an
 * edge. Those go to the dock (minimised, alive: a tap on their dock icon brings them back floating), the rest close
 * up. Not closed (the app's state would go) and not floated on top (it would cover the tile the user just widened);
 * the user asked the same of Android's split, 2026-10-29: dragging it to the edge should tuck it away, not close it.
 */
function divided(m: { key: string; ratio: number; drop?: number[] }) {
  const [p, which] = m.key.split(":");
  const page = Number(p);
  const t = tilings.value[page];
  if (!t) return;
  if (m.drop?.length) {
    for (const id of m.drop) untile(id, "minimise");
    return;
  }
  setTiling(page, which === "x" || which === "rx" ? { ...t, rx: m.ratio } : { ...t, ry: m.ratio });
}

// ---- WX1: swapping sides (the user, 10-31 15:47-15:52: "a swap icon ... so that I can like swap side", "If I click the
// separator here, it should swap the windows") - a tap on a divider, or the ⇄ hint on a snapped window's inner edge.

/** A split of one window against two flips its layout (one big left | two right <-> two left | one big right). */
const MIRROR: Partial<Record<Layout, Layout>> = { "3": "3r", "3r": "3", "3t": "3b", "3b": "3t" };
type Sides = Pick<Divider, "ratio" | "before" | "after">;

/**
 * [t] with divider [d]'s two sides traded: as many windows each side, pairwise in slot order; one against two, the
 * layout mirrored. Each side keeps its size (the ratio flips), so every window keeps its own tile's size and state.
 */
export function swappedTiling(t: Tiling, d: Sides): Tiling {
  const slot = (ids: number[]) => ids.map((id) => t.ids.indexOf(id));
  const [a, b] = [slot(d.before), slot(d.after)];
  const flip = { ...t, [d.ratio]: 1 - t[d.ratio] };
  if (a.length === b.length) {
    const ids = [...t.ids];
    a.forEach((s, i) => ([ids[s], ids[b[i]]] = [t.ids[b[i]], t.ids[s]]));
    return { ...flip, ids };
  }
  const ids = [...b, ...a].map((s) => t.ids[s]);
  return { ...flip, layout: MIRROR[t.layout] ?? t.layout, ids };
}

/** Divider [d] of [page]'s tiling tapped: its sides swap, gliding there ([reflow]); the host gets the frames as usual. */
export function swapAt(page: number, d: Sides) {
  const t = tilings.value[page];
  if (!t) return;
  const next = swappedTiling(t, d);
  reflow(page);
  setTiling(page, next);
  holdAppSizes(next.ids);
  console.info(`[tiles] page ${page}: divider ${d.ratio} tapped, swapped -> ${next.layout} [${next.ids.join(",")}]`);
}

type Edge4 = "e" | "w" | "s" | "n";
const halfEdge = (layout: "2h" | "2v", i: number): Edge4 => (layout === "2h" ? (i === 0 ? "e" : "w") : i === 0 ? "s" : "n");

/** Which inner edge of window [w] the ⇄ hint sits on ("e": a left half's right edge...), or null: not a snapped half. */
export function swapEdge(w: WebWin): Edge4 | null {
  const page = tiledOn(w.id);
  const t = page != null ? tilings.value[page] : null;
  if (t) return t.layout === "2h" || t.layout === "2v" ? halfEdge(t.layout, t.ids.indexOf(w.id)) : null;
  const half = aloneHalf(w);
  return half ? halfEdge(half.layout, half.i) : null;
}

/** A lone window snapped to a half (SC1: no tiling of one): which, by its frame on the half's rect. */
function aloneHalf(w: WebWin): { layout: "2h" | "2v"; i: number } | null {
  if (w.restore || w.minimised || w.full || (w.scale ?? 1) !== 1) return null;
  const { origin: o, area: a } = renderLayout();
  const on = (r: Box) => [r.x - o.x - w.x, r.y - o.y - w.y, r.w - w.w, r.h - w.h].every((v) => Math.abs(v) <= 2);
  for (const layout of ["2h", "2v"] as const) {
    const i = tileRects({ layout, ids: [], rx: 0.5, ry: 0.5 }, a).findIndex(on);
    if (i >= 0) return { layout, i };
  }
  return null;
}

/** The ⇄ hint tapped on window [id]: its split's two sides swap; a lone snapped half moves to the empty other half. */
export function swapWindow(id: number) {
  const page = tiledOn(id);
  const t = page != null ? tilings.value[page] : null;
  if (page != null && t) return swapAt(page, { ratio: t.layout === "2v" ? "ry" : "rx", before: [t.ids[0]!], after: [t.ids[1]!] });
  const w = webWins.value.find((v) => v.id === id);
  const half = w && aloneHalf(w);
  if (!w || !half) return;
  reflow(w.page);
  snapAlone(id, half.layout, 1 - half.i);
  console.info(`[tiles] window ${id} swapped to the other ${half.layout} half`);
}

/** WX1: a press let go within [TAP_PX] of where it went down and inside [TAP_MS] is a tap (a swap), not a drag. */
const TAP_PX = 6;
const TAP_MS = 300;
const isTap = (p: { x: number; y: number; at: number }, e: PointerEvent) => Math.hypot(e.clientX - p.x, e.clientY - p.y) < TAP_PX && e.timeStamp - p.at < TAP_MS;

/**
 * A divider between tiles: a DOM handle in its page (it moves with a page swipe, home's swipes leave it alone). Its drag
 * follows the finger; let go, the split snaps to a third, a half or two thirds - or, within [DROP_SHARE] of an edge,
 * the squeezed side's windows go to the dock (see "webwindows.divider" above, the same rules). A tap swaps its sides.
 */
function DividerEl({ page, d, o }: { page: number; d: Divider; o: { x: number; y: number } }) {
  const [shift, setShift] = useState(0);
  const start = useRef<number | null>(null);
  const press = useRef({ x: 0, y: 0, at: 0 });
  const vertical = d.axis === "x";
  const style = {
    position: "absolute",
    left: `${(vertical ? d.pos - TILE_GAP / 2 + shift : d.from) - o.x}px`,
    top: `${(vertical ? d.from : d.pos - TILE_GAP / 2 + shift) - o.y}px`,
    width: `${vertical ? TILE_GAP : d.len}px`,
    height: `${vertical ? d.len : TILE_GAP}px`,
    zIndex: 1000,
    touchAction: "none",
  } as const;
  const at = (e: PointerEvent) => (vertical ? e.clientX : e.clientY);
  const end = (e: PointerEvent, cancelled: boolean) => {
    if (start.current == null) return;
    e.stopPropagation();
    if (!cancelled && isTap(press.current, e)) {
      start.current = null;
      setShift(0);
      return swapAt(page, d);
    }
    const span = d.hi - d.lo;
    const p = d.pos + at(e) - start.current - d.lo;
    const r = p / span;
    start.current = null;
    setShift(0);
    if (cancelled) return;
    const drop = p < DROP_PX ? d.before : p > span - DROP_PX ? d.after : [];
    const ratio = dividerRatio(r, span, d.axis);
    divided({ key: `${page}:${d.ratio}`, ratio, drop });
    console.info(`[tiles] divider ${page}:${d.axis} let go at ${r.toFixed(2)} -> ${drop.length ? `windows ${drop} to the dock` : `at ${ratio.toFixed(2)}`}`);
  };
  return (
    <div
      class="webwindow ww-divider"
      data-div={`${page}:${d.ratio}`}
      // The split's axis, not its ratio's name: "3"'s right column splits top / bottom on "ry", "3c"'s on "ry" too but
      // left | right - the pill's orientation follows this (shell.css; 10-31 15:10 an upright pill over Discord's bar).
      data-axis={d.axis}
      style={style}
      onPointerDown={(e) => {
        e.stopPropagation();
        capture(e);
        start.current = at(e);
        press.current = { x: e.clientX, y: e.clientY, at: e.timeStamp };
      }}
      onPointerMove={(e) => {
        if (start.current == null) return;
        e.stopPropagation();
        // To the very edge (TG2): past the minimum tile it shows the drop to the dock.
        const lo = d.lo + TILE_GAP - d.pos;
        const hi = d.hi - TILE_GAP - d.pos;
        setShift(Math.min(hi, Math.max(lo, at(e) - start.current)));
      }}
      onPointerUp={(e) => end(e, false)}
      onPointerCancel={(e) => end(e, true)}
    />
  );
}

// ---- geometry to the host (docs/WEB_WINDOWS.md "Element model") ----------------------------------------------------------
//
// Each frame while there are windows, every window's BODY element is measured as it shows: its rect after every
// transform (a page swipe, the screens' slide to PowOS AI, the drawer's zoom, the window's own scale), the part its
// ancestors' clips and the screen let show, its visibility (off page, under a full-screen overlay, faded out) and its
// DOM order. The host puts the app's layer exactly there, on the draw that shows this frame (FrameSync), so the layer
// and the page's pixels can't be a frame apart - mid-swipe too.

const px = (v: number) => (Math.round(v * 100) / 100).toString();
let lastGeometry = "";
/** The native port was up once: a later port is a reconnect (plan 2.4: sync). */
let nativeSeen = false;
let raf = 0;

/** Overlays that cover all of home: a window under one is hidden (its layer, not only its pixels). */
const OVERLAYS = ".folder-view.open";

type Clip = [number, number, number, number];

/** [clip] narrowed to [q] along x and/or y. */
function narrow(clip: Clip, q: DOMRect, x: boolean, y: boolean) {
  if (x) (clip[0] = Math.max(clip[0], q.left), (clip[2] = Math.min(clip[2], q.right)));
  if (y) (clip[1] = Math.max(clip[1], q.top), (clip[3] = Math.min(clip[3], q.bottom)));
}

/** An ancestor as [shown] reads it: its clip box and axes (null: it clips nothing), its opacity (0: hidden). */
interface Ancestor {
  box: DOMRect | null;
  x: boolean;
  y: boolean;
  alpha: number;
}
/** RS5: one [geometry]'s ancestors, read once for all its windows (they share the page, the track, home ...). */
let ancestorsSeen: Map<HTMLElement, Ancestor> | null = null;

/**
 * A page's clip, upward to the screen's top as its CSS clip-path: the window of an app that hides the status bar starts
 * there ([maxArea]); cut at the page's own top, a full-screen video kept a black strip where the bar was (12-26).
 */
function pageClip(page: HTMLElement): DOMRect {
  const r = page.getBoundingClientRect();
  const top = Math.min(0, r.top);
  return new DOMRect(r.left, top, r.width, r.bottom - top);
}

function readAncestor(a: HTMLElement): Ancestor {
  const cs = getComputedStyle(a);
  // Its own page's area always clips it (PS2), whatever the page's overflow.
  const page = a.classList.contains("page");
  const x = page || cs.overflowX !== "visible";
  const y = page || cs.overflowY !== "visible";
  const box = page ? pageClip(a) : x || y ? a.getBoundingClientRect() : null;
  return { box, x, y, alpha: cs.visibility === "hidden" || cs.display === "none" ? 0 : parseFloat(cs.opacity) || 0 };
}

/** One ancestor's share of [shown]: its opacity (0: hidden), and its clip into [clip]. */
function ancestor(a: HTMLElement, clip: Clip): number {
  let v = ancestorsSeen?.get(a);
  if (!v) (v = readAncestor(a)), ancestorsSeen?.set(a, v);
  if (v.box) narrow(clip, v.box, v.x, v.y);
  return v.alpha;
}

/** What of [el] its clipping ancestors and the screen let show (viewport CSS px, l t r b), and its ancestors' opacity. */
function shown(el: HTMLElement): { clip: Clip; alpha: number } {
  const r = el.getBoundingClientRect();
  const clip: Clip = [Math.max(0, r.left), Math.max(0, r.top), Math.min(innerWidth, r.right), Math.min(innerHeight, r.bottom)];
  let alpha = 1;
  for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) alpha *= ancestor(a, clip);
  return { clip, alpha };
}

/** The entry's <titleEnd> <controls>: no bar shares the status bar's row any more ([maxArea]); the words stay for the host's parser. */
const NO_MERGE = "-1 -1";

/**
 * One window's entry, or null (its page isn't in the DOM): "<id> <frame x y w h> <body x y w h> <clip l t r b>
 * <radius> <visible> <alpha> <scale> <maximised> <titleEnd> <controls> <resizing> <app w> <app h> <fill>", viewport
 * CSS px after transforms ([sizeOf]: the app's paced size during a resize drag, unscaled; [fillOf]: the theme surface).
 */
export function entry(w: WebWin): string | null {
  const el = document.querySelector<HTMLElement>(`.webwindow[data-wwid="${w.id}"]`);
  const body = el?.querySelector<HTMLElement>(".webwindow-body");
  if (!el || !body) return null;
  const f = el.getBoundingClientRect();
  const b = body.getBoundingClientRect();
  const scale = body.offsetWidth ? b.width / body.offsetWidth : 1;
  const { clip, alpha } = shown(body);
  const visible = !document.querySelector(OVERLAYS) && alpha > 0.01 && clip[2] > clip[0] && clip[3] > clip[1];
  const rects = [f.left, f.top, f.width, f.height, b.left, b.top, b.width, b.height, ...clip].map(px);
  return [w.id, ...rects, RADIUS * scale, visible ? 1 : 0, px(alpha), px(scale), maximisedWord(w), NO_MERGE, sizeOf(w, body), fillOf()].join(" ");
}

/**
 * The entry's <maximised>: 0, 1, or (TB1) 2/3 - auto-hidden header, hidden/revealed, on the front window: the host hides
 * home's status bar so the app has the whole screen (AOSP's full immersive desktop task), a swipe shows it for a moment.
 */
function maximisedWord(w: WebWin): number {
  if (!w.restore) return 0;
  if (!barAutoHidden(w) || frontWindow()?.id !== w.id) return 1;
  return barReveal.peek() === w.id ? 3 : 2;
}

/**
 * TB1 (docs/WEB_WINDOWS.md "Title bar: native parity"): window [w]'s bar auto-hides - its app is immersive while the
 * window fills the work area (maximised, not tiled), as AOSP's desktop header in full immersive. A floating or tiled
 * window is maximised when its app goes immersive (FS1, [immersiveChanged]); one the user drags back out keeps its bar.
 */
export function barAutoHidden(w: WebWin): boolean {
  return !!w.immersive && !!w.restore && !w.ownFrame && tiledOn(w.id) == null;
}

/** TB2: the full-screen Linux window whose bar a pull from the top slid in (the host's "webwindows.reveal"), or null. */
export const fullReveal = signal<number | null>(null);

// A slid-in bar stays while its tile menu is open on it.
revealKept.now = (id) => tileMenu.peek() === id;

// ---- RS1/RS2: a resize drag paces the app's relayouts --------------------------------------------------------------
// The frame (and the layer's crop) follows the finger every frame; the app's own size - what the host resizes its
// display / KWin window to, each one a relayout and a new buffer - only every [RELAYOUT_FRAMES] frames and at least
// [RELAYOUT_MS] apart, newest size wins. Until it draws at it, the host shows the app's last buffer anchored top left,
// clipped to the body, over the theme's surface (never stretched). The press ends: the body's size, once (the final).
// Before (10-30, the user: "it's just lagging after, eventually it's catching up"): one VD resize per step, queued.

/** RS1: at least this many page frames, and ms, between two of the app's relayouts while an edge is dragged. */
const RELAYOUT_FRAMES = 3;
const RELAYOUT_MS = 40;

/** A resize drag in progress, by window id: the app's paced size (body CSS px, unscaled), its counts for the log. */
interface Resizing {
  cw: number;
  ch: number;
  frame: number;
  last: number;
  lastAt: number;
  steps: number;
  reqs: number;
}
const resizing = new Map<number, Resizing>();

/** A resize grab on window [id] began: its app's size paced from now ([pace]) until [resizeEnd]. */
function resizeStart(id: number) {
  unslice(id, webWins.peek().find((v) => v.id === id)); // SH1: never a slice left from an earlier drag
  if (!resizing.has(id)) holdLayout(true);
  resizing.set(id, { cw: -1, ch: -1, frame: 0, last: -Infinity, lastAt: -Infinity, steps: 0, reqs: 0 });
  barHold(id);
  liftStart(id);
  kick();
}

/** The grab ended: the next "w.f" has the body's size as the app's (the final relayout); the counts kept for the gate. */
function resizeEnd(id: number) {
  const r = resizing.get(id);
  if (!r) return;
  resizing.delete(id);
  holdLayout(false);
  barFree(id);
  clearTimeout(labelTimer); // the commit's render writes the final size
  unslice(id, webWins.peek().find((v) => v.id === id));
  // RS5c: the live frame committed (a new WebWin: the window's one render with it).
  if (liveSized.delete(id)) update(id, {});
  reach(id);
  liftEnd(id);
  ownSizeNow(id);
  lastResize = { id, steps: r.steps, reqs: r.reqs };
  resendGeometry();
}
let lastResize: { id: number; steps: number; reqs: number } | null = null;

/**
 * Drags let go whose [resizeEnd] comes [END_FRAMES] page frames later, by window id. It puts the whole shadow, the
 * bar and the frame's own ring back, ~25 new tiles in one frame: with the finger's last move in that same frame, the
 * window reached its final place 50-70 ms late (the phone, 12-27: each outward edge drag's last stall). The last move
 * shows first now, and the rest is made while nothing moves.
 */
const ending = new Map<number, number>();
const END_FRAMES = 2;
/** The page may draw no frame (the screen off): the end at the latest after this long (ms). */
const END_MS = 100;

/** The finger let go of window [id]'s resize: [settle]d once its last move has been drawn. */
function resizeLetGo(id: number) {
  if (!resizing.has(id) || ending.has(id)) return;
  let left = END_FRAMES;
  const tick = () => {
    if (!ending.has(id)) return;
    if (--left > 0) return void requestAnimationFrame(tick);
    settle(id);
  };
  ending.set(id, window.setTimeout(() => settle(id), END_MS));
  requestAnimationFrame(tick);
}

/** Window [id]'s drag ends now, if it was let go: its time is up, or it is grabbed again. */
function settle(id: number) {
  if (!ending.has(id)) return;
  clearTimeout(ending.get(id));
  ending.delete(id);
  if (resizeView.peek()?.id === id) resizeView.value = null;
  resizeEnd(id);
}

// ---- LH1: a resize drag's window lifted over home's surface: no hole in the page follows it -------------------------
// The phone's resize traces (11-11, ww-resize-1111-00*): every move rewrote the CSS masks that cut the dragged window's
// hole - `.page-under`'s mask layer and each lower window's frame (its own content, 360 paints at 16% of the page over
// 2x60 moves) repainted and re-rastered per move, home's DrawFrame p90 12-15 ms against the 8.3 ms budget. A CSS mask
// can't follow by transform. So for the drag the window's app layer goes ABOVE home's buffer (the host:
// WebWindows.lift), where nothing of the page needs a hole, and its hole leaves the masks once; the drag's end writes
// the exact masks once and the layer goes back under home. The page frame and the host's layer move together
// (FrameSync), and each switch keeps a [LIFT_FRAMES] overlap where BOTH are true (lifted with its hole still cut: the
// same pixels), so a geometry the host applies a frame late never shows the page over the app.
// Only the top window of its page lifts (one under another would cover it); while lifted its bar is drawn solid (no
// hole under its glass) and the live size label sits in the bar (shell.css LH1: DOM over the body is under the app).

/**
 * Page frames each lift switch overlaps (the hole kept after the lift, the lift kept after the hole is back).
 * HACK: a frame count, not a confirmation - FrameSync applies a "w.f" on the draw of its page frame, but a late
 * page can put it a frame or two off. Real fix: the host acks the page frame its lift
 * landed on ("webwindows.lifted <id> <frame>"), and the hole switches on that.
 */
const LIFT_FRAMES = 3;
/**
 * "up": lifted, hole still cut; "lifted": the hole leaves the masks; "down": it comes back, still lifted
 * ([LIFT_FRAMES] ticks more). [free]: the first so many masks of the page ([underWindows]' is 0, [cutAll]'s follow)
 * are without it: one mask a page frame, not all at once - each is 3-4 tiles, and together with the drag's other new
 * layers they were ~45 tiles in one frame, a 70-90 ms stall at the press and one at the release (the phone, 12-27).
 * While lifted a hole shows nothing the window doesn't cover, bar the strip it has left in those few frames.
 */
type Lift = { phase: "up" | "lifted" | "down"; frames: number; page: number; hole: Box; free: number };
const lifts = new Map<number, Lift>();
/** [w]'s hole is cut from the page's mask number [k] (every window's but a lifted one's, see [Lift]). */
const holed = (w: WebWin, k: number) => k >= (lifts.get(w.id)?.free ?? 0);
/** How many masks page [page]'s top window's hole is cut from: the page's own, and each lower window's and its shadow's. */
const masksUnder = (page: number) => 1 + 2 * Math.max(0, windowsHere(page).length - 1);

/**
 * [w]'s hole in the page's masks: its frame's box. Until each mask is without it, it stays the one at the press: each
 * move of those [LIFT_FRAMES] rewrote every mask under it, ~50 tiles in the drag's first frames (the phone 12-27: each
 * drag began with a 50-90 ms hitch), to be dropped whole right after.
 */
const holeOf = (w: WebWin): Box => {
  const l = lifts.get(w.id);
  return l && l.phase !== "down" ? l.hole : frameBox(w);
};

/** Window [id] if a drag of it may lift it: the top window on its page, floating (not maximised, quick). */
function liftable(id: number): WebWin | undefined {
  const w = webWins.peek().find((v) => v.id === id);
  if (!w || w.restore || w.quick || w.full) return undefined;
  return windowsHere(w.page).at(-1)?.id === id ? w : undefined;
}

/** Window [id]'s drag began: lifted when it can be ([liftable]). [hole]: its frame at the press. */
function liftStart(id: number, hole?: Box) {
  const w = liftable(id);
  const l = lifts.get(id);
  if (!w || (l && l.phase !== "down")) return;
  // Grabbed again while it lands: still over home's surface, so its holes leave from where that got to.
  if (l) return void Object.assign(l, { phase: "lifted", hole: hole ?? frameBox(w) });
  lifts.set(id, { phase: "up", frames: LIFT_FRAMES, page: w.page, hole: hole ?? frameBox(w), free: 0 });
}

/** The drag ended: the exact hole back, a mask a page frame from the next on, then the lift dropped ([liftTick]). */
function liftEnd(id: number) {
  const l = lifts.get(id);
  if (!l || l.phase === "down") return;
  if (l.phase === "up") return void (lifts.delete(id), recut(id, l.page));
  l.phase = "down";
  l.frames = LIFT_FRAMES;
}

/** Lift [l] of window [id]: one more mask without its hole (lifted), or with it again (down). false: none left to do. */
function liftStep(id: number, l: Lift): boolean {
  if (l.phase === "up" || (l.phase === "lifted" ? l.free >= masksUnder(l.page) : l.free === 0)) return false;
  l.free += l.phase === "lifted" ? 1 : -1;
  recut(id, l.page);
  return true;
}

/** Once per page frame, before the geometry goes out: each lift's next phase when its overlap ran out. */
function liftTick() {
  for (const [id, l] of lifts) {
    if (l.phase !== "down" && !resizing.has(id) && !dragged.has(id)) {
      liftEnd(id);
      continue;
    }
    if (liftStep(id, l) || --l.frames > 0) continue;
    if (l.phase === "up") (l.phase = "lifted"), liftStep(id, l);
    else if (l.phase === "down") lifts.delete(id), resendGeometry();
  }
}

// ---- LH1 for a bar drag: a moved window's hole follows it just the same (12-25 on the phone, a Kate window over two
// others: 33-43 of ~78 frames missed a move, 17-25 alone; a resize, lifted, 11-16): so it is lifted too.

/** Windows whose bar drag is moving them (a finger past the slop, until it lets go), and if it holds the page's layout. */
const dragged = new Map<number, boolean>();

/**
 * Window [id]'s bar drag moved it to (x, y): what it aims at ([aim]), and lifted while nothing of the page belongs over
 * it. [was]: how it stood at the press - one dragged out of the tiles or a maximised frame can bring the dock back under
 * the finger, so that drag holds no layout ([holdLayout]).
 */
function dragMoved(id: number, x: number, y: number, was: { tiled: boolean; max?: boolean }) {
  if (!dragged.has(id)) {
    const hold = !was.tiled && !was.max;
    dragged.set(id, hold);
    if (hold) holdLayout(true);
    kick();
  }
  const from = webWins.peek().find((v) => v.id === id);
  const hole = from && frameBox(from);
  aim(id, x, y, !was.tiled);
  const w = webWins.peek().find((v) => v.id === id);
  if (w && !pageOver(w)) liftStart(id, hole);
  else liftEnd(id);
}

/** Something of the page belongs over window [w]: home's foot or a side dock (past the work area), or a ghost it hides. */
function pageOver(w: WebWin): boolean {
  const o = pageOrigin();
  const b = frameBox(w);
  const f = { x: b.x + o.x, y: b.y + o.y, w: b.w, h: b.h };
  const a = workArea();
  if (f.x < a.left || f.x + f.w > a.right || f.y + f.h > a.bottom) return true;
  const g = ghostRect();
  return !!g && within(g, f);
}
const within = (a: Box, b: Box) => a.x >= b.x && a.y >= b.y && a.x + a.w <= b.x + b.w && a.y + a.h <= b.y + b.h;
/** The drop's ghost on the page, or null (none, or a floating one: the window's own frame). */
function ghostRect(): Box | null {
  const place = placeView.peek();
  const on = dropView.peek() ?? snapView.peek() ?? parkView.peek() ?? (place?.kind === "region" ? place : null);
  return on?.rect ?? null;
}

/** Windows closed under the finger: no pointer event ends their drag (their bar is gone). Before a tick measures. */
function dropGone() {
  for (const [id, held] of dragged) {
    if (webWins.peek().some((w) => w.id === id)) continue;
    dragged.delete(id);
    if (held) holdLayout(false);
  }
}

/** The bar drag of [id] is over (let go, cancelled, a second finger): its exact hole again, before what the drop does. */
function dragOver(id: number) {
  const held = dragged.get(id);
  if (held === undefined) return;
  dragged.delete(id);
  if (held) holdLayout(false);
  liftEnd(id);
  resendGeometry();
}

/** Page [page]'s masks written again for window [id]'s lift (its hole out or back), its frame marked lifted or not. */
function recut(id: number, page: number) {
  const frame = document.querySelector<HTMLElement>(`.webwindow[data-wwid="${id}"]`);
  if (frame) frame.toggleAttribute("data-lifted", !!lifts.get(id)?.free);
  const box = frame?.closest<HTMLElement>(".page-windows") ?? null;
  cutAll(box, windowsHere(page));
  const under = box?.closest(".page")?.querySelector<HTMLElement>(":scope > .page-under");
  if (under) writeMask(under, underWindows(page));
}

/** Once per page frame, before measuring: window [id]'s app size moves to its body's when its pace allows. */
function pace(id: number, r: Resizing, now: number) {
  r.frame++;
  const body = document.querySelector<HTMLElement>(`.webwindow[data-wwid="${id}"] .webwindow-body`);
  if (!body) return;
  const [w, h] = [body.offsetWidth, body.offsetHeight];
  if (w === r.cw && h === r.ch) return;
  if (r.frame - r.last < RELAYOUT_FRAMES || now - r.lastAt < RELAYOUT_MS) return;
  (r.cw = w), (r.ch = h), (r.last = r.frame), (r.lastAt = now), r.reqs++;
}

/**
 * "<resizing> <app w> <app h>": the app's size in CSS px - a paced drag's, else the body's layout size. Always the
 * layout size, never one measured after transforms: the host rounds it to device px ONCE (x dpr), so a page zoom, a
 * swipe or a rounded scale can't move the app's display by a pixel each frame (10-30: "After I rescaled YouTube it's
 * like flickering" - the size came from the transformed rect / a 2-decimal scale, a resize per frame).
 */
function sizeOf(w: WebWin, body: HTMLElement): string {
  const r = resizing.get(w.id);
  // LH1: 2 = resizing and lifted over home's surface, 3 = lifted only (the drag's end, until its exact hole is drawn).
  const up = lifts.has(w.id);
  if (r && r.cw > 0) return `${up ? 2 : 1} ${r.cw} ${r.ch}`;
  const [lw, lh] = layoutSize(body);
  return `${up ? 3 : 0} ${px(lw)} ${px(lh)}`;
}

/**
 * [body]'s layout size in CSS px, unrounded and untransformed (its computed width/height plus its padding and border
 * for a content-box): offsetWidth/offsetHeight round to whole CSS px, and x dpr that missed the screen - a full-screen
 * game's window settled at 2268x2439 on the 2268x2440 screen (bf-pacing 11-08 02:19), so Xwayland couldn't flip it.
 */
function layoutSize(body: HTMLElement): [number, number] {
  const cs = getComputedStyle(body);
  let w = parseFloat(cs.width);
  let h = parseFloat(cs.height);
  if (!(w >= 0) || !(h >= 0)) return [body.offsetWidth, body.offsetHeight];
  if (cs.boxSizing !== "border-box") {
    const n = (k: string) => parseFloat(cs.getPropertyValue(k)) || 0;
    w += n("padding-left") + n("padding-right") + n("border-left-width") + n("border-right-width");
    h += n("padding-top") + n("padding-bottom") + n("border-top-width") + n("border-bottom-width");
  }
  return [w, h];
}

/** The theme's surface as "rrggbb" (the host's fill under a resized app's last buffer), cached by its token's value. */
let fillKey = "";
let fillHex = "000000";
function fillOf(): string {
  const v = rootTokens().surface;
  if (v === fillKey) return fillHex;
  fillKey = v;
  const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
  if (!ctx || !v) return fillHex;
  ctx.fillStyle = v;
  ctx.fillRect(0, 0, 1, 1);
  const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
  fillHex = [r, g, b].map((c) => c.toString(16).padStart(2, "0")).join("");
  return fillHex;
}

/**
 * W-IN1: bumped in the frame any window's geometry changes - a move, a resize, a snap or its transition, open, close,
 * raise, full screen, a page swipe carrying it, a fold. Home re-reports the pull-exclusion regions from it (home.tsx),
 * so they follow the same per-frame geometry as the layer (03:15: "the window resized, but ... the touch handlers
 * didn't realize": they were refreshed only on webWins changes, then read mid-transition).
 */
export const windowFrame = signal(0);

/**
 * N1: a transition is carrying the windows (a page switch's settle, the slide to PowOS AI, a snap): true from its
 * first measured frame to the motion's end. What follows windowFrame for a settled place (home's pull regions: two
 * bridge calls a frame, ~50 frames a switch at 120 Hz) reports once when this goes false, not on every frame of it -
 * the per-frame reports ran on the main thread that N1's glued slide needs for its own frames.
 */
export const windowsGliding = signal(false);

/**
 * Fix plan 1.5: the root's tokens every window's entry reads ([fillOf]'s --color-surface),
 * read once per measure ([geometry]) instead of a getComputedStyle of the root per window; outside one, read fresh.
 */
let tokensSeen: { inset: number; surface: string } | null = null;
function rootTokens(): { inset: number; surface: string } {
  if (tokensSeen) return tokensSeen;
  const cs = getComputedStyle(document.documentElement);
  return { inset: parseFloat(cs.getPropertyValue("--inset-top")) || 0, surface: cs.getPropertyValue("--color-surface").trim() };
}

/**
 * RS11 (12-23, the kate-edge-in trace: ~42 rects and computed styles a frame, 2.5 of the main thread's 7.2 ms): through
 * a resize drag only the dragged window changes. What the others' entries and the shared ancestors read is kept from
 * frame to frame until something touches it ([dragTouched]: a style, class or child change on a window or around it;
 * a transition; a scroll or viewport change; webWins, the tiles, the stacks): then read again. Null outside a drag.
 */
interface Kept {
  ancestors: Map<HTMLElement, Ancestor>;
  tokens: { inset: number; surface: string } | null;
  entries: Map<number, { w: WebWin; e: string | null }>;
  /** The windows' order and the slid-in bar: what an entry reads of the others ([maximisedWord]). */
  key: string;
}
let dragKept: Kept | null = null;
function dragKeep(): Kept | null {
  if (!(resizing.size || dragged.size) || running.size) return (dragKept = null);
  const key = `${webWins.peek().map((w) => w.id)} ${barReveal.peek()}`;
  if (dragKept?.key !== key) dragKept = { ancestors: new Map(), tokens: null, entries: new Map(), key };
  return dragKept;
}
/** [w]'s entry: a drag's kept one, unless [w] is the one dragged or changed. */
function keptEntry(w: WebWin): string | null {
  if (!dragKept || resizing.has(w.id) || dragged.has(w.id)) return entry(w);
  const k = dragKept.entries.get(w.id);
  if (k?.w === w) return k.e;
  const e = entry(w);
  dragKept.entries.set(w.id, { w, e });
  return e;
}
/** The document changed at [t] during a drag: a window's own part drops its entry, anything holding a window drops all. */
function dragTouched(t: Node) {
  if (!dragKept || !aroundWindow(t)) return;
  const own = (t as Element).closest<HTMLElement>(".webwindow");
  if (own) dragKept.entries.delete(Number(own.dataset.wwid));
  else dragKept = null;
}

/** "<dpr> <n> <entries...>": every window the page shows, bottom first (DOM order = z-order). */
export function geometry(): string {
  const parts: string[] = [];
  const kept = dragKeep();
  ancestorsSeen = kept?.ancestors ?? new Map();
  tokensSeen = kept?.tokens ?? rootTokens();
  if (kept) kept.tokens = tokensSeen;
  try {
    for (const w of webWins.value) entriesOf(w, parts);
  } finally {
    ancestorsSeen = null;
    tokensSeen = null;
  }
  return [devicePixelRatio, parts.length, ...parts].join(" ");
}

/** Window [w]'s entry into [parts], its stack's hidden tabs first (none: it isn't shown). */
function entriesOf(w: WebWin, parts: string[]) {
  const e = w.pending || hiddenTab(w.id) ? null : keptEntry(w);
  if (!e) return;
  for (const t of stackOf(w.id)?.ids ?? []) if (t !== w.id) parts.push(hiddenEntry(e, t));
  parts.push(e);
}

/**
 * WT3: a stack's hidden tab [id] as its shown tab's [entry] - the same frame, body and app size (so its display keeps
 * the stack's size and a switch is instant, no relayout) - but not visible: the host hides its layer (WebWindows.place:
 * "hidden is the layer, never the display's surface"), as for any window off screen, and it composites nothing. Its app
 * keeps running on its display; never minimised (that is a home gesture: PiP, its task to display 0).
 */
function hiddenEntry(entry: string, id: number): string {
  const f = entry.split(" ");
  // 0 id, 1-12 frame/body/clip, 13 radius, 14 visible, 15 alpha, 16 scale, 17 maximised, 18-19 merge.
  f[0] = String(id);
  f[14] = "0";
  f[17] = "0";
  f[18] = f[19] = "-1";
  return f.join(" ");
}

/** For the gate and CDP (`__ww.sent`): the last "w.f" lines (sent, or measured with no host), newest last. */
const sent: string[] = [];
(globalThis as { __ww?: unknown }).__ww = {
  sent,
  geometry,
  get tickMs() {
    return tickMs;
  },
  /** How many frames the tick has run (the gate's ww-idle-tick: none while every window is still). */
  get ticks() {
    return ticks;
  },
  get dirtyBy() {
    return `${dirtyBy}; running ${[...running].map((t) => (t as Element).className).join(", ")}`;
  },
  get lastResize() {
    return lastResize;
  },
  /** N1: the motions measured so far (frames sent, and those a compositor-run animation moved a window in). */
  get glue() {
    return { ...glue, last: lastGlue };
  },
  get direct() {
    return geometryChannel.direct;
  },
  set direct(on: boolean) {
    geometryChannel.direct = on;
  },
};

/**
 * Each frame while there are windows: their geometry tagged with this page frame, when it changed. The line ends with
 * the frame's rAF time as wall-clock ms (Date.now() less the time since the rAF timestamp; WebView's timeOrigin read
 * ~593 s off the host's clock on the phone, 10-30): the host counts the window draws
 * between it and the apply (FrameSync.pageLag, "pf=" in the host's "w.f" log).
 */
function tick(ts: number) {
  raf = 0;
  ticks++;
  const t0 = performance.now();
  if (dragged.size) dropGone();
  if (moving()) {
    dirty = false;
    liftTick();
    if (resizing.size || dragged.size) measureAfterLayout(ts);
    else send(ts);
  } else glueEnd();
  tickMs.push(performance.now() - t0);
  if (tickMs.length > 240) tickMs.shift();
  // The next frame only while something still moves a window (a transition on one, a resize drag): idle - every window
  // still, or none on screen - no rAF at all (the title's "window tick", perf-1793970543446: a frame callback every
  // vsync with nothing to do). What moves one next kicks it again (markDirty, transitionrun, webWins, resend).
  if (webWins.value.length && moving()) raf = requestAnimationFrame(tick);
  else glueEnd();
}

/**
 * RS10 (follow-up to RS9, docs/WEB_WINDOWS.md N4): through a resize drag the tick's reads - [pace]'s body size and
 * [geometry]'s rects and computed styles - run after this frame's layout, not in its rAF. On the phone the finger's
 * move is dispatched BEFORE the frame's rAF, so the move's writes (the frame's box, the shadow's slices, the masks)
 * were still unlaid when the tick read: one forced style + layout a drag frame. A ResizeObserver's callback comes in
 * the rendering steps right after style and layout and before paint (as nativeglass.ts measures): its reads find
 * layout clean, and the "w.f" still goes with this frame (same rAF time, same commit). Observing the root again is
 * what asks for the callback (a new observation always reports once). Other motions (transitions, N2's frame ahead,
 * which samples animations and measures in place) still measure in the rAF.
 */
let laidAt = -1;
const afterLayout = new ResizeObserver(() => {
  if (laidAt < 0) return;
  const ts = laidAt;
  laidAt = -1;
  const t0 = performance.now();
  for (const [id, r] of resizing) pace(id, r, ts);
  send(ts);
  if (tickMs.length) tickMs[tickMs.length - 1] += performance.now() - t0;
});
function measureAfterLayout(ts: number) {
  laidAt = ts;
  afterLayout.unobserve(document.documentElement);
  afterLayout.observe(document.documentElement);
}

// ---- N1: native-glued windows - every motion that carries a window runs on the main thread -------------------------
// docs/WEB_WINDOWS.md "Native-glued windows". The host moves an app's layer on the draw that shows the page frame its
// "w.f" was measured in (FrameSync.next). That holds for what the main thread moves (a finger, a rAF, a main-thread
// transition): the measured frame IS the committed one. A transition the compositor runs (transform, translate, scale,
// rotate, opacity) is ticked at the draw, a frame after the page measured it - the app's layer then trails its page by
// a frame's travel (a page switch: ~60 px a frame mid-slide). So while a window exists the page track and its glass
// slide on registered properties (html.ww-glued, shell.css --track-x/--glass-x), and every frame sent is checked here:
// [offThread] = a compositor-run animation on a window or an ancestor (want 0), logged per motion and kept for the gate.

/** Properties Chrome animates on the compositor thread (a transition/animation of one of them is off the main thread). */
const COMPOSITED = /^(transform|translate|scale|rotate|opacity)$/;
const glue = { motions: 0, frames: 0, offThread: 0 };
let lastGlue = { frames: 0, offThread: 0, by: "" };
let episode = { frames: 0, offThread: 0, by: "" };

/** The compositor-run animation moving a window this frame, as "<element>.<class> <property>", or "". */
function offThreadMover(): string {
  for (const a of frameAnimations()) {
    if (a.playState !== "running") continue;
    const t = (a.effect as KeyframeEffect | null)?.target;
    if (!t || !carriesWindow(t)) continue;
    const props =
      a instanceof CSSTransition ? [a.transitionProperty] : ((a.effect as KeyframeEffect).getKeyframes().flatMap((k) => Object.keys(k)) as string[]);
    const hit = props.find((p) => COMPOSITED.test(p));
    // Opacity only fades (the host takes the measured alpha): a frame late is a shade, never a misplaced window.
    if (hit && hit !== "opacity") return `${t.localName}.${t.getAttribute("class") ?? ""} ${hit}`;
  }
  return "";
}

/** A frame was sent: counted into this motion. */
function glueFrame() {
  const by = offThreadMover();
  episode.frames++;
  glue.frames++;
  if (by) {
    episode.offThread++;
    glue.offThread++;
    episode.by ||= by;
  }
}

/** The motion ended (nothing moves a window): one log line, to logcat (PowosShell) - the phone check reads it. */
function glueEnd() {
  windowsGliding.value = false;
  if (!episode.frames) return;
  glue.motions++;
  lastGlue = episode;
  if (episode.frames > 2) console.info(`ww glue: ${episode.frames} frames, ${episode.offThread} off-thread${episode.by ? ` (${episode.by})` : ""}`);
  episode = { frames: 0, offThread: 0, by: "" };
}

/** N1: any window on home glues the page track to the main thread (shell.css html.ww-glued). */
effect(() => {
  document.documentElement.classList.toggle("ww-glued", webWins.value.some((w) => !w.full));
});

// ---- WT-IDLE: the tick measures only when something could have moved a window ------------------------------------
// perf-1793458433606 (10-31): [geometry] every frame - a querySelector, two rects and a computed-style walk up to the
// body per window - forced the layout the owl widget dirtied each frame: tick 61-83 ms of script with nothing moving.
// Now a frame measures only when [dirty] (set by what moves windows: a style/class/child change on or around a window,
// a page swipe's transform, a resize/scroll/viewport change, a window's size, webWins/tilings/stacks, a resend), or
// while a transition or animation runs on a window or its ancestors, or a resize drag paces; else it's a flag check.

/** Something may have moved a window since the last measure. */
let dirty = true;
/** Transitions/animations running on a window, inside one, or on one's ancestors (a snap, a page slide). */
const running = new Set<EventTarget>();
/** The last frames' tick durations (ms), for the gate (`__ww.tickMs`). */
const tickMs: number[] = [];
let ticks = 0;
const winEls = document.getElementsByClassName("webwindow");

function moving(): boolean {
  if (dirty || resizing.size || lifts.size) return true;
  if (!running.size) return false;
  for (const t of running) if (!(t as Node).isConnected) running.delete(t);
  return running.size > 0;
}

/** [t] can carry or reshape a window: the root, a window's ancestor or descendant, or a whole-home overlay. */
function aroundWindow(t: Node | null): boolean {
  if (!t || !(t instanceof Element)) return false;
  if (t === document.documentElement || t === document.body || t.matches(".folder-view")) return true;
  for (let i = 0; i < winEls.length; i++) {
    const w = winEls[i];
    if (t.contains(w) || w.contains(t)) return true;
  }
  return false;
}

/** [t] contains a window or is inside one (a transition or animation on it moves or reshapes the window). */
function carriesWindow(t: Node): boolean {
  if (!(t instanceof Element)) return false;
  for (let i = 0; i < winEls.length; i++) if (t.contains(winEls[i]) || winEls[i].contains(t)) return true;
  return false;
}

/**
 * Paint-only properties: a transition of one of them inside a window (a grip's or a button's fade, a hover colour)
 * moves and reshapes nothing - the window's own opacity is its alpha, so on the window or around it they still count.
 * The ship gate's ww-idle-tick on 11-06: "transitionrun svg.ww-grip" restarted the tick 7x in 120 still frames.
 */
const PAINT_ONLY = /^(opacity|color|background(-color)?|fill|stroke|box-shadow|filter|outline(-color)?|border(-\w+)?-color|visibility|text-decoration-color|caret-color)$/;
function decorationOnly(e: Event): boolean {
  if (!(e instanceof TransitionEvent) || !PAINT_ONLY.test(e.propertyName)) return false;
  const t = e.target as Element;
  for (let i = 0; i < winEls.length; i++) if (t === winEls[i] || t.contains(winEls[i])) return false;
  return true;
}

/** For the gate's failure line: what last made a frame measure ("mutation <class>", "running <class>", an event). */
let dirtyBy = "";
function markDirty(e?: Event | string) {
  dirtyBy = typeof e === "string" ? e : (e?.type ?? "kick");
  // No window: nothing to measure (a scroll or tap anywhere on home asked a frame); the next window kicks it (webWins).
  if (!webWins.peek().length) return void (dirty = true);
  kick();
}

new MutationObserver((records) => {
  if (dragKept) for (const r of records) dragTouched(r.target);
  if (dirty || !winEls.length) return;
  for (const r of records) if (aroundWindow(r.target)) return markDirty(`mutation ${r.type} ${r.attributeName ?? ""} ${(r.target as Element).className}`);
}).observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ["style", "class", "hidden", "data-z"] });
const sizes = new ResizeObserver((es) => {
  for (const e of es) dragTouched(e.target);
  markDirty("size");
});
new MutationObserver(() => {
  sizes.disconnect();
  for (let i = 0; i < winEls.length; i++) sizes.observe(winEls[i]);
}).observe(document.documentElement, { subtree: true, childList: true });
for (const type of ["transitionrun", "animationstart"] as const)
  addEventListener(type, (e) => {
    // Only what carries or reshapes a window: it contains one or is inside one (not any descendant of a shared
    // ancestor such as the page track - an SVG ring on another page is no reason to re-measure).
    if (!e.target || !carriesWindow(e.target as Node) || decorationOnly(e)) return;
    running.add(e.target);
    // getAttribute: an SVG element's className is an SVGAnimatedString, not its classes.
    markDirty(`${e.type} ${(e.target as Element).localName}.${(e.target as Element).getAttribute("class") ?? ""}`);
  }, true);
for (const type of ["transitionend", "transitioncancel", "animationend", "animationcancel"] as const)
  addEventListener(type, (e) => {
    if (e.target && running.delete(e.target)) kick();
  }, true);
for (const type of ["resize", "scroll", "pointerup", "pointercancel"] as const) addEventListener(type, (e) => ((dragKept = null), markDirty(e)), true);
visualViewport?.addEventListener("resize", (e) => ((dragKept = null), markDirty(e)));

/**
 * Fix plan 1.5: document.getAnimations() at most once per [send] ([glueFrame], N1's off-thread check); null outside a
 * send (read fresh).
 */
let animsSeen: Animation[] | null = null;
function frameAnimations(): Animation[] {
  // Through a drag the page's own list of what animates around a window ([running]) says there is none: the document's
  // whole list cost 0.5 ms a move on the phone (12-25, 5 % of a bar drag).
  if ((dragged.size || resizing.size) && !running.size) return [];
  return animsSeen ?? (animsSeen = document.getAnimations());
}

/**
 * A running CSS transition (finite: never a spinner's endless animation inside a window) on a window or one of its
 * ancestors - it moves the window this frame.
 */
function transitionCarries(): boolean {
  for (const a of frameAnimations()) {
    if (!(a instanceof CSSTransition) || a.playState !== "running") continue;
    const t = (a.effect as KeyframeEffect | null)?.target;
    if (!t) continue;
    for (let i = 0; i < winEls.length; i++) if (t.contains(winEls[i])) return true;
  }
  return false;
}

/** [tick]'s send: the windows' geometry as one "w.f" line tagged with frame time [ts], when it changed. */
function send(ts: number) {
  animsSeen = null;
  try {
    windowsGliding.value = transitionCarries();
    sendFrame(ts);
  } finally {
    animsSeen = null;
  }
}

/** [send]'s body: measure, send when changed. */
function sendFrame(ts: number) {
  const g = geometry();
  if (g !== lastGeometry) {
    lastGeometry = g;
    windowFrame.value++;
    const id = nextFrameId();
    const now = Date.now();
    // Two stamps (wall-clock ms): the rAF's frame time, and now - the send - so the host splits its "rx=" into the page's
    // own share (vsync to this send: rAF scheduling and measuring) and the hop to the host.
    const line = `w.f ${id} ${g} ${(now - (performance.now() - ts)).toFixed(2)} ${now}`;
    sent.push(line);
    if (sent.length > 120) sent.shift();
    glueFrame();
    if (native.value) {
      console.timeStamp(`ww f${id}`);
      sendGeometry(line);
    }
  }
}

function kick() {
  dirty = true;
  if (!raf) raf = requestAnimationFrame(tick);
}

/**
 * The next frame sends every window's geometry even if unchanged: a transition (full screen and back, a resize's end,
 * a layer the host re-made) commits the whole layer state - parent, z, crop, position, visibility - at once, never
 * only on the next move (10-30 22:59: a window back from full screen showed a bare hole until it was dragged).
 */
function resendGeometry() {
  lastGeometry = "";
  kick();
}

/**
 * The host's resend ("webwindows.resend": home's surface re-made, the render watchdog's probe or rebind) sends now, not
 * on the next rAF: 10-31 15:37 home's surface came back while the page's rAF was still paused (document hidden), the
 * resend waited for a frame that never ran and the windows stayed empty ~9 s until the watchdog reloaded home. A rAF
 * held from a hidden spell is dropped and asked for again, so the frame loop restarts on the new surface.
 */
function resendNow() {
  lastGeometry = "";
  dirty = true;
  if (webWins.value.length) send(performance.now());
  restartFrames();
}

function restartFrames() {
  if (raf) cancelAnimationFrame(raf);
  raf = 0;
  kick();
}
// Back from hidden (an app full screen, the screen off, home's surface re-made): every window's state at once.
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) resendNow();
});
webWins.subscribe(kick);
for (const s of [tilings, stacks]) s.subscribe(() => ((dragKept = null), kick()));
// A new port (the page reloaded or the host came back): its layers know nothing yet.
native.subscribe((port) => {
  lastGeometry = "";
  kick();
  // Plan 2.4: events sent while the port was down are lost - the snapshot catches the page up.
  if (port && nativeSeen) void rebuildFromHost();
  nativeSeen ||= !!port;
});

// ---- the window element: DOM title bar, buttons, edges, tile menu, the body ------------------------------------------

/** The window whose tile menu is open, or null. */
export const tileMenu = signal<number | null>(null);

/** A double tap on the bar within this (ms): full screen, as its bar's full screen button (the user, 10-30). */
const DOUBLE_TAP_MS = 350;
/** A bar drag let go this near the work area's left/right edge snaps to that half; near a corner, its quarter. */
const SNAP_EDGE = 24;
const SNAP_CORNER = 120;
const SLOP = 6;

/** The corner or half each side snaps to: top, middle, bottom of the work area. */
const SNAPS_AT: Record<"l" | "r", [Slot, Slot, Slot]> = { l: ["tl", "left", "bl"], r: ["tr", "right", "br"] };

/** Where a bar drag let go at ([x], [y]) snaps (docs "Tiles": drag to an edge), or null. */
function snapSlot(x: number, y: number): Slot | null {
  const a = tileArea();
  const side = x <= a.left + SNAP_EDGE ? "l" : x >= a.right - SNAP_EDGE ? "r" : null;
  if (!side) return null;
  const row = y <= a.top + SNAP_CORNER ? 0 : y >= a.bottom - SNAP_CORNER ? 2 : 1;
  return SNAPS_AT[side][row];
}

/**
 * Its bar's buttons, right to left: close, full screen, minimise, tile (the old native bar's order), then a Linux window's
 * keyboard ([hasKeyboardButton]). Only the id and whether it is maximised: the whole window re-rendered them (4 Marks) on every frame of its drag (render scan 10-31).
 */
const Controls = memo(function Controls({ id, restore, keyboard }: { id: number; restore: boolean; keyboard: boolean }) {
  // T2b modal parent: while a modal dialog of this window is up, every button (close included: it asks the dialog
  // first) raises the dialog instead - no close, minimise, tile or full screen of a window that waits on its dialog.
  const press = (f: () => void) => ({
    onPointerDown: (e: PointerEvent) => e.stopPropagation(),
    onClick: (e: MouseEvent) => (e.stopPropagation(), pressToModal(id) || f()),
  });
  return (
    <div class="ww-controls">
      {keyboard && (
        <button class="ww-button" aria-label="Keyboard" {...press(() => void powos.webwindows?.keyboard?.(id))}>
          <Mark kind="keyboard" />
        </button>
      )}
      <button class="ww-button" aria-label="Tile" {...press(() => (tileMenu.value = tileMenu.value === id ? null : id))}>
        <Mark kind="tile" />
      </button>
      <button class="ww-button" aria-label="Minimise" {...press(() => minimise(id))}>
        <Mark kind="minimise" />
      </button>
      <button class="ww-button" aria-label="Full screen" {...press(() => fullScreen(id))}>
        <Mark kind={restore ? "restore" : "maximise"} />
      </button>
      <button class="ww-button ww-close" aria-label="Close" {...press(() => close(id))}>
        <Mark kind="close" />
      </button>
    </div>
  );
});

/** Full screen = a real full-screen app on the main display (WebWindows.fullScreen); with no host, the work area. */
function fullScreen(id: number) {
  tileMenu.value = null;
  if (native.value && powos.webwindows?.fullScreen && id >= 0) void powos.webwindows.fullScreen(id);
  else toggleMaximise(id);
}

/** The user closes window [id]: the host's to do; its dialogs go with it once it is gone ([partFromChildren]). */
export function userCloses(id: number) {
  userClosed.add(id);
  void powos.webwindows?.close(id);
}

function close(id: number) {
  tileMenu.value = null;
  // A placeholder (id < 0, LW3) is the page's alone.
  if (native.value && powos.webwindows?.close && id >= 0) userCloses(id);
  else {
    leaveStack(id);
    untile(id, "gone");
    webWins.value = webWins.value.filter((w) => w.id !== id);
  }
}

/** The tile menu, under the tile button: DOM over the window's body (it takes its taps by DOM order). */
function TileMenu({ win, leaving }: { win: WebWin; leaving: boolean }) {
  const tiled = tiledOn(win.id) != null;
  const items: [Slot, string][] = [["left", "Left half"], ["right", "Right half"], ["top", "Top half"], ["bottom", "Bottom half"], ["grid", "Grid"]];
  if (tiled) items.push(["float", "Float"]);
  return (
    <div class={`ww-tile-menu tile sheet pop ${leaving ? "leaving" : ""}`} inert={leaving || undefined} onPointerDown={(e) => e.stopPropagation()}>
      {items.map(([slot, label]) => (
        <button
          key={slot}
          class="ww-tile-item"
          data-slot={slot}
          onClick={(e) => {
            e.stopPropagation();
            tileMenu.value = null;
            tile(win.id, slot);
          }}
        >
          {label}
        </button>
      ))}
      {/* Handoff: this window's page or app on another of the account's devices (ui/handoff.tsx). */}
      <ContinueItem t={win} cls="ww-tile-item" done={() => (tileMenu.value = null)} />
    </div>
  );
}
// A press anywhere else closes the tile menu.
addEventListener("pointerdown", (e) => {
  if (tileMenu.value != null && !(e.target as Element | null)?.closest?.(".ww-tile-menu, .ww-button")) tileMenu.value = null;
}, true);

/**
 * A window's one-finger gesture in progress (its bar's move, an edge's resize, its body's press to the app): how to end
 * it unfinished when a second finger makes the gesture a pinch ([usePinch]). The body's sends the app a cancel.
 */
const oneFinger = new Map<number, () => void>();

/** PZ1: a window's body taking another finger of its gesture that landed off the body (the bar, a zone), by window id. */
const bodyFinger = new Map<number, (e: PointerEvent) => void>();

/** A pinch's floor (the old native frame's MIN_SCALE) and ceiling (never past the work area either: [usePinch]). */
export const MIN_SCALE = 0.4;
export const MAX_SCALE = 1.5;

/** TS1: a tiled window's content zoom range (the host's WindowDpi.MIN_ZOOM..MAX_ZOOM). */
export const MIN_ZOOM = 0.5;
export const MAX_ZOOM = 2;

/** TS1: a pinch on a tiled window's bar in progress: the body's preview scale (new zoom / old), by window id. */
export const zoomPreview = signal<{ id: number; k: number } | null>(null);

/** TS1: window [id]'s content zoom [k] (clamped, 3 decimals) kept on it and sent to the host (its display's dpi). */
export function setZoom(id: number, k: number) {
  const z = Math.round(Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, k)) * 1000) / 1000;
  update(id, { zoom: z === 1 ? undefined : z });
  if (id >= 0) void powos.webwindows?.zoom?.(id, z).catch(() => false);
}

/** TS1: a tiled window's pinch [p] let go: its preview ends, the app's display takes the new density. */
function zoomReleased(id: number, p: { s0: number; k: number }) {
  if (zoomPreview.value?.id === id) zoomPreview.value = null;
  if (p.k !== p.s0) setZoom(id, p.k);
  p.s0 = p.k;
}

/** TS1: a tiled window's pinch from zoom [s0] at spread [spread0]: the zoom at spread [d], clamped. */
function zoomAt(s0: number, spread0: number, d: number) {
  return spread0 > 0 ? Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, (s0 * d) / spread0)) : s0;
}

/**
 * SC1 (the user, 10-31: "Doing the two finger scaling motion is no longer scaling it, it's resizing it"): two fingers
 * on a window (bar or body) SCALE it - the whole frame, bar and app, zoomed uniformly like a picture; the app keeps its
 * size (w, h: no relayout), its layer is drawn at the frame's measured scale (entry()). Scale = start x spread / start
 * spread, [MIN_SCALE]..[MAX_SCALE] and no bigger than the work area; the window point under the fingers' centroid stays
 * under it. The scale is saved with the window. An edge or a grip RESIZES (w, h; the bar stays [TITLE]: RB1). The
 * first finger's gesture ends unfinished ([oneFinger]). One finger never scales: a primary pointer down starts a new
 * touch.
 * PZ1 (the user, 10-31 01:40: "I shouldn't be able to rescale the window with two fingers unless I'm pressing the
 * corners/resizers. If I zoom normally IN the app, I'm now resizing the window"): only a gesture whose FIRST finger is on
 * the chrome (the bar, an edge zone or corner grip) scales; a second finger on the body then is still the pinch's. A
 * gesture that starts on the body is the app's, every finger ([Body]: one multi-touch gesture, a pinch zooms Chrome's
 * page), a later finger off the body included ([bodyFinger]).
 * TS1 (the user, 10-31 15:31: "when I try to scale it, it just detaches the window"): on a TILED window the same pinch
 * scales the app's CONTENT ([WebWin.zoom]): the tile stays where it is, in the tiling; the body previews it (a CSS
 * scale of the app's layer, [zoomPreview]) and the host's display takes the new density on release ([setZoom]).
 */
/**
 * T2b modal parent: the frame's capture-phase gate for a window waiting on its modal dialog - every finger on it (a
 * pinch, a two-finger scroll or zoom, a tab press, a body press, a long press's menu, a double tap) is stopped here and
 * raises and focuses the dialog. Only the first finger on the bar itself (not a tab) goes on: [TitleBar]'s drag moves
 * the window and its dialogs as one ([moveGroup]). Buttons' clicks raise it in [Controls]. True: the gate took [e].
 */
function modalGate(id: number, e: PointerEvent): boolean {
  if (!modalOver(id)) return false;
  const at = e.target as Element | null;
  if (e.isPrimary && at?.closest?.(".webwindow-title") && !at.closest(".ww-tab")) return false;
  e.stopPropagation();
  pressToModal(id);
  return true;
}

function usePinch(win: WebWin) {
  const fingers = useRef(new Map<number, { x: number; y: number }>());
  const pinch = useRef<{ spread0: number; s0: number; px: number; py: number; tiled: boolean; k: number } | null>(null);
  const onBody = useRef(false);
  const live = useRef(win);
  live.current = win;
  const spread = () => {
    const [a, b] = [...fingers.current.values()];
    return { cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2, d: Math.hypot(a.x - b.x, a.y - b.y) };
  };
  // PZ1: finger [e] counted; true = the gesture is the body's (its first finger was there): never a pinch.
  const bodyGesture = (e: PointerEvent) => {
    const inBody = !!(e.target as Element | null)?.closest?.(".webwindow-body");
    if (!fingers.current.size) onBody.current = inBody;
    fingers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (onBody.current && !inBody) (e.stopPropagation(), bodyFinger.get(win.id)?.(e));
    return onBody.current;
  };
  const down = (e: PointerEvent) => {
    // T2b modal parent: every gesture on a window waiting on its modal dialog raises the dialog instead ([modalGate]).
    if (modalGate(win.id, e)) return void (fingers.current.clear(), (pinch.current = null));
    // The first finger of a new touch starts clean: an earlier finger's up that landed outside this frame was never
    // seen here, and a stale entry made the next one-finger drag a pinch (10-30: "dragging with one finger rescales").
    if (e.isPrimary) (fingers.current.clear(), (pinch.current = null));
    if (bodyGesture(e) || fingers.current.size !== 2 || pinch.current) return;
    e.stopPropagation();
    oneFinger.get(win.id)?.();
    oneFinger.delete(win.id);
    const w = live.current;
    const o = pageOrigin();
    const f = spread();
    // TS1: a tiled window's pinch zooms its content in place (it once untiled the window here: the detach).
    const tiled = tiledOn(w.id) != null;
    const s0 = (tiled ? w.zoom : w.scale) ?? 1;
    pinch.current = { spread0: f.d, s0, px: (f.cx - o.x - w.x) / s0, py: (f.cy - o.y - w.y) / s0, tiled, k: s0 };
  };
  const move = (e: PointerEvent) => {
    if (!fingers.current.has(e.pointerId)) return;
    fingers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const p = pinch.current;
    if (!p) return;
    e.stopPropagation();
    if (fingers.current.size < 2) return;
    const f = spread();
    const w = live.current;
    if (p.tiled) return void ((p.k = zoomAt(p.s0, p.spread0, f.d)), (zoomPreview.value = { id: w.id, k: p.k / p.s0 }));
    const a = workArea();
    const top = Math.max(MIN_SCALE, Math.min(MAX_SCALE, (a.right - a.left) / w.w, (a.bottom - a.top) / w.h));
    const k = p.spread0 > 0 ? Math.min(top, Math.max(MIN_SCALE, (p.s0 * f.d) / p.spread0)) : p.s0;
    const o = pageOrigin();
    const at = clampPlace(f.cx - o.x - p.px * k, f.cy - o.y - p.py * k, w.w * k);
    update(w.id, { x: Math.round(at.x), y: Math.round(at.y), scale: Math.round(k * 1000) / 1000, restore: undefined });
  };
  const up = (e: PointerEvent) => {
    fingers.current.delete(e.pointerId);
    if (!pinch.current) return;
    e.stopPropagation();
    if (pinch.current.tiled && fingers.current.size < 2) zoomReleased(live.current.id, pinch.current);
    if (fingers.current.size === 0) pinch.current = null;
  };
  return { onPointerDownCapture: down, onPointerMoveCapture: move, onPointerUpCapture: up, onPointerCancelCapture: up };
}

/**
 * Its title bar: moves it (a drag), full screen (a double tap), snaps it to a tile (let go at an edge). [auto] (TB1): it
 * auto-hides - out of the layout, slid in over the app by a pull from the top (ui/barreveal.ts), kept while pressed.
 */
function TitleBar({ win, auto = false }: { win: WebWin; auto?: boolean }) {
  // [group] (T2b modal parent): a modal dialog was up at the press - the drag moves the window and its dialogs as one
  // (their starts here), no tile drop, no tab join, no full screen; a tiled or maximised parent doesn't move at all.
  const drag = useRef<{ px: number; py: number; x: number; y: number; moved: boolean; tiled: boolean; max: boolean; group?: Map<number, { x: number; y: number }> } | null>(null);
  const lastTap = useRef(0);
  const max = !!win.restore && !auto;
  const end = (e: PointerEvent, cancelled: boolean) => {
    if (auto) releaseReveal(win.id);
    const d = drag.current;
    if (!d) return;
    e.stopPropagation();
    drag.current = null;
    dragOver(win.id);
    if (d.group) return;
    if (cancelled || !d.moved) clearAim();
    if (cancelled) return;
    if (!d.moved) {
      const now = performance.now();
      if (now - lastTap.current < DOUBLE_TAP_MS) (fullScreen(win.id), (lastTap.current = 0));
      else lastTap.current = now;
      return;
    }
    release(win.id, e.clientX, e.clientY);
  };
  const aimed = tabView.value?.target === win.id ? tabView.value : null;
  return (
    <div
      class={`webwindow-title tile${aimed ? " ww-tab-target" : ""}`}
      style={{ height: `${TITLE}px`, flex: `0 0 ${TITLE}px`, touchAction: "none" }}
      onPointerDown={(e) => {
        e.stopPropagation();
        if (auto) holdReveal(win.id);
        capture(e);
        // T2b modal parent: the press raises its modal dialog (and focuses it); a drag moves the pair together.
        const group = pressToModal(win.id) ? groupStarts(win.id) : undefined;
        if (!group) raise(win.id);
        drag.current = { px: e.clientX, py: e.clientY, x: win.x, y: win.y, moved: false, tiled: tiledOn(win.id) != null, max: !!win.restore, group };
        oneFinger.set(win.id, () => ((drag.current = null), dragOver(win.id), clearAim()));
      }}
      onPointerMove={(e) => {
        const d = drag.current;
        if (!d) return;
        e.stopPropagation();
        const dx = e.clientX - d.px;
        const dy = e.clientY - d.py;
        if (!d.moved && Math.hypot(dx, dy) < SLOP) return;
        if (d.group) return void (d.tiled || win.restore || ((d.moved = true), moveGroup(win.id, d.group, dx, dy)));
        if (!d.moved && tiledOn(win.id) != null) untile(win.id, "keep");
        d.moved = true;
        update(win.id, { ...clampPlace(d.x + dx, d.y + dy, win.w), restore: undefined });
        // GL1: a floating window docks; one dragged out of the tiles floats (the tiles fill the area: it would re-dock).
        // WT1: either one joins another window's bar as a tab.
        dragMoved(win.id, e.clientX, e.clientY, d);
      }}
      onPointerUp={(e) => end(e, false)}
      onPointerCancel={(e) => end(e, true)}
    >
      <BarLabel win={win} aimed={aimed} />
      <div class="ww-spacer" />
      <div class="ww-controls-glass">
        <Controls id={win.id} restore={max} keyboard={hasKeyboardButton(win.key, !!native.value && !!powos.webwindows?.keyboard)} />
      </div>
    </div>
  );
}

/** T2b modal parent: window [id]'s and its dialogs' places at a bar press, for [moveGroup]. */
function groupStarts(id: number): Map<number, { x: number; y: number }> {
  const list = webWins.value;
  return new Map([id, ...childrenOf(id, list).map((c) => c.id)].map((i) => {
    const w = list.find((v) => v.id === i)!;
    return [i, { x: w.x, y: w.y }];
  }));
}

/**
 * T2b modal parent (desktop convention, KWin's and GNOME's attached modals): a bar drag of a window whose modal dialog
 * is up moves the window by ([dx], [dy]) from its start in [starts] (clamped as any bar drag), and its dialogs by the
 * same step - they stay where they sit over it. One webWins write a move.
 */
function moveGroup(id: number, starts: Map<number, { x: number; y: number }>, dx: number, dy: number) {
  const s = starts.get(id);
  const me = webWins.value.find((w) => w.id === id);
  if (!s || !me) return;
  const at = clampPlace(s.x + dx, s.y + dy, me.w);
  const ox = at.x - s.x;
  const oy = at.y - s.y;
  webWins.value = webWins.value.map((w) => {
    const from = starts.get(w.id);
    return from ? { ...w, x: Math.round(from.x + ox), y: Math.round(from.y + oy) } : w;
  });
}

/**
 * WT2: a stack's bar is its tab strip - each tab its app's icon, name and a close; the shown one lit. A drop aimed at
 * this bar ([tabView]) lights the bar and shows a ghost tab where it would land, browser-style (also on a window of
 * one: what the stack would look like).
 */
/** The bar's title: its icon and name, or (a stack, or a tab drop aimed here) the tab strip. */
function BarLabel({ win, aimed }: { win: WebWin; aimed: { id: number; at: number } | null }) {
  const stack = stackOf(win.id);
  if (stack || aimed) return <Tabs win={win} ids={stack?.ids ?? [win.id]} aimed={aimed} />;
  return (
    <div class="ww-title-label">
      {iconOf(win.key) && <img class="ww-icon" src={iconOf(win.key)!} alt="" draggable={false} />}
      <span>{win.label}</span>
    </div>
  );
}

function Tabs({ win, ids, aimed }: { win: WebWin; ids: number[]; aimed: { id: number; at: number } | null }) {
  const list = ids.map((id) => webWins.value.find((w) => w.id === id)).filter((w): w is WebWin => !!w);
  const items = list.map((w) => <Tab key={w.id} w={w} active={w.id === win.id} shown={win.id} />);
  const ghost = aimed && webWins.value.find((w) => w.id === aimed.id);
  if (ghost) {
    items.splice(aimed.at < 0 ? items.length : aimed.at, 0, (
      <div key="ghost" class="ww-tab ghost">
        {iconOf(ghost.key) && <img class="ww-icon" src={iconOf(ghost.key)!} alt="" draggable={false} />}
        <span>{ghost.label}</span>
      </div>
    ));
  }
  return <div class="ww-title-label ww-tabs">{items}</div>;
}

function Tab({ w, active, shown }: { w: WebWin; active: boolean; shown: number }) {
  return (
    <div class={`ww-tab${active ? " active" : ""}`} data-tab={w.id} onPointerDown={(e) => tabPress(e, w.id, shown)}>
      {iconOf(w.key) && <img class="ww-icon" src={iconOf(w.key)!} alt="" draggable={false} />}
      <span>{w.label}</span>
      <button
        class="ww-tab-close"
        aria-label={`Close ${w.label}`}
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => (e.stopPropagation(), pressToModal(w.id) || close(w.id))}
      >
        <Mark kind="close" />
      </button>
    </div>
  );
}

let lastTabTap = { id: 0, at: 0 };
/**
 * A press on tab [id] of the stack shown as [shown]: a tap shows it (a double tap: full screen, as the bar's), a drag
 * along the bar reorders it, out of the bar (a bar's height off it, or past its ends) undocks it - then it is a bar drag
 * (move, tile drop, edge snap, another bar's tabs). Window listeners: the tab's element goes when its stack does.
 */
function tabPress(e: PointerEvent, id: number, shown: number) {
  if (!e.isPrimary) return;
  e.stopPropagation();
  raise(shown);
  const pid = e.pointerId;
  const bar = (e.currentTarget as HTMLElement).closest(".webwindow-title")!.getBoundingClientRect();
  const grabX = Math.min(e.clientX - (e.currentTarget as HTMLElement).getBoundingClientRect().left, 120);
  const start = { x: e.clientX, y: e.clientY };
  let moved = false;
  let out = false;
  const stop = () => {
    removeEventListener("pointermove", move, true);
    removeEventListener("pointerup", up, true);
    removeEventListener("pointercancel", cancel, true);
    oneFinger.delete(shown);
    dragOver(id);
  };
  const cancel = (ev: PointerEvent) => {
    if (ev.pointerId !== pid) return;
    stop();
    clearAim();
  };
  const move = (ev: PointerEvent) => {
    if (ev.pointerId !== pid) return;
    ev.stopPropagation();
    if (!moved && Math.hypot(ev.clientX - start.x, ev.clientY - start.y) < SLOP) return;
    moved = true;
    const off = Math.abs(ev.clientY - (bar.top + bar.height / 2)) > bar.height || ev.clientX < bar.left - TITLE || ev.clientX > bar.right + TITLE;
    if (!out && off) (out = true), undock(id);
    if (!out) return reorder(id, shown, ev.clientX);
    const w = webWins.value.find((v) => v.id === id);
    if (!w) return;
    const o = pageOrigin();
    update(id, clampPlace(ev.clientX - o.x - grabX, ev.clientY - o.y - TITLE / 2, w.w));
    dragMoved(id, ev.clientX, ev.clientY, { tiled: false, max: true });
  };
  const up = (ev: PointerEvent) => {
    if (ev.pointerId !== pid) return;
    ev.stopPropagation();
    stop();
    if (out) return release(id, ev.clientX, ev.clientY);
    if (moved) return;
    const now = performance.now();
    if (lastTabTap.id === id && now - lastTabTap.at < DOUBLE_TAP_MS) return (fullScreen(id), (lastTabTap = { id: 0, at: 0 }));
    lastTabTap = { id, at: now };
    showTab(id);
  };
  addEventListener("pointermove", move, true);
  addEventListener("pointerup", up, true);
  addEventListener("pointercancel", cancel, true);
  oneFinger.set(shown, () => (stop(), clearAim()));
}

const MIN_W = 220;
const MIN_H = 160;
const EDGES = ["n", "s", "e", "w", "ne", "nw", "se", "sw"] as const;

type Grab = { px: number; py: number; x: number; y: number; w: number; h: number };

/** RZ4: a resized frame's side this near (screen px) a tile's (half, third, quarter of the work area, gaps out) snaps to it. */
const SNAP_SIZE = 16;
const SNAP_PARTS = [2, 3, 4];

/** Length [len] (frame px at scale [k]) snapped to a tile's along a work area [span] wide (screen px), or as it is. */
function snapLen(len: number, k: number, span: number): number {
  for (const n of SNAP_PARTS) {
    const t = (span - (n - 1) * TILE_GAP) / n / k;
    if (Math.abs(len - t) * k <= SNAP_SIZE) return t;
  }
  return len;
}

/** One axis of a resize: the frame's new length when its far side ([sign] 1) or near side (-1) follows [d] (0: neither). */
function resizeLen(len: number, d: number, sign: number, o: { min: number; k: number; span: number }): number {
  if (!sign) return len;
  return Math.max(o.min, snapLen(len + sign * d, o.k, o.span));
}
/** A side's sign along an axis: [far] in [side] 1, [near] -1, neither 0. */
const signOf = (side: string, far: string, near: string) => (side.includes(far) ? 1 : side.includes(near) ? -1 : 0);

/** RZ4: the resize in progress (its live size outline): the window, and its snapped sides ("w", "h", "wh" or ""). */
export const resizeView = signal<{ id: number; snapped: string } | null>(null);

/** Window [id]'s frame resized from [s] by pointer [e] on edges [side] (an Edge grab, or the app's own), scale [k]. */
function resizeBy(id: number, s: Grab & { side: string; k: number }, e: PointerEvent) {
  const { side, k } = s;
  const a = renderLayout().area;
  const dx = (e.clientX - s.px) / k;
  const dy = (e.clientY - s.py) / k;
  const r = {
    x: s.x,
    y: s.y,
    w: resizeLen(s.w, dx, signOf(side, "e", "w"), { min: MIN_W, k, span: a.right - a.left }),
    h: resizeLen(s.h, dy, signOf(side, "s", "n"), { min: MIN_H, k, span: a.bottom - a.top }),
  };
  if (side.includes("w")) r.x = s.x + s.w - r.w;
  if (side.includes("n")) r.y = s.y + s.h - r.h;
  // DB1: the top edge stops at the status bar (the bar stays reachable).
  const top = clampPlace(r.x, r.y, r.w).y;
  if (r.y < top) (r.h -= top - r.y), (r.y = top);
  const pacing = resizing.get(id);
  if (pacing) pacing.steps++;
  showSnap(id, r, k, a);
  const next = { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.w), h: Math.round(r.h) };
  barFollow(id, next.w);
  if (resizeLive(id, next)) return;
  update(id, { ...next, restore: undefined });
  // SH1: a move that renders still moves a sliced shadow's pieces (its render keeps the slice's box: [WindowShadow]).
  const w = webWins.peek().find((v) => v.id === id);
  const shadow = document.querySelector<HTMLElement>(`.ww-shadow[data-wwid="${id}"]`);
  if (w && shadow && sliced.has(id)) sliceShadow(shadow, id, shadowBox(w));
}

/**
 * RS5c (ww-resize-cost 11-08 after RS5b: 16 component renders a move - both pages' PageUnder and WebWindowsOn, the
 * dragged window's whole tree - most of a move's script): a resize drag's move renders nothing. Window [id]'s WebWin
 * takes its new frame [next] IN PLACE (no webWins write: every reader - the tick's entry, clamps, holes, a render for
 * another reason - sees the live frame), and the move writes only what the frame drives, straight to the DOM: the
 * frame's box, its shadow's, the outline's size, the masks of the windows under it and of the page's own content.
 * [resizeEnd] commits it (a new WebWin: one render, every derived prop exact). A Preact render diffs against its last
 * vnode, never the DOM, and each value written here is the one that render would write, so the two never disagree.
 * false: a move that changes more (a maximised frame's restore): [update] it.
 */
function resizeLive(id: number, next: { x: number; y: number; w: number; h: number }): boolean {
  const w = webWins.peek().find((v) => v.id === id);
  const frame = document.querySelector<HTMLElement>(`.webwindow[data-wwid="${id}"]`);
  if (!w || !frame || !liveable(w)) return false;
  Object.assign(w, next);
  liveSized.add(id);
  writeFrame(frame, w);
  cutAll(frame.closest<HTMLElement>(".page-windows"), windowsHere(w.page));
  const under = frame.closest(".page")?.querySelector<HTMLElement>(":scope > .page-under");
  if (under) writeMask(under, underWindows(w.page));
  return true;
}
/**
 * [w]'s drag may go on live: a resize drag's, a floating frame. Its zones' heights wait for the drag's end: the finger is
 * captured, so nothing presses them, and near home's bar they change with every pixel (a render a frame, 12-27).
 */
const liveable = (w: WebWin) => resizing.has(w.id) && !w.restore && !w.quick;

/** [w]'s frame [frame], its shadow and its size outline as its render would write them (RS5c: [resizeLive]). */
function writeFrame(frame: HTMLElement, w: WebWin) {
  setBox(frame, fitted(w));
  const shadow = frame.parentElement?.querySelector<HTMLElement>(`.ww-shadow[data-wwid="${w.id}"]`);
  const b = frameBox(w);
  if (shadow) sliceShadow(shadow, w.id, shadowBox(w));
  sizeLabel(frame, b);
}

/** The size label's text at most this often: a new number every frame can't be read, and each one is a new tile. */
const LABEL_MS = 100;
let labelAt = 0;
let labelTimer = 0;
/** [frame]'s size label at box [b]: now, or once [LABEL_MS] have passed since its last text (the newest size then). */
function sizeLabel(frame: HTMLElement, b: Box) {
  clearTimeout(labelTimer);
  const wait = labelAt + LABEL_MS - performance.now();
  if (wait > 0) return void (labelTimer = window.setTimeout(() => sizeLabel(frame, b), wait));
  labelAt = performance.now();
  const size = frame.querySelector(".ww-outline-size");
  // Its text nodes' data (the size, " × ", the size): Preact keeps these nodes and diffs their text on its next render.
  // RS10: written only when its number changes (a same-value write is still a text change: the label repaints).
  if (size?.firstChild instanceof Text && size.lastChild instanceof Text) {
    const [tw, th] = [String(Math.round(b.w)), String(Math.round(b.h))];
    if (size.firstChild.data !== tw) size.firstChild.data = tw;
    if (size.lastChild.data !== th) size.lastChild.data = th;
  }
}
/**
 * RS6 (11-11, the phone's resize trace: the shadow's element resized every move re-rastered its blur into the page's
 * windows layer, `.page-windows`, 97 tiles over a 1.7 s drag): through a resize drag a window's shadow is a 9-slice of
 * itself as it was at the drag's start - 4 corners moved, 4 edges moved and stretched along their length (a box
 * shadow's edge is the same all along it, so the stretch is exact), each its own composited layer: a move sets 8
 * transforms and repaints nothing. The element keeps its start box until [unslice] at the drag's end (the commit render
 * writes the final one). Not sliced: a shadow masked by a window above it (its mask would cut a piece past its box), or
 * one too small for the corners.
 */
/** A 9-slice corner: the shadow's reach past the frame and the frame's rounded corner with room. */
const S9_IN = 48;
const S9_PIECES = [
  ["nw", 0, 0], ["n", 1, 0], ["ne", 2, 0], ["w", 0, 1], ["e", 2, 1], ["sw", 0, 2], ["s", 1, 2], ["se", 2, 2],
] as const;
const S9 = () => SHADOW_PAD + S9_IN;
type Slice = { el: HTMLElement; x: number; y: number; w: number; h: number; pieces: HTMLElement[] };
const sliced = new Map<number, Slice>();
/** A shadow box [b] the 9-slice's corners fit in. */
const s9Fits = (b: Box) => b.w > 2 * S9() && b.h > 2 * S9();
function sliceShadow(shadow: HTMLElement, id: number, box: Box) {
  let s = sliced.get(id);
  // SH1: a slice of an element that is gone (the window maximised and back: [WindowShadow] remounted), or a box too
  // small for the corners: the whole shadow at [box] (re-sliced from there on a later move).
  if (s && (s.el !== shadow || !s9Fits(box))) (unslice(id, undefined), (s = undefined));
  if (!s) {
    const st = shadow.style;
    const r = { x: parseFloat(st.left), y: parseFloat(st.top), w: parseFloat(st.width), h: parseFloat(st.height) };
    if (st.maskImage || !s9Fits(r) || !s9Fits(box)) return (shadow.classList.remove("sliced"), setBox(shadow, box));
    s = { el: shadow, ...r, pieces: S9_PIECES.map(([, i, j]) => slicePiece(shadow, r, i, j)) };
    shadow.classList.add("sliced");
    sliced.set(id, s);
  }
  const dx = box.x - s.x, dy = box.y - s.y, ew = box.w - s.w, eh = box.h - s.h;
  const sx = (box.w - 2 * S9()) / (s.w - 2 * S9()), sy = (box.h - 2 * S9()) / (s.h - 2 * S9());
  S9_PIECES.forEach(([, i, j], k) => {
    const tx = dx + (i === 2 ? ew : 0), ty = dy + (j === 2 ? eh : 0);
    s.pieces[k].style.transform = `translate(${tx}px, ${ty}px) scale(${i === 1 ? sx : 1}, ${j === 1 ? sy : 1})`;
  });
}
/** One piece of [shadow]'s 9-slice (column [i], row [j]; 1 = the stretched middle) at its start box [r]. */
function slicePiece(shadow: HTMLElement, r: Box, i: number, j: number): HTMLElement {
  const at = (k: number, len: number) => (k === 0 ? 0 : k === 1 ? S9() : len - S9());
  const size = (k: number, len: number) => (k === 1 ? len - 2 * S9() : S9());
  const p = document.createElement("div");
  p.className = "ww-s9";
  const px = at(i, r.w), py = at(j, r.h);
  setBox(p, { x: px, y: py, w: size(i, r.w), h: size(j, r.h) });
  const inner = document.createElement("div");
  inner.className = "ww-s9-in";
  setBox(inner, { x: SHADOW_PAD - px, y: SHADOW_PAD - py, w: r.w - 2 * SHADOW_PAD, h: r.h - 2 * SHADOW_PAD });
  p.append(inner);
  shadow.append(p);
  return p;
}
/** Window [id]'s shadow whole again at frame [w]'s box (the drag's end; the commit render writes the same box). */
function unslice(id: number, w: WebWin | undefined) {
  const s = sliced.get(id);
  if (!s) return;
  sliced.delete(id);
  s.pieces.forEach((p) => p.remove());
  s.el.classList.remove("sliced");
  if (w) setBox(s.el, shadowBox(w));
}
/** Window [w]'s shadow element's box: its frame's and [SHADOW_PAD] round it. */
function shadowBox(w: WebWin): Box {
  const b = frameBox(w);
  return { x: b.x - SHADOW_PAD, y: b.y - SHADOW_PAD, w: b.w + 2 * SHADOW_PAD, h: b.h + 2 * SHADOW_PAD };
}

/**
 * TB3 (gate ww-resize-cost 12-09, RS6 line: the title bar repainted 113x over 120 resize moves - its width followed the
 * frame's, so its background and edge were re-rastered every move): through a resize drag the bar is compositor-only.
 * [barHold], once at the drag's start: the bar's surface (fill, edge, lift) is drawn by its `::before` at a fixed
 * width, the widest the frame can reach (the work area's width, unscaled: `--ww-bar-w`), clipped by the bar's own
 * overflow clip as the bar follows the frame; the bar itself paints nothing then, its label keeps the width it had (no
 * ellipsis laid out again) and the label and controls are layers of their own - the controls follow the frame's right
 * edge by their layer's offset, not a repaint (shell.css TB3). No style write per move ([barFollow] widens the held
 * width only past it: a work area that grew); Preact's render never writes these properties, so a render mid-drag keeps
 * them. [barFree] drops them at the drag's end (one repaint, with the commit render's).
 */
const barsHeld = new Map<number, { bar: HTMLElement; w: number }>();
function barHold(id: number) {
  const w = webWins.peek().find((v) => v.id === id);
  const bar = document.querySelector<HTMLElement>(`.webwindow[data-wwid="${id}"] > .webwindow-title`);
  if (!w || !bar || w.restore || barsHeld.has(id)) return;
  const a = renderLayout().area;
  const held = Math.max(fitted(w).w, Math.ceil((a.right - a.left) / (w.scale ?? 1)));
  // The label keeps its width (read once, at the drag's start): its ellipsis isn't laid out again per move.
  const label = bar.querySelector<HTMLElement>(":scope > .ww-title-label");
  if (label) label.style.maxWidth = `${label.offsetWidth}px`;
  bar.style.setProperty("--ww-bar-w", `${held}px`);
  bar.classList.add("ww-bar-held");
  barsHeld.set(id, { bar, w: held });
}
/** Window [id]'s held bar at frame width [fw] (frame px): wider than it was held for, held wider (one repaint). */
function barFollow(id: number, fw: number) {
  const h = barsHeld.get(id);
  if (!h || fw <= h.w) return;
  h.w = Math.ceil(fw);
  h.bar.style.setProperty("--ww-bar-w", `${h.w}px`);
}
/** The drag's end: window [id]'s bar paints its own surface again. */
function barFree(id: number) {
  const h = barsHeld.get(id);
  if (!h) return;
  barsHeld.delete(id);
  h.bar.style.removeProperty("--ww-bar-w");
  h.bar.classList.remove("ww-bar-held");
  h.bar.querySelector<HTMLElement>(":scope > .ww-title-label")?.style.removeProperty("max-width");
}

/** Windows resized live ([resizeLive]) since their drag began: [resizeEnd] commits them. */
const liveSized = new Set<number>();
const setBox = (el: HTMLElement, b: { x: number; y: number; w: number; h: number }) => {
  el.style.left = `${b.x}px`;
  el.style.top = `${b.y}px`;
  el.style.width = `${b.w}px`;
  el.style.height = `${b.h}px`;
};
/** [m] on [el]'s inline style where it differs (the same value again is no style change: no restyle). */
function writeMask(el: HTMLElement, m: Record<string, string> | undefined) {
  for (const p of MASK_PROPS) if (el.style[p] !== (m?.[p] ?? "")) el.style[p] = m?.[p] ?? "";
}

/** The outline's snapped sides for frame [r]; a haptic tick as a side snaps (RZ4). */
function showSnap(id: number, r: { w: number; h: number }, k: number, a: Area) {
  const on = (len: number, span: number) => SNAP_PARTS.some((n) => Math.abs(len - (span - (n - 1) * TILE_GAP) / n / k) < 0.5);
  const snapped = (on(r.w, a.right - a.left) ? "w" : "") + (on(r.h, a.bottom - a.top) ? "h" : "");
  const was = resizeView.value;
  if (was?.id === id && was.snapped === snapped) return;
  if (snapped && snapped !== was?.snapped) hapticTick();
  resizeView.value = { id, snapped };
}

/** A hold this long, still, on the app's own drag (its tab strip): the tile menu - PowOS's frame features for it. */
const HOLD_MS = 500;

/** An app's own frame drag in progress ("webwindows.moveresize"), by window id: the Body's pointer drives it. */
interface AppDrag {
  edges: string;
  start: Grab | null;
  moved: boolean;
  hold: number;
}
const appDrags = new Map<number, AppDrag>();

/** An edge zone's press this near (frame px) a corner resizes from that corner (RZ2: the strips' ends are the corner's). */
const CORNER_ALONG = 24;

/** GR1: how far (screen px) a bottom corner's zone reaches in over the frame's corner, under its drawn grip (shell.css). */
export const CORNER_IN = 14;

/** The sides a press [e] on edge zone [side] resizes: a strip's end near a corner is that corner. */
function sideAt(side: string, e: PointerEvent): string {
  if (side.length === 2) return side;
  const f = (e.currentTarget as HTMLElement).parentElement!.getBoundingClientRect();
  const near = (v: number, lo: number, hi: number) => (v < lo + CORNER_ALONG ? 0 : v > hi - CORNER_ALONG ? 1 : -1);
  if (side === "e" || side === "w") return (["n", "s"][near(e.clientY, f.top, f.bottom)] ?? "") + side;
  return side + (["w", "e"][near(e.clientX, f.left, f.right)] ?? "");
}

/**
 * RZ7: a press on an outer zone that lands on ANOTHER window's bar is that window's - the zone is invisible, the bar
 * under it is what the finger sees. Cascaded windows sit 32 dp apart ([cascade]), exactly a zone's depth, so the newer
 * window's top zone covered the whole visible strip of the one under it - its bar and its close button: a tap there
 * grabbed the newer window instead (window-bench 11-08: the storm's closes missed, the apps stayed open and their next
 * launches only raised them - "NOT LOADING storm 6 kate"). Now a button under the press is pressed, else that window
 * comes on top (a bar tap's switch). true: passed on (no resize). [other]: what the press lies over ([otherUnder]).
 * RZ8 (ww-shadow.sh 11-23: Chrome under the Calculator's west zones - its w and nw drags raised Chrome, nothing
 * resized): over another window's BODY the zone is the window on top's, as on any desktop - a drag resizes it; only a
 * tap there (never past [SLOP]) still brings that window on top ([tapUnder]).
 */
function zonePassedOn(other: ReturnType<typeof otherUnder>): boolean {
  if (!other || !other.under.closest(".webwindow-title")) return false;
  const button = other.under.closest<HTMLElement>("button");
  if (button && other.el.contains(button)) button.click();
  else raise(Number(other.el.dataset.wwid));
  return true;
}

/** The topmost element under a zone press [e] that isn't its own window's, and the other window it is in, if any. */
function otherUnder(e: PointerEvent): { under: Element; el: HTMLElement } | null {
  const own = (e.currentTarget as HTMLElement).closest(".webwindow");
  const under = document.elementsFromPoint(e.clientX, e.clientY).find((el) => !own?.contains(el));
  const el = under?.closest<HTMLElement>(".webwindow[data-wwid]");
  return under && el ? { under, el } : null;
}

/** RZ8: the window a zone press lies over (its body: [zonePassedOn] took its bar), raised if the press is a tap. */
function tapUnder(other: ReturnType<typeof otherUnder>): number | null {
  const id = Number(other?.el.dataset.wwid);
  return Number.isFinite(id) && id > 0 ? id : null;
}

/**
 * On an element that must get every finger pressed on it. The phone's WebView moves a touch to the nearest element that
 * answers a click (its touch adjustment, ~20 px around), and one with pointer handlers only is not such an element: a
 * press on a window's bottom edge, 7 px above home's bar, was the bar's and opened the launcher (12-27).
 */
const takesTouch = () => {};

/**
 * A resize grab (RZ2): an invisible zone OUTSIDE the frame - 32 dp along each edge, 48x48 dp off each corner - so it
 * never covers the app or the bar's buttons (the bottom corners also reach CORNER_IN in, under their drawn grips: GR1,
 * and so does the bottom edge of a window that stands on home's bar: GR2, [zoneIn]); a higher window's content is over a lower window's zones (z order: the
 * DOM's hit test). The frame follows the finger, the app's size paced ([pace]: RS1), the final on release; a haptic
 * tick on the grab, the live size outline ([resizeView]) while it lasts, tile sizes snapped to ([snapLen]: RZ4).
 */
function Edge({ id, side, height, inward }: { id: number; side: (typeof EDGES)[number]; height?: string; inward?: string }) {
  const start = useRef<(Grab & { side: string; under: number | null }) | null>(null);
  const stop = (e: PointerEvent) => {
    const s = start.current;
    if (!s) return;
    e.stopPropagation();
    start.current = null;
    resizeLetGo(id);
    // RZ8: a tap (never past the slop) over a lower window's body is that window's switch, as before RZ8.
    if (s.under != null && e.type === "pointerup" && Math.hypot(e.clientX - s.px, e.clientY - s.py) < SLOP) raise(s.under);
  };
  return (
    <div
      class={`ww-edge ww-edge-${side}`}
      style={{ height, top: inward && `calc(100% - ${inward})` }}
      onClick={takesTouch}
      onPointerDown={(e) => {
        e.stopPropagation();
        // What it lies over and which sides it grabs are read once, before the press changes anything: read again after
        // the raise and the grips they made a second style pass and hit test (the phone, 12-27: 5-13 ms on the press).
        const other = otherUnder(e);
        const sides = sideAt(side, e);
        if (zonePassedOn(other)) return;
        const win = webWins.value.find((w) => w.id === id);
        if (!win) return;
        raise(id);
        flashGrips(id);
        capture(e);
        if (tiledOn(id) != null) untile(id, "keep");
        start.current = { px: e.clientX, py: e.clientY, x: win.x, y: win.y, w: win.w, h: win.h, side: sides, under: tapUnder(other) };
        hapticTick();
        [...ending.keys()].forEach(settle);
        resizeView.value = { id, snapped: "" };
        resizeStart(id);
        oneFinger.set(id, () => ((start.current = null), (resizeView.value = null), resizeEnd(id)));
      }}
      onPointerMove={(e) => {
        const s = start.current;
        if (!s) return;
        e.stopPropagation();
        resizeBy(id, { ...s, k: webWins.value.find((w) => w.id === id)?.scale ?? 1 }, e);
      }}
      onPointerUp={stop}
      onPointerCancel={stop}
    />
  );
}

const CORNERS = ["se", "sw", "ne", "nw"] as const;

/** RZ6 (the user, 10-31: "We just need to show this briefly ... like when we activate the windows"): how long the grips show. */
export const GRIPS_MS = 1500;
/** The window whose corner grips show now ([flashGrips]); null: none (the zones stay live without them). */
export const gripsOn = signal<number | null>(null);
let gripsTimer = 0;

/** Shows window [id]'s grips for [GRIPS_MS] (an activation, a press on its edge zones), then they fade out. */
export function flashGrips(id: number) {
  gripsOn.value = id;
  clearTimeout(gripsTimer);
  gripsTimer = window.setTimeout(() => {
    if (gripsOn.peek() === id) gripsOn.value = null;
  }, GRIPS_MS);
}

// A window coming to the front (opened, raised, focused): its grips flash.
let frontId: number | undefined;
effect(() => {
  const top = webWins.value.at(-1)?.id;
  if (top === frontId) return;
  frontId = top;
  if (top != null) flashGrips(top);
});

/** The screen's system strips (px from the top / bottom): the status bar's and the gesture bar's, 24 px at least. */
function systemStrips(): { top: number; bottom: number } {
  return renderLayout().strips;
}

function readStrips(): { top: number; bottom: number } {
  const css = getComputedStyle(document.documentElement);
  const inset = (name: string) => parseFloat(css.getPropertyValue(name)) || 0;
  return { top: Math.max(24, inset("--inset-top")), bottom: Math.max(24, inset("--inset-bottom")) };
}

/**
 * RZ5: zone [side]'s height clamped out of the system strips (frame px at scale [k]): an n/ne/nw zone never reaches
 * into the status strip, an s/se/sw one never into the bottom gesture area or under home's bar or dock - those touches
 * stay theirs. Undefined: the zone's own size (CSS).
 */
function zoneHeight(win: WebWin, side: string): string | undefined {
  const k = win.scale ?? 1;
  const strips = systemStrips();
  const { origin, area } = renderLayout();
  const top = origin.y + win.y;
  const zone = side.length === 2 ? 48 : 32;
  if (side.startsWith("n")) {
    const room = Math.max(0, top - strips.top);
    return room < zone ? `${room / k}px` : undefined;
  }
  if (side.startsWith("s")) {
    const room = Math.max(0, Math.min(innerHeight - strips.bottom, area.bottom) - (top + win.h * k));
    // GR1: a bottom corner's square starts CORNER_IN screen px inside the frame (shell.css), so it keeps that part.
    const inset = side.length === 2 ? CORNER_IN : zoneIn(win, side);
    return room < zone ? `${(room + inset) / k}px` : undefined;
  }
  return undefined;
}

/**
 * GR2: how far (screen px) the bottom edge's zone reaches in over the frame: CORNER_IN for a window standing on home's
 * foot (its bar or dock), 0 for any other. The zone below such a window is the bar's: a drag up from there opened the
 * launcher and the window's bottom edge could never be moved again (ww-shadow on the phone, 12-27).
 */
function zoneIn(win: WebWin, side: string): number {
  if (side !== "s") return 0;
  const { origin, area } = renderLayout();
  return area.bottom - (origin.y + win.y + win.h * (win.scale ?? 1)) < CORNER_IN ? CORNER_IN : 0;
}

/** RZ1: a corner's grip - a short arc hugging the frame's rounded corner, outside it (drawn; the zone takes the press). */
function Grip({ corner }: { corner: (typeof CORNERS)[number] }) {
  return (
    <svg class={`ww-grip ww-grip-${corner}`} viewBox="0 0 22 22" aria-hidden="true">
      <path d="M19 2A17 17 0 0 1 2 19" />
    </svg>
  );
}

/**
 * WX1: the ⇄ hint on a snapped half's inner edge, beside the divider's pill (centre-right of a left half...): round
 * glass, shown and faded with the grips (RZ6: [flashGrips]), its hit area only its circle and nothing while faded.
 * A tap swaps the two sides ([swapWindow]); its grips flash again so it stays to swap back.
 */
function SwapHint({ win }: { win: WebWin }) {
  const edge = swapEdge(win);
  if (!edge) return null;
  return (
    <button
      class={`ww-swap tile ww-swap-${edge}`}
      aria-label="Swap sides"
      onPointerDown={(e) => e.stopPropagation()}
      onPointerUp={(e) => {
        e.stopPropagation();
        swapWindow(win.id);
        flashGrips(win.id);
      }}
    >
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d={edge === "e" || edge === "w" ? "M4 8h15l-4-4M20 16H5l4 4" : "M8 20V5L4 9M16 4v15l4-4"} />
      </svg>
    </button>
  );
}

/**
 * A free window's 8 resize zones and 4 grips: only its id, so a frame of its own move or resize (the window re-renders)
 * leaves them, and their arrays' Fragments, alone (render scan 10-31: all 8 Edges, 4 Grips every frame).
 */
/** The top/bottom zones' heights near the system strips ([zoneHeight]), as one string: [Handles] re-renders only
 *  when one of them changes, not on every frame of a drag. */
const zoneKey = (win: WebWin) => EDGES.map((side) => `${zoneHeight(win, side) ?? ""}/${zoneIn(win, side) / (win.scale ?? 1)}`).join("|");

const Handles = memo(function Handles({ id, zones }: { id: number; zones: string }) {
  const at = zones.split("|").map((z) => z.split("/"));
  return (
    <>
      {EDGES.map((side, i) => <Edge key={side} id={id} side={side} height={at[i][0] || undefined} inward={at[i][1] === "0" ? undefined : `${at[i][1]}px`} />)}
      {CORNERS.map((c) => <Grip key={c} corner={c} />)}
    </>
  );
});

/**
 * RZ4: the live size outline round a frame being resized, its size (screen px) in it; brighter on a snapped tile size.
 * RS7 (ww-resize 12-01, kate edge 87 missed vsyncs; gate ww-resize-cost: `.ww-outline` repainted 182x at 32% of the
 * page over 180 moves, beside the frame's own 180x at 31%): its ring is the FRAME's CSS outline now (shell.css RS7,
 * `.ww-resizing` / `.ww-snapped`), painted with the frame repaint each move already costs; this element only holds the
 * label, so its own layer paints nothing as the frame grows.
 */
function ResizeOutline({ win, leaving }: { win: WebWin; leaving: boolean }) {
  const k = win.scale ?? 1;
  const v = resizeView.value;
  return (
    <div class={`ww-outline ${v?.snapped ? "snapped" : ""} ${leaving ? "leaving" : ""}`}>
      <span class="ww-outline-size tile">
        {Math.round(win.w * k)} × {Math.round(win.h * k)}
      </span>
    </div>
  );
}

/**
 * WS1: a window's drop shadow, the widgets' lift but deeper (it floats higher), the focused one's stronger: its own
 * element under the frame, so the frame's mask (a higher window's hole) never cuts it; masked itself where the windows
 * above it are (a lower window's shadow never darkens a higher one's app). Outside the frame only: never on its app.
 */
function WindowShadow({ win, z, focused }: { win: WebWin; z: number; focused: boolean }) {
  if (win.restore) return null;
  // SH1 (the user, 11-23: "The shadow is not positioned correctly when I'm resizing a window"): while it is a 9-slice
  // (RS6), a render mid-drag (a snap, the grips' fade, a move near a system strip) keeps the slice's box and class -
  // its pieces are placed from that box, so writing the live box here moved them all by the drag so far (and a class
  // write dropped "sliced": the whole shadow showed at the render's box beside the pieces).
  const s = sliced.get(win.id);
  const b = s ?? shadowBox(win);
  // RS8: a sliced shadow's pieces draw the resize ring (shell.css), the accent on a snapped tile size.
  const v = resizeView.value;
  const snapped = !!s && v?.id === win.id && !!v.snapped;
  const style = {
    left: `${b.x}px`,
    top: `${b.y}px`,
    width: `${b.w}px`,
    height: `${b.h}px`,
    zIndex: 20 + z,
    // Its mask (the windows above it): WebWindowsOn's cutAll, after the render.
  };
  return (
    <div class={`ww-shadow ${focused ? "focused" : ""} ${reflowing.value === win.page ? "ww-reflow" : ""} ${s ? "sliced" : ""} ${snapped ? "ww-snapped" : ""}`} data-wwid={win.id} style={style}>
      <div class="ww-shadow-cast" style={{ inset: `${SHADOW_PAD}px` }} />
    </div>
  );
}
/** How far past the frame its shadow's element reaches (its blur and offset fit in it). */
const SHADOW_PAD = 64;

type TouchAction = "down" | "move" | "up" | "cancel";

/** A finger on [win]'s body [el], to its app in the app's own pixels. */
function sendTouch(win: WebWin, el: HTMLDivElement | null, e: PointerEvent, touch: { action: TouchAction; finger: number }) {
  e.stopPropagation();
  touchedAt.set(win.id, Date.now());
  const r = el?.getBoundingClientRect();
  // The body's on-screen scale as measured (its own scale times every ancestor's: the page's zoom, a swipe), the same
  // as entry()'s: dividing by win.scale alone put presses in the wrong place at a page zoom (x0.53).
  const s = el && el.offsetWidth ? r!.width / el.offsetWidth : (win.scale ?? 1);
  // TT1: the touch's own time (epoch ms) - the host injects it with that eventTime, so a quick tap stays a tap.
  // Read back from now, not from performance.timeOrigin: performance.now() stands still while the phone sleeps, so that
  // sum fell behind by all the sleep since the page loaded, and past 5 s the host drops it (TouchTime.MAX_AGE_MS).
  const t = Date.now() - (performance.now() - e.timeStamp);
  if (r && win.id >= 0) void powos.webwindows?.input(win.id, touch.action, { x: (e.clientX - r.left) / s, y: (e.clientY - r.top) / s, finger: touch.finger, t });
}

/**
 * The app's place. Live, it paints NOTHING: the page is transparent over it and the app's layer (under home's buffer)
 * shows there. Until its first frame it is a solid placeholder (the app's icon and a quiet progress line on the theme's
 * surface: the manager's LW1), never a hole. A press on it (the DOM's hit test: anything above it in the DOM wins) goes
 * to the app - the window raised, so it is in front and focused, the same for Android and Linux apps.
 */
function Body({ win, body }: { win: WebWin; body: { current: HTMLDivElement | null } }) {
  // PZ1: its fingers down now (pointer id -> finger 0, 1, ...: the lowest free), each sent to the app as that finger.
  const pressed = useRef(new Map<number, number>());
  const toApp = (e: PointerEvent, action: TouchAction, finger = 0) => sendTouch(win, body.current, e, { action, finger });
  const down = (e: PointerEvent) => {
    const p = pressed.current;
    // TB1: a press at an auto-hidden bar's edge may be a pull that slides it in (the app has the touch until then: [edgeMove]).
    if (barAutoHidden(win) && body.current) edgeDown(win.id, e, body.current.getBoundingClientRect().top, rootTokens().inset);
    // A new touch: fingers whose up this body never saw end first (the app's gesture never keeps a stale finger).
    if (e.isPrimary && p.size) (p.clear(), toApp(e, "cancel"));
    const first = !p.size;
    try {
      body.current?.setPointerCapture(e.pointerId);
    } catch {}
    let n = 0;
    while ([...p.values()].includes(n)) n++;
    p.set(e.pointerId, n);
    // TT1: the DOWN goes to the app first; the raise and home's field blur (focus moves, slow host work) after it, so
    // the tap's DOWN never queues behind them on the host (12-03: a tap's DOWN and UP 2.8 s apart = a long press).
    toApp(e, "down", n);
    if (first) (raise(win.id), blurHomeField());
    if (n === 0)
      oneFinger.set(win.id, () => {
        if (!p.size) return;
        p.clear();
        toApp(e, "cancel");
      });
  };
  // T2b: a modal dialog of this window is up - the press raises it (optimistic), the app gets none of it.
  const press = (e: PointerEvent) => (pressToModal(win.id) ? e.stopPropagation() : down(e));
  bodyFinger.set(win.id, press);
  // TB1: the pull that slides the bar in is taken from the app. Asked at the UP too: a quick swipe on a busy page can
  // have no move between its DOWN and UP.
  const pulled = (e: PointerEvent) => {
    if (!edgeMove(e.pointerId, e.clientY)) return false;
    if (pressed.current.size) (pressed.current.clear(), toApp(e, "cancel"));
    return true;
  };
  const end = (e: PointerEvent, action: "up" | "cancel") => {
    if (action === "up" && pulled(e)) return;
    edgeEnd(e.pointerId);
    const n = pressed.current.get(e.pointerId);
    if (n === undefined) return;
    pressed.current.delete(e.pointerId);
    // A cancel ends the app's whole gesture (the host's ACTION_CANCEL is every finger's).
    if (action === "cancel") pressed.current.clear();
    if (n === 0 && appDragEnd(win.id, e, action === "cancel")) return;
    toApp(e, action, n);
  };
  const icon = iconOf(win.key);
  return (
    <div
      class={`webwindow-body ${win.live ? "live" : "placeholder"}`}
      ref={body}
      style={{ flex: 1, touchAction: "none", ...previewOf(win.id) }}
      onClick={takesTouch}
      onPointerDown={press}
      onPointerMove={(e) => {
        if (pulled(e)) return;
        const n = pressed.current.get(e.pointerId);
        if (n !== undefined && !(n === 0 && appDragMove(win.id, e))) toApp(e, "move", n);
      }}
      onPointerUp={(e) => end(e, "up")}
      onPointerCancel={(e) => end(e, "cancel")}
    >
      {!win.live && <Placeholder win={win} icon={icon} />}
    </div>
  );
}

/** Until its first frame: its icon and a progress line; one that couldn't start (LW3) says so, with a close. */
function Placeholder({ win, icon }: { win: WebWin; icon: string | undefined }) {
  return (
    <div class={`ww-placeholder ${win.failed ? "failed" : ""}`}>
      {icon && <img class="ww-placeholder-icon" src={icon} alt="" draggable={false} />}
      {!win.failed && <div class="ww-progress" />}
      {!win.failed && <WaitLine win={win} />}
      {win.failed && <div class="ww-failed-text">Couldn't start {win.label}. {win.failed}</div>}
      {win.failed && (
        <button class="ww-failed-close" onPointerDown={(e) => e.stopPropagation()} onClick={(e) => (e.stopPropagation(), close(win.id))}>
          Close
        </button>
      )}
    </div>
  );
}

/** Under the progress line: Steam's phase, else a tap's launch time ([Starting]). */
function WaitLine({ win }: { win: WebWin }) {
  if (win.phase) return <div class="ww-phase">{win.phase}</div>;
  return win.since != null ? <Starting since={win.since} /> : null;
}

/** A launch still going: "Starting - N s", counting up while its process tree runs (the host says when it ends). */
function Starting({ since }: { since: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  return <div class="ww-phase">Starting - {Math.max(0, Math.round((now - since) / 1000))} s</div>;
}

/**
 * The app's own frame drag ([appDrags]) with this body's pointer: true = the move was the frame's (the host stopped
 * sending the touch to the app). Its first move is the start; a move as the bar's drag (untiles, clamped), a resize as
 * an edge grab. Held still for [HOLD_MS] from its start: the tile menu instead (PowOS's frame features without a bar).
 */
function appDragMove(id: number, e: PointerEvent): boolean {
  const d = appDrags.get(id);
  if (!d) return false;
  e.stopPropagation();
  const w = webWins.value.find((v) => v.id === id);
  if (!w) return true;
  if (!d.start) {
    d.start = { px: e.clientX, py: e.clientY, x: w.x, y: w.y, w: w.w, h: w.h };
    d.hold = window.setTimeout(() => {
      if (appDrags.get(id) !== d || d.moved) return;
      appDrags.delete(id);
      // A long press opening a menu (§7), as home's.
      hapticTick();
      tileMenu.value = id;
    }, HOLD_MS);
    return true;
  }
  const dx = e.clientX - d.start.px;
  const dy = e.clientY - d.start.py;
  if (!d.moved && Math.hypot(dx, dy) < SLOP) return true;
  if (!d.moved) appDragBegins(id, d.edges);
  d.moved = true;
  if (d.edges === "move") update(id, { ...clampPlace(d.start.x + dx, d.start.y + dy, w.w), restore: undefined });
  else resizeBy(id, { ...d.start, side: d.edges, k: w.scale ?? 1 }, e);
  return true;
}

/** An app's own frame drag's first move: a tiled window untiled; a resize's app size paced from now (RS1). */
function appDragBegins(id: number, edges: string) {
  if (tiledOn(id) != null) untile(id, "keep");
  if (edges !== "move") (settle(id), resizeStart(id));
}

/** The press ended: an app's own frame drag ends with it (let go at an edge: tiled, as the bar's). True: it was one. */
function appDragEnd(id: number, e: PointerEvent, cancelled: boolean): boolean {
  const d = appDrags.get(id);
  if (!d) return false;
  appDrags.delete(id);
  clearTimeout(d.hold);
  e.stopPropagation();
  if (d.edges !== "move") resizeLetGo(id);
  if (!cancelled && d.moved && d.edges === "move") {
    const slot = snapSlot(e.clientX, e.clientY);
    if (slot) tile(id, slot);
  }
  return true;
}

/**
 * The window: an element of its page (it slides with it, sits in z by DOM order). Its frame, bar and edges paint
 * here; over its body the page is transparent (the app's layer). A lower window is masked where a higher window is
 * (the app's pixels are under home's buffer, so DOM there would paint over that app, or show through its bar's glass).
 */
// RS5: memo - a window whose props (its WebWin, z, the windows above) didn't change skips another window's resize or
// move frame (render scan 11-08: all four windows' AppWindowEl and SwapHint rendered on each move of one); its signals
// (resizeView, tileMenu, grips, tilings ...) still re-render it on their own.
const WebWindowEl = memo(function WebWindowEl({ win, z, focused }: { win: WebWin; z: number; focused: boolean }) {
  if (win.quick) return <QuickEl win={win} z={z} />;
  return <AppWindowEl win={win} z={z} focused={focused} />;
});

function AppWindowEl({ win, z, focused }: { win: WebWin; z: number; focused: boolean }) {
  const body = useRef<HTMLDivElement>(null);
  const pinch = usePinch(win);
  // SC1: a pinch's scale zooms the whole frame (bar and body); the app keeps its size (sizeOf sends the layout size).
  const s = win.scale ?? 1;
  // KB1: above the keyboard while it types into this window (the app's size follows the body's).
  const fit = fitted(win);
  const frame = {
    position: "absolute",
    left: `${fit.x}px`,
    top: `${fit.y}px`,
    width: `${fit.w}px`,
    height: `${fit.h}px`,
    transform: s === 1 ? undefined : `scale(${s})`,
    transformOrigin: "0 0",
    zIndex: 20 + z,
    display: "flex",
    flexDirection: "column",
    // Its mask (the windows above it): WebWindowsOn's cutAll, after the render.
  } as const;
  const free = !win.restore && tiledOn(win.id) == null;
  const sizing = resizeView.value?.id === win.id;
  // The outline and the tile menu leave on the spring (§6: both were gone in one frame).
  const outline = usePresence(sizing);
  const menu = usePresence(tileMenu.value === win.id);
  const auto = barAutoHidden(win);
  const cls = frameClass(win, focused, sizing, auto);
  return (
    <>
      <WindowShadow win={win} z={z} focused={focused} />
      <div class={cls} data-wwid={win.id} data-z={z} style={{ ...frame, "--ww-k": s }} {...pinch}>
        {(!win.ownFrame || orphaned(win.id)) && <TitleBar win={win} auto={auto} />}
        <Body win={win} body={body} />
        <FreeEdges win={win} free={free} />
        <SwapHint win={win} />
        {outline.on && <ResizeOutline win={win} leaving={outline.leaving} />}
        {menu.on && <TileMenu win={win} leaving={menu.leaving} />}
        <ModalScrim id={win.id} />
      </div>
    </>
  );
}

/** A free window's resize edges and grips; none while it waits on a modal dialog (T2b modal parent). */
function FreeEdges({ win, free }: { win: WebWin; free: boolean }) {
  return free && modalIdOf(win.id) == null ? <Handles id={win.id} zones={zoneKey(win)} /> : null;
}

/**
 * T2b modal parent: a modal dialog of window [id] is up - its frame dimmed (a scrim in the page over the app's layer;
 * the app's buffer is untouched). Its bar and buttons raise the dialog (TitleBar, Controls), its body's presses too
 * (Body's pressToModal). The dialog closed: the scrim goes and the window is the user's again.
 */
function ModalScrim({ id }: { id: number }) {
  return modalIdOf(id) != null ? <div class="ww-modal-scrim" aria-hidden="true" /> : null;
}

/** TS1: a tiled window's body during its zoom pinch: scaled about its top left (the host draws its layer so). */
function previewOf(id: number) {
  const p = zoomPreview.value;
  return p?.id === id && p.k !== 1 ? { transform: `scale(${p.k})`, transformOrigin: "0 0" } : {};
}

/**
 * The frame element's classes: maximised, live, focused (the top window: its grips, RZ1), being resized; TB1 [auto]:
 * its bar auto-hides, and is slid in now.
 */
function frameClass(win: WebWin, focused: boolean, sizing: boolean, auto: boolean): string {
  const shown = auto && barReveal.value === win.id;
  const on: [boolean, string][] = [[!!win.restore, "maximised"], [!!win.live, "live"], [focused, "focused"], [sizing, "ww-resizing"], [sizing && !!resizeView.value?.snapped, "ww-snapped"], [gripsOn.value === win.id, "ww-grips"], [reflowing.value === win.page, "ww-reflow"], [zoomPreview.value?.id === win.id, "ww-zooming"], [auto, "ww-bar-auto"], [shown, "ww-bar-shown"]];
  return ["webwindow", ...on.filter(([b]) => b).map(([, c]) => c)].join(" ");
}

/** A window's whole frame (bar and body) in its page's px (the model; scaled about its top left). */
export function frameBox(w: WebWin): Box {
  const s = w.scale ?? 1;
  const f = fitted(w);
  return { x: f.x, y: f.y, w: f.w * s, h: f.h * s };
}

// ---- KB1: the window being typed into ends at the keyboard's top (ui/kbfit.ts says why) ----------------------------

/** The keyboard's top (viewport CSS px; Infinity: none), from home's insets - the keyboard shows over home's window. */
export const kbTop = signal(Infinity);
powos.on("system.insets", (i: { keyboard?: number } | null) => {
  const top = keyboardTop(i?.keyboard, innerHeight);
  if (top !== kbTop.peek()) console.info(`[kb] keyboard ${Number.isFinite(top) ? `top at ${Math.round(top)} of ${innerHeight}` : "down"}`);
  kbTop.value = top;
});

/**
 * The window the keyboard types into, or null: home's own field has it (a focused editable outside every window), or
 * no keyboard. A field in a window's DOM (a quick page) names that window; otherwise the top window of the page on
 * screen - a press on a body raises its window, and that press is what gave its app the keyboard (WebWindows.homeIme).
 * Full-screen and PiP windows are Android's own windows on the phone's screen: the keyboard insets them natively.
 */
function typingWindow(): number | null {
  if (!Number.isFinite(kbTop.value)) return null;
  const el = document.activeElement as HTMLElement | null;
  if (el && document.hasFocus() && el.matches?.("input, textarea, [contenteditable]:not([contenteditable=false])")) {
    const own = el.closest<HTMLElement>(".webwindow[data-wwid]");
    return own ? Number(own.dataset.wwid) : null;
  }
  const page = shownPage();
  const top = webWins.value.findLast((w) => w.page === page && !w.minimised && !w.pip && !w.pending && !hiddenTab(w.id));
  return top && !top.full ? top.id : null;
}

/**
 * A press on a window's body takes typing away from home's own field (the app gets the keyboard: WebWindows.homeIme),
 * so [typingWindow] never reads a stale home field as home typing and leaves the app under the keyboard.
 */
function blurHomeField() {
  const el = document.activeElement as HTMLElement | null;
  if (el?.matches?.("input, textarea, [contenteditable]") && !el.closest(".webwindow")) el.blur();
  applyHomeKeyboard();
}

// KB2 (ui/kbhome.ts): home takes the keyboard's inset only while it types itself - typing into a window, home stays
// put and that window alone fits. Again whenever who types changes with the keyboard up: the keyboard, the windows, the
// page on screen (the effect), a field focused or left (focus moves no signal).
setWindowTyping(() => typingWindow() != null);
effect(() => {
  void kbTop.value;
  void webWins.value;
  applyHomeKeyboard();
});
addEventListener("focusin", applyHomeKeyboard);
addEventListener("focusout", () => queueMicrotask(applyHomeKeyboard));

/** [w]'s frame as shown: its own, or (KB1) fitted above the keyboard while it is the window being typed into. */
export function fitted(w: WebWin): { x: number; y: number; w: number; h: number } {
  if (!Number.isFinite(kbTop.value) || w.full || typingWindow() !== w.id) return w;
  const top = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--inset-top")) || 0;
  return fitAboveKeyboard(w, w.scale ?? 1, { kbTop: kbTop.value, originY: renderLayout().origin.y, topLimit: top, minH: MIN_H });
}

/**
 * A CSS mask that leaves out [cut] (whole windows: the body is the app's layer, and the bar's glass must show what is
 * UNDER home's surface - the wallpaper, a lower app - blurred, never the page's own widget pixels) from an element at [at] in the page (page px; [at].s: the element's
 * own scale, the mask is in its unscaled box): the whole box minus each body. Undefined: nothing to cut.
 */
export function holes(cut: WebWin[], at: { x: number; y: number; s: number }, radius = 0): Record<string, string> | undefined {
  if (!cut.length) return undefined;
  if (radius > 0) return roundHoles(cut, at, radius);
  const full = "linear-gradient(black, black)";
  const boxes = cut.map(holeOf).map((b) => ({ x: (b.x - at.x) / at.s, y: (b.y - at.y) / at.s, w: b.w / at.s, h: b.h / at.s }));
  return {
    maskImage: [full, ...boxes.map(() => full)].join(", "),
    maskSize: ["100% 100%", ...boxes.map((b) => `${px(b.w)}px ${px(b.h)}px`)].join(", "),
    maskPosition: ["0 0", ...boxes.map((b) => `${px(b.x)}px ${px(b.y)}px`)].join(", "),
    maskRepeat: "no-repeat",
    maskComposite: ["subtract", ...boxes.map(() => "add")].join(", "),
  };
}

/** The windows' corner radius (shell.css `.webwindow`, `--radius`), CSS px. */
const cornerRadius = () => parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--radius")) || 0;

/**
 * [holes] with corners of [radius] page px, each a device px inside the window's edge (no lit hairline between the two
 * layers): a cross of two boxes and a disc in each corner. Six mask images a window, so only where a square corner
 * would show ([cutAll]: a window dimmed under its modal dialog), never on every window under a drag.
 */
function roundHoles(cut: WebWin[], at: { x: number; y: number; s: number }, radius: number): Record<string, string> {
  const full = "linear-gradient(black, black)";
  const inset = 1 / (devicePixelRatio || 1);
  const parts = [{ image: full, size: "100% 100%", pos: "0 0" }];
  for (const b of cut.map(holeOf)) {
    const x = (b.x + inset - at.x) / at.s;
    const y = (b.y + inset - at.y) / at.s;
    const w = (b.w - 2 * inset) / at.s;
    const h = (b.h - 2 * inset) / at.s;
    const r = Math.max(0, Math.min(radius / at.s, w / 2, h / 2));
    const add = (image: string, l: number, t: number, [bw, bh]: [number, number]) =>
      parts.push({ image, size: `${px(bw)}px ${px(bh)}px`, pos: `${px(l)}px ${px(t)}px` });
    add(full, x + r, y, [w - 2 * r, h]);
    add(full, x, y + r, [w, h - 2 * r]);
    const disc = `radial-gradient(circle closest-side, black calc(100% - 0.5px), transparent)`;
    for (const l of [x, x + w - 2 * r]) for (const t of [y, y + h - 2 * r]) add(disc, l, t, [2 * r, 2 * r]);
  }
  return {
    maskImage: parts.map((p) => p.image).join(", "),
    maskSize: parts.map((p) => p.size).join(", "),
    maskPosition: parts.map((p) => p.pos).join(", "),
    maskRepeat: "no-repeat",
    maskComposite: parts.map((_, i) => (i ? "add" : "subtract")).join(", "),
  };
}

/** The page's own content (widgets, apps, its glass) masked where its windows are: grid.tsx's .page-under. */
export function underWindows(page: number): Record<string, string> | undefined {
  return holes(
    webWins.value.filter((w) => w.page === page && !w.minimised && !w.full && !hiddenTab(w.id) && holed(w, 0)),
    { x: 0, y: 0, s: 1 },
  );
}

/**
 * For the compositor's glass (nativeglass.ts): the windows (bar and body) on screen (viewport CSS px, l t r b) above a
 * surface in [el] (a window's own bar: the windows above that one; page content: every window on its page; anything
 * outside the pages: none). A surface one of them overlaps is blurred on the host's layer under the windows.
 */
export function bodiesOver(el: Element, seen?: Map<Element, [number, Clip][]>): Clip[] {
  const page = el.closest(".page");
  if (!page) return [];
  const own = el.closest<HTMLElement>(".webwindow[data-wwid]");
  const z = own ? Number(own.dataset.z) : -1;
  // RS5: one measure's surfaces share their page's windows ([seen], per measure): each window's rect read once a
  // measure, not once per surface (11-08, the glass stand-in in ww-resize-cost: 118-182 rect reads a resize move).
  let wins = seen?.get(page);
  if (!wins) {
    wins = [...page.querySelectorAll<HTMLElement>(".webwindow[data-wwid]")].map((w) => {
      const b = w.getBoundingClientRect();
      return [Number(w.dataset.z), [b.left, b.top, b.right, b.bottom]];
    });
    seen?.set(page, wins);
  }
  return wins.filter(([wz]) => wz > z).map(([, c]) => c);
}
// To the glass (nativeglass.ts reads it; an import either way would close a module cycle through apps/native.ts).
(globalThis as { __wwCutouts?: typeof bodiesOver }).__wwCutouts = bodiesOver;

// ---- plan 2.3: the layout record (docs/WEB_WINDOWS.md "The host snapshot") ------------------------------------------
// The page owns layout; the host keeps a copy it never reads, so a reloaded page can rebuild it (2.4, 2.7). One record
// per window the host knows (id >= 0) and one per home page with a tiling or a tab group. Written [LAYOUT_QUIET] ms
// after the last change (a drag or resize writes once, at its end - never per frame), and only what changed.

/** Window [id]'s record: its page, frame, the frame to restore to (maximised), its floating frame before a tile, its
 * scale, minimised, its tile (layout + slot index) and its tab group (ids in tab order + the shown tab). */
export interface WindowLayout {
  v: 1;
  page: number;
  frame: { x: number; y: number; w: number; h: number };
  restore?: { x: number; y: number; w: number; h: number };
  untiled?: { x: number; y: number; w: number; h: number };
  scale?: number;
  minimised?: true;
  tile?: { layout: Layout; slot: number };
  tab?: { ids: number[]; active: number };
}
/** Home page [page]'s record: its tiling and the tab groups of its windows. */
export interface PageLayout {
  v: 1;
  tiling?: Tiling;
  tabs: Stack[];
}

export const LAYOUT_QUIET = { ms: 400 };
const sentWin = new Map<number, string>();
const sentPage = new Map<number, string>();
let layoutTimer: ReturnType<typeof setTimeout> | undefined;

/** Window [w]'s record ([ts]/[ss]: the tilings and tab groups now). */
function windowLayout(w: WebWin, ts: Record<number, Tiling>, ss: Stack[]): WindowLayout {
  const r: WindowLayout = { v: 1, page: w.page, frame: { x: w.x, y: w.y, w: w.w, h: w.h } };
  if (w.restore) r.restore = w.restore;
  if (w.untiled) r.untiled = w.untiled;
  if ((w.scale ?? 1) !== 1) r.scale = w.scale;
  if (w.minimised) r.minimised = true;
  return { ...r, ...tileTab(w, ts, ss) };
}

/** Window [w]'s tile (its page's layout + slot index) and tab group, where it has them. */
function tileTab(w: WebWin, ts: Record<number, Tiling>, ss: Stack[]): Pick<WindowLayout, "tile" | "tab"> {
  const t = ts[w.page];
  const slot = t?.ids.indexOf(w.id) ?? -1;
  const s = ss.find((x) => x.ids.includes(w.id));
  return { ...(t && slot >= 0 ? { tile: { layout: t.layout, slot } } : {}), ...(s ? { tab: { ids: s.ids, active: s.active } } : {}) };
}

/** Each page with a tiling or a tab group (a group is on its shown tab's page): page -> JSON. */
function pageLayouts(ts: Record<number, Tiling>, ss: Stack[]): Map<number, string> {
  const pageOf = new Map(webWins.peek().map((w) => [w.id, w.page]));
  const tabsOn = new Map<number, Stack[]>();
  for (const s of ss) {
    const p = pageOf.get(s.active);
    if (p != null) tabsOn.set(p, [...(tabsOn.get(p) ?? []), s]);
  }
  const pages = new Map<number, string>();
  for (const p of new Set([...Object.keys(ts).map(Number), ...tabsOn.keys()])) {
    pages.set(p, JSON.stringify({ v: 1, tiling: ts[p], tabs: tabsOn.get(p) ?? [] } satisfies PageLayout));
  }
  return pages;
}

/** The records as they stand now: window id -> JSON (windows the host knows), page -> JSON. */
export function layoutRecords(): { windows: Map<number, string>; pages: Map<number, string> } {
  const ts = tilings.peek();
  const ss = stacks.peek();
  const known = webWins.peek().filter((w) => w.id >= 0 && !w.pending);
  const windows = new Map(known.map((w) => [w.id, JSON.stringify(windowLayout(w, ts, ss))]));
  return { windows, pages: pageLayouts(ts, ss) };
}

/** [now]'s records that differ from [sent] go to [write] (and into [sent]); [gone] gets each one no longer there. */
function sendChanged(now: Map<number, string>, sent: Map<number, string>, write: (k: number, r: string) => void, gone: (k: number) => void) {
  for (const [k, r] of now) {
    if (sent.get(k) === r) continue;
    sent.set(k, r);
    write(k, r);
  }
  for (const k of [...sent.keys()].filter((k) => !now.has(k))) {
    sent.delete(k);
    gone(k);
  }
}

/** Sends the host every record that changed since the last write, and null for a page's that's gone. */
export function flushLayout() {
  layoutTimer = undefined;
  const ww = powos.webwindows;
  if (!ww?.layout) return;
  const { windows, pages } = layoutRecords();
  const quiet = (p: Promise<boolean> | undefined) => void p?.catch(() => {});
  // A window gone: the host drops its record with it - only forgotten here.
  sendChanged(windows, sentWin, (id, r) => quiet(ww.layout?.(id, r)), () => {});
  sendChanged(pages, sentPage, (p, r) => quiet(ww.pageLayout?.(p, r)), (p) => quiet(ww.pageLayout?.(p, null)));
}

// Subscribes only: the records are built once the changes stop (a drag's frames each just push the timer on).
effect(() => {
  void webWins.value;
  void tilings.value;
  void stacks.value;
  if (layoutTimer !== undefined) clearTimeout(layoutTimer);
  layoutTimer = setTimeout(flushLayout, LAYOUT_QUIET.ms);
});
