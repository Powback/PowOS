/**
 * host.net - PowOS apps' network capability, from the app itself (ShellNet.kt over the native port, apps/native.ts):
 * an app's islands and pages reach the devices and services its powos-app.json declares in "net" - exact hosts, or
 * "lan" for any private address - without a process of their own, CORS, or a browser's refusal of self-signed
 * certificates (a LAN device's is pinned on first use, per app and host). Secrets (a bridge's key) stay in the app:
 * `capture` takes one out of a response, `${secret:name}` in a header puts it in.
 *
 *   const r = await host.net.fetch(app, "https://192.168.1.2/clip/v2/resource/room", { headers: { "hue-application-key": "${secret:hue}" } });
 *   const status = host.net.useEvents(app, url, headers, (data) => ...);   // SSE: one connection per app + url for
 *                                                                          // the whole shell, only while it's shown
 */
import { useEffect, useRef, useState } from "preact/hooks";
import { fromNative, native, send } from "./native.ts";

export interface NetResponse {
  status: number;
  body: string;
  json<T = any>(): T;
}
/** Raw bytes for a request body: sent byte-exact (base64 over the port, "bodyBase64"), not as UTF-8 text. */
export type NetBinary = Blob | ArrayBuffer | ArrayBufferView;
export interface NetInit {
  method?: string;
  headers?: Record<string, string>;
  /** A string goes as UTF-8, an object as JSON (default Content-Type application/json), bytes ([NetBinary]) as they are
   * (default application/octet-stream; at most [MAX_BINARY_BODY]; a host without binary bodies refuses them, said). */
  body?: string | NetBinary | object;
  /** Keep the string at [path] ("0.success.username") of the JSON response as the app's secret [secret]. */
  capture?: { secret: string; path: string };
}
export type StreamState = "off" | "open" | "retry" | "closed" | "unavailable";

/**
 * A request that failed, said calmly (an island shows [message], one short line): [kind] what it was - "offline" (the
 * host isn't reachable from this network: a LAN device away from home, no route, refused, DNS), "timeout", "auth"
 * (the device answered 401/403), "other"; [detail] the raw text (an IP, the exception) - for the log and a long
 * press, never the tile. A raw "failed to connect to (192.168.178.x...)" wrapped and cut mid-line on the user's tile.
 */
export class NetError extends Error {
  constructor(
    readonly kind: "offline" | "timeout" | "auth" | "other",
    message: string,
    readonly detail: string,
  ) {
    super(message);
    this.name = "NetError";
  }
}
const CALM: Record<NetError["kind"], string> = {
  offline: "offline - not reachable from this network",
  timeout: "not answering",
  auth: "no longer knows this phone",
  other: "couldn't reach it",
};
/** A raw failure as a NetError (an app throwing its own HTTP status gets the same treatment). */
export function netError(e: unknown, status?: number): NetError {
  if (e instanceof NetError) return e;
  const raw = String((e as Error)?.message ?? e ?? "");
  const kind: NetError["kind"] =
    status === 401 || status === 403
      ? "auth"
      : /timed? ?out|no answer/i.test(raw)
        ? "timeout"
        : /failed to connect|unreachable|no route|refused|unknown ?host|unable to resolve|ENETUNREACH|EHOSTUNREACH|ECONNREFUSED|not connected|network/i.test(raw)
          ? "offline"
          : "other";
  return new NetError(kind, CALM[kind], raw);
}

/**
 * The network changed (online again, another Wi-Fi, mobile data): a counter to retry on - the WebView's online event
 * and its connection's change (Network Information), no native round trip.
 */
const netRev = { n: 0, users: new Set<() => void>() };
const bump = () => {
  netRev.n++;
  netRev.users.forEach((u) => u());
};
addEventListener("online", bump);
(navigator as unknown as { connection?: EventTarget }).connection?.addEventListener?.("change", bump);

/**
 * Retry [load] while [failing]: after 5 s, then 10, 20... up to 5 min (quiet - no spinner), at once when the network
 * changes or the page is shown again; stops when it isn't failing. Returns retry(), for a tap.
 */
function useRetry(load: () => unknown, failing: boolean): () => void {
  const fn = useRef(load);
  fn.current = load;
  const [, setRev] = useState(0);
  useEffect(() => {
    const u = () => setRev(netRev.n);
    netRev.users.add(u);
    return () => void netRev.users.delete(u);
  }, []);
  useEffect(() => {
    if (!failing) return;
    let wait = 5000;
    let timer = 0;
    const go = () => {
      if (!document.hidden) fn.current();
      wait = Math.min(wait * 2, 300_000);
      timer = window.setTimeout(go, wait);
    };
    timer = window.setTimeout(go, wait);
    const now = () => {
      clearTimeout(timer);
      wait = 5000;
      go();
    };
    const shown = () => !document.hidden && now();
    netRev.users.add(now);
    document.addEventListener("visibilitychange", shown);
    return () => {
      clearTimeout(timer);
      netRev.users.delete(now);
      document.removeEventListener("visibilitychange", shown);
    };
  }, [failing]);
  return () => fn.current();
}

export interface Net {
  fetch(app: string, url: string, init?: NetInit): Promise<NetResponse>;
  /** DNS-SD on the local network ("_hue._tcp"); needs "lan". */
  mdns(app: string, type: string, ms?: number): Promise<{ name: string; host: string; port: number; txt: Record<string, string> }[]>;
  hasSecret(app: string, name: string): Promise<boolean>;
  /** The certificate this app pinned for [host] (sha-256 hex of its DER, "" = none): a public hash, e.g. for handing a
   * pairing to App API. Older PowOS apps lack it (undefined). */
  pin?(app: string, host: string, port?: number): Promise<string>;
  /** Drops a host's pinned certificate and/or a secret. */
  forget(app: string, what: { host?: string; secret?: string }): Promise<void>;
  /** Server-sent events while the page is shown (closed 5 s after it's hidden or the last user goes). null: off. */
  useEvents(app: string, url: string | null, headers: Record<string, string>, onEvent: (data: string, event: string) => void): StreamState;
  /** A failure as a calm NetError ([status]: the device's own answer). Islands show its message, log its detail. */
  error(e: unknown, status?: number): NetError;
  /** Retries [load] while [failing] - backoff 5 s to 5 min, at once on a network change or when shown; retry() for a tap. */
  useRetry(load: () => unknown, failing: boolean): () => void;
}

const NO_NATIVE = "this PowOS app has no host.net yet (update the PowOS app)";
/** The largest binary request body (raw bytes; ShellNet.kt and the desktop's net.cpp refuse more): 30 s of 16-bit
 * 16 kHz mono WAV is ~0.96 MB, one port message carries it as ~1.3 MB of base64. */
export const MAX_BINARY_BODY = 4 * 1024 * 1024;
const NO_BINARY = "this PowOS app can't send a binary body yet (update the PowOS app)";
const TIMEOUT_MS = 40_000;
const GRACE_MS = 5000;

let nextId = 1;
const waiting = new Map<string, { ok: (v: any) => void; fail: (e: Error) => void; timer: number }>();

interface Stream {
  key: string;
  app: string;
  sub: string;
  url: string;
  headers: Record<string, string>;
  state: StreamState;
  users: Set<{ onEvent: (d: string, e: string) => void; onState: (s: StreamState) => void }>;
  running: boolean;
  drop?: number;
}
const streams = new Map<string, Stream>();
const bySub = new Map<string, Stream>();

fromNative.add((text) => {
  const sp = text.indexOf(" ");
  const verb = text.slice(0, sp);
  if (!verb.startsWith("n.")) return;
  let m: any;
  try {
    m = JSON.parse(text.slice(sp + 1));
  } catch {
    return;
  }
  if (verb === "n.res") {
    const w = waiting.get(m.id);
    if (!w) return;
    waiting.delete(m.id);
    clearTimeout(w.timer);
    m.error ? w.fail(new Error(m.error)) : w.ok(m);
  } else if (verb === "n.ev" || verb === "n.st") {
    const s = bySub.get(`${m.app}/${m.sub}`);
    if (!s) return;
    if (verb === "n.ev") for (const u of s.users) u.onEvent(m.data, m.event);
    else {
      s.state = m.state;
      for (const u of s.users) u.onState(s.state);
    }
  }
});

function request(op: string, app: string, args: Record<string, unknown>): Promise<any> {
  if (!native.value) return Promise.reject(new Error(NO_NATIVE));
  const id = String(nextId++);
  return new Promise((ok, fail) => {
    const timer = window.setTimeout(() => {
      waiting.delete(id);
      fail(new Error(`${op}: no answer`));
    }, TIMEOUT_MS);
    waiting.set(id, { ok, fail, timer });
    send(`n.req ${JSON.stringify({ ...args, id, op, app })}`);
  });
}

function start(s: Stream) {
  if (s.running || !native.value) return;
  s.running = true;
  send(`n.req ${JSON.stringify({ id: String(nextId++), op: "events", app: s.app, sub: s.sub, url: s.url, headers: s.headers })}`);
}
function stop(s: Stream) {
  if (!s.running) return;
  s.running = false;
  s.state = "off";
  send(`n.req ${JSON.stringify({ id: String(nextId++), op: "close", app: s.app, sub: s.sub })}`);
  for (const u of s.users) u.onState("off");
}
// Shown again: every stream someone holds opens again (the app closed them all 5 s after hiding).
document.addEventListener("visibilitychange", () => {
  for (const s of streams.values()) {
    clearTimeout(s.drop);
    if (document.hidden) s.drop = window.setTimeout(() => stop(s), GRACE_MS);
    else if (s.users.size) start(s);
  }
});
// A new port (the page reloaded the app side): the app forgot every stream.
native.subscribe(() => {
  for (const s of streams.values()) {
    s.running = false;
    if (s.users.size && !document.hidden) start(s);
  }
});

function useEvents(app: string, url: string | null, headers: Record<string, string>, onEvent: (data: string, event: string) => void): StreamState {
  const [state, setState] = useState<StreamState>(native.value ? "off" : "unavailable");
  const cb = useRef(onEvent);
  cb.current = onEvent;
  const hkey = JSON.stringify(headers);
  useEffect(() => {
    if (!url) return;
    if (!native.value) {
      setState("unavailable");
      return;
    }
    const key = `${app} ${url} ${hkey}`;
    let s = streams.get(key);
    if (!s) {
      s = { key, app, sub: `s${nextId++}`, url, headers, state: "off", users: new Set(), running: false };
      streams.set(key, s);
      bySub.set(`${app}/${s.sub}`, s);
    }
    const user = { onEvent: (d: string, e: string) => cb.current(d, e), onState: setState };
    s.users.add(user);
    clearTimeout(s.drop);
    setState(s.state);
    if (!document.hidden) start(s);
    const held = s;
    return () => {
      held.users.delete(user);
      if (held.users.size) return;
      clearTimeout(held.drop);
      held.drop = window.setTimeout(() => {
        if (held.users.size) return;
        stop(held);
        streams.delete(held.key);
        bySub.delete(`${held.app}/${held.sub}`);
      }, GRACE_MS);
    };
  }, [app, url, hkey]);
  return url ? state : "off";
}

const isBinary = (b: unknown): b is NetBinary => b instanceof Blob || b instanceof ArrayBuffer || ArrayBuffer.isView(b);

async function bytesOf(b: NetBinary): Promise<Uint8Array> {
  if (b instanceof Blob) return new Uint8Array(await b.arrayBuffer());
  if (b instanceof ArrayBuffer) return new Uint8Array(b);
  return new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
}

function base64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/**
 * Whether the host takes "bodyBase64" (asked once per port: "caps"). An older APK / desktop host answers "no such op"
 * and would drop the field - sending a POST without its body - so a binary body is refused here instead, said.
 */
let caps: { port: MessagePort | null; binary: Promise<boolean> } = { port: null, binary: Promise.resolve(false) };
function hostTakesBinary(): Promise<boolean> {
  if (caps.port !== native.value || !native.value) {
    const asked = { port: native.value, binary: request("caps", "powos", {}).then((r) => !!r.bodyBase64) };
    // "no such op: caps" = an older host: no. No answer (a timeout) is asked again next time.
    asked.binary = asked.binary.catch((e) => {
      if (caps === asked && !/no such op/.test(String(e?.message))) caps = { port: null, binary: Promise.resolve(false) };
      return false;
    });
    caps = asked;
  }
  return caps.binary;
}

/** The body as the port carries it: { body } (text) or { bodyBase64 } (bytes); throws a clear NetError when it can't. */
async function wireBody(body: NetInit["body"]): Promise<Record<string, string>> {
  if (body === undefined) return {};
  if (typeof body === "string") return { body };
  if (!isBinary(body)) return { body: JSON.stringify(body) };
  const bytes = await bytesOf(body);
  if (bytes.length > MAX_BINARY_BODY)
    throw new NetError("other", `body too big (${bytes.length} bytes, at most ${MAX_BINARY_BODY})`, `binary body ${bytes.length} > ${MAX_BINARY_BODY}`);
  if (native.value && !(await hostTakesBinary())) throw new NetError("other", NO_BINARY, NO_BINARY);
  return { bodyBase64: base64(bytes) };
}

export const net: Net = {
  async fetch(app, url, init = {}) {
    const body = await wireBody(init.body);
    try {
      const r = await request("fetch", app, { url, method: init.method ?? "GET", headers: init.headers ?? {}, ...body, ...(init.capture ? { capture: init.capture } : {}) });
      return { status: r.status, body: r.body, json: () => JSON.parse(r.body) };
    } catch (e) {
      // Calm for the tile, the raw text kept for the log (NetError.detail).
      const err = netError(e);
      console.warn(`net ${app}: ${err.kind} - ${err.detail}`);
      throw err;
    }
  },
  async mdns(app, type, ms = 3000) {
    return (await request("mdns", app, { type, ms })).services ?? [];
  },
  async hasSecret(app, name) {
    return !!(await request("secret", app, { name })).has;
  },
  async pin(app, host, port = 443) {
    return String((await request("pin", app, { host, port })).sha256 ?? "");
  },
  async forget(app, what) {
    await request("forget", app, what);
  },
  useEvents,
  error: netError,
  useRetry,
};
