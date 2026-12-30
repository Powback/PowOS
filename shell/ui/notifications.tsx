/**
 * The launcher's own notification panel: a swipe down on home brings it down under the finger (gesture.ts, as the
 * drawer comes up), in the theme's colors. A tap opens a notification; a card slid sideways is dismissed; "clear all"
 * clears what can be. A card's buttons are its notification's actions, a reply typed in place for one that takes it
 * (an agent's mail: Reply, Mark read). "controls" turns it into the control center (control.tsx). Its openness is --q
 * (data-q).
 */
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { effect, signal } from "@preact/signals";
import { powos } from "../bridge.ts";
import { notif, panel, separatePanels } from "../state.ts";
import { alignOf, wideShade } from "./align.ts";
import { useAnchoredOpen } from "./shadeanchor.ts";
import { ControlCenter } from "./control.tsx";
import { PrivacyRow } from "./privacy.tsx";
import { Icon } from "./icons.tsx";
import { tick } from "./haptics.ts";
import { animateLayout, closeGap, foldAway } from "./notifmotion.ts";
import { useNotifKeys } from "./notifkeys.ts";
import { followNotif, notifOpen, notifShown } from "./gesture.ts";
import { ago } from "./time.ts";
import { clearHeld, digestLine, digestTitle, focusOn, releaseDigest, splitHeld, trackListed } from "./focus.ts";
import type { NotificationList, PhoneNotification } from "../types.ts";

/**
 * The desktop host (powos-shell): the SAME panel and the same cards as the phone's, laid out as a column in a screen
 * corner and driven by a mouse and a keyboard instead of a thumb - notifications.css's ".desk" rules and ui/notifkeys.ts.
 * Nothing below branches on it except the layout mode (one column, never the unfolded two) and the mouse's own
 * affordances (a right-click menu, a hover x): the cards, the grouping, the actions, the reply and the snooze are the
 * phone's, unchanged.
 */
export const deskShade = powos.host === "powos";
/**
 * The host serves notifications.* at all. The phone always has them; a desktop host older than the notification
 * watcher (sources/powos-shell/src/notifications.cpp) rejects notifications.list, and then the desktop's shade is not
 * drawn at all - an empty panel floating over the wallpaper is worse than no panel.
 */
export const notifSupported = signal(!deskShade);

const list = signal<NotificationList>({ available: true, items: [] });
// A focus ending keeps what it held by key (focus.ts ended).
trackListed(() => list.value.items);
/** The list, read by the meter recording's snapshot (perfrec.ts). */
export { list as notifList };

/** Unfolded: two columns (ui/align.ts, where the theme's alignment reads it too). */
export { wideShade };

/**
 * Opening (pulled down from shut, until it's settled open): the cards ride on the sheet's bottom edge (shell.css
 * .notif-panel.riding). Closing - or a pull that started from open - they stay at their open place and go up with the
 * sheet. Decided per pull, so a pull that turns back keeps one rule all the way (no jump).
 */
const riding = signal(false);
let lastShown = 0;
let settleTimer = 0;
effect(() => {
  const q = notifShown();
  clearTimeout(settleTimer);
  if (lastShown === 0 && q > 0) riding.value = true;
  // Let go: --q eases the rest of the way (shell.css [data-q], 280 ms) - the ride ends once it's there.
  if (q >= 1 || q === 0) settleTimer = window.setTimeout(() => (riding.value = false), 320);
  lastShown = q;
});

/** The card whose reply field is open, and which of its actions takes the text (the shade's banner opens one too). */
export const replying = signal<{ key: string; index: number } | null>(null);

/** A card's (or the banner's) buttons: a touch on them is theirs, not the card's tap or slide. */
export function Actions({ n, onDone, onOpen }: { n: PhoneNotification; onDone?: (reply: boolean) => void; onOpen?: () => void }) {
  if (!n.actions?.length && !onOpen) return null;
  return (
    <div class="notif-buttons" onPointerDown={(e) => e.stopPropagation()}>
      {onOpen && (
        <button
          type="button"
          class="notif-open"
          onClick={(e) => {
            e.stopPropagation();
            onOpen();
          }}
        >
          Open
        </button>
      )}
      {(n.actions ?? []).map((a, i) => (
        <button
          type="button"
          key={i}
          onClick={(e) => {
            e.stopPropagation();
            if (a.input) replying.value = { key: n.key, index: i };
            else powos.notifications.action(n.key, i).catch((err) => console.warn("[notifications] action", err));
            onDone?.(a.input);
          }}
        >
          {a.title}
        </button>
      ))}
    </div>
  );
}

/** Opens [n]'s app (its tap action) and shuts the shade: only ever explicit - its icon, or an expanded card's Open. */
function openNotif(n: PhoneNotification) {
  powos.notifications.open(n.key);
  notif.value = false;
}

/**
 * The cards tapped open (the user, 11-01 17:03: "I should be able to tap them to expand them and see them"): a tap on
 * a card's body expands it in place - its whole text, its big picture, an Open button beside its actions - and a tap
 * again folds it; the body never opens the app (Android's expand-then-open). Shut, the shade starts folded next time.
 */
const openCards = signal<Set<string>>(new Set());
effect(() => {
  if (!notif.value && openCards.peek().size) openCards.value = new Set();
});
const toggleCard = (key: string) => {
  const s = new Set(openCards.value);
  if (s.has(key)) s.delete(key);
  else s.add(key);
  // Grown open (or folded) on the spring (notifmotion.ts), never in one frame.
  animateLayout(() => (openCards.value = s));
};

/**
 * A card tapped on the lock face (the user, 11-29: "cant click notifications on the lockscreen to open them"): as stock's
 * and iOS's, the tap asks for the unlock (the keyguard's PIN pad / fingerprint / face) and then runs the card's tap
 * action (lock.openNotif: KeyguardManager.requestDismissKeyguard, then its PendingIntent - sent from behind the keyguard
 * it started nothing the user saw). Its expand is the chevron (a long press stays Snooze). [lockOpening] is the card
 * asked for: pressed at once, the face's hint "unlock to open" (lock.tsx), until the face shows again or a moment passes
 * (the PIN pad backed out of).
 */
export const lockOpening = signal<string | null>(null);
let lockOpeningTimer = 0;
/** A card on the face can be opened: it has a tap action (an older host doesn't say: assumed it has). */
const lockOpens = (n: PhoneNotification) => n.tappable !== false;
export function openLocked(n: PhoneNotification) {
  lockOpening.value = n.key;
  clearTimeout(lockOpeningTimer);
  lockOpeningTimer = window.setTimeout(() => lockOpening.value === n.key && (lockOpening.value = null), 4000);
  // An older APK has no lock.openNotif: the unlock alone (the app from there is the user's).
  powos.lock.openNotif(n.key).catch(() => powos.lock.unlock());
}

/**
 * Snooze, as stock's (board task snooze-a-notification): a card slid part way shows a clock beside it, or a long press
 * opens the choices - 15 min, 1 h, 2 h, tomorrow morning - in the shade and on the lock face. Android takes it out and
 * posts it again then (notifications.snooze, NotificationListenerService.snoozeNotification). Optimistic: the card
 * leaves at once ([snoozing] hides it); refused, it comes back.
 */
export const snoozing = signal<ReadonlySet<string>>(new Set());
/** The card showing its Snooze choices; the card slid part way, its clock showing (side: -1 left, 1 right). */
export const snoozeMenu = signal<string | null>(null);
const snoozePeek = signal<{ key: string; side: number } | null>(null);
/** Snoozed and gone from the host's list, or refused: [key] shown again (each change on the spring). */
const unhide = (key: string) => snoozing.value.has(key) && animateLayout(() => (snoozing.value = new Set([...snoozing.value].filter((k) => k !== key))));
/** [items] without the ones being snoozed. */
export const unsnoozed = <T extends { key: string }>(items: T[], hidden: ReadonlySet<string> = snoozing.value) =>
  hidden.size ? items.filter((n) => !hidden.has(n.key)) : items;
/** Offered for a card the user could clear (stock: none for an ongoing one), and only by a host that takes it. */
export const canSnooze = (n: PhoneNotification) => n.clearable && list.value.snooze === true;
effect(() => {
  if (!notif.value) snoozePeek.value = snoozeMenu.value = null;
});

/** Tomorrow at 8:00 (local), from [now]: the "tomorrow morning" choice, in ms. */
export function untilTomorrowMorning(now = new Date()): number {
  const at = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 8, 0, 0, 0);
  return at.getTime() - now.getTime();
}
export const SNOOZE_CHOICES: { label: string; ms: () => number }[] = [
  { label: "15 min", ms: () => 15 * 60_000 },
  { label: "1 h", ms: () => 60 * 60_000 },
  { label: "2 h", ms: () => 2 * 60 * 60_000 },
  { label: "Tomorrow", ms: () => untilTomorrowMorning() },
];

export function snooze(n: PhoneNotification, ms: number) {
  snoozeMenu.value = snoozePeek.value = null;
  animateLayout(() => (snoozing.value = new Set(snoozing.value).add(n.key)));
  powos.notifications.snooze(n.key, ms).then(
    // Kept hidden until the host's list has let it go (no flash back in between); then shown again when it returns.
    () => setTimeout(() => unhide(n.key), 4000),
    (err) => {
      console.warn("[notifications] snooze", err);
      unhide(n.key);
    },
  );
}
powos.on("notifications.changed", (l: NotificationList) => {
  for (const k of snoozing.peek()) if (!l.items.some((n) => n.key === k)) unhide(k);
});

/** A card's Snooze choices (in place of its actions while open); a touch on them is theirs. */
function SnoozeMenu({ n }: { n: PhoneNotification }) {
  return (
    <div class="notif-buttons notif-snooze" role="menu" aria-label="Snooze" onPointerDown={(e) => e.stopPropagation()}>
      <Icon name="clockOutline" size={16} />
      {SNOOZE_CHOICES.map((c) => (
        <button type="button" role="menuitem" key={c.label} onClick={(e) => (e.stopPropagation(), snooze(n, c.ms()))}>
          {c.label}
        </button>
      ))}
      <button type="button" class="notif-snooze-cancel" aria-label="cancel" onClick={(e) => (e.stopPropagation(), (snoozeMenu.value = null))}>
        <Icon name="close" size={16} />
      </button>
    </div>
  );
}

/** The reply typed in place: sent into the notification's action as its inline reply. */
function Reply({ n, index }: { n: PhoneNotification; index: number }) {
  const [text, setText] = useState("");
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    // The shade's window takes focus a moment after it's pulled (or the banner expanded): then the keyboard.
    const t = window.setTimeout(() => {
      input.current?.focus();
      powos.keyboard.show();
    }, 150);
    return () => clearTimeout(t);
  }, []);
  const send = () => {
    const t = text.trim();
    if (!t) return;
    powos.notifications.action(n.key, index, t).catch((err) => console.warn("[notifications] reply", err));
    replying.value = null;
  };
  return (
    <form
      class="notif-reply"
      onPointerDown={(e) => e.stopPropagation()}
      onSubmit={(e) => {
        e.preventDefault();
        send();
      }}
    >
      <input
        ref={input}
        value={text}
        placeholder={n.actions?.[index]?.title ?? "Reply"}
        onInput={(e) => setText((e.target as HTMLInputElement).value)}
        enterKeyHint="send"
      />
      <button type="submit" aria-label="send" disabled={!text.trim()}>
        ↑
      </button>
    </form>
  );
}
// A new list: what arrived slides in at its place, what left closes up (notifmotion.ts). A host that pushes one
// clearly serves notifications.* (an older desktop host never does: notifSupported).
powos.on("notifications.changed", (l: NotificationList) => {
  notifSupported.value = true;
  animateLayout(() => (list.value = l));
});
// A host without notifications yet (a powos-shell older than src/notifications.cpp) rejects: an empty list, not an
// uncaught error - and on the desktop, no shade surface at all (notifSupported).
powos.notifications.list().then((l) => {
  notifSupported.value = true;
  list.value = l;
}, () => {});

/** Slid this far sideways (of its width), or flicked, a card is dismissed. */
const DISMISS = 0.35;
const FLICK = 0.6;
const SLOP = 10;
/** Slid part way (over 60% of this), let go, a snoozable card rests this far out with its clock beside it. */
const PEEK_PX = 64;
/** Held this long still: the Snooze choices. */
const LONG_MS = 500;

/** PowOS's own: the sender is the group's name already ("PowOS · coder") - not again as its title. */
function titleIsName(n: PhoneNotification, name?: string): boolean {
  const t = n.title.trim().toLowerCase();
  return !!name && (name.toLowerCase().endsWith(`· ${t}`) || (name === UPDATES && t === "deploy"));
}

interface CardProps {
  n: PhoneNotification;
  /** Its head's name (a group's, "PowOS · updates") and the count of the others under it. */
  name?: string;
  more?: number;
  class?: string;
  /** One of the singles: its app's small icon beside its name (SmallIcon). */
  small?: boolean;
  /**
   * On the lock face (lock.tsx): the same card, but nothing that acts for a locked phone - no icon that opens the app,
   * no actions, no reply, no slide to dismiss; a tap opens it behind the unlock (openLocked), its chevron expands it.
   */
  locked?: boolean;
}

type Drag = { x: number; y: number; t: number; dx: number; base: number; sideways: boolean | null; long: boolean; timer: number; at: number };

/** Held still for [LONG_MS] (a snoozable card): its Snooze choices, and the finger's lift does nothing more. */
function holdForMenu(n: PhoneNotification, d: Drag) {
  if (!canSnooze(n)) return;
  d.timer = window.setTimeout(() => {
    d.long = true;
    snoozePeek.value = null;
    snoozeMenu.value = n.key;
    tick();
  }, LONG_MS);
}

/** The finger moved: past [SLOP], sideways (a card that can go or snooze, not [locked]) it slides the card. */
function dragCard(card: HTMLElement, d: Drag, e: PointerEvent, slides: boolean) {
  const dx = e.clientX - d.x;
  if (d.sideways == null && Math.hypot(dx, e.clientY - d.y) > SLOP) {
    clearTimeout(d.timer);
    d.sideways = Math.abs(dx) > Math.abs(e.clientY - d.y) && slides;
    if (d.sideways) card.setPointerCapture(e.pointerId);
  }
  if (!d.sideways) return;
  d.dx = dx;
  const x = d.base + dx;
  card.style.transform = `translateX(${x}px)`;
  card.style.opacity = String(1 - Math.min(1, Math.max(0, Math.abs(x) - PEEK_PX) / card.clientWidth));
}

/** Where a card goes back to: in place, out by [PEEK_PX] (its clock showing) or out of sight ([gone]). */
function settleCard(card: HTMLElement | null, dx: number, gone = dx !== 0) {
  if (!card) return;
  card.style.transition = "transform var(--spring-fast-ms) var(--spring-fast), opacity var(--spring-fast-ms) var(--spring-fast)";
  card.style.transform = dx ? `translateX(${dx}px)` : "";
  card.style.opacity = gone ? "0" : "";
}

/** [n]'s card [el] out of the list: slid away, then its gap closed on the spring (the slide's end, and the x's). */
function dismissCard(el: HTMLElement | null, n: PhoneNotification, dir = 1) {
  if (!el) return;
  snoozePeek.value = null;
  settleCard(el, dir * el.clientWidth);
  // Slid out, then its gap closes on the spring before it's dismissed (the cards around it move into its place).
  setTimeout(() => closeGap(el, () => powos.notifications.dismiss(n.key)), 180);
}

/**
 * A right-click on a card (notifications.css .desk; a mouse has no long press, which is the phone's way to the Snooze
 * choices). Only ever the choices - never the WebView's own menu over the shade - and only where the host takes a
 * snooze at all (list.snooze; Plasma's server has none, so on this desktop the hover x and the card's own tap are the
 * mouse's whole vocabulary until the host grows one).
 */
function cardMenu(n: PhoneNotification, e: MouseEvent) {
  if (!canSnooze(n)) return;
  e.preventDefault();
  if (deskShade) snoozeMenu.value = n.key;
}

/** The mouse's dismiss: an x in the card's corner while the pointer is on it - a thumb slides the card away instead. */
function DismissX({ n, card }: { n: PhoneNotification; card: { current: HTMLDivElement | null } }) {
  return (
    <button
      type="button"
      class="notif-x"
      aria-label="dismiss"
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => (e.stopPropagation(), dismissCard(card.current, n))}
    >
      <Icon name="close" size={14} />
    </button>
  );
}

/** This card slid part way (its side, 0: not); another card slid, the shade shut or a choice made, it goes back. */
function usePeek(n: PhoneNotification, el: { current: HTMLDivElement | null }, dragging: () => boolean) {
  const peeked = snoozePeek.value?.key === n.key ? snoozePeek.value.side : 0;
  const was = useRef(0);
  useLayoutEffect(() => {
    if (was.current && !peeked && !dragging()) settleCard(el.current, 0);
    was.current = peeked;
  }, [peeked]);
  return peeked;
}

/**
 * A tap on a lock-face card, held [ms]: held still past [LONG_MS] (no Snooze for it) it was a long press - nothing
 * (stock's; the input's clock); with a tap action it opens behind the unlock (lockOpening; its chevron expands it);
 * nothing to open, it expands.
 */
function tapLocked(n: PhoneNotification, card: HTMLElement, ms: number) {
  if (ms >= LONG_MS) return;
  if (!lockOpens(n)) return toggleCard(n.key);
  // Pressed on the spring (the touch's own "none" off).
  card.style.transition = "";
  openLocked(n);
}

/**
 * A card's touch: slid sideways (a clearable one, never [locked]) it's dismissed - or, let go part way, it rests out with
 * its Snooze clock beside it; held still, its Snooze choices; a tap toggles it expanded (or puts a slid one back).
 */
function useCardGesture(n: PhoneNotification, locked = false) {
  const el = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag | null>(null);
  const peeked = usePeek(n, el, () => drag.current != null);
  const release = (d: Drag) => {
    const w = el.current!.clientWidth;
    const x = d.base + d.dx;
    const v = d.dx / Math.max(1, performance.now() - d.t);
    if (n.clearable && (Math.abs(x) > w * DISMISS || Math.abs(v) > FLICK)) return dismissCard(el.current, n, Math.sign(x));
    const side = canSnooze(n) && Math.abs(x) >= PEEK_PX * 0.6 ? Math.sign(x) : 0;
    settleCard(el.current, side * PEEK_PX, false);
    if (side || peeked) snoozePeek.value = side ? { key: n.key, side } : null;
  };
  const handlers = {
    onPointerDown: (e: PointerEvent) => {
      drag.current = { x: e.clientX, y: e.clientY, t: performance.now(), dx: 0, base: peeked * PEEK_PX, sideways: null, long: false, timer: 0, at: e.timeStamp };
      holdForMenu(n, drag.current);
      el.current!.style.transition = "none";
    },
    onPointerMove: (e: PointerEvent) => {
      const d = drag.current;
      if (d && !d.long) dragCard(el.current!, d, e, (n.clearable || canSnooze(n)) && !locked);
    },
    onPointerUp: (e: PointerEvent) => {
      const d = drag.current;
      drag.current = null;
      if (!d) return;
      clearTimeout(d.timer);
      if (d.long) return;
      if (d.sideways) release(d);
      else if (d.sideways == null && Math.hypot(e.clientX - d.x, e.clientY - d.y) <= SLOP) {
        if (peeked) snoozePeek.value = null;
        else if (locked) tapLocked(n, el.current!, e.timeStamp - d.at);
        else toggleCard(n.key);
      }
    },
    onPointerCancel: () => {
      clearTimeout(drag.current?.timer);
      drag.current = null;
      settleCard(el.current, peeked * PEEK_PX, false);
    },
    // A long press is the Snooze choices, never the WebView's own menu; a right-click is the mouse's way to them.
    onContextMenu: (e: MouseEvent) => cardMenu(n, e),
  };
  return { el, handlers, peeked };
}

/**
 * A single's icon (the user, 11-01: "There is no icon for these notifications" - System UI, Google Play services,
 * Android System have no drawer icon): the notification's small icon (the host's URL; a monochrome glyph, so a mask
 * in its app's color), else [fallback] (the app's icon). A tap opens the app, as the icon does on any card.
 */
export function SmallIcon({ n, fallback }: { n: GroupedNotification; fallback: string | null }) {
  const on = {
    onPointerDown: (e: PointerEvent) => e.stopPropagation(),
    onClick: (e: MouseEvent) => (e.stopPropagation(), openNotif(n)),
  };
  return <NotifGlyph n={n} fallback={fallback} role="button" aria-label="open" {...on} />;
}

/** The icon itself, SmallIcon's without its tap: the lock face's cards (lock.tsx), where the face's swipe is the gesture. */
export function NotifGlyph({ n, fallback, ...attrs }: { n: GroupedNotification; fallback: string | null } & preact.JSX.HTMLAttributes<HTMLElement>) {
  if (!n.smallIcon) return fallback ? <img class="notif-icon" src={fallback} alt="" {...(attrs as preact.JSX.HTMLAttributes<HTMLImageElement>)} /> : null;
  const mask = `url("${n.smallIcon}") center / contain no-repeat`;
  const style = { ...(n.color ? { "--tint": n.color } : {}), mask, WebkitMask: mask } as preact.JSX.CSSProperties;
  return <span class="notif-icon notif-small" style={style} {...(attrs as preact.JSX.HTMLAttributes<HTMLSpanElement>)} />;
}

export function Card({ n, name, more = 0, class: cls = "", small = false, locked = false }: CardProps) {
  const { el, handlers, peeked } = useCardGesture(n, locked);
  const open = openCards.value.has(n.key);
  const icon = notifIconSrc(n);
  const picture = (n as GroupedNotification).picture;
  return (
    <div ref={el} class={`notif tile ${cls}${open ? " expanded" : ""}${locked ? opening(n) : ""}`} data-key={n.key} aria-expanded={open} {...handlers}>
      <div class="notif-head">
        {/* PowOS's own (its app isn't in the drawer, no icon from the host): PowOS's mark; another without one: none. */}
        {/* The icon opens the app (a tap on the body only expands it). */}
        {locked ? (
          // Locked: the icon itself, no tap (opening the app is behind the unlock).
          small ? <NotifGlyph n={n} fallback={icon} /> : icon && <img class="notif-icon" src={icon} alt="" />
        ) : small ? (
          <SmallIcon n={n} fallback={icon} />
        ) : icon && (
          <img
            class="notif-icon"
            src={icon}
            alt=""
            role="button"
            aria-label="open"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              openNotif(n);
            }}
          />
        )}
        <span class="notif-app">{name ?? n.app}</span>
        {more > 0 && <span class="notif-more">+{more}</span>}
        <span class="notif-time muted">{ago(n.time)}</span>
        {locked && <ExpandChevron n={n} open={open} />}
        {deskShade && !locked && n.clearable && <DismissX n={n} card={el} />}
      </div>
      {/* PowOS's own: the sender is the group's name already ("PowOS · coder") - not again as its title. */}
      {n.title && !titleIsName(n, name) && <div class="notif-title">{n.title}</div>}
      {n.text && <div class={`notif-text${n.text.includes("\n") ? " lines" : ""}`}>{n.text}</div>}
      {/* Drawn (and loaded) while folded, hidden: opened, it is already decoded and its height known, so animateLayout
          grows the card to it and it fades in (notifications.css) - mounted on open it was 0 tall until it loaded, then
          popped in (§6). */}
      {picture && <img class="notif-picture" src={picture} alt="" />}
      <CardFoot n={n} peeked={peeked} locked={locked} open={open} />
      {!locked && replying.value?.key === n.key && <Reply n={n} index={replying.value.index} />}
    </div>
  );
}

/** A lock-face card's class while it waits on the unlock (lockOpening). */
const opening = (n: PhoneNotification) => (lockOpening.value === n.key ? " opening" : "");

/** Locked, a tap on the card opens it (behind the unlock): expanding is this chevron's (stock's). Nothing to open: none. */
function ExpandChevron({ n, open }: { n: PhoneNotification; open: boolean }) {
  if (!lockOpens(n)) return null;
  return (
    <button
      type="button"
      class="notif-expand"
      aria-label={open ? "collapse" : "expand"}
      aria-expanded={open}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => (e.stopPropagation(), toggleCard(n.key))}
    >
      <Icon name={open ? "chevronUp" : "chevronDown"} size={18} />
    </button>
  );
}

/**
 * A card's foot: its actions (an expanded one's Open first), or its Snooze choices while they're open; slid part way, the
 * clock in the room it left (notifications.css), a tap on it the choices.
 */
function CardFoot({ n, peeked, locked, open }: { n: PhoneNotification; peeked: number; locked: boolean; open: boolean }) {
  const peek = peeked !== 0 && (
    <button
      type="button"
      class={`notif-snooze-peek ${peeked > 0 ? "left" : "right"}`}
      aria-label="snooze"
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => (e.stopPropagation(), (snoozePeek.value = null), (snoozeMenu.value = n.key))}
    >
      <Icon name="clockOutline" size={22} />
    </button>
  );
  if (snoozeMenu.value === n.key) return <SnoozeMenu n={n} />;
  return (
    <>
      {peek}
      {!locked && <Actions n={n} onOpen={open ? () => openNotif(n) : undefined} />}
    </>
  );
}

/**
 * What grouping reads besides the basics (types.ts PhoneNotification has them; spelled out here too, so this file
 * type-checks against an installed APK's older types.ts).
 */
export type GroupedNotification = PhoneNotification & {
  pkg?: string;
  group?: string | null;
  conversation?: boolean;
  /** Its big picture (BigPictureStyle), shown when the card is expanded - a host that sends none: none. */
  picture?: string | null;
  /** Its small icon's URL (the status bar's glyph, a mask), and its app's tint for it (null: none set). */
  smallIcon?: string | null;
  color?: string | null;
};

/** PowOS's deploy notes, one group. */
const UPDATES = "PowOS · updates";
/** PowOS's own notifications (the app's agent mail and deploy notes): grouped by who sent them, not as one app. */
const POWOS = new Set(["com.powos.app", "PowOS AI", "PowOS"]);
/** A notification's icon: the host's app icon, PowOS's mark for its own (no drawer icon), else none. The lock uses it too. */
export function notifIconSrc(n: { icon?: string | null; app: string; pkg?: string }): string | null {
  return n.icon || (POWOS.has(n.pkg ?? "") || POWOS.has(n.app) ? "./icons/powos.svg" : null);
}

export interface Group {
  id: string;
  name: string;
  items: PhoneNotification[];
}

/**
 * The list as the panel shows it: conversations each on their own at the top (newest first); then the singles - every
 * app with just one notification, one compact list newest first, no head of their own (the user, 11-01 17:04: "If
 * there's just one notification for something, group those together at the top: the single notifications first");
 * then one group per app with several - Android's group key when it has one (its bundle), PowOS's own per sender
 * (deploy notes: "PowOS · updates") - the groups by their newest.
 */
export function grouped(items: GroupedNotification[]): { convos: Group[]; singles: Group[]; groups: Group[] } {
  const own = (n: GroupedNotification) => POWOS.has(n.pkg ?? "") || POWOS.has(n.app);
  const convos = items.filter((n) => n.conversation && !own(n)).sort((a, b) => b.time - a.time);
  const map = new Map<string, Group>();
  for (const n of items) {
    if (n.conversation && !own(n)) continue;
    let id: string;
    let name = n.app;
    if (own(n)) {
      const from = n.title.trim().toLowerCase();
      id = `powos:${from}`;
      name = from === "deploy" ? UPDATES : `PowOS · ${n.title}`;
    } else id = n.group ? `g:${n.pkg ?? n.app}:${n.group}` : `a:${n.pkg ?? n.app}`;
    const g = map.get(id) ?? { id, name, items: [] };
    g.items.push(n);
    map.set(id, g);
  }
  const groups = [...map.values()];
  for (const g of groups) g.items.sort((a, b) => b.time - a.time);
  groups.sort((a, b) => b.items[0].time - a.items[0].time);
  return {
    convos: convos.map((n) => ({ id: `c:${n.key}`, name: n.app, items: [n] })),
    singles: groups.filter((g) => g.items.length === 1),
    groups: groups.filter((g) => g.items.length > 1),
  };
}

/**
 * The cards as the cascade's rows from --i [from]: the conversations each a row, the singles one row (a compact list of
 * full cards, each with its app's icon and name), then each group a row. Bottom-aligned the list flips (shell.css), so
 * the singles sit nearest the thumb, newest lowest.
 */
function rows(items: GroupedNotification[], from: number) {
  const { convos, singles, groups } = grouped(items);
  const row = (key: string, i: number, body: preact.ComponentChildren) => (
    <div key={key} class="cascade" data-q ref={followNotif} style={{ "--i": from + i }}>
      {body}
    </div>
  );
  const one = (g: Group) => <Card key={g.id} n={g.items[0]} name={g.name !== g.items[0].app ? g.name : undefined} small />;
  return [
    ...convos.map((g, i) => row(g.id, i, <Stack g={g} />)),
    ...(singles.length ? [row("singles", convos.length, <div class="notif-singles">{singles.map(one)}</div>)] : []),
    ...groups.map((g, i) => row(g.id, convos.length + (singles.length ? 1 : 0) + i, <Stack g={g} />)),
  ];
}

/**
 * The groups tapped open: at rest every group shows at most three cards (then "+N more"), so every app fits on the
 * screen at once - folded or unfolded, whatever the
 * control center shows (the user, 2026-10-30: "Maybe group to notification sold that I can see all the types at once
 * ... Max 3 in one In one stack"; unfolded, ccExpanded opened every stack and PowOS's ten deploy cards pushed every other app off).
 * A tap on a group's "+N more" opens that one only; a tap on its head folds it again. Shut, the shade starts folded next time.
 */
const expanded = signal<Set<string>>(new Set());
effect(() => {
  if (!notif.value && expanded.peek().size) expanded.value = new Set();
});
/** [id]'s group unfolded on the spring, or folded: its rest ([stack]'s) fades out and shrinks first (notifmotion.ts). */
const toggle = (id: string, stack?: Element | null) => {
  const s = new Set(expanded.value);
  const set = () => animateLayout(() => (expanded.value = s));
  if (!s.has(id)) return s.add(id), set();
  s.delete(id);
  foldAway(stack?.querySelector<HTMLElement>(":scope > .notif-rest"), set);
};

/** Every card and group folded, at once: the lock face shown again starts folded (lock.tsx), as a shut shade does. */
export function foldAll() {
  if (openCards.peek().size) openCards.value = new Set();
  if (expanded.peek().size) expanded.value = new Set();
}

/**
 * One group: a single notification is its card. More than one: its head (the group's name, its count) then up to three
 * of its cards in full, one after another - each readable, with its own actions, dismissal and reply (the user, 11-01
 * 16:39: "no, just show like 3 cards and then an 'x more' hint") - and past three a "+N more" line: a tap unfolds the
 * rest of that group in place (grown on the spring, its cards fading in: notifmotion.ts), its head folds it again. Every
 * group shows at once. Bottom-aligned the order flips (notifications.css): the newest nearest the thumb, "+N more"
 * on the far side.
 */
const SHOWN = 3;
/** A group's head: its icon, name and count; with more than three, the fold mark - a tap unfolds or folds it. */
function GroupHead({ g, more, open }: { g: Group; more: number; open: boolean }) {
  const icon = notifIconSrc(g.items[0]);
  return (
    <button type="button" class="notif-group-head" aria-expanded={open} onClick={(e) => more > 0 && toggle(g.id, e.currentTarget.parentElement)}>
      {icon && <img class="notif-icon" src={icon} alt="" />}
      <span class="notif-app">{g.name}</span>
      <span class="notif-more">{g.items.length}</span>
      {more > 0 && (
        <span class="notif-fold" aria-label={open ? "collapse" : "expand"}>
          ⌃
        </span>
      )}
    </button>
  );
}

/** [locked]: on the lock face (lock.tsx) - its cards locked (Card), the group's own unfold the shade's. [cls]: on each card. */
export function Stack({ g, locked, class: cls }: { g: Group; locked?: boolean; class?: string }) {
  const [top, ...others] = g.items;
  if (!others.length) return <Card n={top} name={g.name !== top.app ? g.name : undefined} class={cls} small={locked} locked={locked} />;
  const more = g.items.length - SHOWN;
  const open = more > 0 && expanded.value.has(g.id);
  const card = (n: PhoneNotification) => <Card key={n.key} n={n} name={g.name} class={`in-group ${cls ?? ""}`} locked={locked} />;
  return (
    <div class={`notif-stack ${open ? "open" : ""}`} data-depth={Math.min(2, others.length)}>
      <GroupHead g={g} more={more} open={open} />
      <div class="notif-shown">
        {g.items.slice(0, SHOWN).map(card)}
      </div>
      <div class="notif-rest" inert={!open}>
        <div>
          {g.items.slice(SHOWN).map(card)}
        </div>
      </div>
      {more > 0 && !open && (
        <button type="button" class="notif-show-more muted" onClick={(e) => toggle(g.id, e.currentTarget.parentElement)}>
          +{more} more
        </button>
      )}
    </div>
  );
}

/** The notifications' head in the two columns: how many, and clear all. */
function notifBar(count: number, clearable: boolean) {
  return (
    <div class="notif-bar cascade" data-q ref={followNotif} style={{ "--i": 0 }}>
      <span class="muted">{count ? `${count} notification${count > 1 ? "s" : ""}` : "notifications"}</span>
      {clearable && (
        <span class="notif-actions icons">
          <button type="button" aria-label="clear all" onClick={() => powos.notifications.clearAll()}>
            <Icon name="notificationClearAll" />
          </button>
        </span>
      )}
    </div>
  );
}

/**
 * The sticky collapse's geometry (NotificationPanel), measured once as a scroll starts: the control center's header row
 * (date, edit, settings: .cc > .notif-bar) stays put; what's under it (sliders, media) slides up under it by [up] px,
 * clipped at its bottom, until the toggle row (.cc3-list) sits right under the header; the card's bottom edge comes up
 * by [room] px in all, to the first toggle row's bottom (the compact card: header + one row; a whole grid's further
 * rows and the launchers are clipped under it). Each moved element is given --d (its distance below the header's
 * bottom: shell.css clips it there). Nothing to collapse (no toggle row, or already compact): room 0.
 */
function stickyRoom(card: HTMLElement): { room: number; up: number; moved: HTMLElement[] } {
  const head = card.querySelector<HTMLElement>(":scope > .notif-bar");
  const row = card.querySelector<HTMLElement>(":scope > .cc3-list");
  const moved = [...card.children].filter((el): el is HTMLElement => el !== head && el instanceof HTMLElement);
  if (!head || !row || !moved.length) return { room: 0, up: 0, moved: [] };
  const hb = head.getBoundingClientRect().bottom;
  const up = Math.max(0, Math.round(row.getBoundingClientRect().top - moved[0].getBoundingClientRect().top));
  const rowEnd = (row.querySelector(".cc3-cell") ?? row).getBoundingClientRect().bottom;
  const pad = parseFloat(getComputedStyle(card).paddingBottom) || 0;
  const room = Math.round(card.getBoundingClientRect().bottom - (rowEnd + pad) + up);
  if (room <= 0) return { room: 0, up: 0, moved: [] };
  for (const el of moved) el.style.setProperty("--d", `${Math.round(el.getBoundingClientRect().top - hb)}px`);
  return { room, up, moved };
}

/**
 * A focus mode's digest (ui/focus.ts): what it held, as one card at the top of the list - while it's on, and after it
 * ended until "show" lets them in or "clear" dismisses them.
 */
function Digest({ held, i }: { held: PhoneNotification[]; i: number }) {
  const on = focusOn.value;
  const icons = [...new Map(held.map((n) => [n.pkg ?? n.app, n])).values()].slice(0, 4);
  return (
    <div class="cascade" data-q ref={followNotif} style={{ "--i": i }}>
      <div class="notif tile notif-digest">
        <div class="notif-head">
          {icons.map((n) => {
            const src = notifIconSrc(n);
            return src ? <img key={n.key} class="notif-icon" src={src} alt="" /> : null;
          })}
          <span class="notif-app">{digestTitle(held.length)}</span>
        </div>
        <div class="notif-text">{digestLine(held)}</div>
        <div class="notif-buttons" onPointerDown={(e) => e.stopPropagation()}>
          {/* While on, "show" is the focus's end; after, the held ones into the list. */}
          <button type="button" onClick={() => animateLayout(on ? releaseAll : releaseDigest)}>
            {on ? "Show all" : "Show"}
          </button>
          <button type="button" onClick={() => animateLayout(() => clearHeld(held))}>
            Clear
          </button>
        </div>
      </div>
    </div>
  );
}
/** "Show all" while a focus runs: shown now, the focus keeps holding new ones (its start moves to now). */
function releaseAll() {
  const on = focusOn.value;
  if (on) focusOn.value = { ...on, since: Date.now() };
  releaseDigest();
}

export function NotificationPanel() {
  const shown = notifOpen.value;
  // The notifications and the control center: one panel (the default), or apart (settings -> style); unfolded, side
  // by side. A desktop is "unfolded" by width alone (align.ts wideShade: innerWidth >= 700), which spread the phone's
  // two columns over 2560 px with the control center's four tiles alone in 1500 px of them (the baseline shot). The
  // desktop's shade is the FOLDED layout - one narrow column, the control center's card over the cards - in a corner
  // of the screen (notifications.css .desk), which is the shape the phone's folded panel was designed for.
  const two = wideShade.value && !deskShade;
  const together = two || separatePanels.value !== "on";
  /** The desktop's corner column and its mouse/keyboard affordances (notifications.css ".desk", ui/notifkeys.ts). */
  const desk = deskShade ? "desk" : "";
  // Shut: no reply left half-typed in it.
  useEffect(() => {
    if (!shown) replying.value = null;
  }, [shown]);
  const { available } = list.value;
  // A focus mode's held ones (ui/focus.ts): out of the list, counted on its digest card instead.
  const { shown: items, held } = splitHeld(unsnoozed(list.value.items));
  const digest = available && held.length > 0;
  const clearable = items.some((n) => n.clearable);
  // The pull's ride (shell.css .notif-items): the room left under the cards and the panel's height, measured when they
  // change size - never per frame (the finger moves --q only).
  const listEl = useRef<HTMLDivElement>(null);
  const itemsEl = useRef<HTMLDivElement>(null);
  const panelEl = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const p = panelEl.current;
    // The notifications: their list and its cards; the control center: the panel's body and its content - the same ride.
    const control = !together && panel.value === "control";
    const l = control ? p?.querySelector<HTMLElement>(".panel-body") : listEl.current;
    const c = control ? p?.querySelector<HTMLElement>(".cc") : itemsEl.current;
    if (!l || !c || !p) return;
    const measure = () => {
      p.style.setProperty("--free", `${Math.max(0, l.clientHeight - c.offsetHeight)}px`);
      p.style.setProperty("--ph", `${p.offsetHeight}px`);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(l);
    ro.observe(c);
    return () => ro.disconnect();
  }, [panel.value, together, two]);
  // The control center stays at the top and collapses as the notifications scroll (the user, 2026-10-30: "the control
  // center should be sticky at the top and just be able to like collapse"; it used to slide away with them, 7c1166ce -
  // two things moving under one finger). ONE scroller, the list: its scroll drives the card's collapse 1:1 - its bottom
  // edge comes up by exactly what the list scrolled, to the compact card (header + the toggle row, stickyRoom), then
  // stays, sticky, the notifications scrolling on under it. Back at the top it is all there again. Folded, one panel
  // only (unfolded the two are columns side by side). At rest NOTHING is written: the card and the list are laid out by
  // CSS alone (ccexpand.ts's pull and fold run at the list's top only, and own the card's inline styles; this writes
  // vars on the panel body and --d on the card's rows, never their inline transforms). Only while scrollTop > 0,
  // .cc-sticky goes on the body (shell.css): the list's box reaches up under the card by the room (translated, padded
  // and grown by as much: its cards stay where they were, so its scroll moves them 1:1), its top clipped at the card's
  // bottom edge, which comes up by --sc-a = min(scroll, room).
  useLayoutEffect(() => {
    const l = listEl.current;
    const body = l?.closest<HTMLElement>(".panel-body");
    if (!together || two || !l || !body) return;
    let room = 0;
    let fold: ReturnType<typeof stickyRoom> = { room: 0, up: 0, moved: [] };
    const off = () => {
      room = 0;
      body.classList.remove("cc-sticky");
      for (const k of ["--sc-room", "--sc-a", "--sc-up"]) body.style.removeProperty(k);
      for (const el of fold.moved) el.style.removeProperty("--d");
      fold = { room: 0, up: 0, moved: [] };
    };
    const follow = () => {
      const s = l.scrollTop;
      if (s <= 0) return off();
      if (!room) {
        const card = body.querySelector<HTMLElement>(":scope > .cc");
        fold = card ? stickyRoom(card) : fold;
        room = fold.room;
        if (room <= 0) return off();
        body.style.setProperty("--sc-room", `${room}px`);
        body.classList.add("cc-sticky");
      }
      const a = Math.min(s, room);
      body.style.setProperty("--sc-a", `${a}px`);
      body.style.setProperty("--sc-up", `${Math.min(a, fold.up)}px`);
    };
    l.addEventListener("scroll", follow, { passive: true });
    // Shut: the list back at its top, so the control center is all there on the next open.
    if (!shown && l.scrollTop) l.scrollTop = 0;
    follow();
    return () => (l.removeEventListener("scroll", follow), off());
  }, [together, two, shown]);
  // Opened where the finger started (align.ts anchorPull): the content around the pull's start (shadeanchor.ts).
  useAnchoredOpen(panelEl, together, two);
  // A mouse and a keyboard walk the same cards: arrows move, Enter opens, Delete dismisses, Escape shuts (notifkeys.ts).
  useNotifKeys(panelEl, shown && deskShade);
  // Bottom-aligned (ui/align.ts): the newest card nearest the thumb, so a list taller than its column opens scrolled to
  // its foot (newest in view) and scrolls up for more - folded too (its scroll there compacts the control center's card,
  // the sticky ride above). The cards still lay out after the open (the cascade, a group unfolding, more arriving), so
  // the list stays at its foot while it grows until the user scrolls away from it.
  const bottom = alignOf("shade") === "bottom";
  useLayoutEffect(() => {
    const l = listEl.current;
    const c = itemsEl.current;
    if (!shown || !bottom || !l || !c) return;
    let pinned = true;
    const toEnd = () => pinned && (l.scrollTop = l.scrollHeight);
    const away = () => (pinned = l.scrollHeight - l.clientHeight - l.scrollTop < 2);
    toEnd();
    const ro = new ResizeObserver(toEnd);
    ro.observe(c);
    ro.observe(l);
    l.addEventListener("scroll", away, { passive: true });
    return () => (ro.disconnect(), l.removeEventListener("scroll", away));
  }, [shown, bottom, two, together, items.length]);
  // The cards, newest first, each group a row of the cascade (shell.css .cascade) from --i [from], after the rows above.
  const items$ = (from: number) => (
    <div class="notif-items" ref={itemsEl}>
      {!available ? (
        <button type="button" class="notif tile notif-access" onClick={() => powos.notifications.access()}>
          allow the launcher to show your notifications here →
        </button>
      ) : items.length || digest ? (
        <>
          {digest && <Digest held={held} i={from} />}
          {rows(items, from + (digest ? 1 : 0))}
        </>
      ) : (
        <div class="notif-empty muted cascade" data-q ref={followNotif} style={{ "--i": from }}>
          {together ? "no notifications" : "nothing new"}
        </div>
      )}
    </div>
  );
  return (
    <>
      <div
        class={`notif-scrim ${desk} ${shown ? "shown" : ""}`}
        data-q
        ref={followNotif}
        onClick={() => (notif.value = false)}
      />
      <div
        class={`notif-panel ${desk} ${shown ? "shown" : ""} ${riding.value ? "riding" : ""}`}
        data-q
        ref={(n) => {
          panelEl.current = n;
          followNotif(n);
        }}
        aria-hidden={!shown}
      >
        <div class={`panel-body ${together ? "together" : ""} ${two ? "two" : ""}`} data-from={two ? panel.value : undefined}>
          {two ? (
            // Side by side: the notifications left, the controls right, each scrolling on its own. The column the pull
            // came from (the status bar's half: shade.tsx) cascades first.
            <>
              <div class="notif-list notif-col" ref={listEl}>
                {notifBar(items.length, clearable)}
                {items$(1)}
              </div>
              <div class="notif-list cc-col">
                <ControlCenter />
                <PrivacyRow i={2} />
              </div>
            </>
          ) : together ? (
            // One panel: the controls a floating card on top, the notifications under it on a panel of their own that
            // runs down to the screen's bottom (ccexpand.ts moves them as two: .notif-own is what follows the card).
            <>
              <ControlCenter />
              <div class="notif-own">
                <div class="notif-list" ref={listEl}>
                  {/* Directly under the control center's card: who uses the mic / camera / location (privacy.tsx). */}
                  <PrivacyRow i={5} />
                  {available && items.length > 0 && (
                    <div class="notif-bar cascade" data-q ref={followNotif} style={{ "--i": 5 }}>
                      <span class="muted">{`${items.length} notification${items.length > 1 ? "s" : ""}`}</span>
                      {clearable && (
                        <span class="notif-actions icons">
                          <button type="button" aria-label="clear all" onClick={() => powos.notifications.clearAll()}>
                            <Icon name="notificationClearAll" />
                          </button>
                        </span>
                      )}
                    </div>
                  )}
                  {items$(6)}
                </div>
              </div>
            </>
          ) : panel.value === "control" ? (
            <>
              <ControlCenter />
              <PrivacyRow i={2} />
            </>
          ) : (
            <>
              <div class="notif-bar" data-q ref={followNotif}>
                <span class="muted">
                  {items.length ? `${items.length} notification${items.length > 1 ? "s" : ""}` : "notifications"}
                </span>
                <span class="notif-actions icons">
                  {clearable && (
                    <button type="button" aria-label="clear all" onClick={() => powos.notifications.clearAll()}>
                      <Icon name="notificationClearAll" />
                    </button>
                  )}
                  <button type="button" aria-label="controls" onClick={() => (panel.value = "control")}>
                    <Icon name="tuneVariant" />
                  </button>
                </span>
              </div>
              <div class="notif-list" ref={listEl}>
                <PrivacyRow i={1} />
                {items$(1)}
              </div>
            </>
          )}
        </div>
      </div>
    </>
  );
}
