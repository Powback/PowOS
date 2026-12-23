/**
 * Status-bar FPS meter + tap-to-record perf trace. Off by default (store "perf.meter" = {on:true}).
 * Stable by construction: the component renders its DOM once and is then only touched imperatively (a text node and a
 * canvas), never re-rendered per frame; fixed width + tabular digits; the rAF loop does no allocation (ring buffers);
 * home's frames come as samples (the host's FrameMetrics, ~2/s) and redraw the text (only when the number changes) and
 * the sparkline as they come; the bar's own loop (text 3 Hz, sparkline 10 Hz) only while home isn't reporting or recording.
 * Asleep while the main shell says it is idle ({idle} samples, fpssample.ts): no rAF loop, no redraws - the bar's own
 * loop was a frame every vsync for a meter showing a home that drew nothing (10-30, the idle WebView load).
 */
import { useEffect, useRef } from "preact/hooks";
import { powos } from "../bridge.ts";
import { m as main, mring, MRING, FRESH_MS, mainFresh, onSample, beginMain, endMain } from "./fpsmain.ts";
import { loafEntry, type Loaf } from "./loaf.ts";
import { rendersSummary } from "./renderscan.ts";
import type { FrontPresents, NativePerf } from "../types.ts";

// The first SETTLE_MS after the tap are the meter's own UI reacting (REC label, panel/graph opening): not recorded.
const SETTLE_MS = 300;
const RING = 90, MAX_REC_MS = 120_000, MAX_FRAMES = 20_000, MAX_EVENTS = 300, STORE = "perf.meter";
const ring = new Float32Array(RING);
let head = 0, filled = 0, last = 0, raf = 0, enabled = false;
const marks = new Float64Array(240); // frame end times of roughly the last second (ring, for fps)
let markHead = 0;

// Recording: preallocated, bounded.
let rec = false, recStart = 0, settleAt = 0, settleTimer = 0, recT = new Float32Array(0), recDt = new Float32Array(0), recN = 0;
let events: ({ kind: string; start: number; dur: number; blocking?: number } & Partial<Loaf>)[] = [];
// Home's side of the recording (perfrec.ts): started by {rec} in "perf.meter", its detail comes back in parts.
let recId = 0, homeParts: string[] = [], homeGot = 0, homeDone: (() => void) | null = null;
type Part = { rec?: number; recPart?: number; of?: number; data?: string };
/** A part of the current recording, with a sane count (at most 400 parts). */
function validPart(s: Part): s is Part & { of: number; data: string } {
  return s.rec === recId && Number(s.of) > 0 && Number(s.of) <= 400 && typeof s.data === "string";
}
type Parts = { parts: string[]; got: number };
/** One part into [e] (a new count starts it over). */
function addPart(e: Parts, s: Part & { of: number; data: string }) {
  if (e.parts.length !== s.of) { e.parts = new Array(s.of).fill(""); e.got = 0; }
  const i = Number(s.recPart);
  if (i >= 0 && i < s.of && !e.parts[i]) { e.parts[i] = s.data; e.got++; }
}
function onPart(s: Part) {
  if (!validPart(s)) return;
  const e = { parts: homeParts, got: homeGot };
  addPart(e, s);
  homeParts = e.parts; homeGot = e.got;
  if (allIn()) homeDone?.();
}
// The surfaces' own pages (renderfollow.ts: shade, pull, lock, recents, assist): each says hello when the recording
// starts, then sends its render scan's section in parts at the end. The stop waits for every one that said hello.
const MAX_SURFACES = 12;
let surfaceParts = new Map<string, Parts>();
/** The surface's entry (made on its first message: its hello), or null when it isn't this recording's or one too many. */
function surfaceOf(s: Part & { surface?: unknown }): Parts | null {
  if (s.rec !== recId || typeof s.surface !== "string") return null;
  const e = surfaceParts.get(s.surface);
  if (e || surfaceParts.size >= MAX_SURFACES) return e ?? null;
  const made = { parts: [], got: 0 };
  surfaceParts.set(s.surface, made);
  return made;
}
function onSurface(s: Part & { surface?: unknown; hello?: boolean }) {
  const e = surfaceOf(s);
  if (!e || s.hello || !validPart(s)) return;
  addPart(e, s);
  if (allIn()) homeDone?.();
}
const complete = (e: Parts) => e.got > 0 && e.got === e.parts.length;
/** Home's detail and every surface that said hello are in. */
function allIn() {
  return homeGot > 0 && homeGot === homeParts.length && [...surfaceParts.values()].every(complete);
}
/** Each surface's renders section (renderscan.ts renderReport), or why there is none. */
function takeSurfaces() {
  const out: Record<string, Parameters<typeof rendersSummary>[0]> = {};
  for (const [name, e] of surfaceParts) {
    try { out[name] = complete(e) ? JSON.parse(e.parts.join("")) : { error: `${name} said hello but its renders didn't all come (${e.got}/${e.parts.length} parts in 3 s)` }; }
    catch (err) { out[name] = { error: `${name}'s renders unreadable: ${err}` }; }
  }
  surfaceParts = new Map();
  return Object.keys(out).length ? out : undefined;
}
/** The summary's surfaces entry: each surface's renders as rendersSummary puts home's. */
function surfacesSummary(surfaces: ReturnType<typeof takeSurfaces>) {
  return surfaces && Object.fromEntries(Object.entries(surfaces).map(([k, r]) => [k, rendersSummary(r)]));
}
/** What home's long frames were made of (the summary's few lines; the full list is in `home.loaf`). */
/** v2 (perfrec.ts frameVerdicts): each long frame's verdict, scripts, Preact handlers, components and JS stacks. */
function verdicts(home: HomeDetail & { frames: { verdict: string }[] }) {
  const js = home.js?.error ?? home.js?.selfTop?.slice(0, 8).map((x) => `${x.ms}ms ${x.at}`);
  return { preRollMs: home.preRollMs ?? 0, longFrames: home.frames.slice(0, 6), jsSelfTop: js, inputs: home.inputs?.length ?? 0, transitions: home.state?.length ?? 0 };
}
type HomeDetail = { loaf?: Loaf[]; inputs?: unknown[]; state?: unknown[]; frames?: { verdict: string }[]; preRollMs?: number;
  js?: { selfTop?: { ms: number; at: string }[]; error?: string } };
function attribution(home: HomeDetail | undefined) {
  if (!home) return undefined;
  if (home.frames) return verdicts(home as HomeDetail & { frames: { verdict: string }[] });
  const top = [...(home.loaf ?? [])].sort((a, b) => b.dur - a.dur).slice(0, 5).map((l) => {
    const end = l.start + l.dur, s = [...l.scripts].sort((a, b) => b.dur - a.dur)[0];
    return { start: l.start, dur: l.dur, script: l.scripts.reduce((x, y) => x + y.dur, 0), styleLayout: l.style ? end - l.style : 0,
      render: l.render ? end - l.render : 0, top: s ? `${s.type} ${s.invoker} ${s.src}${s.fn ? ":" + s.fn : ""} ${s.dur}ms forced ${s.forced}ms` : "" };
  });
  return { longFrames: top, inputs: home.inputs?.length ?? 0, transitions: home.state?.length ?? 0 };
}
/** The summary's home entry: its attribution, or why there is none. */
function homeLine(home: (NonNullable<Parameters<typeof attribution>[0]> & { missed?: string; error?: string }) | undefined) {
  return home?.missed ?? home?.error ?? attribution(home) ?? "no detail from home (older shell there, or it didn't answer in 3 s)";
}
/**
 * The host's main-thread blocks (perf.native) on the recording's clock: `start` ms from the settle point like every other
 * time here (the host gives epoch ms). The UI thread is the WebView's draw thread, so these are the stalls with no script.
 * The settle point's wall-clock time is read back from now, not from performance.timeOrigin: performance.now() stands
 * still while the phone is suspended, so timeOrigin + now() falls behind the host's clock by all the sleep since the
 * page loaded (perf-1796845416594: the lock screen's stall at 30 s was filed at 1310 s of a 120 s recording).
 */
export function nativeSection(n: NativePerf | true | null | undefined, from: number) {
  if (!n || n === true) return undefined;
  const zero = Date.now() - (performance.now() - from), rel = (at: number) => Math.round(at - zero);
  return {
    thresholdMs: n.thresholdMs, chromeTrace: n.chromeTrace, blocks: n.blocks.map((b) => ({ start: rel(b.at), ...b })), frameGaps: n.frameGaps.map((g) => ({ start: rel(g.at), ...g })),
    frames: n.frames && { count: n.frames.count, missed: n.frames.missed, slow: n.frames.slow.map((f) => ({ start: rel(f.at), ...f })) },
  };
}
/** Stops the host's side of the recording and reads it (undefined: an older host). */
async function stopNative(from: number) {
  return nativeSection(await powos.perf?.native?.(false).catch(() => null), from);
}
/** The summary's native entry: the longest blocks with their cause, or why there are none. */
function nativeLine(n: ReturnType<typeof nativeSection>) {
  if (!n) return "no native section (host without perf.native)";
  // The slow frames' longest phase (FrameMetrics) and what the gaps were waiting in: names the thread for a stall with no block.
  const phases = ["delay", "input", "animation", "layout", "draw", "sync", "command", "swap", "gpu"] as const;
  const slow = [...(n.frames?.slow ?? [])].sort((a, b) => b.ms - a.ms).slice(0, 5).map((f) => {
    const top = phases.reduce((m, p) => ((f[p] ?? 0) > (f[m] ?? 0) ? p : m), phases[0]);
    return { start: f.start, ms: f.ms, phase: top, phaseMs: f[top] ?? 0 };
  });
  const gapSeen = [...n.frameGaps].sort((a, b) => b.ms - a.ms).slice(0, 3).map((g) => ({ start: g.start, ms: g.ms, seen: g.seen?.slice(0, 3) ?? [] }));
  return { chromeTrace: n.chromeTrace ?? "host without a Chrome trace", frames: n.frames ? { count: n.frames.count, missed: n.frames.missed, slow } : null, gapSeen, blocks: n.blocks.length, gaps: n.frameGaps.length, longest: [...n.blocks].sort((a, b) => b.ms - a.ms).slice(0, 5)
    .map((b) => ({ start: b.start, ms: b.ms, msg: b.msg, bridge: b.bridge ?? null, lastCall: b.lastCall ?? null, lastCallAgoMs: b.lastCallAgoMs ?? null, stack: b.stack?.split(" < ").slice(0, 8).join(" < ") ?? null })) };
}
let po: PerformanceObserver | null = null;
let ui: { root: HTMLElement; num: HTMLElement; cv: HTMLCanvasElement; ctx: CanvasRenderingContext2D | null; label: HTMLElement; rs: HTMLElement } | null = null;
let timer = 0, stopTimer = 0, busy = false;

function frame(t: number) {
  raf = requestAnimationFrame(frame);
  if (last) {
    const dt = t - last;
    ring[head] = dt; head = (head + 1) % RING; if (filled < RING) filled++;
    marks[markHead] = t; markHead = (markHead + 1) % marks.length;
    if (rec && t >= settleAt && recN < MAX_FRAMES) { recT[recN] = t - recStart; recDt[recN] = dt; recN++; }
  }
  last = t;
}

function fpsNow(): number {
  const now = performance.now();
  let n = 0, oldest = now;
  for (let i = 0; i < marks.length; i++) { const m = marks[i]; if (m && now - m <= 1000) { n++; if (m < oldest) oldest = m; } }
  if (n < 2) return 0;
  return Math.round((n - 1) * 1000 / Math.max(1, marks[(markHead + marks.length - 1) % marks.length] - oldest));
}

let shownFps = -1, shownRec = "";
// Resolve theme tokens outside the drawing loop; refresh when PowOS changes the theme.
let graphColors = ["", "", ""];
function readGraphColors() {
  const style = getComputedStyle(document.documentElement);
  graphColors = ["red", "yellow", "green"].map((name) => style.getPropertyValue(`--color-${name}`).trim());
}
function drawGraph(cv: HTMLCanvasElement, ctx: CanvasRenderingContext2D) {
  const w = cv.width, h = cv.height, bw = w / RING, fromMain = mainFresh();
  const r = fromMain ? mring : ring, hd = fromMain ? main.head : head, fl = fromMain ? main.filled : filled;
  ctx.clearRect(0, 0, w, h);
  for (let i = 0; i < fl; i++) {
    const dt = r[(hd - fl + i + MRING) % MRING];
    ctx.fillStyle = graphColors[dt > 33.5 ? 0 : dt > 18 ? 1 : 2];
    const bh = Math.max(1, Math.min(1, dt / 50) * h); // 50 ms = full height
    ctx.fillRect((RING - fl + i) * bw, h - bh, Math.max(1, bw - 0.4), bh);
  }
}

// Home away (a game in front): the front PowOS window's own rate - its surface's presents (native_consumer.c's
// queueBuffer count, host "perf.front"), polled at 1 Hz; -1 = none yet (a dash). Undrawn presents go in the tooltip.
let game = -1, gameUndrawn = 0, gameTimer = 0, gamePrev: FrontPresents | null = null;
/** Presents and undrawn per second between two samples of the same window, or undefined (another window, no time). */
function rates(p: FrontPresents, prev: FrontPresents | null) {
  const dt = prev ? p.at - prev.at : 0;
  if (!prev || p.id !== prev.id || dt <= 0 || p.presented < prev.presented) return undefined;
  return { fps: Math.round((p.presented - prev.presented) * 1000 / dt), undrawn: Math.round((p.undrawn - prev.undrawn) * 1000 / dt) };
}
function frontPresents(): Promise<FrontPresents | null> {
  const front = powos.perf?.front;
  return front ? front().catch(() => null) : Promise.resolve(null);
}
async function pollGame() {
  const p = await frontPresents();
  if (!gameTimer) return;
  const r = p && rates(p, gamePrev);
  if (!p) game = -1;
  else if (r) { game = r.fps; gameUndrawn = r.undrawn; }
  gamePrev = p;
  if (!ui) return;
  ui.root.title = p && game >= 0 ? `window ${p.id}: ${game} presents/s, ${gameUndrawn}/s not drawn` : "";
  drawText(ui);
}
function startGame() {
  if (gameTimer || !powos.perf?.front) return;
  gamePrev = null; game = -1;
  gameTimer = window.setInterval(() => void pollGame(), 1000);
  void pollGame();
}
function stopGame() {
  if (!gameTimer) return;
  clearInterval(gameTimer); gameTimer = 0; gamePrev = null; game = -1;
  if (ui) ui.root.title = "";
}

/** The number to show: home's, the bar's own, the front game's, or -2 = home away and no game rate yet (a dash). */
function shownNumber(): number {
  if (main.gone && !raf) return game >= 0 ? game : -2;
  if (mainFresh()) return main.fps;
  return raf ? fpsNow() : -2;
}

function drawText(u: NonNullable<typeof ui>) {
  const f = shownNumber();
  if (f !== shownFps) { shownFps = f; u.num.textContent = f < 0 ? "\u2007\u2007\u2013" : String(f).padStart(3, "\u2007"); }
  const label = rec ? `REC ${Math.floor((performance.now() - recStart) / 1000)}s` : arming ? "ARM" : busy ? "SEND" : "";
  if (label !== shownRec) { shownRec = label; u.label.textContent = label; u.root.classList.toggle("rec", rec); }
}

function tick(count: number) {
  if (!ui) return;
  if (ui.ctx) drawGraph(ui.cv, ui.ctx);
  if (count % 3 === 0) drawText(ui);
}

/** Home away (an app/game in front): not the bar's own frames - the front window's presents (pollGame). */
function followGame() {
  if (enabled && !unseen() && main.gone && !rec) startGame(); else stopGame();
}

/**
 * The bar's own rAF loop runs only while a recording does. It also ran while home wasn't reporting, and a bar loaded after
 * home was covered never hears that it is: behind the lock face it asked for ~70 frames/s and repainted its graph 10/s,
 * ~45 % of a core for a number (12-23, traces of the user's own use: "everything is super unresponsive"). No report = a dash. Home's
 * samples (the host's FrameMetrics, HomeFrames.kt; or an older home's rAF sampler) redraw the meter as they come - at most
 * ~2-4/s, never per frame: the loop here was a second main-thread frame every vsync during home's slides and its graph a
 * status-bar repaint 15/s (84 extra SF frames per 6 swipes, docs/research/swipe-jank.md). Home idle: the meter shows 0.
 */
let staleTimer = 0;
/** Whether the bar's own loop runs (the gate's check: never without a recording). */
export const loopRunning = () => raf !== 0;
function follow() {
  followGame();
  if (!enabled || unseen()) return;
  clearTimeout(staleTimer);
  if (rec) return start();
  if (raf) stopLoop();
  redraw();
  // Home stopped reporting mid-motion (its page gone): a dash once its samples are stale.
  if (!main.idle && mainFresh()) staleTimer = window.setTimeout(follow, FRESH_MS + 50);
}
function redraw() {
  if (!ui) return;
  if (ui.ctx) drawGraph(ui.cv, ui.ctx);
  drawText(ui);
}

function start() {
  if (raf) return;
  last = 0; raf = requestAnimationFrame(frame);
  let c = 0; timer = window.setInterval(() => tick(c++), 100);
}
function stopLoop() {
  cancelAnimationFrame(raf); raf = 0; clearInterval(timer); timer = 0; shownFps = -1; marks.fill(0); filled = 0;
}
function setEnabled(on: boolean) {
  if (on === enabled) return;
  enabled = on;
  if (ui) ui.root.hidden = !on;
  if (on && !unseen()) follow(); else { stopLoop(); stopGame(); }
  window.dispatchEvent(new Event("fps-layout"));
}
/**
 * The screen off (host "system.screen" {on:false}, StatusChrome.kt) or this page hidden: nothing the user sees is drawn,
 * so there are no frames to measure. A recording ends there - the trace of 12-09 (perf-1796845416594) ran 93 s on with
 * the screen off: the bar's WebView, never told, still asked for frames that were never drawn, Chromium skipped its
 * BeginFrames (SendBeginFrame_skipped ~59/s, DrawFn_DrawGL 0) and rAF came ever slower, 60 -> 770 ms ("slows to ~1 fps
 * and keeps getting worse"); main thread ~95% idle, no leak. The loop stops too, and starts again when it is back.
 */
let screenOff = false;
const unseen = () => document.hidden || screenOff;
function seenChanged() {
  if (!enabled) return;
  if (unseen()) {
    if (rec && !busy) void endRecord(`${screenOff ? "screen off" : "page hidden"} at ${Math.round((performance.now() - settleAt) / 100) / 10} s: the recording ends there (nothing is drawn, no frames to measure)`);
    else if (!rec) { stopLoop(); stopGame(); }
  } else if (!rec) follow();
}
document.addEventListener("visibilitychange", seenChanged);
function onScreen(v: { on?: boolean } | null) {
  const off = v?.on === false;
  if (off === screenOff) return;
  screenOff = off;
  seenChanged();
}

async function readSetting() {
  const v = await powos.store.get<{ on?: boolean; renders?: boolean }>(STORE).catch(() => null);
  setEnabled(!!v?.on); showOverlay(v?.on && v.renders);
}
/** Turn the meter on/off (persisted). Other windows pick it up within a few seconds. */
export function setMeter(on: boolean) { setEnabled(on); void powos.store.set(STORE, { on }).catch(() => {}); }

// The render scan's live overlay on home and the surfaces' pages (renderoverlay.ts; renderfollow.ts): {renders} in "perf.meter", flipped by the meter's "rs".
let overlay = false;
function showOverlay(v: unknown) {
  overlay = !!v;
  ui?.rs.classList.toggle("on", overlay);
  ui?.rs.setAttribute("aria-checked", String(overlay));
}
function toggleOverlay(e: Event) {
  e.stopPropagation(); // not a record tap
  showOverlay(!overlay);
  void powos.store.set(STORE, rec ? { on: true, rec: recId, renders: overlay } : { on: true, renders: overlay }).catch(() => {});
}

function observe() {
  events = [];
  try {
    po = new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        if (events.length >= MAX_EVENTS) break;
        if (e.startTime < settleAt) continue; // the meter's own opening
        events.push(e.entryType === "long-animation-frame" ? { kind: e.entryType, ...loafEntry(e, recStart) }
          : { kind: e.entryType, start: Math.round(e.startTime - recStart), dur: Math.round(e.duration) });
      }
    });
    for (const type of ["longtask", "long-animation-frame"]) { try { po.observe({ type, buffered: false }); } catch { /* not supported */ } }
  } catch { po = null; }
}

function pct(sorted: number[], p: number) { return sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] : 0; }

export function summarise({ t, dt, n, evs, durMs, mode }: { t: Float32Array; dt: Float32Array; n: number; evs: typeof events; durMs: number; mode: string }) {
  const fps: number[] = [], worst: { at: number; ms: number }[] = [];
  for (let i = 0; i < n; i++) { fps.push(1000 / Math.max(1, dt[i])); worst.push({ at: Math.round(t[i]), ms: Math.round(dt[i] * 10) / 10 }); }
  fps.sort((a, b) => a - b);
  worst.sort((a, b) => b.ms - a.ms);
  const jank = (() => { let j = 0; for (let i = 0; i < n; i++) if (dt[i] > 33.4) j++; return j; })();
  const r = (x: number) => Math.round(x * 10) / 10;
  return {
    mode, durationMs: Math.round(durMs), frames: n, capped: n >= MAX_FRAMES,
    fps: { p50: r(pct(fps, 0.5)), p5: r(pct(fps, 0.05)), min: r(fps[0] ?? 0) },
    jank, worstFrames: worst.slice(0, 10),
    longTasks: [...evs].sort((a, b) => b.dur - a.dur).slice(0, 10).map(({ kind, start, dur, blocking }) => ({ kind, start, dur, blocking })),
  };
}

/**
 * Who started this recording: "verify" when a check started it (tools/phone/verify/perf-scenarios.sh sets
 * window.__perfSource = "verify" on the bar's page in the same CDP eval as its click on the meter; a finger can't), else
 * "user". One-shot: read and cleared at the record's start. A check's trace is saved as before (the check reads it) but
 * filed nowhere - no PowOS AI ask, no mail (f428: perf-scenarios' recordings came in as the user's perf reports).
 */
export function takeSource(): "verify" | "user" {
  const w = window as { __perfSource?: string };
  const s = w.__perfSource === "verify" ? "verify" : "user";
  delete w.__perfSource;
  return s;
}
let recSource: "verify" | "user" = "user";

/**
 * The trace's warm-up, before the recording counts anything. The host's Chrome trace carries V8's sampler
 * (WebTrace.kt), whose start logs every compiled function in a V8 interrupt on the pages' main thread (one renderer for
 * every WebView of the app): home froze ~690 ms right after the record tap (perf-1795459754955.trace.json), and that
 * was the recording's worst frame. So the host's side starts first; this page's timers then run JS in that renderer
 * (which takes the interrupt) until a stall shows it happened, or WARM_MAX_MS. The window stays in the trace, named by
 * a user-timing measure; the frames, long tasks and renders count from after it (settleAt), so it is never a user's frame.
 */
const WARM_MAX_MS = 1500, WARM_STALL_MS = 120, WARM_MARK = "powos perf: profiler warm-up (not counted)";
let arming = false;
let warm: { ms: number; stallMs: number; seen: boolean } | null = null;
async function armTrace(): Promise<{ ms: number; stallMs: number; seen: boolean } | null> {
  const native = powos.perf?.native;
  if (!native) return null;
  const at = performance.now();
  arming = true;
  if (ui) drawText(ui);
  try {
    if ((await native(true).catch(() => null)) == null) return null;
    let last = performance.now(), stall = 0;
    while (performance.now() - at < WARM_MAX_MS) {
      await new Promise((r) => setTimeout(r, 16));
      const now = performance.now(), gap = now - last - 16;
      last = now;
      stall = Math.max(stall, gap);
      if (gap > WARM_STALL_MS) break;
    }
    const end = performance.now();
    try { performance.measure(WARM_MARK, { start: at, end }); } catch { /* no user timing */ }
    return { ms: Math.round(end - at), stallMs: Math.round(stall), seen: stall > WARM_STALL_MS };
  } finally {
    arming = false;
  }
}

async function beginRecord() {
  recSource = takeSource();
  busy = true;
  warm = await armTrace();
  busy = false;
  recStart = performance.now(); settleAt = recStart + SETTLE_MS; recN = 0;
  recT = new Float32Array(MAX_FRAMES); recDt = new Float32Array(MAX_FRAMES);
  observe(); rec = true;
  settleTimer = window.setTimeout(() => { if (rec) beginMain(); }, SETTLE_MS); // home's frames, from the same point
  recId = Date.now(); homeParts = []; homeGot = 0; surfaceParts = new Map();
  void powos.store.set(STORE, { on: true, rec: recId, renders: overlay }).catch(() => {});
  if (!raf) start();
  stopTimer = window.setTimeout(() => void toggleRecord(), MAX_REC_MS);
}

/** The trace saved (perf.save, which mails the coordinator unless source is "verify") and, for a user's, sent to PowOS AI. */
export async function saveAndSend(full: object, sum: object, source: "verify" | "user" = "user") {
  let path: string | null = null;
  try { path = (await powos.perf?.save?.(JSON.stringify({ ...full, source }))) ?? null; } catch { path = null; }
  if (source === "verify") return path;
  const text = `Perf trace (fps meter, tapped record/stop). ${path ? `Full data: ${path}` : "Full data could not be saved (host has no perf.save yet)."}\n` +
    "```json\n" + JSON.stringify(sum) + "\n```";
  try { await powos.ai.send(text, false); } catch (e) { console.error("perf send failed", e); }
  return path;
}

/** Home's render scan (renderscan.ts) out of its detail: the trace's own "renders" section, not there twice. */
function takeRenders(home: Record<string, unknown> | undefined) {
  const r = home?.renders as Parameters<typeof rendersSummary>[0];
  if (home) delete home.renders;
  return r;
}

/** The recording's own loop ends (follow); ended by the screen off: no loop until it is back (seenChanged). */
function afterRecord() {
  follow();
  if (unseen()) { stopLoop(); stopGame(); }
}

/** [ended]: why it ended before its stop (the summary's "ended"; undefined = a stop tap or the 120 s cap - not saved). */
async function endRecord(ended?: string) {
  rec = false; busy = true; clearTimeout(stopTimer); clearTimeout(settleTimer); po?.disconnect(); po = null;
  const durMs = Math.max(0, performance.now() - settleAt), n = recN;
  const mode = new URLSearchParams(location.search).get("mode") ?? "?";
  const mn = endMain(), fromMain = mn.n > 1;
  const native = await stopNative(settleAt);
  void powos.store.set(STORE, { on: true, stop: recId, renders: overlay }).catch(() => {}); // home stops and sends its detail (or why not)
  await new Promise<void>((r) => { homeDone = r; setTimeout(r, allIn() ? 0 : 3000); });
  homeDone = null;
  let home: ({ loaf?: Loaf[]; inputs?: unknown[]; state?: unknown[]; missed?: string; error?: string } & Record<string, unknown>) | undefined;
  try { home = homeGot && homeGot === homeParts.length ? JSON.parse(homeParts.join("")) : undefined; } catch { home = undefined; }
  homeParts = []; homeGot = 0;
  const sum = fromMain ? summarise({ ...mn, evs: events, durMs, mode: `main shell (home), ${mode} bar recorded` })
    : summarise({ t: recT, dt: recDt, n, evs: events, durMs, mode: `${mode} window only, main shell not reporting (${powos.host})` });
  const renders = takeRenders(home), surfaces = takeSurfaces();
  Object.assign(sum, { ended, settle: SETTLE_MS, warmup: warmLine(warm), home: homeLine(home), native: nativeLine(native), renders: rendersSummary(renders),
    surfaces: surfacesSummary(surfaces) });
  const full = { summary: sum, main: fromMain ? { frameDeltas: Array.from(mn.dt, (x) => Math.round(x * 10) / 10) } : undefined, when: new Date().toISOString(), ua: navigator.userAgent, dpr: devicePixelRatio,
    frameTimes: Array.from(recT.subarray(0, n), (x) => Math.round(x)), frameDeltas: Array.from(recDt.subarray(0, n), (x) => Math.round(x * 10) / 10), events, home, native, renders, surfaces };
  recT = new Float32Array(0); recDt = new Float32Array(0);
  await saveAndSend(full, sum, recSource);
  busy = false;
  afterRecord();
  if (ui) drawText(ui); // clear the SEND label
}

async function toggleRecord() {
  if (busy) return;
  if (rec) await endRecord(); else await beginRecord();
}

/** The summary's warm-up entry: how long the trace's start took before the recording began, and its stall. */
function warmLine(w: typeof warm) {
  if (!w) return "no warm-up (host without perf.native)";
  return { ms: w.ms, stallMs: w.stallMs, note: w.seen ? `the trace's V8 sampler start stalled the pages ${w.stallMs} ms before the recording began: not counted (trace: "${WARM_MARK}")` : "no stall seen while the trace started" };
}

export function FpsMeter() {
  const root = useRef<HTMLButtonElement>(null), num = useRef<HTMLSpanElement>(null), cv = useRef<HTMLCanvasElement>(null), label = useRef<HTMLSpanElement>(null), rs = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    ui = { root: root.current!, num: num.current!, cv: cv.current!, ctx: cv.current!.getContext("2d"), label: label.current!, rs: rs.current! };
    readGraphColors();
    const themeChanges = new MutationObserver(readGraphColors);
    themeChanges.observe(document.documentElement, { attributes: true, attributeFilter: ["style", "class"] });
    ui.root.hidden = !enabled;
    void readSetting();
    const poll = window.setInterval(() => { if (!rec) void readSetting(); }, 30000); // backstop; the host pushes changes
    const offs = [powos.on("perf.meter", (v: { on?: boolean; renders?: boolean } | null) => { setEnabled(!!v?.on); showOverlay(v?.on && v.renders); }), powos.on("system.screen", onScreen), powos.on("perf.sample", (s: ({ recPart?: number } & Parameters<typeof onSample>[0]) | null) => s && "surface" in s ? onSurface(s) : s && "recPart" in s ? onPart(s) : (onSample(s), follow()))];
    return () => { themeChanges.disconnect(); clearInterval(poll); offs.forEach((o) => o()); ui = null; };
  }, []);
  // Rendered always (hidden while off) so the node and canvas are stable; the bar never re-renders it per frame.
  return <button ref={root} class="fps-meter" data-action="fps" aria-label="FPS meter, tap to record a perf trace"
    onClick={() => void toggleRecord()}>
    <canvas ref={cv} width={90} height={16} aria-hidden="true" />
    <span class="fps-num" ref={num}>{"   "}</span><span class="fps-unit">fps</span>
    <span class="fps-rec" ref={label} />
    <span class="fps-rs" ref={rs} role="switch" aria-label="render scan overlay on home and every surface" onClick={toggleOverlay}>rs</span>
  </button>;
}
