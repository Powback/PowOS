/**
 * PowOS AI over another app (index.html?mode=assist; PowosAssistSession, the phone's digital assistant: holding the
 * power button). A panel at the bottom: the screen it was opened over (a thumbnail), the question - typed, or the mic
 * (hold to talk and send, tap to dictate) - and, once asked, the one chat (assistant.ts: the pill's conversation and
 * the AI page's PageChat, asks through askQueued - not a chat of its own). What's asked goes with the screen's text, so "what's
 * this?" means the screen. A tap above the panel puts it away.
 *
 * Summoned (the side button), it listens at once and sends by itself: what's said goes into the field, and when it ends
 * - the side button let go when it was held (PowerKey reads the release as root: assist.held / assist.keyup), or, a
 * short press (assist.quick), the mic tapped (pauses don't end it) - the text shows for a moment (SEND_DELAY_MS) and goes,
 * with the screen and the circled part. A tap on the field in that moment,
 * or typing or tapping it while it listens, keeps the text there to edit instead; the panel going away stops it.
 * The mic button itself keeps its own ways (tap: fill in; hold: send on release).
 *
 * The screenshot always goes along (PowOS AI reads it: the host saves it where PowOS sees it, the question names the
 * path). Circling is always on, no mode: draw around anything on the screen above the panel and that part is cut out
 * of the screenshot and sent too, the whole screen with it for context. A tap there (no stroke) puts the panel away.
 * While a stroke is drawn the panel fades out and takes no touches (the whole screen is drawn on, under it too) and
 * the dictation pauses; both come back when it ends, the cut-out attached.
 *
 * Live mode: the screen a frame a second (LiveCapture; Android asks once), the panel a bar at the bottom - the app
 * under it stays usable (only the bar takes touches) - and each question takes the last moments that changed as one
 * filmstrip image.
 */
import { useEffect, useMemo, useRef } from "preact/hooks";
import { signal } from "@preact/signals";
import { powos } from "../bridge.ts";
import { chat, stored } from "../state.ts";
import { Pill, dictate, hearing, interrupt, speech, type MicTarget } from "./bar.tsx";
import { listeningFor, makeHold, release } from "./dictation.ts";
import { askQueued, setAskContext } from "./assistant.ts";
import { PageChat } from "./powai.tsx";
import { Icon } from "./icons.tsx";
import { TalkTurn, startTalk, stopTalk, summonTalk, talk, talked, talkMode } from "./assistvoice.tsx";

/** The side button is held to talk (assist.held): its release sends at once. */
let pushToTalk = false;

import type { AssistScreen } from "../types.ts";

const screen = signal<AssistScreen | null>(null);
// What's typed and not sent yet: kept across reloads and summonings (an update, a closed panel mustn't lose it).
const draft = stored("assist.draft");
/** Asked something since it opened: the answer shows. */
const asked = signal(false);
/** The manager's cards (```present / ```choices, rich.tsx Said) in the chat: their texts. */
const cards = () => chat.value.items.flatMap((i) => (i.kind === "assistant" && /^\s*```(present|choices)\s*$/m.test(i.text) ? [i.text] : []));
/** The cards there were when it opened; null until the first summoning. */
let seenCards: Set<string> | null = null;
/**
 * A card sent since it opened (f347: a document presented to the overlay never showed - the chat only opens once
 * something's asked here): the chat opens for it too.
 */
const cardSince = () => seenCards !== null && cards().some((t) => !seenCards!.has(t));

/** The part of the screen circled (a PNG cut out of the screenshot), sent with the whole screen; null: just the screen. */
const region = signal<string | null>(null);
/** Each question's circled part (a PNG), taken off the screen when it was sent; cleared on the next summoning. */
const circledFor = new Map<string, string>();
/** The circle drawn over the screen (px), left showing so it's clear what goes along - until it's sent (send()). */
const stroke = signal<[number, number][]>([]);
/**
 * A stroke under way (AO1, the user 2026-10-30: "It should hide while I'm drawing so that I can draw like under the
 * drawer"): the panel fades out and takes no touches until it ends, so the whole screen - where the panel was too -
 * is drawn on and seen.
 */
const drawing = signal(false);
/** Live mode: on, and how many different moments it holds. */
const live = signal({ on: false, frames: 0 });
powos.on("assist.live", (l: { on: boolean; frames: number }) => (live.value = l));

powos.on("assist.context", (s: AssistScreen) => {
  screen.value = s;
  seenCards ??= new Set(cards());
});
// Summoned again (the page stays warm between summonings, AssistWeb): last time's question, answer and cut-out go,
// and it listens.
powos.on("assist.reset", () => {
  console.info(`assist.reset (dictating=${listeningFor(mic)})`);
  screen.value = null;
  drawing.value = false;
  paused = null;
  asked.value = false;
  seenCards = new Set(cards());
  region.value = null;
  stroke.value = [];
  circledFor.clear();
  // Summoned again mid-reply: the conversation goes on (its reply plays, its phone tool is answered, then it listens);
  // closing it there lost the reply (12-04). Between turns it starts afresh as before.
  if (talkMode.value !== "off" && summonTalk()) return void holdBack();
  stopTalk("summoned again");
  talked.value = false;
  summoned();
});
powos.on("assist.hidden", () => takeOver("the panel went away"));
// The side button let go (when Android passes it on, PowosAssistSession.onKeyUp): the dictation ends, and so sends.
// Hold to talk: the side button still down - the dictation lasts until it's let go (assist.keyup: PowerKey reads the
// release as root), then ends, and so sends. Already up: it ends after QUICK_SILENCE_MS of nothing heard.
// Push to talk: no preview, no silence - the release sends what's heard at once (release()).
powos.on("assist.held", () => {
  console.info(`assist.held (autoSend=${autoSend} dictating=${listeningFor(mic)})`);
  if (!autoSend) return;
  autoSend = false;
  pushToTalk = true;
  makeHold(mic);
});
// Already up (a short press): it listens on as a tap on the mic does - pauses don't end it (GpuSpeech, 68e85417); the
// mic, typing or a send does (AO2, the user 2026-10-30: "when I activate it with like a short click, we should still
// activate the transcription"). It used to end after QUICK_SILENCE_MS of nothing heard: before the first word, often.
powos.on("assist.quick", () => {
  console.info(`assist.quick (autoSend=${autoSend} dictating=${listeningFor(mic)})`);
  if (!autoSend || listeningFor(mic) || talk.value.phase !== "off") return;
  // The summoning's dictation didn't start (the recognizer was busy or the page not up yet): it starts now.
  summoned();
});
powos.on("assist.keyup", () => {
  console.info(`assist.keyup (pushToTalk=${pushToTalk})`);
  if (!pushToTalk) return;
  pushToTalk = false;
  // Let go mid-stroke (the dictation paused, its words in the field): the stroke's end sends them (resume).
  if (paused) return void (paused.send = true);
  release(mic);
});

/** The dictation a stroke paused (AO2): how it went on - sending by itself, held - to pick up again after the stroke. */
let paused: { auto: boolean; held: boolean; send: boolean } | null = null;

/** A stroke started: the dictation under way stops, what's heard so far into the field (never sent). */
function pauseDictation() {
  if (!listeningFor(mic)) return;
  paused = { auto: autoSend, held: pushToTalk, send: false };
  interrupt(mic);
}

/** The stroke ended: the paused dictation listens on after the words it had (or, let go meanwhile, they go). */
function resumeDictation() {
  const p = paused;
  paused = null;
  if (!p) return;
  if (p.send) return void send();
  autoSend = p.auto;
  dictate(mic, p.auto);
  if (p.held) makeHold(mic);
}

/** The screen's text that goes along with a question, at most (the host caps it too). */
const SCREEN_TEXT = 4000;

/**
 * What goes with every question asked here (assistant.ts setAskContext): the question, then the screen - the image
 * first (the host saves it where PowOS sees it), then the screen's text; the chat shows only the question (chat.tsx).
 */
async function withScreen(text: string) {
  const seen = screen.value?.text.trim();
  // The image first (the host saves it where PowOS sees it), then the screen's text: both after the question, which is
  // all the chat shows of it (powai.tsx). Live: the filmstrip of the last moments instead of the one screenshot.
  const strip = live.value.on ? await powos.assist.filmstrip() : null;
  const shot = !strip && screen.value?.screenshot;
  // The circle this question was sent with (send() clears the drawing at once), else what's circled now.
  const cut = circledFor.get(text) ?? region.value;
  const part = shot && cut ? await powos.assist.attach(cut) : null;
  const path = shot ? await powos.assist.attach(null) : null;
  const context = [
    strip &&
      `(live view of my screen: ${strip} - the last moments that changed, a frame a second, oldest first, left to right then down, each labelled with how long ago; read it)`,
    part && `(the part of the screen I circled: ${part} - read it, it's what I mean)`,
    path && `(image of the whole screen: ${path} - read it to see the screen${part ? " around the part I circled" : ""})`,
    seen?.slice(0, SCREEN_TEXT),
  ]
    .filter(Boolean)
    .join("\n");
  return context ? `${text}\n\n[What's on my screen right now - the app under this overlay, not PowOS AI itself:]\n${context}` : text;
}

/**
 * Asks the one conversation (assistant.ts askQueued, as the pill and the pet do): asked mid-turn, it waits for that
 * turn instead of being dropped; the screen goes along (withScreen).
 */
function send() {
  const text = draft.value.trim();
  if (!text) return;
  draft.value = "";
  asked.value = true;
  // The circle goes with this question, then the drawing clears (the user 11-02: "The circles I draw on the side
  // button A.I overlay keeps being there after I send a message"): kept by the question's text, as the screen goes
  // along when its turn comes (askQueued: maybe after the turn under way, or sent again) - not left drawn for the next.
  if (region.value) circledFor.set(text, region.value);
  region.value = null;
  stroke.value = [];
  askQueued(text);
}

/** Around the stroke, so a circle drawn tight still holds what it circles (px on screen). */
const PAD = 12;

/** Moved less than this (px), a press on the screen is a tap: it puts the panel away instead of circling. */
const TAP = 12;

/** The drawing layer's touches: a stroke (the panel away and the dictation paused while it lasts, AO1/AO2), or a tap. */
function strokes(pts: { current: [number, number][] | null }, cut: (d: [number, number][]) => void) {
  return {
    onPointerDown: (e: PointerEvent) => {
      (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
      pts.current = [[e.clientX, e.clientY]];
    },
    onPointerMove: (e: PointerEvent) => {
      const d = pts.current;
      if (!d) return;
      d.push([e.clientX, e.clientY]);
      const far = Math.hypot(e.clientX - d[0][0], e.clientY - d[0][1]) >= TAP;
      // A stroke, not a tap: the panel goes and the dictation pauses for it (AO1/AO2).
      if (far && !drawing.value) (drawing.value = true), pauseDictation();
      if (d.length > 2 || far) stroke.value = [...d];
    },
    onPointerUp: (e: PointerEvent) => {
      const d = pts.current;
      pts.current = null;
      if (!d) return;
      d.push([e.clientX, e.clientY]);
      const moved = Math.max(...d.map((p) => Math.hypot(p[0] - d[0][0], p[1] - d[0][1])));
      if (moved < TAP) return void ((drawing.value = false), powos.assist.close());
      stroke.value = d;
      cut(d);
      drawing.value = false;
      resumeDictation();
    },
    onPointerCancel: () => {
      pts.current = null;
      if (drawing.value) (drawing.value = false), resumeDictation();
    },
  };
}

/**
 * Over the screen above the panel, always: a stroke drawn there (a circle, a scribble) cuts its bounds out of the
 * screenshot as the part that goes with the question; a tap puts the panel away. The overlay covers the whole display,
 * as the screenshot does, so a point on the overlay is the same point in the screenshot (scaled to its pixels).
 */
function Draw({ src }: { src: string | undefined }) {
  const pts = useRef<[number, number][] | null>(null);
  const shot = useRef<HTMLImageElement | null>(null);
  useEffect(() => {
    if (!src) return void (shot.current = null);
    const img = new Image();
    img.src = src;
    shot.current = img;
  }, [src]);
  const cut = (pts: [number, number][]) => {
    const el = shot.current;
    if (!el?.naturalWidth) return;
    const W = window.innerWidth;
    const H = window.innerHeight;
    const xs = pts.map((p) => p[0]);
    const ys = pts.map((p) => p[1]);
    const left = Math.max(0, Math.min(...xs) - PAD);
    const top = Math.max(0, Math.min(...ys) - PAD);
    const right = Math.min(W, Math.max(...xs) + PAD);
    const bottom = Math.min(H, Math.max(...ys) + PAD);
    if (right - left < 16 || bottom - top < 16) return;
    const sx = el.naturalWidth / W;
    const sy = el.naturalHeight / H;
    const c = document.createElement("canvas");
    c.width = Math.round((right - left) * sx);
    c.height = Math.round((bottom - top) * sy);
    c.getContext("2d")!.drawImage(el, left * sx, top * sy, c.width, c.height, 0, 0, c.width, c.height);
    region.value = c.toDataURL("image/png");
  };
  return (
    <div
      class="assist-draw"
      {...strokes(pts, cut)}
    >
      <svg class="crop-stroke">
        <polyline points={stroke.value.map((p) => p.join(",")).join(" ")} />
      </svg>
    </div>
  );
}

/** The text from a summoning's dictation, shown this long before it's sent (a tap on it keeps it to edit). */
const SEND_DELAY_MS = 300;
/** This summoning's dictation sends by itself when it ends (until the user takes over: a tap, typing, the mic). */
let autoSend = false;
/** About to send what was heard (the moment it shows); a tap on the field stops it. */
const sending = signal(false);
let sendTimer = 0;

function holdBack() {
  autoSend = false;
  pushToTalk = false;
  clearTimeout(sendTimer);
  sending.value = false;
}

const mic: MicTarget = {
  typed: () => draft.value,
  heard: (full, sendIt) => {
    draft.value = full;
    if (!sendIt) return;
    if (!autoSend) return void send();
    // The side button's dictation: the words show a moment first, then go.
    autoSend = false;
    sending.value = true;
    sendTimer = window.setTimeout(() => {
      sending.value = false;
      send();
    }, SEND_DELAY_MS);
  },
};

/**
 * Summoned: it talks (assistvoice.tsx: VoiceAgent converse, the Local brain) - or, talking off or no voice server here,
 * the summoning's dictation: listens, and sends when it ends.
 */
function summoned() {
  holdBack();
  if (talkMode.value !== "off" && talk.value.phase === "off") {
    void startTalk().then((ok) => !ok && dictateSummoned());
    return;
  }
  if (talk.value.phase === "off") dictateSummoned();
}

function dictateSummoned() {
  autoSend = true;
  dictate(mic, true);
}

/** The user took over the field: no sending by itself, what's heard stays there to edit. */
function takeOver(why = "the field taken over") {
  holdBack();
  stopTalk(why);
  interrupt(mic);
}

/** A swipe up this far (px) puts the panel away on release; or a fling this fast (px/ms) from any distance over MIN. */
const SWIPE_CLOSE_PX = 90;
const SWIPE_FLING = 0.6;
const SWIPE_MIN = 24;
const SWIPE_DWELL_MS = 250;
const SWIPE_DWELL_PX = 56;

/**
 * Swipe up or down to put the panel away (a drawer: the handle drags it either way) (the handle, the header and the strip along the bottom edge take it; the screen
 * above is for circling, the chat for scrolling). The panel follows the finger at once, completes on release past
 * a threshold or a fling, else snaps back.
 */
function swipeAway(panel: { current: HTMLDivElement | null }) {
  let y0 = 0;
  let t0 = 0;
  let dy = 0;
  let on = false;
  // The last move (time, y): the release speed is the finger's at the end, not the swipe's average.
  let lastT = 0;
  let lastY = 0;
  let v = 0;
  const move = (dyPx: number, animate: boolean) => {
    const el = panel.current;
    if (!el) return;
    // At rest (no drag): no inline transition, so the stroke's fade (shell.css .assist.drawing) keeps its own.
    el.style.transition = animate ? "transform var(--spring-fast-ms) var(--spring-fast), opacity var(--spring-fast-ms) var(--spring-fast)" : dyPx ? "none" : "";
    el.style.transform = dyPx ? `translateY(${dyPx}px)` : "";
    el.style.opacity = dyPx ? String(Math.max(0.25, 1 - Math.abs(dyPx) / 400)) : "";
  };
  return {
    onPointerDown: (e: PointerEvent) => {
      if (e.target instanceof Element && e.target.closest("button, input, textarea")) return;
      (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
      y0 = e.clientY;
      t0 = e.timeStamp;
      dy = 0;
      lastT = e.timeStamp;
      lastY = y0;
      v = 0;
      on = true;
    },
    onPointerMove: (e: PointerEvent) => {
      if (!on) return;
      dy = e.clientY - y0; // a drawer: either way, following the finger
      v = (e.clientY - lastY) / Math.max(1, e.timeStamp - lastT);
      lastT = e.timeStamp;
      lastY = e.clientY;
      move(dy, false);
    },
    onPointerUp: (e: PointerEvent) => {
      if (!on) return;
      on = false;
      // The switcher's early-release rule (NavGestureClassifier): far enough, OR a fast flick after a short way
      // (the finger's speed at the end), OR held there (dwell) - else it snaps back.
      const far = Math.abs(dy);
      const flick = Math.abs(v) >= SWIPE_FLING && Math.sign(v) === Math.sign(dy);
      const dwell = e.timeStamp - t0 >= SWIPE_DWELL_MS && far >= SWIPE_DWELL_PX;
      if (far >= SWIPE_CLOSE_PX || (far >= SWIPE_MIN && flick) || dwell) {
        move(Math.sign(dy) * window.innerHeight, true);
        window.setTimeout(() => (powos.assist.close(), move(0, false)), 180);
      } else move(0, true);
    },
    onPointerCancel: () => ((on = false), move(0, true)),
  };
}

export function Assist() {
  const panel = useRef<HTMLDivElement>(null);
  // One gesture tracker for the page's life: made per render, a re-render mid-drag (the screen or live state arriving
  // after a summoning) swapped in fresh handlers whose `on` was false - the release was dropped, the panel stayed.
  const swipe = useMemo(() => swipeAway(panel), []);
  // Over an app, asks carry the screen and put the chat in the app switcher. Registered on mount, never at import:
  // app.tsx imports this module in every mode, and home's sends then started PowosAiActivity (keepInRecents) - its
  // window covered home for a moment, a black flash on every send from the AI page.
  useEffect(() => (setAskContext(withScreen, true), () => setAskContext(null)), []);
  useEffect(() => {
    // The page loaded during a summoning (not warm before it): no assist.reset came, so it listens now.
    powos.assist.screen().then((s) => {
      if (!s) return;
      screen.value = s;
      summoned();
    });
    powos.assist.liveState().then((l) => (live.value = l));
  }, []);
  const on = live.value.on;
  // Live: only the bar takes touches (the app under it is in use), kept as it moves and resizes; and its count of
  // moments kept fresh. Off: the whole window again.
  useEffect(() => {
    if (!on) return void powos.assist.touchable(null);
    const report = () => {
      const r = panel.current?.getBoundingClientRect();
      if (r) powos.assist.touchable({ left: r.left, top: r.top, width: r.width, height: r.height });
    };
    const ro = new ResizeObserver(report);
    if (panel.current) ro.observe(panel.current);
    report();
    const poll = window.setInterval(() => powos.assist.liveState().then((l) => (live.value = l)), 1500);
    return () => (ro.disconnect(), clearInterval(poll));
  }, [on]);
  const s = screen.value;
  return (
    <div class={`assist ${on ? "live" : ""} ${drawing.value ? "drawing" : ""}`}>
      {!on && <Draw src={s?.screenshot ?? undefined} />}
      <div class="assist-panel tile" ref={panel}>
        <div class="assist-grip" {...swipe} aria-hidden="true"><span /></div>
        <div class="assist-head" {...swipe}>
          {!on && s?.screenshot ? (
            // The circled part at its own shape (AO4: "if I draw a little square, I should show a little square"); the
            // whole screen as the screen's tall strip.
            <img class={`assist-shot ${region.value ? "crop" : ""}`} src={region.value ?? s.screenshot} alt="" />
          ) : (
            !on && <span class="assist-shot blank" />
          )}
          <span class="assist-title">PowOS AI</span>
          <span class="muted assist-sub">{on ? `● live · ${live.value.frames} moments` : s?.text ? "sees your screen" : "…"}</span>
          <button type="button" class={`assist-live ${on ? "on" : ""}`} onClick={() => powos.assist.live(!on)}>
            {on ? "stop" : "live"}
          </button>
          <button type="button" class="assist-open" aria-label="Open in PowOS AI" title="Open in PowOS AI" onClick={() => (powos.ai.open(), powos.assist.close())}>
            <Icon name="arrowTopRight" size={18} />
          </button>
        </div>
        {!on && s?.screenshot && (
          <div class="assist-attach">
            {region.value ? (
              <button type="button" class="chip" onClick={() => ((region.value = null), (stroke.value = []))}>
                the part you circled + the screen ✕
              </button>
            ) : (
              <span class="muted assist-hint">the screen goes along · circle anything above to point at it</span>
            )}
          </div>
        )}
        {/* The one chat - the AI page's own (powai.tsx PageChat, the user 11-01: "same design as the AI page"), this
            conversation's newest, once something's asked here or a card is sent to it - until then the screen above
            stays free to circle. */}
        {(asked.value || talked.value || cardSince()) && <PageChat shown cls="assist-chat" />}
        {/* Talking (assistvoice.tsx): the turn under way, one bubble, its state pill; a tap stops the reply. */}
        <TalkTurn />
        <form
          class="assist-ask"
          onSubmit={(e) => {
            e.preventDefault();
            send();
          }}
        >
          {/* The one pill (bar.tsx Pill, as home's search and PowOS AI's page): three rows, then it scrolls; what's
              heard streams in as it's said, newest in view, and stays editable. */}
          <Pill
            target={mic}
            send
            stop
            sending={sending.value}
            value={hearing(mic) ?? draft.value}
            onInput={(v: string) => {
              takeOver();
              draft.value = v;
            }}
            onPointerDown={() => takeOver()}
            onFocus={() => (takeOver(), powos.keyboard.show())}
            placeholder={speech.value.listening ? "listening…" : (speech.value.error ?? undefined)}
            aria-label="Ask about this screen"
            enterKeyHint="send"
            autocomplete="off"
          />
        </form>
      </div>
      <div class="assist-edge" {...swipe} aria-hidden="true" />
    </div>
  );
}
