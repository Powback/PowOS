/**
 * The host API: the one contract between the shell (this folder) and the native side - the phone's launcher (an
 * Android WebView, ShellBridge.kt) or PowOS's desktop host. Calls are async; events come through `on`. A browser
 * without a host gets bridge.ts's mock, so the shell runs anywhere.
 */
/** apps.links: an Android app's deep links (a prefix or pattern path ends in ".*"), with the activity each opens. */
/** A rect on the page, CSS px from its top left. */
export interface PageRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** A saved proxy, as the page gets it: whether it has a password, never the password. */
export interface NetProxy {
  id: string;
  name: string;
  type: "socks5" | "http";
  host: string;
  port: number;
  user: string;
  hasPassword: boolean;
}
/** The proxy's Test: the address the internet sees behind it, or why there is none. */
export interface NetTest {
  ok: boolean;
  ip?: string;
  country?: string;
  ms?: number;
  error?: string;
}
/**
 * The answer to every apps.network request (lib/apps/powos-appnet; docs/APP-NETWORK.md). [dns]: the proxy resolves the
 * app's names too; [privateDns]: Android's Private DNS isn't off and may answer first; [shared]: the packages Android runs
 * under the same uid; [fixed]: a system one, not changeable; [saved]: the id of the proxy just saved.
 */
export interface AppNetwork {
  root?: boolean;
  app?: { mode: string; proxy?: string };
  proxies: NetProxy[];
  dns?: boolean;
  privateDns?: boolean;
  shared?: string[];
  fixed?: boolean;
  saved?: string;
  error?: string;
}
/** One of an Android app's own shortcuts (Bridge apps.shortcuts): [icon] a data URL, null: none. */
export type VoiceMode = "dictate" | "converse";

/** Settings > voice (docs/VOICE.md), sent on every voice session's start; unset = VoiceAgent's own. */
export interface VoiceSettings {
  /** VoiceAgent's LLM provider (/llm-providers: "vllm" = Local) and model (/models). */
  provider?: string;
  model?: string;
  /** A /voices id (default bf_emma). */
  voice?: string;
  /** The reply's speaking rate, 0.5-2.0: VoiceAgent's TTS speed (a conversation's start; dictation sends none). */
  speed?: number;
  backchannel?: boolean;
  bargeIn?: boolean;
  endOfSpeech?: "short" | "adaptive" | "long";
  /** On: the session starts asleep and wakes on a wake word. Unset: the server's own. */
  wakeWord?: boolean;
  /** STT language hint ("en", "no", ...). */
  language?: string;
}

/** Settings > voice's choices from VoiceAgent (/voices, /llm-providers, /models), or why there are none. */
export interface VoiceCatalog {
  voices?: string[];
  voice?: string | null;
  providers?: { id: string; label: string }[];
  provider?: string | null;
  /** Each provider's models. */
  models?: Record<string, string[]>;
  error?: string;
}

export interface AppShortcut {
  id: string;
  label: string;
  icon: string | null;
  enabled: boolean;
}

export interface AppLinks {
  pkg: string;
  label: string;
  links: { uri: string; activity?: string }[];
  /** The home-screen widgets it declares (AppWidgetProviders); absent from an older APK. Sizes in dp, targetCell* in grid cells. */
  widgets?: AppWidget[];
}

export interface AppWidget {
  provider: string;
  label: string;
  minWidth: number;
  minHeight: number;
  minResizeWidth?: number;
  minResizeHeight?: number;
  targetCellWidth?: number;
  targetCellHeight?: number;
  resize: ("horizontal" | "vertical")[];
  categories: string[];
  updatePeriodMs: number;
  preview: "image" | "layout" | "none";
  configure?: string;
}

export interface App {
  /**
   * Stable id: "a:<package/activity[@profile]>" (Android), "l:<desktop id>" (Linux / PowOS), "p:<app id>" (a PowOS app),
   * "w:<host>" (a .pow site, every one an app - synced with PowStation's catalog, opened in a web window; issue #8).
   */
  key: string;
  label: string;
  /** URL of its icon (the host serves them). */
  icon: string;
  kind: "android" | "linux" | "powos" | "web";
  /** A web app's site (kind "web"). */
  url?: string;
  /**
   * A web app's kind (kind "web"; WebApps.kt, PowStation's catalog): an installable PWA (it has a manifest), a plain
   * page, or a sleeping service (it wakes on open, so the first open takes longer). Drawn as a mark on its icon.
   */
  web?: "pwa" | "page" | "sleeps";
  /** A web app's catalog category ("infrastructure", ...), from its compose's x-pow app declaration. */
  webCategory?: string | null;
  /** A web app whose catalog didn't answer on the last try (off the LAN/VPN): kept, shown unreachable. */
  offline?: boolean;
  /** A work-profile app, a clone, or the system's own (not uninstallable). */
  work?: boolean;
  clone?: boolean;
  system?: boolean;
  /** Android: ApplicationInfo.category (0 game ... 8 accessibility), when the app says one (the app library's folders). */
  category?: number | null;
  /** Linux: its .desktop Categories ("Network;WebBrowser;"). */
  categories?: string | null;
  /** Linux: the whole desktop (Plasma), shown in its own Android activity - it opens no KWin window of its own. */
  desktop?: boolean;
}

/** CSS px; [keyboard] is the soft keyboard's height (0 while it's down). */
export interface Insets {
  top: number;
  bottom: number;
  left: number;
  right: number;
  keyboard: number;
}

export interface Cell {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Something on a home page: a widget, a pinned app or a folder of them. */
export interface HomeItem {
  key: string;
  kind: "widget" | "app" | "folder" | "appwidget" | "panel";
  page: number;
  /** Its place on the page's grid; null until placed. */
  cell: Cell | null;
  resizable: boolean;
  minSize: [number, number];
  size: [number, number] | null;
  /** widget; panel: which of the shell's own (ui/agents.tsx's "agents") */
  name?: string;
  error?: string;
  /**
   * widget: why it isn't running, when its commands need Linux - "image": the PowOS Linux image isn't on this phone (no
   * root; a tap downloads it, [mb] its size once known) - or "starting": it is, and the widgets' Linux is coming up.
   */
  linux?: { state: "image" | "starting"; mb: number | null };
  /** app: its label and the drawer's key for it */
  label?: string;
  app?: string;
  /** folder */
  apps?: { key: string; label: string; app: string }[];
  /** appwidget: another app's Android widget (its [name] is the widget's label) */
  appWidget?: AppWidgetRef;
  /** A placeholder the shell drew at once while the real tile is on its way (e.g. "Adding..."); gone with home.changed. */
  pending?: string;
  /** Shell-only (ui/stacks.tsx homeView): this tile is the top of widget stack [stack], drawn in the stack's slot. */
  stack?: string;
}

/**
 * What a hosted Android widget shows, as data ("appwidgets.data" while watchData is on): the rendered view tree
 * slimmed down. Bounds are [x, y, w, h] dp inside the widget. Roles are guesses by size/position.
 */
export interface AppWidgetTree {
  /** The widget's size, dp. */
  w: number;
  h: number;
  texts: { t: string; role: "title" | "value" | "label"; size: number; b: [number, number, number, number] }[];
  /** [ref]: a small cached picture, fetched once with appWidgets.image(ref). */
  images: { ref: string; b: [number, number, number, number]; d?: string }[];
  progress: { v: number; max: number; indeterminate: boolean; b: [number, number, number, number] }[];
  /** Each list's rows, each row its texts. */
  lists: { b: [number, number, number, number]; rows: string[][] }[];
  /** What a tap does something on: its centre goes to appWidgets.touch. */
  targets: { b: [number, number, number, number]; label: string }[];
}

/** The "appwidgets.data" event. */
export interface AppWidgetData {
  id: number;
  provider: string;
  /** Epoch ms of the read. */
  at: number;
  tree: AppWidgetTree;
}

/** An Android widget on home: the system's id for it, its provider (a component) and that provider's app. */
export interface AppWidgetRef {
  id: number;
  provider: string;
  package: string;
  /** It can be set up again after it's placed (its own settings screen). */
  reconfigurable: boolean;
  /** The smallest it may be made, dp (its provider's minimum resize size), and which sides of its tile move. */
  minDp: [number, number];
  resize: "both" | "horizontal" | "vertical";
}

/** A widget an Android app offers (the add-widget picker): sizes in dp, [preview] a picture of it (a URL). */
export interface AppWidgetProvider {
  /** Its component and profile ("package/class#serial"), what appWidgets.add takes. */
  provider: string;
  label: string;
  app: string;
  package: string;
  /** From the work profile. */
  work: boolean;
  description: string | null;
  /** The size a launcher would first give it, and the smallest it may be made. */
  sizeDp: [number, number];
  minDp: [number, number];
  /** It opens its own setup screen when added. */
  configure: boolean;
  preview: string;
}

export interface Home {
  columns: number;
  pages: number[];
  items: HomeItem[];
}

/** The quick settings that switch here: on or off, null where the phone can't (no flashlight, no access). */
export interface QuickState {
  torch: boolean | null;
  dnd: boolean | null;
  /** The control center's tiles, in the phone's own order. */
  tiles: QuickTile[];
  /** 0..1 (perceptual), and whether the phone sets it itself. */
  brightness: { value: number; auto: boolean };
  /** Media volume 0..1; the ringer: 0 silent, 1 vibrate, 2 ring. */
  volume: { value: number; ringer: number };
}

/** What's playing: nothing (playing false, no title) or a track. art: an id for /_media/<id>. */
export interface MediaState {
  available: boolean;
  playing: boolean;
  title?: string | null;
  artist?: string | null;
  album?: string | null;
  app?: string;
  package?: string;
  position?: number | null;
  duration?: number | null;
  art?: string | null;
  /** The session takes seeking (PlaybackState.ACTION_SEEK_TO). */
  seekable?: boolean;
  /** It takes skipping back / on (PlaybackState's actions); older hosts: absent (both shown). */
  canPrevious?: boolean;
  canNext?: boolean;
  /** Its own actions (PlaybackState.CustomAction: like, shuffle...), at most two: control("custom:" + id). Icon: an id for /_media/<id>. */
  actions?: { id: string; name: string; icon?: string | null }[];
  /** Where it plays: the phone, a Bluetooth device (its name), wired headphones, a cast. */
  output?: { kind: "phone" | "bluetooth" | "wired" | "cast"; name?: string | null } | null;
  /** Paused or stopped: seconds since (stock's lock screen drops a player paused for 10 minutes); null while it plays. */
  idle?: number | null;
  /** Every active session with a track, playing first, at most four (one per app): the media cards. Older hosts: absent (two at most). */
  sessions?: MediaState[];
}

/** The lock face's corner shortcuts (LockShortcuts.kt): the torch (null: no flash), whether a camera opens over the lock. */
export interface LockShortcutState {
  torch: boolean | null;
  camera: boolean;
}

/**
 * The fingerprint sensor as the lock face shows it (FingerprintSensor.kt): "udfps" an in-display one with its spot
 * (CSS px, centre + radius: the face draws it there and takes no touch on it), "side" the power button's, "other" one
 * whose place the system doesn't say, "none" no sensor. Only an enrolled finger makes it worth showing.
 */
export interface LockSensor {
  kind: "udfps" | "side" | "other" | "none";
  enrolled: boolean;
  spot: { x: number; y: number; r: number } | null;
}

/**
 * The lock face's glance under the clock (LockGlance.kt, "lock.glance"): the next alarm (epoch ms), the next event of
 * the next 12 hours, the weather now (the today widget's wttr.in; icon: its Nerd Font glyph). Each null when there's none.
 */
export interface LockGlanceState {
  alarm: number | null;
  event: { title: string; at: number } | null;
  weather: { temp: string; icon: string; place: string } | null;
}

/** One control center tile: a switch (on true/false) or an action/page (on null). */
export interface QuickTile {
  id: string;
  label: string;
  on: boolean | null;
  /** A line under the label (the carrier). */
  detail: string | null;
  /** A third-party tile's app (custom(...) ids). */
  app?: string;
}

/**
 * What this machine can do at all, so the control center can leave a control OUT instead of drawing a dead one
 * ("hide, don't fake", ui/control.tsx). QuickState.tiles already hides its own - this is for the two sliders and the
 * icon beside each: a desktop PC has no ambient-light sensor and no ringer, a box with no DDC-capable monitor takes
 * no brightness at all. Absent on a host that does not answer qs.caps (the phone): everything its tiles show works.
 */
export interface QuickCaps {
  /** A display whose brightness this host can set: else no brightness slider. */
  brightness: boolean;
  /** An ambient-light sensor behind the slider's "A" (a phone: true; a desktop PC: false). */
  autoBrightness: boolean;
  volume: boolean;
  /** qs.set("mute", 0 | 1) works: the volume slider's icon is a mute switch. */
  mute: boolean;
  /** The silent / vibrate / ring cycle (the phone's); false where the icon mutes instead. */
  ringer: boolean;
  /** More than one audio output to pick between (audio.outputs). */
  outputs: boolean;
  torch: boolean;
  /** A long press on a tile can open its own settings page (qs.open). */
  destinations: boolean;
}

/** One audio output (a sink): its id, what it calls itself, and whether sound goes there now. */
export interface AudioOutput {
  id: string;
  label: string;
  active: boolean;
}

/** The screen the assistant was opened over. */
export interface AssistScreen {
  text: string;
  screenshot: string | null;
}

/** Something an agent told the user, unread (time: Unix seconds; id: comms' message id). */
export interface AgentMail {
  id?: string;
  from: string;
  text: string;
  time: number;
  priority?: string;
}
/** An agent at work: a tmux session in PowOS; [title] its pane's (Claude Code's: the task, a spinner while working). */
/**
 * The phone-check runner on the Mac (tools/phone/verify/queue.sh), as its heartbeat file on the phone says:
 * state waiting | paused | pausedlong (paused over 1 h, checks waiting) | running | idle | stopped ("" when unknown); age: seconds since its last beat (-1: none yet).
 */
export interface VerifyState {
  state: string;
  age: number;
}

export interface AgentSession {
  name: string;
  activity: number;
  attached: boolean;
  title: string;
  path: string;
  command: string;
  /** Where it runs (`powos terms list`: phone, mac, ...); absent from a PowOS without it (its own tmux only). */
  host?: string;
  windows?: number;
  /** An agent runs in it (a live Claude Code session): it opens view-only until the user takes it over. */
  agent?: boolean;
}

/** A host "at work" lists sessions of ("ai.hosts"): how it's reached ("local" or "ssh user@address") and its state. */
export interface AgentHost {
  host: string;
  via: string;
  ok: boolean;
  error: string;
  /** When its list was read (Unix seconds); 0: never yet. */
  seen: number;
  /** Being read for the first time. */
  pending?: boolean;
  count: number;
}

/**
 * One entry of PowOS AI's chat; a tool's ok is null while it runs. A tool's [title] is the call's own description (or
 * one made from what it touches: "Read rich.tsx"), [input] what it was given (the command, the path, an edit's lines),
 * [out] what it returned, [sub] a subagent's own step (manager.py tool_title/tool_input, powos-agentsd step_of).
 */
export type ChatItem =
  | { kind: "user" | "assistant"; text: string }
  | { kind: "tool"; name: string; hint: string; ok: boolean | null; out?: string; title?: string; input?: string; id?: string; sub?: boolean }
  | { kind: "note"; text: string; error: boolean };
/** A notification as the panel shows it; [icon] its app's drawer icon, [time] Unix seconds. */
export interface PhoneNotification {
  key: string;
  app: string;
  icon: string | null;
  title: string;
  text: string;
  time: number;
  clearable: boolean;
  profile: string | null;
  /**
   * Its buttons in order (notifications.action's index); [input]: it takes a typed reply; [semantic]: what the app
   * says it does (Notification.Action.SEMANTIC_ACTION_*: 1 reply, 2 mark as read; 0 or absent: not said).
   */
  actions?: { title: string; input: boolean; semantic?: number }[];
  /** Notification.category ("alarm", "call", "msg", ...): an alarm's or a call's banner stays up longer. */
  category?: string | null;
  /** Its app's package (an older host: none). */
  pkg?: string;
  /** Android's group key (the app's bundle; its summary is never listed itself), null when it's in none. */
  group?: string | null;
  /** A conversation (a messaging-style one): shown on its own, above the groups. */
  conversation?: boolean;
  /** A media player's own (it names a MediaSession): the lock face shows that session's media card in its place. */
  media?: boolean;
  /** MessagingStyle's messages, oldest first (the last few): [sender] "" is the phone's own user, [time] Unix ms. */
  messages?: { sender: string; text: string; time: number }[];
  /** MessagingStyle's conversation title (a group's or a channel's name), null for one-to-one. */
  conversationTitle?: string | null;
  groupConversation?: boolean;
  /** It has a tap action: open() opens the conversation. */
  tappable?: boolean;
  /**
   * Stock's launcher would count it on its app's icon dot (Ranking: not silent - importance above LOW, not minimised -
   * and its channel allows dots). false: no dot (apps/notifdots.ts); absent (an older host): counted.
   */
  dot?: boolean;
}
/**
 * A recent task, as the switcher (ui/recents.tsx) shows it: [id] the system's, [key] and [icon] its app's in the drawer (null when it
 * isn't there), [snapshot] its last frame (a new URL each listing).
 */
/** A floating app window on the unfolded home (system/WindowFrames.kt): its task, app, name, and whether it's minimised. */
export interface AppWindow {
  id: number;
  pkg: string;
  label: string;
  minimised: boolean;
  /** On a home page not on screen (ui/desktops.ts): out of sight until home shows that page. */
  away?: boolean;
  /** The shell's key of the PowOS (Linux) app it shows ("l:..."): its task is PowOS's own, so pkg says nothing. */
  app?: string;  /** Where it shows on the screen, device px [left, top, right, bottom]; absent while hidden or minimised. */
  bounds?: [number, number, number, number];
}

/** Another of the account's devices ("Continue on..."). */
export interface HandoffTarget {
  id: string;
  name: string;
}

/** A page or app handed to another device (devices/Handoff.kt): a launcher key ("p:", "l:", "a:", "w:") and/or a URL. */
export interface Handoff {
  title?: string;
  url?: string;
  app?: string;
  route?: Record<string, string>;
}

export interface RecentTask {
  id: number;
  label: string;
  key: string | null;
  icon: string | null;
  snapshot: string;
  /** Unfolded: it comes back as a floating window (its card grows to [window], or the host opens it out of the card). */
  floats?: boolean;
  /** A floating window already: where it is (CSS px of the page), where it comes back. */
  window?: { left: number; top: number; width: number; height: number };
  /** A web window's task (ui/webwindows.tsx): that window's id - on its display, or [fullScreen]. */
  webwindow?: number;
  /** A web window's app made a full-screen app (its bar's button): its card offers "Back to window". */
  fullScreen?: boolean;
  /** PP1: a web window's app that went to Android's PiP / a floating window by itself: its card says PiP. */
  pip?: boolean;
  /**
   * Android's split screen (WM Shell's) as one card: its apps left / top first, each with its share of the screen.
   * The card's [id] is the first one's; a tap restores the split (tasks.openSplit), a swipe closes them all.
   */
  split?: SplitSide[];
  /** How the split divides the screen (SplitDrawer.layout): "2h" side by side, "2v" one over the other (folded). */
  splitLayout?: "2h" | "2v";
}

/** An app running with no card ([Bridge.apps.background]): its key ("a:" / "l:"), name, icon; [frozen]: asleep. */
export interface BackgroundApp {
  key: string;
  label: string;
  icon: string | null;
  frozen?: boolean;
}

/** Android's split screen as the pair entity (ui/splitpair.ts): its tasks and their apps, left / top first. */
/** tasks.canvasDock's answer: [ok], or why not (shown to the user as is). */
export interface CanvasDockResult {
  ok: boolean;
  reason?: string;
}

/**
 * Open Canvas as FlexibleWindowManager reads it without a permission: in it, the "pick a second app" state, each
 * task's region (task id -> [left, top, right, bottom], screen px).
 */
export interface CanvasState {
  inCanvas: boolean;
  minimized: boolean;
  regions: Record<string, number[]>;
}

export interface SplitPair {
  ids: number[];
  keys: string[];
  /** "2h" side by side, "2v" one over the other. */
  layout: string;
}

/** A pair (2-4 apps used together: Android's split, a tiling of web windows) as one recent entry (ui/pairs.tsx). */
export interface AppPair {
  /** Its apps, left / top first (a tiling's tile order). */
  keys: string[];
  /** As a tiling names it: "2h", "2v", ...; how its combined icon is laid out and how it splits again. */
  layout: string;
}

/** One app of a split card ([RecentTask.split]). */
export interface SplitSide {
  id: number;
  label: string;
  icon: string | null;
  snapshot: string;
  /** Its share of the screen (0..1). */
  share: number;
}
/** [available]: the launcher may read them (it has notification access). */
/**
 * A window on the desktop (PowOS's desktop host: KWin's window list through libtaskmanager). [id] is the host's
 * (KWin's window uuid); [icon] a URL the host serves.
 */
export interface DesktopWindow {
  id: string;
  title: string;
  /** Its app id (the .desktop name: "org.kde.konsole"), "" when unknown. */
  app: string;
  appName: string;
  icon: string;
  active: boolean;
  minimized: boolean;
  /** The screen it is on, by name ("DP-3"), as a surface knows its own (index.html?screen=): "" where none matched.
   * A panel shows the windows of ITS screen; a host that does not say leaves the field out. */
  screen?: string;
  /** The home page it belongs to: the index of its virtual desktop. -1 on every page (onAllDesktops) or unknown. */
  desktop?: number;
  onAllDesktops?: boolean;
  /** An Android app's window (the phone's session: app id "android-<package>"). */
  android?: boolean;
  /** An Android app still on the phone's own screen: a stand-in - activating it moves the app into a window. */
  onPhone?: boolean;
}

export interface NotificationList {
  available: boolean;
  items: PhoneNotification[];
  /** The host takes notifications.snooze (an older APK doesn't: no Snooze shown). */
  snooze?: boolean;
}

/** The colors in use: the launcher's palette as CSS (background, surface, foreground, muted, accent, border, red, ...), and the theme's own by name (color0-15, cursor, ...). */
export interface ThemeColors {
  name: string;
  light: boolean;
  css: Record<string, string>;
  colors: Record<string, string>;
}
/** The wallpaper as an image ([url] on the page's origin, [rev] new whenever it's another picture), or none. */
export interface GlassSource {
  wallpaper: { url: string; rev: string; source: string } | null;
  blurBehind: boolean;
}
/** A theme to pick: what its swatch shows (background, foreground, accent, red, yellow, green, magenta). */
export interface ThemeChoice {
  name: string;
  title: string;
  colors: Record<string, string>;
}

/** A widget's full-size screen, open over home ([key] null: none). A terminal's is edge to edge, without a title. */
export interface WidgetScreen {
  key: string | null;
  terminal?: boolean;
  title?: string;
}

export interface Chat {
  busy: boolean;
  items: ChatItem[];
  /** A thread of its own open instead of the main conversation (PowosAiChat.Thread): "create app"'s. */
  thread?: { dir: string; title: string; kind: string } | null;
  /**
   * Sent mid-turn, waiting for theirs, oldest first (PowosAiChat.queued): every chat shows them at once. Absent from a
   * host that doesn't queue (an older APK): the page queues itself (assistant.ts).
   */
  queued?: { id: number; text: string }[];
  /** This host can stop a turn (ai.stop: the pill's send turns into stop while one runs). Absent: an older APK. */
  stoppable?: boolean;
  /** A stop was asked (ai.stop) and the turn hasn't ended yet. */
  stopping?: boolean;
  /**
   * How PowOS AI is signed in (`powos manager --auth`): "endpoint" the machine's fleet endpoint (the owner's devices),
   * "login" Claude Code's own login in the image (the user's own Claude account), "signin" neither - the page shows
   * Sign in to Claude (powai.tsx SignIn), "install" the manager's claude isn't installed (whatever the sign-in) - the
   * page shows Install Claude (claudeinstall.tsx). "" or absent: not known yet (an older host).
   */
  auth?: "endpoint" | "login" | "signin" | "relogin" | "install" | "";
  /** Install Claude's state (ClaudeInstall.json): [running], the installer's latest [line], why it failed. ?: older hosts. */
  install?: { running: boolean; line: string; error: string };
  /** The native Claude sign-in (ClaudeSignIn.kt; claude-login through the fleet authority or in the image). ?: older hosts. */
  signin?: ClaudeSignInState;
}

/**
 * The native Claude sign-in's state (ClaudeSignIn.json). [phase]: "" idle, "starting" (asking for the link), "code"
 * (the link is open in the browser: paste the code), "checking", "done", "error" ([error] says why). [state] the
 * login's: "ok", "missing" (no login yet), "refresh" (its refresh failed: "run /login"), "unknown". [mode] "authority"
 * (the fleet's claude-auth.pow, [tenant] its subscription) or "direct" (this machine's own login).
 */
export interface ClaudeSignInState {
  phase: "" | "starting" | "code" | "checking" | "done" | "error";
  url: string;
  error: string;
  mode: "authority" | "direct" | "";
  state: "ok" | "missing" | "refresh" | "unknown" | "";
  tenant: string;
  why: string;
  canLogin: boolean;
}

/** An app that runs, or one frozen (asleep in RAM: powos-sleep-gui, a game frozen with Steam). */
export type RunState = "running" | "frozen";

/** A main-thread message that held the host's UI thread (the WebView's draw thread) over thresholdMs. Times: epoch ms. */
export type NativeBlock = { at: number; ms: number; msg?: string; bridge?: string; lastCall?: string; lastCallAgoMs?: number | null; stack?: string | null };
/** The host's native section of a perf trace (perf.native). */
/** One slow frame of home's window (FrameMetrics, ms per phase; `delay` = waiting for the UI thread to start it). */
export type NativeFrame = { at: number; ms: number; delay: number; input: number; animation: number; layout: number; draw: number; sync: number; command: number; swap: number; gpu?: number; deadline?: number };
/** A gap: `seen` = the sampler's lines while it was open with no long message ("main=<state> <stack> | rt=<RenderThread state>"). */
export type NativeGap = { at: number; ms: number; lastCall?: string; seen?: string[] };
export type NativePerf = { thresholdMs: number; blocks: NativeBlock[]; frameGaps: NativeGap[]; frames?: { count: number; missed: number; slow: NativeFrame[] };
  /** The WebViews' Chrome trace of the recording (WebTrace.kt): its path in the guest, or why there is none. */
  chromeTrace?: string };
/** The PowOS window in front (a game): its surface's presents since its consumer started; `at` = host epoch ms. */
export type FrontPresents = { id: number; presented: number; undrawn: number; at: number };

/**
 * The battery (host: system/Charging.kt). An older host sends only level + charging: every other field is optional.
 * speed is the charger's class by its power (W): slow < 5, normal, fast >= 7.5, superfast >= 20 (Charging.kt's header).
 */
export type Battery = {
  level: number | null;
  charging: boolean;
  plugged?: "ac" | "usb" | "wireless" | "dock" | null;
  full?: boolean;
  /** Plugged in but not charging (battery protection holding it). */
  held?: boolean;
  speed?: "slow" | "normal" | "fast" | "superfast" | null;
  watts?: number | null;
  wattsFrom?: "charger" | "measured" | null;
  /** ms until full: Android's own estimate, null when it can't tell. */
  fullInMs?: number | null;
};

/**
 * The machine's power profile ("power.profile"): which of them is in force, the ones this machine offers in its own
 * order (Linux: net.hadess.PowerProfiles, which is tuned-ppd on PowOS), and, when performance is being held back, the
 * reason the daemon gives for it ("lap-detected", "high-operating-temperature") - so a performance tile says why it
 * is doing nothing instead of looking broken. No daemon: active null and an empty list.
 */
export type PowerProfiles = { active: string | null; profiles: string[]; degraded: string | null };

/**
 * A live activity (host: system/LiveActivities.kt), from an ongoing notification: media that plays, a call, a timer or
 * stopwatch ([clock]: epoch ms, counting up from [base] or [down] to it), progress (0..1, null indeterminate) - a
 * download, a ship, a PowOS AI task - or Android 16's promoted "live update". [key] the notification's.
 */
export type LiveActivity = {
  key: string;
  kind: "call" | "timer" | "progress" | "live" | "media";
  app: string;
  title: string | null;
  text: string | null;
  clock?: { base: number; down: boolean };
  progress?: number | null;
};

/** Visible system chrome is shared web UI; hosts supply state and perform scoped actions. */
export interface ChromeState {
  kind: "window" | "grip" | "status";
  clock?: string;
  notifications?: number | null;
  title?: string;
  icon?: string;
  maximised?: boolean;
  pressed?: string | null;
  battery?: number | null;
  charging?: boolean;
  network?: "wifi" | "cellular" | "ethernet" | "offline" | null;
  vpn?: boolean;
  left?: number;
  right?: number;
  /** A maximised web window's bar merged with the status bar: its title's end / its controls' width (CSS px from each side). */
  mergeLeft?: number;
  mergeRight?: number;
  /** A centred camera hole's left edge (CSS px; the folded cover screen). */
  holeLeft?: number;
  /** The camera's hole on this screen (CSS px, the strip's own coordinates; the hole itself, not the padded cutout box - StatusChrome.kt CameraHole): folded the cover's, unfolded the inner's. */
  camera?: { x: number; y: number; width: number; height: number };
  /** What's going on now, round the camera ring (StatusChrome.kt LiveActivities; ui/chrome.tsx LiveIsland): the first is drawn. */
  live?: LiveActivity[];
  /** The recording light (StatusChrome.kt RecordingWatcher, AppOps active ops): what's in use - camera, screen capture, mic. */
  recording?: "camera" | "screen" | "mic" | null;
  /** The apps using it (package names). */
  recordingApps?: string[];
}
/** One SIM slot's icon on the status bar (StatusIcons.Cell, StatusSignals.kt). */
export interface StatusCell {
  slot: number;
  sim: "ready" | "absent" | "locked" | "error" | "unknown";
  /** Signal bars 0-4, null: no reading yet. */
  bars: number | null;
  service: "in" | "none" | "emergency" | "off";
  /** "5G", "LTE", "4G+", "H+"... - the data SIM's only. */
  type: string | null;
  roaming: boolean;
  activity: "in" | "out" | "inout" | null;
  data: boolean;
  carrier: string | null;
}
/**
 * The status bar's system icons, the stock set ("system.status", StatusSignals.kt: every one pushed by Android, never
 * polled). A host without it (desktop, an older APK) has none: the bar shows what ChromeState carries.
 */
export interface SystemStatus {
  cells: StatusCell[];
  airplane: boolean;
  /** Wi-Fi connected: bars 0-4; null: not on Wi-Fi. */
  wifi: number | null;
  wifiInternet: boolean;
  hotspot: boolean;
  bluetooth: "off" | "on" | "connected";
  bluetoothBattery: number | null;
  nfc: boolean;
  location: boolean;
  dnd: boolean;
  ringer: "normal" | "vibrate" | "silent";
  /** The next alarm, epoch ms. */
  alarm: number | null;
  dataSaver: boolean;
  batterySaver: boolean;
  cast: boolean;
  /** No phone permission: only the first SIM, no 5G/LTE+ override. */
  limited: boolean;
  /** One per app, newest first: its small icon (an alpha mask, tinted by the bar). */
  notifications: { key: string; pkg: string; url: string }[];
}
/** What an app uses that the shade's privacy row names (RecordingOps.Kind). */
export type PrivacyKind = "camera" | "screen" | "mic" | "location";
/** One app in the shade's privacy row (ShellBridge privacyList). */
export interface PrivacyUse {
  pkg: string;
  uid: number;
  /** Its name, as the drawer shows it. */
  app: string;
  /** Its drawer icon's URL, or null (a system service, PowOS itself). */
  icon: string | null;
  kinds: PrivacyKind[];
  /** Still using it; else [ended] says when the last of it stopped (epoch ms). */
  active: boolean;
  ended: number | null;
  /** PowOS itself (its dictation): the chip stops it rather than opening a permission page. */
  own: boolean;
  /** A capture Android names no app for (non-root: AudioManager / CameraManager) - pkg "", "An app"; opens privacy settings. */
  anonymous?: boolean;
}
export interface PrivacyList { now: number; items: PrivacyUse[] }
export interface ChromeRegion { action: string; x: number; y: number; width: number; height: number }

/** A web window's element rect (CSS px, the viewport). */
/** One of the host's live web windows (WebWindows.list): frame/body in viewport CSS px once the page placed it. */
export interface HostWebWindow {
  id: number;
  key: string;
  label: string;
  state: "floating" | "minimised" | "full" | "pip";
  live?: boolean;
  task?: number;
  ownFrame?: boolean;
  frame?: WebWindowRect;
  body?: WebWindowRect;
  /** TS1: its app's content zoom (its display's dpi over the window's own), when not 1. */
  zoom?: number;
  /** Plan 2.3: the page's own layout record as it wrote it ("webwindows.layout"; ui/webwindows.tsx [WindowLayout]). */
  layout?: string;
  /** Plan 2.2: a Linux window's failure ("webwindows.failed"), while it is shown as not responding. */
  failed?: string;
  kwin?: number;
}

/** A KWin window offered to the page and not opened yet (plan 2.2; "webwindows.adopt"). */
/** [parent]: the web window it belongs with (kwin 0044 "parent": a dialog, a second window of the app; §3.2 transients). */
export interface HostLinuxOffer {
  kwin: number;
  key: string;
  label: string;
  ownFrame?: boolean;
  alts?: string[];
  parent?: number;
  /** §3.2 T2b (kwin 0079): a dialog's own body size, CSS px - the page frames it at that size over its parent. */
  size?: { width: number; height: number };
  /** §3.2 T2b (kwin 0079): a modal dialog - a tap on its parent raises it, the parent takes no input meanwhile. */
  modal?: boolean;
}

/** The host snapshot, "webwindows.list" true (docs/WEB_WINDOWS.md "The host snapshot: the contract"). */
export interface HostWebWindowsSnapshot {
  generation: number;
  windows: HostWebWindow[];
  pendingLinux?: HostLinuxOffer[];
  /** Plan 2.3: the page's record per home page with a tiling or a tab group, page number -> JSON. */
  pages?: Record<string, string>;
}

export interface WebWindowRect { left: number; top: number; width: number; height: number }

/** An automation's "when" (Automations.kt reads the same JSON). days: 0 = Sunday; none = every day. */
export type AutomationTrigger =
  | { kind: "time"; at: string; days?: number[] }
  | { kind: "place"; when: "arrive" | "leave"; lat: number; lng: number; radius: number; label?: string }
  | { kind: "app"; pkg: string }
  | { kind: "charger"; when: "connected" | "disconnected" }
  | { kind: "bluetooth"; when: "connected" | "disconnected"; device?: string };

/** An automation's "do": in order. */
export type AutomationAction =
  | { kind: "notify"; title: string; text: string }
  | { kind: "open"; target: string }
  | { kind: "toggle"; what: "wifi" | "bt" | "dnd"; on: boolean }
  | { kind: "focus"; mode: string }
  | { kind: "appapi"; app: string; action: string; args?: Record<string, unknown> };

export interface Automation {
  id: string;
  name: string;
  on: boolean;
  trigger: AutomationTrigger;
  /** Only on these weekdays / between from and to (HH:MM, over midnight when to < from). */
  conditions?: { days?: number[]; from?: string; to?: string };
  actions: AutomationAction[];
  /** The app's: when it last ran, what it did. */
  lastRan?: number;
  lastResult?: string;
}

export interface ApiActionRef {
  app: string;
  appName: string;
  action: string;
  summary: string;
  safety: string;
}

export interface Bridge {
  /** Perf traces (?: hosts from before it): saves JSON under the AI shared dir, returns its path in PowOS. */
  /** The one search/chat bar input home's bar and the launcher overlay share (barsync.ts): the host keeps the latest and
   *  broadcasts it to the other windows as "bar.input". Hosts from before it: absent. */
  bar?: { publish(v: BarInput): Promise<BarInput | null>; get(): Promise<BarInput | null> };
  perf?: { save(json: string): Promise<string | null>; /** Main shell frame sample to the other windows (hosts from before it: absent). */ publish?(json: string): Promise<unknown>;
    /** The host's main-thread blocks while recording (true: started; the trace section on stop). Older hosts: absent. */ native?(on: boolean): Promise<NativePerf | true | null>;
    /** The front PowOS window's presents (null: none in front); hosts from before it reject it. */ front?(): Promise<FrontPresents | null>;
    /** Home's frames from its window (FrameMetrics) to the bar's meter as "perf.sample", at most 2/s; hosts from before it reject it. */ frames?(on: boolean): Promise<boolean> };
  chrome: {
    state(): Promise<ChromeState>;
    ready(): Promise<void>;
    action(action: string): Promise<void>;
    regions(regions: ChromeRegion[]): Promise<void>;
  };
  /** "android" | "powos" | "mock" */
  host: string;
  apps: {
    list(): Promise<App[]>;
    /** [opts.fullScreen]: a plain full-screen start (the Android host: no freeform/canvas options, DB1/no-canvas). */
    launch(key: string, opts?: { fullScreen?: boolean }): Promise<void>;
    info(key: string): Promise<void>;
    uninstall(key: string): Promise<void>;
    /** Settings > style > icons: every Android app's raw icon, layers and PowOS's bake, zipped and uploaded; the line to show ("Sent 87 icons"). Android only. */
    iconDiagnostics?(): Promise<string>;
    /**
     * Which apps run, app key -> "running" | "frozen" (only those that do); "apps.running" carries it again on every
     * change. Android: an app with a task in recents; Linux, Steam and its games: a window, frozen by powos-sleep-gui.
     * Only where the host knows it.
     */
    running?(): Promise<Record<string, RunState>>;
    /**
     * The phone's own PowOS apps (apps/localapps.ts): the ones its APK ships and the ones in its files, and whether it
     * is rooted and SpacetimeDB is up. Android only; an older APK rejects it ("no such call").
     */
    local?(): Promise<import("./apps/localapps.ts").LocalApps>;
    /** No root: opens the PowOS Linux image's download (the engine's install screen). Android only. */
    getLinux?(): Promise<void>;
    /**
     * An Android app's deep links (App API's "+ add app"): the URIs its exported VIEW/BROWSABLE intent filters open,
     * read from its manifest - nothing is fired. Android only; an older APK rejects it ("no such call").
     */
    links?(pkg: string): Promise<AppLinks>;
    /**
     * Closes a Steam game or Steam itself cleanly (the games tooling's stop, not a removed task); false: not one of
     * those, or nothing to close - the caller removes its tasks. An older host rejects it ("no such call").
     */
    close?(key: string): Promise<boolean>;
    /**
     * Apps running with no task of their own (the switcher's "Running in background", ui/recents.tsx): Android apps
     * whose processes do work (a foreground service: Termux's session), the session's tracked Linux apps (Steam in its
     * tray). Never PowOS, system or persistent apps. The phone's only; an older APK rejects it ("no such call").
     */
    background?(): Promise<BackgroundApp[]>;
    /** Stops background app [key] (Android: force-stopped; Linux: [close]'s clean close). False: not stopped. */
    stopBackground?(key: string): Promise<boolean>;
    /**
     * What `.pow` web app [key] ("w:<host>") was allowed in its window: "microphone", "camera", "location", "midi"
     * (WebAppPermissions.kt). An older APK rejects it ("no such call").
     */
    permissions?(key: string): Promise<string[]>;
    /** Takes [kind] back from web app [key] ([permissions]); the site asks again next time. False: it didn't have it. */
    revoke?(key: string, kind: string): Promise<boolean>;
    /**
     * An Android app's own shortcuts (Chrome "New tab", Gmail "Compose"), as stock launchers list them on a long press:
     * at most 4, stock order (AppShortcuts.kt). None unless PowOS is the shortcut host (the default launcher). Android
     * only; an older APK rejects it ("no such call").
     */
    shortcuts?(key: string): Promise<AppShortcut[]>;
    /**
     * How an Android app reaches the network: { op: "get" | "set" | "save" | "delete" | "test", ... } (AppNetwork.kt). The
     * phone's; an older APK rejects it ("no such call").
     */
    network?(q: Record<string, unknown>): Promise<AppNetwork>;
    /** Starts [key]'s shortcut [id] (into its window on the web desktop, as a launch); false: not the shortcut host. */
    startShortcut?(key: string, id: string): Promise<boolean>;
  };
  usage: {
    /** Keys, last opened first. */
    recent(limit: number): Promise<string[]>;
    /** Keys, most used first (decayed launch counts): the launcher's "Suggested". The phone's only (older APK: rejects). */
    frequent?(limit: number): Promise<string[]>;
  };
  /** The launcher's "Quick launch" folders (FilePlaces.kt): only those that open on this host. The phone's only. */
  files?: {
    places(): Promise<FilePlace[]>;
    /** False: it couldn't be opened. */
    open(id: string): Promise<boolean>;
  };
  /**
   * The launcher search's personal sources (SearchSources.kt; searchsources.ts): the phone's contacts and files, and
   * the web. Ids only travel back: the host rebuilds the URI / number from them. The phone's only; an older APK rejects.
   */
  search?: {
    /** What it may read; [ask]: the search's "Allow" row is still wanted (asked once, a "no" kept). */
    state(): Promise<SearchSourceState>;
    /** Asks once: "granted" (rooted), "asked" (the dialog is up; "search.permission" follows), "done" (asked before). */
    ask(): Promise<"granted" | "asked" | "done">;
    contacts(text: string): Promise<SearchContact[]>;
    files(text: string): Promise<SearchFile[]>;
    /** A contact's card, the dialer with its number ("call"), a file in its viewer. False: it couldn't. */
    open(kind: "contact" | "call" | "file", id: string): Promise<boolean>;
    /** The phone's web search for [text] (its search app, else the browser). */
    web(text: string): Promise<boolean>;
  };
  /** The shell's own data files (data/*.json), kept by the host. */
  store: {
    get<T = unknown>(name: string): Promise<T | null>;
    set(name: string, value: unknown): Promise<void>;
  };
  /** The home screen, shared with the Compose launcher while both exist. */
  home: {
    get(): Promise<Home>;
    /** Moves or resizes an item (to another page too). */
    place(key: string, cell: Cell, page: number): Promise<void>;
    /** Pins an app (a drawer key) to a page, at a cell if given; returns the item's key. */
    add(app: string, page: number, cell?: Cell): Promise<string>;
    remove(key: string): Promise<void>;
    /** Drops an app item on another app or a folder: into one folder. Returns the folder's key. */
    group(key: string, target: string): Promise<string | null>;
    /** Gives items without a cell (a store widget, an app pinned from a menu) the first free spot on a grid this big. */
    arrange(cols: number, rows: number): Promise<void>;
    /** Puts the shell's own panel [name] ("agents") on [page] at [cell]; returns its key ("panel:<name>"). */
    addPanel(name: string, page: number, cell: Cell): Promise<string>;
  };
  /**
   * OWL widgets: the host runs them; the page draws their trees, sent as "widget.tree" ({ key, screen, tree }) while
   * watched, and sends back events and sizes. [screen]: the widget's full-screen block instead of its tile.
   */
  widgets: {
    watch(key: string, screen?: boolean): Promise<void>;
    unwatch(key: string, screen?: boolean): Promise<void>;
    /** Runs a handler (onTap, onDrag, onChange) of element [id] with its numbers (x, y, dx, dy in dp). */
    fire(key: string, screen: boolean, id: string, name: string, args: number[]): Promise<void>;
    /** The tile's size: cells (cols, rows) and dp. */
    size(key: string, cols: number, rows: number, width: number, height: number): Promise<void>;
    /** A Canvas's size in dp: its drawing is evaluated at it. */
    canvas(key: string, id: string, width: number, height: number): Promise<void>;
    /** The face widget text is drawn in (ui/owl.tsx fontMetrics()): what the widgets' measure() answers from. */
    metrics(m: { regular: Record<string, number>; bold: Record<string, number>; other: number }): Promise<void>;
    /** The home page on screen (a page number): widgets on it and beside it run their sources. */
    page(page: number): Promise<void>;
    /** A tap on the tile that no element took: the widget's own onTap (often screen(), opening it full size). */
    tap(key: string): Promise<void>;
    /** The widget screen open now; "widget.screen" brings each change. */
    screen(): Promise<WidgetScreen>;
    closeScreen(): Promise<void>;
  };
  /**
   * Other apps' Android widgets on home (items of kind "appwidget"): the host draws each off screen and sends its
   * frames ("appwidgets.frame" { id, url } while watched); the page sends touches back. Placed, moved and removed
   * through home like any item.
   */
  appWidgets: {
    providers(): Promise<AppWidgetProvider[]>;
    /**
     * Puts [provider]'s widget at [cell] on [page], [width] x [height] dp. "pending": Android asks the user first
     * (allow PowOS to create widgets, then the widget's setup) - "home.changed" brings it, "appwidgets.failed" says
     * it didn't happen.
     */
    add(
      provider: string,
      page: number,
      cell: Cell,
      width: number,
      height: number,
    ): Promise<"added" | "pending" | "failed">;
    /**
     * Shows widget [id] at [width] x [height] (its tile, CSS px): answers its latest frame's URL (if any) and whether
     * it has a list to scroll; "appwidgets.frame" ({ id, url, scrolls }) brings each next.
     */
    watch(id: number, width: number, height: number): Promise<{ url: string | null; scrolls: boolean } | null>;
    unwatch(id: number): Promise<void>;
    /**
     * Host-optional (f307: feature-detect `powos.appWidgets.watchData`). Turns widget [id]'s data mode on or off: while
     * on, "appwidgets.data" ({@link AppWidgetData}) comes after each update that changed what it shows (at most about
     * once a second); the widget is hosted without frames. Off for every widget until asked, so idle ones cost nothing.
     */
    watchData?(id: number, on: boolean): Promise<void>;
    /** Host-optional: the picture [ref] of an {@link AppWidgetTree} image, a small PNG data URL (null once forgotten). */
    image?(ref: string): Promise<string | null>;
    /** A touch on its tile at (x, y) of a tile [width] x [height] CSS px; "cancel": the page took the gesture. */
    touch(
      id: number,
      action: "down" | "move" | "up" | "cancel",
      x: number,
      y: number,
      width: number,
      height: number,
    ): Promise<void>;
    /** Its own setup screen again. */
    configure(id: number): Promise<void>;
  };
  /**
   * PowOS AI: the conversation with PowOS's manager, the one its own app (and the desktop's manager widget) shows.
   * "ai.changed" brings the whole chat ({ busy, items }) as a turn streams in.
   */
  ai: {
    chat(): Promise<Chat>;
    /** Asks it: one turn, streamed into the chat. [recents] false: not also put into the app switcher (that briefly shows the chat activity over home). */
    send(text: string, recents?: boolean): Promise<void>;
    /** Takes a queued message back before its turn: it's never sent (?: hosts from before the queue). */
    unqueue?(id: number): Promise<void>;
    /** Stops the turn under way (the pill's stop button): what it said so far stays, then "stopped" (?: older hosts). */
    stop?(): Promise<void>;
    /**
     * "Test now": the verify queue (tools/phone/verify/queue.sh, on the Mac) runs [task]'s queued phone checks at once
     * ("all": every queued one), not waiting for the phone to sit idle. ?: hosts from before it.
     */
    verifyGo?(task: string): Promise<void>;
    /**
     * The user's verdict on a shipped task (the AI page's "works" / "still broken"): the board's own CLI in the PowOS
     * session records it as a phone check named "you" (PASS / FAIL) and closes the task (works) or leaves it open for
     * an agent (still broken). [line]: the check's line - "still broken: <the user's words>" (an older host ignores
     * it). Resolves once the board has it. ?: hosts from before it ("no such call").
     */
    verdict?(task: string, works: boolean, line?: string): Promise<void>;
    /**
     * Asks for the verify runner's state; it comes as "verify.state" (VerifyState). ?: hosts from before it (their
     * call rejects "no such call": the page then shows no "checks paused").
     */
    verifyState?(): Promise<void>;
    /**
     * Stops the phone checks: the runner kills the running one and pauses the queue (the test pill's x; verifyGo "all"
     * resumes). [dry]: nothing stopped - it only answers, so a page can tell this host has it (older ones reject "no
     * such call"). ?: hosts from before it.
     */
    verifyStop?(dry?: boolean): Promise<void>;
    /** Opens PowOS AI's own app. */
    open(): Promise<void>;
    /**
     * Home's PowOS AI page shown or not (powai.tsx). Hosts since 11-02 take it and drop it: the side button opens the
     * assist overlay over that page too (the user: "I tried to open like the AI overlay with the side button on the AI
     * page and it doesn't work"), so no host sends "ai.focus" any more. ?: older hosts.
     */
    pageShown?(shown: boolean): Promise<void>;
    /**
     * "Create app": a fresh thread in a new directory, building [description] as a PowOS app (`powos app new` /
     * `install`). False while a turn is under way (or PowOS isn't running).
     */
    newApp(description: string): Promise<boolean>;
    /** Back from a thread to the main conversation. False while a turn is under way. */
    closeThread(): Promise<boolean>;
    /**
     * A spoken turn (the side button's assistant talking, assistvoice.tsx) into the conversation as it was said: the
     * user's words, then the reply ("" = none). Nothing is asked - the voice brain already answered. ?: older hosts.
     */
    record?(user: string, reply: string): Promise<void>;
    /** Asks again how it's signed in (Chat.auth, as "ai.changed"): after the sign-in terminal ends. ?: older hosts. */
    auth?(): Promise<void>;
    /** Install Claude (auth "install"): `powos manager --install`, its progress as Chat.install. ?: older hosts. */
    install?(): Promise<void>;
    /** Settings > AI's Sign out: Claude Code's own logout in the image (never the endpoint's). ?: older hosts. */
    signOut?(): Promise<void>;
    /**
     * The native Claude sign-in (Chat.signin, as "ai.changed"): [start] the Login button (the link opens in the browser),
     * [complete] the pasted code#state, [cancel] closing it, [reopen] the link again, [status] asked again. ?: older hosts.
     */
    signin?: { status(): Promise<void>; start(): Promise<void>; complete(code: string): Promise<void>; cancel(): Promise<void>; reopen(): Promise<void> };
    /** What agents told the user and is unread, newest first ("ai.mail" brings it again). */
    mail(): Promise<AgentMail[]>;
    /**
     * Marks one read ([mailRead]) or all ([mailClear]): read everywhere - its notification goes, and it's out of the
     * user's comms inbox.
     */
    mailRead(id: string): Promise<void>;
    mailClear(): Promise<void>;
    /** Asks for the agents at work (PowOS's tmux sessions); they come as "ai.sessions" (AgentSession[]). */
    sessions(): Promise<void>;
    /** Opens a terminal on one of them. */
    attach(name: string): Promise<void>;
    /**
     * A new tmux session on [host] (`powos terms new`: detached, named [name] or the first free term-N): its name, null
     * when it couldn't be made. The next "ai.sessions" lists it. ?: older hosts.
     */
    newSession?(host: string, name?: string): Promise<string | null>;
  };
  /**
   * Terminals: a process on a pty, by an id the page picks (views naming one id share it). Bytes are base64 both ways.
   * Output comes as "term.data" ({ id, run, data, end }: [end] the offset after it in the run's output) and its end as
   * "term.exit" ({ id, run, code }); "term.style" says the style changed (the terminal font arrived).
   */
  term: {
    /**
     * Starts [id] unless it runs ([restart]: also if it ended), running [command] (null: PowOS's tmux picker, or a
     * login shell); [owner] is the widget it ends with. Answers its state, with what it wrote lately to start from.
     */
    open(
      id: string,
      owner: string | null,
      command: string | null,
      cols: number,
      rows: number,
      restart?: boolean,
    ): Promise<TermState>;
    write(id: string, data: string): Promise<void>;
    resize(id: string, cols: number, rows: number): Promise<void>;
    close(id: string): Promise<void>;
    /** How terminals look: the launcher's terminal font, at [points] (null: the terminal text size). */
    style(points: number | null): Promise<TermStyle>;
    /**
     * The phone's only (ShellTermViews.kt): PowTerm's own terminal (Termux's TerminalView, its renderer, scrolling,
     * fling, scrollback, selection, IME) drawn over the page at [place] (TermPlace). A pinch on it is "term.pinch"
     * {id, dir}, a tap in mode 2 "term.tap" {id}, a typed key that took a latched Ctrl/Alt "term.consumed". Absent
     * elsewhere: the page draws with xterm.js.
     */
    view?(id: string, place: TermPlace): Promise<boolean>;
    /**
     * A fed view's bytes ([place].fed): [data] (base64, the pane's decoded output) drawn after a [reset] when asked. Its
     * keys come back as "term.input" {id, data} (base64; the emulator's own replies to terminal queries dropped: tmux
     * answers its programs), its columns and rows as "term.size" {id, cols, rows}. view answers true when it made the
     * view anew (empty: the page feeds all it keeps again). Absent from a launcher older than it.
     */
    feed?(id: string, data: string, reset: boolean): Promise<void>;
    /** The view's keys (the soft keyboard) on or off. */
    focus?(id: string, on: boolean): Promise<void>;
    /** The extra keys' sticky modifiers (0 off, 1 latched, 2 locked). */
    mods?(ctrl: number, alt: number): Promise<void>;
    /** An extra key (esc, tab, home, end, up, down, left, right, pgup, pgdn, or characters). */
    key?(id: string, name: string): Promise<void>;
    /** The clipboard pasted (bracketed when the program asked); the selection copied (answers it, null: none). */
    paste?(id: string): Promise<void>;
    copy?(id: string): Promise<string | null>;
    /** [text] (a card of the paste picker) into [id], bracketed when the program asked. */
    pasteText?(id: string, text: string): Promise<void>;
  };
  clipboard: {
    read(): Promise<string | null>;
    write(text: string): Promise<void>;
    /**
     * The phone's only (ClipHistory.kt): the recent copies, newest first, the clipboard now included - kept on the
     * device only. Absent elsewhere: the paste picker shows the clipboard now.
     */
    history?(): Promise<Clip[]>;
  };
  /**
   * Remote input (ui/remote.tsx): the phone as a keyboard and mouse for a computer, over its USB cable (HID functions
   * on the phone's USB gadget) or Bluetooth (the HID device profile). "remote.state" brings each change.
   */
  remote: {
    state(): Promise<RemoteState>;
    /** Where reports go (null: nowhere), turning that side on first. */
    target(target: RemoteTarget | null): Promise<RemoteState>;
    /** Turns a side off: USB, the gadget back as Android had it; Bluetooth, the keyboard unregistered. */
    off(side: RemoteTarget): Promise<RemoteState>;
    /** Android's "make visible" dialog, for a new computer to pair with the phone. */
    discoverable(): Promise<void>;
    connect(address: string): Promise<void>;
    disconnect(): Promise<void>;
    /** Keyboard reports in order, each [modifiers, ...usages held] (remote.ts). */
    keys(reports: number[][]): Promise<void>;
    /** A mouse report: buttons (1 left, 2 right, 4 middle), relative motion, wheel and horizontal wheel. */
    mouse(buttons: number, dx: number, dy: number, wheel?: number, pan?: number): Promise<void>;
    /** Remote screen's cable link (root): an NCM network function on the gadget, the phone 10.77.0.2, the computer .1. */
    net?(on: boolean): Promise<RemoteState>;
    /**
     * PowStream's signalling (its /ws, docs/REMOTE-SCREEN.md) opened natively at a ws:// url (null: closed), its
     * messages as "remote.screen" ({type: "open"} | {type: "message", data} | {type: "closed", why}).
     */
    screen?(url: string | null): Promise<void>;
    /** A signalling message (JSON text) to the open screen socket. */
    signal?(text: string): Promise<void>;
  };
  /**
   * HDMI in (ui/hdmiin.tsx, docs/HDMI-IN.md): the capture itself is the page's (getUserMedia); the host says what is
   * plugged in, asks the camera/mic permissions, and holds the screen (awake; full: immersive + landscape). Android
   * only - elsewhere these reject ("unsupported") and the page does without. "hdmiin.permission" ({ granted }) answers
   * an "asked"; "hdmiin.open" opens the screen (a dongle plugged in and the user chose PowOS for it).
   */
  hdmiin: {
    probe(): Promise<HdmiProbe>;
    permissions(): Promise<"granted" | "asked" | "unavailable">;
    screen(awake: boolean, full: boolean): Promise<void>;
  };
  /**
   * Smart glasses (Even Realities G2/G1: glasses/Glasses.kt, docs/GLASSES.md): the pair, its connection, its display,
   * input and microphone. "glasses.state" (GlassesState) on every change; "glasses.input" ({ input, side }: input
   * "click" | "double" | "up" | "down" | "enter" | "exit" | "headUp" | "headDown" ...); "glasses.transcript" ({ text,
   * final }: the G2's own speech recognition); "glasses.audio" ({ data: base64, codec, rate }, to a page that asked
   * with audio(true)); "glasses.message" ({ text, seconds }: `powos glasses show`, to the surface page).
   */
  glasses: {
    state(): Promise<GlassesState>;
    /** Android's companion pairing dialogs (one per arm). "started" | "unavailable". */
    pair(): Promise<"started" | "unavailable">;
    /** Forgets the pair (disconnects, drops the associations). */
    forget(): Promise<GlassesState>;
    /** Connects (and keeps reconnecting) the paired glasses. False: none paired. */
    connect(): Promise<boolean>;
    disconnect(): Promise<GlassesState>;
    /** The glasses' own text rendering (the G2's teleprompter, the G1's text screen). False: not ready. */
    showText(text: string): Promise<boolean>;
    /** A picture (data: URL or base64 PNG), scaled to the canvas and converted (4-bit greys / 1-bit). [dither]: G1. */
    showImage(image: string, dither?: boolean): Promise<boolean>;
    clear(): Promise<boolean>;
    mic(on: boolean): Promise<boolean>;
    /** This page wants "glasses.audio" events (many: only while it uses them). */
    audio(on: boolean): Promise<boolean>;
    /** This page is the glasses' screen (shell/glasses/surface.tsx): `powos glasses show` comes to it. */
    surface(on: boolean): Promise<boolean>;
    /** The glasses' screen loads its app again (another one picked: store "glasses"). */
    reload(): Promise<void>;
    /** An option's value; with [value], sets it. "g2Raster": pictures to the G2 over its unverified render channel. */
    option(name: string, value?: boolean): Promise<boolean>;
  };
  /**
   * Host-optional (f307: feature-detect `powos.health`): Health Connect, read-only - what the wearables' apps wrote there
   * (the health central, apps/health). Records are normalised; times are Unix ms; [source] is the package of the app that
   * wrote it. Rejects where Health Connect isn't on the phone or the permission is missing (ask with grant).
   */
  health?: {
    status(): Promise<HealthStatus>;
    /** Shows Health Connect's permission dialog over PowOS when a type is missing (once); answers the status after it. */
    grant(): Promise<HealthStatus>;
    /** Records of [types] (all when empty) that overlap [sinceMs, untilMs] (default now). */
    read(types: HealthType[], sinceMs: number, untilMs?: number): Promise<HealthRecord[]>;
    /** A changes token for [types]: what `changes` continues from. */
    token(types: HealthType[]): Promise<{ token: string }>;
    /**
     * Only what changed since [token]: new and updated records, ids of deleted ones, and the next token. [expired]: the
     * token was too old (Health Connect keeps about 30 days) - read since the last sample instead; the token is fresh.
     */
    changes(types: HealthType[], token: string): Promise<{ token: string; records: HealthRecord[]; deleted: string[]; expired: boolean }>;
  };
  /**
   * Host-optional (an older APK rejects: feature-detect): this phone's lock from other devices without root
   * (devices/LockAccess.kt - an Android device admin with only force-lock). "devices.lock" ({@link LockAccess}) on
   * every change, whoever made it (this page, Android's Settings).
   */
  devices?: {
    lock(): Promise<LockAccess>;
    /** Android's own "Activate device admin app?" screen; the answer comes as a "devices.lock" event. */
    allowLock(): Promise<LockAccess>;
    stopLock(): Promise<LockAccess>;
    /**
     * This phone's enrollment in its PowStation as an approver (devices/PowStation.kt; the token stays in the app):
     * "state" -> {enrolled, approver}; "pending" / "devices" / "approve" {code, decision, tenant?} / "revoke" {id} ->
     * the realm's answer; a refusal rejects with the realm's words. Off the main thread (network).
     */
    realm(op: "state" | "pending" | "devices" | "approve" | "revoke" | "rename", body?: object): Promise<any>;
    /**
     * Find my on another device of the account through the realm (devices/FindMyRemote.kt): ring / ring_stop /
     * locate [to] (its id) -> {ok, result} (locate: a Place) or {pending} when it hasn't answered yet; rejects with why.
     * Waits up to 40 s for the answer, on its own thread. Missing on an older APK.
     */
    findMy?(to: string, op: "ring" | "ring_stop" | "locate", opts?: { volume?: number }): Promise<{ ok: true; result?: unknown } | { pending: true; id?: string }>;
    /** "Continue on...": the account's other devices (not test ones) a card can go to (devices/Handoff.kt). */
    handoffTargets?(): Promise<HandoffTarget[]>;
    /**
     * Hands [what] off to device [to] as a sealed drop; that device offers "Continue <title> from <this one>". An app
     * key "w:<host>" goes as its page now. The other side's page gets it back as "handoff.open" (a Handoff).
     */
    handoff?(to: string, what: Handoff): Promise<{ ok: boolean; why?: string }>;
  };
  /** The phone's notifications, for the launcher's own panel; "notifications.changed" brings the list again. */
  /**
   * Who uses the mic / camera / location (RecordingLight.kt's AppOps watch, the recording light's source): list() now,
   * "privacy.changed" ({@link PrivacyList}) on every start and stop, and once more when a stopped use's grace is up.
   */
  privacy: {
    list(): Promise<PrivacyList>;
    /** Opens [pkg]'s permissions (its Android app info page). */
    open(pkg: string): Promise<boolean>;
  };
  notifications: {
    list(): Promise<NotificationList>;
    open(key: string): Promise<void>;
    dismiss(key: string): Promise<void>;
    clearAll(): Promise<void>;
    /** Opens the setting that grants the launcher notification access. */
    access(): Promise<void>;
    /** Presses [key]'s action [index]; [text] is the reply typed into it when it takes one. */
    action(key: string, index: number, text?: string): Promise<void>;
    /** Snoozes [key] for [ms] (Android posts it again then); rejects when it couldn't. */
    snooze(key: string, ms: number): Promise<void>;
    /** The running focus's allowed packages (ui/focus.ts): their banners come through Do not disturb. Older hosts: none. */
    focus?(allow: string[]): Promise<void>;
  };
  /**
   * The assistant's screen (index.html?mode=assist, over another app): what that app's screen showed - its text, an
   * outline, and a screenshot URL ("assist.context" brings them as they arrive) - and closing the assistant.
   * "assist.reset" comes with each summoning (the page starts dictating then), "assist.hidden" when it goes away,
   * "assist.held" right after it when the side button is still down (hold to talk: a hold's dictation), then
   * "assist.keyup" when it's let go; "assist.quick" instead when it was already up (the dictation ends at a short pause).
   */
  assist: {
    screen(): Promise<AssistScreen | null>;
    close(): Promise<void>;
    /** Saves an image for PowOS AI to look at (a cut-out region as a data: URL, or null: the whole screen); its path. */
    attach(image: string | null): Promise<string | null>;
    /** Live mode: the screen a frame a second (Android asks for consent); "assist.live" brings its state. */
    live(on: boolean): Promise<void>;
    liveState(): Promise<{ on: boolean; frames: number }>;
    /** The last moments that changed, tiled into one image where PowOS sees it; its path (null: nothing yet). */
    filmstrip(): Promise<string | null>;
    /** Where the page takes touches (live mode: its bar, CSS px); null: everywhere. */
    touchable(rect: { left: number; top: number; width: number; height: number } | null): Promise<void>;
  };
  /**
   * Settings > automations (ui/automations.ts): the list the app runs (Automations.kt: alarms, places, receivers - no
   * page needed). Phone hosts only: the desktop's and older APKs lack it (the screen says so).
   */
  /**
   * The App API "system" actions (docs/VOICE.md "Native tools"; tools/app-api/examples/system.appcap.json declares
   * them): alarms, timers, calendar, reminders, device switches, run by the app (systemtools/SystemTools.kt). Phone
   * hosts only; an older APK rejects it ("no such call").
   */
  systemTools?: {
    tools(): Promise<{ action: string; confirm: boolean }[]>;
    /** {ok, say, data?, undo?: {action, args}}; a destructive one without args.confirm: {ok: false, needs_confirm, say}. */
    tool(action: string, args?: Record<string, unknown>): Promise<SystemToolResult>;
  };
  automations?: {
    list(): Promise<Automation[]>;
    /** The whole list saved; the app re-arms its triggers and answers the stored list (with its last-run lines). */
    save(list: Automation[]): Promise<Automation[]>;
    run(id: string): Promise<void>;
    /** The phone's last known fix ("use where I am"); null: none. */
    here(): Promise<{ lat: number; lng: number; accuracy: number } | null>;
    /** A focus mode an automation set while no page was open ("off": end it); null: none. */
    takeFocus(): Promise<string | null>;
    /** A time trigger's next moment (epoch ms); null: never. */
    next(trigger: AutomationTrigger): Promise<number | null>;
    /** App API's enabled actions (the device's runtime); [] when it isn't running. */
    actions(): Promise<ApiActionRef[]>;
  };
  /** The lock screen's face (index.html?mode=lock): unlocking is Android's (its PIN pad, the fingerprint). */
  lock: {
    unlock(): Promise<void>;
    /** One step of an unlock, logged natively under PowosUnlock with the phone's uptime (LockFace.kt UnlockLog). */
    mark(step: string): Promise<void>;
    /** The corner shortcuts this phone has (an older APK rejects: none shown). "lock.torch" ({ on }) follows the torch. */
    shortcuts(): Promise<LockShortcutState>;
    /** Switches the torch; resolves to what it is now. */
    torch(on: boolean): Promise<boolean>;
    /** The camera over the lock (its secure mode); false: none. */
    camera(): Promise<boolean>;
    /** The fingerprint sensor: the spot / hint on the face (an older APK rejects: neither shown). */
    sensor(): Promise<LockSensor>;
    /** The glance under the clock as it is now (an older APK rejects: none shown); "lock.glance" pushes each change. */
    glance(): Promise<LockGlanceState>;
    /** Whether the phone needs its PIN / fingerprint now (KeyguardManager.isDeviceLocked): false once a biometric or a
     * trusted device unlocked it with the face still up - only then does a long press on the face edit it. */
    locked(): Promise<boolean>;
    /** Asks for the unlock, then opens the app [key] (a corner shortcut set to an app). */
    open(key: string): Promise<void>;
    /** Asks for the unlock, then runs notification [key]'s tap action (a card tapped on the face). */
    openNotif(key: string): Promise<void>;
  };
  /** StandBy (index.html?mode=standby, the "when charging" screensaver PowosDozeService): "standby.dark" (boolean) follows the room's light. */
  standby: {
    /** Ends the screensaver: the lock screen (or what was up) shows. */
    exit(): Promise<void>;
  };
  /**
   * The control center (and the notification panel's row): every tile the phone's own control center has, switched
   * here, and its sliders. "qs.changed" brings the state again.
   */
  /** The touch controller overlay (GamepadOverlay), for the control centre's Controller tile. */
  pad: {
    /** Whether the overlay is on (live, else what was saved for the next start). */
    state(): Promise<boolean>;
    /** Shows or hides it; resolves to the new state. Rejects where the phone has no overlay. */
    overlay(on: boolean): Promise<boolean>;
    /** Opens its layout editor. False: no game session up to edit on. */
    edit(): Promise<boolean>;
  };
  /**
   * A PowOS app's finished video into the phone's gallery (Movies/PowOS; PageFiles.kt): one base64 chunk per call, in
   * order; the last one names it and resolves its content URI. The phone's only (an older APK rejects).
   */
  gallery?: { save(part: GalleryPart): Promise<string | null> };
  /** What's playing ("media.changed" brings it again once asked): the control center's media card. */
  media: {
    state(): Promise<MediaState>;
    /** On [pkg]'s session when named (a card's), else the one shown. */
    control(command: "toggle" | "play" | "pause" | "next" | "previous" | "open" | `custom:${string}`, pkg?: string): Promise<void>;
    /** Moves [pkg]'s session to [seconds] in. */
    seek(pkg: string | undefined, seconds: number): Promise<void>;
    /** The phone's output picker (speaker, Bluetooth, cast) for that app's audio. */
    output(pkg?: string): Promise<void>;
  };
  qs: {
    /** Resolvable native settings pages; absent on older hosts. */
    destinations?(): Promise<NativeSetting[]>;
    /** What this box can switch at all (QuickCaps); absent on a host that answers every control it shows. */
    caps?(): Promise<QuickCaps>;
    state(): Promise<QuickState>;
    /** A tile tapped: a switch flipped, an action run (screenshot, lock), a page opened. */
    toggle(name: string): Promise<QuickState>;
    /** Android's own page for a tile (its long press), or wifi / bluetooth / internet / settings. */
    open(name: string): Promise<void>;
    /**
     * A slider: "brightness" / "volume" 0..1, "auto-brightness" 0/1, "ringer" 0..1 (silent, vibrate, ring), "mute"
     * 0/1 (the desktop's answer to the ringer, where caps().mute says so).
     */
    set(name: "brightness" | "volume" | "auto-brightness" | "ringer" | "mute", value: number): Promise<QuickState>;
    /** The control center shown (true) or shut: other apps' tiles keep their state current while it shows. */
    listening(on: boolean): Promise<void>;
  };
  /**
   * audio.*: where sound goes, for the volume slider's output picker ("audio.changed" brings it again). The
   * desktop's - a phone picks its output in the media card instead (media.output), and answers nothing here.
   */
  audio?: {
    outputs(): Promise<AudioOutput[]>;
    /** Sound to that output from now on. Rejects when it has gone away since the list. */
    setOutput(id: string): Promise<void>;
  };
  /**
   * The shade (index.html?mode=shade, in PowOS's system window above the status bar - the native shade host): the
   * host drives the pull ("shade.drag" { q: 0..1 } while the finger is on the top edge, "shade.settle" { open }), and
   * hears when the page closed it. Heads-up banners show here too: "shade.peek" (a PhoneNotification, or null: it's
   * gone) with the window a strip at the top as tall as [peekHeight] says; [expand] makes it the whole shade, open.
   */
  /**
   * The open shell panel (the launcher drawer "apps", PowOS AI's "ai"), told to the host so the bottom-edge home gesture
   * closes it (events "panel.close.begin" / ".drag" { p } / ".end" { shut }). Optional: an older host lacks it.
   */
  panels?: { open(kind: "apps" | "ai"): Promise<void>; closed(): Promise<void> };
  shade: {
    closed(): Promise<void>;
    expand(): Promise<void>;
    /** The banner's bottom edge, CSS px from the top of the window. */
    peekHeight(px: number): Promise<void>;
    /**
     * How strongly what's behind the shade's window is blurred when it's open: the compositor's radius at full openness,
     * dp (0..600; default 140). The compositor's blur is only a fraction of its radius - text needs a lot.
     */
    blur(dp: number): Promise<void>;
    /**
     * The panel's openness (0..1) as the page renders it this frame: the host blurs what's behind by it on the window's
     * draw that carries the frame - the blur in the same frame as the panel, both ways (a pull, the page's own swipe
     * shut, a settle). Optional: an older host drives the blur from its own pull.
     */
    behind?(q: number): Promise<void>;
    /**
     * Home's page: a pull down on home is the shade's now ([on]: nothing open over home's pages). Resolves true when the
     * host takes that finger itself (its gesture input), false when it can't - then home asks [open] on a swipe down.
     * [regions]: every place on home whose drags are its own (the dock, bottom row or side column with its recents, and
     * each list that scrolls), [exclude] being only the dock's - for an older host, which reads that one rect.
     */
    homePull(on: boolean, exclude?: PageRect, mainPage?: boolean, regions?: PageRect[]): Promise<boolean>;
    /**
     * Home's page took the finger under way sideways (a scroller's drag, a page swipe, a stack's): the host's pull from
     * home's body never starts for it (ui/gesture.ts claimFromHost). An older host has none.
     */
    homeClaim?(): Promise<void>;
    /** The shade down, not following a finger (home without the host's gesture input). */
    open(): Promise<void>;
  };
  /**
   * An overlay window's page over any app (OverlayHost.kt): Quick Tools (mode=quicktools: "qt.drag" { side, y, q },
   * "qt.settle" { open }). [closed]: the page is shut, the window can go.
   */
  overlay: {
    closed(): Promise<void>;
  };
  /**
   * The pull-up panels over apps (mode=pull: "pull.begin" { kind }, "pull.drag" { p }, "pull.end" { open },
   * "pull.hide"). [closed]: shut and settled; [launched]: an app was opened from it, the window goes at once.
   */
  pull: {
    closed(): Promise<void>;
    launched(): Promise<void>;
    /** The blur behind the window at full openness, dp (theme.css --backdrop-blur-native). An older host has none. */
    blur?(dp: number): Promise<void>;
    /**
     * Home's page: the launcher overlay up over home (the pill, an "app drawer" entry, the side button's chat):
     * "pull.begin" { kind, ...how } then "pull.end" { open: true } to the overlay's page. An older host has none.
     */
    open?(kind: "apps" | "ai", how?: object): Promise<boolean>;
    /**
     * Home's page drives the overlay's pull itself (DS2: a swipe up from the dock's search button, which the host's own
     * lift leaves to the dock): "begin" { ...how }, "drag" openness 0..1, "end" open. An older host has none.
     */
    drive?(phase: "begin" | "drag" | "end", arg?: unknown): Promise<boolean>;
    /**
     * Home's page: a swipe up on home is the launcher's now ([on]: nothing open over home's pages), as [shade.homePull]
     * is a swipe down's; [split]: from home's left half it brings PowOS AI's panel (state.ts pullPanels). Resolves true
     * when the host takes that finger itself (its gesture input); false - home asks [open] on a swipe up instead. [regions]:
     * as [shade.homePull]'s - drags starting there are never the launcher's.
     */
    homePull?(on: boolean, exclude?: PageRect, split?: boolean, regions?: PageRect[]): Promise<boolean>;
  };
  /**
   * The desktop's windows (PowOS's desktop host only; the phone rejects these): every window, ungrouped, in the
   * taskbar's order; "windows.changed" (DesktopWindow[]) brings the whole list again on any change.
   */
  windows: {
    list(): Promise<DesktopWindow[]>;
    /** Raises and focuses it (a minimized one comes back); false: no such window. */
    activate(id: string): Promise<boolean>;
    /** Minimizes it, or brings a minimized one back. */
    minimize(id: string): Promise<boolean>;
    /** Asks it to close (the app may ask to save first); false: no such window. */
    close(id: string): Promise<boolean>;
    /** Moves it to the virtual desktop at [index] - home's page of that number; false: no such window or page. */
    move?(id: string, index: number): Promise<boolean>;
  };
  /**
   * KWin's virtual desktops (PowOS's desktop host only; the phone rejects these): one per home page, in page order, so
   * a window stays on the page it opened on and KWin itself moves windows when the page changes. "desktops.current"
   * (index) when KWin switches (keyboard, gestures, a pager), "desktops.changed" (VirtualDesktop[]) when one is
   * added, removed or renamed by anyone - KWin's count is the user's, and home follows it.
   *
   * READING answers on any KWin session; CHANGING is the desktop's own mode (`powos-desktop-shell desktop on`), where
   * the shell IS the desktop. Beside Plasma the desktops belong to the user: setCurrent rejects and ensure grows
   * nothing, so home follows KWin instead of driving it.
   */
  desktops: {
    /** In KWin's order: index = home page index; current: KWin's current one. */
    list(): Promise<VirtualDesktop[]>;
    /** Makes desktop [index] KWin's current one (its slide effect moves the windows); false: no such desktop. */
    setCurrent(index: number): Promise<boolean>;
    /**
     * Grows the desktops to [count] and NEVER removes one: the pages a home has are not a licence to delete a desktop
     * the user made, or one holding a window somebody parked there. Shrinking home is the page's own business; KWin
     * keeping more desktops than home has pages means home adopts them as pages, so none is unreachable.
     */
    ensure(count: number): Promise<VirtualDesktop[]>;
  };
  /**
   * The desktop panel's own surface (index.html?mode=panel, a layer surface along the screen's bottom edge): [px]
   * tall while something opens above the bar (the launcher), the bar alone again with 0. The space kept free of
   * maximized windows stays the bar's.
   */
  panel: {
    height(px: number): Promise<void>;
  };
  /** Android's recent tasks (the host is the recents provider): newest first; switching to one; removing one. */
  tasks: {
    list(): Promise<RecentTask[]>;
    /**
     * Brings the task back: growing out of [from] (its card, CSS px), or "instant" (the page grew the card to the
     * screen itself); false if it's gone.
     */
    open(id: number, from?: { left: number; top: number; width: number; height: number } | "instant"): Promise<boolean>;
    remove(id: number): Promise<boolean>;
    /** Two tasks side by side (WM Shell's split screen): [first] left / top. */
    split(first: number, second: number): Promise<boolean>;
    /** A split card's split back ([first] left / top): restored while WM Shell still has it, else split again. */
    openSplit(first: number, second: number): Promise<boolean>;
    /** Host-optional: Android's split as it stands (ui/splitpair.ts), or null; "tasks.splitPair" (SplitPair | null) when it changes. */
    splitPair?(): Promise<SplitPair | null>;
    /**
     * Host-optional: apps [first] (left / top) and [second] ("a:" keys) launched together as Android's split - the split
     * back while it stands, WM Shell's split of their tasks (root), else Android's launch-adjacent (no root).
     */
    launchPair?(first: string, second: string): Promise<boolean>;
    /** The task in a floating window (freeform). */
    float(id: number): Promise<boolean>;
    /** Host-optional (f307: feature-detect): the task in a PowOS desktop window ([on], AppWindows' size/placement) or full screen. */
    desktopWindow?(id: number, on?: boolean): Promise<boolean>;
    /** Its app's info screen. */
    info(id: number): Promise<boolean>;
    /** Its last frame saved to Pictures/Screenshots: the file's name, or null. */
    screenshot(id: number): Promise<string | null>;
    /** Host-optional: a web window's full-screen app back into its window. */
    toWindow?(id: number): Promise<boolean>;
    /**
     * Host-optional (feature-detect): OxygenOS's Open Canvas (com.oplus.pscanvas, the native split view) can take a
     * docked card now - unfolded inner screen, feature oplus.software.pocketstudio.support, PowOS the default home.
     */
    canvas?(): Promise<boolean>;
    /**
     * Host-optional: task [id]'s app docked into Open Canvas on [side], [other] on the other side - a recent task's id
     * (the app keeps its task) or an app key ("a:pkg/act", started fresh) - the switcher's drag to an edge, then the
     * user's pick (ui/carddock.ts, ui/canvaspick.tsx). "top" / "bottom" only where [canvasVertical]. OxygenOS's app-pair shortcut (docs/research/pscanvas.md
     * entry A): started by intent, so whether each app comes back in its own state is OxygenOS's (logged by the host).
     */
    canvasDock?(id: number, side: "left" | "right" | "top" | "bottom", other: number | string): Promise<CanvasDockResult>;
    /** Host-optional: Open Canvas stacks two apps one over the other here (the switcher's top / bottom targets). */
    canvasVertical?(): Promise<boolean>;
    /** Host-optional: Open Canvas as it stands (the no-permission reads), or null where there's none. For checks. */
    canvasState?(): Promise<CanvasState | null>;
    /**
     * Host-optional: the recent task ids that can be a side of Open Canvas now - Android apps OxygenOS lets into split
     * view (its blocklist: Settings isn't), never PowOS's own tasks. The switcher picks the dock's partner from these and
     * tells the user when the dragged app isn't one.
     */
    canvasSides?(): Promise<number[]>;
  };
  /**
   * The floating app windows (unfolded home), top-most first, for the dock; "windows.changed" (AppWindow[]) after.
   * The phone's only (wire calls "windows.list" / "windows.restore"): not `windows`, which is the desktop's taskbar.
   */
  floating?: {
    list(): Promise<AppWindow[]>;
    /** Brings it back (minimised, or under others) on top; false if it's gone. "windows.raised" (its id) after. */
    restore(id: number): Promise<boolean>;
    /** Home's pages as desktops (ui/desktops.ts): [hide] are the other pages' windows, out of sight; the rest back. */
    desktop(hide: number[]): Promise<boolean>;
    /** Off the screen into the dock, as its minimise button does (the dock's tap on the focused window's app). */
    minimise?(id: number): Promise<boolean>;
    /** Over the windows' whole area, or back where it was (its title bar's maximise button). */
    maximise?(id: number): Promise<boolean>;
    /** Where home's bottom bar starts (CSS px from the top): windows open and maximise above it, never over it. */
    area?(barTop: number): Promise<boolean>;
    /**
     * A page swipe moving the windows of the pages it shows (ui/desktops.ts, the host's PageSlide), CSS px: "start"
     * { rels: task id -> page offset -1/0/1, width, x } (false: nothing slides), "move" x (the track's offset from the
     * page it started on), "settle" { to, ms, curve: cubic-bezier, hide } (the track's own transition; [hide] is the
     * desktop change, committed when it lands), "cancel".
     */
    slide?(op: "start" | "move" | "settle" | "cancel", data?: unknown): Promise<boolean>;
  };
  /**
   * Web windows (the phone's only; on unless Settings.Global powos_web_windows = 0): an Android app's window as an
   * element of home (ui/webwindows.tsx) - the page owns its place, page, z-order and title bar; the host composites
   * the app's display under the page at the element (rects are CSS px in the viewport). Geometry and z-order go over the
   * native port, frame-synced ("w.f", ui/webwindows.tsx), not through this bridge.
   * "webwindows.closed" (its id) when the host ended it. "webwindows.full" ({ id, on, task }): its app became a real
   * full-screen app on the main display (its bar's full screen button; the window hidden, kept) or is a window again.
   * "webwindows.state" ({ id, minimised }): the host's minimised state of a window changed - the page's follows it.
   */
  /**
   * Quick pages (ui/quickpage.tsx; QuickPages.kt): one settings page of any app as a compact card on home's page. The
   * host answers [open] with "quickpage.show" ({ token, pkg, label, anchor }) to home, which makes the card's window
   * ("webwindows.open" with key "q:<token>"); a host safety net opens the page full screen (never freeform) if no card comes.
   */
  quickpage?: {
    /** [spec]: a search result's id, a settings action, an exported component or a Settings fragment; [anchorRect]: what it springs out of. */
    open(spec: { id?: string; action?: string; component?: string; fragment?: string; label?: string; anchorRect?: { left: number; top: number; width: number; height: number } | null }): Promise<boolean>;
    /** Card [id] of quick page [token] closed and the same page reopened in its app's normal window. */
    popout(token: string, id: number): Promise<boolean>;
    /** The page couldn't make quick page [token]'s card: the host's safety net (full screen, logged) now. */
    refused(token: string): Promise<boolean>;
    /**
     * Host-optional: this device's settings pages for the control center's "add quick page" row (QuickPageCatalog.kt):
     * only ones it can open, each with its own name and picture (a PNG data URL; [mono]: one colour, tinted).
     */
    pages?(): Promise<{ action: string; label: string; icon?: string; mono?: boolean }[]>;
  };
  webwindows?: {
    enabled(): Promise<boolean>;
    /**
     * Host-optional (RL1): the host's live windows, for a (re)loaded page to rebuild its list (ui/webwindows.tsx).
     * [whole] true (plan 2.4): the whole host snapshot; a host from before it answers the bare array either way.
     */
    list?(whole?: boolean): Promise<HostWebWindow[] | HostWebWindowsSnapshot>;
    /**
     * The app (an "a:" key) launched into a new window at [rect]: its id, or -1. [task]: its running task moved in instead.
     * [kwin]: a Linux window KWin opened ("l:" key, "webwindows.adopt" with its KWin id) shown in it (docs/WEB_WINDOWS.md S6).
     */
    open(key: string, rect: WebWindowRect, task?: number, kwin?: number): Promise<number>;
    /**
     * Host-optional: [open] of a NEW window of an app that has one (drag-out, "new window"): a second instance of it,
     * forced for every app Android lets run twice; a singleTask / singleInstance one answers with its running window.
     */
    openAnother?(key: string, rect: WebWindowRect): Promise<number>;
    /**
     * A touch on its body at [at] (CSS px from the body's top-left); [at].finger: which finger (PZ1: every finger of a
     * gesture that started on the body, one multi-touch gesture for the app; omitted: 0).
     */
    input(id: number, action: "down" | "move" | "up" | "cancel", at: { x: number; y: number; finger?: number; t?: number }): Promise<boolean>;
    close(id: number): Promise<boolean>;
    /** Host-optional: its app as a real full-screen app (moved to the main display; again: to the front). */
    fullScreen?(id: number): Promise<boolean>;
    /** Host-optional: its full-screen app back into the window, where it was. */
    toWindow?(id: number): Promise<boolean>;
    /** Host-optional: minimised - its app gets a home gesture's lifecycle (it may go picture-in-picture). */
    minimise?(id: number): Promise<boolean>;
    /** Host-optional: back from minimised - its app (out of picture-in-picture too) back in its window. */
    restore?(id: number): Promise<boolean>;
    /** Host-optional (TS1): its app at content zoom [k] - its display's size kept, its dpi x [k] (the app reconfigures). */
    zoom?(id: number, k: number): Promise<boolean>;
    /**
     * Host-optional (plan 2.3): window [id]'s layout record ([record]: JSON text the host stores and never reads; null:
     * none), handed back as its `layout` in the snapshot (docs/WEB_WINDOWS.md "The host snapshot").
     */
    layout?(id: number, record: string | null): Promise<boolean>;
    /** Host-optional (plan 2.3): home page [page]'s layout record (its tiling and tab groups), the snapshot's `pages`. */
    pageLayout?(page: number, record: string | null): Promise<boolean>;
    /** Host-optional: window [id] pressed (its bar or body; -1: home outside every window) - Back / Forward go to it (WindowKeys.kt). */
    focus?(id: number): Promise<boolean>;
    /** Whether the window on top where the user is is a Linux app's: told on change (the session's sleep: RunningApps.kt). */
    linuxFront?(on: boolean): Promise<boolean>;
    /** Host-optional: Linux window [id]'s keyboard button - Android's keyboard up typing into it, or down if it is up for it. */
    keyboard?(id: number): Promise<boolean>;
  };
  /**
   * The switcher, a layer of home (ui/recents.tsx). The host drives it: "recents.begin" ({ from, tasks }: a swipe up
   * over task [from] began, its window following the finger), "recents.drag" ({ progress 0..1, x, y }: every frame of
   * it, CSS px), "recents.end" ({ to: "switcher" | "home" | "app", snapshot }), "recents.show" ({ open, from, tasks }:
   * up without a swipe), "recents.hide" (home went away), "recents.tasks" ({ tasks }: the list for next time, laid out
   * ahead), "switcher.toggle" (the overview button again).
   */
  recents: {
    /** Where the first card's frame is (CSS px, its corner radius): a swiped-up window lands there. */
    slot(rect: { left: number; top: number; width: number; height: number; radius: number }): Promise<void>;
    /** After "recents.end" to the switcher: the first card shows the app's snapshot, its window may go. */
    ready(): Promise<void>;
    /**
     * The page closed it (a tap beside the cards, Back, Home): home is what's left. [opening]: no - its web window
     * [opening]'s card was tapped, that window comes back as it was (full screen stays full screen).
     */
    closed(opening?: number): Promise<void>;
    /** Whether it's up, over what, with the tasks (a page that just loaded). */
    state(): Promise<{ open: boolean; from: number | null; tasks: RecentTask[] }>;
    /**
     * The page's layer as the user sees it (up: shown or being swiped up), on every change and at load: the host's
     * recents key toggles from it, never from a flag of its own that may have gone stale. Optional: an older APK
     * hasn't it (the call rejects; the page's own toggle fallback still opens a closed layer).
     */
    layer?(up: boolean): Promise<void>;
  };
  /**
   * The theme: the colors in use ("theme.changed" brings them again), the ones to pick from, picking one. Null (and a
   * null "theme.changed") while there is none: a desktop host without an Omarchy theme set keeps theme.css's defaults.
   */
  theme: {
    get(): Promise<ThemeColors | null>;
    list(): Promise<ThemeChoice[]>;
    pick(name: string): Promise<void>;
  };
  /**
   * Settings and the screens it opens (screens.ts, ShellScreens.kt): one's state now, then again as "screens.state"
   * ({ name, state }) on every change until unwatch; and what's tapped there (the host answers with what it returns).
   * The host opens one itself as "screens.open" ({ name }), and says a store install is done as "screens.done".
   */
  screens: {
    watch(name: string): Promise<unknown>;
    unwatch(name: string): Promise<void>;
    act(name: string, action: string, arg?: unknown): Promise<unknown>;
  };
  /** The default coding agent: its name, and the home menu's tasks for it (or the screen that sets one up). */
  agents: {
    default(): Promise<string | null>;
    newWidget(): Promise<"started" | "linux" | "agents">;
    newApp(): Promise<"started" | "linux" | "agents">;
    /**
     * The Agents view (agents.ts): everything now (full), then "agents.delta" (AgentsDelta, only what changed) until
     * unsubscribe - a hidden page unsubscribes and takes a snapshot again when it shows.
     */
    snapshot(): Promise<AgentsDelta>;
    unsubscribe(): Promise<void>;
    /** Shows [agent]'s events (null: none): they come as "agents.delta" ({ eventsOf, events }), now and on change. */
    events(agent: string | null): Promise<void>;
    /** The agents' notification was tapped since last asked ("agents.open" says so to a page that's there). */
    takeOpen(): Promise<boolean>;
    /** The user's answer to an ask (AgentAsk.id): allow, or deny with what the agent is told instead. */
    answer(ask: string, behavior: "allow" | "deny", reason?: string): Promise<void>;
    /** Mail to an agent's comms inbox (its role), as the user. */
    message(role: string, text: string): Promise<void>;
    /**
     * Into a session's terminal as typed there (`powos terms send`): [text] then Enter, or [key] alone (Enter / Escape:
     * a permission prompt's allow / deny) - the agent page's answer box, to a Mac session over the terms link too. ?: a
     * launcher older than it (the page mails the role's inbox instead).
     */
    type?(host: string, session: string, text: string, key?: "Enter" | "Escape"): Promise<void>;
    /** Ends an agent's current turn (SIGINT; the session stays). This phone's agents only. */
    interrupt(agent: string): Promise<void>;
  };
  /**
   * Speech to text (the phone's recognizer; the page's own has none). "speech.state" ({ listening, text, error,
   * elsewhere: another window's dictation has the mic }) as it hears; "speech.done" ({ text }) once it ends;
   * "speech.cancelled" ({ why: "superseded" }) when another window's start ended this one's (one dictation in the app at
   * a time); "speech.permission" ({ granted }) after it asked for the mic. stop() ends another window's dictation too.
   */
  speech: {
    /**
     * Listens across pauses: [hold] until stop(), else until ~4 s with nothing heard (or stop()). "asked": it asked for
     * the mic first, nothing started.
     */
    start(hold: boolean): Promise<"started" | "asked" | "unavailable">;
    stop(): Promise<void>;
    cancel(): Promise<void>;
    /** The dictation under way becomes a hold's: it ends only at stop() (the press that started it is still down). */
    hold(): Promise<void>;
    /** Binds the recognizer without listening (the mic stays closed), so the next start is immediate. */
    warm(): Promise<void>;
    /** The dictation under way (a tap's) ends after [ms] with nothing heard instead of ~4 s. */
    quiet(ms: number): Promise<void>;
  };
  /**
   * The one voice client (ui/VoiceSession.kt, docs/VOICE.md): a session on VoiceAgent's /ws. "dictate" transcribes;
   * "converse" also answers out loud (barge-in: the user talking over the reply stops it). Events: "voice.transcript"
   * ({ text, final }), "voice.token" ({ token }: the reply as it's written), "voice.state" ({ phase: listening |
   * processing | speaking | idle, mode }), "voice.interrupt", "voice.backchannel" ({ text }), "voice.tool" ({ tool,
   * event }), "voice.latency" ({ ms }: end of speech to first audio), "voice.route" ({ route: headset | phone, device, why }:
   * a conversation's mic + reply on a Bluetooth headset or the phone, ui/HeadsetRoute.kt), "voice.error" ({ code, message }),
   * "voice.settings" (what the session runs with, VoiceAgent's names: speed, end_of_speech, ...), and last
   * "voice.end" ({ error: string | null }). One session at a time: a start ends the one before it.
   */
  voice: {
    start(mode: VoiceMode, settings?: VoiceSettings): Promise<"started" | "asked" | "unavailable" | "unconfigured">;
    /**
     * Ends the session ([why]: logged by the host). A conversation mid-reply plays the reply out and answers its phone
     * tool first, its events still coming, "voice.end" last; otherwise it ends now.
     */
    stop(why?: string): Promise<void>;
    /** A control message to the server as is ({ type: "barge_in" } also silences the reply here at once). */
    send(message: { type: string; [k: string]: unknown }): Promise<void>;
    /** Settings > voice's choices from the owner's VoiceAgent (an older host: absent). */
    catalog?(): Promise<VoiceCatalog>;
    /** Plays [voice]'s short sample (/tts-preview); false when it couldn't be fetched. */
    preview?(voice: string): Promise<boolean>;
  };
  keyboard: {
    /** "terminal": the field is a terminal's - the IME as Termux's (visible-password, no suggestions, keys at once). */
    show(mode?: "terminal"): Promise<void>;
    hide(): Promise<void>;
  };
  /**
   * The system's touch feedback (ui/haptics.ts is the one caller): tick as a gesture crosses its commit threshold,
   * confirm as it commits. Android: View.performHapticFeedback (the "touch feedback" setting decides). An older host or
   * the desktop's has none: check.
   */
  haptics?: {
    tick(): Promise<void>;
    confirm(): Promise<void>;
  };
  /** The pet over apps (system/PetOverlay.kt): on or off; no argument reads it. An older host has none: check. */
  pet?: {
    overlay(on?: boolean): Promise<boolean>;
  };
  /**
   * The machine's power profile (desktop hosts: net.hadess.PowerProfiles over D-Bus). The phone has no such thing -
   * its power saver is a quick-settings tile - and an older desktop host has none either, so a caller both checks for
   * it and catches ("unsupported: power.profile" from a host that doesn't answer). setProfile rejects with the
   * daemon's own words when it refuses the name (an unknown profile, or polkit).
   */
  power?: {
    profile(): Promise<PowerProfiles>;
    setProfile(name: string): Promise<PowerProfiles>;
  };
  system: {
    insets(): Promise<Insets>;
    /** The display the host shows on now (dp), pushed as "system.display" on every fold/display change and on resume. An older host or the web shell has none: check. */
    display?(): Promise<{ widthDp: number; heightDp: number; displayId: number; rotation: number; folded: boolean }>;
    /** The battery: level 0-100 (null when unknown), whether it's charging and how (Battery; "battery.changed" while the lock face is up). */
    battery(): Promise<Battery>;
    /**
     * The status bar's system icons ("system.status" pushes changes). The desktop host fills in what a Linux box can
     * say (Wi-Fi, airplane, Bluetooth and its device's battery, do not disturb, power saver, location) and answers the
     * phone-shaped fields neutral; a host without it at all has none, and the bar shows what ChromeState carries.
     */
    status?(): Promise<SystemStatus | null>;
    /** Pulls Android's notification shade down ([open], the default) or puts it away. */
    notifications(open?: boolean): Promise<boolean>;
    /**
     * What the shell's glass (ui/glass.ts) has to work with: the wallpaper behind the page as an image (Android draws
     * it behind the window, out of the page's reach - the page frosts this copy of it once), and whether the host
     * blurs what's behind this window itself (the shade's, over an app). "system.glass" brings it again when the
     * wallpaper changes. Hosts without it reject: no glass, the plain fills.
     */
    glass(): Promise<GlassSource>;
  };
  /**
   * Events: "apps.changed", "home.changed", "widget.tree", "system.back" (Android's Back), "system.home" (Home pressed while home shows), "keyboard.inset" (px, every frame of its slide), "system.insets", "system.display" (widthDp, heightDp, displayId, rotation, folded), "ai.changed" (a Chat), "ai.mail" (AgentMail[]), "assist.context" (AssistScreen), "shade.drag" ({ q }), "shade.panel" ({ panel: "notifications" | "control" }), "media.changed" (MediaState), "audio.changed" (the outputs moved: audio.outputs again), "qs.changed" (QuickState), "qs.collapse" (a tile opened something: the panel goes), "lock.shown" (the face shown again), "battery.changed" (Battery, to the lock face), "shade.settle" ({ open }), "shade.peek" (PhoneNotification | null), "qt.drag" ({ side, y, q }) / "qt.settle" ({ open }) (Quick Tools), "home.panel" ({ kind }: home with its pull-up panel up), "home.panel.begin" / ".drag" ({ p }) / ".end" ({ open }) (the host's corner swipe over home: its launcher in place, gesture.ts), "recents.begin" / "recents.drag" / "recents.end" / "recents.show" / "recents.hide" / "recents.tasks" (Bridge.recents), "switcher.toggle", "ai.sessions" (AgentSession[]), "verify.state" (VerifyState), "widget.screen" (a WidgetScreen), "speech.state" / "speech.done" / "speech.permission", "theme.changed" (ThemeColors), "system.glass" (GlassSource), "notifications.changed" (NotificationList),
   * "appwidgets.frame" ({ id, url, scrolls }), "appwidgets.failed" ({ provider }), "files.changed" ({ path }, for hot reload), "windows.changed" (DesktopWindow[]), "agents.delta" (AgentsDelta), "agents.open" (the agents' notification tapped). Returns an unsubscribe function.
   */
  on(event: string, handler: (data: any) => void): () => void;
}

export interface TermState {
  running: boolean;
  /** The exit status once it ended (-signal if a signal ended it). */
  code: number | null;
  /** Which start of [id] this is: events of an earlier one are stale. */
  run: number;
  /** Its latest output (base64), up to [end], the offset after it. */
  history: string;
  end: number;
}

/** Where and how PowTerm's view of a terminal shows (Bridge.term.view). */
/** A copy in the clipboard's history: its text and when (epoch ms). */
export interface Clip {
  text: string;
  at: number;
}

export interface TermPlace {
  /** The rect, CSS px at [dpr]; the text size, CSS px. */
  x: number;
  y: number;
  w: number;
  h: number;
  dpr: number;
  textPx: number;
  /** 0 hidden, 1 its touches the page's, 2 the terminal's. */
  mode: 0 | 1 | 2;
  /** The terminal background, "#rrggbbaa" (anything else: the theme's). */
  bg: string;
  /** A pinch sizes the text (no size of its own). */
  pinch: boolean;
  /**
   * A tmux control session's view: its bytes come only from term.feed (never the pty's, which are %output lines), its
   * keys go out as "term.input" and its size as "term.size", both to the page (docs/research/term-feed-native-view.md).
   */
  fed?: boolean;
}

export interface TermStyle {
  /** Text size, CSS px; the pad around the text, CSS px; Android's font scale (a widget's textSize is in sp). */
  size: number;
  pad: number;
  fontScale: number;
  family: string;
  /** The family's file is there (/_font/terminal/<family>); the Nerd Font symbols are at /_font/symbols. */
  font: boolean;
  /** The family is the user's choice (the setting changed): drawn instead of the system monospace (PowTerm's). */
  own?: boolean;
}

/** A widget's node tree (WidgetTree.kt): props evaluated, colors as CSS, a Canvas's drawing as ops. */
export interface OwlNode {
  k: string;
  id: string;
  p?: Record<string, any>;
  h?: string[];
  c?: OwlNode[];
  ops?: OwlOp[];
}

export interface OwlOp {
  op: string;
  a: any[];
  n?: Record<string, any>;
  c?: OwlOp[];
}

export interface OwlRoot extends OwlNode {
  padding?: number;
  /** The widget has an onTap: a tap on the tile that no element takes runs it (widgets.tap). */
  tap?: boolean;
  background?: string | null;
}

declare global {
  interface Window {
    powos?: Bridge;
    /**
     * [name]: which host ("powos": the desktop's powos-shell; none: the phone's WebView, "android"). The desktop has
     * call(); the phone has postMessage(JSON [id, method, args]) - a web message listener only the page's top frame at
     * its own origin gets (ShellOrigin.kt), never an iframe.
     */
    PowosHost?: { name?: string; launcherOverlay?: boolean; call?(id: number, method: string, args: string): void; postMessage?(message: string): void };
    __powosHost?: {
      resolve(id: number, v: unknown): void;
      reject(id: number, m: string): void;
      emit(e: string, d: unknown): void;
    };
  }
}

/**
 * The Agents view's rows (docs/AGENTS-VIEW-DESIGN.md §3): the same fields as powos-agentsd's spool and, in Phase 2,
 * SpacetimeDB's tables. Ids are host-prefixed ("phone:<session>", "mac:<session>/<subagent>"); times Unix ms.
 */
export interface Agent {
  id: string;
  host: string;
  role: string;
  /** The parent agent's id; "@<role>" when it's only known by its comms role (resolved to that role's agent). */
  parent: string | null;
  state: "working" | "idle" | "needs_you" | "blocked" | "paused" | "gone";
  title: string;
  step: string;
  cwd: string;
  pid: number;
  subs: number;
  unread: number;
  report: string;
  /** The work board task it holds (`powos agents task set <id> --step ...`; powos-agentsd's `work`), "" or absent: none. */
  work?: string;
  /** Its first prompt's first line (a helper's: its brief's description), set once (powos-agentsd); absent: an older daemon. */
  prompt?: string;
  /** A finished subagent's landed commit sha, from its hand-back ("" or absent: none named). */
  sha?: string;
  /**
   * What its open permission prompt asks (powos-agentsd: the tool call before Claude Code's permission_prompt
   * notification): [question_tool] and the command / file / URL. "" or absent: none, or an older daemon.
   */
  question?: string;
  question_tool?: string;
  started: number;
  last: number;
  rev: number;
}
export interface AgentTask {
  id: string;
  agent: string;
  subject: string;
  status: "open" | "in_progress" | "done";
  order: number;
  updated: number;
}
/**
 * One item of an agent's conversation (powos-agentsd convo_of): the chat's own items (ChatItem), a user turn's pasted
 * blocks apart ([pasted]: the agent page folds them, "pasted text ▸").
 */
export type AgentConvoItem = Exclude<ChatItem, { kind: "note" }> & { pasted?: string[] };
export interface AgentEvent {
  id: number;
  agent: string;
  ts: number;
  kind: "tool" | "prompt" | "stop" | "sub_start" | "sub_stop" | "notify" | "fail" | "compact";
  name: string;
  hint: string;
  ok: boolean | null;
  n: number;
  ms: number;
}
export interface AgentMessage {
  id: string;
  from: string;
  to: string;
  kind: "message" | "escalate" | "notify" | "ask" | "report";
  priority: string;
  ts: number;
  body: string;
  read: boolean;
}
export interface AgentAsk {
  id: string;
  agent: string;
  tool: string;
  summary: string;
  ts: number;
  expires: number;
  answer: "allow" | "deny" | null;
  reason: string | null;
  by: string | null;
}
/**
 * What changed (§4 The backend swap): rows by id; [gone] agents removed; [tasksOf] agents whose task lists [tasks]
 * replace; [eventsOf] the agent whose recent events [events] are; [full] everything, replacing what was there.
 */
export interface AgentsDelta {
  agents?: Agent[];
  gone?: string[];
  tasks?: AgentTask[];
  tasksOf?: string[];
  events?: AgentEvent[];
  eventsOf?: string;
  /** [eventsOf]'s conversation, from its transcript (powos-agentsd convo_of); absent: an older host or none read yet. */
  convo?: AgentConvoItem[];
  messages?: AgentMessage[];
  asks?: AgentAsk[];
  full?: boolean;
}

export type RemoteTarget = "usb" | "bluetooth";
export interface RemoteHost {
  address: string;
  name: string;
  /** The one it was with last: Bluetooth reconnects to it. */
  last?: boolean;
  connected?: boolean;
}
/** What the host sees plugged in for HDMI in (HdmiIn.kt). */
export interface HdmiProbe {
  /** USB devices with a video (UVC) or audio interface. */
  usb: { name: string | null; vendorId: number; productId: number; video: boolean; audio: boolean }[];
  /** Camera2 cameras facing external (what the WebView can open). */
  externalCameras: string[];
  /** A USB audio input is plugged in (Android's default input is it then). */
  usbAudioIn: boolean;
  camera: boolean;
  mic: boolean;
}
/** Remote input's sides: where reports go, and how each side is. */
export interface RemoteState {
  target: RemoteTarget | null;
  usb: {
    on: boolean;
    busy: boolean;
    /** The phone's USB port: "configured" (a computer has it), "not attached", "off"... */
    state: string;
    error: string | null;
  };
  bluetooth: {
    available: boolean;
    enabled: boolean;
    registered: boolean;
    discoverable: boolean;
    /** The phone's Bluetooth name: what a computer finds when pairing. */
    name?: string | null;
    host: RemoteHost | null;
    connecting: string | null;
    /** Paired computers, the last one first. */
    hosts: RemoteHost[];
    error: string | null;
  };
  /** Remote screen's cable link (absent: a host without it). */
  net?: {
    on: boolean;
    busy: boolean;
    iface: string | null;
    address: string | null;
    /** The computer's end of the cable. */
    peer: string | null;
    error: string | null;
  };
}
/** PowStream signalling, natively relayed (RemoteInput.kt). */
export type RemoteScreenEvent = { type: "open" } | { type: "message"; data: string } | { type: "closed"; why: string | null };

/** An arm of the glasses: its address, advertised name, and link ("off" | "connecting" | "discovering" | "authenticating" | "ready"). */
export interface GlassesArm {
  address: string;
  name: string | null;
  phase: string;
}
/** The glasses as the host has them (Glasses.state). */
export interface GlassesState {
  /** Bluetooth there, and on. */
  available: boolean;
  enabled: boolean;
  /** The paired pair: "G2" | "G1" and its id ("G2_84"); null: none paired. */
  paired: { model: "G1" | "G2"; pairId: string } | null;
  /** Connected or reconnecting on purpose. */
  wanted: boolean;
  phase: "off" | "connecting" | "ready";
  left: GlassesArm | null;
  right: GlassesArm | null;
  /** On the face (null: the glasses don't say - the G2). */
  worn: boolean | null;
  /** False while the display is cleared because they're off the face. */
  shown: boolean;
  battery: Record<string, number>;
  mic: boolean;
  error: string | null;
  /** The display: 576x288 at 4 bits (G2), 576x136 at 1 bit (G1). */
  canvas: { width: number; height: number; bits: number } | null;
  /** Pictures: confirmed on real glasses (G1), and usable now (G2 only with the g2Raster option). */
  image: { verified: boolean; usable: boolean };
  options: Record<string, boolean>;
}

export type HealthType = "steps" | "heart_rate" | "sleep" | "exercise" | "weight" | "active_calories";

/** This phone's lock from other devices (devices/LockAccess.kt). */
export interface LockAccess {
  /** The no-root agent serves this phone (false on a rooted phone: its system-tier agent locks without asking). */
  available: boolean;
  rooted: boolean;
  /** The person turned it on (PowOS's lock-only device admin is active). */
  allowed: boolean;
}

export interface HealthStatus {
  /** "none": no Health Connect on this phone; "update": its provider app needs an update. */
  state: "ok" | "update" | "none";
  granted: HealthType[];
  missing: HealthType[];
}

/** One normalised Health Connect record. Units: steps count, heart_rate bpm (start = end), sleep/exercise min, weight kg, active_calories kcal. */
export interface HealthRecord {
  /** Stable (Health Connect's record id; heart rate: "<id>:<n>"): the same record read again upserts. */
  id: string;
  type: HealthType;
  start: number;
  end: number;
  value: number;
  unit: string;
  /** The package of the app that wrote it - the wearable's own app. */
  source: string;
  /** Exercise: its title or Health Connect's exercise type number. */
  detail?: string;
}

/** One of KWin's virtual desktops (Bridge.desktops): index is its position, the home page it belongs to. */
export interface VirtualDesktop {
  id: string;
  name: string;
  index: number;
  current: boolean;
}

/** A settings page or control the host can open (SettingsSearch.kt), and the app it opens in: [package], its name
 * [app] and picture [appIcon] (a data: URL, for one that isn't a launcher app). Older hosts send no app. */
export interface SearchSourceState { contacts: boolean; files: boolean; ask: boolean }
export interface SearchContact { id: string; name: string; number?: string }
export interface SearchFile { id: string; name: string; mime: string; folder: string; modified: number; size: number }
export interface NativeSetting { id: string; label: string; keywords: string; breadcrumb?: string; package?: string; app?: string; appIcon?: string }

/** The shared bar's input (barsync.ts): its text (with a dictation's words as heard), whether a dictation is writing it,
 *  its generation (a clear starts a new one; the host refuses older ones) and the host's number for it (seq: newer wins;
 *  a page's write sends 0). */
export interface BarInput {
  text: string;
  hearing: boolean;
  gen: number;
  seq: number;
}

/** A folder the launcher can open (types.ts Powos.files). */
export interface FilePlace {
  id: string;
  label: string;
}

/** A system tool's answer (systemtools/SystemToolCore.kt): `say` is the line a voice reads back. */
export interface SystemToolResult {
  ok: boolean;
  say: string;
  action?: string;
  data?: unknown;
  undo?: { action: string; args: Record<string, unknown> };
  needs_confirm?: boolean;
}

/** One chunk of a video going into the gallery (Bridge.gallery.save): [data] base64, [name] on the last one only. */
export interface GalleryPart {
  id: string;
  data: string;
  first: boolean;
  name: string | null;
  mime: string;
}
