/** Launcher providers return destinations, never execute capabilities while searching. */
import { computed, effect, signal } from "@preact/signals";
import { apps, chatting, closeDrawer, launch, openPanel, query, recent } from "./state.ts";
import { rankApps } from "./ui/launcherview.ts";
import { openScreen, type ScreenName } from "./screens.ts";
import { installedApps, openApp } from "./apps/pages.ts";
import { powos } from "./bridge.ts";
import { openQuickPage, returnAfterQuick } from "./ui/quickpage.tsx";
import type { NativeSetting } from "./types.ts";
import { net } from "./apps/net.ts";
import { asUrl, mathResult, personalProviders, sourcesRevision, webResult } from "./searchsources.ts";
import { systemSettingsProvider } from "./searchsettings.ts";
import { windowProvider } from "./searchwindows.ts";
import "./searchdesk.ts";

const collator = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });

export interface SearchResult {
  id: string;
  label: string;
  source: string;
  icon?: string;
  keywords?: string;
  /** A setting or an action: the app it belongs to. Shown in the launcher as a list under that app's icon and name
   * (the user, 2026-10-30: "show which app the settings came from"); none for an app itself, which is a grid tile. */
  group?: SearchGroup;
  /** Where it is in its app, for a setting ("Apps › Default apps"). */
  detail?: string;
  /** Opens it; true: as a quick page's card (ui/quickpage.tsx), the search kept to return to when the card closes. */
  open(): void | boolean;
  /** A second thing it does, a button at the row's end: a contact's "Call". */
  action?: { label: string; run(): void };
  /** Shown under the results, never counted as one (the search's "Allow" row): text that finds nothing stays a chat. */
  hint?: boolean;
}
export interface SearchGroup { id: string; label: string; icon?: string }
/** The launcher app that is [pkg] (an Android app's key is "a:<package>/<activity>[@profile]"), its own profile first. */
function androidApp(pkg: string) {
  const mine = apps.value.filter((a) => a.kind === "android" && a.key.slice(2).split(/[/@]/)[0] === pkg);
  return mine.find((a) => !a.work && !a.clone) ?? mine[0];
}
const POWOS_SETTINGS: SearchGroup = { id: "powos", label: "PowOS settings", icon: "./icons/powos.svg" };
export interface SearchProvider {
  id: string;
  search(text: string, signal: AbortSignal): SearchResult[] | Promise<SearchResult[]>;
  /** Its group, shown as placeholder rows from the first key until its answer (searchsources.ts); null: none now. */
  placeholder?(): SearchGroup | null;
}
const providers = signal<SearchProvider[]>([]);
export function registerSearchProvider(provider: SearchProvider) {
  providers.value = [...providers.value.filter((p) => p.id !== provider.id), provider];
  return () => { providers.value = providers.value.filter((p) => p !== provider); };
}
export function searchRank(text: string, label: string, keywords = "") {
  const words = text.trim().toLocaleLowerCase().split(/\s+/);
  const name = label.toLocaleLowerCase();
  const haystack = `${name} ${keywords.toLocaleLowerCase()}`;
  if (!words.every((w) => haystack.includes(w))) return -1;
  return name.startsWith(text.trim().toLocaleLowerCase()) ? 0 : words.every((w) => name.includes(w)) ? 1 : 2;
}
/**
 * Which host a settings destination belongs to. Required, never optional: a new destination that forgot to say would
 * otherwise quietly vanish from one of the two shells, and this list is the only place that knows (the map's own
 * warning). "phone" is the Android launcher's, "desktop" powos-shell's, "both" what every host really has.
 */
export type SettingWhere = "both" | "phone" | "desktop";
/** Rows of Settings > style, which is one screen with many controls: all share a word list, each says where it lives. */
const DOCK_WORDS = "settings appearance launcher home docking bottom left right top align alignment reach thumb";
const GLASS_WORDS = "settings appearance terminal font size blur liquid gestures glass lens uv map live blur method smooth swipe";
const styleRows = (where: SettingWhere, labels: string[], keywords: string) =>
  labels.map((label) => ({ screen: "style" as const, label, where, target: label, keywords }));
const voiceRows = (where: SettingWhere, labels: string[]) =>
  labels.map((label) => ({ screen: "voice" as const, label: `Voice: ${label}`, where, target: label, keywords: "voice speech talk speaking listening wake word dictation microphone" }));
/** powos-shell's host, the only one with System Settings and a window list (bridge.ts: the phone's name is "android"). */
const desktopHost = powos.host === "powos";
export const settingDestinations: { screen: ScreenName; label: string; where: SettingWhere; target?: string; keywords?: string }[] = [
  { screen: "settings", label: "Settings", where: "both", keywords: "preferences system updates" },
  { screen: "settings", label: "Voice", where: "both", target: "voice", keywords: "speech microphone dictation transcription whisper engine" },
  { screen: "settings", label: "Android settings", where: "phone", target: "android settings", keywords: "wifi bluetooth network phone system" },
  { screen: "settings", label: "Passwords", where: "both", target: "passwords", keywords: "password passkey autofill keychain vault powpass login credentials" },
  { screen: "settings", label: "System updates", where: "both", target: "system updates", keywords: "upgrade download check version" },
  // The owner (11-14): "theres no setting like that" - found by what it does, opened on the card's check button.
  { screen: "settings", label: "Check for updates", where: "both", target: "system updates/check for updates", keywords: "update upgrade new version software install app home screen linux system now" },
  { screen: "join", label: "Your PowStation", where: "both", keywords: "join hub enroll owner devices leave standalone setup" },
  { screen: "store", label: "Widget store", where: "both", keywords: "home widgets install" },
  { screen: "style", label: "Theme", where: "both", target: "theme", keywords: "appearance style colors colours" },
  { screen: "style", label: "Wallpaper", where: "both", target: "background", keywords: "background image" },
  // The folded/unfolded rows are the phone's two shapes; a PC has neither, and leaving them in buried the one row that
  // is the desktop's ("desktop dock position") under two that open a control the screen does not even show here.
  ...styleRows("phone", ["folded dock position", "unfolded dock position"], DOCK_WORDS),
  ...styleRows("both", ["desktop dock position", "side dock alignment", "recent apps in the drawer", "separate notifications & controls", "control center", "pet", "icon colours", "font"], DOCK_WORDS),
  // The search's spot (the user, 11-03 11:49: "Where is that setting? I couldn't find it"): found by what it is - the
  // search bar, the dock's button - and opened on its row (screens.tsx SearchOption), highlighted.
  { screen: "style", label: "Folded search: bar / dock button", where: "phone", target: "folded search", keywords: "search bar dock button icon home launcher folded cover" },
  { screen: "style", label: "Unfolded search: bar / dock button", where: "phone", target: "unfolded search", keywords: "search bar dock button icon home launcher unfolded inner" },
  { screen: "style", label: "Home", where: "both", target: "home", keywords: "dock search bar launcher" },
  { screen: "style", label: "Swipe up panels", where: "phone", target: "swipe up from the left: PowOS AI", keywords: "launcher gestures assistant" },
  ...styleRows("phone", ["swipe up from a bottom corner over apps: apps, PowOS AI"], GLASS_WORDS),
  ...styleRows("both", ["icon colors", "system colors", "glass", "glass edges", "text"], GLASS_WORDS),
  // Edge gestures are the phone's screen edges: there is no such thing on a mouse-driven desktop.
  ...["show handles", "sensitivity"].map((label) => ({ screen: "gestures" as const, label, where: "phone" as const, target: label, keywords: "settings edge gestures swipe" })),
  ...["left", "right"].flatMap((side) => ["handle", "where", "width", "swipe in", "swipe in and up", "swipe in and down", "swipe in and hold", "in and up, hold", "in and down, hold"].map((control) => ({
    screen: "gestures" as const, label: `${side} edge ${control}`, where: "phone" as const, target: `${side} edge/${control}`, keywords: "settings gestures quick tools swipe position size action",
  }))),
  { screen: "style", label: "Experimental", where: "both", target: "experimental", keywords: "experiments labs beta preview try options" },
  { screen: "style", label: "A-Z bar: the letter's apps as a list", where: "both", target: "A-Z bar: the letter's apps as a list", keywords: "experimental alphabet letters drawer launcher scrub index full names titles centred centered" },
  { screen: "gestures", label: "Edge gestures", where: "phone", target: "edge gestures", keywords: "back swipe sensitivity handles" },
  // The shell's own lock screen is the phone's; a PC locks with KWin's screen locker (searchsettings.ts kcm_screenlocker).
  { screen: "lockscreen", label: "Lock screen", where: "phone", keywords: "customize lock clock font colour color wallpaper background glance shortcuts torch camera" },
  // Settings > voice (voicesettings.tsx): found by "voice", "speech", "wake", "headset" and what each row does.
  { screen: "voice", label: "Voice", where: "both", keywords: "voice speech talk microphone dictation brain model assistant wake word tts stt headset bluetooth airpods buds" },
  // Which model answers, and what happens offline, are the same on any host; the rest is dictation and a headset,
  // and this host has no speech at all ("speech.start" answers "unavailable", so the pill hides its mic).
  ...voiceRows("both", ["brain", "when unreachable"]),
  ...voiceRows("phone", ["voice", "speed", "listener cues", "barge-in", "end of speech", "wake word", "transcription", "use headset mic during a session", "headset button starts PowOS"]),
  { screen: "linux", label: "Linux", where: "both", keywords: "install gpu driver" },
  { screen: "coding", label: "Coding agents", where: "both", keywords: "assistant development" },
  { screen: "aur", label: "Packages", where: "both", keywords: "install software aur pacman" },
  { screen: "themes", label: "Community themes", where: "both", keywords: "download appearance" },
  { screen: "licenses", label: "Licenses", where: "both", keywords: "about version open source" },
];
/** The destinations this host really has: a phone-only row on a PC opens a screen with nothing on it. */
const hereDestinations = () => settingDestinations.filter((d) => d.where === "both" || (d.where === "desktop") === desktopHost);
registerSearchProvider({ id: "settings", search: () => hereDestinations().map((s) => ({
  id: `settings:${s.screen}:${s.target ?? ""}`, label: s.label, source: "Settings", keywords: s.keywords, group: POWOS_SETTINGS,
  open: () => openScreen(s.screen, s.target),
})) });

// The host lists only pages this device can actually open. Old APKs and non-Android
// hosts can reject/omit discovery without delaying the other providers.
let nativeSettings: NativeSetting[] = [];
let nativeSettingsFetched = 0;
const nativeSettingsRevision = signal(0);
powos.on("qs.destinations", () => { nativeSettingsFetched = 0; nativeSettingsRevision.value++; });
registerSearchProvider({ id: "android-settings", async search() {
  if (Date.now() - nativeSettingsFetched > 60_000) {
    nativeSettings = await powos.qs.destinations?.() ?? [];
    nativeSettingsFetched = Date.now();
  }
  // No catch-all search action: unmatched text belongs to the launcher chat flow.
  const entries = nativeSettings.filter((entry) => entry.id !== "settings-search");
  const groups = new Map<string, SearchGroup>();
  return entries.map((entry) => {
    const detail = entry.breadcrumb ? entry.breadcrumb.replaceAll(";", " › ") : undefined;
    const group = settingGroup(entry, groups);
    return {
      id: `android-settings:${entry.id}`, label: entry.label, source: detail ? `${group.label} · ${detail}` : group.label, group, detail,
      keywords: `${entry.keywords} settings preferences android`,
      // A quick page (ui/quickpage.tsx) springing out of the result's row; an older host: its old way.
      open: () => {
        if (openQuickPage({ id: entry.id, label: entry.label })) return true;
        void powos.qs.open(entry.id);
        return false;
      },
    };
  });
} });

/** The app [entry] opens in (SettingsSearch.kt: package, its name and picture): the launcher's own icon for it where it's
 * a launcher app, as in the grid. An older host sends none: one "Android settings" group. One per package, in [cache]. */
function settingGroup(entry: NativeSetting, cache: Map<string, SearchGroup>): SearchGroup {
  const pkg = entry.package;
  if (!pkg) return { id: "android", label: "Android settings" };
  let group = cache.get(pkg);
  if (!group) {
    const app = androidApp(pkg);
    cache.set(pkg, group = { id: `android:${pkg}`, label: entry.app || app?.label || pkg, icon: app?.icon ?? entry.appIcon });
  }
  return group;
}

interface CatalogApp { app: string; name: string; enabled: boolean; error?: string; actions?: Record<string, { summary?: string; enabled?: boolean }> }
let catalog: CatalogApp[] = [];
let fetched = 0;
let loading: Promise<void> | null = null;
registerSearchProvider({ id: "app-api", async search(_text, signal) {
  if (!installedApps.value.some((a) => a.id === "local.app-api")) return [];
  if (Date.now() - fetched > 60_000) {
    loading ??= net.fetch("local.app-api", "http://127.0.0.1:3411/apps").then((r) => {
      if (r.status !== 200) throw new Error("App API unavailable");
      const data = r.json<{ apps: CatalogApp[] }>();
      catalog = Array.isArray(data.apps) ? data.apps : [];
      fetched = Date.now();
    }).finally(() => { loading = null; });
    await loading;
  }
  if (signal.aborted) return [];
  return catalog.filter((a) => a.enabled && !a.error).flatMap((a) => {
    const installed = androidApp(a.app) ?? apps.value.find((x) => x.label.toLocaleLowerCase() === a.name.toLocaleLowerCase());
    const group = { id: `app-api:${a.app}`, label: a.name, icon: installed?.icon };
    return Object.entries(a.actions ?? {})
    .filter(([, action]) => action.enabled !== false)
    .map(([id, action]) => ({
      id: `app-api:${a.app}:${id}`, label: id.replace(/[_.-]/g, " ").trim(), source: a.name, group, detail: action.summary,
      keywords: a.name,
      open: () => openApp("local.app-api", null, { app: a.app, action: id }),
    }));
  });
} });

// The phone's contacts and files (searchsources.ts), each streaming in on its own.
for (const p of personalProviders()) registerSearchProvider(p);
// The desktop's two: the windows that are open (searchwindows.ts) and System Settings' own modules
// (searchsettings.ts). Both answer nothing on a host that has neither, so the phone's results are unchanged.
registerSearchProvider(windowProvider());
registerSearchProvider(systemSettingsProvider());

const extra = signal<SearchResult[]>([]);
/** The providers still out for the current text: their placeholder groups show until each answers. */
const pendingSources = signal<string[]>([]);
export const searchPending = signal(false);
/** What's searched: the pill's text - except in a chat, where it's the next message, never a search (the user, 2026-10-28:
 * "launcher chat refreshes every keypress" - each key ran every provider, and its results re-rendered the launcher). */
/** The pill's text switched to chat because it found nothing. The user, 2026-10-29: "im typing in the launcherchat and it
 * triggers a search even after no search results" - a new chat message is typed before `chatting` is set, so every key
 * searched again and the launcher swapped between results and the chat. Once switched, that input stays chat while it
 * types on from the text that found nothing. Deleting back past it searches again (the user, 2026-10-29: "if I delete
 * so that it should have results it still shows the chat"), as do an empty pill and a different text. Holds that
 * text, "" none. */
const noMatch = signal("");
const related = (q: string, nm: string) => !!nm && !!q && q.startsWith(nm);
/** Searches run after the switch to chat (should stay 0), logged when the input ends for the device check. */
let searchesAfterChat = 0;
const searched = computed(() => {
  const q = query.value.trim();
  return chatting.value || related(q, noMatch.value) ? "" : q;
});
export const searchResults = computed(() => {
  const q = searched.value;
  if (!q) return [];
  // The apps themselves before everything else (the user, 2026-10-30), ranked on their own (launcherview.ts rankApps:
  // exact > prefix > word prefix > substring > fuzzy, ties by recent use): a synchronous filter over the loaded list, so
  // they're there in the keystroke's own render - the providers below (debounced, async) never hold or move them.
  const entries: SearchResult[] = rankApps(q, apps.value, recent.value, collator.compare)
    .map((a) => ({ id: `app:${a.key}`, label: a.label, source: "Apps", icon: a.icon, open: () => { void launch(a.key); } }));
  // Then settings pages; App API capabilities (hundreds of "open <url>" actions) are a capped tail so they cannot bury them.
  // An open window is what the user is most often reaching for after the apps themselves (the desktop has no taskbar
  // left to find it in), so it sits above the settings pages; the App API's hundreds of "open <url>" actions stay last.
  const tier = (r: SearchResult) => r.id.startsWith("app-api:") ? 3 : !r.group ? 0 : r.id.startsWith("window:") ? 1 : 2;
  const ranked = [...entries, ...extra.value.filter((r) => !r.hint).map((r) => ({ r, rank: searchRank(q, r.label, r.keywords) }))
    .filter(({ rank }) => rank >= 0).sort((a, b) => tier(a.r) - tier(b.r) || a.rank - b.rank || a.r.label.localeCompare(b.r.label)).map(({ r }) => r)];
  // The same thing twice - one setting indexed from two Android sources, an action under two ids - shows once: same
  // app, same name, same place in it.
  const seen = new Set<string>();
  const norm = (s = "") => s.trim().replace(/\s+/g, " ").toLocaleLowerCase();
  let capi = 0;
  return ranked.filter((r) => {
    // Two windows of one app often carry the SAME title (two empty Konsoles are both "~"): they are still two
    // windows, so a window row is only ever itself.
    const key = r.id.startsWith("window:") ? r.id : `${r.group?.id ?? r.id}\u0000${norm(r.label)}\u0000${norm(r.detail)}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return !r.id.startsWith("app-api:") || ++capi <= 8;
  }).slice(0, 60);
});
/**
 * Nothing the launcher can open: the text becomes a chat. An address ("github.com", "localhost:3000") counts as
 * found even with no result behind it - the web row then reads "Open github.com" and does, which is what someone
 * typing a domain into a search bar meant. Without this the row was swallowed with the rest when the switch to chat
 * happened, which is why the baseline's "Search the web" looked dead even where it worked.
 */
function nothingFound(q: string) {
  return !searchResults.peek().length && !searchAnswer.peek() && !asUrl(q);
}
/** Rows under the results that aren't results (the "Allow" row): never make the search count as finding something. */
export const searchHints = computed(() => (searched.value ? extra.value.filter((r) => r.hint) : []));
/** The inline answer to the text (math, a unit conversion): first, nearest the bar. A result: "12*7" is no chat. */
export const searchAnswer = computed(() => mathResult(searched.value));
/** "Search the web for …": always the last row while searching. */
export const searchWeb = computed(() => webResult(searched.value));
/** The sources still answering, as their groups' placeholders: never a blank wait while contacts / files are read. */
export const searchPlaceholders = computed(() => {
  if (!searched.value) return [];
  const out: SearchGroup[] = [];
  for (const p of providers.value) {
    const g = pendingSources.value.includes(p.id) ? p.placeholder?.() : null;
    if (g) out.push(g);
  }
  return out;
});
/** [searchResults] as the launcher shows them: the apps (a grid), then each app's settings and actions under it, the
 * groups in the order of their best match. */
export const searchSections = computed(() => {
  const appsFound: SearchResult[] = [];
  const groups = new Map<string, SearchGroup & { items: SearchResult[] }>();
  for (const r of searchResults.value) {
    if (!r.group) { appsFound.push(r); continue; }
    let g = groups.get(r.group.id);
    if (!g) groups.set(r.group.id, g = { ...r.group, items: [] });
    g.items.push(r);
  }
  return { apps: appsFound, groups: [...groups.values()] };
});
/**
 * Opens [result] from the launcher's search. A quick page's card (a settings result) keeps the search to come back to
 * (the user, 11-01: "it's closing when returning back"): the card's close reopens the launcher with the same query, its
 * results and their scroll, as Android's and iOS's settings search do; a second Back closes it. An app, the pop-out (↗)
 * or home leave it cleared.
 */
export function openSearchResult(result: SearchResult) {
  const q = query.peek();
  const scroll = document.querySelector<HTMLElement>(".drawer-list.results")?.scrollTop;
  closeDrawer();
  if (result.open() === true) returnAfterQuick(() => restoreSearch(q, scroll));
}

/** The launcher back up with query [q] and its results list at [scroll] (once they're there again). */
function restoreSearch(q: string, scroll: number | undefined) {
  openPanel("apps");
  query.value = q;
  if (scroll == null) return;
  let tries = 0;
  const put = () => {
    const list = document.querySelector<HTMLElement>(".drawer-list.results");
    if (list && list.scrollHeight > list.clientHeight) list.scrollTop = scroll;
    else if (++tries < 20) requestAnimationFrame(put);
  };
  requestAnimationFrame(put);
}
// State imports shell UI too; start after the module graph has initialized.
queueMicrotask(() => effect(() => {
  // query read first, always: a run that returned before reading it would leave the effect with nothing to follow.
  const q = query.value.trim();
  const nm = noMatch.peek();
  if (!nm || related(q, nm)) return;
  console.info(`search-after-chat n=${searchesAfterChat}`);
  noMatch.value = "";
  searchesAfterChat = 0;
}));
queueMicrotask(() => effect(() => {
  const q = searched.value;
  const sources = providers.value;
  nativeSettingsRevision.value;
  sourcesRevision.value;
  const controller = new AbortController();
  extra.value = [];
  searchPending.value = !!q;
  // Placeholders from the first key, through the debounce, until each source answers.
  pendingSources.value = q ? sources.filter((p) => p.placeholder).map((p) => p.id) : [];
  if (!q) return;
  const timer = setTimeout(() => {
    if (related(q, noMatch.peek()) || chatting.peek()) searchesAfterChat++;
    const found = new Map<string, SearchResult[]>();
    let remaining = sources.length;
    const finish = (id: string, results: SearchResult[]) => {
      if (controller.signal.aborted) return;
      found.set(id, results);
      extra.value = [...found.values()].flat();
      if (pendingSources.peek().includes(id)) pendingSources.value = pendingSources.peek().filter((p) => p !== id);
      searchPending.value = --remaining > 0;
      if (!remaining && nothingFound(q)) noMatch.value = q;
    };
    if (!remaining) { searchPending.value = false; if (nothingFound(q)) noMatch.value = q; }
    for (const provider of sources) {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        const result = provider.search(q, controller.signal);
        if (Array.isArray(result)) { finish(provider.id, result); continue; }
        Promise.race([result, new Promise<SearchResult[]>((resolve) => { timeout = setTimeout(() => resolve([]), 1800); })])
          .then((results) => finish(provider.id, results), () => finish(provider.id, []))
          .finally(() => clearTimeout(timeout));
      } catch { finish(provider.id, []); }
    }
  }, 100);
  return () => { clearTimeout(timer); controller.abort(); };
}));
