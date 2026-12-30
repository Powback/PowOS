/**
 * The desktop's panel (index.html?mode=panel): powos-shell shows it in a layer surface along each screen's bottom
 * edge, with the bar's height kept free of maximized windows (docs/DESKTOP-WEB-SHELL.md). It is a real taskbar:
 *
 *   [launcher] [the dock] [this screen's windows] [now playing, notifications, system icons, volume, clock]
 *
 * The dock is THE PHONE'S DOCK - ui/home.tsx's exported <Dock/>, the same component the desktop home mounts, with
 * its drag-to-reorder, drop-to-pin, recent apps, running and minimised marks and its long-press app menu (<AppMenu/>
 * is mounted here for it). It used to be a hand-rolled strip of AppCells that could do none of that. The bar only
 * tells it its size, through --strip-height / --strip-icon on .panel-dock (ui/panel.css): one component, two hosts.
 * The right end is ui/panelstatus.tsx - the phone's status icons, control tiles, notification cards and media card.
 *
 * One button per window: its icon and title, the active one marked, minimized ones dimmed. Clicking a window
 * activates it, or minimizes it when it's the active one; a middle click or its x closes it. A bar shows the windows
 * of ITS OWN screen where the host names them (DesktopWindow.screen against index.html?screen=), so three monitors
 * do not show three copies of one list. An Android app's window carries a small phone mark (the phone's session:
 * scrcpy windows, and stand-ins for apps still on the phone's own screen - clicking one moves the app into a window
 * here).
 *
 * Anything that opens above the bar - the launcher, the calendar, the control tiles, the notifications, the now
 * playing card - opens in the same room: the page asks the host for a taller surface while it is up (panel.height)
 * and gives it back when it closes. There is only ever one, and Escape or a click beside it closes it.
 *
 * Desktop mode (docs/DESKTOP-KWIN-NATIVE.md phase 1; app.tsx loaded state.ts for it): the launcher is the drawer's
 * own app list (drawer.tsx AppList / findApps). Meta and KWin's swipe-up reach it as "launcher.toggle" (powos-shell's
 * org.powos.Shell /Launcher toggle). Only powos-shell serves this page: the phone's Android shell never renders it.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { powos } from "../bridge.ts";
import type { App, DesktopWindow } from "../types.ts";
import { apps as allApps, menu } from "../state.ts";
import { AppMenu } from "./apps.tsx";
import { Dock } from "./home.tsx";
import { AppList, findApps } from "./drawer.tsx";
import { PANE_HEIGHT, type Pane, PanelPane, PanelStatus } from "./panelstatus.tsx";

// The status cluster is the phone's status-bar components (ui/statusicons.tsx, ui/chrome.tsx Mark): their stylesheet
// comes with them. Only this surface loads it; the phone's own pages already have it from shell/chrome.tsx.
const css = document.createElement("link");
css.rel = "stylesheet";
css.href = "./ui/chrome.css";
css.dataset.hot = "";
document.head.append(css);

/** The desktop-mode panel: PowOS's dock and drawer (only powos-shell's host is "powos"). */
const docked = powos.host === "powos";

/** This bar's screen, as the host named it in the URL (index.html?screen=DP-3); "" where it did not say. */
const ownScreen = new URLSearchParams(location.search).get("screen") ?? "";

/** How tall the surface grows for the app menu a long press opens over the bar. */
const MENU_HEIGHT = 420;

/** The bar itself (ui/panel.css .panel-bar, and powos-shell's exclusive zone), and the margin a pane keeps round it. */
const BAR = 48, ROOM_PAD = 12;

/**
 * The windows this bar shows: its own screen's. Needs both ends to know - the surface its screen (?screen=) and the
 * host each window's (DesktopWindow.screen, services.cpp's ScreenGeometry). Either one silent and the bar shows
 * every window, which is what a single monitor wants anyway.
 */
function onThisScreen(windows: DesktopWindow[]): DesktopWindow[] {
  if (!ownScreen || !windows.some((w) => w.screen)) return windows;
  return windows.filter((w) => !w.screen || w.screen === ownScreen);
}

/** The host's window list, kept current ("windows.changed" brings the whole list again). */
function useWindows(): DesktopWindow[] {
  const [windows, setWindows] = useState<DesktopWindow[]>([]);
  useEffect(() => {
    const off = powos.on("windows.changed", setWindows);
    powos.windows.list().then(setWindows, (e) => console.warn("windows.list", e));
    return off;
  }, []);
  return windows;
}

/**
 * What is open above the bar, and the room for it: the surface grows BEFORE the pane draws (so it is never clipped
 * for a frame) and gives the room back as it closes. Opening what is already open closes it, as a taskbar does.
 */
function usePane() {
  const [pane, setPane] = useState<Pane | null>(null);
  const now = useRef<Pane | null>(null);
  now.current = pane;
  const show = async (want: Pane | null) => {
    const next = want === now.current ? null : want;
    now.current = next;
    if (!next) {
      setPane(null);
      powos.panel.height(0).catch(() => {});
      return;
    }
    await powos.panel.height(PANE_HEIGHT[next]).catch(() => {});
    if (now.current === next) setPane(next);
  };
  // Meta / swipe-up (org.powos.Shell /Launcher toggle), and Escape on anything open.
  useEffect(() => powos.on("launcher.toggle", () => void show("apps")), []);
  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === "Escape" && now.current && void show(null);
    addEventListener("keydown", key);
    return () => removeEventListener("keydown", key);
  }, []);
  return [pane, show] as const;
}

/**
 * The app menu a long press on a dock icon opens (state.ts menu): the bar is 48 px tall, so the surface grows for it
 * the way a pane does, and shrinks again when it closes. Nothing else of the menu changes - it is the phone's.
 */
function useMenuRoom(paneOpen: boolean) {
  const open = menu.value != null;
  useEffect(() => {
    if (!open || paneOpen) return;
    powos.panel.height(MENU_HEIGHT).catch(() => {});
    return () => void powos.panel.height(0).catch(() => {});
  }, [open, paneOpen]);
  return open;
}

/**
 * The surface asked for the pane's largest size before it drew; once it has drawn, it is given back what the pane
 * does not use (three notifications do not need 560 px), and again whenever the pane's own content changes size.
 * The launcher is left alone: it fills the room it is given, so measuring it would chase itself.
 */
function useFit(pane: Pane | null, room: { current: HTMLDivElement | null }) {
  useLayoutEffect(() => {
    const el = room.current?.firstElementChild as HTMLElement | null;
    if (!pane || pane === "apps" || !el) return;
    const fit = () => powos.panel.height(Math.min(PANE_HEIGHT[pane], BAR + el.offsetHeight + ROOM_PAD)).catch(() => {});
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, [pane, room]);
}

export function Panel() {
  const windows = onThisScreen(useWindows());
  const [pane, show] = usePane();
  const menuOpen = useMenuRoom(pane != null);
  const room = useRef<HTMLDivElement>(null);
  useFit(pane, room);
  const close = () => void show(null);
  return (
    <div class={`panel${pane ? " open" : ""}${menuOpen ? " menu-open" : ""}`}>
      {/* The room above the bar is whatever is open; a click on what's left of it closes it. */}
      {pane && (
        <div class={`panel-room pane-${pane}`} ref={room} onPointerDown={(e) => e.target === e.currentTarget && close()}>
          {pane === "apps" ? <Launcher close={close} /> : <PanelPane pane={pane} />}
        </div>
      )}
      <div class="panel-bar">
        <StartButton open={pane === "apps"} toggle={() => void show("apps")} />
        {docked && (
          <div class="panel-dock">
            <Dock />
          </div>
        )}
        <div class="panel-tasks" role="list">
          {windows.map((w) => (
            <Task key={w.id} w={w} />
          ))}
        </div>
        <PanelStatus pane={pane} open={(p) => void show(p)} />
      </div>
      {/* The dock's long-press menu (home.tsx's cells set it): the phone's own menu, over the grown surface. */}
      {docked && <AppMenu />}
    </div>
  );
}

function StartButton({ open, toggle }: { open: boolean; toggle: () => void }) {
  return (
    <button class={`panel-start ${open ? "open" : ""}`} title="Applications" onClick={toggle}>
      <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
        <rect x="3" y="3" width="7" height="7" rx="1.5" />
        <rect x="14" y="3" width="7" height="7" rx="1.5" />
        <rect x="3" y="14" width="7" height="7" rx="1.5" />
        <rect x="14" y="14" width="7" height="7" rx="1.5" />
      </svg>
    </button>
  );
}

/** One window: a click activates it (or minimizes the active one), a middle click or the x closes it. */
function Task({ w }: { w: DesktopWindow }) {
  const click = () => (w.active && !w.minimized ? powos.windows.minimize(w.id) : powos.windows.activate(w.id));
  return (
    <button
      role="listitem"
      class={`panel-task${w.active ? " active" : ""}${w.minimized ? " minimized" : ""}`}
      title={w.title}
      onClick={click}
      onAuxClick={(e) => e.button === 1 && powos.windows.close(w.id)}
    >
      <span class="panel-task-icon">
        <img src={w.icon} alt="" width={24} height={24} draggable={false} />
        {w.android && <i class={`panel-task-android${w.onPhone ? " on-phone" : ""}`} title={w.onPhone ? "On the phone's screen" : "Android app"} />}
      </span>
      <span class="panel-task-title">{w.title || w.appName}</span>
      {!w.onPhone && (
        <span
          class="panel-task-close"
          role="button"
          aria-label={`Close ${w.title || w.appName}`}
          onClick={(e) => {
            e.stopPropagation();
            powos.windows.close(w.id);
          }}
        >
          ×
        </span>
      )}
    </button>
  );
}

/** The apps, searchable by name; Enter starts the first match, Escape closes. */
function Launcher({ close }: { close: () => void }) {
  const [apps, setApps] = useState<App[]>([]);
  const [query, setQuery] = useState("");
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const load = () => powos.apps.list().then(setApps, (e) => console.warn("apps.list", e));
    load();
    input.current?.focus();
    return powos.on("apps.changed", load);
  }, []);
  const shown = useMemo(() => {
    if (docked) return query.trim() ? findApps(query) : allApps.value;
    const q = query.trim().toLowerCase();
    return q ? apps.filter((a) => a.label.toLowerCase().includes(q)) : apps;
  }, [apps, query, docked && allApps.value]);
  const launch = (a: App) => {
    powos.apps.launch(a.key);
    close();
  };
  const search = (
    <input
      ref={input}
      class="panel-search"
      placeholder="Search apps"
      value={query}
      onInput={(e) => setQuery(e.currentTarget.value)}
      onKeyDown={(e) => e.key === "Enter" && shown[0] && launch(shown[0])}
    />
  );
  if (docked)
    return (
      <div class="panel-launcher panel-drawer" onKeyDown={(e) => e.key === "Escape" && close()}>
        {search}
        <div class="drawer" onClick={(e) => (e.target as Element).closest(".app") && close()}>
          <AppList found={query.trim() ? shown : null} />
        </div>
      </div>
    );
  return (
    <div class="panel-launcher" onKeyDown={(e) => e.key === "Escape" && close()}>
      {search}
      <div class="panel-apps">
        {shown.map((a) => (
          <button key={a.key} class="panel-app" title={a.label} onClick={() => launch(a)}>
            <img src={a.icon} alt="" width={40} height={40} draggable={false} loading="lazy" />
            <span>{a.label}</span>
          </button>
        ))}
      </div>
    </div>
  );
}
