/**
 * The shade (index.html?mode=shade): PowOS's notification panel (notifications.tsx, the same as home's) in the system
 * window the native shade host puts over everything - the stock shade's place. The host follows the finger on the top
 * edge ("shade.drag", "shade.settle"); on the panel, swipes are the page's own (gesture.ts: up drags it shut, cards
 * slide away). Once it's shut the host hides the window (shade.closed).
 *
 * Heads-up banners show here too, as SystemUI shows none while PowOS's shade has its own off: "shade.peek" brings a
 * notification that would have had one (the host decides as SystemUI does) with the window a strip at the top. A tap
 * opens it, its buttons are its actions (a reply opens the whole shade with the field), up puts the banner away, down
 * pulls the whole shade. It goes by itself after a few seconds - an alarm's or a call's later - not while touched.
 *
 * On a desktop (powos-shell: notifications.tsx deskShade) the SAME two surfaces are mounted by DeskShade at the foot
 * of this file, laid out by notifications.css's ".desk" rules: the panel is a column in a screen corner instead of a
 * full-screen sheet, and the banners are a corner stack of up to three toasts a pointer can rest on. Not one line of
 * a card, a group, an action or a reply is written twice for it. The host there serves none of shade.* (it has no
 * shade window yet) - every such call is guarded (shadeCall), and a banner's expand opens the panel in the page.
 */
import { effect, signal } from "@preact/signals";
import { useEffect, useLayoutEffect, useRef } from "preact/hooks";
import { powos } from "../bridge.ts";
import { notif, panel, separatePanels } from "../state.ts";
import type { PhoneNotification } from "../types.ts";
import { anchorPull, pullAt } from "./align.ts";
import { homeGestures, notifDrag, notifOpen, notifShown } from "./gesture.ts";
import { Actions, NotificationPanel, deskShade, notifSupported, wideShade } from "./notifications.tsx";
import { isHeld } from "./focus.ts";

// Which panel the pull brings: the status bar's right half the control center, the rest the notifications - when
// they're apart (settings); together, it's the one panel wherever the pull starts. Unfolded both show side by side;
// the half it came from cascades first.
// [y]: where the pull started, a fraction of the screen's height (ShadeHost's finger down) - the panel opens around it
// when "open where the finger starts" is on (align.ts anchorPull); none (an older host, a tile's open): as aligned.
powos.on("shade.panel", ({ panel: p, y }: { panel: "notifications" | "control"; y?: number }) => {
  pullAt.value = anchorPull.value === "on" && typeof y === "number" && Number.isFinite(y) ? Math.max(0, Math.min(1, y)) : null;
  panel.value = separatePanels.value === "on" || wideShade.value ? p : "notifications";
});
powos.on(
  "shade.drag",
  ({ q }: { q: number }) => (notifDrag.value = Math.max(0, Math.min(1, q))),
);
powos.on("shade.settle", ({ open }: { open: boolean }) => {
  notifDrag.value = null;
  notif.value = open;
});

/**
 * One strong frost under the panel: what's behind it (home's widgets, the search pill, the dock) can't be read. The
 * compositor's radius at full openness, dp - its blur is only ~0.15-0.3 of it (the native-blur expert's measure).
 */
/**
 * The shade's own host calls (shade.closed / expand / peekHeight) are the phone's shade host's. The desktop's
 * powos-shell has no shade surface yet and rejects every one of them, and these were called with no catch: just
 * rendering the shade there threw unhandled rejections into the host's error log on every banner and every close.
 */
const shadeCall = (p: Promise<void> | undefined) => void p?.catch(() => {});

const BLUR_DP = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--shade-blur-native")) || 160;

/**
 * The blur behind follows the panel as it's drawn: each frame the panel's openness moves (the host's pull, the page's
 * own swipe shut, a tap beside it, the 280 ms settle either way), the --q this frame renders goes to the host, which
 * puts the blur on the window's draw that carries this frame. The host used to set the blur itself, at touch time -
 * a frame or two ahead of the page's panel (2026-10-28: "the blur isn't in the same frame as the content") - and a
 * swipe shut on the page never reached it at all: the blur stayed until the window went, then snapped off.
 */
let sentQ = -1;
let following = false;
/**
 * A host without "shade.behind" (an APK older than 245a67af rejects the call): the blur is scaled by its radius instead
 * (shade.blur(dp * q), which that host applies to the window as it is), so a swipe shut on the page still eases the
 * blur away instead of leaving it until the window goes. The full radius is put back when the window is shut.
 */
let legacyHost = false;
/** The last radius sent: an unchanged one is not sent again (each send re-registers the blur and can stutter it). */
let sentRadius = -1;
function sendRadius(dp: number) {
  const d = Math.round(dp * 2) / 2;
  if (d === sentRadius) return;
  sentRadius = d;
  void powos.shade.blur?.(d).catch(() => {});
}
function sendBehind(q: number) {
  if (legacyHost) return void sendRadius(BLUR_DP * q);
  const p = powos.shade.behind?.(q);
  if (!p) return void (legacyHost = true);
  p.catch(() => {
    legacyHost = true;
    sendRadius(BLUR_DP * q);
  });
}
// Page-driven from before the first frame: pageDriven (behind) goes first, at 0, then the radius once - the host
// never runs its own blur ramp against the page's (the blur used to start, stop and start again on open).
if (document.documentElement.dataset.mode === "shade") {
  sentQ = 0;
  sendBehind(0);
  if (!legacyHost) void powos.shade.blur?.(BLUR_DP).catch(() => {});
}
/**
 * The shade opens: its full radius said again. The page lives across opens (the window only hides), and the host's
 * radius is whatever was said last - a shade.blur(0) from a measurement (glass-cost.sh's css mode) stayed until the
 * next page reload, and every pull after it showed home straight through the shade's thin tint (the user 11-30:
 * "Shade has no background on the cover screen: home shows through and overlaps it"; the folded glass-cost shots
 * 17:32-19:33 had no blur in any mode). The host skips an unchanged radius (WindowBlur.radius), so it costs nothing.
 */
function assertRadius() {
  if (legacyHost) sentRadius = -1;
  else void powos.shade.blur?.(BLUR_DP).catch(() => {});
}
/** The window is going: the old host's radius back to full for the next pull (no-op on a host with behind). */
function restoreRadius() {
  if (legacyHost) sendRadius(BLUR_DP);
}
const panelQ = () => {
  const el = document.querySelector<HTMLElement>(".shade-screen .notif-panel");
  // The registered --q, animated: at an animation frame it's this frame's value (the drag's, or the transition's).
  const q = el ? parseFloat(getComputedStyle(el).getPropertyValue("--q")) : NaN;
  return Number.isFinite(q) ? Math.max(0, Math.min(1, q)) : notifShown();
};
function followBehind() {
  // The shade's page only (home imports this module too; its mode is set after the imports run).
  if (following || document.documentElement.dataset.mode !== "shade") return;
  following = true;
  let still = 0;
  const tick = () => {
    const q = panelQ();
    if (Math.abs(q - sentQ) > 0.001) {
      sentQ = q;
      still = 0;
      sendBehind(q);
    } else if (++still > 3 && notifDrag.peek() == null) {
      following = false;
      return;
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}
effect(() => {
  notifShown();
  followBehind();
});

/**
 * The heads-up banners showing, oldest first. One on the phone - SystemUI shows one, and the host's window is a strip
 * as tall as it - and up to three stacked in the corner on a desktop, where a toast is a window of its own over
 * everything and three arriving at once must not each wipe out the one before it. Past three the oldest leaves and is
 * counted on a "+N more" line that opens the whole shade ([dropped]).
 */
const peeks = signal<PhoneNotification[]>([]);
const dropped = signal(0);
const MAX_PEEKS = deskShade ? 3 : 1;

/** The same notification posted again moves to the top of the stack rather than showing twice. */
function pushPeek(n: PhoneNotification) {
  const next = [...peeks.peek().filter((p) => p.key !== n.key), n];
  // Only a STACK overflows: a host that shows one banner replaces it, the way SystemUI does, and the one it replaced
  // is not counted on a "+1 more" line under it (the phone, MAX_PEEKS 1 - every second banner would have had one).
  if (MAX_PEEKS > 1) dropped.value += Math.max(0, next.length - MAX_PEEKS);
  peeks.value = next.slice(-MAX_PEEKS);
}

// A focus mode's held one (ui/focus.ts) gets no banner: it waits on the digest card (one showing stays; none: the
// window the host raised for it goes).
powos.on("shade.peek", (n: PhoneNotification | null) => {
  if (n && isHeld(n)) return void (peeks.value.length || unpeekAll());
  if (n) pushPeek(n);
  else unpeekAll();
});

/** How long a banner stays (ms): an alarm's or a call's longer. */
const PEEK_MS = 6000;
const PEEK_LONG_MS = 15000;
/** Moved this far (CSS px) it's a swipe, not a tap; up this far puts it away, down this far pulls the shade. */
const SLOP = 10;
const AWAY = 24;
const PULL = 36;

/** One banner gone; with none left the window goes too, unless the shade is coming down. */
function unpeek(key?: string) {
  peeks.value = key ? peeks.peek().filter((p) => p.key !== key) : [];
  if (peeks.value.length) return;
  dropped.value = 0;
  if (notifShown() === 0) (restoreRadius(), shadeCall(powos.shade.closed()));
}
const unpeekAll = () => unpeek();

/** The whole shade from a banner: the window grows (the phone's host), the panel comes down. */
function expand() {
  peeks.value = [];
  dropped.value = 0;
  // No shade window to grow here: the panel is this page's own (the desktop home, ui/shade.tsx DeskShade).
  if (deskShade) notif.value = true;
  shadeCall(powos.shade.expand());
}

function Peek({ n }: { n: PhoneNotification }) {
  const el = useRef<HTMLDivElement>(null);
  const timer = useRef(0);
  const drag = useRef<{ x: number; y: number; dy: number; moved: boolean } | null>(null);
  const long = n.category === "alarm" || n.category === "call";
  const arm = () => {
    clearTimeout(timer.current);
    timer.current = window.setTimeout(() => unpeek(n.key), long ? PEEK_LONG_MS : PEEK_MS);
  };
  // Each new banner (or the same one posted again) starts its time over.
  useEffect(() => {
    arm();
    return () => clearTimeout(timer.current);
  }, [n.key, n.time, n.text]);
  const settle = (dy: number) => {
    const card = el.current;
    if (!card) return;
    card.style.transition = "transform var(--spring-fast-ms) var(--spring-fast), opacity var(--spring-fast-ms) var(--spring-fast)";
    card.style.transform = `translateY(${Math.min(0, dy)}px)`;
    card.style.opacity = dy < 0 ? "0" : "";
  };
  return (
    <div
      ref={el}
      class="peek notif tile"
      // Its swipes are its own, not home's (gesture.ts would take a drag down for the shade's pull).
      onTouchStart={(e) => e.stopPropagation()}
      // A pointer resting on it holds it there (a mouse's own "don't go yet"); it leaves, its time starts over.
      onPointerEnter={() => clearTimeout(timer.current)}
      onPointerLeave={() => arm()}
      onPointerDown={(e) => {
        clearTimeout(timer.current);
        drag.current = { x: e.clientX, y: e.clientY, dy: 0, moved: false };
        el.current!.setPointerCapture(e.pointerId);
        el.current!.style.transition = "none";
      }}
      onPointerMove={(e) => {
        const d = drag.current;
        if (!d) return;
        d.dy = e.clientY - d.y;
        if (Math.hypot(e.clientX - d.x, d.dy) > SLOP) d.moved = true;
        if (d.dy > PULL) {
          drag.current = null;
          expand();
          return;
        }
        el.current!.style.transform = `translateY(${Math.min(0, d.dy)}px)`;
      }}
      onPointerUp={() => {
        const d = drag.current;
        drag.current = null;
        if (!d) return;
        if (!d.moved) {
          powos.notifications.open(n.key);
          unpeek(n.key);
        } else if (d.dy < -AWAY) {
          settle(-el.current!.offsetHeight);
          window.setTimeout(() => unpeek(n.key), 160);
        } else {
          settle(0);
          arm();
        }
      }}
      onPointerCancel={() => {
        drag.current = null;
        settle(0);
        arm();
      }}
    >
      <div class="notif-head">
        {n.icon ? <img class="notif-icon" src={n.icon} alt="" /> : <span class="notif-icon blank" />}
        <span class="notif-app">{n.app}</span>
      </div>
      {n.title && <div class="notif-title">{n.title}</div>}
      {n.text && <div class={`notif-text${n.text.includes("\n") ? " lines" : ""}`}>{n.text}</div>}
      <Actions n={n} onDone={(reply) => (reply ? expand() : unpeek(n.key))} />
    </div>
  );
}

/**
 * The banners on screen: the phone's one strip under the status bar, or the desktop's corner stack, newest nearest
 * the corner (notifications.css ".peeks"). The host's window is as tall as the whole stack (and a little for its
 * shadow) - the phone's is a strip, so this is the one measurement that reaches the host.
 */
function Peeks() {
  const list = peeks.value;
  const el = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (list.length && el.current) shadeCall(powos.shade.peekHeight(Math.ceil(el.current.getBoundingClientRect().bottom + 12)));
  });
  if (!list.length) return null;
  return (
    <div class={`peeks${deskShade ? " desk" : ""}`} ref={el}>
      {list.map((n) => <Peek key={n.key} n={n} />)}
      {dropped.value > 0 && (
        <button type="button" class="peek-more muted" onClick={() => expand()}>
          +{dropped.value} more
        </button>
      )}
    </div>
  );
}

export function Shade() {
  // Shut (and not being pulled, no banner): the window goes away until the next pull.
  const shut = notifShown() === 0;
  useEffect(() => {
    if (!shut) return void assertRadius();
    const t = window.setTimeout(
      () => notifShown() === 0 && !peeks.value.length && (restoreRadius(), shadeCall(powos.shade.closed())),
      300,
    );
    return () => clearTimeout(t);
  }, [shut]);
  // The shade pulled down over a banner: the banner's in the list, it goes.
  const open = notifOpen.value;
  useEffect(() => {
    if (open) unpeekAll();
  }, [open]);
  return (
    <div class="home shade-screen" {...homeGestures()}>
      <NotificationPanel />
      {!open && <Peeks />}
    </div>
  );
}

/**
 * The desktop's shade, for the home surface to mount (ui/desktop.tsx: `<DeskShade />`, one line) until powos-shell
 * grows a shade role of its own - an overlay-layer surface serving this same page as ?mode=shade, which is where
 * these two belong (docs/DESKTOP-WEB-SHELL.md 3.4, maps/map-notifications.json item 0).
 *
 * The SAME two components the phone's shade mounts, and nothing else: the notification panel (laid out as a corner
 * column by notifications.css's .desk rules) and the banner stack. No shade.* host call is needed for either - they
 * are all guarded (shadeCall) - so this works on a powos-shell that has only notifications.*. Without even that
 * (an older host: notifications.list rejects) it draws nothing at all, rather than an empty panel over the wallpaper.
 */
export function DeskShade() {
  if (!deskShade || !notifSupported.value) return null;
  return (
    <>
      <NotificationPanel />
      {!notifOpen.value && <Peeks />}
    </>
  );
}
