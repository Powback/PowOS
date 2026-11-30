/**
 * The main shell's side of the fps meter: this page (home) measures its own rAF frame times - the frames the user sees -
 * and sends them to the status bar's meter (fpsmeter.tsx) through the host (perf.publish -> "perf.sample"), ~4 Hz:
 * { fps, dts: the frame times since the last sample }. Only while the meter is on (store perf.meter, "perf.meter" event)
 * and the page is visible. The rAF callback allocates nothing (a ring); the sample is built 4x a second.
 *
 * Only while something happens (an input, a CSS animation or transition starting on the page, a recording) and IDLE_MS
 * after: a rAF loop is itself a frame every vsync - in an Android WebView it makes the view draw on each one (HWUI's
 * RenderThread, the in-process GPU and viz threads, the IO thread relaying BeginFrames), so a meter that sampled all the
 * time kept home drawing at the display rate while nothing changed (10-30: home and the bar both at rAF 60/s, 182
 * BeginFrames/s each, every other page 0). Going quiet it says {idle: true} once: the bar shows idle instead of falling
 * back to its own frames. Nothing moving draws nothing, so "idle" is the true frame rate then.
 *
 * With a host that has perf.frames (HomeFrames.kt) none of the above runs: the host takes home's frames from its window
 * (FrameMetrics) and sends the samples itself, at most 2/s. The rAF loop here was a main-thread frame every vsync while
 * anything moved - it turned home's compositor-driven page slide into style recalc + commit each vsync (28-34 ms/s, 532
 * rAFs per 12 s of swipes: docs/research/swipe-jank.md). This page only switches the host's sampler on and off (meter on
 * and the page visible); the rAF loop is the fallback for hosts from before it.
 */
import { powos } from "../bridge.ts";
import { onMeter } from "./perfrec.ts";
import { setOverlay } from "./renderoverlay.ts";

const SIZE = 512, SAMPLE_MS = 250, CAP = 40, IDLE_MS = 1500;
// What wakes the sampler: input anywhere on the page, and CSS motion starting (capture: events from any element).
const WAKE = ["pointerdown", "pointermove", "wheel", "keydown", "scroll", "animationstart", "transitionrun"];
const ring = new Float32Array(SIZE);
let head = 0, sent = 0, last = 0, raf = 0, timer = 0, on = false, active = 0, recording = false;
// The host's sampler: undefined = not asked yet, true = it samples (no rAF here), false = an older host (the rAF loop).
let host: boolean | undefined, hostOn = false;
const marks = new Float64Array(240);
let markHead = 0;

function frame(t: number) {
  raf = requestAnimationFrame(frame);
  if (last) { ring[head % SIZE] = t - last; head++; marks[markHead] = t; markHead = (markHead + 1) % marks.length; }
  last = t;
}

/** Frames in the last second, from the marks ring. */
function fpsNow(): number {
  const now = performance.now();
  let n = 0, oldest = now, newest = 0;
  for (let i = 0; i < marks.length; i++) {
    const m = marks[i];
    if (!m || now - m > 1000) continue;
    n++; oldest = Math.min(oldest, m); newest = Math.max(newest, m);
  }
  return n < 2 ? 0 : Math.round((n - 1) * 1000 / Math.max(1, newest - oldest));
}

function sample() {
  const fps = fpsNow();
  const from = Math.max(sent, head - CAP, head - SIZE);
  const dts: number[] = [];
  for (let i = from; i < head; i++) dts.push(Math.round(ring[i % SIZE] * 10) / 10);
  sent = head;
  publish({ fps, dts, at: Date.now() });
  if (!recording && performance.now() - active > IDLE_MS) { stop(); publish({ idle: true, at: Date.now() }); }
}

function publish(v: object) {
  void powos.perf?.publish?.(JSON.stringify(v))?.catch?.(() => {});
}

function stop() {
  cancelAnimationFrame(raf); clearInterval(timer); raf = timer = 0; marks.fill(0); last = 0;
}

/** The host's sampler on while the meter is on and this page visible; off otherwise (it then says gone, as before). */
async function follow() {
  const want = on && !document.hidden;
  if (host === false || want === hostOn) return;
  hostOn = want;
  const ok = await askHost(want);
  if (want) return ok ? hostSamples() : olderHost();
  if (on && document.hidden) publish({ gone: true }); // after the host's stop: no sample of its lands after this
}
/** perf.frames: true = the host samples home's frames now (or stopped them); false = a host without it. */
function askHost(want: boolean): Promise<boolean> {
  const frames = powos.perf?.frames;
  return frames ? frames(want).then((r) => r !== false, () => false) : Promise.resolve(false);
}
function hostSamples() { host = true; stop(); }
/** An older host: this page's rAF loop, as before. */
function olderHost() { hostOn = false; host = false; wake(); }

function run() {
  if (!on || document.hidden) return stop();
  if (host !== false) return; // the host samples (or is being asked)
  if (raf) return;
  sent = head; raf = requestAnimationFrame(frame); timer = window.setInterval(sample, SAMPLE_MS);
}

/** Something happened on the page: sample (again) until it has been quiet for IDLE_MS. */
function wake() {
  active = performance.now();
  if (on && !raf && !document.hidden && host === false) run();
}

/**
 * A meter recording ({rec} in "perf.meter"): perfrec.ts records inputs, state and long frames here. Imported statically:
 * home is the long-lived page, and an on-demand import() of a chunk from the bundle it loaded fails once the shell on
 * disk is updated (the bar, reloaded, runs the new one) - home then never recorded nor answered the bar's stop.
 */
function recorder(v: { on?: boolean; rec?: number; stop?: number; renders?: boolean } | null) {
  try { setOverlay(!!(v?.on && v.renders)); } catch (e) { console.error("render overlay", e); } // the meter's "rs" (renderoverlay.ts)
  // A recording measures every frame of it, idle or not.
  recording = !!v?.rec;
  if (recording) wake();
  try { onMeter(v); } catch (e) { console.error("perfrec", e); }
}

export function startSampler() {
  let heard = false; // the host's event came before the stored value: that one is newer
  powos.on("perf.meter", (v: { on?: boolean; rec?: number; stop?: number; renders?: boolean } | null) => { heard = true; on = !!v?.on; void follow(); if (on) wake(); else stop(); recorder(v); });
  document.addEventListener("visibilitychange", () => {
    void follow();
    if (!document.hidden) return wake();
    stop();
    if (on && host === false) publish({ gone: true }); // the bar measures its own frames while home is away
  });
  for (const t of WAKE) window.addEventListener(t, wake, { capture: true, passive: true });
  powos.store.get<{ on?: boolean; renders?: boolean }>("perf.meter").then((v) => {
    on = !!v?.on; void follow(); if (on) wake(); setOverlay(!!(on && v?.renders));
    if (!heard) try { onMeter(on ? { on: true } : null); } catch (e) { console.error("perfrec", e); } // armed from the start: the pre-roll (perfrec.ts)
  }, () => {});
}
