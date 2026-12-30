/**
 * The host (types.ts Bridge): window.powos when a host sets it, a native host's window.PowosHost (the phone's WebView,
 * or the desktop's powos-shell over QWebChannel - one contract, sources/powos-shell/src/bridge.cpp), or - in a
 * desktop browser, for working on the shell - a mock with sample apps, a sample home and widget trees captured from
 * the phone, so the shell still runs.
 */
import type {
  AgentSession,
  AudioOutput,
  ApiActionRef,
  Automation,
  SystemToolResult,
  AppShortcut,
  FilePlace,
  SearchContact,
  VoiceCatalog,
  SearchFile,
  SearchSourceState,
  Clip,
  BackgroundApp,
  HostWebWindow,
  HostWebWindowsSnapshot,
  BarInput,
  Agent,
  AgentEvent,
  AgentMail,
  AgentsDelta,
  NativePerf,
  FrontPresents,
  App,
  AppWidgetProvider,
  AssistScreen,
  Bridge,
  HealthRecord,
  HealthStatus,
  LockAccess,
  ChromeState,
  Cell,
  Chat,
  ChatItem,
  ClaudeSignInState,
  DesktopWindow,
  VirtualDesktop,
  Home,
  HomeItem,
  NotificationList,
  PowerProfiles,
  PrivacyList,
  PhoneNotification,
  RecentTask,
  HandoffTarget,
  SplitPair,
  CanvasDockResult,
  CanvasState,
  RunState,
  AppLinks, AppNetwork,
  AppWindow,
  QuickCaps,
  QuickState,
  TermPlace,
  TermState,
  ThemeChoice,
  GlassSource,
  HdmiProbe,
  ThemeColors,
  WidgetScreen,
  MediaState,
  LockShortcutState,
  LockSensor,
  LockGlanceState,
  NativeSetting,
  GlassesState,
  SystemStatus,
} from "./types.ts";
import { mockScreens } from "./screens-mock.ts";
import { mockStatus } from "./status-mock.ts";
import { homeLayout } from "./hosts/layout.ts";
import { desktop } from "./hosts/desktop.ts";
import { wide } from "./hosts/wide.ts";

type Handler = (data: any) => void;

/** Events by name, for either host. */
class Events {
  private listeners = new Map<string, Set<Handler>>();

  on(event: string, handler: Handler): () => void {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event)!.add(handler);
    return () => this.listeners.get(event)?.delete(handler);
  }

  emit(event: string, data: unknown) {
    this.listeners.get(event)?.forEach((h) => h(data));
  }
}

/**
 * A native host - the phone's WebView (ShellBridge.kt) or the desktop's powos-shell (bridge.cpp): one native entry,
 * PowosHost.call(id, method, argsJson) on the desktop, PowosHost.postMessage(JSON [id, method, argsJson]) on the phone
 * (a web message listener the app gives only to this page's top frame at its origin: ShellOrigin.kt), answered through
 * window.__powosHost.resolve / reject; events arrive through window.__powosHost.emit. An area a host doesn't have
 * rejects ("no such call" / "unsupported").
 */
/** PowTerm's terminal over the page (ShellTermViews.kt): the phone's WebView only, not the desktop's powos-shell. */
function termViews(call: <T = unknown>(method: string, ...args: unknown[]) => Promise<T>, host: string | undefined): Partial<Bridge["term"]> {
  if (host != null && host !== "android") return {};
  return {
    view: (id, place) => call<boolean>("term.view", id, place),
    feed: (id, data, reset) => call("term.feed", id, data, reset),
    focus: (id, on) => call("term.focus", id, on),
    mods: (ctrl, alt) => call("term.mods", ctrl, alt),
    key: (id, name) => call("term.key", id, name),
    paste: (id) => call("term.paste", id),
    copy: (id) => call<string | null>("term.copy", id),
    pasteText: (id, text) => call("term.pasteText", id, text),
  };
}

/** The phone's local clipboard history (ClipHistory.kt): the paste picker's cards; the desktop's powos-shell has none. */
function clipHistory(call: <T = unknown>(method: string, ...args: unknown[]) => Promise<T>, host: string | undefined): Partial<Bridge["clipboard"]> {
  if (host != null && host !== "android") return {};
  return { history: () => call<Clip[]>("clipboard.history") };
}

/** The open host calls, for the boot guard's report of a start that doesn't finish: it names them (index.html). */
function tellBootWaiting(waiting: () => string[]) {
  const boot = (window as unknown as { __powosBoot?: { waiting?: () => string[] } }).__powosBoot;
  if (boot) boot.waiting = waiting;
}

function native(host: NonNullable<Window["PowosHost"]>): Bridge {
  const send = host.call
    ? (id: number, method: string, args: string) => host.call!(id, method, args)
    : (id: number, method: string, args: string) => host.postMessage!(JSON.stringify([id, method, args]));
  const pending = new Map<number, [(v: any) => void, (e: Error) => void, string]>();
  tellBootWaiting(() => [...pending.values()].map((p) => p[2]));
  const events = new Events();
  let next = 1;
  window.__powosHost = {
    resolve: (id, value) => {
      pending.get(id)?.[0](value);
      pending.delete(id);
    },
    reject: (id, message) => {
      pending.get(id)?.[1](new Error(message));
      pending.delete(id);
    },
    emit: (event, data) => events.emit(event, data),
  };
  const call = <T = void>(method: string, ...args: unknown[]) =>
    new Promise<T>((resolve, reject) => {
      const id = next++;
      pending.set(id, [resolve, reject, method]);
      send(id, method, JSON.stringify(args));
    });
  return {
    host: host.name ?? "android",
    chrome: {
      state: () => call<ChromeState>("chrome.state"),
      ready: () => call("chrome.ready"),
      action: (action) => call("chrome.action", action),
      regions: (regions) => call("chrome.regions", regions),
    },
    apps: {
      list: () => call<App[]>("apps.list"),
      launch: (key, opts) => (opts?.fullScreen ? call("apps.launch", key, { fullScreen: true }) : call("apps.launch", key)),
      info: (key) => call("apps.info", key),
      uninstall: (key) => call("apps.uninstall", key),
      iconDiagnostics: () => call<string>("apps.iconDiagnostics"),
      running: () => call<Record<string, RunState>>("apps.running"),
      local: () => call("apps.local"),
      getLinux: () => call("apps.getLinux"),
      links: (pkg) => call<AppLinks>("apps.links", pkg),
      close: (key) => call<boolean>("apps.close", key),
      // The phone's only: another host (or an older APK) rejects them ("no such call") and the switcher lists none.
      background: () => call<BackgroundApp[]>("apps.background"),
      stopBackground: (key) => call<boolean>("apps.stopBackground", key),
      permissions: (key) => call<string[]>("apps.permissions", key),
      revoke: (key, kind) => call<boolean>("apps.revoke", key, kind),
      shortcuts: (key) => call<AppShortcut[]>("apps.shortcuts", key),
      network: (q) => call<AppNetwork>("apps.network", q),
      startShortcut: (key, id) => call<boolean>("apps.startShortcut", key, id),
    },
    usage: { recent: (limit) => call<string[]>("usage.recent", limit), frequent: (limit) => call<string[]>("usage.frequent", limit) },
    files: { places: () => call<FilePlace[]>("files.places"), open: (id) => call<boolean>("files.open", id) },
    // The launcher search's contacts, files and web (SearchSources.kt): the phone's only, an older APK rejects them.
    search: {
      state: () => call<SearchSourceState>("search.state"),
      ask: () => call<"granted" | "asked" | "done">("search.ask"),
      contacts: (text) => call<SearchContact[]>("search.contacts", text),
      files: (text) => call<SearchFile[]>("search.files", text),
      open: (kind, id) => call<boolean>("search.open", kind, id),
      web: (text) => call<boolean>("search.web", text),
    },
    home: {
      get: () => call<Home>("home.get"),
      place: (key, cell, page) => call("home.place", key, cell, page),
      add: (app, page, cell) => call<string>("home.add", app, page, cell ?? null),
      remove: (key) => call("home.remove", key),
      group: (key, target) => call<string | null>("home.group", key, target),
      arrange: (cols, rows) => call("home.arrange", cols, rows),
      addPanel: (name, page, cell) => call<string>("home.addPanel", name, page, cell),
    },
    appWidgets: {
      providers: () => call<AppWidgetProvider[]>("appwidgets.providers"),
      add: (provider, page, cell, width, height) =>
        call<"added" | "pending" | "failed">("appwidgets.add", provider, page, cell, width, height),
      watch: (id, width, height) =>
        call<{ url: string | null; scrolls: boolean } | null>("appwidgets.watch", id, width, height),
      unwatch: (id) => call("appwidgets.unwatch", id),
      watchData: (id, on) => call("appwidgets.watchData", id, on),
      image: (ref) => call<string | null>("appwidgets.image", ref),
      touch: (id, action, x, y, width, height) => call("appwidgets.touch", id, action, x, y, width, height),
      configure: (id) => call("appwidgets.configure", id),
    },
    widgets: {
      watch: (key, screen) => call("widgets.watch", key, !!screen),
      unwatch: (key, screen) => call("widgets.unwatch", key, !!screen),
      fire: (key, screen, id, name, args) => call("widgets.fire", key, !!screen, id, name, args ?? []),
      size: (key, cols, rows, width, height) => call("widgets.size", key, cols, rows, width, height),
      canvas: (key, id, width, height) => call("widgets.canvas", key, id, width, height),
      metrics: (m) => call("widgets.metrics", m),
      page: (page) => call("widgets.page", page),
      tap: (key) => call("widgets.tap", key),
      screen: () => call<WidgetScreen>("widgets.screen"),
      closeScreen: () => call("widgets.closeScreen"),
    },
    store: {
      get: <T>(name: string) => call<T | null>("store.get", name),
      set: (name, value) => call("store.set", name, value),
    },
    bar: { publish: (v) => call<BarInput | null>("bar.publish", v), get: () => call<BarInput | null>("bar.get") },
    perf: { save: (json) => call<string | null>("perf.save", json), publish: (json) => call("perf.publish", json), native: (on) => call<NativePerf | true | null>("perf.native", on), front: () => call<FrontPresents | null>("perf.front"), frames: (on) => call<boolean>("perf.frames", on) },
    ai: {
      chat: () => call<Chat>("ai.chat"),
      send: (text, recents = true) => call("ai.send", text, recents),
      unqueue: (id) => call("ai.unqueue", id),
      stop: () => call("ai.stop"),
      verifyGo: (task) => call("verify.go", task),
      verdict: (task, works, line) => call("ai.verdict", task, works, line ?? ""),
      verifyState: () => call("verify.state"),
      verifyStop: (dry = false) => call("verify.stop", dry),
      open: () => call("ai.open"),
      pageShown: (shown) => call("ai.pageShown", shown),
      newApp: (description) => call<boolean>("ai.newApp", description),
      closeThread: () => call<boolean>("ai.closeThread"),
      record: (user, reply) => call("ai.record", user, reply),
      auth: () => call("ai.auth"),
      install: () => call("ai.install"),
      signOut: () => call("ai.signOut"),
      signin: {
        status: () => call("ai.signin.status"),
        start: () => call("ai.signin.start"),
        complete: (code) => call("ai.signin.complete", code),
        cancel: () => call("ai.signin.cancel"),
        reopen: () => call("ai.signin.reopen"),
      },
      mail: () => call<AgentMail[]>("ai.mail"),
      mailRead: (id) => call("ai.mailRead", id),
      mailClear: () => call("ai.mailClear"),
      sessions: () => call("ai.sessions"),
      attach: (name) => call("ai.attach", name),
      newSession: (host, name) => call<string | null>("ai.newSession", host, name ?? ""),
    },
    term: {
      open: (id, owner, command, cols, rows, restart) =>
        call<TermState>("term.open", id, owner, command, cols, rows, !!restart),
      write: (id, data) => call("term.write", id, data),
      resize: (id, cols, rows) => call("term.resize", id, cols, rows),
      close: (id) => call("term.close", id),
      style: (points) => call("term.style", points),
      ...termViews(call, host.name),
    },
    clipboard: {
      read: () => call<string | null>("clipboard.read"),
      write: (text) => call("clipboard.write", text),
      ...clipHistory(call, host.name),
    },
    remote: {
      state: () => call<RemoteState>("remote.state"),
      target: (t) => call<RemoteState>("remote.target", t),
      off: (side) => call<RemoteState>("remote.off", side),
      discoverable: () => call("remote.discoverable"),
      connect: (address) => call("remote.connect", address),
      disconnect: () => call("remote.disconnect"),
      keys: (reports) => call("remote.keys", reports),
      mouse: (buttons, dx, dy, wheel, pan) => call("remote.mouse", buttons, dx, dy, wheel ?? 0, pan ?? 0),
      net: (on) => call<RemoteState>("remote.net", on),
      screen: (url) => call("remote.screen", url),
      signal: (text) => call("remote.signal", text),
    },
    hdmiin: {
      probe: () => call<HdmiProbe>("hdmiin.probe"),
      permissions: () => call<"granted" | "asked" | "unavailable">("hdmiin.permissions"),
      screen: (awake, full) => call("hdmiin.screen", awake, full),
    },
    glasses: {
      state: () => call<GlassesState>("glasses.state"),
      pair: () => call<"started" | "unavailable">("glasses.pair"),
      forget: () => call<GlassesState>("glasses.forget"),
      connect: () => call<boolean>("glasses.connect"),
      disconnect: () => call<GlassesState>("glasses.disconnect"),
      showText: (text) => call<boolean>("glasses.showText", text),
      showImage: (image, dither) => call<boolean>("glasses.showImage", image, dither ?? true),
      clear: () => call<boolean>("glasses.clear"),
      mic: (on) => call<boolean>("glasses.mic", on),
      audio: (on) => call<boolean>("glasses.audio", on),
      surface: (on) => call<boolean>("glasses.surface", on),
      reload: () => call("glasses.reload"),
      option: (name, value) => call<boolean>("glasses.option", name, value ?? null),
    },
    health: {
      status: () => call<HealthStatus>("health.status"), // detect
      grant: () => call<HealthStatus>("health.grant"), // detect
      read: (types, sinceMs, untilMs) => call<HealthRecord[]>("health.read", types, sinceMs, untilMs ?? null), // detect
      token: (types) => call<{ token: string }>("health.token", types), // detect
      changes: (types, token) =>
        call<{ token: string; records: HealthRecord[]; deleted: string[]; expired: boolean }>("health.changes", types, token), // detect
    },
    devices: {
      lock: () => call<LockAccess>("devices.lock"), // detect
      allowLock: () => call<LockAccess>("devices.lockAllow"), // detect
      stopLock: () => call<LockAccess>("devices.lockStop"), // detect
      realm: (op, body) => call<any>("devices.realm", op, body ?? null), // detect
      findMy: (to, op, opts) => call<any>("devices.findMy", to, op, opts ?? null), // detect
      handoffTargets: () => call<HandoffTarget[]>("devices.handoffTargets"), // detect
      handoff: (to, what) => call<{ ok: boolean; why?: string }>("devices.handoff", to, what), // detect
    },
    privacy: {
      list: () => call<PrivacyList>("privacy.list"),
      open: (pkg) => call<boolean>("privacy.open", pkg),
    },
    notifications: {
      list: () => call<NotificationList>("notifications.list"),
      open: (key) => call("notifications.open", key),
      dismiss: (key) => call("notifications.dismiss", key),
      clearAll: () => call("notifications.clearAll"),
      access: () => call("notifications.access"),
      action: (key, index, text) => call("notifications.action", key, index, text ?? null),
      snooze: (key, ms) => call("notifications.snooze", key, ms), // detect: shown only when the list says snooze
      focus: (allow) => call("notifications.focus", allow), // detect: an older host rejects it (no banners through DND)
    },
    systemTools: {
      tools: () => call<{ action: string; confirm: boolean }[]>("system.tools"),
      tool: (action, args) => call<SystemToolResult>("system.tool", action, args ?? {}), // detect: an older APK rejects it
    },
    automations: {
      list: () => call<Automation[]>("automations.list"),
      save: (list) => call<Automation[]>("automations.save", list),
      run: (id) => call("automations.run", id),
      here: () => call("automations.here"),
      takeFocus: () => call<string | null>("automations.takeFocus"),
      next: (t) => call<number | null>("automations.next", t),
      actions: () => call<ApiActionRef[]>("automations.actions"),
    },
    lock: {
      unlock: () => call("lock.unlock"),
      mark: (step) => call("lock.mark", step).catch(() => {}), // detect: lock.mark - timing only, an older APK lacks it
      shortcuts: () => call<LockShortcutState>("lock.shortcuts"), // detect: no shortcuts shown until the APK has them
      torch: (on) => call<boolean>("lock.torch", on), // detect
      camera: () => call<boolean>("lock.camera"), // detect
      sensor: () => call<LockSensor>("lock.sensor"), // detect: no spot, no hint until the APK has it
      glance: () => call<LockGlanceState>("lock.glance"), // detect: no glance until the APK has it
      locked: () => call<boolean>("lock.locked"), // detect: an older APK rejects - the face's edit stays in Settings
      open: (key) => call("lock.open", key), // detect: an older APK rejects - the corner falls back to unlock + launch
      openNotif: (key) => call("lock.openNotif", key), // detect: an older APK rejects - the card falls back to the unlock alone
    },
    standby: {
      exit: () => call("standby.exit"),
    },
    pad: {
      state: () => call<boolean>("pad.state"),
      overlay: (on) => call<boolean>("pad.overlay", on),
      edit: () => call<boolean>("pad.edit"),
    },
    gallery: { save: (part) => call<string | null>("gallery.save", part) },
    media: {
      state: () => call<MediaState>("media.state"),
      control: (command, pkg) => call("media.control", command, pkg ?? ""),
      seek: (pkg, seconds) => call("media.seek", pkg ?? "", seconds),
      output: (pkg) => call("media.output", pkg ?? ""),
    },
    qs: {
      destinations: () => call<NativeSetting[]>("qs.destinations").catch(() => []), // detect: older APKs have no native settings catalog
      caps: () => call<QuickCaps>("qs.caps"), // rejects on a host without one (the phone): the caller falls back
      state: () => call<QuickState>("qs.state"),
      toggle: (name) => call<QuickState>("qs.toggle", name),
      open: (name) => call("qs.open", name),
      set: (name, value) => call<QuickState>("qs.set", name, value),
      listening: (on) => call("qs.listening", on),
    },
    // The desktop's output picker; the phone rejects it (its output is the media card's, media.output).
    audio: { outputs: () => call<AudioOutput[]>("audio.outputs"), setOutput: (id) => call("audio.setOutput", id) },
    panels: { open: (kind) => call("panels.open", kind), closed: () => call("panels.closed") },
    shade: {
      closed: () => call("shade.closed"),
      expand: () => call("shade.expand"),
      peekHeight: (px) => call("shade.peekHeight", px),
      blur: (dp) => call("shade.blur", dp),
      behind: (q) => call("shade.behind", q),
      homePull: (on, exclude, mainPage, regions) =>
        call<boolean>("shade.homePull", on, exclude ?? null, mainPage ?? false, regions ?? null),
      homeClaim: () => call<void>("shade.homeClaim"),
      open: () => call("shade.open"),
    },
    overlay: {
      closed: () => call("overlay.closed"),
    },
    pull: {
      closed: () => call("pull.closed"),
      launched: () => call("pull.launched"),
      blur: (dp) => call("pull.blur", dp),
      open: (kind, how) => call<boolean>("pull.open", kind, how ?? {}),
      drive: (phase, arg) => call<boolean>("pull.drive", phase, arg ?? null),
      homePull: (on, exclude, split, regions) =>
        call<boolean>("pull.homePull", on, exclude ?? null, split ?? false, regions ?? null),
    },
    windows: {
      list: () => call<DesktopWindow[]>("windows.list"),
      activate: (id) => call<boolean>("windows.activate", id), // host: panel (the Qt desktop host serves it; never the Android app)
      minimize: (id) => call<boolean>("windows.minimize", id), // host: panel (the Qt desktop host serves it; never the Android app)
      close: (id) => call<boolean>("windows.close", id), // host: panel (the Qt desktop host serves it; never the Android app)
      move: (id, index) => call<boolean>("windows.move", id, index), // host: panel (the Qt desktop host serves it; never the Android app)
    },
    desktops: {
      list: () => call<VirtualDesktop[]>("desktops.list"), // host: panel (the Qt desktop host serves it; never the Android app)
      setCurrent: (index) => call<boolean>("desktops.setCurrent", index), // host: panel (the Qt desktop host serves it; never the Android app)
      ensure: (count) => call<VirtualDesktop[]>("desktops.ensure", count), // host: panel (the Qt desktop host serves it; never the Android app)
    },
    panel: { height: (px) => call("panel.height", px) }, // host: panel (the Qt desktop host serves it; never the Android app)
    // The phone's floating windows; on the desktop host "windows.list" is the taskbar's (DesktopWindow[]).
    floating: host.name === "powos" ? undefined : {
      list: () => call<AppWindow[]>("windows.list"),
      restore: (id: number) => call<boolean>("windows.restore", id),
      desktop: (hide: number[]) => call<boolean>("windows.desktop", hide),
      minimise: (id: number) => call<boolean>("windows.minimise", id),
      maximise: (id: number) => call<boolean>("windows.maximise", id),
      area: (barTop: number) => call<boolean>("windows.area", barTop),
      slide: (op: string, data?: unknown) => call<boolean>("windows.slide", op, data ?? null),
    },
    // Web windows (ui/webwindows.tsx): the phone's only.
    webwindows: host.name === "powos" ? undefined : {
      enabled: () => call<boolean>("webwindows.enabled"),
      list: (whole) => call<HostWebWindow[] | HostWebWindowsSnapshot>("webwindows.list", whole ?? false),
      open: (key, rect, task, kwin) => call<number>("webwindows.open", key, rect, task ?? -1, kwin ?? -1),
      openAnother: (key, rect) => call<number>("webwindows.open", key, rect, -1, -1, true),
      input: (id, action, at) => call<boolean>("webwindows.input", id, action, at.x, at.y, at.finger ?? 0, at.t ?? 0),
      close: (id) => call<boolean>("webwindows.close", id),
      fullScreen: (id) => call<boolean>("webwindows.fullScreen", id),
      toWindow: (id) => call<boolean>("webwindows.toWindow", id),
      minimise: (id) => call<boolean>("webwindows.minimise", id),
      restore: (id) => call<boolean>("webwindows.restore", id),
      zoom: (id, k) => call<boolean>("webwindows.zoom", id, k),
      layout: (id, record) => call<boolean>("webwindows.layout", id, record),
      pageLayout: (page, record) => call<boolean>("webwindows.pageLayout", page, record),
      focus: (id) => call<boolean>("webwindows.focus", id),
      linuxFront: (on) => call<boolean>("webwindows.linuxFront", on),
      keyboard: (id) => call<boolean>("webwindows.keyboard", id),
    },
    // Quick pages (ui/quickpage.tsx; QuickPages.kt): the phone's only.
    quickpage: host.name === "powos" ? undefined : {
      open: (spec) => call<boolean>("quickpage.open", spec),
      popout: (token, id) => call<boolean>("quickpage.popout", token, id),
      refused: (token) => call<boolean>("quickpage.refused", token),
      pages: () => call("quickpage.pages"), // detect: an older APK has none (ui/quickpage.tsx keeps QUICK_PAGES)
    },
    tasks: {
      list: () => call<RecentTask[]>("tasks.list"),
      open: (id, from) => call<boolean>("tasks.open", id, from ?? null),
      remove: (id) => call<boolean>("tasks.remove", id),
      split: (first, second) => call<boolean>("tasks.split", first, second),
      openSplit: (first, second) => call<boolean>("tasks.openSplit", first, second),
      splitPair: () => call<SplitPair | null>("tasks.splitPair"), // detect: an older APK has none (ui/splitpair.ts)
      launchPair: (first, second) => call<boolean>("tasks.launchPair", first, second),
      float: (id) => call<boolean>("tasks.float", id),
      desktopWindow: (id, on = true) => call<boolean>("tasks.desktopWindow", id, on),
      info: (id) => call<boolean>("tasks.info", id),
      screenshot: (id) => call<string | null>("tasks.screenshot", id),
      toWindow: (id) => call<boolean>("tasks.toWindow", id),
      canvas: () => call<boolean>("tasks.canvas"),
      canvasDock: (id, side, other) => call<CanvasDockResult>("tasks.canvasDock", id, side, other),
      canvasVertical: () => call<boolean>("tasks.canvasVertical"),
      canvasState: () => call<CanvasState | null>("tasks.canvasState"),
      canvasSides: () => call<number[]>("tasks.canvasSides"),
    },
    recents: {
      slot: (rect) => call("recents.slot", rect),
      ready: () => call("recents.ready"),
      closed: (opening) => call("recents.closed", opening ?? null),
      state: () => call("recents.state"),
      layer: (up) => call("recents.layer", up),
    },
    assist: {
      screen: () => call<AssistScreen | null>("assist.screen"),
      close: () => call("assist.close"),
      attach: (image) => call<string | null>("assist.attach", image),
      live: (on) => call("assist.live", on),
      liveState: () => call("assist.liveState"),
      filmstrip: () => call<string | null>("assist.filmstrip"),
      touchable: (rect) => call("assist.touchable", rect),
    },
    theme: {
      get: () => call<ThemeColors>("theme.get"),
      list: () => call<ThemeChoice[]>("theme.list"),
      pick: (name) => call("theme.pick", name),
    },
    screens: {
      watch: (name) => call("screens.watch", name),
      unwatch: (name) => call("screens.unwatch", name),
      act: (name, action, arg) => call("screens.act", name, action, arg ?? null),
    },
    agents: {
      default: () => call<string | null>("agents.default"),
      newWidget: () => call("agents.newWidget"),
      newApp: () => call("agents.newApp"),
      snapshot: () => call<AgentsDelta>("agents.snapshot"),
      unsubscribe: () => call("agents.unsubscribe"),
      events: (agent) => call("agents.events", agent),
      takeOpen: () => call<boolean>("agents.takeOpen"),
      answer: (ask, behavior, reason) => call("agents.answer", ask, behavior, reason ?? null),
      message: (role, text) => call("agents.message", role, text),
      type: (host, session, text, key) => call("agents.type", host, session, text, key ?? null),
      interrupt: (agent) => call("agents.interrupt", agent),
    },
    speech: {
      start: (hold) => call("speech.start", hold),
      stop: () => call("speech.stop"),
      cancel: () => call("speech.cancel"),
      hold: () => call("speech.hold"),
      warm: () => call("speech.warm"),
      quiet: (ms) => call("speech.quiet", ms),
    },
    voice: {
      start: (mode, settings) => call("voice.start", mode, settings ?? null),
      stop: (why) => call("voice.stop", why ?? ""),
      send: (message) => call("voice.send", JSON.stringify(message)),
      catalog: () => call<VoiceCatalog>("voice.catalog"),
      preview: (voice) => call<boolean>("voice.preview", voice),
    },
    keyboard: {
      // Logged like hide: the pull-up panel's search never reached an IME request (2026-10-28).
      show: (mode) => (console.info("keyboard.show from", new Error().stack?.split("\n").slice(2, 4).join(" <- ")), mode ? call("keyboard.show", mode) : call("keyboard.show")),
      // Who took the keyboard down, in logcat (chromium console): desktop-mode search kept closing it (2026-10-28).
      hide: () => (console.info("keyboard.hide from", new Error().stack?.split("\n").slice(2, 5).join(" <- ")), call("keyboard.hide")),
    },
    haptics: {
      tick: () => call("haptics.tick"),
      confirm: () => call("haptics.confirm"),
    },
    pet: {
      overlay: (on) => call<boolean>("pet.overlay", on ?? null),
    },
    power: {
      profile: () => call<PowerProfiles>("power.profile"),
      setProfile: (name) => call<PowerProfiles>("power.setProfile", name),
    },
    system: {
      insets: () => call("system.insets"),
      display: () => call("system.display"),
      notifications: (open = true) => call("system.notifications", open),
      battery: () => call("system.battery"),
      status: () => call<SystemStatus | null>("system.status"),
      glass: () => call<GlassSource>("system.glass"),
    },
    on: (event, handler) => events.on(event, handler),
  };
}

function mock(): Bridge {
  const events = new Events();
  // Dev tools (dev/shots.mjs, a desktop browser's console): host events emitted by hand - __mockEvents.emit(name, e).
  (window as unknown as { __mockEvents: Events }).__mockEvents = events;
  /** The sessions ai.newSession made (listed after the sample ones). */
  const mockMade: AgentSession[] = [];
  const names = [
    "Brave",
    "Calculator",
    "Calendar",
    "Camera",
    "Chrome",
    "Clock",
    "Contacts",
    "Discord",
    "Dolphin",
    "Drive",
    "Files",
    "Firefox",
    "Gmail",
    "Kate",
    "Konsole",
    "Maps",
    "Messages",
    "Netflix",
    "Phone",
    "Photos",
    "Play Store",
    "Settings",
    "Signal",
    "Spotify",
    "Steam",
    "System Settings",
    "Telegram",
    "Terminal",
    "Wallet",
    "WhatsApp",
    "YouTube",
    "Zoom",
    "Ölwerk",
    "7-Zip",
  ];
  const linux = new Set(["Dolphin", "Kate", "Konsole", "Steam", "System Settings", "Terminal", "Firefox"]);
  const hue = (s: string) => [...s].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 7);
  const icon = (name: string) =>
    "data:image/svg+xml," +
    encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><rect width="48" height="48" rx="12" fill="hsl(${hue(name)} 55% 45%)"/>` +
        `<text x="24" y="31" font-family="sans-serif" font-size="20" fill="white" text-anchor="middle">${name[0]}</text></svg>`,
    );
  const apps: App[] = names.map((name) => ({
    key: (linux.has(name) ? "l:" : "a:") + name.toLowerCase().replace(/\W+/g, "."),
    label: name,
    icon: icon(name),
    kind: linux.has(name) ? "linux" : "android",
  }));
  const recent = ["a:chrome", "l:konsole", "a:spotify", "a:signal", "l:dolphin", "a:youtube"];
  const data = (name: string) => `powos-shell:${name}`;
  let samples: Promise<Record<string, unknown>> | null = null;
  let chat: Chat = { busy: false, items: [], queued: [], stoppable: true };
  /** The mock turn under way's stop (ai.stop): ends it as PowosAiChat.stop does. */
  let stopTurn: (() => void) | null = null;
  /**
   * The mock turn's body: a step, then the answer after 600 ms - or, for a long ask ("long" in it), the start of an
   * answer and 30 s more, so the stop button can be seen and tapped (the gate's ai-stop scenes). True: stopped (ai.stop).
   */
  async function mockTurn(text: string, step: (next: Partial<Chat>) => void): Promise<boolean> {
    let stopped = false;
    const wait = (ms: number) =>
      new Promise<void>((r) => {
        const t = setTimeout(r, ms);
        stopTurn = () => ((stopped = true), clearTimeout(t), r());
      });
    await wait(400);
    if (!stopped) step({ items: [...chat.items, { kind: "tool", name: "Bash", hint: "powos status", ok: null }] });
    const long = /\blong\b/i.test(text);
    if (!stopped && long) step({ items: [...chat.items, { kind: "assistant", text: "(mock) Here is the start of a long answer…" }] });
    if (!stopped) await wait(long ? 30000 : 600);
    stopTurn = null;
    return stopped;
  }
  // Dev tools / the gate: the mock host's chat set by hand (its later events build on it, as the host's would).
  (window as unknown as { __mockChat?: (next: Partial<Chat>) => void }).__mockChat = (next) => events.emit("ai.changed", (chat = { ...chat, ...next }));
  let screen: WidgetScreen = { key: null };
  // The phone-check runner's word (VerifyRun.kt state): checks waiting for a free phone until stopped.
  let mockRunner = "waiting";
  let liveMock = { on: false, frames: 0 };
  const pin = (name: string, x: number, y: number): HomeItem => {
    const a = apps.find((app) => app.label === name)!;
    return {
      key: "app:" + a.key.slice(2),
      kind: "app",
      page: 1,
      cell: { x, y, w: 1, h: 1 },
      resizable: false,
      minSize: [1, 1],
      size: [1, 1],
      label: a.label,
      app: a.key,
    };
  };
  const home: Home = {
    columns: 6,
    pages: [1, 2],
    items: [
      {
        key: "clock.owl",
        kind: "widget",
        page: 1,
        cell: { x: 0, y: 0, w: 6, h: 2 },
        resizable: true,
        minSize: [2, 1],
        size: [6, 2],
        name: "Clock",
      },
      {
        key: "weather.owl",
        kind: "widget",
        page: 1,
        cell: { x: 0, y: 2, w: 3, h: 2 },
        resizable: true,
        minSize: [2, 2],
        size: [3, 2],
        name: "Weather",
      },
      pin("Chrome", 3, 2),
      pin("Signal", 4, 2),
      pin("Spotify", 5, 2),
      {
        key: "monitor.owl",
        kind: "widget",
        page: 2,
        cell: { x: 0, y: 0, w: 4, h: 3 },
        resizable: true,
        minSize: [2, 2],
        size: [4, 3],
        name: "Monitor",
      },
      {
        key: "glance.owl",
        kind: "widget",
        page: 2,
        cell: { x: 4, y: 0, w: 2, h: 3 },
        resizable: true,
        minSize: [2, 2],
        size: [2, 3],
        name: "Glance",
      },
      {
        key: "terminal.owl",
        kind: "widget",
        page: 2,
        cell: { x: 0, y: 3, w: 6, h: 4 },
        resizable: true,
        minSize: [2, 2],
        size: [6, 4],
        name: "Terminal",
      },
    ],
  };
  // The mock's layout lives in the page only; a check that reloads (dev/gate.mjs "add-app") sets "mock.keepHome" in
  // localStorage to keep it there too, as the phone keeps its own.
  const keepHome = (() => {
    try {
      const kept = localStorage.getItem(data("mock.keepHome")) === "1" && localStorage.getItem(data("mock.home"));
      if (kept) Object.assign(home, JSON.parse(kept));
      return localStorage.getItem(data("mock.keepHome")) === "1";
    } catch {
      return false;
    }
  })();
  const homeChanged = () => {
    if (keepHome) localStorage.setItem(data("mock.home"), JSON.stringify(home));
    events.emit("home.changed", null);
  };
  const changed = () => {
    home.pages = [...new Set(home.items.map((i) => i.page))].sort((a, b) => a - b);
    events.emit("home.changed", null);
  };
  return {
    host: "mock",
    chrome: {
      state: async () => ({ kind: new URLSearchParams(location.search).get("mode") === "statusbar" ? "status" : new URLSearchParams(location.search).get("mode") === "windowgrip" ? "grip" : "window", title: "Calculator", maximised: false }),
      ready: async () => {},
      // Recorded for the gate (rec-light: the ring's tap and region).
      action: async (action) => { console.log("[mock] chrome", action); ((window as unknown as { __chromeActions?: string[] }).__chromeActions ??= []).push(action); },
      regions: async (regions) => { (window as unknown as { __chromeRegions?: unknown }).__chromeRegions = regions; },
    },
    apps: {
      list: async () => apps,
      launch: async (key) => {
        console.log("[mock] launch", key);
        if (recent.includes(key)) recent.splice(recent.indexOf(key), 1);
        recent.unshift(key);
      },
      info: async (key) => console.log("[mock] info", key),
      uninstall: async (key) => console.log("[mock] uninstall", key),
      // A few running, Steam frozen (a game asleep with it) and Dolphin frozen (powos-sleep-gui).
      running: async () => ({ "a:chrome": "running", "l:konsole": "running", "a:spotify": "running", "a:signal": "running", "l:dolphin": "frozen", "l:steam": "frozen" }),
      links: async (pkg) => ({ pkg, label: pkg, links: [{ uri: `https://${pkg}.example/item/.*`, activity: ".ItemActivity" }] }),
      // A web app's site grants (WebAppPermissions.kt): none until a shot or test sets window.__webGrants.
      permissions: async (key) => ((window as unknown as { __webGrants?: Record<string, string[]> }).__webGrants ?? {})[key] ?? [],
      revoke: async (key, kind) => {
        const g = ((window as unknown as { __webGrants?: Record<string, string[]> }).__webGrants ??= {});
        const had = (g[key] ?? []).includes(kind);
        g[key] = (g[key] ?? []).filter((k) => k !== kind);
        return had;
      },
      // An Android app's own shortcuts (AppShortcuts.kt): Chrome's three, as on the phone; none for the others.
      shortcuts: async (key) =>
        key === "a:chrome"
          ? ([["new_tab", "New tab"], ["new_incognito", "New Incognito tab"], ["bookmarks", "Bookmarks"]] as const).map(([id, label]): AppShortcut => ({ id, label, icon: icon(label), enabled: true }))
          : [],
      startShortcut: async (key, id) => (console.log("[mock] shortcut", key, id), true),
      ...mockBackground(icon),
    },
    // Most used: some recent, some opened less lately (the launcher's Suggested leaves out what Recent shows).
    usage: { recent: async (limit) => recent.slice(0, limit), frequent: async (limit) => ["a:chrome", "a:maps", "a:spotify", "a:camera", "l:kate", "a:calendar", "a:signal"].slice(0, limit) },
    files: {
      places: async () => [{ id: "downloads", label: "Downloads" }, { id: "documents", label: "Documents" }, { id: "camera", label: "Camera" }, { id: "music", label: "Music" }, { id: "linux", label: "Linux home" }],
      open: async (id) => (console.log("[mock] files.open", id), true),
    },
    search: mockSearch(events),
    home: homeLayout(home, homeChanged, () => apps),
    store: {
      get: async <T>(name: string) => {
        try {
          return JSON.parse(localStorage.getItem(data(name)) ?? "null") as T | null;
        } catch {
          return null;
        }
      },
      set: async (name, value) => {
        try {
          localStorage.setItem(data(name), JSON.stringify(value));
        } catch {
          // a private window: kept for this page only
        }
      },
    },
    // Android widgets: two made-up providers, drawn as SVG; a tap on one flips it, as a light switch would.
    appWidgets: mockAppWidgets(home, changed, events),
    // Trees captured from real widgets on the phone (dev/sample-trees.json), keyed by the mock home's widgets.
    widgets: {
      watch: async (key, screen) => {
        samples ??= fetch("./dev/sample-trees.json")
          .then((r) => r.json())
          .catch(() => ({}));
        const id = screen ? `${key}#screen` : key;
        events.emit("widget.tree", {
          key,
          screen: !!screen,
          tree: (await samples)[id] ?? terminalTrees[id] ?? null,
        });
      },
      unwatch: async () => {},
      // The mock's widgets with a screen open it on a tap, as their onTap: screen() does.
      tap: async (key) => {
        if (terminalTrees[`${key}#screen`])
          events.emit("widget.screen", (screen = { key, terminal: true, title: key }));
      },
      screen: async () => screen,
      closeScreen: async () => void events.emit("widget.screen", (screen = { key: null })),
      fire: async (key, _screen, id, name, args) => console.log("[mock] fire", key, id, name, args),
      size: async () => {},
      canvas: async () => {},
      metrics: async () => {},
      page: async () => {},
    },
    // A stand-in that answers after a tool call, as a streamed turn does.
    bar: mockBar(),
    perf: { publish: async () => {}, front: async () => null, frames: async () => false, native: async (on) => (on ? true : { thresholdMs: 50, blocks: [], frameGaps: [] }), save: async (json) => (console.log("[mock] perf.save", json.length), "/run/powos-app/powos-ai-shared/perf-mock.json") },
    ai: {
      chat: async () => chat,
      send: async function send(text: string): Promise<void> {
        const step = (next: Partial<Chat>) => events.emit("ai.changed", (chat = { ...chat, ...next }));
        // Mid-turn: queued, as PowosAiChat does; the next turn when this one ends.
        if (chat.busy) return void step({ queued: [...(chat.queued ?? []), { id: Date.now(), text }] });
        step({ busy: true, items: [...chat.items, { kind: "user", text }] });
        const stopped = await mockTurn(text, step);
        // Its running step done (or not, stopped), then its answer - or a quiet "stopped", as PowosAiChat.stopped.
        const items = chat.items.map((i) => (i.kind === "tool" && i.ok == null ? { ...i, ok: !stopped } : i));
        const end: ChatItem = stopped ? { kind: "note", text: "stopped", error: false } : { kind: "assistant", text: `(mock) You asked: ${text}` };
        step({ busy: false, stopping: false, items: [...items, end] });
        const next = chat.queued?.[0];
        if (next) {
          step({ queued: chat.queued!.slice(1) });
          await send(next.text);
        }
      },
      unqueue: async (id) => void events.emit("ai.changed", (chat = { ...chat, queued: (chat.queued ?? []).filter((q) => q.id !== id) })),
      stop: async () => {
        if (!chat.busy || chat.stopping || !stopTurn) return;
        events.emit("ai.changed", (chat = { ...chat, stopping: true }));
        // The host's stop takes a moment (powos manager --stop): the page's button has already turned back to send.
        setTimeout(() => stopTurn?.(), 300);
      },
      verdict: async (task, works, line) => console.log(`[mock] verdict: ${task} ${works ? "works" : "still broken"}${line ? ` (${line})` : ""}`),
      verifyGo: async (task) => {
        console.log(`[mock] test now: ${task}`);
        if (mockRunner === "paused") mockRunner = "waiting";
      },
      verifyState: async () => events.emit("verify.state", { state: mockRunner, age: 2 }),
      verifyStop: async (dry = false) => {
        if (!dry) mockRunner = "paused";
      },
      open: async () => console.log("[mock] open PowOS AI"),
      newApp: async (description) => {
        const step = (next: Partial<Chat>) => events.emit("ai.changed", (chat = { ...chat, ...next }));
        const thread = { dir: "Projects/new-app-mock", title: "New app", kind: "app" };
        step({ busy: true, thread, items: [{ kind: "user", text: description }] });
        const tool = (hint: string, name = "Bash") => ({ kind: "tool" as const, name, hint, ok: true });
        for (const it of [tool("powos app new notes --name Notes --dir ."), tool("module/src/lib.rs", "Write"), tool("ui/pages/main.tsx", "Write"), tool("powos app install .")]) {
          await new Promise((r) => setTimeout(r, 300));
          step({ items: [...chat.items, it] });
        }
        step({ busy: false, items: [...chat.items, { kind: "assistant", text: "(mock) Notes: a list of notes, in your drawer." }] });
        return true;
      },
      closeThread: async () => (events.emit("ai.changed", (chat = { busy: false, items: [], thread: null })), true),
      record: async (user: string, reply: string) => {
        const said: ChatItem[] = [{ kind: "user", text: user }, ...(reply ? [{ kind: "assistant" as const, text: reply }] : [])];
        events.emit("ai.changed", (chat = { ...chat, items: [...chat.items, ...said] }));
      },
      // The mock's sign-in (window.__aiAuthAsked counts the asks: the gate's ai-signin scene); it stays as the page set it.
      auth: async () => {
        const w = window as unknown as { __aiAuthAsked?: number };
        w.__aiAuthAsked = (w.__aiAuthAsked ?? 0) + 1;
      },
      signOut: async () => void events.emit("ai.changed", (chat = { ...chat, auth: "signin" })),
      // The mock's Install Claude, the host's steps (ClaudeInstall.kt): running, the installer's lines, then installed
      // and signed out (auth "signin").
      install: async () => {
        const set = (install: NonNullable<Chat["install"]>, more: Partial<Chat> = {}) =>
          events.emit("ai.changed", (chat = { ...chat, ...more, install }));
        for (const line of ["Downloading Claude Code…", "Installing Claude Code native build…"]) {
          set({ running: true, line, error: "" });
          await new Promise((r) => setTimeout(r, 300));
        }
        set({ running: false, line: "", error: "" }, { auth: "signin" });
      },
      // The mock's native sign-in, the host's phases (ClaudeSignIn.kt): the link after a beat, "good#state" signs in,
      // anything else is the authority's "invalid code". window.__signinOpened counts the links opened (the gate's
      // ai-native-signin scene).
      signin: (() => {
        const base = { phase: "", url: "", error: "", mode: "authority", state: "refresh", tenant: "powback", why: "refresh token itself has expired", canLogin: true } as const;
        const set = (next: Partial<ClaudeSignInState>) =>
          events.emit("ai.changed", (chat = { ...chat, signin: { ...base, ...chat.signin, ...next } as ClaudeSignInState }));
        const w = window as unknown as { __signinOpened?: number };
        return {
          status: async () => set({}),
          start: async () => {
            set({ phase: "starting", error: "" });
            await new Promise((r) => setTimeout(r, 250));
            w.__signinOpened = (w.__signinOpened ?? 0) + 1;
            set({ phase: "code", url: "https://claude.com/cai/oauth/authorize?mock=1" });
          },
          complete: async (code) => {
            set({ phase: "checking" });
            await new Promise((r) => setTimeout(r, 250));
            if (code.trim() === "good#state") {
              set({ phase: "done", state: "ok", why: "" });
              events.emit("ai.changed", (chat = { ...chat, auth: "endpoint" }));
            } else set({ phase: "error", error: "invalid code" });
          },
          cancel: async () => set({ phase: "", url: "", error: "" }),
          reopen: async () => void (w.__signinOpened = (w.__signinOpened ?? 0) + 1),
        };
      })(),
      mailRead: async (id) => console.log("[mock] mail read", id),
      mailClear: async () => console.log("[mock] all mail read"),
      mail: async () => {
        const now = Math.floor(Date.now() / 1000);
        return [
          {
            id: "m1",
            from: "coder",
            text: "Launcher refactor done - 3 commits pushed to master.",
            time: now - 600,
          },
          {
            id: "m2",
            from: "health",
            text: "Disk at 91% on /var - want me to prune old container images?",
            time: now - 5400,
          },
        ];
      },
      // Two agents: one working (a spinner in its title, as Claude Code shows), one waiting; then the ones newSession made.
      sessions: async () => {
        const now = Math.floor(Date.now() / 1000);
        events.emit("ai.sessions", [
          {
            name: "launcher",
            activity: now - 4,
            attached: true,
            title: "⠂ Port the notification panel",
            path: "/home/powos/Projects/PowOS",
            command: "claude",
          },
          {
            name: "spec-llm",
            activity: now - 2400,
            attached: false,
            title: "✳ Benchmark the fusion backbone",
            path: "/home/powos/Projects/spec-llm",
            command: "claude",
          },
          {
            name: "main",
            activity: now - 9000,
            attached: false,
            title: "powos@localhost:~",
            path: "/home/powos",
            command: "bash",
          },
          ...mockMade,
        ]);
      },
      attach: async (name) => console.log("[mock] attach", name),
      // `powos terms new`: the first free term-N (or [name]), a shell in it; a name in use is refused.
      newSession: async (host, name) => {
        const taken = new Set(["launcher", "spec-llm", "main", ...mockMade.map((s) => s.name)]);
        if (name && taken.has(name)) return null;
        let n = 1;
        while (taken.has(n === 1 ? "term" : `term-${n}`)) n++;
        const made = name || (n === 1 ? "term" : `term-${n}`);
        const local = host === "local" || host === "phone";
        mockMade.push({ name: made, activity: Math.floor(Date.now() / 1000), attached: false, title: "powos@localhost:~", path: "/home/powos", command: "bash", ...(local ? {} : { host }) });
        return made;
      },
    },
    term: mockTerm(events),
    clipboard: {
      read: async () => navigator.clipboard?.readText().catch(() => null) ?? null,
      write: async (text) => void (await navigator.clipboard?.writeText(text).catch(() => {})),
    },
    remote: mockRemote(events),
    // A desktop browser: no host side; the page finds the dongle by getUserMedia alone (as on the Linux desktop).
    hdmiin: {
      probe: async () => Promise.reject(new Error("unsupported")),
      permissions: async () => "granted",
      screen: async () => {},
    },
    glasses: mockGlasses(events),
    lock: (() => {
      let torch = false;
      return {
        unlock: async () => console.log("[mock] unlock"),
        mark: async () => {},
        shortcuts: async () => ({ torch, camera: true }),
        torch: async (on: boolean) => {
          torch = on;
          events.emit("lock.torch", { on });
          return on;
        },
        camera: async () => (console.log("[mock] secure camera"), true),
        // A side sensor (the OnePlus): no spot; the gate's LF1 sets an in-display one.
        sensor: async (): Promise<LockSensor> => ({ kind: "side", enrolled: true, spot: null }),
        // A phone at rest: nothing (the lock-glance scenes emit their own "lock.glance").
        glance: async (): Promise<LockGlanceState> => ({ alarm: null, event: null, weather: null }),
        // A phone unlocked by its face / a trusted device, the keyguard still up: the face's long press edits it.
        locked: async () => false,
        open: async (key: string) => console.log("[mock] unlock, then open", key),
        openNotif: async (key: string) => console.log("[mock] unlock, then open the notification", key),
      };
    })(),
    standby: { exit: async () => console.log("[mock] standby exit") },
    pad: (() => {
      let on = false;
      return {
        state: async () => on,
        overlay: async (v: boolean) => (on = v),
        edit: async () => (console.log("[mock] controller layout editor"), true),
      };
    })(),
    media: (() => {
      // One session by default; dev/shots.mjs's media scenes emit "media.changed" with none or two.
      const one: MediaState = {
        available: true,
        playing: true,
        title: "Teardrop",
        artist: "Massive Attack",
        app: "Spotify",
        package: "spotify", // the mock's app key is "a:spotify" (its card finds the icon by it)
        position: 42,
        duration: 330,
        art: null,
        seekable: true,
      };
      // The lock face's scenes start with nothing playing (a phone at rest; the lock-media scenes emit their own).
      const lockFace = new URLSearchParams(location.search).get("mode") === "lock";
      let st: MediaState = lockFace ? { available: true, playing: false, sessions: [] } : { ...one, sessions: [one] };
      return {
        state: async () => st,
        control: async (command: string, pkg?: string) => {
          const to = (s: MediaState) => (command === "toggle" ? !s.playing : command === "play" ? true : command === "pause" ? false : s.playing);
          const of = (s: MediaState) => (!pkg || s.package === pkg ? { ...s, playing: to(s) } : s);
          st = { ...of(st), sessions: st.sessions?.map(of) };
          events.emit("media.changed", st);
        },
        seek: async (pkg: string | undefined, seconds: number) => {
          st = { ...st, sessions: st.sessions?.map((s) => (s.package === pkg ? { ...s, position: seconds } : s)) };
          events.emit("media.changed", st);
        },
        output: async () => console.log("[mock] media output picker"),
      };
    })(),
    qs: (() => {
      const tile = (id: string, label: string, on: boolean | null, detail: string | null = null) => ({
        id,
        label,
        on,
        detail,
      });
      let st: QuickState = {
        torch: false,
        dnd: false,
        tiles: [
          tile("wifi", "Wi-Fi", true),
          tile("bt", "Bluetooth", true),
          tile("cell", "Mobile data", true, "Telenor"),
          tile("flashlight", "Torch", false),
          tile("location", "Location", true),
          tile("airplane", "Airplane mode", false),
          tile("controls", "Device controls", null),
          tile("wallet", "Wallet", null),
          tile("rotation", "Auto-rotate", false),
          tile("dnd", "Do not disturb", false),
          tile("darkmode", "Dark mode", true),
          tile("screenshot", "Screenshot", null),
          tile("screenrecord", "Screen record", null),
          tile("hotspot", "Hotspot", false),
          tile("calculator", "Calculator", null),
          tile("nfc", "NFC", true),
          tile("battery", "Battery saver", false),
          tile("lockscreen", "Lock", null),
          tile("qr_code_scanner", "Scan QR code", null),
          { ...tile("custom(com.coloros.alarmclock/.timer.TimerTileService)", "Timer", null), app: "com.coloros.alarmclock" },
          {
            ...tile("custom(com.oplus.eyeprotect/.services.EyeProtectTileService)", "Eye comfort", null),
            app: "com.oplus.eyeprotect",
          },
          // The phone's other third-party tiles (its sysui_qs_tiles, 2026-10-21).
          { ...tile("custom(com.oneplus.oshare/com.oplus.oshare.OshareTileService)", "OnePlus Share", false), app: "com.oneplus.oshare" },
          { ...tile("custom(com.google.android.gms/.nearby.sharing.SharingTileService)", "Quick Share", null), app: "com.google.android.gms" },
          { ...tile("custom(com.oplus.linker/.synergy.service.TVTileService)", "Screencast", null), app: "com.oplus.linker" },
          { ...tile("custom(com.microsoft.appmanager/.quicksettings.WindowsLinkTileService)", "Link to Windows", null), app: "com.microsoft.appmanager" },
        ],
        brightness: { value: 0.6, auto: true },
        volume: { value: 0.4, ringer: 2 },
      };
      const changed = () => (events.emit("qs.changed", st), st);
      return {
        state: async () => st,
        toggle: async (name: string) => {
          const t = st.tiles.find((t) => t.id === name);
          if (t && t.on != null)
            st = {
              ...st,
              tiles: st.tiles.map((x) => (x === t ? { ...x, on: !x.on } : x)),
            };
          else console.log("[mock] quick action", name);
          if (name === "flashlight" || name === "torch") st = { ...st, torch: !st.torch };
          if (name === "dnd") st = { ...st, dnd: !st.dnd };
          return changed();
        },
        destinations: async () => [
          { id: "settings-search", label: "Search Android settings", keywords: "" }, // Old hosts must not steal unmatched chat text.
          { id: "indexed:settings:display:refresh_rate", label: "Screen refresh rate", keywords: "display brightness motion", breadcrumb: "Display & brightness", package: "settings", app: "Settings" },
          { id: "settings:VPN_SETTINGS", label: "VPN", keywords: "virtual private network tunnel", package: "settings", app: "Settings" },
          { id: "settings:WIFI_SETTINGS", label: "Wi-Fi", keywords: "wifi wireless internet", package: "settings", app: "Settings" },
          { id: "settings:BLUETOOTH_SETTINGS", label: "Bluetooth", keywords: "pairing devices", package: "settings", app: "Settings" },
          { id: "settings:ACCESSIBILITY_SETTINGS", label: "Accessibility", keywords: "talkback screen reader", package: "settings", app: "Settings" },
        ],
        // A phone's: an ambient sensor and a ringer, no output picker of its own (the media card has one).
        caps: async (): Promise<QuickCaps> => ({
          brightness: true,
          autoBrightness: true,
          volume: true,
          mute: false,
          ringer: true,
          outputs: false,
          torch: true,
          destinations: true,
        }),
        open: async (name: string) => console.log("[mock] open quick setting", name),
        listening: async (on: boolean) => console.log("[mock] tiles listening", on),
        set: async (name, value) => {
          if (name === "brightness") st = { ...st, brightness: { value, auto: false } };
          if (name === "auto-brightness") st = { ...st, brightness: { ...st.brightness, auto: value > 0 } };
          if (name === "volume") st = { ...st, volume: { ...st.volume, value } };
          if (name === "ringer")
            st = {
              ...st,
              volume: { ...st.volume, ringer: Math.round(value * 2) },
            };
          return changed();
        },
      };
    })(),
    // The panel the host's home gesture would close (Panels.kt), for the gate's launcher-home-gesture checks.
    panels: {
      open: async (kind) => void ((window as unknown as { __mockPanel?: string | null }).__mockPanel = kind),
      closed: async () => void ((window as unknown as { __mockPanel?: string | null }).__mockPanel = null),
    },
    shade: {
      closed: async () => console.log("[mock] shade closed"),
      expand: async () => console.log("[mock] shade expanded"),
      peekHeight: async (px) => console.log("[mock] banner height", px),
      blur: async (dp) => console.log("[mock] shade blur", dp),
      behind: async () => {},
      // The gate reads the last regions home excluded from the host's pulls (W-IN1: they follow the windows).
      // ...and whether home last said a pull down on it is the host's (__homePullOn: never while a folder is open).
      homePull: async (...args: unknown[]) => (
        Object.assign(globalThis, { __homePullRegions: args[3] ?? null, __homePullOn: !!args[0] }), true
      ),
      // The gate counts home's sideways claims sent to the host (scroll-own: a strip's drag must never be the shade's).
      homeClaim: async () => void ((globalThis as { __homeClaims?: number }).__homeClaims = ((globalThis as { __homeClaims?: number }).__homeClaims ?? 0) + 1),
      // The gate counts the shade asked down without a pull (gesture.ts askShade): a scroll must never ask it.
      open: async () => void ((globalThis as { __shadeOpens?: number }).__shadeOpens = ((globalThis as { __shadeOpens?: number }).__shadeOpens ?? 0) + 1),
    },
    overlay: { closed: async () => console.log("[mock] overlay closed") },
    pull: {
      closed: async () => console.log("[mock] pull closed"),
      launched: async () => console.log("[mock] pull launched"),
      blur: async (dp) => console.log("[mock] pull blur", dp),
    },
    windows: mockWindows(events, icon),
    // The browser has no KWin: one desktop, nothing to switch.
    desktops: {
      list: async () => [{ id: "mock", name: "Page 1", index: 0, current: true }],
      setCurrent: async (index) => index === 0,
      ensure: async () => [{ id: "mock", name: "Page 1", index: 0, current: true }],
    },
    panel: { height: async (px) => console.log("[mock] panel height", px) },
    tasks: mockTasks(icon, hue),
    recents: {
      slot: async () => {},
      ready: async () => {},
      closed: async () => {},
      state: async () => ({ open: false, from: null, tasks: [] }),
      layer: async (up) => void ((window as unknown as { __recentsLayer?: boolean[] }).__recentsLayer ??= []).push(up),
    },
    // A screen it was opened over: some text, no screenshot.
    assist: {
      screen: async () => ({
        text: "Inbox\n  Mats - are we still on for tonight?\n  Your order has shipped",
        screenshot: null,
      }),
      close: async () => console.log("[mock] assistant closed"),
      attach: async (image) => `/run/powos-app/powos-ai-shared/screen-mock.${image ? "png" : "jpg"}`,
      live: async (on) => void events.emit("assist.live", (liveMock = { on, frames: on ? 5 : 0 })),
      liveState: async () => liveMock,
      filmstrip: async () => "/run/powos-app/powos-ai-shared/live-mock.jpg",
      touchable: async (rect) => console.log("[mock] touchable", rect),
    },
    // Nothing in use: a check feeds uses by hand (__mockEvents.emit("privacy.changed", ...), gate.mjs privacyRowCheck).
    privacy: {
      list: async () => ({ now: Date.now(), items: [] }),
      open: async (pkg) => (console.log("[mock] permissions of", pkg), ((window as unknown as { __privacyOpened?: string[] }).__privacyOpened ??= []).push(pkg), true),
    },
    automations: mockAutomations(events),
    // A few made-up notifications; dismissing, snoozing (window.__mockSnoozeFail: refused) and clearing work on them.
    notifications: (() => {
      const now = Math.floor(Date.now() / 1000);
      let items: PhoneNotification[] = [
        {
          key: "1",
          app: "Signal",
          icon: null,
          title: "Mats",
          text: "are we still on for tonight?",
          time: now - 120,
          clearable: true,
          profile: null,
          conversation: true,
        },
        {
          key: "2",
          app: "Gmail",
          icon: "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 18 18"><rect width="18" height="18" rx="5" fill="#d44"/><text x="9" y="13" font-size="11" text-anchor="middle" fill="#fff" font-family="sans-serif">M</text></svg>'),
          title: "Your order has shipped",
          text: "Track your package: it arrives Thursday.",
          time: now - 3600,
          clearable: true,
          profile: null,
        },
        {
          key: "3",
          app: "PowOS AI",
          icon: null,
          title: "coder",
          text: "Finished the launcher refactor - 3 commits pushed.",
          time: now - 7200,
          clearable: true,
          profile: null,
          actions: [
            { title: "Reply", input: true },
            { title: "Mark read", input: false },
          ],
        },
        { key: "4", app: "Gmail", icon: null, title: "Weekly digest", text: "12 new posts in your groups.", time: now - 5400, clearable: true, profile: null },
        { key: "5", app: "Gmail", icon: null, title: "Invoice #4411", text: "Your invoice is ready.", time: now - 9000, clearable: true, profile: null },
        { key: "6", app: "PowOS AI", icon: null, title: "deploy", text: "Search can sit below the dock.", time: now - 300, clearable: true, profile: null },
        { key: "7", app: "PowOS AI", icon: null, title: "deploy", text: "Chat in the drawer is easier to read.", time: now - 900, clearable: true, profile: null },
      ];
      const changed = () => events.emit("notifications.changed", { available: true, snooze: true, items });
      return {
        list: async () => ({ available: true, snooze: true, items }),
        open: async (key: string) => console.log("[mock] open notification", key),
        dismiss: async (key: string) => {
          items = items.filter((n) => n.key !== key);
          changed();
        },
        clearAll: async () => {
          items = items.filter((n) => !n.clearable);
          changed();
        },
        access: async () => console.log("[mock] notification access"),
        action: async (key: string, index: number, text?: string) => console.log("[mock] notification action", key, index, text),
        snooze: async (key: string) => (window as { __mockSnoozeFail?: boolean }).__mockSnoozeFail ? Promise.reject(new Error("snooze refused")) : ((items = items.filter((n) => n.key !== key)), changed()),
      };
    })(),
    // Three of Omarchy's themes; picking one recolors the page as the phone's would.
    theme: (() => {
      const themes: ThemeChoice[] = [
        {
          name: "kanagawa",
          title: "Kanagawa",
          colors: {
            background: "#1f1f28",
            foreground: "#dcd7ba",
            accent: "#7e9cd8",
            red: "#e82424",
            yellow: "#e6c384",
            green: "#98bb6c",
            magenta: "#957fb8",
          },
        },
        {
          name: "tokyo-night",
          title: "Tokyo Night",
          colors: {
            background: "#1a1b26",
            foreground: "#a9b1d6",
            accent: "#7aa2f7",
            red: "#f7768e",
            yellow: "#e0af68",
            green: "#9ece6a",
            magenta: "#bb9af7",
          },
        },
        {
          name: "rose-pine",
          title: "Rosé Pine",
          colors: {
            background: "#faf4ed",
            foreground: "#575279",
            accent: "#56949f",
            red: "#b4637a",
            yellow: "#ea9d34",
            green: "#286983",
            magenta: "#907aa9",
          },
        },
      ];
      let picked = "kanagawa";
      const colors = (): ThemeColors => {
        const c = themes.find((t) => t.name === picked)!.colors;
        const light = picked === "rose-pine";
        const mix = (a: string, pct: number) => `color-mix(in srgb, ${a} ${pct}%, ${c.background})`;
        return {
          name: picked,
          light,
          css: {
            background: c.background,
            surface: mix(c.foreground, 8),
            foreground: c.foreground,
            muted: mix(c.foreground, 55),
            accent: c.accent,
            border: mix(c.foreground, 30),
            red: c.red,
          },
          colors: c,
        };
      };
      return {
        get: async () => colors(),
        list: async () => themes,
        pick: async (name: string) => {
          picked = name;
          events.emit("theme.changed", colors());
        },
      };
    })(),
    screens: withTerminalText(mockScreens(events), events),
    agents: {
      default: async () => "Claude",
      newWidget: async () => (console.log("[mock] new widget with claude"), "started" as const),
      newApp: async () => (console.log("[mock] new app with claude"), "started" as const),
      ...mockAgents(events),
    },
    // Hears the same words every time, a word at a time; a tap ends at the "pause" after them.
    // As the native side (SpeechEngines' SessionSlot): one session at a time, a start ends the one before it.
    // window.__speechMock counts them (dev/mic-one-check.js): open must never pass 1.
    speech: (() => {
      const words = "how much battery is left".split(" ");
      let timer = 0;
      let heard = "";
      let held = false;
      // failNext: the next starts end at once with nothing heard and an error (a busy recognizer, VS1's check).
      const counts = { starts: 0, stops: 0, cancels: 0, superseded: 0, open: 0, maxOpen: 0, failNext: 0 };
      (window as unknown as { __speechMock: typeof counts }).__speechMock = counts;
      const state = (listening: boolean) => events.emit("speech.state", { listening, text: heard, error: null });
      const close = () => {
        clearInterval(timer);
        counts.open = 0;
      };
      const done = () => {
        if (!counts.open) return;
        close();
        state(false);
        events.emit("speech.done", { text: heard });
      };
      return {
        start: async (hold: boolean) => {
          counts.starts++;
          if (counts.open) counts.superseded++;
          close();
          if (counts.failNext > 0) {
            counts.failNext--;
            heard = "";
            window.setTimeout(() => {
              events.emit("speech.state", { listening: false, text: "", error: "the speech recognizer is busy" });
              events.emit("speech.done", { text: "" });
            }, 20);
            return "started" as const;
          }
          counts.open = 1;
          counts.maxOpen = Math.max(counts.maxOpen, counts.open);
          held = hold;
          heard = "";
          state(true);
          let i = 0;
          timer = window.setInterval(() => {
            if (i < words.length) heard = words.slice(0, ++i).join(" ");
            state(true);
            if (i >= words.length && !held) done();
          }, 150);
          return "started" as const;
        },
        stop: async () => (counts.stops++, done()),
        cancel: async () => {
          counts.cancels++;
          close();
          state(false);
        },
        hold: async () => void (held = true),
        warm: async () => {},
        quiet: async () => {},
      };
    })(),
    // A mock VoiceAgent (dev/gate scenes): a turn heard a word at a time, then (converse) the reply's tokens and its
    // speaking; window.__voiceMock: the starts, the last start's mode/settings, the messages sent, interrupt() barges in,
    // stops (each stop's why), winding (stopped mid-reply: it plays out and ends at the next listening, VoiceSession.stop).
    voice: (() => {
      const mock = { starts: 0, mode: "", settings: null as unknown, sent: [] as unknown[], previews: [] as string[], open: false, interrupt: () => {}, stops: [] as string[], winding: false };
      let phase = "";
      (window as unknown as { __voiceMock: typeof mock }).__voiceMock = mock;
      let timers: number[] = [];
      const at = (ms: number, f: () => void) => timers.push(window.setTimeout(f, ms));
      const clear = () => (timers.forEach(clearTimeout), (timers = []));
      const end = (error: string | null) => {
        if (!mock.open) return;
        mock.open = false;
        mock.winding = false;
        clear();
        events.emit("voice.end", { error });
      };
      return {
        start: async (mode: "dictate" | "converse", settings?: unknown) => {
          end(null);
          mock.starts++;
          mock.mode = mode;
          mock.settings = settings ?? null;
          mock.open = true;
          phase = "";
          const state = (p: string) => {
            events.emit("voice.state", { phase: (phase = p), mode });
            if (mock.winding && p === "listening") end(null);
          };
          const words = "what is the weather tomorrow".split(" ");
          at(20, () => state("listening"));
          words.forEach((_, i) => at(60 + i * 80, () => events.emit("voice.transcript", { text: words.slice(0, i + 1).join(" "), final: false })));
          at(60 + words.length * 80, () => events.emit("voice.transcript", { text: "What is the weather tomorrow?", final: true }));
          if (mode === "converse") {
            const reply = "Sunny, around eighteen degrees.".split(" ");
            at(120 + words.length * 80, () => state("processing"));
            reply.forEach((w, i) => at(200 + words.length * 80 + i * 60, () => events.emit("voice.token", { token: (i ? " " : "") + w })));
            at(260 + words.length * 80, () => (state("speaking"), events.emit("voice.latency", { ms: 140 })));
            at(900 + words.length * 80, () => state("listening"));
            mock.interrupt = () => {
              clear();
              events.emit("voice.interrupt", {});
              state("listening");
            };
          }
          return "started" as const;
        },
        stop: async (why?: string) => {
          mock.stops.push(why ?? "");
          if (mock.open && mock.mode === "converse" && (phase === "processing" || phase === "speaking")) mock.winding = true;
          else end(null);
        },
        send: async (message: unknown) => void mock.sent.push(message),
        // Settings > voice's choices as VoiceAgent lists them; previews are counted (gate VO1).
        catalog: async (): Promise<VoiceCatalog> => ({
          voices: ["bf_emma", "af_heart", "am_adam", "velvet:anna"],
          voice: "bf_emma",
          providers: [{ id: "vllm", label: "vllm (voice-llm-gateway:8000)" }, { id: "litellm", label: "litellm (llm.pow)" }],
          provider: "vllm",
          models: { vllm: ["qwen3-8b"], litellm: ["general", "voice-fast", "claude-sonnet"] },
        }),
        preview: async (voice: string) => (mock.previews.push(voice), true),
      };
    })(),
    keyboard: { show: async () => {}, hide: async () => {} },
    // The dev/mock host's touch feedback: a short buzz where the browser has one; window.__hapticsMock counts the calls
    // (dev/gate.mjs launcher-haptics: once per threshold crossing).
    haptics: (() => {
      const counts = { tick: 0, confirm: 0 };
      (window as unknown as { __hapticsMock: typeof counts }).__hapticsMock = counts;
      return {
        tick: async () => void (counts.tick++, navigator.vibrate?.(8)),
        confirm: async () => void (counts.confirm++, navigator.vibrate?.(8)),
      };
    })(),
    pet: {
      overlay: async () => true,
    },
    system: {
      insets: async () => ({
        top: 0,
        bottom: 0,
        left: 0,
        right: 0,
        keyboard: 0,
      }),
      notifications: async (open = true) => (console.log(`[mock] notification shade ${open ? "down" : "up"}`), true),
      battery: async () => ({ level: 76, charging: false, plugged: null, full: false, held: false, speed: null, watts: null, wattsFrom: null, fullInMs: null }),
      status: async () => mockStatus(),
      // No wallpaper to frost in a browser: the plain fills (ui/glass.ts's __glass.use() tries one by hand).
      glass: async () => ({ wallpaper: null, blurBehind: false }),
    },
    on: (event, handler) => events.on(event, handler),
  };
}

/** The mock's Android widgets: a light switch and a note card, their frames SVG data URLs. */
const dataTimers = new Map<number, ReturnType<typeof setInterval>>();

/**
 * The bar's host, as ShellBridge keeps it (an older generation refused, every kept write numbered). The browser preview
 * has one page; the gate (dev/bar-sync-check.js) joins two through window.__barHost - one host in node for both, which
 * sends each page's kept writes to the other as "bar.input".
 */
function mockBar(): Bridge["bar"] {
  let v: BarInput | null = null;
  const host = () => (window as unknown as { __barHost?: (op: string, v?: BarInput) => Promise<BarInput | null> }).__barHost;
  return {
    publish: async (next) => {
      const shared = host();
      if (shared) return shared("publish", next);
      if (v && next.gen < v.gen) return v;
      return (v = { ...next, seq: (v?.seq ?? 0) + 1 });
    },
    get: async () => (host() ? host()!("get") : v),
  };
}

function mockAppWidgets(home: Home, changed: () => void, events: Events): Bridge["appWidgets"] {
  const providers: AppWidgetProvider[] = [
    ["com.example.lights/.Switch#0", "Light switch", "Lights", [57, 57], [40, 40], true],
    ["com.example.notes/.Card#0", "Note", "Notes", [250, 110], [110, 57], false],
  ].map(([provider, label, app, sizeDp, minDp, configure]) => ({
    provider: provider as string,
    label: label as string,
    app: app as string,
    package: (provider as string).split("/")[0],
    work: false,
    description: null,
    sizeDp: sizeDp as [number, number],
    minDp: minDp as [number, number],
    configure: configure as boolean,
    preview: frame(label as string, true),
  }));
  const on = new Map<number, boolean>();
  let next = 100;
  function frame(label: string, lit: boolean) {
    const fill = lit ? "#f5c542" : "#444";
    return (
      "data:image/svg+xml," +
      encodeURIComponent(
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100" rx="22" fill="${fill}"/>` +
          `<text x="50" y="58" font-family="sans-serif" font-size="14" text-anchor="middle">${label}</text></svg>`,
      )
    );
  }
  const url = (id: number) => {
    const item = home.items.find((i) => i.appWidget?.id === id);
    return frame(item?.name ?? "?", on.get(id) ?? false);
  };
  return {
    providers: async () => providers,
    add: async (provider, page, cell) => {
      const p = providers.find((x) => x.provider === provider)!;
      const id = next++;
      home.items.push({
        key: `aw:${id}`,
        kind: "appwidget",
        page,
        cell,
        resizable: true,
        minSize: [1, 1],
        size: null,
        name: p.label,
        appWidget: { id, provider, package: p.package, reconfigurable: false, minDp: p.minDp, resize: "both" },
      });
      changed();
      return "added";
    },
    watch: async (id) => ({ url: url(id), scrolls: false }),
    unwatch: async () => {},
    // A fake step counter: the same tree a real widget's view tree slims to; the count ticks while watched.
    watchData: async (id, on) => {
      clearInterval(dataTimers.get(id));
      dataTimers.delete(id);
      if (!on) return;
      let steps = 4210;
      const push = () => {
        const item = home.items.find((i) => i.appWidget?.id === id);
        events.emit("appwidgets.data", {
          id,
          provider: item?.appWidget?.provider ?? "com.example.steps/.Counter#0",
          at: Date.now(),
          tree: {
            w: 250,
            h: 110,
            texts: [
              { t: "Steps", role: "title", size: 12, b: [12, 8, 60, 16] },
              { t: steps.toLocaleString("en"), role: "value", size: 34, b: [12, 28, 120, 44] },
              { t: "of 8,000", role: "label", size: 12, b: [12, 74, 70, 16] },
            ],
            images: [],
            progress: [{ v: steps, max: 8000, indeterminate: false, b: [12, 94, 226, 6] }],
            lists: [],
            targets: [{ b: [0, 0, 250, 110], label: "Steps" }],
          },
        });
        steps += 17;
      };
      push();
      dataTimers.set(id, setInterval(push, 1000));
    },
    image: async () => null,
    touch: async (id, action) => {
      if (action !== "up") return;
      on.set(id, !(on.get(id) ?? false));
      events.emit("appwidgets.frame", { id, url: url(id), scrolls: false });
    },
    configure: async (id) => console.log("[mock] configure", id),
  };
}

/** The mock's terminal widgets: a shell to type in, and one only shown (its taps are the widget's). */
const terminalTrees: Record<string, unknown> = {
  // As the bundled 45-terminal.owl: the tile only shows the shell; a tap opens it full size (its screen), typing there.
  "terminal.owl": {
    k: "Root",
    id: "r",
    padding: 0,
    tap: true,
    c: [{ k: "Terminal", id: "r.0", p: { session: "main", interactive: false } }],
  },
  "terminal.owl#screen": {
    k: "Root",
    id: "s",
    padding: 0,
    c: [{ k: "Terminal", id: "s.0", p: { session: "main", focus: true } }],
  },
  "glance.owl": {
    k: "Root",
    id: "r",
    padding: 0,
    c: [
      {
        k: "Terminal",
        id: "r.0",
        p: { command: "seq 40", interactive: false, textSize: 9 },
        h: ["onTap"],
      },
    ],
  },
};

/**
 * Recent tasks for the mock: a few apps, each "snapshot" a drawing of a screen in its color; removing one removes it.
 */
/** The desktop's windows in a browser: a few, one active; activating / minimizing them as KWin would. */
function mockWindows(events: Events, icon: (name: string) => string): Bridge["windows"] {
  const w = (id: string, title: string, app: string, appName: string, active = false, minimized = false): DesktopWindow => ({
    id,
    title,
    app,
    appName,
    icon: icon(appName),
    active,
    minimized,
    // One screen, home's first page: enough for a panel's per-screen filter and a card's page number to be exercised.
    screen: "mock-0",
    desktop: 0,
    onAllDesktops: false,
  });
  const list = [
    w("w1", "~/Projects/PowOS : bash - Konsole", "org.kde.konsole", "Konsole", true),
    w("w2", "PowOS - Dolphin", "org.kde.dolphin", "Dolphin"),
    w("w3", "DESKTOP-WEB-SHELL.md - Kate", "org.kde.kate", "Kate"),
    w("w4", "Steam", "steam", "Steam", false, true),
    { ...w("w5", "Chrome", "android-com.android.chrome", "Chrome"), android: true },
    { ...w("w6", "Termux", "android-com.termux", "Termux", false, true), android: true, onPhone: true },
  ];
  const changed = () => events.emit("windows.changed", structuredClone(list));
  const find = (id: string) => list.find((x) => x.id === id);
  return {
    list: async () => structuredClone(list),
    activate: async (id) => {
      const target = find(id);
      if (!target) return false;
      for (const x of list) x.active = x === target;
      target.minimized = false;
      changed();
      return true;
    },
    minimize: async (id) => {
      const target = find(id);
      if (!target) return false;
      target.minimized = !target.minimized;
      target.active = !target.minimized;
      if (target.minimized) for (const x of list) if (x !== target) x.active = false;
      changed();
      return true;
    },
    close: async (id) => {
      const i = list.findIndex((x) => x.id === id);
      if (i < 0) return false;
      list.splice(i, 1);
      changed();
      return true;
    },
    // The mock has one desktop, so a move anywhere else is the "no such page" answer the real host gives.
    move: async (id, index) => {
      const target = find(id);
      if (!target || index !== 0) return false;
      target.desktop = index;
      changed();
      return true;
    },
  };
}

/**
 * The switcher's background list for the mock (ui/recents.tsx): Termux's session and a player's service running with no
 * task, Steam in its tray (frozen); a gate scene may set its own (window.__mockBackground).
 */
function mockBackground(icon: (name: string) => string): Pick<Bridge["apps"], "background" | "stopBackground"> {
  const preset = (window as { __mockBackground?: BackgroundApp[] }).__mockBackground;
  let list: BackgroundApp[] = preset ?? [
    { key: "a:termux", label: "Termux", icon: icon("Termux") },
    { key: "a:spotify", label: "Spotify", icon: icon("Spotify") },
    { key: "l:steam", label: "Steam", icon: icon("Steam"), frozen: true },
  ];
  return {
    background: async () => list.slice(),
    stopBackground: async (key) => {
      console.log("[mock] stop background", key);
      const was = list.length;
      list = list.filter((b) => b.key !== key);
      return list.length < was;
    },
  };
}

function mockTasks(icon: (name: string) => string, hue: (name: string) => number): Bridge["tasks"] {
  const shot = (name: string) =>
    "data:image/svg+xml," +
    encodeURIComponent(
      // A stand-in for the app's last frame, as an app looks: a light page, a thin app bar in its colour, grey rows.
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 780"><rect width="360" height="780" fill="#f4f4f5"/>` +
        `<rect y="0" width="360" height="96" fill="hsl(${hue(name)} 35% 45%)"/>` +
        `<text x="24" y="66" font-family="sans-serif" font-size="30" fill="white">${name}</text>` +
        Array.from(
          { length: 7 },
          (_, i) =>
            `<rect x="24" y="${130 + i * 86}" width="${312 - (i % 3) * 60}" height="54" rx="10" fill="#e1e1e4"/>`,
        ).join("") +
        `</svg>`,
    );
  let tasks: RecentTask[] = ["Chrome", "Signal", "Spotify", "Maps", "Terminal", "Gmail"].map((name, i) => ({
    id: 100 + i,
    label: name,
    key: `a:${name.toLowerCase()}`,
    icon: icon(name),
    snapshot: shot(name),
  }));
  return {
    list: async () => tasks.slice(),
    open: async (id) => (console.log("[mock] switch to task", id), tasks.some((t) => t.id === id)),
    remove: async (id) => {
      tasks = tasks.filter((t) => t.id !== id);
      return true;
    },
    split: async (a, b) => (console.log("[mock] split", a, b), true),
    openSplit: async (a, b) => (console.log("[mock] openSplit", a, b), true),
    float: async (id) => (console.log("[mock] float", id), true),
    desktopWindow: async (id, on = true) => (console.log("[mock] desktop window", id, on), true),
    info: async (id) => (console.log("[mock] info", id), true),
    screenshot: async (id) => (console.log("[mock] screenshot", id), "Screenshot_mock.jpg"),
  };
}

/**
 * Terminals for the mock: a tiny line-editing shell instead of a pty (echo, seq, size, colors, mouse, exit), with the host's
 * protocol - base64 both ways, output offsets, runs - so the page's terminal code runs as on the phone.
 */
/**
 * A shell as it's used, for the widget preview (dev/preview/data/45-terminal*.json "term"): "full" - ls, a git status
 * with changes, a log, a line long enough to wrap and a journal that runs past any tile's height; "short" - one command
 * and the prompt. Lines end CR LF, colours as a shell prints them.
 */
function mockTranscript(kind: string) {
  const p = (dir: string) => `\x1b[32mmats@phone\x1b[0m:\x1b[34m${dir}\x1b[0m$ `;
  if (kind === "short") return `${p("~")}uptime\r\n 23:41:07 up 16:36,  2 users,  load average: 0.42, 0.51, 0.47\r\n${p("~")}`;
  const lines = [
    `${p("~")}ls`,
    "\x1b[34mDocuments\x1b[0m  \x1b[34mDownloads\x1b[0m  \x1b[34mProjects\x1b[0m  notes.md  todo.txt",
    `${p("~")}cd Projects/powos && git status`,
    "On branch main",
    "Your branch is up to date with 'origin/main'.",
    "",
    "Changes not staged for commit:",
    '  (use "git add <file>..." to update what will be committed)',
    "\t\x1b[31mmodified:   shell/ui/owl.tsx\x1b[0m",
    "\t\x1b[31mmodified:   shell/dev/preview/baseline.json\x1b[0m",
    "",
    'no changes added to commit (use "git add" and/or "git commit -a")',
    `${p("~/Projects/powos")}git log --oneline -6`,
    "\x1b[33mc5d21b8\x1b[0m Example widgets fit with real data at every size they allow",
    "\x1b[33m696a0d1\x1b[0m OWL widget text follows the theme",
    "\x1b[33m8409d27\x1b[0m Agents widget fills its tile at every size, empty included",
    "\x1b[33m64893c3\x1b[0m home: a widget's slider or drag control wins over the page swipe",
    "\x1b[33m5e597b3\x1b[0m powos app preview <dir|file.owl|widget-id>",
    "\x1b[33m36116ff\x1b[0m Pet physics: left/top pinned to 0 while it's on",
    `${p("~/Projects/powos")}head -c 300 README.md`,
    "PowOS is a layered Linux that runs from RAM, keeps what you install and configure in a layer of its own and rolls each layer back on its own when an update or a package breaks something - the OS stays yours, the changes stay undoable.",
    `${p("~/Projects/powos")}journalctl --user -n 40 --no-pager`,
    ...Array.from({ length: 40 }, (_, i) => {
      const t = `Oct 21 23:${String(10 + Math.floor(i / 2)).padStart(2, "0")}:${String((i * 17) % 60).padStart(2, "0")}`;
      const what = [
        "powos-agentsd[812]: spool: 3 agents, 1 working",
        "pipewire[1204]: client 51 connected",
        "kwin_wayland[901]: output DSI-1 mode 2440x2268@120, scale 2.75, adaptive sync on, the cover display DSI-0 asleep",
        "powos-shell[1330]: home: 0 frames at rest",
        "systemd[1]: Started powos-apps-cargo.service - the app builder's cache volume, mounted for 2 builds of local.lights and local.shopping",
      ][i % 5];
      return `${t} cph2551 ${what}`;
    }),
    p("~/Projects/powos"),
  ];
  return lines.join("\r\n");
}

/** The mock's terminal text size (sp at font scale 1: CSS px), the host's terminal.text setting. */
let mockTerminalText = 12;

/** The mock's Style screen sets the terminal text size (style.text: the chips, a pinch) and says so, as the host does. */
function withTerminalText(screens: Bridge["screens"], events: Events): Bridge["screens"] {
  return {
    ...screens,
    act: async (name, action, arg) => {
      if (name !== "style" || action !== "text") return screens.act(name, action, arg);
      mockTerminalText = arg as number;
      events.emit("term.style", null);
      return null;
    },
  };
}

function mockTerm(events: Events): Bridge["term"] {
  const utf8 = new TextEncoder();
  const b64 = (bytes: Uint8Array) => btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""));
  const unb64 = (s: string) => new TextDecoder().decode(Uint8Array.from(atob(s), (c) => c.charCodeAt(0)));
  interface Shell {
    run: number;
    out: number[];
    line: string;
    cols: number;
    rows: number;
    code: number | null;
    /** A tmux control client's (`powos terms attach ... --control`): [MockTmux]. */
    tmux?: MockTmux;
  }
  /**
   * The shell as tmux -C shows it (tmux 3.8, lib/apps/powos-terms attach --control): the attach's flags-0 block, the
   * pane's output as %output lines (octal-escaped), command lines answered in order (%begin/%end, %error) - capture-pane
   * (the pane's lines so far), display-message (pane id, cursor, height; #{client_readonly}), send-keys -H (the keys
   * into this shell; refused read-only), switch-client -r (toggles read-only), refresh-client -C (refused read-only).
   */
  interface MockTmux {
    readonly: boolean;
    /** The pane's output so far, as the program wrote it (capture-pane's source). */
    pane: number[];
    /** A command line's start, its LF not written yet. */
    partial: string;
    n: number;
  }
  const isControl = (command: string | null) => !!command && /\bterms attach\b.*--control\b/.test(command);
  const send = (id: string, sh: Shell, text: string) => {
    const bytes = utf8.encode(text);
    sh.out.push(...bytes);
    const end = sh.out.length;
    setTimeout(() => events.emit("term.data", { id, run: sh.run, data: b64(bytes), end }), 5);
  };
  /** %output's escaping: every byte below space and the backslash as \ooo. */
  const octal = (bytes: Uint8Array) =>
    Array.from(bytes, (b) => (b < 0x20 || b === 0x5c ? "\\" + b.toString(8).padStart(3, "0") : String.fromCharCode(b))).join("");
  const latin1Bytes = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));
  const paneLines = (t: MockTmux) => new TextDecoder().decode(Uint8Array.from(t.pane)).split("\n").map((l) => l.replace(/\r$/, ""));
  /** The cursor at the end of the pane's last line (as the capture draws it), escapes not counted: "x y height". */
  const cursor = (t: MockTmux, rows: number) => {
    const lines = paneLines(t);
    const x = [...lines[lines.length - 1].replace(/\x1b\[[\d;?]*[@-~]/g, "")].length;
    return `${x} ${Math.min(lines.length, rows) - 1} ${rows}`;
  };
  /** A command's reply lines and whether it worked, after what it does. */
  const perform = (id: string, sh: Shell, cmd: string): [string[], boolean] => {
    const t = sh.tmux!;
    if (cmd.startsWith("capture-pane")) return [paneLines(t), true];
    if (cmd.startsWith("display-message")) return [[cmd.includes("client_readonly") ? String(+t.readonly) : `%0 ${cursor(t, sh.rows)}`], true];
    if (cmd === "switch-client -r") return (t.readonly = !t.readonly), [[], true];
    if (t.readonly && /^(send-keys|refresh-client -C)/.test(cmd)) return [["client is read-only"], false];
    const keys = /^send-keys(?: -t \S+)? -H ((?:[0-9a-f]{2} ?)+)$/.exec(cmd);
    // The keys go in after the reply (tmux answers send-keys before the program's output).
    if (keys) setTimeout(() => type(id, sh, new TextDecoder().decode(Uint8Array.from(keys[1].trim().split(" "), (h) => parseInt(h, 16)))));
    const size = /^refresh-client -C (\d+),(\d+)$/.exec(cmd);
    if (size) Object.assign(sh, { cols: Number(size[1]), rows: Number(size[2]) });
    return [[], true];
  };
  const answer = (id: string, sh: Shell, cmd: string) => {
    const n = ++sh.tmux!.n;
    const [lines, ok] = perform(id, sh, cmd);
    send(id, sh, `%begin 1 ${n} 1\n${lines.map((l) => l + "\n").join("")}%${ok ? "end" : "error"} 1 ${n} 1\n`);
  };
  const shells = new Map<string, Shell>();
  let runs = 0;
  const state = (sh: Shell): TermState => ({
    running: sh.code == null,
    code: sh.code,
    run: sh.run,
    history: b64(Uint8Array.from(sh.out)),
    end: sh.out.length,
  });
  /** The shell's output: the pty's bytes, or a control client's %output line. */
  const print = (id: string, sh: Shell, text: string) => {
    if (!sh.tmux) return send(id, sh, text);
    const bytes = utf8.encode(text);
    sh.tmux.pane.push(...bytes);
    const line = `%output %0 ${octal(bytes)}\n`;
    const raw = latin1Bytes(line);
    sh.out.push(...raw);
    const end = sh.out.length;
    setTimeout(() => events.emit("term.data", { id, run: sh.run, data: b64(raw), end }), 5);
  };
  // The gate's session scenes (dev/gate.mjs): a program's output in a control session's pane, as %output.
  (window as unknown as { __mockPane?: (id: string, text: string) => void }).__mockPane = (id, text) => {
    const sh = shells.get(id);
    if (sh?.tmux) print(id, sh, text);
    else if (sh) send(id, sh, text);
  };
  const prompt = "\x1b[32mmock\x1b[0m:\x1b[34m~\x1b[0m$ ";
  const exec = (id: string, sh: Shell, line: string) => {
    const [cmd, ...args] = line.trim().split(/\s+/);
    if (cmd === "exit") {
      sh.code = Number(args[0] ?? 0) || 0;
      setTimeout(() => events.emit("term.exit", { id, run: sh.run, code: sh.code }), 10);
      return;
    }
    if (cmd === "echo") print(id, sh, args.join(" ") + "\r\n");
    else if (cmd === "seq") for (let i = 1; i <= Number(args[0] ?? 10); i++) print(id, sh, `${i}\r\n`);
    else if (cmd === "size") print(id, sh, `${sh.cols}x${sh.rows}\r\n`);
    else if (cmd === "colors")
      print(
        id,
        sh,
        Array.from({ length: 16 }, (_, i) => `\x1b[${i < 8 ? 40 + i : 92 + i}m ${i.toString(16)} `).join("") +
          "\x1b[0m\r\n",
      );
    // tmux's mouse: reports in the SGR encoding; "mouse off" ends it.
    else if (cmd === "mouse") print(id, sh, args[0] === "off" ? "\x1b[?1000l\x1b[?1006l" : "\x1b[?1000h\x1b[?1006h");
    else if (cmd) print(id, sh, `${cmd}: not in the mock (echo, seq N, size, colors, mouse [off], exit N)\r\n`);
    print(id, sh, prompt);
  };
  /** A key into the shell's line editor. */
  const key = (id: string, sh: Shell, ch: string) => {
    if (ch === "\r") {
      print(id, sh, "\r\n");
      const line = sh.line;
      sh.line = "";
      exec(id, sh, line);
    } else if (ch === "\x7f") {
      if (!sh.line) return;
      sh.line = [...sh.line].slice(0, -1).join("");
      print(id, sh, "\b \b");
    } else if (ch === "\x03") {
      sh.line = "";
      print(id, sh, "^C\r\n" + prompt);
    } else if (ch >= " ") {
      sh.line += ch;
      print(id, sh, ch);
    }
  };
  /** Keys into the shell; keys that are escape sequences (arrows, mouse reports) do nothing here. */
  const type = (id: string, sh: Shell, text: string) => {
    for (const ch of text.replace(/\x1b(\[[\d;?<]*[ -\/]*[@-~]|O.)?/g, "")) key(id, sh, ch);
  };
  return {
    open: async (id, _owner, command, cols, rows, restart) => {
      let sh = shells.get(id);
      if (!sh || (restart && sh.code != null)) {
        sh = { run: ++runs, out: [], line: "", cols, rows, code: null };
        shells.set(id, sh);
        if (isControl(command)) {
          sh.tmux = { readonly: !/--write\b/.test(command ?? ""), pane: [], partial: "", n: 0 };
          // The attach's own block (flags 0: it answers no command of the client's).
          send(id, sh, "%begin 1 0 0\n%end 1 0 0\n%session-changed $0 mock\n");
          print(id, sh, `mock tmux \x1b[2m(${command})\x1b[0m\r\n` + prompt);
          return state(sh);
        }
        // The widget preview's transcripts (dev/preview: a terminal widget's data "term"): a shell as it's used.
        const t = (window as unknown as { __powosMockTerm?: string }).__powosMockTerm;
        if (t) print(id, sh, mockTranscript(t));
        else print(id, sh, `mock terminal \x1b[2m(${command ?? "login shell"})\x1b[0m\r\n` + prompt);
      }
      return state(sh);
    },
    write: async (id, data) => {
      const sh = shells.get(id);
      if (!sh || sh.code != null) return;
      if (!sh.tmux) return type(id, sh, unb64(data));
      const lines = (sh.tmux.partial + unb64(data)).split("\n");
      sh.tmux.partial = lines.pop() ?? "";
      for (const cmd of lines) answer(id, sh, cmd);
    },
    resize: async (id, cols, rows) => {
      const sh = shells.get(id);
      if (sh) Object.assign(sh, { cols, rows });
    },
    close: async (id) => void shells.delete(id),
    // The terminal text size the Style screen's mock holds (sp at font scale 1: CSS px), as the host's style.text.
    style: async () => ({
      size: mockTerminalText,
      pad: 6,
      fontScale: 1,
      family: "JetBrainsMono Nerd Font",
      font: false,
      own: false,
    }),
    ...(new URLSearchParams(location.search).has("termfeed") ? mockTermViews() : {}),
  };
}

/**
 * The gate's stand-in for PowTerm's native view (index.html?termfeed): term.view and term.feed recorded in
 * window.__mockTermFeed ({ views: id -> places, feeds: id -> [{ data (bytes as text), reset }] }); view answers true
 * the first time for an id (a new, empty view). The view's keys and size are the scene's to emit (term.input, term.size).
 */
function mockTermViews(): Partial<Bridge["term"]> {
  const rec = { views: {} as Record<string, TermPlace[]>, feeds: {} as Record<string, { data: string; reset: boolean }[]> };
  (window as unknown as { __mockTermFeed?: typeof rec }).__mockTermFeed = rec;
  return {
    view: async (id, place) => {
      const fresh = !rec.views[id];
      (rec.views[id] ??= []).push(place);
      return fresh;
    },
    feed: async (id, data, reset) => {
      (rec.feeds[id] ??= []).push({ data: new TextDecoder().decode(Uint8Array.from(atob(data), (c) => c.charCodeAt(0))), reset });
    },
    focus: async () => {},
    mods: async () => {},
  };
}

export const powos: Bridge =
  window.powos ??
  // The desktop's host (powos-shell) has fewer areas natively; hosts/desktop.ts adds the ones kept in the page (its
  // own desktop-wide grid). The phone's (and the mock): two of home's pages side by side when unfolded (hosts/wide.ts).
  (window.PowosHost ? (window.PowosHost.name === "powos" ? desktop(native(window.PowosHost)) : wide(native(window.PowosHost))) : wide(mock()));

/**
 * The mock's agents (as the design's §1.3 sketch): the manager on the phone, a coder on the Mac with two subagents,
 * devops idle; the coder's step moves every few seconds while a page is subscribed, as "agents.delta" brings it.
 */
function mockAgents(
  events: Events,
): Pick<Bridge["agents"], "snapshot" | "unsubscribe" | "events" | "takeOpen" | "answer" | "message" | "type" | "interrupt"> {
  const now = Date.now();
  const row = (
    id: string,
    role: string,
    state: Agent["state"],
    title: string,
    step: string,
    ago: number,
    parent: string | null = null,
    subs = 0,
  ): Agent => ({
    id,
    host: id.split(":")[0],
    role,
    parent,
    state,
    title,
    step,
    cwd: "PowOS",
    pid: 0,
    subs,
    unread: 0,
    report: state === "idle" ? "design drafted, waiting on the survey" : "",
    started: now - 3_600_000,
    last: now - ago,
    rev: 1,
  });
  const agents: Agent[] = [
    row("phone:m1", "manager", "idle", "ship widgets", "", 120_000),
    row("mac:c1", "coder", "working", "hosted widgets", "Edit ShellBridge.kt", 12_000, "@manager", 2),
    row("mac:c1/a1", "Explore", "working", "find FileObserver users", "Grep", 4_000, "mac:c1"),
    row("mac:c1/a2", "general-purpose", "working", "survey SpaceTimeAI", "Read console-views.ts", 9_000, "mac:c1"),
    { ...row("mac:c1/a3", "general-purpose", "gone", "fix hook labels", "", 600_000, "mac:c1"), sha: "abc1234", started: Date.now() - 1_200_000 },
    row("phone:d1", "devops", "idle", "prune old images", "", 3_600_000, "@manager"),
  ];
  const steps = ["Edit grid.tsx", "compiling", "Read types.ts", "Edit ShellBridge.kt"];
  let timer = 0;
  let n = 0;
  const ring = (agent: string): AgentEvent[] =>
    ["Read", "Bash", "Edit", "Grep"].map((name, i) => ({
      id: i + 1,
      agent,
      ts: now - (4 - i) * 30_000,
      kind: "tool",
      name,
      hint: steps[i].split(" ").slice(1).join(" "),
      ok: i !== 1,
      n: i ? 1 : 6,
      ms: 200 * i,
    }));
  return {
    snapshot: async () => {
      clearInterval(timer);
      timer = window.setInterval(() => {
        // The gate's idle check (dev/gate.mjs): the mock's own news would be a change, not idle drawing.
        if ((window as { __powosMockQuiet?: boolean }).__powosMockQuiet) return;
        const c = { ...agents[1], step: steps[n++ % steps.length], last: Date.now(), rev: agents[1].rev + 1 };
        agents[1] = c;
        events.emit("agents.delta", { agents: [c] });
      }, 4000);
      return {
        full: true,
        agents,
        tasks: [
          { id: "mac:c1#1", agent: "mac:c1", subject: "read context", status: "done", order: 0, updated: now },
          {
            id: "mac:c1#2",
            agent: "mac:c1",
            subject: "write the widget",
            status: "in_progress",
            order: 1,
            updated: now,
          },
          { id: "mac:c1#3", agent: "mac:c1", subject: "commit", status: "open", order: 2, updated: now },
          // A helper's own list (the widget's progress bar under its title; mac:c1/a2 has none: no bar).
          { id: "mac:c1/a1#1", agent: "mac:c1/a1", subject: "list the watchers", status: "done", order: 0, updated: now },
          { id: "mac:c1/a1#2", agent: "mac:c1/a1", subject: "check each one", status: "in_progress", order: 1, updated: now },
          { id: "mac:c1/a1#3", agent: "mac:c1/a1", subject: "report", status: "open", order: 2, updated: now },
        ],
        messages: [
          {
            id: "1",
            from: "manager",
            to: "coder",
            kind: "message",
            priority: "normal",
            ts: now - 2_400_000,
            body: "task: agents view",
            read: true,
          },
          {
            id: "2",
            from: "coder",
            to: "manager",
            kind: "message",
            priority: "normal",
            ts: now - 60_000,
            body: "report: design + goodies",
            read: false,
          },
        ],
        asks: [],
      };
    },
    unsubscribe: async () => clearInterval(timer),
    events: async (agent) => {
      if (agent) setTimeout(() => events.emit("agents.delta", { eventsOf: agent, events: ring(agent) }));
    },
    takeOpen: async () => false,
    answer: async (ask, behavior, reason) => console.log("[mock] answer", ask, behavior, reason),
    message: async (role, text) => console.log("[mock] message", role, text),
    type: async (host, session, text, key) => console.log("[mock] type", host, session, text, key),
    interrupt: async (agent) => console.log("[mock] interrupt", agent),
  };
}

type RemoteState = import("./types.ts").RemoteState;

/**
 * Glasses in a desktop browser: a pretend G2 pair, connected; what's shown goes to the console (the glasses page,
 * index.html?mode=glasses, shows its own frame on screen, and keys stand in for the touch bars: surface.tsx).
 */
function mockGlasses(events: Events): Bridge["glasses"] {
  const arm = (side: string, phase: string) => ({ address: `AA:BB:CC:DD:EE:0${side === "L" ? 1 : 2}`, name: `Even G2_84_${side}_8AF0B1`, phase });
  const state: GlassesState = {
    available: true,
    enabled: true,
    paired: { model: "G2", pairId: "G2_84" },
    wanted: true,
    phase: "ready",
    left: arm("L", "ready"),
    right: arm("R", "ready"),
    worn: null,
    shown: true,
    battery: {},
    mic: false,
    error: null,
    canvas: { width: 576, height: 288, bits: 4 },
    image: { verified: false, usable: false },
    options: { g2Raster: false },
  };
  const changed = () => {
    events.emit("glasses.state", structuredClone(state));
    return structuredClone(state);
  };
  const ready = () => state.phase === "ready";
  return {
    state: async () => structuredClone(state),
    pair: async () => (console.log("[mock] glasses pairing dialog"), "started" as const),
    forget: async () => {
      Object.assign(state, { paired: null, left: null, right: null, wanted: false, phase: "off", canvas: null });
      return changed();
    },
    connect: async () => {
      if (!state.paired) return false;
      Object.assign(state, { wanted: true, phase: "ready", left: arm("L", "ready"), right: arm("R", "ready") });
      changed();
      return true;
    },
    disconnect: async () => {
      Object.assign(state, { wanted: false, phase: "off", left: arm("L", "off"), right: arm("R", "off"), mic: false });
      return changed();
    },
    showText: async (text) => (ready() && console.log("[mock] glasses text\n" + text), ready()),
    showImage: async (image) => (ready() && console.log("[mock] glasses image", image.length, "chars"), ready() && state.image.usable),
    clear: async () => (console.log("[mock] glasses cleared"), ready()),
    mic: async (on) => {
      state.mic = on && ready();
      changed();
      return state.mic === on;
    },
    audio: async (on) => on,
    surface: async (on) => on,
    reload: async () => events.emit("glasses.reload", null),
    option: async (name, value) => {
      if (value != null) {
        state.options[name] = value;
        if (name === "g2Raster") state.image.usable = value;
        changed();
      }
      return !!state.options[name];
    },
  };
}

/** Remote input in a desktop browser: a pretend USB cable and a paired laptop; reports go to the console. */
function mockRemote(events: Events): Bridge["remote"] {
  const state: RemoteState = {
    target: null,
    usb: { on: false, busy: false, state: "off", error: null },
    bluetooth: {
      available: true,
      enabled: true,
      registered: false,
      discoverable: false,
      name: "OnePlus Open",
      host: null,
      connecting: null,
      hosts: [{ address: "AA:BB:CC:DD:EE:01", name: "powstation", last: true }],
      error: null,
    },
  };
  const changed = () => {
    events.emit("remote.state", structuredClone(state));
    return structuredClone(state);
  };
  return {
    state: async () => structuredClone(state),
    target: async (t) => {
      state.target = t;
      if (t === "usb") Object.assign(state.usb, { on: true, state: "configured" });
      if (t === "bluetooth") {
        state.bluetooth.registered = true;
        state.bluetooth.host = state.bluetooth.hosts[0];
      }
      return changed();
    },
    off: async (side) => {
      if (side === "usb") Object.assign(state.usb, { on: false, state: "off" });
      else Object.assign(state.bluetooth, { registered: false, host: null });
      if (state.target === side) state.target = null;
      return changed();
    },
    discoverable: async () => {
      state.bluetooth.discoverable = true;
      changed();
    },
    connect: async (address) => {
      state.bluetooth.host = state.bluetooth.hosts.find((h) => h.address === address) ?? null;
      changed();
    },
    disconnect: async () => {
      state.bluetooth.host = null;
      changed();
    },
    keys: async (reports) => console.log("[mock] keys", JSON.stringify(reports)),
    mouse: async (buttons, dx, dy, wheel, pan) => console.log("[mock] mouse", buttons, dx, dy, wheel ?? 0, pan ?? 0),
    // A desktop browser has no cable link and may open the socket itself: the page does (remote-screen.ts).
  };
}

/**
 * The phone's contacts and files in a desktop browser: a few made-up ones, answered after a short wait so the search's
 * placeholders show (dev/search-sources-check.js). window.__searchMock: its permission state and what was opened.
 */
function mockSearch(events: Events): NonNullable<Bridge["search"]> {
  const m = ((window as any).__searchMock ??= { state: { contacts: true, files: true, ask: false }, delay: 250, opened: [] as string[][], asked: 0 });
  const people: SearchContact[] = [
    { id: "101/lk-ingrid", name: "Ingrid Solberg", number: "+47 912 34 567" },
    { id: "102/lk-magnus", name: "Magnus Lie", number: "+47 934 56 789" },
    { id: "103/lk-sofie", name: "Sofie Lie" },
  ];
  const day = 86_400_000, now = Date.now();
  const files: SearchFile[] = [
    { id: "9001", name: "invoice-november.pdf", mime: "application/pdf", folder: "Download", modified: now - day, size: 182_000 },
    { id: "9002", name: "fjord-trip.jpg", mime: "image/jpeg", folder: "DCIM/Camera", modified: now - 2 * day, size: 3_400_000 },
    { id: "9003", name: "quarterly-report.xlsx", mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", folder: "Documents", modified: now - 9 * day, size: 48_000 },
  ];
  const wait = () => new Promise((r) => setTimeout(r, m.delay));
  const match = (name: string, text: string) => text.trim().toLowerCase().split(/\s+/).every((w) => name.toLowerCase().includes(w));
  return {
    state: async () => ({ ...m.state }),
    ask: async () => {
      m.asked++;
      m.state = { contacts: true, files: true, ask: false };
      setTimeout(() => events.emit("search.permission", null), 50);
      return "asked";
    },
    contacts: async (text) => (await wait(), m.state.contacts ? people.filter((p) => match(p.name, text)) : []),
    files: async (text) => {
      await wait();
      if (!m.state.files) return [];
      const q = text.trim().toLowerCase();
      return q === "recent" || q === "recent files" ? files : files.filter((f) => match(f.name, text));
    },
    open: async (kind, id) => (m.opened.push([kind, id]), console.log("[mock] search.open", kind, id), true),
    web: async (text) => (m.opened.push(["web", text]), console.log("[mock] search.web", text), true),
  };
}

/**
 * The mock's automations (Automations.kt's calls, in memory): two made-up ones, a save that answers after a beat (the
 * list's optimism shows; window.__autoMock.fail refuses it), "run now" stamps the last run and says so as the app does.
 */
function mockAutomations(events: Events): NonNullable<Bridge["automations"]> {
  const now = Date.now();
  const m = ((window as any).__autoMock ??= { delay: 300, fail: false, saves: 0, ran: [] as string[] });
  let list: Automation[] = [
    { id: "mock-morning", name: "Morning", on: true, trigger: { kind: "time", at: "07:30", days: [1, 2, 3, 4, 5] }, actions: [{ kind: "focus", mode: "" }, { kind: "open", target: "spotify" }], lastRan: now - 12 * 60_000, lastResult: "focus off, opened Spotify" },
    { id: "mock-car", name: "", on: false, trigger: { kind: "bluetooth", when: "connected", device: "Car audio" }, actions: [{ kind: "toggle", what: "dnd", on: true }] },
  ];
  const wait = () => new Promise((ok) => setTimeout(ok, m.delay));
  return {
    list: async () => list,
    save: async (next) => {
      await wait();
      if (m.fail) throw new Error("(mock) the app refused the list");
      m.saves++;
      list = next.map((a) => ({ ...a, lastRan: a.lastRan ?? list.find((x) => x.id === a.id)?.lastRan, lastResult: a.lastResult ?? list.find((x) => x.id === a.id)?.lastResult }));
      return list;
    },
    run: async (id) => {
      m.ran.push(id);
      list = list.map((a) => (a.id === id ? { ...a, lastRan: Date.now(), lastResult: "ran by hand" } : a));
      events.emit("automations.ran", { id, result: "ran by hand" });
    },
    here: async () => ({ lat: 59.9139, lng: 10.7522, accuracy: 18 }),
    takeFocus: async () => null,
    next: async () => null,
    actions: async () => [{ app: "discord", appName: "Discord", action: "mute_app_notifications", summary: "Mute Discord's notifications", safety: "safe" }],
  };
}
