/**
 * Home panels for the things a desktop has and a phone keeps in its status bar: the clock and date, the machine's
 * network and system icons, its power, what is playing, and the fleet. They are shell panels like "agents" and
 * "recents" (grid.tsx PanelFace), so they move, resize, stack and go in a folder like any other tile.
 *
 * NONE of them draws anything of its own. Each is a frame around the component the phone already has, given the room
 * a desktop tile has instead of a status bar's 24 px:
 *   clock   ui/time.ts useMinuteClock + the lock face's own .lock-time/.lock-date in the user's clock style
 *           (ui/lockstyle.ts clockVars), with ui/lockglance.tsx's alarm/event/weather chips under it;
 *   status  ui/statusicons.tsx useSystemStatus + SystemIcons + statusWords - the status bar's own icon set;
 *   power   ui/charge.ts chargeLine (the stock lock screen's charging words) and scrkit.tsx Segmented for the
 *           machine's power profiles (types.ts PowerProfiles, a desktop-only idea the phone has no tile for);
 *   media   ui/media.tsx MediaCard, the same card the control centre and the lock face draw;
 *   fleet   ui/units.tsx Units, whole - its own STDB subscription, its own host cards, its own empty line.
 * If one of them needs something at desktop size, the change belongs in that shared component, not here.
 *
 * Every one feature-detects (ui/hostcaps.ts) and says plainly when this host cannot answer yet: a tile that reads
 * "powos-shell does not report this yet" is honest, a tile that is blank is the complaint we started from.
 */
import { useEffect, useState } from "preact/hooks";
import { powos } from "../bridge.ts";
import type { Battery, HomeItem, PowerProfiles } from "../types.ts";
import { chargeLine } from "./charge.ts";
import { useHostCaps } from "./hostcaps.ts";
import { LockGlance } from "./lockglance.tsx";
import { clockVars, loadLockFace, lockFace } from "./lockstyle.ts";
import { askMedia, media, sessionsOf, MediaCard } from "./media.tsx";
import { Segmented } from "./scrkit.tsx";
import { statusWords, SystemIcons, useSystemStatus } from "./statusicons.tsx";
import { useMinuteClock } from "./time.ts";
import { Units } from "./units.tsx";

// Its own stylesheet, and the status bar's (chrome.tsx loads chrome.css on its own page; home never did, so
// SystemIcons drew nothing here). Appended the way ui/desktop.tsx appends its own, hot-reloaded like the rest.
for (const href of ["./ui/chrome.css", "./ui/deskpanels.css"]) {
  // Another surface's module may have appended the same sheet already (ui/appwindow.tsx and ui/panel.tsx both want
  // chrome.css): the desktop home loaded chrome.css TWICE, measured on the offscreen instance 2026-12-30.
  if (document.querySelector(`link[href="${href}"]`)) continue;
  const css = document.createElement("link");
  css.rel = "stylesheet";
  css.href = href;
  css.dataset.hot = "";
  document.head.append(css);
}

/** The panels this file draws, in the order the picker offers them. */
export const DESK_PANELS = ["clock", "status", "power", "media", "fleet"] as const;
export type DeskPanel = (typeof DESK_PANELS)[number];
export const isDeskPanel = (name?: string): name is DeskPanel => DESK_PANELS.includes(name as DeskPanel);

/** A tile with nothing to show yet, in words: which host call is missing, so it reads as pending, not broken. */
function Waiting({ title, why }: { title: string; why: string }) {
  return (
    <div class="tile desk-panel">
      <div class="desk-panel-head">{title}</div>
      <div class="desk-panel-wait muted">{why}</div>
    </div>
  );
}

const two = (n: number) => String(n).padStart(2, "0");
const dateWords = (d: Date) => d.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long" }).toLowerCase();

/** The clock: the lock face's own time and date, in the user's clock style, sized to the tile. */
function ClockPanel() {
  const now = useMinuteClock();
  useEffect(loadLockFace, []);
  return (
    <div class="tile desk-panel desk-clock">
      <div class="lock-time" style={clockVars(lockFace.value)}>
        {two(now.getHours())}:{two(now.getMinutes())}
      </div>
      <div class="lock-date">{dateWords(now)}</div>
      <LockGlance now={now} />
    </div>
  );
}

/** The status bar's icons at tile size: Wi-Fi, Bluetooth, do not disturb, the alarm - with their words under them. */
function StatusPanel() {
  const status = useSystemStatus();
  if (!status) return <Waiting title="Network" why="this host does not report its status yet (system.status)" />;
  const words = statusWords(status);
  return (
    <div class="tile desk-panel desk-status">
      <div class="desk-panel-head">Network</div>
      {/* .status-chrome is the status bar's own scope: every rule its icons need is written against it (ui/chrome.css). */}
      <div class="desk-status-icons status-chrome">
        <SystemIcons status={status} vpn={false} first={null} />
      </div>
      <div class="desk-panel-words muted">{words.length ? words.join(" · ") : "nothing on"}</div>
    </div>
  );
}

/** The battery line and the machine's power profiles, read once and kept by "battery.changed". */
function usePower() {
  const [battery, setBattery] = useState<Battery | null>(null);
  const [profiles, setProfiles] = useState<PowerProfiles | null>(null);
  useEffect(() => {
    powos.system.battery().then(setBattery, () => setBattery(null));
    powos.power?.profile().then(setProfiles, () => setProfiles(null));
    return powos.on("battery.changed", (b: Battery) => setBattery(b));
  }, []);
  return { battery, profiles, setProfiles };
}

/** The power profile row: the machine's own list, the one in force picked; a tap asks the daemon for another. */
function Profiles({ p, onPick }: { p: PowerProfiles; onPick: (next: PowerProfiles) => void }) {
  const at = p.profiles.indexOf(p.active ?? "");
  return (
    <>
      <Segmented options={p.profiles} picked={at} onPick={(i) => void powos.power?.setProfile(p.profiles[i]).then(onPick, () => {})} />
      {p.degraded && <div class="desk-panel-words muted">held back: {p.degraded}</div>}
    </>
  );
}

/** The battery as the lock screen words it (ui/charge.ts chargeLine): the level, and what the charger is doing. */
function BatteryLine({ b }: { b: Battery | null }) {
  const line = b && chargeLine(b);
  if (b?.level == null) return <div class="desk-panel-words muted">{line ?? "on mains"}</div>;
  return (
    <>
      <div class="desk-power-level">{b.level}%</div>
      {line ? <div class="desk-panel-words muted">{line}</div> : null}
    </>
  );
}

/** Power: how the battery stands (the lock screen's own words), and which power profile the machine runs. */
function PowerPanel() {
  const { battery, profiles, setProfiles } = usePower();
  if (!battery && !profiles) return <Waiting title="Power" why="this host does not report its power yet (system.battery)" />;
  return (
    <div class="tile desk-panel desk-power">
      <div class="desk-panel-head">Power</div>
      <BatteryLine b={battery} />
      {profiles?.profiles.length ? <Profiles p={profiles} onPick={setProfiles} /> : null}
    </div>
  );
}

/** What is playing: the control centre's own media card, one per session. */
function MediaPanel() {
  const caps = useHostCaps(["media"]);
  useEffect(askMedia, []);
  const sessions = sessionsOf(media.value, 3);
  if (!sessions.length) return <Waiting title="Media" why={caps && !caps.has("media") ? "this host has no media sessions yet (media.state)" : "nothing is playing"} />;
  return (
    <div class="tile desk-panel desk-media">
      {sessions.map((s) => (
        <MediaCard key={s.package ?? s.title} m={s} />
      ))}
    </div>
  );
}

/** The fleet: ui/units.tsx's own view, whole - host cards, their units, and its own "no host has published yet". */
function FleetPanel() {
  return (
    <div class="tile desk-panel desk-fleet">
      <Units shown />
    </div>
  );
}

/** A desktop panel's face, by name (grid.tsx PanelFace dispatches here). */
export function DeskPanelFace({ item }: { item: HomeItem }) {
  if (item.name === "clock") return <ClockPanel />;
  if (item.name === "status") return <StatusPanel />;
  if (item.name === "power") return <PowerPanel />;
  if (item.name === "media") return <MediaPanel />;
  return <FleetPanel />;
}

