/**
 * The PowOS bar's right end (ui/panel.tsx): what every desktop panel ends with - what is playing, how many
 * notifications wait, the system's own icons and the battery, the volume, and the clock. Each piece is the phone's,
 * not a desktop copy of it:
 *
 * - the system icons are ui/statusicons.tsx's [SystemIcons] / [NotificationIcons] over "system.status", the same
 *   components and the same CSS as the phone's status bar - the cluster is wrapped in .status-chrome so ui/chrome.css
 *   styles them here exactly as it does there (panel.tsx loads that stylesheet, as desktop.tsx loads its own);
 * - the charging mark is ui/chrome.tsx's [Mark];
 * - the control pane is ui/control.tsx's [Tile] and [Slider] over the same `quick` signal the control center and
 *   Quick Tools use (ui/quicktools.tsx composes them the same way for its small card);
 * - the notification pane is ui/notifications.tsx's [Card] over its own live list;
 * - the now playing pane is ui/media.tsx's [MediaCard] over its `media` signal.
 *
 * NOTHING here assumes a service exists. powos-shell answers "unsupported" for most of shell/types.ts today (the
 * desktop host implements ~17 methods), so each piece probes its own call once and renders nothing at all until the
 * answer comes: a bar on a host without notifications simply has no bell, never a dead button or a 0.
 */
import { useEffect, useState } from "preact/hooks";
import { powos } from "../bridge.ts";
import type { Battery } from "../types.ts";
import { Mark } from "./chrome.tsx";
import { Icon } from "./icons.tsx";
import { NotificationIcons, SystemIcons, statusWords, useSystemStatus } from "./statusicons.tsx";
import { quick, Slider, Tile } from "./control.tsx";
import { Card, notifList, unsnoozed } from "./notifications.tsx";
import { askMedia, media, MediaCard, sessionsOf } from "./media.tsx";
import { useMinuteClock } from "./time.ts";
import { Calendar } from "./panelcal.tsx";

/** What can be open above the bar. "apps" is the launcher (panel.tsx's own); the rest are this file's. */
export type Pane = "apps" | "calendar" | "control" | "notifications" | "media";

/** How tall the surface grows for each (CSS px, the 48 px bar included): panel.height asks the host for the room. */
export const PANE_HEIGHT: Record<Pane, number> = { apps: 520, calendar: 400, control: 560, notifications: 620, media: 280 };

/** Whether this host answers [probe] at all, asked once: a missing service leaves its piece of the cluster unrendered. */
function useServed(probe: () => Promise<unknown>): boolean {
  const [served, setServed] = useState(false);
  useEffect(() => {
    let live = true;
    probe().then(() => live && setServed(true), () => {});
    return () => {
      live = false;
    };
    // Asked once per mount: [probe] is one host call, and a host does not grow a method while the bar is up.
  }, []);
  return served;
}

/** The battery, where the host has one (a desktop box answers level null): "battery.changed" keeps it current. */
function useBattery(): Battery | null {
  const [battery, setBattery] = useState<Battery | null>(null);
  useEffect(() => {
    powos.system.battery().then(setBattery, () => {});
    return powos.on("battery.changed", setBattery);
  }, []);
  return battery;
}

type Open = (pane: Pane) => void;

/**
 * The cluster, in the order a desktop bar reads left to right: what is playing, the notification count, the system's
 * icons with the battery, the volume, then the clock. [pane] is what is open above the bar, so the button that opened
 * it can show as pressed.
 */
export function PanelStatus({ pane, open }: { pane: Pane | null; open: Open }) {
  return (
    <div class="status-chrome panel-status">
      <MediaChip pane={pane} open={open} />
      <NotifButton pane={pane} open={open} />
      <SystemButton pane={pane} open={open} />
      <ClockButton pane={pane} open={open} />
    </div>
  );
}

/** What is playing: the session's app icon and title, a click opens the card. Nothing playing (or no MPRIS): nothing. */
function MediaChip({ pane, open }: { pane: Pane | null; open: Open }) {
  const served = useServed(() => powos.media.state());
  useEffect(() => {
    if (served) askMedia();
  }, [served]);
  const m = sessionsOf(media.value, 1)[0];
  if (!served || !m) return null;
  return (
    <button type="button" class={`panel-chip${pane === "media" ? " on" : ""}`} title={`${m.title ?? ""}${m.artist ? ` - ${m.artist}` : ""}`} onClick={() => open("media")}>
      <Icon name={m.playing ? "play" : "pause"} />
      <span class="panel-chip-text">{m.title}</span>
    </button>
  );
}

/** The notification count. The host without notifications has no bell at all (powos-shell: "unsupported" today). */
function NotifButton({ pane, open }: { pane: Pane | null; open: Open }) {
  const served = useServed(() => powos.notifications.list());
  if (!served) return null;
  const items = unsnoozed(notifList.value.items);
  return (
    <button type="button" class={`panel-chip${pane === "notifications" ? " on" : ""}`} aria-label={`Notifications${items.length ? `, ${items.length} new` : ""}`} onClick={() => open("notifications")}>
      <Icon name={items.length ? "bellRingOutline" : "bellOutline"} />
      {items.length > 0 && <span class="panel-count">{items.length}</span>}
    </button>
  );
}

/** The volume, as the bar shows it: muted, or the level the quick settings last said. */
function Volume() {
  const v = quick.value.volume?.value ?? 0;
  return (
    <span class="panel-volume" title={`Volume ${Math.round(v * 100)}%`}>
      <Icon name={v > 0 ? "volumeHigh" : "volumeOff"} />
      <span>{Math.round(v * 100)}%</span>
    </span>
  );
}

/** The battery, where there is one: its level, with the charging bolt (ui/chrome.tsx's own Mark). */
function BatteryMark({ battery }: { battery: Battery | null }) {
  if (battery?.level == null) return null;
  return (
    <span class="status-battery" data-tone={battery.level <= 15 && !battery.charging ? "low" : undefined}>
      {battery.charging && <Mark kind="charging" />}
      <span>{battery.level}%</span>
    </span>
  );
}

/**
 * The system's own icons (the phone's SystemIcons, unchanged), the battery and the volume - one button, as the phone's
 * status bar is one button: it opens the control pane. With neither a status service nor quick settings there is
 * nothing to show and nothing to open, so the button is not rendered.
 */
function SystemButton({ pane, open }: { pane: Pane | null; open: Open }) {
  const status = useSystemStatus();
  const battery = useBattery();
  const qs = useServed(() => powos.qs.state());
  if (!status && !qs && battery?.level == null) return null;
  return (
    <button type="button" class={`status-indicators${pane === "control" ? " on" : ""}`} aria-label={["System controls", ...statusWords(status)].join(", ")} onClick={() => open("control")}>
      {status && <NotificationIcons status={status} />}
      {status && <SystemIcons status={status} vpn={false} first={null} />}
      <BatteryMark battery={battery} />
      {qs && <Volume />}
    </button>
  );
}

/** The clock at the bar's end, in the user's locale; a click opens the calendar. One timer: the shell's useMinuteClock. */
function ClockButton({ pane, open }: { pane: Pane | null; open: Open }) {
  const now = useMinuteClock();
  return (
    <button type="button" class={`panel-clock${pane === "calendar" ? " on" : ""}`} aria-label={now.toLocaleString()} onClick={() => open("calendar")}>
      <time dateTime={now.toISOString()}>{now.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</time>
      <span class="panel-date">{now.toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" })}</span>
    </button>
  );
}

/** What a cluster button opened, above the bar. The launcher ("apps") is panel.tsx's own. */
export function PanelPane({ pane }: { pane: Pane }) {
  if (pane === "calendar") return <div class="panel-pop panel-pop-calendar"><Calendar /></div>;
  if (pane === "control") return <QuickPane />;
  if (pane === "notifications") return <NotifPane />;
  if (pane === "media") return <MediaPane />;
  return null;
}

/** The quick settings: the phone's own tiles and sliders (control.tsx), the way Quick Tools shows them in a card. */
function QuickPane() {
  const q = quick.value;
  useEffect(() => {
    powos.qs.listening(true).catch(() => {});
    return () => void powos.qs.listening(false).catch(() => {});
  }, []);
  const v = q.volume ?? { value: 0.5, ringer: 2 };
  const b = q.brightness ?? { value: 0.5, auto: false };
  return (
    <div class="panel-pop panel-pop-control">
      <div class="cc-grid panel-tiles">
        {(q.tiles ?? []).slice(0, 8).map((t) => (
          <Tile key={t.id} t={t} />
        ))}
      </div>
      <div class="panel-sliders">
        <Slider name="volume" value={v.value} label="volume" icon={v.value > 0 ? "volumeHigh" : "volumeOff"} />
        <Slider name="brightness" value={b.value} label="brightness" icon="brightness6" />
      </div>
      {sessionsOf(media.value, 1).map((m) => (
        <MediaCard key={m.package ?? "media"} m={m} />
      ))}
    </div>
  );
}

/** The notifications: the phone's own cards, newest first. */
function NotifPane() {
  const items = unsnoozed(notifList.value.items);
  if (!items.length) return <div class="panel-pop panel-pop-empty">Nothing new</div>;
  return (
    <div class="panel-pop panel-pop-notifs">
      {items.map((n) => (
        <Card key={n.key} n={n} small />
      ))}
    </div>
  );
}

/** Now playing: the phone's own card (its transport, its progress line, its output picker). */
function MediaPane() {
  const sessions = sessionsOf(media.value, 2);
  if (!sessions.length) return <div class="panel-pop panel-pop-empty">Nothing playing</div>;
  return (
    <div class="panel-pop panel-pop-media">
      {sessions.map((m) => (
        <MediaCard key={m.package ?? "media"} m={m} />
      ))}
    </div>
  );
}
