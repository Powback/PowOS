/**
 * The bar at the bottom: it finds apps and asks PowOS AI. Tapping it types - the keyboard comes up then, not when the
 * drawer is swiped open, which is for browsing. Enter opens the best match; with none, it asks PowOS AI (chat.tsx).
 * The mic (the Compose prompt bar's): hold to talk, let go to ask PowOS AI; a tap dictates into the field instead,
 * until ~4 s with nothing heard or the next tap (pauses don't end either); held and dragged well away, it's cancelled.
 * It listens from the moment the finger lands: a press that lasts becomes a hold (speech.hold) - no first words lost
 * to deciding which it is.
 */
import { memo, sameContent } from "./memo.ts";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { computed, effect } from "@preact/signals";
import type { Ref } from "preact";
import { GrowField } from "./grow.tsx";
import { Icon } from "./icons.tsx";
import { searchResults, searchPending, openSearchResult } from "../search.ts";
import { openPick } from "./searchpick.ts";
import { followOpenness, pageDragging } from "./gesture.ts";
import { chatting, drawer, homePage, keptSearch, launcherIsOverlay, openPanel, page, pullKind, pullPage, query, sharesBar } from "../state.ts";
import { powos } from "../bridge.ts";
import { tick } from "./haptics.ts";
import { answering, askQueued, pillTarget, sending, stopAnswer, takeOver } from "./assistant.ts";
import { dictate, drop, finish, finishing, forget, hearing, listen, listeningFor, makeHold, micOn, release, settle, speech, stopTap, type MicTarget } from "./dictation.ts";
import { remoteHearing, startBarSync } from "./barsync.ts";

/**
 * OB1 (the user, 2026-11-01 17:52 / 18:24 / 18:25: "one single search bar that acts differently depending on which page
 * you're on"): the one bar's role, from the page it's on - home searches everything and asks PowOS AI, the launcher
 * filters its apps, PowOS AI's page (and the launcher's AI panel) messages the manager: a send goes into the chat thread.
 */
export type BarRole = "search" | "apps" | "ai";
export const barRole = computed<BarRole>(() => {
  if (drawer.value > 0 || pullPage) return pullKind.value === "ai" ? "ai" : "apps";
  return homePage && page.value === -1 ? "ai" : "search";
});
/**
 * What the role says in the empty field (home's says nothing: the prompt glyph alone, as it always had). SP1 (the user,
 * 11-23: going from home to the search the bar "re-initializes with an animation instead of reusing the existing bar"):
 * the launcher's bar is home's exactly - same glyph, no hint, no fade; only its results are the launcher's. PowOS AI's
 * page (another page, a swipe away) keeps its own hint and glyph.
 */
const ROLE_HINT: Record<BarRole, string | undefined> = { search: undefined, apps: undefined, ai: "Message the manager" };
/**
 * HF1 (the coordinator, 11-03: "the hint is clipped mid-word"): each hint's shorter forms, longest first - the pill shows
 * the longest that fits its field's width (useFittedHint), never a word cut off.
 */
const HINT_FORMS: Record<string, string[]> = { "Message the manager": ["Message the manager", "Message manager", "Message"], "Search apps": ["Search apps", "Search"] };
const ROLE_LABEL: Record<BarRole, string> = { search: "Search", apps: "Search apps", ai: "Message the manager" };

/** The AI page's send into the chat thread: the one its own field had (powai.tsx registers it: onManagerSend). */
let managerSend = (text: string) => askQueued(text);
export const onManagerSend = (fn: (text: string) => void) => void (managerSend = fn);
function sendToManager(text: string) {
  const t = text.trim();
  if (!t) return;
  query.value = "";
  managerSend(t);
}

/** The pill's role-dependent props (hint, glyph, label, Enter's key). */
function roleProps(role: BarRole) {
  const sendKey = role === "ai" || (query.value.trim() && !searchResults.value.length && !searchPending.value);
  return {
    hint: ROLE_HINT[role],
    icon: role === "ai" ? ("robotOutline" as const) : undefined,
    "aria-label": ROLE_LABEL[role],
    enterKeyHint: sendKey ? "send" : "go",
  };
}

/** A press longer than this is a hold (talk, then send); shorter, a tap (dictate). */
const HOLD_MS = 250;
/** Held and moved this far off the mic: cancelled. */
const CANCEL_PX = 64;

export { dictate, hearing, interrupt, speech, type MicTarget } from "./dictation.ts";

/** A mic for [target]: hold to talk and send, tap to dictate; held and dragged well away, cancelled. */
export function Mic({ target }: { target: MicTarget }) {
  const press = useRef<{ x: number; y: number; timer: number; held: boolean; cancelled: boolean } | null>(null);
  // Another window's dictation shows here too (home's, under the launcher overlay): a tap ends it, never a second.
  const on = micOn.value || listeningFor(target);
  // Shown: the recognizer bound and ready (it doesn't listen), so a press starts at once.
  useEffect(() => void powos.speech.warm(), []);
  return (
    <button
      type="button"
      class={`mic ${on ? "on" : ""}`}
      aria-label="speak"
      onClick={(e) => e.stopPropagation()}
      onPointerDown={(e) => {
        e.stopPropagation();
        (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
        // Listening already (a tap's dictation): this press ends it.
        if (on) {
          press.current = null;
          stopTap();
          return;
        }
        // Listens now, as a tap's dictation; still down after HOLD_MS, it's a hold: it sends when let go.
        const p = { x: e.clientX, y: e.clientY, timer: 0, held: false, cancelled: false };
        listen(false, target);
        p.timer = window.setTimeout(() => {
          p.held = true;
          makeHold(target);
        }, HOLD_MS);
        press.current = p;
      }}
      onPointerMove={(e) => {
        const p = press.current;
        if (!p?.held || p.cancelled) return;
        if (Math.hypot(e.clientX - p.x, e.clientY - p.y) > CANCEL_PX) {
          p.cancelled = true;
          forget(target);
          powos.speech.cancel();
          tick();
        }
      }}
      onPointerUp={() => {
        const p = press.current;
        press.current = null;
        if (!p) return;
        clearTimeout(p.timer);
        // Push to talk: let go, and what's heard is sent at once (release); a tap's dictation goes on until its
        // silence or the next tap.
        if (p.held && !p.cancelled) release(target);
      }}
      onPointerCancel={() => {
        const p = press.current;
        press.current = null;
        if (!p) return;
        clearTimeout(p.timer);
        // The press was taken away (the panel went, a gesture): a hold must not stay listening without its release.
        if (p.held && !p.cancelled) release(target);
      }}
    >
      <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
        <rect x="9" y="2" width="6" height="12" rx="3" />
        <path d="M5 11a7 7 0 0 0 14 0M12 18v4M8 22h8" />
      </svg>
    </button>
  );
}

/**
 * The pill (shell.css .pill): THE compose field - home's search, PowOS AI's page, the side button's panel. Its field
 * grows to three rows, then scrolls inside, newest words in view (grow.tsx); the mic on its right ([target]: hold to
 * talk and send, tap to dictate). [value] is what it shows - the caller passes hearing(target) ?? its text, so what's
 * heard streams in as it's said and stays editable. [sending]: an autosend's words, about to go.
 */
/** The search field's blur, in logcat: who took the focus (relatedTarget), whether the field was unmounted, and the
 *  stack (a re-mount or a focus() elsewhere) - the keyboard went down ~0.9 s after it came up in wide home (2026-10-28). */
function logBlur(e: FocusEvent, field: HTMLTextAreaElement | null) {
  const to = e.relatedTarget as HTMLElement | null;
  const name = to ? `${to.tagName.toLowerCase()}.${String(to.className).split(" ").join(".")}` : "none";
  console.info(`search blur to=${name} connected=${!!field?.isConnected} drawer=${drawer.value} windowFocus=${document.hasFocus()}`);
  console.trace("search blur");
}

/**
 * Send, right of the mic while the field has text or a dictation is on ([shown]): the form's submit, so it does
 * exactly what Enter does (grow.tsx requestSubmit -> the form's onSubmit) without the keyboard. Empty, it folds to
 * nothing (shell.css .pill .send: width and opacity), so the empty pill's layout is the one it always had.
 * [waiting]: a send tapped mid-dictation waits for the final words (dictation.ts finish): it spins meanwhile.
 */
// Memo: shown/waiting only (render scan 11-06: 94 of 95 renders needless, with the pill's every render).
const Send = memo(function Send({ shown, waiting }: { shown: boolean; waiting: boolean }) {
  return (
    <button
      type="submit"
      class={`send ${shown ? "shown" : ""} ${waiting ? "waiting" : ""}`}
      aria-busy={waiting || undefined}
      aria-label="send"
      aria-hidden={!shown || undefined}
      tabIndex={shown ? undefined : -1}
      disabled={!shown}
      // The field keeps its focus (and the keyboard stays as it was); the form's onClick (open, focus) isn't run.
      onPointerDown={(e) => e.preventDefault()}
      onClick={(e) => e.stopPropagation()}
    >
      {waiting ? (
        <svg class="send-spin" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" aria-hidden="true">
          <path d="M12 3a9 9 0 1 1-9 9" />
        </svg>
      ) : (
        <Icon name="arrowUp" size={22} />
      )}
    </button>
  );
}, sameContent);

/**
 * Send's place while PowOS AI answers and the field is empty (PillSend): Stop (the user, 11-23: "pretty natively like
 * the way the send button works") - the same 40 px button, a square in the arrow's place; its tap ends the turn
 * (assistant.ts stopAnswer) and it's send again at once. Typing turns it back into send (a message queues behind).
 */
function Stop() {
  return (
    <button
      type="button"
      class="send stop"
      aria-label="stop answering"
      title="Stop"
      // The field keeps its focus (and the keyboard stays as it was); the form's onClick (open, focus) isn't run.
      onPointerDown={(e) => e.preventDefault()}
      onClick={(e) => (e.stopPropagation(), stopAnswer())}
    >
      <Icon name="stop" size={20} />
    </button>
  );
}

/**
 * SB3: a submit of [form] (the send button, Enter) while one of [targets] dictates first ends the dictation and waits
 * for its final words (dictation.ts finish, ~3 s at most), then submits again - the form's own onSubmit then sends the
 * whole text, as Enter does, the mic off. A capture listener on the form runs before its (bubble) onSubmit.
 */
function useSubmitFinishes(box: { current: HTMLDivElement | null }, targets: MicTarget[]) {
  const all = useRef(targets);
  all.current = targets;
  useEffect(() => {
    const form = box.current?.closest("form");
    if (!form) return;
    const onSubmit = (e: Event) => {
      const wait = finish(...all.current);
      if (!wait) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      wait.then(() => form.isConnected && form.requestSubmit());
    };
    // After the form's own onSubmit: sent (its field emptied), the dictation is over - the mic off, nothing pending.
    const sent = () =>
      setTimeout(() => {
        const field = box.current?.querySelector("textarea");
        if (field && !field.value.trim() && !finishing.peek()) settle(...all.current);
      }, 0);
    form.addEventListener("submit", onSubmit, true);
    form.addEventListener("submit", sent);
    return () => (form.removeEventListener("submit", onSubmit, true), form.removeEventListener("submit", sent));
  }, []);
}

/** The pill's send: shown while there's text, or while one of [targets] dictates - before its first words land too
 *  (the field is empty until then) - and spinning while a send waits for a dictation's final words. */
// Memo'd, with [targets] the pill's one array: it renders on its own when a dictation starts or ends - listeningFor
// reads dictation.ts's pending, which changes with speech.value, read here so this subscribes to it (render scan
// 11-23: PillSend 115 of 116 needless, "targets~" a new array on every pill render). [stop]: the pill asks PowOS AI -
// while it answers (assistant.ts answering, a signal read here) and nothing is to be sent, Stop takes Send's place.
const PillSend = memo(function PillSend({ targets, value, stop }: { targets: MicTarget[]; value: string; stop: boolean }) {
  void speech.value;
  const waiting = !!finishing.value && targets.includes(finishing.value);
  // SI1: the shared bar's text written by another window's dictation (home's, under the launcher): its send shows here.
  const elsewhere = targets.includes(barMic) && remoteHearing.value;
  const shown = !!value.trim() || waiting || elsewhere || targets.some(listeningFor);
  // Something to send wins: a message typed mid-answer queues behind it (assistant.ts askQueued).
  if (stop && !shown && answering.value) return <Stop />;
  return <Send shown={shown} waiting={waiting} />;
});

/**
 * SB5 (the user, 2026-10-31 02:46: "we should have an x to clear on the left side of the inputs"): the pill's leading
 * slot. Empty, the prompt glyph `>` (its placeholder); with text, an × that clears it - through the field's onInput, so
 * the shared bar (barsync.ts) empties the other window's too - and ends a dictation into it without writing its words
 * back (dictation.ts drop). One 40 px slot either way (shell.css .pill .lead): the text never moves as it turns.
 */
// Memo'd with a [clear] that lives as long as the pill (render scan 11-23: Lead 116 renders, "clear" new each time).
const Lead = memo(function Lead({ empty, filled, clear, icon }: { empty: boolean; filled: boolean; clear: () => void; icon?: "apps" | "robotOutline" }) {
  return (
    <button
      type="button"
      class={`lead ${filled ? "filled" : ""}`}
      aria-label="clear"
      aria-hidden={!filled}
      tabIndex={filled ? undefined : -1}
      disabled={!filled}
      // The field keeps its focus (and the keyboard stays as it was); the form's onClick (open, focus) isn't run.
      onPointerDown={(e) => e.preventDefault()}
      onClick={(e) => (e.stopPropagation(), filled && clear())}
    >
      {/* SP1: one glyph element for the pill's life - a role's icon swaps its content, never the element. */}
      <span class={`prompt ${icon ? "role-icon" : ""} ${empty ? "" : "off"}`} aria-hidden="true">
        {icon ? <Icon name={icon} size={18} /> : ">"}
      </span>
      <Icon name="close" size={20} class="x" />
    </button>
  );
});

/** GrowField re-rendered only when its props change: the bar's handlers live as long as the bar (stableHandlers). */
const Field = memo(GrowField);
const NO_HEARS: MicTarget[] = [];

export function Pill({
  target,
  hears = NO_HEARS,
  sending = false,
  send = false,
  stop,
  hint,
  icon,
  class: cls = "",
  ...field
}: {
  target: MicTarget;
  /** Other dictations that write into this field (the bar: the assistant's): a send finishes those too. */
  hears?: MicTarget[];
  value: string;
  onInput: (v: string) => void;
  sending?: boolean;
  /** A send button right of the mic while there's text (the bar's pill): submits the pill's form, as Enter does. */
  send?: boolean;
  /** This pill asks PowOS AI: while it answers (and the field is empty) its send is a stop button (Send). */
  stop?: boolean;
  /** OB1: the role's hint - a placeholder that keeps the leading glyph (the role's [icon]) beside it. */
  hint?: string;
  icon?: "apps" | "robotOutline";
  class?: string;
  inputRef?: Ref<HTMLTextAreaElement>;
  [attr: string]: any;
}) {
  // Empty and no status to say (listening, an error): the prompt glyph stands in for a placeholder (shell.css .prompt).
  const empty = !field.value && !field.placeholder;
  const box = useRef<HTMLDivElement>(null);
  // One array while the targets are the same (PillSend is memo'd on it), one clear for the pill's life (Lead is too).
  const targets = useMemo(() => [target, ...hears], [target, ...hears]);
  useSubmitFinishes(box, targets);
  const fitted = useFittedHint(box, hint);
  const latest = useRef({ targets, onInput: field.onInput as (v: string) => void });
  latest.current = { targets, onInput: field.onInput };
  const clear = useCallback(() => (drop(...latest.current.targets), latest.current.onInput("")), []);
  return (
    <div ref={box} class={`${cls} pill tile ${sending ? "sending" : ""} ${empty ? "empty" : ""}`}>
      <Lead empty={empty} filled={!!field.value} icon={icon} clear={clear} />
      <Field {...(field as { value: string; onInput: (v: string) => void })} placeholder={field.placeholder ?? fitted} />
      <Mic target={target} />
      {send && <PillSend targets={targets} value={field.value} stop={stop === true} />}
    </div>
  );
}

/** Text widths per font for [useFittedHint] (an element-less context; a few hint forms per font, kept). */
const hintWidths = new Map<string, Map<string, number>>();
let hintCtx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null | undefined;
function hintWidth(font: string): (text: string) => number {
  if (hintCtx === undefined)
    hintCtx = typeof OffscreenCanvas === "function" ? new OffscreenCanvas(1, 1).getContext("2d") : document.createElement("canvas").getContext("2d");
  let m = hintWidths.get(font);
  if (!m) hintWidths.set(font, (m = new Map()));
  const widths = m;
  return (text) => {
    let w = widths.get(text);
    if (w === undefined) {
      if (!hintCtx) return 0;
      hintCtx.font = font;
      widths.set(text, (w = hintCtx.measureText(text).width));
    }
    return w;
  };
}

/** HF1: the longest of [hint]'s forms (HINT_FORMS) whose text fits the pill's field, re-picked as the field resizes. */
function useFittedHint(box: { current: HTMLElement | null }, hint: string | undefined) {
  const [fit, setFit] = useState(hint);
  useLayoutEffect(() => {
    const field = box.current?.querySelector("textarea");
    if (!field || !hint) return setFit(hint);
    const forms = HINT_FORMS[hint] ?? [hint];
    // Picked only in the ResizeObserver's callback (it fires once on observe, after layout and before paint): its
    // content box is the room (no clientWidth/padding read), and the style is fresh there. A pick in the layout effect
    // itself forced a layout of the page inside the touchend that swiped pages - "DIV.ontouchend 27 ms, forced 21 ms
    // < pick (ui/bar.tsx)" in 3 of the long frames of perf-1795459755191. The text measured with no element (a
    // DOM canvas's measureText brings the page's style up to date first), each form's width kept per font.
    const pick = (room: number) => {
      if (room <= 0) return setFit(forms[forms.length - 1]);
      const cs = getComputedStyle(field);
      const width = hintWidth(`${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`);
      setFit(forms.find((f) => width(f) <= room) ?? forms[forms.length - 1]);
    };
    const ro = new ResizeObserver((es) => pick(es[es.length - 1].contentRect.width));
    ro.observe(field);
    return () => ro.disconnect();
  }, [hint]);
  return fit;
}

/** The bar's other listener (the assistant's dictation writes into it too): one array, so the pill's stay the same. */
let barHears: MicTarget[] | null = null;
const BAR_HEARS = () => (barHears ??= [pillTarget]);
/** The bar's field: a held mic asks PowOS AI, a tap dictates into the search; the drawer comes up to show either. */
const barMic: MicTarget = {
  typed: () => query.value,
  // OB1: on PowOS AI's page a hold is push-to-talk to the manager (the chat thread), never the launcher.
  heard: (full, send) => (!send ? (query.value = full) : barRole.peek() === "ai" ? sendToManager(full) : askHere(full)),
  started: () => barRole.peek() !== "ai" && openHere(),
};

/** DS2: the launcher's bar dictating (home's dock search button held: pull.begin { listen }, or the overlay's own button). */
export const dictateBar = () => dictate(barMic);

/** The launcher's bar field focused, the keyboard up (ShellBridge.overlayKeyboard makes the overlay the IME's target). */
/** The launcher reopened with its kept search (state.ts KEEP_SEARCH_MS): its text selected, so typing replaces it. */
function selectKept(field: HTMLTextAreaElement | null) {
  if (!keptSearch.select) return;
  keptSearch.select = false;
  requestAnimationFrame(() => field?.select());
}

/**
 * The field a tap opened the launcher with. The tap focuses it before its click opens the launcher: that focus came too
 * early for the kept search (12-23: "api" stayed unselected, "lights" typed after it read "apilights").
 */
function focusOpened(field: HTMLTextAreaElement | null) {
  field?.focus();
  selectKept(field);
}

export function focusBar(tries = 10) {
  requestAnimationFrame(() => {
    // Home's bar in dock-button mode mounts with the launcher's open (home.tsx HomeSearch): a few frames for it.
    const field = document.querySelector<HTMLTextAreaElement>(".home > .bar textarea");
    if (!field && tries > 0) return focusBar(tries - 1);
    field?.focus();
    void powos.keyboard.show();
  });
}

/** SI1: what the bar shows (barsync.ts writes it to the other window's bar): a dictation's words as heard, else the query. */
const barShown = () => {
  const heard = hearing(barMic) ?? hearing(pillTarget);
  return { text: heard ?? query.value, hearing: heard !== null };
};

/**
 * Up from the pill: the drawer, unless the pull-up panel is already up (PowOS AI's stays). On home: the launcher
 * overlay (state.ts openPanel), its own pill focused - home's pill is only its face.
 */
function openHere() {
  if (launcherIsOverlay) return openPanel("apps", { search: true });
  if (drawer.value === 0) pullKind.value = "apps";
  drawer.value = 1;
}

/** The foot's pill field (home.tsx: always there, parked while the search widget is on the grid). */
const footField = () => document.querySelector<HTMLTextAreaElement>(".home > .bar textarea");

/** Asked from the pill: the one chat surface (the drawer's chat) takes it - from PowOS AI's panel too. */
function askHere(text: string) {
  pullKind.value = "apps";
  askQueued(text);
}

/**
 * PT1: a finger's click on the bar whose pointerdown it didn't see is another press's (a hold on the dock button that
 * brought the launcher up under the finger), never a tap on the bar. A keyboard's or a script's click is the bar's.
 */
function useOwnPress(onClick: () => void) {
  const pressed = useRef(false);
  const onPointerDown = () => void (pressed.current = true);
  const click = (e: MouseEvent) => {
    const seen = pressed.current || !e.isTrusted || !e.detail;
    pressed.current = false;
    if (seen) onClick();
  };
  return { onPointerDown, onClick: click };
}

/** The bar's send; it asks PowOS AI (its page's role, or a chat under way): then its send is stop while it answers. */
const askProps = (role: BarRole, proxy: boolean) => ({ send: true, stop: !proxy && (role === "ai" || chatting.value) });

/** The bar's send (Enter, the send button) in [role]: the manager's chat, a search hit, or asking PowOS AI. */
function submit(role: BarRole) {
  if (role === "ai") return sendToManager(query.value);
  // A row the arrow keys picked out (ui/searchpick.ts) is what Enter opens, not the best match: the keyboard chose.
  if (pullKind.value === "apps" && !chatting.value && openPick()) return;
  // In a chat, Enter sends the next message - never opens a search hit.
  const best = pullKind.value === "apps" && !chatting.value ? searchResults.value[0] : null;
  if (best) openSearchResult(best);
  else if (searchPending.value) afterSearch(role);
  else askHere(query.value);
}

/** The text a send waits on (afterSearch), "" none. */
let sendAfter = "";
/**
 * A send while the search for the pill's text is still out (its debounce, a source not answered: at most its 1.8 s race)
 * runs once it settles - the best hit, else asking PowOS AI - as long as the text is still the one sent. It was dropped:
 * a send right after a dictation's last words or a fast Enter did nothing (bar-sync, 11-29: the launcher's send landed
 * while its search for home's dictated words was pending, every few runs). One wait at a time; a new text cancels it.
 */
function afterSearch(role: BarRole) {
  const text = query.peek();
  if (sendAfter === text) return;
  sendAfter = text;
  const stop = effect(() => {
    const now = query.value;
    if (now === text && searchPending.value) return;
    queueMicrotask(() => {
      stop();
      if (sendAfter !== text) return;
      sendAfter = "";
      if (now === text) submit(role);
    });
  });
}

/**
 * OB1: on PowOS AI's page the bar - still home's own element, inside home, which slid a screen to the right - is held
 * where it is on home by a translate that counters home's slide: gesture.ts applyTrack's --track-counter, in the same
 * frame as home's own transform - at rest, on the slide's curve, and under a finger mid-swipe (FX1, the user 11-03
 * 22:53: "there's still some page block for the search bar on the last page" - the seat's fixed -W rode the drag).
 * OE1 (the user, 11-03 21:14: "we need to reuse the search [bar] on all pages. Why is the search [bar] just under the
 * chat here?"): the bar never moves or resizes between pages - same x, width, height and foot as home's, folded and
 * unfolded (the keyboard up, it sits on the keyboard: keyboardY) - the pages lay out around it. It was
 * fitted to the page's .ai-bar-slot (the chat column unfolded). Now the page reserves the bar's room: --bar-room (the
 * pill's top to the page's content foot) sizes the slot under the tabs and keeps the unfolded columns above it (shell.css).
 * dev/dock-search-check.js barFootSame proves the rect identical on home, the AI page (every tab) and the launcher.
 */
function seatOnAi(bar: HTMLElement) {
  const home = bar.closest<HTMLElement>(".home");
  // The page, whichever tab or screen it shows (a screen with no slot - Friction - still has the bar where home's is).
  const ai = document.querySelector<HTMLElement>(".ai-screen");
  if (heldSeated(bar, home)) return;
  if (page.peek() !== -1 || !home || !ai) return unseat(bar);
  bar.style.removeProperty("width");
  // Home's place: the pill's rect less the translate's vertical part as it is now (mid-transition too). Never reset to
  // measure: dropping the translate cut a running slide short (the bar jumped to its end with the page, BM1's morph
  // starting off the button: one-bar-folded, 11-03).
  const at = (bar.querySelector(".bar-pill") ?? bar).getBoundingClientRect();
  // The translate as it is now (animated mid-transition), not --bar-lift's end value.
  const dy = parseFloat(getComputedStyle(bar).translate.split(" ")[1] ?? "0") || 0;
  const pill = { top: at.top - dy, bottom: at.bottom - dy };
  const y = keyboardY(home, pill);
  bar.classList.add("seated");
  bar.style.setProperty("--bar-lift", `${Math.round(y)}px`);
  barRoom(ai, pill.top + y);
  // The threads under it keep clear of it (powai.tsx useBarClear; its translate's end re-measures).
  bar.dispatchEvent(new Event("bar-seated", { bubbles: true }));
}

/** The keyboard up (the host's --inset-keyboard, app.tsx). */
const keyboardPx = () => parseFloat(document.documentElement.style.getPropertyValue("--inset-keyboard")) || 0;

/**
 * The keyboard up, the field sits on it (--pill-foot over its top: P1 11-01, never behind it, never 88 px over it -
 * folded home's own bar is the dock's button then, parked off its foot); down, 0: home's own place, never moved.
 */
function keyboardY(home: HTMLElement, pill: { bottom: number }) {
  const kb = keyboardPx();
  if (kb <= 0) return 0;
  const foot = parseFloat(getComputedStyle(home).getPropertyValue("--pill-foot")) || 0;
  return innerHeight - kb - foot - pill.bottom;
}

/** The page's room for the bar: from the pill's top (where it's held) to the page's content foot. */
function barRoom(ai: HTMLElement, pillTop: number) {
  const a = ai.getBoundingClientRect();
  const foot = a.bottom - (parseFloat(getComputedStyle(ai).paddingBottom) || 0);
  ai.style.setProperty("--bar-room", `${Math.max(0, Math.ceil(foot - pillTop))}px`);
  ai.dataset.barRoom = "";
}

/** BM1: on the way home from the page the bar stays seated while it morphs back into the button (docksearch.tsx). */
const heldSeated = (bar: HTMLElement, home: HTMLElement | null) => page.peek() !== -1 && bar.classList.contains("seated") && !!home?.classList.contains("button-morph");

function unseat(bar: HTMLElement) {
  bar.classList.remove("seated");
  bar.style.removeProperty("--bar-lift");
  bar.style.removeProperty("width");
}

/**
 * "ai.focus": the page's one field, this bar, takes the keys. Hosts since 11-02 don't send it - the side button opens
 * the assist overlay over the page too (the user: "I tried to open like the AI overlay with the side button on the AI
 * page and it doesn't work"); kept for a host that asks the page's field to focus.
 */
if (homePage)
  powos.on("ai.focus", () => {
    if (page.peek() !== -1) return;
    document.querySelector<HTMLTextAreaElement>(".home > .bar[data-role=ai] textarea")?.focus();
    void powos.keyboard.show();
  });

/**
 * FX1: a bar mounted mid-slide (folded home's button grows into it as the page goes) starts countering home where home
 * is now, then eases on with it - a new element has no transition from before, so --track-counter's end would be its
 * first frame and it would ride home's remaining slide (one-bar-folded: the morph's glass off the button).
 */
function startCountered(bar: HTMLElement) {
  const home = bar.closest<HTMLElement>(".home");
  if (!home) return;
  const now = new DOMMatrixReadOnly(getComputedStyle(home).transform).m41;
  bar.style.transition = "none";
  bar.style.translate = `${-now}px var(--bar-lift, 0px)`;
  // N1b: the glued slide's counter (shell.css html.ww-glued) starts there too, then eases to home's.
  bar.style.setProperty("--bar-counter", `${-now}px`);
  void bar.offsetWidth;
  bar.style.removeProperty("translate");
  bar.style.removeProperty("transition");
  bar.style.setProperty("--bar-counter", getComputedStyle(home).getPropertyValue("--track-counter").trim() || "0px");
}

/** Seats the bar on PowOS AI's page while that's the page (and re-seats it as the page's layout changes). */
function useAiSeat(proxy: boolean) {
  const form = useRef<HTMLFormElement | null>(null);
  // One callback for the element's life (a new one each render re-runs the ref: null, then the element).
  const formRef = useRef((el: HTMLFormElement | null) => {
    form.current = el;
    if (!proxy) followOpenness(el);
    if (el && !proxy) startCountered(el);
  }).current;
  return { formRef, form };
}

/**
 * The seat's own render (nothing drawn): it reads the page and the finger on it, so a page swipe re-renders this - not
 * the bar and its whole pill three times (finger down, page set, finger up: 116 pill renders in the user's 27 s of
 * swipes, perf-1795459755191). Its layout effect runs in the same commit as the pages', as the bar's own did.
 */
function BarSeat({ form }: { form: { current: HTMLFormElement | null } }) {
  const at = page.value;
  const dragging = pageDragging.value;
  useLayoutEffect(() => {
    const el = form.current;
    if (!el) return;
    el.classList.toggle("sliding", dragging);
    seatOnAi(el);
    if (at !== -1) return;
    const ai = document.querySelector(".ai-screen");
    const ro = new ResizeObserver(() => seatOnAi(el));
    if (ai) ro.observe(ai);
    ro.observe(document.documentElement);
    // Home's foot changing under the bar (the keyboard's room, the recents strip coming or going) moves the bar's own
    // place without resizing it: home's stage, over the bar, resizes then - the seat follows.
    const stage = el.parentElement?.querySelector(":scope > .stage");
    if (stage) ro.observe(stage);
    // The pill growing (a long ask wraps up to three rows).
    const pill = el.querySelector(".bar-pill");
    if (pill) ro.observe(pill);
    // The keyboard lifts home's bar (home's padding) and ends the page at its top (shell.css .ai-screen.stacked): the
    // page's room for the bar is measured again (P1 11-01: never the field behind the keyboard).
    const off = powos.on("system.insets", () => requestAnimationFrame(() => seatOnAi(el)));
    return () => (ro.disconnect(), off());
  }, [at, dragging]);
  return null;
}

/**
 * The search/ask bar: the pill PowOS AI's page asks in (shell.css .pill - the reference material, the field growing to
 * three rows upward over home without moving anything under it, the mic on its right), the prompt glyph its placeholder.
 */
export function Bar({ proxy = false }: { proxy?: boolean }) {
  const input = useRef<HTMLTextAreaElement>(null);
  const [focused, setFocused] = useState(false);
  // SI1: home's bar and the launcher overlay's are one input (barsync.ts); another window's edit ends a dictation here.
  useEffect(() => void (sharesBar && startBarSync(barShown, () => drop(barMic, pillTarget))), []);
  const s = speech.value;
  // While it listens, the field shows what's heard after what was typed.
  // The assistant's dictation (the side button, the pet) writes into this field too.
  const shown = hearing(barMic) ?? hearing(pillTarget) ?? query.value;
  const active = focused || !!shown || s.listening;
  const role = proxy ? "search" : barRole.value;
  const { formRef, form } = useAiSeat(proxy);
  // One set of the field's handlers for the bar's life (they read only signals and refs): new ones each render
  // re-rendered the pill's field on every bar render (render scan 11-23: "onInput onFocus onBlur" changed 93x).
  const handlers = useRef({
    onInput: (v: string) => {
      // Typing over a dictation: it stops, what it heard stays (and nothing sends by itself).
      takeOver();
      query.value = v;
    },
    // Logged (console -> logcat): desktop mode's launcher search lost its keyboard as the user typed (2026-10-28);
    // the blur's relatedTarget says who took the focus.
    onFocus: (e: FocusEvent) => {
      console.info(`search focus drawer=${drawer.peek()}`);
      // Home's pill types nowhere: the overlay's pill does (openHere, from the click). The desktop's own launcher
      // (an APK without the overlay forward: state.ts openPanel) is open by the time its pill is focused.
      if (launcherIsOverlay && drawer.peek() === 0 && barRole.peek() !== "ai") return void (e.target as HTMLElement | null)?.blur();
      takeOver();
      setFocused(true), selectKept(e.target as HTMLTextAreaElement | null);
    },
    onBlur: (e: FocusEvent) => (logBlur(e, input.current), setFocused(false)),
  }).current;
  return (
    <form
      class={`bar ${active ? "active" : ""} role-${role}`}
      data-role={proxy ? undefined : role}
      data-p={!proxy || undefined}
      ref={formRef}
      onSubmit={(e) => (e.preventDefault(), submit(role))}
      {...useOwnPress(() => {
        // OB1: PowOS AI's page types here, in place - no launcher over it.
        if (role === "ai" && !drawer.value) return void (input.current?.focus(), powos.keyboard.show());
        openHere();
        if (launcherIsOverlay) return;
        // The search widget on the grid is the pill's face only: the typing is the foot's pill (home.tsx, parked
        // there while the widget is on the grid), which comes up with the drawer as the original did.
        focusOpened(proxy ? footField() : input.current);
        powos.keyboard.show();
      })}
    >
      {/* The pill (shell.css .pill, as PowOS AI's compose): its own box over the bar's place, growing upward - the bar's
          height (home's layout) never changes. */}
      <Pill
        target={barMic}
        hears={BAR_HEARS()}
        {...askProps(role, proxy)}
        sending={sending.value}
        inputRef={input}
        value={shown}
        {...handlers}
        placeholder={s.listening ? "listening…" : (s.error ?? undefined)}
        // The form's role-* class: PowOS AI's hint fades in as the page becomes it (shell.css bar-role-ai); home's and
        // the launcher's are one face (SP1), nothing fades between them.
        class="bar-pill"
        {...roleProps(role)}
        autocomplete="off"
        autoCapitalize="off"
        spellcheck={false}
        readOnly={proxy}
        tabIndex={proxy ? -1 : undefined}
      />
      {homePage && !proxy && <BarSeat form={form} />}
    </form>
  );
}
