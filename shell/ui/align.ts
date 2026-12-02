/**
 * The theme's alignment, per surface (Settings > style > alignment; the user, 2026-10-31 15:42-15:43: "make this bar
 * bottom aligned ... in unfolded mode. Same with the control center and the notifications ... maybe this should be
 * like a setting in the theme: bottom aligned, middle aligned, top aligned"). Three surfaces - the launcher (its app
 * grid and A-Z bar), the notifications, the control center - each with its own choice folded and unfolded:
 * - "top": as before (the grid from the top, the A-Z bar centred; the cards under their header; folded the control
 *   center's card on top, unfolded its body centred under its header - 10-29's "centered vertically").
 * - "middle": the content centred in the surface.
 * - "bottom": the content stacks from the surface's foot up - the grid's last row and the A-Z bar's end just over the
 *   search bar, the newest notification nearest the thumb, the control center's tiles low - and scrolls up for more.
 * Unset, unfolded is bottom and folded top (a coded default: stored() never writes it, so a later default can change) -
 * except the notifications: top folded and unfolded, the newest at the top (the user, 11-01 16:47: "Let's move the
 * notifications to the top"; DEFAULT_OF). Their stored pick moved to top once (shadeMoved), bottom still a choice.
 * Shown as html[data-align-<surface>] - CSS only (shell.css "Alignment"), applied live; the other pages (the shade, the
 * launcher over an app) follow a pick on home through the storage event, no reload.
 */
import { computed, effect, signal } from "@preact/signals";
import { dockMode, stored } from "../state.ts";

export type Align = "top" | "middle" | "bottom";
export const ALIGNS: Align[] = ["top", "middle", "bottom"];
export type AlignSurface = "launcher" | "shade" | "control";
export type AlignMode = "folded" | "unfolded";

/**
 * Unfolded for the shade (wider than the cover's 404, as hosts/wide.ts's 700): two columns side by side - the
 * notifications left, the control center right, each its own scroll. Folded it stays the one stacked list.
 */
export const wideShade = signal(innerWidth >= 700);
addEventListener("resize", () => (wideShade.value = innerWidth >= 700));

const DEFAULT: Record<AlignMode, Align> = { folded: "top", unfolded: "bottom" };
/** The notification list's default: top, both modes (the user, 11-01 16:47: "Let's move the notifications to the top"). */
const DEFAULT_OF: Partial<Record<AlignSurface, Record<AlignMode, Align>>> = { shade: { folded: "top", unfolded: "top" } };
const key = (s: AlignSurface, m: AlignMode) => `align.${s}.${m}`;
const own = Object.fromEntries(
  (["launcher", "shade", "control"] as AlignSurface[]).flatMap((s) => (["folded", "unfolded"] as AlignMode[]).map((m) => [key(s, m), stored(key(s, m), "")])),
);
/**
 * The user's ask (11-01 16:47) applied to their own stored pick too, once: a stored non-top choice for the notifications
 * becomes top, recorded as their pick, and the marker (align.shade-moved-top) keeps it from ever re-applying - a later pick of
 * bottom sticks. Unset stays unset (the default above is top already). The launcher and control center are untouched.
 */
const shadeMoved = stored("align.shade-moved-top", "");
if (!shadeMoved.peek()) {
  for (const m of ["folded", "unfolded"] as AlignMode[]) {
    const v = own[key("shade", m)];
    if (v.peek() && v.peek() !== "top") v.value = "top";
  }
  shadeMoved.value = "1";
}
/**
 * "Open where the finger starts" (the user, 11-01: "What if we make it like position itself based on where it got
 * activated ... if I'm on the homepage and I open it by swiping ... close to the bottom, then the notification center
 * shows up close to the bottom where I like opened it" - then "Or do you think that will break muscle memory? maybe it
 * should be an option, like a toggle"): "on", or unset = off (the default: the panels where their alignment puts them).
 * On, the shade and the control center open placed around the height the pull started at (pullAt, the host's
 * "shade.panel" { y }); a pull from the status bar is at the top, so it opens as before.
 */
export const anchorPull = stored("align.anchor", "");
/**
 * Where this pull started: the finger's height as a fraction of the screen (0 top .. 1 bottom), or null - a pull with
 * no start (Settings, a tile's open, an older host) or the toggle off. Set by the shade's page per pull (shade.tsx).
 */
export const pullAt = signal<number | null>(null);
/** The fraction of the screen the anchored content may span at most: a long list still opens near the finger, scrolling. */
const ANCHOR_SPAN = 0.55;
/**
 * The anchored content's top (CSS px from the surface's top): [h] tall, centred on the finger [at] (0..1) in a surface
 * [height] tall, kept on screen - the status bar's pull (at ~0) opens at the top, one near the foot ends at the foot.
 */
export function anchorTop(at: number, h: number, height: number): number {
  const span = Math.min(h, height * ANCHOR_SPAN);
  return Math.round(Math.max(0, Math.min(at * height - span / 2, height - span)));
}
const toggles: Record<string, { value: string }> = { "align.anchor": anchorPull };
// A pick on another page (Settings is home's): this page's copy at once.
addEventListener("storage", (e) => {
  const k = e.key?.replace(/^powos\./, "");
  if (k && own[k]) own[k].value = e.newValue ?? "";
  else if (k && toggles[k]) toggles[k].value = e.newValue ?? "";
});

const valid = (v: string, s: AlignSurface, m: AlignMode): Align => ((ALIGNS as string[]).includes(v) ? (v as Align) : (DEFAULT_OF[s] ?? DEFAULT)[m]);
/** [s]'s choice for [m], the default while unset (what the settings show and set). */
export const alignChoice = (s: AlignSurface, m: AlignMode) => ({
  get value(): Align {
    return valid(own[key(s, m)].value, s, m);
  },
  set value(v: Align) {
    own[key(s, m)].value = v;
  },
});
/** The mode a surface is in now: the launcher follows home's (dockMode), the shade its own two-column width. */
const modeOf = (s: AlignSurface): AlignMode => ((s === "launcher" ? dockMode.value !== "mobile" : wideShade.value) ? "unfolded" : "folded");
/** A check's choice for this page only, never stored (as state.ts dockTry). */
export const alignTry = signal<Partial<Record<AlignSurface, Align>>>({});
export const alignOf = (s: AlignSurface) => alignTry.value[s] ?? alignChoice(s, modeOf(s)).value;
/**
 * The launcher's search results read bottom-up - the best match nearest the bar - on both screens, unless this mode's
 * launcher alignment is picked top or middle (the user's stored pick, or a check's alignTry). Not alignOf: its coded
 * default is top folded, which put the cover screen's results upside down against the inner screen's (board
 * folded-drawer-same-order-as-unfolded); the bar is at the foot on both screens, so unpicked both read from it.
 */
export function resultsBottomUp() {
  const picked = alignTry.value.launcher ?? own[key("launcher", modeOf("launcher"))].value;
  return !(ALIGNS as string[]).includes(picked) || picked === "bottom";
}
const shown = computed(() => (["launcher", "shade", "control"] as AlignSurface[]).map((s) => [s, alignOf(s)] as const));
effect(() => {
  for (const [s, a] of shown.value) document.documentElement.dataset[`align${s[0].toUpperCase()}${s.slice(1)}`] = a;
});
