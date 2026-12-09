/**
 * The shell's state, as signals: what changes re-renders only what reads it. Loaded from the host at start and kept
 * current by its events; the user's own (dock pins) goes back through powos.store.
 */
import { computed, effect, signal, type Signal } from "@preact/signals";
import { powos } from "./bridge.ts";
import { closeRemote, remoteOpen } from "./remote.ts";
import { closeHdmiIn, hdmiView, openHdmiIn } from "./hdmiin.ts";
import { closeGlasses, glassesOpen } from "./glasses/open.ts";
import { agentsView, closeAgents } from "./agents.ts";
import { backScreen, closeScreens, screens } from "./screens.ts";
import { native, send } from "./apps/port.ts";
import { recentsBack, recentsHome, recentsLaunched } from "./ui/recents.tsx";
import { forgetPairOf } from "./ui/splitpair.ts";
import { stableRows } from "./apps/stable.ts";
import { appView, closeApp, initPowosApps, mergeRecent, noteHostRecent, openApp, powosApps, PREFIX } from "./apps/pages.ts";
import type { App, AppWindow, Chat, Home, HomeItem, WebWindowRect, WidgetScreen } from "./types.ts";
import { sidewaysHome, wideHome } from "./hosts/wide.ts";
import { dockClasses, validDockAlign } from "./ui/dockalign.ts";
import { forgetQuickReturn } from "./ui/quickpage.tsx";
import { isPowApp, POW, POW_FOLDER } from "./ui/launcherview.ts";
import { adoptWebWindow, hasWebWindow, onWebWindowPage, openWebWindow, setIconOf, setPageBeside, setShownPage } from "./ui/webwindows.tsx";

/** The host's apps (Android's, Linux's); with the installed PowOS apps that have a page (apps/pages.ts), [apps]. */
const hostApps = signal<App[]>([]);
/**
 * HDMI in (ui/hdmiin.tsx): PowOS's own app, in the shell on every platform - not an installed one, so it's added here.
 * Its key is a PowOS app's ("p:"), opened by [launch] as its screen.
 */
export const HDMI_KEY = "p:hdmi-in";
const HDMI_ENTRY: App = { key: HDMI_KEY, label: "HDMI in", icon: "./icons/hdmi-in.svg", kind: "powos" };
export const apps = computed(() => [...hostApps.value, ...powosApps.value, HDMI_ENTRY]);
/**
 * The Pow folder (ui/launcherview.ts POW_FOLDER: every .pow web app in one folder, the user 11-23) as a launcher entry:
 * there while any .pow app is. Not in [apps] (search, the switcher, usage never see it); in [byKey], so the dock, home
 * and the launcher draw and carry it as any app's cell (apps.tsx AppIcon draws its face, [launch] opens it).
 */
const POW_ENTRY: App = { key: POW_FOLDER, label: POW, icon: "./icons/powos.svg", kind: "powos" };
export const powFolder = computed<App | null>(() => (apps.value.some(isPowApp) ? POW_ENTRY : null));
export const byKey = computed(() => new Map([...apps.value, ...(powFolder.value ? [powFolder.value] : [])].map((a) => [a.key, a])));
/** How many recent apps the strip has (six to a width, scrolling sideways); pinned ones are left out (the dock has them). */
const RECENT_FETCH = 24;
const hostRecent = signal<string[]>([]);
/** The recent apps, newest first: the host's, with the PowOS apps opened in the shell. */
export const recent = computed(() => mergeRecent(hostRecent.value, new Set(powosApps.value.map((a) => a.key))));
async function fetchRecent() {
  const keys = await powos.usage.recent(RECENT_FETCH);
  noteHostRecent(keys);
  hostRecent.value = keys;
}
/** Apps pinned to the drawer's dock, in pin order. */
export const dock = signal<string[]>([]);
/** A pinned app being moved along the dock: which, where the finger is, and the slot it would drop into. */
export const dockDrag = signal<{ key: string; x: number; slot: number } | null>(null);
/**
 * An app carried over the dock (ui/dockdrop.ts): the slot it would drop into - the others make room there - or, the
 * dock full, the pinned app it would swap out.
 */
export const dockAim = signal<{ key: string; slot: number; swap: boolean } | null>(null);

/** The home screen: pages of widgets, pinned apps and folders on a grid. */
export const home = signal<Home>({ columns: 6, pages: [1], items: [] });
/** The page on screen, an index into pages (the last, empty one included); -1 is PowOS AI's, left of the first. */
export const page = signal(0);

/** The selected tile (edit mode): it shows resize handles and its actions. */
export const selected = signal<string | null>(null);

/**
 * Something carried by a finger: an item being moved, or an app dragged out of the drawer. x/y is the finger in the
 * grid's coordinates; grab is where on the tile it holds it.
 */
export interface Carry {
  item?: HomeItem;
  app?: string;
  /** Taken up out of the dock: let go off it, it's unpinned (over an app it opens there instead: ui/dockout.tsx). */
  fromDock?: boolean;
  /** Lifted out of the dock with no hold (home.tsx liftOut): a window's drag - its drop zones (dockout.tsx) on home too. */
  lifted?: boolean;
  /**
   * A launcher app held and moved (apps.tsx dragHome: every launcher tile - Recent, Suggested, a letter's apps, search's
   * app rows): over an app (or a window on unfolded home) it opens there on a half or as a window, the same drop zones
   * as a dock app's (dockout.tsx aimOut); over home's grid it's placed there, as before.
   */
  toWindow?: boolean;
  /** Taken out of this folder (its key): let go off it, it's out of the folder - on home where it's let go. */
  fromFolder?: string;
  x: number;
  y: number;
  grab: { x: number; y: number };
}
export const carry = signal<Carry | null>(null);
/**
 * Edit mode (a long press on home's empty space): tiles move with a long press, the home menu's sheet is up, and
 * there's an empty page after the last to fill - swiping to an empty page needs it.
 */
export const editing = signal(false);
/** A fold or unfold ends edit mode: the long press that starts it often lands while the phone is being folded (the
 *  user, 10-31: "When I change the fold state we should close the edit mode"). */
let wasWide = wideHome.peek();
/** When the fold state last changed (performance.now()): -Infinity before the first. */
let foldedAt = -Infinity;
/**
 * The grip while folding (EM2, 10-31): a long press whose timer fires within this long after a fold change (the press
 * began with the hinge moving) is the fold's, not the user's - it never enters edit mode.
 */
export const FOLD_GRIP_MS = 1000;
/**
 * A hold whose moment by the input clock ([at]: the press's down event time + the long press) lies within FOLD_GRIP_MS
 * of the fold change is the fold's grip - however late its timer ran (a busy main thread fired it >1 s after the fold,
 * past the effect below's performance.now() window, and edit mode stayed on: gate fold-grip under full-gate load).
 */
export const heldDuringFold = (at: number) => Math.abs(at - foldedAt) < FOLD_GRIP_MS;
/** Out of edit mode, the tile a long press picked up dropped where it was (grid.tsx letGo: no carry, nothing moves). */
function endEditByFold(why: string) {
  console.info(`edit mode ended by the fold (${why})`);
  carry.value = null;
  selected.value = null;
  editing.value = false;
}
effect(() => {
  const wide = wideHome.value;
  if (wide !== wasWide) {
    foldedAt = performance.now();
    if (editing.peek()) endEditByFold(`wide=${wide}`);
  }
  wasWide = wide;
});
effect(() => {
  // Both: grid.tsx's tile press sets editing, then starts the carry (the second would outlive the first's undo).
  if ((editing.value || carry.value) && performance.now() - foldedAt < FOLD_GRIP_MS) endEditByFold("long press during the fold");
});
/** Page ids that hold a live floating window (ui/desktops.ts): unfolded, a page of its own even with no tiles. */
export const desktopPages = signal<number[]>([]);
/**
 * Pages to show: the ones with items; editing or carrying a tile, an empty one after them. Unfolded (the wide home,
 * often ONE page of tiles) every page is a desktop too (ui/desktops.ts): the pages windows live on, and always an
 * empty one after the last to swipe to and open new windows on - dynamic workspaces, the bottom bar fixed over them.
 */
export const pages = computed(() => {
  const used = home.value.pages.length ? home.value.pages : [1];
  const desks = wideHome.value ? [...new Set([...used, ...desktopPages.value.filter((p) => p > 0)])].sort((a, b) => a - b) : used;
  return carry.value || editing.value || wideHome.value ? [...desks, Math.max(...desks) + 1] : desks;
});
/** Home's pages on screen, the app library after them (ui/library.tsx): page.value === pages.value.length is it. */
export const pageCount = computed(() => pages.value.length + 1);
// The switcher's split screen tiles its apps on the home page on screen (ui/webwindows.tsx can't import this file).
setShownPage(() => pages.value[page.value] ?? 1);
setPageBeside((side) => (page.value < 0 ? null : (pages.value[page.value + side] ?? null)));
// "a:<package>" (a quick page's app, no activity): that package's launcher entry ("a:<package>/<activity>").
setIconOf((key) => byKey.value.get(key)?.icon ?? apps.value.find((a) => a.key.startsWith(`${key}/`))?.icon);
export const onLibrary = () => page.value === pages.value.length;
/** A widget's screen open over home (its onTap's screen()); Back closes it first. */
export const screen = signal<WidgetScreen>({ key: null });
powos.on("widget.screen", (s: WidgetScreen) => (screen.value = s));
/** The notification panel (notifications.tsx): down or not (a finger dragging it is gesture.ts's notifDrag). */
export const notif = signal(false);
/** What the pulled-down panel shows: the notifications or the control center (the status bar's right half's pull). */
export const panel = signal<"notifications" | "control">("notifications");
/** The open folder's key. */
export const folder = signal<string | null>(null);
/** An app's long-press menu: which app, and where (the pressed cell's box on screen). */
export const menu = signal<{ app: App; at: DOMRect } | null>(null);

/**
 * An "at work" tmux session open over home (session.tsx): which, the card it grew from (it shrinks back into it), and
 * whether it's on its way out. Back closes it first.
 */
export const sessionView = signal<{
  name: string;
  /** Its host (`powos terms`) and whether that's this one (attached with tmux directly). */
  host?: string;
  local?: boolean;
  agent?: boolean;
  /** Taken over: keys reach the session. Every session opens view-only (a read-only tmux client) until then. */
  write?: boolean;
  /** A plain shell on the host, no tmux (`powos terms shell`, the terminal picker's): its keys from the start. */
  plain?: boolean;
  task?: string;
  from: DOMRect | null;
  card: HTMLElement | null;
  closing?: boolean;
} | null>(null);

/**
 * Opens [name] (a tmux session's, as PowOS lists them: on [host], this one when [local]) from [card], view-only (a
 * read-only client: nothing typed reaches a live agent by accident) - takeOver gives it the keys.
 */
export function openSession(
  name: string,
  card: HTMLElement | null,
  task?: string,
  at: { host?: string; local?: boolean; agent?: boolean } = { local: true },
) {
  if (!/^[A-Za-z0-9_.:-]+$/.test(name) || (at.host && !/^[A-Za-z0-9_.:-]+$/.test(at.host))) return;
  sessionView.value = { name, task, ...at, write: false, card, from: card?.getBoundingClientRect() ?? null };
}

/** A plain shell on [host] (no tmux: gone when it closes), from the terminal picker (termpicker.tsx). */
export function openShell(host: string, local: boolean) {
  if (!/^[A-Za-z0-9_.:-]+$/.test(host)) return;
  sessionView.value = { name: "shell", host, local, plain: true, write: true, card: null, from: null };
}

/** The open session's keys to the user (a read-write client in place of the read-only one). */
export function takeOver() {
  const s = sessionView.value;
  if (s && !s.closing) sessionView.value = { ...s, write: true };
}

export function closeSession() {
  const s = sessionView.value;
  if (s && !s.closing) sessionView.value = { ...s, closing: true };
  (document.activeElement as HTMLElement | null)?.blur();
  powos.keyboard.hide();
}

/**
 * A signal kept in the page's storage: what's typed survives the page reloading - an update, a hot reload, the app
 * restarted. (localStorage lives in the app's data, which an update keeps.) Unreadable storage: it just isn't kept.
 */
export function stored(key: string, initial = ""): Signal<string> {
  let first = initial;
  try {
    first = localStorage.getItem(`powos.${key}`) ?? initial;
  } catch {}
  const s = signal(first);
  effect(() => {
    const v = s.value;
    try {
      if (v) localStorage.setItem(`powos.${key}`, v);
      else localStorage.removeItem(`powos.${key}`);
    } catch {}
  });
  return s;
}

/**
 * One dock placement per mode, each only what the user picked there (Settings > style > home): folded home (mobile),
 * unfolded home (wideHome) and the desktop shell (?mode=desktop). Folded and unfolded default to the bottom bar; a
 * side dock shows only where it was chosen for that mode. (2026-10-28: unfolded home read the desktop key, default
 * "left", left at "right" by a check run - every unfolded or stuck-wide moment showed a side dock.)
 */
migrateDockKeys();
export const mobileDockPlacement = stored("dock.position.mobile", "bottom");
export const unfoldedDockPlacement = stored("dock.position.unfolded", "bottom");
export const desktopDockPlacement = stored("dock.position.desktop", "left");
const desktopShell = new URLSearchParams(location.search).get("mode") === "desktop";
/** The dock mode in use: "desktop" (the desktop shell), "unfolded" (wide home) or "mobile" (folded). */
export const dockMode = computed(() => desktopShell ? "desktop" : wideHome.value ? "unfolded" : "mobile");
const placements = { mobile: mobileDockPlacement, unfolded: unfoldedDockPlacement, desktop: desktopDockPlacement };
const activeDockPlacement = () => placements[dockMode.value];
/** The active preference also serves gesture/layout callers when the display changes. */
export const dockPlacement = {
  get value() { return activeDockPlacement().value; },
  set value(value: string) { activeDockPlacement().value = value; },
};
/**
 * Once per install, before the per-mode signals read their keys: the placement the user picked under the older keys
 * moves to the keys read now. 47c7a46a kept one `powos.dock.position` for every mode; 82181576 split it into .mobile
 * and .desktop (unfolded home read .desktop) and b5469edc gave unfolded its own key - neither carried the old choice
 * over, and stored() writes a key's default the moment it's read, so an unfolded "right" (the old key) became a stored
 * "bottom" on the first reload (the user, 2026-10-30 18:30: the right dock jumped to the bottom after closing a
 * window). Unfolded takes the old key's side, else .desktop's side (what unfolded showed before b5469edc), over a
 * missing or default "bottom"; folded and desktop take the old key only where they have none. Written once (the
 * flag): after that only Settings > style > home changes a placement - never a reload, a re-layout or a fold.
 */
function migrateDockKeys() {
  try {
    if (localStorage.getItem("powos.dock.migrated") === "1") return;
    const old = validDockPosition(localStorage.getItem("powos.dock.position") ?? "", "");
    const side = (v: string) => (v === "bottom" ? "" : v);
    const was = old ? side(old) : side(validDockPosition(localStorage.getItem("powos.dock.position.desktop") ?? "", ""));
    const unfolded = localStorage.getItem("powos.dock.position.unfolded") ?? "bottom";
    if (was && unfolded === "bottom") localStorage.setItem("powos.dock.position.unfolded", was);
    for (const mode of ["mobile", "desktop"]) fillDockKey(mode, old);
    localStorage.setItem("powos.dock.migrated", "1");
  } catch {}
}
/** [mode]'s key from the old single key, only where it has none. */
function fillDockKey(mode: string, old: string) {
  const key = `powos.dock.position.${mode}`;
  if (old && !localStorage.getItem(key)) localStorage.setItem(key, old);
}
export function validDockPosition(value: string, fallback: string): string {
  return ["bottom", "left", "right"].includes(value) ? value : fallback;
}
/**
 * A device check's placement for this page only: never stored, gone on a reload. Checks set THIS, never the user's
 * choice above - a check killed before its restore left the folded home with a side dock (2026-10-28 13:46 run).
 */
export const dockTry = signal("");
export const dockPosition = computed(() => validDockPosition(dockTry.value || sidewaysDock(dockPlacement.value), dockMode.value === "desktop" ? "left" : "bottom"));
/**
 * A side dock's alignment along its column (ui/dockalign.ts): "bottom" (the default - the pinned apps at the foot within
 * thumb reach, the recents above them) or "top" (the pinned apps from the top, as before). One choice for home's side
 * dock folded and unfolded and the launcher's (Settings > style > home > "side dock alignment"); the desktop shell's
 * column keeps its own layout. [dockAlignTry]: a check's choice for this page only, never stored (as dockTry).
 */
// Unset = the coded default (bottom) - never written, so a later default can still change it.
export const dockAlign = stored("dock.align", "");
// A pick in Settings (home's page): the launcher over an app (the overlay's page) follows at once, no reload.
addEventListener("storage", (e) => {
  if (e.key === "powos.dock.align") dockAlign.value = e.newValue ?? "";
});
export const dockAlignTry = signal("");
/** The alignment in use: the check's, else the user's. */
export const sideDockAlign = computed(() => validDockAlign(dockAlignTry.value || dockAlign.value));
/** Home's (and the launcher's) dock classes: dock-<position>, plus dock-end for a bottom-aligned side dock. */
export const homeDockClasses = computed(() => dockClasses(dockPosition.value, sideDockAlign.value));
/**
 * Home's search per mode: where its widget is, folded and unfolded each their own (the user, 2026-10-31 15:34: "grab
 * the search as a widget and put it into the sidebar"). "dock": the round button between the dock's pinned apps and its
 * recent ones (ui/docksearch.tsx); "bar": the pill widget - in home's foot, or on the grid where it was put (the
 * "panel:search" home item, ui/searchwidget.tsx). Written by edit mode's drag (searchwidget.tsx dockSearch /
 * undockSearch) and the style screen's "folded search" / "unfolded search" (searchwidget.tsx pickSearchSpot), logged. Defaults: the bar,
 * folded and unfolded (the user, 11-03, asked three times: "search bar" back on the cover screen "like it was"; the dock
 * button stays a choice in Settings). The desktop shell has its own launcher, the bar.
 * [searchTry]: a check's choice for this page only, never stored (as dockTry).
 */
migrateSearchPlace();
migrateSearchBarBack();
export const searchSpot = { mobile: stored("search.spot.mobile", "bar"), unfolded: stored("search.spot.unfolded", "bar") };
/**
 * Once: the old hidden setting (powos.search.place.mobile / .unfolded, the edit sheet's "bar | dock button" picker)
 * becomes the widget's spot - "dock" docked, "bar" the pill at today's place (the foot). An unset one keeps the default.
 */
function migrateSearchPlace() {
  try {
    if (localStorage.getItem("powos.search.spot.migrated") === "1") return;
    for (const mode of ["mobile", "unfolded"]) {
      const old = localStorage.getItem(`powos.search.place.${mode}`);
      if (old === "dock" || old === "bar") localStorage.setItem(`powos.search.spot.${mode}`, old);
      localStorage.removeItem(`powos.search.place.${mode}`);
    }
    localStorage.removeItem("powos.search.place.migrated");
    localStorage.setItem("powos.search.spot.migrated", "1");
  } catch {}
}
/**
 * Once (powos.search.spot.v2): a folded "dock" stored while it was the default becomes the bar again - the user, 11-03,
 * angry after asking three times for the search bar back on the cover screen. A "dock" picked in Settings after this ran
 * stays (the flag is set, this never runs again).
 */
function migrateSearchBarBack() {
  try {
    if (localStorage.getItem("powos.search.spot.v2") === "1") return;
    if (localStorage.getItem("powos.search.spot.mobile") === "dock") {
      localStorage.setItem("powos.search.spot.mobile", "bar");
      console.info("[powos] search placement (mobile): dock -> bar, the bar back (search.spot.v2)");
    }
    localStorage.setItem("powos.search.spot.v2", "1");
  } catch {}
}
export const searchTry = signal("");
/** The search spot of the mode in use (folded / unfolded); null in the desktop shell. */
export const searchPlacement = computed(() => (dockMode.value === "unfolded" ? searchSpot.unfolded : dockMode.value === "mobile" ? searchSpot.mobile : null));
export const searchInDock = computed(() => (searchTry.value || searchPlacement.value?.value) === "dock");
/**
 * The folded home turned sideways (hosts/wide.ts sidewaysHome): the bottom dock becomes the right column, with its
 * recents, so the tiles get the height back (the user, 2026-10-30). A side the user picked for mobile stays; folded
 * portrait and unfolded keep their own placement.
 */
function sidewaysDock(placement: string) {
  return dockMode.value === "mobile" && sidewaysHome.value && placement !== "left" && placement !== "right" ? "right" : placement;
}

/** The drawer: open or not (a finger dragging it is gesture.ts's drawerDrag). */
export const drawer = signal(0);
/**
 * What the pull-up panel (the drawer's frame) holds: the apps, or PowOS AI's (its history, the board - powai.tsx
 * AiContent). Set by what opens it; it stays while it closes, so nothing swaps under a closing panel.
 */
export const pullKind = signal<"apps" | "ai">("apps");
/**
 * The pull-up corners, an experiment beside everything else (docs/DESIGN-LANGUAGE.md): on, a swipe up from home's
 * left half brings up PowOS AI's panel, from the right half the drawer; off ("off"), up anywhere is the drawer, as
 * before. PowOS AI's page to the left of home stays either way.
 */
export const pullPanels = stored("pullPanels", "on");
/**
 * The same corners over any app (ui/pull.tsx in the edge gestures' overlay window): read by the host from the shell's
 * store (files/shell-data/pullOverApps.json), so it's written there too. Off: no corner is claimed over apps.
 */
export const pullOverApps = stored("pullOverApps", "on");
/**
 * Settings -> style -> home: "on" keeps the notifications and the control center apart (two panels, a sideways swipe
 * between them, the status bar's right half pulls the control center); off, the default, they're one panel - the
 * controls on top, the notifications under them - and a pull anywhere along the top brings it.
 */
export const separatePanels = stored("separatePanels", "off");
/**
 * The control center's layout (control.tsx): "v3" - one row of the most-used toggles, every control in one labelled
 * grid on a further pull (the default, approved 2026-10-22) - or "classic", the eight category tiles before it
 * (settings -> style -> home).
 */
// Its own key: the experiment's "ccV3" was written "off" into every page's storage while it was off by default.
export const ccV3 = stored("ccLayout", "v3");
// The plain value: store.set writes a string as a JSON string ("on" / "off"), what CornerPull.kt reads.
effect(() => void powos.store.set("pullOverApps", pullOverApps.value).catch(() => {}));
/**
 * Which engine dictates (settings -> voice): "gpu" - streamed to the GPU voice agent (voiceagent.pow/ws, the swipe
 * keyboard's protocol), "gpu-http" - stt.pow's requests, only when chosen - or "ondevice" (Android's own). Read by the app from the shell's store (files/shell-data/speech.json,
 * GpuSpeech.kt SpeechEngines), so it's written there too.
 */
export const speechEngine = stored("speechEngine", "gpu");
/**
 * Settings > voice (docs/VOICE.md "Everything is a setting"; ui/voicesettings.tsx): the brain per surface, the reply's
 * voice and speed, listener cues, barge-in, end-of-speech sensitivity, wake word and what to do when the server is
 * unreachable. Kept in the page's storage like the other style prefs, and written to the shell's store "voice"
 * (shell-data/voice.json), which the voice client (VoiceSession.kt) reads on every session start.
 */
export type VoiceSurface = "keyboard" | "search" | "assistant" | "voice" | "apps";
export interface VoicePrefs {
  /** Each surface's brain: a VoiceAgent provider and model ("" = Auto, the server's). */
  brains: Partial<Record<VoiceSurface, { provider: string; model: string }>>;
  voice: string;
  speed: number;
  backchannel: boolean;
  bargeIn: boolean;
  endOfSpeech: "short" | "adaptive" | "long";
  /** The on-device wake word (WakeWordService.kt): never recorded or sent until it's heard. */
  wakeWord: boolean;
  /** Its phrase: a bundled model's id (WakeModels.kt). */
  wakePhrase: "hey_jarvis" | "okay_nabu" | "hey_mycroft";
  /** When it listens: always, only with the screen on, only while charging. */
  wakeWhen: "always" | "screen" | "charging";
  /** When the voice server can't be reached: ask, dictate on the phone (shown), or say so. */
  offline: "ask" | "on-device" | "error";
  /** A conversation's mic and reply on a connected Bluetooth headset (VoiceSession.kt HeadsetRouter); off = the phone's. */
  headsetMic: boolean;
  /** A headset's long press (AirPods, Galaxy Buds, ...) starts PowOS's assistant talking (assist/HeadsetVoiceActivity.kt). */
  headsetButton: boolean;
}
export const VOICE_DEFAULTS: VoicePrefs = {
  brains: {},
  voice: "",
  speed: 1,
  backchannel: true,
  bargeIn: true,
  endOfSpeech: "adaptive",
  wakeWord: false,
  wakePhrase: "hey_jarvis",
  wakeWhen: "always",
  offline: "ask",
  headsetMic: true,
  headsetButton: true,
};
const voicePrefsRaw = stored("voicePrefs", "{}");
export const voicePrefs = computed<VoicePrefs>(() => {
  try {
    return { ...VOICE_DEFAULTS, ...(JSON.parse(voicePrefsRaw.value) as Partial<VoicePrefs>) };
  } catch {
    return VOICE_DEFAULTS;
  }
});
export function setVoicePrefs(change: Partial<VoicePrefs>) {
  voicePrefsRaw.value = JSON.stringify({ ...voicePrefs.value, ...change });
}
effect(() => void powos.store.set("voice", voicePrefs.value).catch(() => {}));
// The object itself: a string is stored quoted (ShellBridge store.set); the app (GpuSpeech.kt) and the keyboard
// (KeyboardAi voice.settings) read {"engine", "offline"}.
effect(() => void powos.store.set("speech", { engine: speechEngine.value, offline: voicePrefs.value.offline }).catch(() => {}));
/** What's typed in PowOS AI's page and not sent yet: kept across reloads (an update mustn't lose it). */
export const aiDraft = stored("powai.draft");
/** PowOS AI's screen (powai.tsx): its chat, or one its ⋯ menu opened (aimenu.tsx) - Back goes back to the chat. */
export const aiScreen = signal<"chat" | "progress" | "agents" | "devices" | "friction" | "fleet">("chat");
/**
 * Home's page. Its launcher ADOPTS home's dock and bar (the user, 2026-10-31 15:45: "If the docking and recents is
 * already available, we should just reuse that, instead of creating a new one"): the app grid opens in place, in home's
 * own page under its dock and bar, which stay put - the same elements, state, text and focus. The overlay window
 * (PullHost.kt, page mode=pull) is the launcher where no home dock is on screen - over an app, the corners, the
 * assistant - and brings its own dock and bar there (pull.tsx).
 */
export const homePage = !new URLSearchParams(location.search).get("mode");
/**
 * This page's launcher is the overlay (pull.tsx, opened through Bridge.pull.open), not one of its own: the desktop home inside the phone's Plasma app (mode=desktop, powos-shell: its host says launcherOverlay and forwards
 * pull.open to the APK's PullHost - bridge.cpp overlayLauncher). The user, 2026-10-30, over Plasma: "doesn't seem to
 * have the latest changes, like the wide menu, and it doesn't adjust to the keyboard" - that was desktop.tsx's own
 * column. The desktop's host answers false while the APK doesn't serve it yet (an older APK): openPanel then opens
 * desktop.tsx's launcher in place. A desktop PC's powos-shell has no overlay and keeps desktop.tsx's launcher.
 */
export const launcherIsOverlay = !homePage && !!window.PowosHost?.launcherOverlay;
/** The launcher overlay's own page (PullHost.kt, mode=pull). */
export const pullPage = new URLSearchParams(location.search).get("mode") === "pull";
/** SI1: home's bar and the overlay's are one input (ui/barsync.ts); other pages' bars keep their own. */
export const sharesBar = homePage || pullPage;

/**
 * The home page on screen (its id in home.pages): home shares it through the store, so the launcher overlay's "add to
 * home" (apps.tsx AppMenu, in the overlay's own page) puts the app on the page home is showing, not the overlay's.
 */
export async function shownHomePage(): Promise<number> {
  if (homePage) return pages.value[page.value] ?? 1;
  const shown = await powos.store.get<{ page?: number }>("home.shown").catch(() => null);
  return shown?.page ?? pages.value[0] ?? 1;
}
if (homePage) effect(() => void powos.store.set("home.shown", { page: pages.value[page.value] ?? 1 }).catch(() => {}));

/** What the launcher overlay opens with (Bridge.pull.open): the search focused, the chat (openAssistant's), a draft. */
export interface LauncherOpen {
  search?: boolean;
  chat?: boolean;
  listen?: boolean;
  autosend?: boolean;
  context?: boolean;
  text?: string;
  draft?: string;
  /** DS2: opened from home's dock search button, at this rect (page px): the launcher grows out of it (launchmorph.ts). */
  from?: { left: number; top: number; width: number; height: number };
  /** With [from]: a swipe up from the button, the host's pull following it (pull.drive). */
  drag?: boolean;
}

/**
 * Opens the pull-up panel with [kind] in it (the pet's long press, a bubble's "more": "ai"; the pill, the search
 * widget). On home and in the overlay's own page: in place (home's adopts its dock and bar); the desktop: the overlay.
 */
export function openPanel(kind: "apps" | "ai", how: LauncherOpen = {}) {
  if (homePage) {
    openInPlace(kind);
    if (how.text != null) query.value = how.text;
    if (how.search) requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>(".home > .bar textarea")?.focus());
    return;
  }
  if (launcherIsOverlay) {
    // The desktop home: the overlay when the APK serves it, else this page's own launcher (never nothing).
    const own = () => {
      openInPlace(kind);
      if (how.search) document.querySelector<HTMLTextAreaElement>(".bar-pill textarea")?.focus();
    };
    void Promise.resolve(powos.pull.open?.(kind, how)).then((ok) => ok || own(), own);
    return;
  }
  openInPlace(kind);
}

/** This page's own launcher up (the overlay's page; the desktop's column). */
function openInPlace(kind: "apps" | "ai") {
  pullKind.value = kind;
  drawer.value = 1;
}
export const query = signal("");

/** PowOS AI's chat, as the host streams it. */
export const chat = signal<Chat>({ busy: false, items: [] });
/** Asked something since the drawer opened: the chat stays up (until the search finds apps again). */
export const chatting = signal(false);

/**
 * The apps as last listed, for a page that loads before the host has its list (after an update or a restart it lists
 * Android's apps in a moment, PowOS's once the session answers): home's pinned apps keep their icons (files the host
 * still has, ShellIcons) instead of turning into initials meanwhile. A kind (android, linux) the host has none of yet
 * comes from here - only early on, so apps that really are gone (Linux removed) go once the host has settled.
 */
const APPS_KEPT = "powos.apps";
const KEPT_FOR_MS = 20000;
function withKept(list: App[]): App[] {
  let kept: App[] = [];
  try {
    if (performance.now() < KEPT_FOR_MS) kept = JSON.parse(localStorage.getItem(APPS_KEPT) ?? "[]");
  } catch {}
  const kinds = new Set(list.map((a) => a.kind));
  const missing = kept.filter((a) => !kinds.has(a.kind));
  try {
    if (!missing.length) localStorage.setItem(APPS_KEPT, JSON.stringify(list));
  } catch {}
  return missing.length ? [...list, ...missing] : list;
}

export async function load() {
  // The registry's PowOS apps (installedApps -> powosApps -> apps) live on every page that loads the app list: home,
  // the desktop and its panel, the pull launcher over an app. Started here, once, not by one page's component (the
  // pull launcher had no subscriber, 12-09: no App API / Lights in its search). Imported late: registry.ts imports
  // this module (apps/onscreen.ts).
  void import("./apps/registry.ts").then((r) => r.watchRegistry());
  const [list, keys, , pins, h, c, scr] = await Promise.all([
    powos.apps.list(),
    powos.usage.recent(RECENT_FETCH),
    initPowosApps(),
    powos.store.get<string[]>("dock"),
    powos.home.get(),
    powos.ai.chat(),
    powos.widgets.screen(),
  ]);
  screen.value = scr;
  chat.value = c;
  home.value = h;
  hostApps.value = stableRows(hostApps.value, withKept(list));
  noteHostRecent(keys);
  hostRecent.value = keys;
  dock.value = Array.isArray(pins) ? pins : [];
  layoutLoaded = true;
}

/**
 * This device's home and dock as data (data/layout-export.json), for another of the user's devices to import
 * (homeimport.ts; the device agent's "layout" action hands it to a paired device). Written a moment after either
 * changes, once both are loaded - never the empty defaults from before load().
 */
let layoutLoaded = false;
let layoutTimer: ReturnType<typeof setTimeout> | undefined;
effect(() => {
  const h = home.value;
  const d = dock.value;
  if (!layoutLoaded) return;
  clearTimeout(layoutTimer);
  const items = h.items.filter((i) => !i.pending).map(({ key, kind, page, cell, name, label, app, apps }) => ({ key, kind, page, cell, name, label, app, apps }));
  layoutTimer = setTimeout(() => void powos.store.set("layout-export", { v: 1, at: Date.now(), dock: d, home: { pages: h.pages, items } }), 2000);
});

// The host's list arrives after the page (it loads apps and icons in the background): the recent strip, filtered to
// installed apps, follows it. Back on screen, the strip shows what was opened meanwhile.
powos.on("apps.changed", async () => {
  hostApps.value = stableRows(hostApps.value, withKept(await powos.apps.list()));
  await fetchRecent();
});
/** The floating app windows (unfolded home), top-most first: the dock marks and keeps them (ui/home.tsx). */
export const windows = signal<AppWindow[]>([]);
// Only where the host has them: the desktop's "windows.changed" carries its taskbar's DesktopWindow[].
if (powos.floating) powos.on("windows.changed", (w: AppWindow[]) => (windows.value = w));
void powos.floating?.list().then(
  (w) => (windows.value = w),
  () => undefined,
);
powos.on("ai.changed", (c: Chat) => (chat.value = c));
powos.on("home.changed", async () => (home.value = await powos.home.get()));
document.addEventListener("visibilitychange", async () => {
  if (!document.hidden) await fetchRecent();
});

/**
 * How long a closed launcher keeps its search (the user, 12-09: "if I close the launcher we should keep the results until
 * a timeout or something cause sometimes I click the wrong app ... when i open launcher again i have to type that shit
 * again"): opened again within it - after a dismissal, a launch, an opened result - it shows the same query and results,
 * the text selected so typing replaces it; after it, it opens empty.
 */
export const KEEP_SEARCH_MS = 60_000;
let parkedAt = 0;
let parkTimer: ReturnType<typeof setTimeout> | undefined;
/** Set as the launcher opens with a kept search: the bar selects its text when focused (bar.tsx), then it's reset. */
export const keptSearch = { select: false };
/** The search kept as the launcher closes: cleared after [KEEP_SEARCH_MS] unless it opens again first. */
function parkSearch() {
  clearTimeout(parkTimer);
  keptSearch.select = false;
  if (!query.peek().trim()) return void (parkedAt = 0);
  parkedAt = Date.now();
  parkTimer = setTimeout(() => {
    parkedAt = 0;
    if (drawer.peek() === 0) query.value = "";
  }, KEEP_SEARCH_MS);
}
/** The launcher opening: a kept search comes back (selected), one kept too long is cleared (a page asleep missed its timer). */
function resumeSearch() {
  if (!parkedAt) return;
  clearTimeout(parkTimer);
  const expired = Date.now() - parkedAt > KEEP_SEARCH_MS;
  parkedAt = 0;
  if (expired) query.value = "";
  else keptSearch.select = !!query.peek().trim();
}
queueMicrotask(() => effect(() => void (drawer.value > 0 && resumeSearch())));

/**
 * Closes the drawer: the keyboard down, the search kept for [KEEP_SEARCH_MS] (parkSearch). [clear]: cleared at once
 * instead (checks that start the next case from an empty bar). The launcher overlay's bar is home's too (SI1,
 * barsync.ts): the search widget shows the kept text meanwhile.
 */
export function closeDrawer(clear = false) {
  drawer.value = 0;
  if (clear) {
    clearTimeout(parkTimer);
    parkedAt = 0;
    query.value = "";
  } else parkSearch();
  chatting.value = false;
  (document.activeElement as HTMLElement | null)?.blur();
  powos.keyboard.hide();
}

/** Open over everything (a presentation full screen: ui/rich.tsx): Back closes it before anything else. */
export const topBack = signal<(() => void) | null>(null);

/** Back: whatever is on top closes first - a widget's screen, a menu, a folder, a tile's edit, edit mode, the drawer. False when nothing was open. */
export function back(): boolean {
  if (topBack.value) {
    topBack.value();
    return true;
  }
  // The switcher up: Back goes back to the app it was opened over (or closes it, over home).
  if (recentsBack()) return true;
  // A session open, or still shrinking back into its card: Back is its (a second Back meanwhile - the keyboard's and
  // the terminal's - mustn't go on to leave PowOS AI's page).
  if (sessionView.value) closeSession();
  // A PowOS app open full screen: back to where it was opened from.
  else if (appView.value) closeApp();
  else if (remoteOpen.value) closeRemote();
  else if (hdmiView.value) closeHdmiIn();
  else if (glassesOpen.value) closeGlasses();
  // Settings and its screens: the top one (or what's open inside it).
  else if (backScreen()) return true;
  else if (agentsView.value) closeAgents();
  else if (screen.value.key) powos.widgets.closeScreen();
  else if (notif.value) notif.value = false;
  else if (menu.value) menu.value = null;
  else if (folder.value) folder.value = null;
  else if (selected.value) selected.value = null;
  else if (editing.value) editing.value = false;
  // A screen PowOS AI's ⋯ menu opened: back to its chat.
  else if (aiScreen.value !== "chat" && (page.value === -1 || (drawer.value > 0 && pullKind.value === "ai"))) aiScreen.value = "chat";
  // PowOS AI's page: back to home.
  else if (page.value === -1) page.value = 0;
  else if (drawer.value > 0) closeDrawer();
  else return false;
  return true;
}

/** Home, pressed on home: everything closes, and the first page shows - as a stock launcher does (a full-screen terminal only closes). */
export function goHome() {
  recentsHome();
  // Home: a quick page's card closing after this goes back to home, never to the search it came from.
  forgetQuickReturn();
  // A terminal open full screen (an at work session, a widget's screen): Home puts it away and stays where it was
  // opened from - PowOS AI's page, the widget's page - as swiping up out of an app goes back to the screen it came from.
  if (sessionView.value || screen.value.key || appView.value) {
    if (appView.value) closeApp();
    if (sessionView.value) closeSession();
    if (screen.value.key) powos.widgets.closeScreen();
    return;
  }
  notif.value = false;
  closeRemote();
  closeScreens();
  closeAgents();
  menu.value = null;
  folder.value = null;
  selected.value = null;
  carry.value = null;
  editing.value = false;
  closeDrawer();
  page.value = 0;
}

/**
 * N3d (docs/WEB_WINDOWS.md "Native-glued windows", §3.2): the page's ONE overlay state - anything of home's page drawn
 * over its web windows, the same list [back] closes (a presentation, a session, a PowOS app or settings screen, the
 * notification panel, a menu, a folder, a tile's edit, edit mode, PowOS AI's page, the drawer). A Linux window's popups
 * (a Steam menu) are layers ABOVE home's buffer, so the page can't paint over them: the host holds them hidden and
 * dismisses them while this is up ("w.o 1|0", WebWindows.overlayCommand) - as under the switcher. A touch already
 * dismissed them; this also covers an overlay opened without one (a key, voice/AI, a system event).
 */
export const overlayOpen = computed(() =>
  [
    topBack.value,
    sessionView.value,
    appView.value,
    remoteOpen.value,
    hdmiView.value === "full",
    glassesOpen.value,
    screens.value.length > 0,
    agentsView.value,
    screen.value.key,
    notif.value,
    menu.value,
    folder.value,
    selected.value,
    editing.value,
    page.value === -1,
    drawer.value > 0,
  ].some(Boolean),
);

if (homePage) {
  // Sent on each change, and again to a new port (the host forgets it on a page load).
  let sent: { port: MessagePort; on: boolean } | null = null;
  effect(() => {
    const on = overlayOpen.value;
    const port = native.value;
    if (!port || (sent?.port === port && sent.on === on)) return;
    if (!sent && !on) return void (sent = { port, on });
    sent = { port, on };
    send(`w.o ${on ? 1 : 0}`);
  });
}

powos.on("system.back", () => back());
powos.on("system.home", () => goHome());
// An edge gesture's "app drawer" (EdgeGestures.kt): home with its pull-up panel up.
powos.on("home.panel", ({ kind, draft }: { kind: "apps" | "ai"; draft?: string }) => {
  // A share to the retired AI app's entry: its words wait in PowOS AI's field (the overlay's page reads the store).
  if (draft) aiDraft.value = aiDraft.value ? `${aiDraft.value}\n${draft}` : draft;
  openPanel(kind === "ai" ? "ai" : "apps", { draft });
});

// A web window brought back (its switcher card, "Back to window"): home goes to its page.
onWebWindowPage((p) => {
  const i = pages.value.indexOf(p);
  if (i >= 0) page.value = i;
});
// An app's task made a PowOS desktop window (ShellBridge.toWebWindow): a web window on the page home shows now.
// A Linux window KWin opened (web windows on, docs/WEB_WINDOWS.md S6) comes the same way, with its KWin id instead of a task.
powos.on("webwindows.adopt", (m: { task?: number; kwin?: number; key: string; label?: string; body?: WebWindowRect; ownFrame?: boolean; alts?: string[]; parent?: number; size?: { width: number; height: number }; modal?: boolean }) => {
  // A window coming up is a launch's result (Steam's game, a Linux app, an app made a window): the switcher goes.
  recentsLaunched();
  void adoptWebWindow({ ...m, label: m.label ?? byKey.value.get(m.key)?.label ?? m.key }, pages.value[page.value] ?? 1);
});

// An app opened from another PowOS window (the launcher overlay, Quick Tools, the AI; ShellBridge.launchOnHome): a web
// window on this page, as home's own launch makes one. Not one here (no window for it): the host launches it as before.
powos.on("webwindows.launch", ({ key }: { key: string }) => {
  recentsLaunched();
  void openAsWebWindow(key).then((ok) => {
    if (!ok) void powos.apps.launch(key);
  });
});

/**
 * [key] opened as a web window on this page (false: the host launches it as before). Not Plasma (App.desktop): it shows
 * the whole desktop in its own activity and never opens a KWin window, so a placeholder waiting for one only ever said
 * "Couldn't start Plasma. It opened no window." (the user, 2026-10-31 02:09) and kept the next dock taps for itself.
 */
function openAsWebWindow(key: string): Promise<boolean> {
  const app = byKey.value.get(key);
  if (app?.desktop) return Promise.resolve(false);
  return openWebWindow(key, app?.label ?? key, pages.value[page.value] ?? 1);
}

/**
 * A launch from the launcher drawer (its cells, A-Z lift, folders, search rows - every one goes through [launch] while
 * the apps panel is up) opens full screen, as stock Android's drawer does (board apps-tapped-in-the-drawer-open-as-a-
 * small-window, the user 11-30: "Apps tapped in the drawer open as a small window, not full screen"). A window comes
 * only from dragging the app out (apps.tsx dragHome -> dockout.tsx) or the window's own controls. Not for an app with a
 * web window already (it comes back where the user put it), a Linux app (its window is KWin's; the placeholder path
 * stays), Plasma (a tap opens it full screen already: openAsWebWindow declines it).
 */
function drawerFullScreen(key: string): boolean {
  if (drawer.value <= 0 || pullKind.value !== "apps") return false;
  if (!(key.startsWith("a:") || key.startsWith("w:"))) return false;
  return !hasWebWindow(key);
}

/**
 * Opens app [key]. [fullScreen]: full screen even where it would open as a web window (DB1, the user 2026-10-31 03:00:
 * "by default it should launch in Full screen. But if I drag it out it should either do split screen or floating
 * window") - a folded dock tap with no window yet asks for it (ui/desktops.ts dockTap), and a drawer tap
 * ([drawerFullScreen]) by default. Other unfolded launches keep the window (DW1, 10-31 15:57).
 */
export async function launch(key: string, { fullScreen }: { fullScreen?: boolean } = {}) {
  fullScreen ??= drawerFullScreen(key);
  menu.value = null;
  recentsLaunched();
  // Opened alone: its recent pair ends (ui/splitpair.ts) - unless that split still stands (it comes back as the split).
  forgetPairOf(key);
  // The Pow folder on the dock or home (the launcher opens it in place, drawer.tsx): it opens as a folder does.
  if (key === POW_FOLDER) {
    closeDrawer();
    folder.value = key;
    return;
  }
  // HDMI in: its screen (ui/hdmiin.tsx), not a page of an installed app.
  if (key === HDMI_KEY) {
    openHdmiIn();
    closeDrawer();
    return;
  }
  // A PowOS app: its page, full screen in this one (ui/appscreen.tsx).
  if (key.startsWith(PREFIX)) {
    openApp(key.slice(PREFIX.length));
    closeDrawer();
    return;
  }
  // Unfolded with web windows on (Settings.Global powos_web_windows): the app opens as an element of this page.
  if (!fullScreen && (await openAsWebWindow(key))) {
    closeDrawer();
    return;
  }
  await powos.apps.launch(key, fullScreen ? { fullScreen } : undefined);
  closeDrawer();
  await fetchRecent();
}

/** Asks PowOS AI: the field clears for the next question, the chat shows the turn streaming in. */
export function ask(text: string) {
  const t = text.trim();
  if (!t) return;
  chatting.value = true;
  query.value = "";
  // false: not into the app switcher - doing that briefly started the chat activity over home (a ~1 s black screen).
  powos.ai.send(t, false);
}

export function setDocked(key: string, on: boolean) {
  setDock(on ? [...dock.value.filter((k) => k !== key), key] : dock.value.filter((k) => k !== key));
}

/** The dock's apps, in this order. */
export function setDock(keys: string[]) {
  dock.value = keys;
  powos.store.set("dock", keys);
}
