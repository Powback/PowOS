/**
 * The control center ON A DESKTOP: the curation, not a second control center. ui/control.tsx is ONE component for both
 * hosts (the user, 2026-12-30: "it should use the same fucking shit") - the same tiles, the same sliders, the same
 * media cards, the same edit mode. What differs between a OnePlus and this box is only WHICH controls there are, what
 * each is called, and which of them this machine can actually do; that is what lives here, so control.tsx keeps one
 * code path and the phone's own tables (control.tsx QUICK / SECTIONS / WORD) are untouched.
 *
 * Two rules this file exists to keep:
 *  - the desktop's list is the desktop's: no torch, mobile data, NFC, wallet, QR scanner, auto-rotate, controller pad
 *    or phone checks - none of them means anything on a PC, and a tile that means nothing is worse than no tile;
 *  - hide, don't fake (QuickCaps, types.ts): a desktop PC has no ambient-light sensor and no silent/vibrate/ring
 *    ringer, and a box with no DDC-capable monitor takes no brightness at all. The host SAYS so (qs.caps), the page
 *    leaves the control out, and nothing is drawn dead or greyed. A host that answers no caps (the phone) keeps
 *    everything: `can()` is true by default.
 *
 * The tile ids are the host's (sources/powos-shell/src/quick.cpp): wifi, airplane, bt, dnd, night, battery today.
 * Ids this box does not serve yet (vpn, audio, displays, screenshot, screenrecord, the session three) are in the
 * tables anyway: a table only says WHERE a tile goes and what it is called if it arrives, and the day the host serves
 * one it lands in the right section with the right word instead of under Tools called "Lock screen".
 */
import { signal } from "@preact/signals";
import { powos } from "../bridge.ts";
import type { QuickCaps, QuickTile } from "../types.ts";
import type { IconName } from "./icons.tsx";
import { FOCUS_ID } from "./focus.ts";
import { FPS_ID } from "./fpstile.ts";
import { PAD_ID } from "./padtile.ts";
import { TESTS_ID } from "./tests.ts";

/** This page's host is powos-shell, the desktop's (hosts/desktop.ts sets it; the phone is "android", a browser "mock"). */
export const deskHost = powos.host === "powos";

// The desktop's own sizing for the shared component (.cc.desk), loaded only where it applies - the phone's pages
// never fetch it. As ui/desktop.tsx does with desktop.css: data-hot so hot.ts swaps it in place.
if (deskHost && typeof document !== "undefined") {
  const css = document.createElement("link");
  css.rel = "stylesheet";
  css.href = "./ui/controldesk.css";
  css.dataset.hot = "";
  document.head.append(css);
}

/**
 * What this box can switch at all. Absent (the phone, an older desktop host) means "everything shown works", which is
 * exactly what the phone's control center has always assumed - so [can] defaults to true and no phone render moves.
 */
export const caps = signal<QuickCaps | null>(null);
export const can = (k: keyof QuickCaps) => caps.value?.[k] ?? true;

let asked = false;
/**
 * Asked once a page. A host without qs.caps is not an error and logs nothing (it is the phone); a host that HAS caps
 * and rejects is broken and says so once - the difference the control center could not tell before, because every
 * missing area and every broken one came back as the same swallowed rejection.
 */
export function askCaps() {
  if (asked || !powos.qs.caps) return;
  asked = true;
  powos.qs.caps().then((c) => (caps.value = c), (e) => console.warn("[cc] qs.caps rejected:", e));
}
askCaps();

/** The first row, in this order unless the user rearranges it: what a desktop reaches for. */
export const DESK_QUICK = ["wifi", "vpn", "bt", "audio", "night", "dnd"];

/**
 * Every control by section; what no section names falls into the last one (control.tsx keeps that rule, so a tile the
 * host adds tomorrow still appears). Session last-but-one for that reason: tools is the catch-all.
 */
export const DESK_SECTIONS: { id: string; label: string; members: string[] }[] = [
  { id: "network", label: "network", members: ["wifi", "vpn", "hotspot", "airplane"] },
  { id: "devices", label: "devices", members: ["bt", "audio", "displays"] },
  { id: "display", label: "display & focus", members: ["night", "darkmode", "dnd", FOCUS_ID, "battery"] },
  { id: "session", label: "session", members: ["lock", "suspend", "logout"] },
  { id: "tools", label: "tools", members: ["screenshot", "screenrecord", "powstream", FPS_ID] },
];

/** Each control's one word under its chip. */
const DESK_WORD: Record<string, string> = {
  wifi: "wi-fi",
  vpn: "vpn",
  hotspot: "hotspot",
  airplane: "airplane",
  bt: "bluetooth",
  audio: "sound",
  displays: "displays",
  night: "night",
  darkmode: "dark",
  dnd: "dnd",
  screenshot: "screenshot",
  screenrecord: "record",
  powstream: "stream",
  lock: "lock",
  suspend: "sleep",
  logout: "log out",
};

/**
 * The icons the phone's table (control.tsx TILE_ICONS) has no entry for, and the two it has that mean something else
 * here: "battery" on a PC is the power PROFILE, not a saver switch (a leaf when saving, the chip when not), and night
 * colour is this box's eye comfort.
 */
const DESK_ICONS: Record<string, IconName | [IconName, IconName]> = {
  vpn: "vpn",
  audio: "speakerWireless",
  displays: "monitor",
  night: ["eyeOutline", "moonWaningCrescent"],
  battery: ["chip", "leaf"],
  powstream: "cast",
  lock: "lockOutline",
  suspend: "moonWaningCrescent",
  logout: "accountCircleOutline",
};

/**
 * Never on a desktop, whatever a host reports: the phone's hardware tiles, and PowOS's own phone-only ones (the
 * controller overlay is a game pad over an Android game, the phone checks are the verify runner on the phone).
 */
const DESK_LEFT_OUT = new Set([
  "flashlight",
  "cell",
  "nfc",
  "wallet",
  "qr_code_scanner",
  "rotation",
  "location",
  "controls",
  "calculator",
  PAD_ID,
  TESTS_ID,
]);

export const deskLeftOut = (id: string) => DESK_LEFT_OUT.has(id);

/** The desktop's word for a control, or null to leave the phone's table to it. The power tile's word is its profile. */
export function deskWord(t: QuickTile): string | null {
  if (t.id === "battery") return (t.detail || "power").replace("power-saver", "saver");
  return DESK_WORD[t.id] ?? null;
}

/** The desktop's icon for a control (one name, or [off, on]), or null for the phone's. */
export const deskIcon = (t: QuickTile): IconName | [IconName, IconName] | null => DESK_ICONS[t.id] ?? null;
