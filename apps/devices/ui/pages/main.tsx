/**
 * Devices: every PowOS device paired from here, live (on or off, battery or mains, screen on or off, locked, what
 * keeps it busy), and what this device may do to it - only the actions that device says it can do (its caps), so the
 * same page works for a PC, a phone, a TV. A tap shows the result at once (optimistic) and rolls back with the
 * device's own words and a retry if it refused. Pairing: a code shown on the other device's screen, typed here.
 * lib/devices.ts is the protocol, lib/live.ts the polling and actions; docs/research/device-ecosystem.md the design.
 * On a device enrolled as an approver, lib/join.tsx: new devices asking to join (Approve / Deny) and Revoke per device.
 */
import { useState } from "preact/hooks";
import { mapsUrl, placeWords } from "@powos/shared/findmy";
import { act, forget, load, realmAgentOf, save, type Cap, type Device, type Host, type Status } from "../lib/devices";
import { canWake, useActions, useLive, type Found, type Live, type Pending } from "../lib/live";
import { AddDevice } from "../lib/add";
import { ThisPhone } from "../lib/thisphone";
import { Join, useApprover, useRealm } from "../lib/join";
import { KIND, S } from "../lib/ui";
import { AccountCard, useAccount } from "../lib/account";

interface Props {
  host: Host;
  app: string;
  close?: () => void;
}

const LABEL: Partial<Record<Cap, string>> = {
  lock: "Lock",
  unlock: "Unlock",
  screen_off: "Screen off",
  screen_on: "Screen on",
  sleep: "Sleep",
  wake: "Wake",
  ring: "Ring",
  ring_stop: "Stop ringing",
  locate: "Locate",
};

export default function Main({ host, close }: Props) {
  const net = host.net;
  const [list, setList] = useState<Device[]>(load);
  const update = (next: Device[]) => {
    setList(next);
    save(next);
  };
  const liveState = useLive(net, list, update);
  const live = liveState.live;
  const { pending, found, run, dismiss } = useActions(net, list, liveState);
  const liveS = Object.fromEntries(Object.entries(live).map(([k, v]) => [k, v.s]));
  const by = useApprover(net, list, liveS, host.thisDevice);
  const realm = useRealm(by);
  // The account's signed-in devices (the AI page's Devices tab's list); the paired ones draw their own card below.
  const account = useAccount(host.thisDevice);
  const unpaired = account.filter((a) => !list.some((d) => d.id === a.id));
  const drop = (d: Device) => {
    update(list.filter((x) => x.id !== d.id));
    forget(net, d);
  };
  return (
    <div style={S.page} data-devices>
      <header style={S.head}>
        {close && <button style={S.back} onClick={close} aria-label="back">‹</button>}
        <h1 style={S.title}>Devices</h1>
      </header>
      <ThisPhone dev={host.thisDevice} />
      <Join by={by} />
      {list.length === 0 && account.length === 0 && <div style={S.muted}>No devices yet. Add one below: it shows a code on its own screen.</div>}
      {unpaired.map((a) => (
        <AccountCard key={a.id} d={a} td={host.thisDevice} />
      ))}
      {list.map((d) => (
        <DeviceCard
          key={d.id}
          d={d}
          live={live[d.id]}
          pending={pending[d.id]}
          found={found[d.id]}
          wake={canWake(d, list, live)}
          run={(a, force) => run(d, a, force)}
          dismiss={() => dismiss(d.id)}
          remove={() => drop(d)}
          enrolled={by && realm.enrolled ? realm.enrolled.has(d.id) : null}
          importHome={
            d.caps.includes("layout") && host.thisDevice?.importHome
              ? async () => host.thisDevice!.importHome!((await act(net, d, "layout")).result)
              : undefined
          }
          revoke={async () => {
            await realm.revoke(d.id);
            drop(d);
          }}
        />
      ))}
      <AddDevice net={net} paired={list} realm={realmAgentOf(list, liveS)} td={host.thisDevice} added={(d) => update([...list.filter((x) => x.id !== d.id), d])} />
    </div>
  );
}

/** What the user sees: the last status, with a tapped action's result laid over it while it's in flight. */
function shownStatus(live?: Live, pending?: Pending): Status | undefined {
  const base = live?.s;
  if (!base || !pending || pending.error) return base;
  return { ...base, ...pending.expect };
}

/**
 * The buttons for a device right now: its caps that make sense in its state (screen off or on, wake when off). Unlock
 * sits next to Lock when the device advertises it (a desktop; its owner only - anyone else gets the device's refusal).
 */
function actionsFor(d: Device, s: Status | undefined, wake: boolean): Cap[] {
  if (!s?.online) return wake ? ["wake"] : [];
  const screen: Cap = s.screen === "off" ? "screen_on" : "screen_off";
  const ring: Cap = s.ringing ? "ring_stop" : "ring";
  return (["lock", "unlock", screen, "sleep", ring, "locate"] as Cap[]).filter((a) => d.caps.includes(a));
}

function DeviceCard({ d, live, pending, found, wake, run, dismiss, remove, enrolled, revoke, importHome }: {
  d: Device;
  live?: Live;
  pending?: Pending;
  /** Its last answer to Locate (shown until the page closes). */
  found?: Found;
  wake: boolean;
  run: (a: Cap, force?: boolean) => void;
  dismiss: () => void;
  remove: () => void;
  /** In the realm (this device an approver): true enrolled, false paired only; null = not known here. */
  enrolled: boolean | null;
  revoke: () => Promise<void>;
  /** This device takes [d]'s home + dock (d advertises "layout", this shell can import). */
  importHome?: () => Promise<{ dock: number; home: number; skipped: string[] }>;
}) {
  const shown = shownStatus(live, pending);
  const actions = actionsFor(d, shown, wake);
  return (
    <div style={S.card} data-device={d.id}>
      <div style={S.row}>
        <span style={{ ...S.dot, background: dotColor(live, shown) }} aria-hidden="true" />
        <div style={S.grow}>
          <div style={S.name}>{d.name}</div>
          <div style={S.muted} data-device-line>{live ? line(d, shown, live) : "checking..."}</div>
        </div>
        <button style={S.ghost} onClick={remove} aria-label={`forget ${d.name}`}>Forget</button>
      </div>
      {actions.length > 0 && <Actions actions={actions} pending={pending} run={run} />}
      {found && <Where name={d.name} found={found} />}
      {pending?.error && <Refused pending={pending} run={run} dismiss={dismiss} />}
      {enrolled !== null && <Membership name={d.name} enrolled={enrolled} revoke={revoke} />}
      {importHome && <ImportHome name={d.name} go={importHome} />}
    </div>
  );
}

type ImportState = "idle" | "working" | { done: string } | { error: string };

/**
 * [name]'s home and pinned dock onto this device, once (the user, 2026-11-09: "I don't have my original dock"): apps
 * by package, the ones not installed here skipped and named. Shown as working at once, then what it did, or the
 * device's words and a Try again.
 */
function ImportHome({ name, go }: { name: string; go: () => Promise<{ dock: number; home: number; skipped: string[] }> }) {
  const [st, setSt] = useState<ImportState>("idle");
  const run = async () => {
    setSt("working");
    try {
      const r = await go();
      const miss = r.skipped.length ? ` - not installed here: ${[...new Set(r.skipped)].slice(0, 4).join(", ")}${r.skipped.length > 4 ? "..." : ""}` : "";
      setSt({ done: `Dock: ${r.dock} apps, home: ${r.home} added${miss}` });
    } catch (e) {
      setSt({ error: (e as Error).message });
    }
  };
  return (
    <div style={S.row} data-import-home>
      <div style={{ ...(typeof st === "object" && "error" in st ? S.errorText : S.muted), ...S.grow }}>
        {st === "working" ? `Taking ${name}'s home and dock...` : typeof st === "object" ? ("done" in st ? st.done : `Import: ${st.error}`) : `Use ${name}'s home and dock here`}
      </div>
      {st !== "working" && !(typeof st === "object" && "done" in st) && (
        <button style={S.btn} data-import-home-go onClick={run}>{typeof st === "object" ? "Try again" : "Import"}</button>
      )}
    </div>
  );
}

type RevokeState = "idle" | "confirm" | "sending" | { error: string };

/**
 * A device's place in the realm, seen from an approver: enrolled -> Revoke (asked once: its realm and AI tokens stop
 * at once, and this device forgets it), shown revoked the moment it's confirmed, rolled back with the realm's words;
 * paired only -> how it joins (`powos devices enroll` on it, then approve it here).
 */
function Membership({ name, enrolled, revoke }: { name: string; enrolled: boolean; revoke: () => Promise<void> }) {
  const [st, setSt] = useState<RevokeState>("idle");
  if (!enrolled && st !== "sending") return <div style={S.muted} data-not-enrolled>Paired, not enrolled - run powos devices enroll on it, then approve it here</div>;
  const go = async () => {
    setSt("sending");
    try {
      await revoke();
    } catch (e) {
      setSt({ error: (e as Error).message });
    }
  };
  if (st === "sending") return <div style={S.muted} data-revoked>Revoked - {name} is out of the realm</div>;
  if (st === "confirm")
    return (
      <div style={S.confirm} data-revoke-confirm>
        <div>Revoke {name}? Its realm and AI tokens stop at once, and this device forgets it.</div>
        <div style={S.actions}>
          <button style={S.btn} data-revoke-yes onClick={go}>Revoke</button>
          <button style={S.ghost} onClick={() => setSt("idle")}>Cancel</button>
        </div>
      </div>
    );
  return (
    <div style={S.row}>
      <div style={{ ...S.muted, ...S.grow }}>Enrolled</div>
      {typeof st === "object" && <div style={S.errorText} data-revoke-error>Revoke: {st.error}</div>}
      <button style={S.ghost} data-revoke onClick={() => setSt("confirm")}>{typeof st === "object" ? "Try again" : "Revoke"}</button>
    </div>
  );
}

const dotColor = (live?: Live, s?: Status) => (!live ? "var(--color-muted)" : s?.online ? "var(--status-working)" : "var(--status-stalled)");

function Actions({ actions, pending, run }: { actions: Cap[]; pending?: Pending; run: (a: Cap) => void }) {
  const inFlight = !!pending && !pending.error;
  return (
    <div style={S.actions}>
      {actions.map((a) => (
        <button key={a} data-action={a} style={inFlight && pending!.action === a ? { ...S.btn, ...S.btnOn } : S.btn} disabled={inFlight} onClick={() => run(a)}>
          {LABEL[a]}
        </button>
      ))}
    </div>
  );
}

/** Where Locate found it: coordinates, how close, how old, and a maps link. */
function Where({ name, found }: { name: string; found: Found }) {
  const p = found.place;
  return (
    <div style={S.row} data-device-place>
      <div style={{ ...S.grow, ...S.muted }}>{placeWords(p, (Date.now() - found.got) / 1000)}{p.fresh === false && " (last known)"}</div>
      <a style={S.btn} href={mapsUrl(p)} target="_blank" rel="noopener" aria-label={`open ${name} in maps`}>Open in maps</a>
    </div>
  );
}

/** A refusal in the device's words, with the one next step: try again, or sleep anyway when something was running. */
function Refused({ pending, run, dismiss }: { pending: Pending; run: (a: Cap, force?: boolean) => void; dismiss: () => void }) {
  const why = pending.busy ? `busy - ${pending.busy.join(", ")} would stop` : pending.error;
  return (
    <div style={S.error} data-device-error>
      <div>{LABEL[pending.action]}: {why}</div>
      <div style={S.actions}>
        {pending.busy
          ? <button style={S.btn} data-force onClick={() => run(pending.action, true)}>Sleep anyway</button>
          : <button style={S.btn} data-retry onClick={() => run(pending.action)}>Try again</button>}
        <button style={S.ghost} data-dismiss onClick={dismiss}>OK</button>
      </div>
    </div>
  );
}

function powerWords(p: Status["power"]): string | null {
  if (!p) return null;
  if (p.battery != null) return `${p.battery}%${p.charging ? " charging" : ""}`;
  return p.source === "ac" ? "on mains" : null;
}

/** Screen, lock and ring: "screen on", "locked", "ringing". */
const stateWords = (s: Status) => [s.screen && `screen ${s.screen}`, s.locked && "locked", s.ringing && "ringing"];

function line(d: Device, s: Status | undefined, live: Live): string {
  const kind = KIND[d.kind] ?? d.kind;
  if (live.auth) return `${kind} - doesn't know this device any more: forget it and pair again`;
  if (!s?.online) return `${kind} - off or not reachable`;
  const busy = s.busy ?? [];
  return [
    kind,
    powerWords(s.power),
    ...stateWords(s),
    busy.length > 0 && `busy: ${busy.length === 1 ? busy[0] : `${busy.length} things`}`,
  ].filter(Boolean).join(" · ");
}
