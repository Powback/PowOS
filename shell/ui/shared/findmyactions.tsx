/**
 * Ring / Stop ringing / Locate on one of the account's signed-in devices (the user, 11-29: "we should probably have that
 * functionality on the devices app"), for a device this one hasn't paired too: the ask goes through the account's
 * realm (devices/FindMyRemote.kt, the bridge's devices.findMy). The AI page's Devices tab rows (ui/aidevices.tsx) and
 * the Devices app's signed-in cards (apps/devices lib/account.tsx, `@powos/shared/findmyactions`) both draw it. Ring
 * shows "Stop ringing" at once and rolls back with the reason when it's refused; Locate shows "Locating…" at once,
 * then where it is (coordinates, how close, how old, Open in maps) or why not. Styled inline on the theme's tokens,
 * like missingapps.tsx, so it looks the same in the shell and in an app's own page.
 */
import { useEffect, useState } from "preact/hooks";
import type { AccountDevice } from "./devicesview.ts";
import { canFindMy, mapsUrl, pendingWords, placeWords, type FindMyAsk, type FindMyOp, type Place } from "./findmy.ts";
import { optimistic } from "./pending.tsx";

const S: Record<string, Record<string, string | number>> = {
  wrap: { display: "flex", flexDirection: "column", gap: "6px", marginTop: "8px" },
  row: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: "8px" },
  btn: { font: "inherit", fontSize: "14px", padding: "6px 14px", minHeight: "32px", borderRadius: "16px", border: 0, background: "var(--control-fill, var(--soft-fill, rgba(127,127,127,.18)))", color: "inherit", cursor: "pointer" },
  on: { background: "var(--color-accent, #4a8cff)", color: "var(--color-on-accent, #fff)" },
  note: { fontSize: "var(--text-small, 13px)", color: "var(--color-muted)", overflowWrap: "anywhere" },
  error: { fontSize: "var(--text-small, 13px)", color: "var(--status-stalled, #d08a2b)", overflowWrap: "anywhere" },
  link: { fontSize: "14px", color: "var(--color-accent, inherit)" },
};

/** The phone's own ring stops by itself after 5 min (FindMy.RING_MAX_S): the button follows. */
const RING_MAX_MS = 300_000;

const why = (e: unknown) => (e instanceof Error ? e.message : String(e ?? "")) || "it didn't answer";

type Found = { place: Place; got: number };

/** [d]'s Find my state and its two actions, each shown at once (ring optimistic, locate "Locating…"). */
function useFindMy(d: AccountDevice, ask: FindMyAsk | undefined) {
  const [ringing, setRinging] = useState(false);
  const [locating, setLocating] = useState(false);
  const [found, setFound] = useState<Found | null>(null);
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    if (!ringing) return;
    const t = setTimeout(() => setRinging(false), RING_MAX_MS);
    return () => clearTimeout(t);
  }, [ringing]);
  const name = d.name || "it";
  const ring = (on: boolean) => {
    const op: FindMyOp = on ? "ring" : "ring_stop";
    optimistic(
      () => (setError(""), setNote(""), setRinging(on)),
      () => ask!(d.id, op),
      (e) => (setRinging(!on), setError(`Couldn't ${on ? "ring" : "stop"} ${name}: ${why(e)}`)),
    )
      .then((r) => setNote("pending" in r ? pendingWords(op) : ""))
      .catch(() => {});
  };
  const locate = () => {
    setError("");
    setNote("");
    setLocating(true);
    ask!(d.id, "locate")
      .then((r) => ("pending" in r ? setNote(pendingWords("locate")) : setFound({ place: r.result as Place, got: Date.now() })))
      .catch((e) => setError(`Couldn't locate ${name}: ${why(e)}`))
      .finally(() => setLocating(false));
  };
  return { ringing, locating, found, note, error, ring, locate };
}

/** Where Locate found it: coordinates, how close, how old, and a maps link. */
function Where({ name, found }: { name: string; found: Found }) {
  return (
    <div style={S.row} data-findmy-place>
      <span style={S.note}>
        {placeWords(found.place, (Date.now() - found.got) / 1000)}
        {found.place.fresh === false && " (last known)"}
      </span>
      <a style={S.link} href={mapsUrl(found.place)} target="_blank" rel="noopener" aria-label={`open ${name} in maps`}>
        Open in maps
      </a>
    </div>
  );
}

/** What the ask is doing: ringing, sent and not answered yet, or why it didn't work. */
function Lines({ f }: { f: ReturnType<typeof useFindMy> }) {
  if (f.error)
    return (
      <span style={S.error} role="alert" data-findmy-error>
        {f.error}
      </span>
    );
  const line = f.note || (f.ringing ? "ringing" : "");
  return line ? (
    <span style={S.note} role="status" data-findmy-note>
      {line}
    </span>
  ) : null;
}

/** [d]'s Find my buttons and what they found; nothing for a device that can't be asked from here (canFindMy) or without [ask]. */
export function FindMyActions({ d, ask }: { d: AccountDevice; ask?: FindMyAsk }) {
  const f = useFindMy(d, ask);
  if (!ask || !canFindMy(d)) return null;
  return (
    <div style={S.wrap} data-findmy={d.id}>
      <div style={S.row}>
        <button type="button" style={f.ringing ? { ...S.btn, ...S.on } : S.btn} data-findmy-ring={f.ringing ? "stop" : "ring"} aria-pressed={f.ringing} onClick={() => f.ring(!f.ringing)}>
          {f.ringing ? "Stop ringing" : "Ring"}
        </button>
        <button type="button" style={S.btn} data-findmy-locate disabled={f.locating} aria-busy={f.locating} onClick={f.locate}>
          {f.locating ? "Locating…" : "Locate"}
        </button>
      </div>
      <Lines f={f} />
      {f.found && <Where name={d.name || "it"} found={f.found} />}
    </div>
  );
}
