// CDP to the PowOS shell's WebView pages (run by tools/phone/cdp.sh inside powos-vadb's network, port 9333 forwarded).
//   pages                      the pages (url, title)
//   target [suffix]            the page eval/profile would pick (several can match: the attached, visible one wins)
//   eval <suffix> <expr>       evaluate in the page whose url ends with <suffix> ("" = home: the url without ?mode)
//   profile [secs] [page]       the page JS CPU profile: self and inclusive ms/s per function
//   net [secs=10]               per page: WebSocket frames (by socket URL) and requests per second
//   raster [secs=10]            the busiest renderer/GPU/viz trace events (what draws per frame at rest)
//   layers [secs=10] [page=home]  each layer the page repaints (element, size, [cc layer id], when) and its big layers; its tile rasters by layer
//   long [secs=10] [page=home]    each main-thread task of 12 ms or more and what it was made of (a frame that came late)
//   idle [secs=20] [suffix]    what every page (or one) does while nothing happens: frames, paints, layouts, style
//                              recalcs, script time, timers and the CSS/Web animations running - from a devtools.timeline
//                              trace and Performance.getMetrics deltas. An idle page should show 0 frames and 0 paints.
// Read-only: nothing is drawn on the phone's screen (no paint flashing overlay).
const [cmd = "pages", a1, a2] = process.argv.slice(2);
const PORT = process.env.CDP_PORT ?? "9333";
// A hard deadline for the whole run: an eval on a frozen/hidden WebView (or a promise that never settles) otherwise
// waits forever - 2026-10-22 four such runs sat in bun containers for up to 31 h at ~80% of a Mac core each. Measuring
// commands get their own duration + 60 s; anything else 120 s. CDP_TIMEOUT_S overrides (a deliberate long watch).
//   serve                      e2e sessions (verify/ww-lib.sh sess_start): evals read from stdin, one after another,
//                              each "<tag>\t<page>\t<bytes>\n<expression>"; answered "<text>\n\x01<tag> <rc>\n" (a string
//                              as is, else JSON; rc 3 = no devtools endpoint, nothing evaluated). One process and one
//                              socket per page for a whole journey part, instead of a docker exec + bun start per eval.
if (cmd !== "serve") {
  const secs = Number([a1, a2].find((x) => x !== undefined && /^\d+$/.test(x)) ?? 0);
  const limit = Number(process.env.CDP_TIMEOUT_S ?? (secs ? secs + 60 : 120));
  setTimeout(() => (console.log(`cdp: no answer within ${limit} s - gave up (CDP_TIMEOUT_S to wait longer)`), process.exit(124)), limit * 1000);
}

type Page = { url: string; title: string; webSocketDebuggerUrl: string; type: string };
// rc 3 = the devtools endpoint didn't answer (a stale forward: the app's pid changed) - nothing was evaluated, so
// cdp.sh may re-forward and run the same call again (its forward cache).
let pages: Page[] = [];
if (cmd !== "serve") {
  try {
    pages = (await (await fetch(`http://127.0.0.1:${PORT}/json`)).json()).filter((p: Page) => p.type === "page");
  } catch (e) {
    console.log(`cdp: no devtools endpoint on port ${PORT} (${e})`);
    process.exit(3);
  }
}
const short = (u: string) => (u.match(/[?&]mode=([^&]+)/)?.[1] ?? (u.includes("index.html") ? "home" : u.slice(-40)));

class Session {
  ws: WebSocket;
  id = 0;
  waits = new Map<number, (v: any) => void>();
  events: ((m: any) => void)[] = [];
  open: Promise<void>;
  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.open = new Promise((r, e) => ((this.ws.onopen = () => r()), (this.ws.onerror = e)));
    this.ws.onmessage = (m) => {
      const d = JSON.parse(String(m.data));
      if (d.id && this.waits.has(d.id)) this.waits.get(d.id)!(d), this.waits.delete(d.id);
      else this.events.forEach((f) => f(d));
    };
  }
  send(method: string, params: object = {}): Promise<any> {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((r) => this.waits.set(id, r));
  }
  async eval(expression: string) {
    const d = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    return d.result?.result?.value ?? d.result?.exceptionDetails?.exception?.description ?? d;
  }
}

// Several pages can match one name (a home page left by a recreated activity, a web window on the shell's url): the
// target resolved fresh per call is the live one - Android WebView's description says per page whether its view is
// attached and visible: attached + non-empty first, then visible, then the list's order.
const desc = (p: Page) => {
  try {
    return JSON.parse((p as any).description || "{}");
  } catch {
    return {};
  }
};
const rank = (p: Page) => {
  const d = desc(p);
  return (d.attached && !d.empty ? 2 : 0) + (d.visible ? 1 : 0);
};
const pick = (suffix: string) =>
  pages
    .filter((p) => (suffix === "" ? short(p.url) === "home" : suffix ? p.url.endsWith(suffix) || short(p.url) === suffix : true))
    .map((p, i) => ({ p, i, r: rank(p) }))
    .sort((a, b) => b.r - a.r || a.i - b.i)
    .map((x) => x.p);

if (cmd === "target") {
  // target [suffix]: the page eval would use, and why (its devtools description) - one line, "" = home.
  const [p] = pick(a1 ?? "");
  if (!p) (console.log("no page", pages.map((x) => x.url)), process.exit(1));
  console.log(p.url, JSON.stringify(desc(p)));
  process.exit(0);
}

if (cmd === "pages") {
  for (const p of pages) console.log(short(p.url).padEnd(10), p.url);
  process.exit(0);
}

if (cmd === "serve") {
  // Bounded: a session whose caller died without closing stdin ends by itself (CDP_SERVE_LIFE_S, a part's budget x 2).
  setTimeout(() => process.exit(0), Number(process.env.CDP_SERVE_LIFE_S ?? 900) * 1000);
  const limit = Number(process.env.CDP_TIMEOUT_S ?? 30);
  const socks = new Map<string, Session>();
  const one = async (page: string, expr: string): Promise<[string, number]> => {
    try {
      pages = (await (await fetch(`http://127.0.0.1:${PORT}/json`)).json()).filter((p: Page) => p.type === "page");
    } catch (e) {
      return [`cdp: no devtools endpoint on port ${PORT} (${e})`, 3];
    }
    const [p] = pick(page);
    if (!p) return [`no page ${JSON.stringify(pages.map((x) => x.url))}`, 1];
    let s = socks.get(p.webSocketDebuggerUrl);
    if (!s || s.ws.readyState > 1) socks.set(p.webSocketDebuggerUrl, (s = new Session(p.webSocketDebuggerUrl)));
    try {
      await s.open;
    } catch (e) {
      socks.delete(p.webSocketDebuggerUrl);
      return [`cdp: page socket failed (${e})`, 1];
    }
    const v = await s.eval(expr);
    return [typeof v === "string" ? v : JSON.stringify(v), 0];
  };
  let buf = Buffer.alloc(0);
  for await (const chunk of Bun.stdin.stream()) {
    buf = Buffer.concat([buf, Buffer.from(chunk)]);
    for (;;) {
      const nl = buf.indexOf(10);
      if (nl < 0) break;
      const [tag, page, len] = buf.subarray(0, nl).toString().split("\t");
      const n = Number(len);
      if (buf.length < nl + 1 + n) break;
      const expr = buf.subarray(nl + 1, nl + 1 + n).toString();
      buf = buf.subarray(nl + 1 + n);
      const timeout = new Promise<[string, number]>((r) => setTimeout(() => r([`cdp: no answer within ${limit} s - gave up`, 124]), limit * 1000));
      const [text, rc] = await Promise.race([one(page, expr).catch((e): [string, number] => [`cdp: ${e}`, 1]), timeout]);
      process.stdout.write(`${text}\n\x01${tag} ${rc}\n`);
    }
  }
  process.exit(0);
}

if (cmd === "eval") {
  const [p] = pick(a1 ?? "");
  if (!p) (console.log("no page", pages.map((x) => x.url)), process.exit(1));
  const s = new Session(p.webSocketDebuggerUrl);
  await s.open;
  console.log(JSON.stringify(await s.eval(a2), null, 1));
  process.exit(0);
}

if (cmd === "idle") {
  const secs = Number(a1 ?? 20);
  const targets = pick(a2 ?? (undefined as any));
  const metric = (m: any[], name: string) => m.find((x) => x.name === name)?.value ?? 0;
  // One trace for the whole WebView (tracing is browser-wide): events are told apart by their frame / layer tree.
  const sessions = await Promise.all(
    targets.map(async (p) => {
      const s = new Session(p.webSocketDebuggerUrl);
      await s.open;
      await s.send("Performance.enable");
      const frame = (await s.send("Page.getFrameTree")).result?.frameTree?.frame?.id;
      return { p, s, frame, before: (await s.send("Performance.getMetrics")).result.metrics };
    }),
  );
  const tracer = new Session(pages[0].webSocketDebuggerUrl);
  await tracer.open;
  const trace: any[] = [];
  let done!: () => void;
  const ended = new Promise<void>((r) => (done = r));
  tracer.events.push((d) => {
    if (d.method === "Tracing.dataCollected") trace.push(...d.params.value);
    if (d.method === "Tracing.tracingComplete") done();
  });
  const traced = await tracer.send("Tracing.start", {
    categories: "devtools.timeline,disabled-by-default-devtools.timeline.frame,disabled-by-default-devtools.timeline,disabled-by-default-devtools.timeline.stack,blink.animations,cc",
    transferMode: "ReportEvents",
  });
  if (traced.error) console.error("no trace:", traced.error.message, "(another devtools client tracing?)");
  await new Promise((r) => setTimeout(r, secs * 1000));
  if (!traced.error) await tracer.send("Tracing.end"), await Promise.race([ended, new Promise((r) => setTimeout(r, 8000))]);
  // layer tree id -> frame (SetLayerTreeId), for the compositor's frames
  const treeOf = new Map<number, string>();
  for (const e of trace) if (e.name === "SetLayerTreeId") treeOf.set(e.args?.data?.layerTreeId, e.args?.data?.frame);
  const frameOf = (e: any) => e.args?.data?.frame ?? e.args?.beginData?.frame ?? e.args?.frame ?? (e.args?.layerTreeId != null ? treeOf.get(e.args.layerTreeId) : undefined) ?? treeOf.get(e.args?.data?.layerTreeId);
  const out = [];
  for (const { p, s, frame, before } of sessions) {
    const after = (await s.send("Performance.getMetrics")).result.metrics;
    const anims = await s.eval(`JSON.stringify(document.getAnimations().filter(a => a.playState === "running").map(a => {
      const t = a.effect && a.effect.target; return (a.animationName || a.transitionProperty || a.constructor.name) + "@" +
      (t ? (t.tagName.toLowerCase() + (t.className && typeof t.className === "string" ? "." + t.className.trim().split(/\\s+/).join(".") : "")) : "?") }))`);
    const mine = trace.filter((e) => frameOf(e) === frame && e.ph !== "E");
    const count = (name: string) => mine.filter((e) => e.name === name).length;
    const d = (n: string) => metric(after, n) - metric(before, n);
    const timers = new Map<string, number>();
    // Who asks for frames and timers: the script location that requested them (the .stack category's stackTrace).
    const askers = new Map<string, number>();
    for (const e of mine) if (e.name === "RequestAnimationFrame" || e.name === "TimerInstall" || e.name === "ScheduleStyleRecalculation" || e.name === "InvalidateLayout") {
      const st = e.args?.data?.stackTrace ?? e.args?.beginData?.stackTrace ?? [];
      const at = st.slice(0, 2).map((f: any) => `${f.functionName || "?"}@${String(f.url).replace(/^.*shell\.powos\//, "")}:${f.lineNumber}`).join(" < ");
      const k = `${e.name} ${at || "(no stack)"}`;
      askers.set(k, (askers.get(k) ?? 0) + 1);
    }
    for (const e of mine) if (e.name === "TimerFire" || e.name === "FireAnimationFrame" || e.name === "Paint") {
      const k = e.name === "Paint" ? `Paint node ${e.args?.data?.nodeId ?? "?"} ${JSON.stringify(e.args?.data?.clip?.slice?.(0, 2) ?? "")}` : `${e.name} ${e.args?.data?.timerId ?? e.args?.data?.id ?? ""}`;
      timers.set(k, (timers.get(k) ?? 0) + 1);
    }
    const per = (n: number) => +(n / secs).toFixed(2);
    // Where the page's main-thread time went (swipe-jank 11-30): the complete events' duration by name (style recalc,
    // layout, paint, script ...) and the scripts by function, ms per second of the window.
    const msBy = new Map<string, number>();
    const fnBy = new Map<string, number>();
    for (const e of mine) {
      if (e.ph !== "X" || !e.dur) continue;
      msBy.set(e.name, (msBy.get(e.name) ?? 0) + e.dur / 1000);
      if (e.name === "FunctionCall" || e.name === "EventDispatch" || e.name === "TimerFire" || e.name === "FireAnimationFrame") {
        const d = e.args?.data ?? {};
        const k = `${e.name} ${d.type ?? ""}${d.functionName ?? ""}@${String(d.url ?? "").replace(/^.*shell\.powos\//, "")}:${d.lineNumber ?? ""}`;
        fnBy.set(k, (fnBy.get(k) ?? 0) + e.dur / 1000);
      }
    }
    const topMs = (m: Map<string, number>, n: number) => [...m].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => [k, per(v)]);
    out.push({
      msPerSec: topMs(msBy, 12),
      scriptsMsPerSec: topMs(fnBy, 10),
      page: short(p.url),
      hidden: await s.eval("document.hidden"),
      perSec: {
        compositorFrames: per(count("DrawFrame")),
        beginFrames: per(count("BeginFrame") + count("BeginMainThreadFrame")),
        paints: per(count("Paint")),
        rAF: per(count("FireAnimationFrame")),
        timers: per(count("TimerFire")),
        layouts: per(d("LayoutCount")),
        styleRecalcs: per(d("RecalcStyleCount")),
        scriptMs: per(d("ScriptDuration") * 1000),
      },
      busiest: [...timers].sort((a, b) => b[1] - a[1]).slice(0, 6),
      askers: [...askers].sort((a, b) => b[1] - a[1]).slice(0, 8),
      runningAnimations: JSON.parse(anims || "[]"),
    });
  }
  const unattributed = trace.filter((e) => ["DrawFrame", "BeginFrame", "Paint", "FireAnimationFrame", "TimerFire"].includes(e.name) && e.ph !== "E" && !sessions.some((x) => x.frame === frameOf(e)));
  const un = new Map<string, number>();
  for (const e of unattributed) un.set(e.name, (un.get(e.name) ?? 0) + 1);
  console.log(JSON.stringify({ secs, traceEvents: trace.length, pages: out, unattributedPerSec: Object.fromEntries([...un].map(([k, v]) => [k, +(v / secs).toFixed(2)])) }, null, 1));
  process.exit(0);
}
if (cmd === "profile") {
  // profile [secs=10] [page=home]: the page's JS CPU profile (V8 sampling, 1 ms) over the window - self and inclusive
  // time per function (url:line). Read-only.
  const secs = Number(a1 ?? 10);
  const [p] = pick(a2 ?? "home");
  if (!p) (console.log("no page"), process.exit(1));
  const s = new Session(p.webSocketDebuggerUrl);
  await s.open;
  await s.send("Profiler.enable");
  await s.send("Profiler.setSamplingInterval", { interval: 1000 });
  await s.send("Profiler.start");
  await new Promise((r) => setTimeout(r, secs * 1000));
  const prof = (await s.send("Profiler.stop")).result.profile;
  // The shell's modules run from blob: URLs (es-module-shims): named by their source's first doc line.
  const scripts = new Map<string, string>();
  s.events.push((d) => d.method === "Debugger.scriptParsed" && scripts.set(d.params.scriptId, d.params.url));
  await s.send("Debugger.enable");
  await new Promise((r) => setTimeout(r, 500));
  const label = new Map<string, string>();
  for (const n of prof.nodes) {
    const id = n.callFrame.scriptId;
    if (label.has(id) || !String(n.callFrame.url).startsWith("blob:")) continue;
    const src = String((await s.send("Debugger.getScriptSource", { scriptId: id })).result?.scriptSource ?? "");
    const m = src.match(/sourceURL=(\S+)/) ?? src.match(/^\s*\/\*\*?\s*\n?\s*\*?\s*([^\n]{0,50})/);
    label.set(id, m ? `[${m[1].replace(/^.*shell\.powos\//, "").trim()}]` : id);
  }
  await s.send("Debugger.disable");
  for (const n of prof.nodes) if (label.has(n.callFrame.scriptId)) n.callFrame.url = label.get(n.callFrame.scriptId);
  const nodes = new Map<number, any>(prof.nodes.map((n: any) => [n.id, n]));
  const parent = new Map<number, number>();
  for (const n of prof.nodes) for (const c of n.children ?? []) parent.set(c, n.id);
  const dt = (prof.endTime - prof.startTime) / 1000 / Math.max(1, prof.samples.length);
  const name = (n: any) => {
    const f = n.callFrame;
    return `${f.functionName || "(anon)"}@${String(f.url).replace(/^.*shell\.powos\//, "") || "(native)"}:${f.lineNumber + 1}`;
  };
  const self = new Map<string, number>();
  const total = new Map<string, number>();
  for (const id of prof.samples) {
    const n = nodes.get(id);
    self.set(name(n), (self.get(name(n)) ?? 0) + dt);
    const seen = new Set<string>();
    for (let c: number | undefined = id; c != null; c = parent.get(c)) {
      const k = name(nodes.get(c));
      if (!seen.has(k)) (seen.add(k), total.set(k, (total.get(k) ?? 0) + dt));
    }
  }
  const top = (m: Map<string, number>, n: number) =>
    [...m]
      .filter(([k]) => !/^\((program|idle|root|garbage collector)\)/.test(k))
      .sort((a, b) => b[1] - a[1])
      .slice(0, n)
      .map(([k, v]) => `${(v / secs).toFixed(1).padStart(6)} ms/s  ${k}`);
  console.log(`JS profile of ${short(p.url)}, ${secs}s (${prof.samples.length} samples):\n-- self`);
  console.log(top(self, 15).join("\n"));
  console.log("-- total (inclusive)");
  console.log(top(total, 25).join("\n"));
  // Components that rendered (a capitalised function of a .tsx module): which re-render, and how much.
  const comps = new Map([...total].filter(([k]) => /^[A-Z]\w*@\[[^\]]+\.tsx\]/.test(k)));
  console.log("-- components (inclusive)");
  console.log(top(comps, 15).join("\n"));
  process.exit(0);
}
if (cmd === "net") {
  // net [secs=10]: per page, the network traffic it makes - WebSocket frames (by URL) and requests - observed through
  // the Network domain over the window. Read-only.
  const secs = Number(a1 ?? 10);
  const out = await Promise.all(
    pages.map(async (p) => {
      const s = new Session(p.webSocketDebuggerUrl);
      await s.open;
      const sockets = new Map<string, string>();
      const frames = new Map<string, { rx: number; tx: number; bytes: number }>();
      const reqs = new Map<string, number>();
      s.events.push((d) => {
        const m = d.method, q = d.params;
        if (m === "Network.webSocketCreated") sockets.set(q.requestId, q.url.replace(/[?].*/, ""));
        if (m === "Network.webSocketFrameReceived" || m === "Network.webSocketFrameSent") {
          const k = sockets.get(q.requestId) ?? q.requestId;
          const f = frames.get(k) ?? { rx: 0, tx: 0, bytes: 0 };
          m.endsWith("Received") ? f.rx++ : f.tx++;
          f.bytes += q.response?.payloadData?.length ?? 0;
          frames.set(k, f);
        }
        if (m === "Network.requestWillBeSent") {
          const k = q.request.url.replace(/[?].*/, "").slice(0, 90);
          reqs.set(k, (reqs.get(k) ?? 0) + 1);
        }
      });
      await s.send("Network.enable");
      await new Promise((r) => setTimeout(r, secs * 1000));
      await s.send("Network.disable");
      const per = (n: number) => +(n / secs).toFixed(2);
      return {
        page: short(p.url),
        wsFramesPerSec: Object.fromEntries([...frames].map(([k, v]) => [k, { rx: per(v.rx), tx: per(v.tx), bytesPerSec: per(v.bytes) }])),
        requestsPerSec: Object.fromEntries([...reqs].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, v]) => [k, per(v)])),
      };
    }),
  );
  console.log(JSON.stringify(out.filter((o) => Object.keys(o.wsFramesPerSec).length || Object.keys(o.requestsPerSec).length), null, 1));
  process.exit(0);
}
if (cmd === "raster") {
  // raster [secs=10]: the busiest trace events of the whole WebView (renderer + GPU/viz threads) over the window, by
  // name and thread, with their total duration - what rasterizes or composites per frame at rest. Read-only.
  const secs = Number(a1 ?? 10);
  const tracer = new Session(pages[0].webSocketDebuggerUrl);
  await tracer.open;
  const trace: any[] = [];
  let done!: () => void;
  const ended = new Promise<void>((r) => (done = r));
  tracer.events.push((d) => {
    if (d.method === "Tracing.dataCollected") trace.push(...d.params.value);
    if (d.method === "Tracing.tracingComplete") done();
  });
  const r = await tracer.send("Tracing.start", {
    categories: "cc,viz,gpu,blink,devtools.timeline,disabled-by-default-devtools.timeline,disabled-by-default-devtools.timeline.frame,toplevel",
    transferMode: "ReportEvents",
  });
  if (r.error) (console.log("no trace:", r.error.message), process.exit(1));
  await new Promise((res) => setTimeout(res, secs * 1000));
  await tracer.send("Tracing.end");
  await Promise.race([ended, new Promise((res) => setTimeout(res, 10000))]);
  const threads = new Map<string, string>();
  for (const e of trace) if (e.name === "thread_name") threads.set(`${e.pid}:${e.tid}`, e.args?.name);
  const agg = new Map<string, { n: number; ms: number }>();
  for (const e of trace) {
    if (e.ph !== "X" && e.ph !== "B" && e.ph !== "I" && e.ph !== "i") continue;
    const k = `${threads.get(`${e.pid}:${e.tid}`) ?? e.tid} ${e.name}`;
    const a = agg.get(k) ?? { n: 0, ms: 0 };
    a.n++;
    a.ms += (e.dur ?? 0) / 1000;
    agg.set(k, a);
  }
  const top = [...agg].sort((x, y) => y[1].ms - x[1].ms).slice(0, 30);
  console.log(`${trace.length} events in ${secs}s; per second:`);
  for (const [k, v] of top) console.log(`${(v.n / secs).toFixed(1).padStart(7)}/s ${(v.ms / secs).toFixed(1).padStart(7)} ms/s  ${k}`);
  process.exit(0);
}
/** [secs] of page [s]'s trace events in [categories]. */
async function pageTrace(s: Session, secs: number, categories: string): Promise<any[]> {
  const trace: any[] = [];
  let done = () => {};
  const ended = new Promise<void>((r) => (done = r));
  s.events.push((d) => {
    if (d.method === "Tracing.dataCollected") trace.push(...d.params.value);
    if (d.method === "Tracing.tracingComplete") done();
  });
  await s.send("Tracing.start", { categories, transferMode: "ReportEvents" });
  await new Promise((r) => setTimeout(r, secs * 1000));
  await s.send("Tracing.end");
  await Promise.race([ended, new Promise((r) => setTimeout(r, 8000))]);
  return trace;
}
/** Task [t] of a main thread, [inside] its events: "ms name @script", own time only, the biggest first. */
function ownTimes(t: any, inside: any[]): string {
  const own = new Map<string, number>();
  const open: any[] = [];
  const add = (e: any, us: number) => {
    const f = e.args?.data?.functionName ?? "", at = String(e.args?.data?.url ?? "").split("/").slice(-2).join("/");
    const k = `${e.name}${f || at ? ` ${f}@${at}:${e.args.data.lineNumber ?? ""}` : ""}`;
    own.set(k, (own.get(k) ?? 0) + us);
  };
  for (const e of [t, ...inside]) {
    while (open.length && open.at(-1).ts + open.at(-1).dur <= e.ts) open.pop();
    if (open.length) add(open.at(-1), -e.dur);
    add(e, e.dur);
    open.push(e);
  }
  return [...own].sort((a, b) => b[1] - a[1]).slice(0, 9).map(([k, v]) => `${(v / 1000).toFixed(1)} ${k}`).join("; ");
}
if (cmd === "spend") {
  // spend [secs=10] [page=home]: where the main thread's time goes per frame, by what it was (own time), with the
  // elements each style pass touched.
  const secs = Number(a1 ?? 10);
  const page = pages.find((p) => short(p.url) === (a2 ?? "home"));
  if (!page) (console.log(`no page ${a2 ?? "home"}`), process.exit(1));
  const s = new Session(page.webSocketDebuggerUrl);
  await s.open;
  const all = (await pageTrace(s, secs, "devtools.timeline,disabled-by-default-devtools.timeline,v8,devtools.timeline.frame")).filter((e) => e.ph === "X" && e.dur >= 0);
  const painter = all.find((e) => e.name === "Paint" || e.name === "Layerize");
  const main = all.filter((e) => painter && e.pid === painter.pid && e.tid === painter.tid).sort((a, b) => a.ts - b.ts || b.dur - a.dur);
  const own = new Map<string, { us: number; n: number }>();
  const open: any[] = [];
  const add = (name: string, us: number, n: number) => {
    const o = own.get(name) ?? own.set(name, { us: 0, n: 0 }).get(name)!;
    (o.us += us), (o.n += n);
  };
  for (const e of main) {
    while (open.length && open.at(-1).ts + open.at(-1).dur <= e.ts) open.pop();
    if (open.length) add(open.at(-1).label, -e.dur, 0);
    e.label = e.name === "FunctionCall" ? `FunctionCall ${e.args?.data?.functionName || "(anon)"}` : e.name === "EventDispatch" ? `EventDispatch ${e.args?.data?.type}` : e.name;
    add(e.label, e.dur, 1);
    open.push(e);
  }
  const frames = main.filter((e) => e.name === "Layerize" || e.name === "Commit").length / 2 || 1;
  const styles = main.filter((e) => e.name === "UpdateLayoutTree");
  const els = styles.reduce((n, e) => n + (e.args?.elementCount ?? 0), 0);
  console.log(`${Math.round(frames)} frames in ${secs} s; ${styles.length} style passes, ${(els / Math.max(1, styles.length)).toFixed(0)} elements each`);
  for (const [k, v] of [...own].sort((a, b) => b[1].us - a[1].us).slice(0, 30)) console.log(`${(v.us / 1000 / frames).toFixed(2).padStart(7)} ms/frame ${String(v.n).padStart(6)}x  ${k}`);
  process.exit(0);
}
if (cmd === "long") {
  // long [secs=10] [page=home]: each main-thread task of 12 ms or more (a 120 Hz frame is 8.3) and what it was made of.
  const secs = Number(a1 ?? 10);
  const page = pages.find((p) => short(p.url) === (a2 ?? "home"));
  if (!page) (console.log(`no page ${a2 ?? "home"}`), process.exit(1));
  const s = new Session(page.webSocketDebuggerUrl);
  await s.open;
  const all = (await pageTrace(s, secs, "devtools.timeline,disabled-by-default-devtools.timeline,v8,devtools.timeline.frame")).filter((e) => e.ph === "X" && e.dur >= 0);
  const painter = all.find((e) => e.name === "Paint" || e.name === "Layerize");
  const main = all.filter((e) => painter && e.pid === painter.pid && e.tid === painter.tid).sort((a, b) => a.ts - b.ts || b.dur - a.dur);
  const tasks = main.filter((e) => e.name === "RunTask");
  const long = tasks.filter((e) => e.dur >= 12000);
  console.log(`${tasks.length} tasks in ${secs} s, ${long.length} of 12 ms or more:`);
  for (const t of long) {
    const inside = main.filter((e) => e !== t && e.ts >= t.ts && e.ts + e.dur <= t.ts + t.dur && e.name !== "RunTask");
    console.log(`+${((t.ts - main[0].ts) / 1000).toFixed(0)} ms: ${(t.dur / 1000).toFixed(1)} ms (${((t.tdur ?? 0) / 1000).toFixed(1)} on a core): ${ownTimes(t, inside)}`);
  }
  process.exit(0);
}
/** [secs] of page [s]'s tile rasters (the trace's RasterTask, by its layer): per 100 ms, layer id -> tiles. */
async function tileTrace(s: Session, secs: number): Promise<[number, Map<string, number>][]> {
  const trace = await pageTrace(s, secs, "devtools.timeline,cc");
  const tasks = trace.filter((e) => e.name === "RasterTask" && e.ph !== "E");
  const t0 = Math.min(...trace.filter((e) => e.ts > 0).map((e) => e.ts).slice(0, 50000));
  const by = new Map<number, Map<string, number>>();
  for (const e of tasks) {
    const at = Math.floor((e.ts - t0) / 1e5), id = String(e.args?.tileData?.layerId ?? "?");
    const m = by.get(at) ?? by.set(at, new Map()).get(at)!;
    m.set(id, (m.get(id) ?? 0) + 1);
  }
  return [...by].sort((a, b) => a[0] - b[0]);
}
if (cmd === "layers") {
  // layers [secs=10] [page=home]: each repaint in the window - ms since the start, the painted layer's element, size
  // and the painted rect - then the page's big layers. "#2" after a name: the element's second layer (its mask).
  const secs = Number(a1 ?? 10);
  const page = pages.find((p) => short(p.url) === (a2 ?? "home"));
  if (!page) (console.log(`no page ${a2 ?? "home"}`), process.exit(1));
  const s = new Session(page.webSocketDebuggerUrl);
  await s.open;
  type Layer = { layerId: string; backendNodeId?: number; width: number; height: number; drawsContent: boolean; invisible?: boolean };
  const seen = new Map<string, Layer>();
  const painted: { at: number; id: string; clip: { width: number; height: number } }[] = [];
  let now: Layer[] = [];
  const t0 = performance.now();
  s.events.push((d) => {
    if (d.method === "LayerTree.layerTreeDidChange" && d.params.layers) (now = d.params.layers).forEach((l) => seen.set(l.layerId, l));
    if (d.method === "LayerTree.layerPainted") painted.push({ at: performance.now() - t0, id: d.params.layerId, clip: d.params.clip });
  });
  await s.send("DOM.enable");
  await s.send("LayerTree.enable");
  const tiles = await tileTrace(s, secs);
  const names = new Map<string, string>();
  const nameOf = async (id: string) => {
    if (names.has(id)) return names.get(id)!;
    const l = seen.get(id);
    const node = l?.backendNodeId ? (await s.send("DOM.describeNode", { backendNodeId: l.backendNodeId })).result?.node : null;
    const at = node?.attributes ?? [];
    const nth = [...seen.values()].filter((o) => l?.backendNodeId && o.backendNodeId === l.backendNodeId).indexOf(l!) + 1;
    const name = `${node?.localName || node?.nodeName || "?"}.${(at[at.indexOf("class") + 1] ?? "").trim().split(/\s+/).join(".")}${nth > 1 ? `#${nth}` : ""} ${l?.width}x${l?.height} [${id}]`;
    names.set(id, name);
    return name;
  };
  for (const p of painted) console.log(`${p.at.toFixed(0).padStart(6)} ms  ${await nameOf(p.id)}  rect ${Math.round(p.clip.width)}x${Math.round(p.clip.height)}`);
  console.log("tiles rastered, per 100 ms: layer x tiles");
  for (const [at, by] of tiles) console.log(`  ${String(at * 100).padStart(5)} ms  ${(await Promise.all([...by].map(async ([id, n]) => `${await nameOf(id)} x${n}`))).join("; ")}`);
  const big = [...seen.values()].filter((l) => l.drawsContent && l.width * l.height > 300000);
  console.log(`${painted.length} paints in ${secs} s; ${now.length} layers at the end; big ones that drew in it:`);
  for (const l of big) {
    const why = (await s.send("LayerTree.compositingReasons", { layerId: l.layerId })).result?.compositingReasonIds ?? [];
    console.log(`  ${await nameOf(l.layerId)}  ${why.join(",")}`);
  }
  process.exit(0);
}
console.log("usage: pages | eval <suffix> <expr> | idle [secs] [suffix] | layers [secs] [page] | long [secs] [page] | spend [secs] [page]");
