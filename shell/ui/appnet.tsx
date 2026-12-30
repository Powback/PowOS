/**
 * How one Android app reaches the network, from its long-press menu (docs/APP-NETWORK.md): as every other app, past the
 * VPN, through a saved proxy, or not at all. The host's "apps.network" (AppNetwork.kt → lib/apps/powos-appnet) holds it
 * as root; a pick shows at once and pulses until the phone's rules are in place, and goes back with the reason if they
 * aren't. The sheet is the shell's one detail sheet (apps/sheet.ts).
 */
import { signal } from "@preact/signals";
import { useEffect, useState } from "preact/hooks";
import { DetailSheet } from "../apps/sheet.ts";
import { powos } from "../bridge.ts";
import type { App, AppNetwork, NetProxy, NetTest } from "../types.ts";
import { Reveal } from "./reveal.tsx";

type Mode = "normal" | "direct" | "proxy" | "blocked";
interface Pick {
  mode: Mode;
  proxy?: string;
}

/** The app whose sheet is open, and where its menu was. */
export const netApp = signal<{ app: App; at: DOMRect } | null>(null);
export const hasNetwork = (app: App) => app.kind === "android" && !!powos.apps.network;
const pkgOf = (app: App) => app.key.replace(/^a:/, "").split("/")[0];
const same = (a: Pick, b: Pick) => a.mode === b.mode && (a.mode !== "proxy" || a.proxy === b.proxy);

async function ask(q: Record<string, unknown>): Promise<AppNetwork> {
  const r = await powos.apps.network!(q);
  if (r.error) throw new Error(r.error);
  return r;
}

/** The sheet of the app picked in the menu ([netApp]); in the page's tree beside the menu, it draws nothing there. */
export function AppNetSheet() {
  const o = netApp.value;
  if (!o) return null;
  return (
    <DetailSheet key={o.app.key} anchor={o.at} title={`${o.app.label}: network`} onClose={() => (netApp.value = null)}>
      <AppNet app={o.app} />
    </DetailSheet>
  );
}

function Row(p: { title: string; sub: string; on: boolean; pending: boolean; disabled: boolean; pick: () => void; edit?: () => void }) {
  return (
    <div class={`an-row${p.on ? " on" : ""}${p.on && p.pending ? " pending" : ""}`}>
      <button type="button" class="an-pick" role="radio" aria-checked={p.on} aria-busy={p.on && p.pending} disabled={p.disabled} onClick={p.pick}>
        <span class="an-dot" />
        <span class="an-text">
          <span>{p.title}</span>
          <span class="an-sub">{p.sub}</span>
        </span>
      </button>
      {p.edit && (
        <button type="button" class="sheet-item" onClick={p.edit}>
          edit
        </button>
      )}
    </div>
  );
}

/** The app's setting as the phone has it, the pick on its way, and why the last one didn't take. */
function useNet(pkg: string) {
  const [net, setNet] = useState<AppNetwork | null>(null);
  const [want, setWant] = useState<Pick | null>(null);
  const [why, setWhy] = useState("");
  const fail = (e: unknown) => setWhy(told(e));
  useEffect(() => void ask({ op: "get", pkg }).then(setNet, fail), [pkg]);
  const now = want ?? (net?.app as Pick | undefined) ?? { mode: "normal" as const };
  const pick = async (p: Pick) => {
    if (want || same(p, now)) return;
    setWant(p);
    setWhy("");
    await ask({ op: "set", pkg, ...p }).then(setNet, fail);
    setWant(null);
  };
  return { net, setNet, now, why, pick, pending: !!want, off: !net || net.root === false || !!net.fixed };
}

const told = (e: unknown) => (e instanceof Error ? e.message : String(e));
const kind = (x: NetProxy) => (x.type === "socks5" ? "SOCKS5" : "HTTP");

function AppNet({ app }: { app: App }) {
  const pkg = pkgOf(app);
  const n = useNet(pkg);
  const [form, setForm] = useState<NetProxy | "new" | null>(null);
  const row = (p: Pick, title: string, sub: string, edit?: () => void) => (
    <Row title={title} sub={sub} on={!!n.net && same(p, n.now)} pending={n.pending} disabled={n.off} pick={() => void n.pick(p)} edit={edit} />
  );
  return (
    <div class="an" aria-busy={!n.net && !n.why}>
      <Reveal open={form === null}>
        <div role="radiogroup" class={`an-rows${n.net || n.why ? "" : " an-wait"}`}>
          {row({ mode: "normal" }, "Normal", "Like every other app")}
          {row({ mode: "direct" }, "Direct", "Past the VPN, straight to the internet")}
          {n.net?.proxies.map((x) => row({ mode: "proxy", proxy: x.id }, x.name, `Proxy, ${kind(x)}, ${x.host}:${x.port}`, () => setForm(x)))}
          {row({ mode: "blocked" }, "Blocked", "No network at all")}
        </div>
        {n.why && <div class="an-why">{n.why}</div>}
        <Notes net={n.net} mode={n.now.mode} />
      </Reveal>
      {!n.off && <Proxies form={form} setForm={setForm} pkg={pkg} setNet={n.setNet} />}
    </div>
  );
}

/** "add a proxy", or the form of the one being added or edited. */
function Proxies({ form, setForm, pkg, setNet }: { form: NetProxy | "new" | null; setForm: (f: NetProxy | "new" | null) => void; pkg: string; setNet: (n: AppNetwork) => void }) {
  const from = form === "new" ? null : form;
  const done = (n: AppNetwork | null) => {
    if (n) setNet(n);
    setForm(null);
  };
  return (
    <>
      <Reveal open={form === null}>
        <button type="button" class="sheet-item" onClick={() => setForm("new")}>
          add a proxy
        </button>
      </Reveal>
      <Reveal open={form !== null}>{form && <ProxyForm key={from?.id ?? "new"} from={from} pkg={pkg} done={done} />}</Reveal>
    </>
  );
}

/** What the choice doesn't cover, said where it is chosen: [when it holds, the words]. */
function notesOf(net: AppNetwork, mode: Mode): string[] {
  const proxy = mode === "proxy";
  const all: [boolean, string][] = [
    [net.root === false, "This needs a rooted phone for now."],
    [!!net.fixed, "Part of the system's own network: it stays as it is."],
    [!!net.shared?.length, `Also counts for ${net.shared?.join(", ")}: Android runs them as one app.`],
    [proxy, "If the proxy is down, the app has no network. Calls and other UDP traffic don't work through it."],
    [proxy && !net.dns, "Android looks up this app's site names over your normal network, not the proxy."],
    [proxy && !!net.dns && !!net.privateDns, "If Android's Private DNS is in use, it still sees the site names this app looks up."],
    [mode === "direct", "Site names are still looked up over the VPN."],
    [proxy || mode === "blocked", "Not covered: notifications sent through Google, downloads Android does for the app, and links that open in the browser."],
  ];
  return all.filter(([on]) => on).map(([, say]) => say);
}

function Notes({ net, mode }: { net: AppNetwork | null; mode: Mode }) {
  const say = net ? notesOf(net, mode) : [];
  return (
    <Reveal open={say.length > 0} class="an-notes">
      {say.map((s) => (
        <p key={s}>{s}</p>
      ))}
    </Reveal>
  );
}

function testLine(t: NetTest): string {
  if (!t.ok) return `Doesn't work: ${t.error}`;
  return `Works: the internet sees ${t.ip}${t.country ? ` (${t.country})` : ""}, ${t.ms} ms`;
}

const EMPTY = { name: "", type: "socks5" as NetProxy["type"], host: "", port: "", user: "", password: "" };
type Fields = typeof EMPTY;
const fieldsOf = (p: NetProxy | null): Fields => (p ? { name: p.name, type: p.type, host: p.host, port: String(p.port), user: p.user, password: "" } : EMPTY);

/** The form's requests: one at a time ([busy]), its outcome in words ([line]). */
function useProxy(from: NetProxy | null, pkg: string, v: Fields) {
  const [id, setId] = useState(from?.id);
  const [busy, setBusy] = useState("");
  const [line, setLine] = useState("");
  const run = async (what: string, f: () => Promise<unknown>) => {
    setBusy(what);
    setLine("");
    await f().catch((e) => setLine(told(e)));
    setBusy("");
  };
  const save = async () => {
    const { password, ...rest } = v;
    // An empty password field keeps the saved one (it is never sent back here).
    const keep = !password && from?.hasPassword;
    const n = await ask({ op: "save", pkg, id, ...rest, port: Number(v.port), ...(keep ? {} : { password }) });
    setId(n.saved);
    return n;
  };
  const test = async () => {
    const n = await save();
    setLine(testLine((await powos.apps.network!({ op: "test", id: n.saved })) as unknown as NetTest));
  };
  return { id, busy, line, run, save, test, drop: () => ask({ op: "delete", pkg, id }) };
}

interface FieldProps {
  v: Fields;
  set: (v: Fields) => void;
  k: "name" | "host" | "port" | "user" | "password";
  label: string;
}
function Field({ v, set, k, label }: FieldProps) {
  return (
    <input
      class={`an-input an-${k}`}
      type={k === "password" ? "password" : "text"}
      inputMode={k === "port" ? "numeric" : undefined}
      value={v[k]}
      placeholder={label}
      aria-label={label}
      autocomplete="off"
      autocapitalize="off"
      spellcheck={false}
      onFocus={() => powos.keyboard.show()}
      onInput={(e) => set({ ...v, [k]: (e.currentTarget as HTMLInputElement).value })}
    />
  );
}

function ProxyForm({ from, pkg, done }: { from: NetProxy | null; pkg: string; done: (n: AppNetwork | null) => void }) {
  const [v, set] = useState(() => fieldsOf(from));
  const p = useProxy(from, pkg, v);
  const cant = !!p.busy || !v.host || !v.port;
  const save = () => p.run("save", async () => done(await p.save()));
  return (
    <form class="an-form" onSubmit={(e) => (e.preventDefault(), void save())}>
      <div class="an-pair" role="radiogroup" aria-label="Type">
        {(["socks5", "http"] as const).map((t) => (
          <button type="button" key={t} role="radio" aria-checked={v.type === t} class={`sheet-item${v.type === t ? " an-on" : ""}`} onClick={() => set({ ...v, type: t })}>
            {t === "socks5" ? "SOCKS5" : "HTTP"}
          </button>
        ))}
      </div>
      <Field v={v} set={set} k="name" label="Name" />
      <div class="an-pair">
        <Field v={v} set={set} k="host" label="Host" />
        <Field v={v} set={set} k="port" label="Port" />
      </div>
      <div class="an-pair">
        <Field v={v} set={set} k="user" label="User (optional)" />
        <Field v={v} set={set} k="password" label={from?.hasPassword ? "Password (saved)" : "Password"} />
      </div>
      <Actions p={p} cant={cant} done={done} />
      {p.line && (
        <div class="an-why" role="status">
          {p.line}
        </div>
      )}
    </form>
  );
}

function Actions({ p, cant, done }: { p: ReturnType<typeof useProxy>; cant: boolean; done: (n: AppNetwork | null) => void }) {
  return (
    <div class="an-pair">
      <button type="submit" class="sheet-item" disabled={cant}>
        {p.busy === "save" ? "saving…" : "save"}
      </button>
      <button type="button" class="sheet-item" disabled={cant} onClick={() => void p.run("test", p.test)}>
        {p.busy === "test" ? "testing…" : "save and test"}
      </button>
      {p.id && (
        <button type="button" class="sheet-item" disabled={!!p.busy} onClick={() => void p.run("delete", async () => done(await p.drop()))}>
          delete
        </button>
      )}
      <button type="button" class="sheet-item" onClick={() => done(null)}>
        close
      </button>
    </div>
  );
}
