/**
 * Find my device, the pure parts both pages share (shell/test/findmy.test.ts): where a device said it is (locate's
 * answer, devices/FindMy.kt place()), in words and as a maps link, and which of the account's signed-in devices can be
 * rung / located from here (devices/FindMyRemote.kt through the realm: an Android PowOS device, not a test device, not
 * this one). The Devices app's paired cards (apps/devices, `@powos/shared/findmy`) and the AI page's Devices tab plus
 * the Devices app's signed-in cards (./findmyactions.tsx) all use these.
 */
import type { AccountDevice } from "./devicesview.ts";

/** Where a device said it is ("locate"): the phone's fused location, fresh or its last known one. */
export interface Place {
  lat: number;
  lon: number;
  accuracy_m: number | null;
  at: number;
  age_s: number;
  provider?: string;
  fresh?: boolean;
}

const ago = (s: number) => (s < 90 ? "just now" : s < 5400 ? `${Math.round(s / 60)} min ago` : s < 129600 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} days ago`);

/**
 * "59.91273, 10.74609 · within 12 m · 3 min ago": the age the device reported (its own clock, never compared with
 * ours) plus [sinceS], the seconds since its answer came.
 */
export function placeWords(p: Place, sinceS = 0): string {
  const age = p.age_s + Math.max(0, sinceS);
  return [`${p.lat.toFixed(5)}, ${p.lon.toFixed(5)}`, p.accuracy_m != null && `within ${Math.round(p.accuracy_m)} m`, ago(age)].filter(Boolean).join(" · ");
}

/** A maps link for [p] (Google Maps' universal URL: the Maps app on a phone, the web elsewhere). */
export const mapsUrl = (p: Place) => `https://www.google.com/maps/search/?api=1&query=${p.lat},${p.lon}`;

export type FindMyOp = "ring" | "ring_stop" | "locate";

/** devices.findMy's answer: done (locate's result is a Place), or sent and not answered yet (asleep, away). */
export type FindMyReply = { ok: true; result?: unknown } | { pending: true; id?: string };

/** Ask another device of the account (the bridge's devices.findMy); rejects with the reason. */
export type FindMyAsk = (to: string, op: FindMyOp) => Promise<FindMyReply>;

/**
 * Whether [d] gets Ring / Locate through the account: PowOS's Android app answers them (FindMy.kt); a desktop has no
 * Find my yet, a test device (kind "test", tools/phone/verify) is never one to ring, a removed one is gone, and this
 * device can't ring itself from its own list.
 */
export function canFindMy(d: AccountDevice): boolean {
  if (d.self || d.revoked || (d.kind ?? "").toLowerCase() === "test") return false;
  return /android/i.test(d.platform ?? "") || /phone|tablet|fold|android/i.test(d.kind ?? "");
}

/** The words for a reply that was sent but not answered yet. */
export const pendingWords = (op: FindMyOp) =>
  op === "locate" ? "Asked - it answers when it next checks in" : op === "ring" ? "Sent - it rings when it next checks in" : "Sent - it stops when it next checks in";
