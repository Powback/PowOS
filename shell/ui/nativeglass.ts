/**
 * Live glass: the display compositor blurs what's behind each glass surface (GlassBlur.kt: SurfaceFlinger's blur
 * regions on the page's window), and the page only tints them (theme.css: html.glass-native). Nothing is blurred in
 * the WebView, live or once: the wallpaper - a live one too - shows through blurred, as it is, as the surfaces move.
 *
 * The host says over the native port whether the compositor blurs for this page ("b.state 1|0": the style's switch,
 * Android's own - battery saver turns window blurs off -, an Android without the call); while it doesn't, ui/glass.ts
 * frosts its picture of the wallpaper as before (the rollback: Style "glass.live-blur" off, or `__glass.native(false)`
 * from CDP for this page only).
 *
 * The page sends where its surfaces are as rounded rectangles on the screen ("b.r ..."), every frame while anything
 * moves (a swipe, a transition, a panel sliding) and once when they come, go or change - nothing while home is still:
 * no frame callback at rest (the loop stops a few still frames after the last change, MOVING_STILL_FRAMES at most
 * while a carrier animates without moving glass), and only a set that differs is sent.
 * The host applies each set on the window's next drawn frame, the frame that shows the page as it was measured.
 */
import { signal } from "@preact/signals";
import { fromNative, native, nextFrameId, send } from "../apps/native.ts";
import { powos } from "../bridge.ts";
import { themeBlur } from "./glassblur.ts";
import { viewport } from "./viewport.ts";

const root = document.documentElement;
const mode = new URLSearchParams(location.search).get("mode") ?? "home";
/**
 * Pages whose window is over the wallpaper and nothing else: what's behind it is what the glass shows.
 */
// The lock face too: PowosLockActivity's window has FLAG_SHOW_WALLPAPER, so the wallpaper layer is right under it
// whatever app is further down - its cards blur the wallpaper live, as home's. With the frosted picture (ui/glass.ts)
// the cards' blur was a copy made once: it slid with the cards as the face lifted and never showed what moved behind
// ("the bg elements on the lockscreen still has static blur", 2026-10-28). The picture stays the fallback while the
// host doesn't blur (b.state 0).
// Quick Tools (ui/quicktools.tsx) too: a card in a window over any app, the compositor blurring what's under the card
// alone (a region of that window - the app under it, as it is).
// The desktop's home (powos-shell) too: a surface under every window, KWin blurring the wallpaper under its tiles.
const OVER_WALLPAPER = new Set(["home", "lock", "quicktools", "desktop", "statusbar"]);
/** The surfaces with glass (theme.css): one inside another is only a soft fill on it, not glass of its own. */
const SURFACES = ".tile, .notif-panel, .status-chrome .chrome-surface";

/**
 * The web windows above a surface ([el]): ui/webwindows.tsx bodiesOver, viewport CSS px, l t r b. That file sets
 * globalThis.__wwCutouts (an import either way closes a module cycle through apps/native.ts).
 */
type Clip4 = [number, number, number, number];
/** One measure's windows per page (bodiesOver fills it): each window's rect read once a measure, not per surface. */
let windowsSeen = new Map<Element, [number, Clip4][]>();
const windowsOver = (el: Element): Clip4[] =>
  (globalThis as { __wwCutouts?: (el: Element, seen?: Map<Element, [number, Clip4][]>) => Clip4[] }).__wwCutouts?.(el, windowsSeen) ?? [];

/**
 * A surface's region box (its joined sides reaching over) and its own box, whole, and whether a web window above it
 * overlaps it. Such a region goes to the host's glass layer UNDER the windows (GlassBlur.under: it blurs the wallpaper
 * only, and the window's layer draws over it), never trimmed or dropped: the uncovered part keeps its blur right up to
 * the window's edge and the covered part is simply under the window. (Before 2026-10-30 the region was cut around the
 * window - and dropped when the rest wasn't one rounded rect: "if they're above some of the widgets the widget stops
 * having like blur".)
 */
function regionBoxes(el: Element, s: Shape, r: DOMRect): { box: [number, number, number, number]; own: [number, number, number, number]; under: boolean } {
  // A side joined to a neighbour reaches half a CSS px into it: two regions meeting at a fractional device pixel each
  // antialias the shared edge, and unblurred wallpaper showed through between them as a hairline.
  const [jt, jr, jb, jl] = s.joined;
  const reach = el.classList.contains("bridge") ? BRIDGE_REACH : JOIN_OVERLAP;
  const box: [number, number, number, number] = [r.left - reach * jl, r.top - reach * jt, r.right + reach * jr, r.bottom + reach * jb];
  const own: [number, number, number, number] = [r.left, r.top, r.right, r.bottom];
  return { box, own, under: overlaps(windowsOver(el), box) };
}
/** One of [windows] overlaps [box]. */
const overlaps = (windows: Clip4[], box: Clip4) => windows.some((c) => c[0] < box[2] && c[2] > box[0] && c[1] < box[3] && c[3] > box[1]);

/** The host blurs for this page (b.state 1). */
const hostBlurs = signal(false);
/** CDP's override for this page: false keeps the CSS glass whatever the host says. */
const wanted = signal(true);
/** The live glass is on: ui/glass.ts leaves its picture off, theme.css tints only. */
export const nativeGlass = signal(false);

/**
 * The liquid edges (LiquidGlass.kt): only from a host that bends the live wallpaper ("b.backdrop live":
 * WallpaperBackdrop.kt, the compositor's capture of the wallpaper's own surface). An older one bent OxygenOS's
 * screenshot of the video wallpaper, never the frame on screen - a grey frame inside every surface - so without that
 * word, none. `__glass.live.liquid(false)` from CDP turns them off for this page.
 */
// OFF by default (2026-10-21 08:53): the user found the refraction "a bit broken, looks weird" (smears, fringes,
// seams) - "less is more". Calm plain frost until the design agent signs off on a reviewed contact sheet.
const liquidWanted = signal(false);
/**
 * The lens (docs/research/glass-cost.md method a/c; off by default, picked in Settings > style > glass - [glassMethod] -
 * or from CDP for measurement): the host draws each surface whole from a copy of the wallpaper made once
 * (blurred at 1/8 - "blur" - or a plain 1/4 copy - "sharp"), refracted at the rim, and sends the compositor no blur
 * regions for home's surfaces. "uvmap": the same lens baked once per surface shape into UV maps (R/G/B offsets - the
 * colour bands - specular, coverage; LiquidGlass.kt/UvMap.kt), each frame only lookups into them and a tiny 1/16 copy.
 * `__glass.live.lens(true|"sharp"|"uvmap"|false)` from CDP.
 */
type Lens = "off" | "blur" | "sharp" | "uvmap";
const lensWanted = signal<Lens>("off");
/**
 * The glass method the user picked (Settings > style > glass; the user 12-01: "let me toggle blur method"): the host's
 * Style.GLASS_METHOD, said on every page's hello and on each change ("b.method <m>", GlassBlur.method) - home, the
 * shade, the status windows each switch at once, no restart. "live" the compositor's regions (the default), "lens" /
 * "lens-sharp" / "uvmap" the host's lens (b.lens 1/2/3: smoother on page swipes, docs/research/glass-cost.md), "simple" the
 * page's pre-blurred picture (the host also stops blurring for it: b.state 0). Only picks among the host's modes.
 * Cached in localStorage so a reload starts in the right mode before the host's hello answer.
 */
export type GlassMethod = "live" | "lens" | "lens-sharp" | "uvmap" | "simple";
export const GLASS_METHODS: GlassMethod[] = ["live", "lens", "lens-sharp", "uvmap", "simple"];
const METHOD_KEY = "powos.glass.method";
const asMethod = (v: string | null | undefined): GlassMethod | null => (GLASS_METHODS as string[]).includes(v ?? "") ? (v as GlassMethod) : null;
function cachedMethod(): GlassMethod {
  try {
    return asMethod(localStorage.getItem(METHOD_KEY)) ?? "live";
  } catch {
    return "live";
  }
}
export const glassMethod = signal<GlassMethod>(cachedMethod());
const LENS_CODE: Record<Lens, number> = { off: 0, blur: 1, sharp: 2, uvmap: 3 };
const liveBackdrop = signal(false);
fromNative.add((text) => {
  if (text === "b.backdrop live") liveBackdrop.value = true;
});
liveBackdrop.subscribe(() => sendLook());

/** Liquid glass's look, from the theme (theme.css --liquid-*), to the host: on with the live glass, again per theme. */
function sendLook() {
  if (!nativeGlass.value) return;
  const css = getComputedStyle(root);
  // A theme without the tokens (an older theme.css): theme.css's own defaults.
  const n = (name: string, fallback: number) => {
    const v = parseFloat(css.getPropertyValue(name));
    return Number.isFinite(v) ? v : fallback;
  };
  const on = liquidWanted.value && liveBackdrop.value;
  send(`b.liquid ${devicePixelRatio} ${on ? n("--liquid-band", 14) : 0} ${n("--liquid-refraction", 9)} ${n("--liquid-rim", 0.5)} ${n("--liquid-dispersion", 0.25)}`);
  // The lens: its own word, so an older host (no "b.lens") ignores it and keeps the live blur. Same theme tokens.
  const lens = liveBackdrop.value ? LENS_CODE[lensWanted.value] : 0;
  send(`b.lens ${devicePixelRatio} ${lens} ${n("--liquid-band", 14)} ${n("--liquid-refraction", 9)} ${n("--liquid-rim", 0.5)} ${n("--liquid-dispersion", 0.25)}`);
}
powos.on("theme.changed", () => setTimeout(sendLook, 0));
liquidWanted.subscribe(() => sendLook());
lensWanted.subscribe(() => sendLook());

/**
 * The host binds "b.f <id> ..." regions to the draw that shows page frame <id> ("b.sync 1", GlassBlur.frameCommand).
 * An older host never says it: "b.r" then, applied on its next draw (a frame early or late under load).
 */
let frameSync = false;
let syncOff = false;
fromNative.add((text) => {
  if (text === "b.sync 1") frameSync = true;
});

function update() {
  const on = OVER_WALLPAPER.has(mode) && hostBlurs.value && wanted.value && glassMethod.value !== "simple" && !!native.value;
  if (on === nativeGlass.value) return;
  nativeGlass.value = on;
  root.classList.toggle("glass-native", on);
  last = "";
  sendLook();
  if (on) kick();
  else (send("b.r 1 0"), (resting = false));
}

fromNative.add((text) => {
  if (!text.startsWith("b.state ")) return;
  hostBlurs.value = text.endsWith("1");
  update();
  // Said again (the host on resume): its regions are gone with the window's last frame - send them anew.
  if (nativeGlass.value) (void (last = ""), kick());
});
native.subscribe((p) => {
  if (p && OVER_WALLPAPER.has(mode)) send("b.hello");
  update();
});
wanted.subscribe(update);
fromNative.add((text) => {
  const m = text.startsWith("b.method ") ? asMethod(text.slice(9).trim()) : null;
  if (m) glassMethod.value = m;
});
// Another page of this app picked it (the settings over home; the shade's own page): at once, before the host says so.
addEventListener("storage", (e) => {
  const m = e.key === METHOD_KEY ? asMethod(e.newValue) : null;
  if (m) glassMethod.value = m;
});
glassMethod.subscribe((m) => {
  try {
    localStorage.setItem(METHOD_KEY, m);
  } catch {}
  lensWanted.value = m === "lens" ? "blur" : m === "lens-sharp" ? "sharp" : m === "uvmap" ? "uvmap" : "off";
  update();
});

// ---- where the surfaces are -------------------------------------------------------------------------------------------

/** What doesn't change from frame to frame about a surface: its corners, what clips it (re-read when things change). */
interface Shape {
  radii: [number, number, number, number];
  /** Ancestors that clip it (overflow other than visible). */
  clips: Element[];
  /** Ancestors (and itself) whose opacity can fade it. */
  chain: Element[];
  /** Sides joined to a neighbour (a merged widget group: --jt/--jr/--jb/--jl), top, right, bottom, left: 1 or 0. */
  joined: [number, number, number, number];
  /** Its own compositor radius (--glass-blur-native set on it: PowOS AI's frost, stronger than home's tiles), or 0. */
  blur: number;
}
let shapes = new Map<Element, Shape>();
let shapesDirty = true;

/**
 * A merged tile's sides joined to a neighbour. A seam's bridge (grid.tsx seams: the gutter along a shared span) joins
 * the two faces along its long sides: it reaches into both, or the fractional device pixel where the wide tile's free
 * bottom meets it showed a hairline of unblurred wallpaper through the merged L. Its ends stay put (the group's edge).
 */
function joinedSides(el: HTMLElement, j: (side: string) => number): [number, number, number, number] {
  if (el.classList.contains("bridge")) return el.offsetWidth >= el.offsetHeight ? [1, 0, 1, 0] : [0, 1, 0, 1];
  return el.parentElement?.classList.contains("joined") ? [j("t"), j("r"), j("b"), j("l")] : [0, 0, 0, 0];
}

/**
 * Whether an ancestor clips (overflow other than visible, a clip-path): read once per reshape for all the surfaces
 * under it. 2026-10-30: each surface read every ancestor's computed style again - a page of tiles shares them - and a
 * reshape was the one attributed long frame of an idle home (nativeglass.ts:frame 28 ms of script).
 */
let clipsOf = new Map<Element, boolean>();

function shapeOf(el: HTMLElement): Shape {
  const cs = getComputedStyle(el);
  const r = (v: string) => parseFloat(v) || 0;
  const clips: Element[] = [];
  const chain: Element[] = [el];
  for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
    chain.push(p);
    let c = clipsOf.get(p);
    if (c === undefined) {
      const s = getComputedStyle(p);
      clipsOf.set(p, (c = s.overflowX !== "visible" || s.overflowY !== "visible" || s.clipPath !== "none"));
    }
    if (c) clips.push(p);
  }
  const j = (side: string) => (parseFloat(cs.getPropertyValue(`--j${side}`)) >= 1 ? 1 : 0);
  return {
    radii: [r(cs.borderTopLeftRadius), r(cs.borderTopRightRadius), r(cs.borderBottomRightRadius), r(cs.borderBottomLeftRadius)],
    clips,
    chain,
    joined: joinedSides(el, j),
    blur: parseFloat(cs.getPropertyValue("--glass-blur-native")) || 0,
  };
}

function reshape() {
  shapesDirty = false;
  clipsOf = new Map();
  const next = new Map<Element, Shape>();
  for (const el of document.querySelectorAll<HTMLElement>(SURFACES)) {
    // A surface inside another: a soft fill on that one's glass (theme.css), none of its own.
    if (el.parentElement?.closest(SURFACES)) continue;
    // A merged group's inner-corner fillet (grid.tsx seams) is a square with a quarter circle cut out of its tint: the
    // compositor's regions are rounded boxes only, so a region there blurred the whole square - a pale untinted
    // quarter-moon poking into the gutter at the L's inner corner. The fillet is tint only (12 px of it).
    if (el.classList.contains("fillet")) continue;
    // In the launcher (the pull-up AI panel's cards): soft fills on the launcher frame's glass - the frame's region
    // is the panel's one.
    if (el.closest(".launcher") && !el.classList.contains("launcher-frame")) continue;
    next.set(el, shapeOf(el));
  }
  shapes = next;
  clipsOf = new Map();
  // A surface's size changing with its content (a widget's text, a list growing): measured then, and only then.
  sized.disconnect();
  onScreen.disconnect();
  visible = new Map();
  for (const el of shapes.keys()) {
    sized.observe(el);
    if (el.parentElement) sized.observe(el.parentElement);
    onScreen.observe(el);
  }
}

/**
 * The surfaces' own size changes (their content, not their place: the triggers below see those), and their parents'
 * (a column whose other content grew moves the surfaces in it). A size other than the one seen before drops a page
 * swipe's kept set ([follow]); a first sighting (a reshape observes all again) doesn't.
 */
const sizes = new WeakMap<Element, string>();
const sized = new ResizeObserver((es) => {
  let grew: Element | null = null;
  for (const e of es) {
    const k = `${e.contentRect.width} ${e.contentRect.height}`;
    if (sizes.has(e.target) && sizes.get(e.target) !== k) {
      // A web window or its bar resized: only that window's glass (as its frame's style says: [windowMoves]).
      const w = e.target.closest(".webwindow");
      if (w) movedWindows.add(w);
      else grew = e.target;
    }
    sizes.set(e.target, k);
  }
  if (grew) unfollow(`resized ${nameOf(grew)}`);
  why("resized", es[0]?.target);
  kick();
});
/**
 * A surface coming on or off screen, or shown or hidden in a way no class or style write said (a display or
 * content-visibility from elsewhere): its visibility read again. Not a kick while a swipe slides: that is the swipe.
 */
const onScreen = new IntersectionObserver((es) => {
  for (const e of es) visible.delete(e.target);
  if (!follow) kick();
});

/** How far a joined side reaches into its neighbour (CSS px; ~1.4 device px at 2.76). */
const JOIN_OVERLAP = 0.5;
/**
 * How far a seam's bridge reaches into the two faces it joins (CSS px, per side). The bridge is only a gutter thick
 * (8 px): the compositor's blur of a region that thin samples little but its own edge, and it came out a flat grey
 * band between two frosted widgets. Reaching into each face (their regions blur the same wallpaper: the tint is CSS,
 * so nothing doubles) gives it the same frost as the faces, so the group reads as one glass shape.
 */
const BRIDGE_REACH = 16;

const f = (n: number) => (Math.round(n * 10) / 10).toString();

/** A surface's region before clipping: its box (joined sides reaching over), what clips it, its corners, its alpha. */
interface Raw {
  /** The surface (home for its foot strip): which slider it rides in a page swipe ([followFrom]). */
  el?: Element;
  /** Left, top, right, bottom on screen (CSS px), the joined sides' overlap in. */
  box: [number, number, number, number];
  /** The element's own box (its corners are cut where a clip or the screen's edge cuts it). */
  own: [number, number, number, number];
  clips: [number, number, number, number][];
  radii: number[];
  alpha: number;
  /** A square region (home's foot strip): no corners. */
  square?: boolean;
  /** The drawer follower (gesture.ts: a [data-p] element under a Web Animation) it moves with, during a drag. */
  follower?: Element;
  /** Which of its clips move with that follower. */
  clipsFollow?: boolean[];
  /** Its own compositor radius, or the theme's (0). */
  blur?: number;
  /** A web window above it overlaps it: its blur goes under the windows' layers (see [regionBoxes]). */
  under?: boolean;
}

/** The theme's blur radius for the compositor, read when the theme or the shapes change (not every frame). */
let blur = 28;
function readBlur() {
  blur = themeBlur();
}

/** Every surface's region as laid out now (one layout read of each surface, its clips and its fading ancestors). */
const measureRaw = (followers: Element[] = []): Raw[] => ((windowsSeen = new Map()), measureSurfaces(followers));

/** A measure's shared reads: an ancestor's opacity and a clip's box (a page's tiles share them), each read once. */
function sharedReads() {
  const seen = new Map<Element, number>();
  const opacity = (e: Element) => {
    let o = seen.get(e);
    if (o === undefined) seen.set(e, (o = parseFloat(getComputedStyle(e).opacity) || 0));
    return o;
  };
  // A clip that fades its edges (shell.css --scroll-fade-t/-b, where there's more to scroll): the blur ends half-way
  // into each fade, where the surface's tint is half gone - neither a hard blur edge past the fade nor a tint on bare
  // wallpaper before it.
  const clipBoxes = new Map<Element, [number, number, number, number]>();
  const clipBox = (c: Element) => {
    let b = clipBoxes.get(c);
    if (!b) {
      const q = c.getBoundingClientRect();
      const cs = getComputedStyle(c);
      const ft = parseFloat(cs.getPropertyValue("--scroll-fade-t")) / 2 || 0;
      const fb = parseFloat(cs.getPropertyValue("--scroll-fade-b")) / 2 || 0;
      clipBoxes.set(c, (b = [q.left, q.top + ft, q.right, q.bottom - fb]));
    }
    return b;
  };
  return { opacity, clipBox };
}

/**
 * Whether a surface is shown (display, visibility, content-visibility): read once and kept until something that can
 * change it - a class or style on it or an ancestor, a transition or animation on one, a reshape, or the
 * IntersectionObserver below seeing it come or go. 11-23 traces: checkVisibility 360-830 ms, read every frame.
 */
let visible = new Map<Element, boolean>();
function shownNow(el: Element): boolean {
  let v = visible.get(el);
  if (v === undefined) visible.set(el, (v = el.checkVisibility({ visibilityProperty: true })));
  return v;
}

/** A surface's box on screen, or null: gone, empty or hidden. */
function boxOf(el: Element): DOMRect | null {
  if (!el.isConnected) return null;
  const r = el.getBoundingClientRect();
  return r.width < 1 || r.height < 1 || !shownNow(el) ? null : r;
}

/** Surface [el]'s region as laid out now, or null: nothing of it on screen. */
function regionOf(el: Element, s: Shape, { opacity, clipBox }: ReturnType<typeof sharedReads>, follower?: Element): Raw | null {
  const r = boxOf(el);
  if (!r) return null;
  const cut = regionBoxes(el, s, r);
  let alpha = 1;
  for (const a of s.chain) alpha *= opacity(a);
  // Scaled (home's pages shrink a little as the drawer opens): the corners with it.
  const k = r.width / ((el as HTMLElement).offsetWidth || r.width);
  return {
    el,
    box: cut.box,
    own: cut.own,
    under: cut.under,
    clips: s.clips.map(clipBox),
    radii: s.radii.map((v) => v * k),
    alpha,
    follower,
    clipsFollow: follower ? s.clips.map((c) => follower.contains(c)) : undefined,
    blur: s.blur,
  };
}

function measureSurfaces(followers: Element[] = []): Raw[] {
  surfaceMeasures++;
  if (shapesDirty) (reshape(), readBlur());
  const out: Raw[] = [];
  const reads = sharedReads();
  for (const [el, s] of shapes) {
    const g = regionOf(el, s, reads, followers.find((f) => f.contains(el)));
    if (g) out.push(g);
  }
  const foot = footRegion();
  if (foot) out.push(foot);
  return out;
}

/** The strip under the bar (home's ::after, the navigation bar's band): square, along the screen's foot. */
function footRegion(): Raw | null {
  const home = document.querySelector<HTMLElement>(".home");
  const foot = home && getComputedStyle(home, "::after");
  // Hidden (display: none - home's foot without a slab), its computed height is still the inset's: no region then.
  if (!home || !foot || foot.display === "none" || home.classList.contains("editing")) return null;
  const h = parseFloat(foot.height) || 0;
  const r = home.getBoundingClientRect();
  if (h < 1) return null;
  return { el: home, box: [r.left, r.bottom - h, r.right, r.bottom], own: [r.left, r.bottom - h, r.right, r.bottom], clips: [], radii: [0, 0, 0, 0], alpha: 1, square: true };
}

/**
 * The regions as the host wants them: "<dpr> <n> [x y w h tl tr br bl alpha radius] * n u <k>" per surface on screen,
 * CSS px; the first k are under web windows (GlassBlur: blurred on the layer below the windows). A host from before
 * reads n regions and ignores the rest.
 */

/** The viewport (viewport.ts: read on resize only, never in a drag frame). */
function format(raws: Raw[]): string {
  const view = viewport();
  const under: string[] = [];
  const over: string[] = [];
  for (const g of raws) {
    const text = regionText(g, view.w, view.h);
    if (text) (g.under ? under : over).push(text);
  }
  const k = under.length;
  const all = [...under, ...over];
  return `${view.dpr} ${all.length}${all.length ? " " + all.join(" ") : ""}${k ? ` u ${k}` : ""}`;
}

/** One region's "x y w h tl tr br bl alpha radius" on a [W]x[H] viewport, or null: nothing of it shows. */
function regionText(g: Raw, W: number, H: number): string | null {
  if (g.alpha < 0.01) return null;
  let [x0, y0, x1, y1] = g.box;
  for (const k of g.clips) {
    x0 = Math.max(x0, k[0]);
    y0 = Math.max(y0, k[1]);
    x1 = Math.min(x1, k[2]);
    y1 = Math.min(y1, k[3]);
  }
  x0 = Math.max(x0, 0);
  y0 = Math.max(y0, 0);
  x1 = Math.min(x1, W);
  y1 = Math.min(y1, H);
  if (x1 - x0 < 1 || y1 - y0 < 1) return null;
  if (g.square) return `${f(x0)} ${f(y0)} ${f(x1 - x0)} ${f(y1 - y0)} 0 0 0 0 1 ${blur}`;
  // A corner cut by a clip is square there (a tile half under the screen's edge keeps its own corners on screen).
  const [tl, tr, br, bl] = g.radii;
  const cut = (edge: boolean, v: number) => (edge ? 0 : v);
  const L = x0 > g.own[0] + 0.25;
  const T = y0 > g.own[1] + 0.25;
  const R = x1 < g.own[2] - 0.25;
  const B = y1 < g.own[3] - 0.25;
  return `${f(x0)} ${f(y0)} ${f(x1 - x0)} ${f(y1 - y0)} ${f(cut(L || T, tl))} ${f(cut(R || T, tr))} ${f(cut(R || B, br))} ${f(cut(L || B, bl))} ${g.alpha.toFixed(2)} ${g.blur || blur}`;
}

const measure = () => format(measureRaw());

// ---- the drawer's drag, without measuring each frame ------------------------------------------------------------------
/*
 * While a finger drives the drawer, its followers (gesture.ts: each [data-p] element under a paused Web Animation of
 * its transform and opacity, id "drawer"; let go, a settle animation of the same) are the only things that move. The
 * glass is measured once as the animations appear, and each frame after that is computed from the animations' own
 * keyframes at their currentTime: a follower's transform now against its transform then, about its transform-origin,
 * moves the regions inside it; its opacity scales their alpha. No layout or style read per frame. 2026-10-22: the
 * per-frame measure (a getBoundingClientRect of every surface and its clips, a getComputedStyle of every ancestor's
 * opacity) was the drag's top script cost on the phone, 107 ms a second against gesture.ts's 2.
 */
interface Track {
  anim: Animation;
  el: Element;
  /** Its keyframes, parsed: offset, matrix, opacity (linear between them, as gesture.ts makes them). */
  frames: { at: number; m: DOMMatrix; o: number }[];
  /** Its transform-origin on screen when measured (the point its matrix is about). */
  origin: [number, number];
  base: { m: DOMMatrix; o: number };
}
let tracks: Track[] | null = null;
/** For CDP A/B (`__glass.live.compute(false)`): every drag frame measured from the page, as before. */
let computing = true;
let rawAtStart: Raw[] = [];

const drawerAnims = () => document.getAnimations().filter((a) => a.id === "drawer" && (a.effect as KeyframeEffect | null)?.target);

/** A track's transform and opacity at its animation's currentTime (or at the current computed style if it can't). */
function sample(t: Track): { m: DOMMatrix; o: number } {
  const dur = Number(t.anim.effect?.getTiming().duration) || 0;
  const p = dur > 0 ? Math.min(1, Math.max(0, Number(t.anim.currentTime ?? 0) / dur)) : 1;
  const fs = t.frames;
  let i = 0;
  while (i < fs.length - 2 && fs[i + 1].at < p) i++;
  const a = fs[i];
  const b = fs[Math.min(i + 1, fs.length - 1)];
  const u = b.at > a.at ? Math.min(1, Math.max(0, (p - a.at) / (b.at - a.at))) : 0;
  const mix = (x: number, y: number) => x + (y - x) * u;
  const m = new DOMMatrix([mix(a.m.a, b.m.a), mix(a.m.b, b.m.b), mix(a.m.c, b.m.c), mix(a.m.d, b.m.d), mix(a.m.e, b.m.e), mix(a.m.f, b.m.f)]);
  return { m, o: mix(a.o, b.o) };
}

/** Starts computing the drag's frames: the glass measured once, the followers' animations read. False: can't. */
function track(anims: Animation[]): boolean {
  const list: Track[] = [];
  for (const anim of anims) {
    const fx = anim.effect as KeyframeEffect;
    const el = fx.target as HTMLElement;
    const kf = fx.getKeyframes();
    const frames: Track["frames"] = [];
    for (const k of kf) {
      const tf = typeof k.transform === "string" ? k.transform : "none";
      let m: DOMMatrix;
      try {
        m = new DOMMatrix(tf === "none" ? undefined : tf);
      } catch {
        return false;
      }
      // 2D translate/scale only: anything else (a rotation, 3D) is measured each frame as before.
      if (!m.is2D || Math.abs(m.b) > 1e-6 || Math.abs(m.c) > 1e-6) return false;
      frames.push({ at: Number(k.computedOffset ?? k.offset ?? 0), m, o: k.opacity == null ? 1 : parseFloat(String(k.opacity)) });
    }
    if (frames.length < 1) return false;
    // Where its transform is about: its layout box (untransformed) plus transform-origin.
    const cs = getComputedStyle(el);
    const [ox, oy] = cs.transformOrigin.split(" ").map((v) => parseFloat(v) || 0);
    const r = el.getBoundingClientRect();
    const t: Track = { anim, el, frames, origin: [0, 0], base: { m: new DOMMatrix(), o: 1 } };
    t.base = sample(t);
    // Under scale s about origin O and translate T, a layout point L is on screen at O + T + s*(L - O); O is the
    // layout box's corner plus transform-origin o. The box's corner on screen, r = O + T - s*o, gives O.
    t.origin = [r.left - t.base.m.e + t.base.m.a * ox, r.top - t.base.m.f + t.base.m.d * oy];
    list.push(t);
  }
  tracks = list;
  rawAtStart = measureRaw(list.map((t) => t.el));
  return true;
}

/** A point on screen moved from a track's base state to its state now (translate+scale about its origin). */
function mover(t: Track) {
  const now = sample(t);
  const [Ox, Oy] = t.origin;
  const b = t.base.m;
  const n = now.m;
  // screen = O + T + s*(L - O): from base to now, L = O + (screen - O - Tb)/sb.
  const fx = (x: number) => Ox + n.e + n.a * ((x - Ox - b.e) / (b.a || 1));
  const fy = (y: number) => Oy + n.f + n.d * ((y - Oy - b.f) / (b.d || 1));
  return { fx, fy, k: (n.a || 1) / (b.a || 1), alpha: t.base.o > 0.001 ? now.o / t.base.o : null };
}

/** This frame's regions from the drag's start: none read from the page. Null: measure the page instead. */
function computed(): string | null {
  if (!tracks) return null;
  const movers = new Map<Element, ReturnType<typeof mover>>();
  for (const t of tracks) {
    // A track's animation gone (cancelled at a settle's start, or done): measure again (a new set may be there).
    if (t.anim.playState === "idle" || t.anim.playState === "finished") return (tracks = null);
    movers.set(t.el, mover(t));
  }
  const out: Raw[] = [];
  for (const g of rawAtStart) {
    const mv = g.follower && movers.get(g.follower);
    if (!mv) {
      out.push(g);
      continue;
    }
    // Faded from zero at the start (no ratio to scale by): measured from the page this frame.
    if (mv.alpha == null) return (tracks = null);
    const box = (q: [number, number, number, number]) => [mv.fx(q[0]), mv.fy(q[1]), mv.fx(q[2]), mv.fy(q[3])] as [number, number, number, number];
    out.push({
      ...g,
      box: box(g.box),
      own: box(g.own),
      clips: g.clips.map((c, i) => (g.clipsFollow?.[i] ? box(c) : c)),
      radii: g.radii.map((v) => v * mv.k),
      alpha: g.alpha * mv.alpha,
    });
  }
  return format(out);
}

// ---- a page swipe, without measuring each frame -----------------------------------------------------------------------
/*
 * A page swipe (gesture.ts applyTrack) moves nothing but a few sliders sideways: the page track, home, PowOS AI's
 * screen and the bar's counter, each by a translate on a registered property (--track-x, --slide-x, --bar-counter),
 * under a finger or on its settle transition. Every surface rides the slider nearest above it, so the page is measured
 * once as the swipe starts and each frame after that moves those regions (and their clips) by how far their slider
 * has moved since: one rect read per slider, none per surface. 2026-11-23 traces (0302ff1b0ce1, 9771acdfae62):
 * measureSurfaces + checkVisibility + getBoundingClientRect, every frame of every swipe, 0.4-1 s per 12-27 s of swipes
 * (~48 full measures a swipe in the gate's home-paints; now 0 or 1).
 * Anything else that can move, resize, fade or hide glass - a class or style beyond a slide's own on something that
 * carries glass, a node with a surface, a surface or its parent resizing, a scroll, a transition or animation that
 * isn't a slider's slide, a slider scaling (the drawer) - drops the kept set: the next frame measures the page again.
 * The set lives for one run of the loop: a still home forgets it.
 */
/** The elements a page swipe slides (gesture.ts applyTrack). */
const SLIDERS = ".page-track, .home, .ai-screen, .home > .bar";
/** What those slides write and transition: a translate, nothing else. */
const SLIDE_PROPS = new Set(["--track-x", "--slide-x", "--track-counter", "--bar-counter", "--glass-x", "transform", "translate"]);
/**
 * Class tokens a swipe toggles on the sliders and pages that move or hide nothing: transitions off (sliding, dragging),
 * animations paused off screen (a page's away, PowOS AI's screen's shown - powai.tsx). A transition that stops for
 * them fires its transitioncancel, which drops the kept set.
 */
const SLIDE_TOKENS = new Set(["sliding", "dragging", "away", "shown"]);

interface Follow {
  raws: Raw[];
  sliders: Element[];
  /** Each slider's box when measured. */
  at: DOMRect[];
  /** Each region's slider (index in [sliders]), -1 none: it stays put. */
  of: number[];
  /** Each region's clips' sliders, the same. */
  clipOf: number[][];
}
let follow: Follow | null = null;
/** Web windows moved or resized since the kept set was measured ([windowMoves]): what they carry is read again. */
const movedWindows = new Set<Element>();
/** For CDP A/B (`__glass.live.follow(false)`): every swipe frame measured from the page, as before. */
let following = true;

/** "div.page.current" for [t] (a text node: its element's), "" for none. */
const nameOf = (t?: EventTarget | Node | null) => {
  const e = t instanceof Element ? t : t instanceof Node ? t.parentElement : null;
  return e ? e.tagName.toLowerCase() + (typeof e.className === "string" && e.className ? "." + e.className.trim().split(/\s+/).slice(0, 2).join(".") : "") : "";
};
/** What dropped a kept set, and how often (`__glass.live.dropped`). */
const dropped = new Map<string, number>();
/** The kept set gone (something moved that a slide doesn't explain): the page measured again, its visibility read. */
function unfollow(cause: string) {
  if (follow) dropped.set(cause, (dropped.get(cause) ?? 0) + 1);
  follow = null;
  movedWindows.clear();
  visible.clear();
}

function followFrom(raws: Raw[]): Follow {
  const sliders = [...document.querySelectorAll(SLIDERS)];
  const at = sliders.map((e) => e.getBoundingClientRect());
  const idx = (e: Element | null | undefined) => {
    const s = e?.closest(SLIDERS);
    return s ? sliders.indexOf(s) : -1;
  };
  const clipOf = raws.map((g) => (g.el && shapes.get(g.el)?.clips.map(idx)) || []);
  return { raws, sliders, at, of: raws.map((g) => idx(g.el)), clipOf };
}

/** How far each slider moved since the measure, or null: one is gone or changed size (scaled - the drawer). */
function slid(fw: Follow): [number, number][] | null {
  const d: [number, number][] = [];
  for (let i = 0; i < fw.sliders.length; i++) {
    const r = fw.sliders[i].getBoundingClientRect();
    const a = fw.at[i];
    if (!fw.sliders[i].isConnected || Math.abs(r.width - a.width) > 0.01 || Math.abs(r.height - a.height) > 0.01) return null;
    d.push([r.left - a.left, r.top - a.top]);
  }
  return d;
}

/** A transition of a slider's slide (its translate), not anything else's. */
const slideOf = (a: Animation, t: Element) => typeof CSSTransition !== "undefined" && a instanceof CSSTransition && SLIDE_PROPS.has(a.transitionProperty) && t.matches(SLIDERS);
/** Something other than a slide animates glass: measured from the page. */
const otherMotion = () =>
  document.getAnimations().some((a) => {
    const t = (a.effect as KeyframeEffect | null)?.target;
    return a.playState === "running" && a.timeline === document.timeline && !!t && !slideOf(a, t) && carries(t);
  });

/**
 * Kept set [fw] after web windows alone moved: the glass they carry (a title bar) measured again, and which of the
 * others are under a window. False: not explained by that (a bar came or went, a page slides too). 12-26: every move
 * of a resize drag measured every surface of the page for the one bar, 92 ms of each second.
 */
function rewindow(fw: Follow, still: boolean): boolean {
  const moved = [...movedWindows];
  movedWindows.clear();
  if (!still) return false;
  windowsSeen = new Map();
  const reads = sharedReads();
  for (const [n, g] of fw.raws.entries()) {
    if (!g.el || g.square) continue;
    if (!moved.some((w) => w.contains(g.el!))) {
      g.under = overlaps(windowsOver(g.el), g.box);
      continue;
    }
    const s = shapes.get(g.el);
    const now = s && regionOf(g.el, s, reads);
    if (!now) return false;
    fw.raws[n] = now;
  }
  return true;
}

/** This frame's regions from the kept set, moved with the sliders: none read from the page. Null: measure it. */
function followed(): string | null {
  const fw = follow;
  if (!fw) return null;
  const d = slid(fw);
  if (!d || otherMotion()) return (unfollow(d ? "an animation" : "a slider resized"), null);
  if (movedWindows.size && !rewindow(fw, d.every((v) => !v[0] && !v[1]))) return (unfollow("a window and a slide"), null);
  const at = (q: [number, number, number, number], i: number): [number, number, number, number] =>
    i < 0 ? q : [q[0] + d[i][0], q[1] + d[i][1], q[2] + d[i][0], q[3] + d[i][1]];
  return format(fw.raws.map((g, n) => ({ ...g, box: at(g.box, fw.of[n]), own: at(g.own, fw.of[n]), clips: g.clips.map((c, k) => at(c, fw.clipOf[n][k] ?? -1)) })));
}

/** A style write that changed only declarations [own] names (a slide's; a mask's). */
function onlyDecls(old: string | null, now: string | null, own: (k: string) => boolean): boolean {
  const decls = (v: string | null) => {
    const m = new Map<string, string>();
    for (const d of (v ?? "").split(";")) {
      const i = d.indexOf(":");
      if (i > 0) m.set(d.slice(0, i).trim(), d.slice(i + 1).trim());
    }
    return m;
  };
  const a = decls(old);
  const b = decls(now);
  for (const k of new Set([...a.keys(), ...b.keys()])) if (a.get(k) !== b.get(k) && !own(k)) return false;
  return true;
}

/** A class change on a slider or a page that is only a swipe's state ([SLIDE_TOKENS]). */
function slideClass(el: Element, old: string | null): boolean {
  if (!el.matches(`${SLIDERS}, .page`)) return false;
  const was = new Set((old ?? "").split(/\s+/).filter(Boolean));
  const now = new Set(el.classList);
  for (const t of was) if (!now.has(t) && !SLIDE_TOKENS.has(t)) return false;
  for (const t of now) if (!was.has(t) && !SLIDE_TOKENS.has(t)) return false;
  return true;
}

/** A carrier's attribute change that only slides (on a slider: anything else's translate moves it on its own). */
const onlySlides = (r: MutationRecord) =>
  r.attributeName === "style"
    ? (r.target as Element).matches(SLIDERS) && onlyDecls(r.oldValue, (r.target as Element).getAttribute("style"), (k) => SLIDE_PROPS.has(k))
    : slideClass(r.target as Element, r.oldValue);

/** The declarations a web window's move or resize writes on its frame. */
const WINDOW_PROPS = new Set(["left", "top", "width", "height"]);
/** A web window's frame moved or resized, nothing else (ui/webwindows.tsx setBox): only what it carries moved. */
const windowMoves = (r: MutationRecord) =>
  r.attributeName === "style" && (r.target as Element).matches(".webwindow") && onlyDecls(r.oldValue, (r.target as Element).getAttribute("style"), (k) => WINDOW_PROPS.has(k));

/**
 * For the gate (home-paints) and CDP (`__glass.live.check(true)`): each followed frame measured from the page as well,
 * the largest difference of any number kept (`__glass.live.checked`): the followed set must be the measured one.
 */
let checking = false;
let checked = { frames: 0, worst: 0, at: "" };
function check(f: string) {
  const m = measure();
  const a = f.split(" ");
  const b = m.split(" ");
  const d = a.length === b.length ? Math.max(0, ...a.map((v, i) => Math.abs(Number(v) - Number(b[i])) || (v === b[i] ? 0 : Infinity))) : Infinity;
  checked.frames++;
  if (d > checked.worst) checked = { ...checked, worst: d, at: `${f} | measured ${m}` };
}

/** This frame's regions: computed during the drawer's drag, moved with a page swipe's sliders, measured otherwise. */
function regions(): string {
  if (!computing) return measure();
  const c = computed();
  if (c != null) return c;
  const anims = drawerAnims();
  if (anims.length && track(anims)) return (unfollow("the drawer"), computed() ?? measure());
  const f = following ? followed() : null;
  if (f != null && checking) check(f);
  if (f != null) return f;
  const raws = measureRaw();
  if (following) follow = followFrom(raws);
  return format(raws);
}

// ---- when ---------------------------------------------------------------------------------------------------------

/** The last set sent: the same again isn't sent. */
let last = "";
/** Frames in a row the regions didn't change: the loop stops after a few (nothing moves). */
let still = 0;
let running = false;
const STILL_FRAMES = 6;
/**
 * Still frames in a row the loop keeps measuring while an animation on a glass carrier runs: past them it stops (an
 * animation that moves no glass - a colour, a shadow, an endless pulse - kept home measuring every frame at rest), and
 * the next start, end or change of any of them kicks it again (transitionstart: a delayed one once it moves).
 */
const MOVING_STILL_FRAMES = 60;
/** Counters for CDP (`__glass.live.counts`): measured frames and region sets sent to the host. */
const counts = { measured: 0, sent: 0, since: performance.now() };
/** Full measures of the page (measureSurfaces calls) since load, for CDP and the gate (home-paints: 0 or 1 a swipe). */
let surfaceMeasures = 0;
/** For CDP A/B only (`__glass.live.hold(true)`): measured as ever, but the regions not sent to the host. */
let held = false;
/**
 * Something that can move or fade glass: a surface itself, or an element holding one (its ancestors: the track, the
 * launcher, home). Anything else - a widget's content, the pet, a button's press, an icon - moves no glass, and its
 * style changes, transitions and animations measure nothing. 2026-10-21: every style write anywhere (the pet's
 * transform each frame, the performance widget's numbers) set off a measured frame - a layout read of every surface.
 */
const carries = (t: EventTarget | Node | null | undefined): boolean => {
  const e = t instanceof Element ? t : t instanceof Node ? t.parentElement : null;
  // data-glass-ignore: an overlay that moves on its own and whose glass (the pet's bubble) the host doesn't blur.
  return !!e && !e.closest("[data-glass-ignore]") && (e.matches(SURFACES) || !!e.querySelector(SURFACES));
};
/**
 * A running animation (CSS or a Web Animation, scrubbed or playing) on something that carries glass. A scroll-driven
 * one (shell.css's edge fades) is "running" for good but moves only with its scroll, which kicks a measure itself: its
 * timeline isn't the document's, and it counts here never - else a page holding one measured every frame at rest.
 */
const moving = () =>
  document.getAnimations().some((a) => a.playState === "running" && a.timeline === document.timeline && carries((a.effect as KeyframeEffect | null)?.target));

/** One changed region list to the host: tagged with its page frame when the host binds them to that frame's draw. */
function sendRegions(text: string) {
  counts.sent++;
  if (frameSync && !syncOff) {
    // In the trace as console.timeStamp("glass f<id>"), the host's async section the same.
    const fid = nextFrameId();
    console.timeStamp(`glass f${fid}`);
    send(`b.f ${fid} ${text}`);
  } else send(`b.r ${text}`);
}

/**
 * The measure runs after this frame's layout, not in its rAF: a ResizeObserver's callback comes in the rendering steps
 * right after style and layout and before paint, so its reads find layout clean - nothing forced - and the regions
 * still go with this frame (the same frame id as before). Observing the root again is what asks for that callback
 * (a new observation always reports once). In a rAF, after other callbacks' writes (gesture.ts, the web windows,
 * a signal's render), every getBoundingClientRect forced a layout: perf trace 5 (2026-10-31), 4 ms in
 * nativeglass.ts:frame.
 */
let pending = false;
const afterLayout = new ResizeObserver(() => {
  if (!pending) return;
  pending = false;
  measured();
});

function frame() {
  if (!nativeGlass.value) {
    running = false;
    resting = false;
    return;
  }
  pending = true;
  afterLayout.unobserve(root);
  afterLayout.observe(root);
}

/** This frame's regions (after its layout: [afterLayout]), sent if they changed; the loop goes on while they move. */
function measured() {
  if (!nativeGlass.value) {
    running = false;
    resting = false;
    return;
  }
  counts.measured++;
  const text = regions();
  if (text !== last) {
    last = text;
    still = 0;
    if (!held) sendRegions(text);
  } else {
    still++;
  }
  // Still for a few frames: stop - unless glass is animating (a settle, a fade), which can be still between frames.
  // (While tracking the drawer's animations, they are what's running: no scan of every animation for it.)
  if (still < STILL_FRAMES || (still < MOVING_STILL_FRAMES && (tracks ? tracks.some((t) => t.anim.playState === "running") : moving()))) requestAnimationFrame(frame);
  else {
    running = false;
    settle();
  }
}

/** For CDP (`__glass.live.kicks`): what set off the last measures - the cause and when (a ring of 30). */
const kicks: string[] = [];
const why = (cause: string, t?: EventTarget | Node | null) => {
  if (running) return;
  const name = nameOf(t);
  kicks.push(`${Math.round(performance.now() / 1000)}s ${cause} ${name}`);
  if (kicks.length > 30) kicks.shift();
};

// ---- at rest ---------------------------------------------------------------------------------------------------------
/*
 * Home still: the host swaps its live regions for the compositor's blur rendered once and drawn under the page
 * (RestGlass.kt), so a still home has no blur regions and SurfaceFlinger composites it in hardware (DEVICE), not on
 * the GPU every frame (any blur region made every layer up to it CLIENT, clientType=BLUR: dumpsys SurfaceFlinger,
 * 2026-10-30). "b.rest 1" REST_MS after the loop stopped (nothing moved); "b.rest 0" the moment anything may move again
 * (kick), before that frame's regions, so the live blur is back on the frame motion starts. The picture is the
 * compositor's own blur of the same regions: live and at rest look the same.
 * Home only, and only with no web window on screen: a window under the dock's glass (or a widget's over one) changes
 * what that glass shows, and stays live.
 */
const REST_MS = 300;
/** For CDP A/B (`__glass.live.rest(false)`): live regions always, as before. */
let restOn = true;
let resting = false;
let restTimer = 0;
const windowOnScreen = () =>
  [...document.querySelectorAll(".webwindow[data-wwid]")].some((w) => {
    const b = w.getBoundingClientRect();
    const view = viewport();
    return b.width > 0 && b.height > 0 && b.right > 0 && b.left < view.w && b.bottom > 0 && b.top < view.h;
  });
/** The loop stopped: still in REST_MS unless something kicks it first. */
function settle() {
  clearTimeout(restTimer);
  if (mode !== "home" || !restOn || held) return;
  restTimer = window.setTimeout(() => {
    if (running || resting || !nativeGlass.value || document.hidden || windowOnScreen()) return;
    resting = true;
    send("b.rest 1");
  }, REST_MS);
}
/** Something may move: the live regions back before this frame's (the host leaves rest on any set anyway). */
function wake() {
  clearTimeout(restTimer);
  if (!resting) return;
  resting = false;
  send("b.rest 0");
}

/** Something may move: measured every frame until it's still. */
function kick() {
  wake();
  still = 0;
  if (running || !nativeGlass.value) return;
  // A new run measures afresh: what changed while nothing ran (a window moved, a sibling's text) wasn't watched.
  follow = null;
  running = true;
  requestAnimationFrame(frame);
}

/** Surfaces came, went or restyled: their shapes again, then measured. */
function changed() {
  shapesDirty = true;
  tracks = null;
  unfollow("surfaces changed");
  kick();
}

/** A node added or removed is (or holds) a surface. */
const holds = (nodes: NodeList) => {
  for (const n of nodes) if (n instanceof Element && (n.matches(SURFACES) || n.querySelector(SURFACES))) return true;
  return false;
};
new MutationObserver((records) => {
  if (!nativeGlass.value) return;
  let moved = false;
  for (const r of records) {
    // Written but the same (a re-render setting the class or style it already had): nothing moved.
    if (r.type === "attributes" && r.oldValue === (r.target as Element).getAttribute(r.attributeName ?? "")) continue;
    if (r.type === "childList") {
      if (holds(r.addedNodes) || holds(r.removedNodes)) return why("nodes", r.target), changed();
      continue;
    }
    if (!carries(r.target)) continue;
    // A surface's own class (its corners, a join): its shape again. A holder's style or class: it may have moved.
    if (r.attributeName === "class" && (r.target as Element).matches(SURFACES)) return why("class", r.target), changed();
    // Beyond a swipe's own slide: positions, sizes, fades or visibility may have changed - read again.
    if (windowMoves(r)) movedWindows.add(r.target as Element);
    else if (!onlySlides(r)) unfollow(`${r.attributeName} ${nameOf(r.target)}`);
    if (!moved) why(r.attributeName ?? "attr", r.target);
    moved = true;
  }
  if (moved) kick();
}).observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeOldValue: true, attributeFilter: ["style", "class"] });

// A finger moving the drawer: measured until still again (gesture.ts scrubs paused animations by currentTime - no
// style written, nothing the observer above sees; its touchmoves are what says it moved). Only then: any other touch
// that moves glass writes a style or class the observer sees (a page swipe's track, the shade's --q, home's
// "dragging"), and a tap, a scroll of the drawer's list, a press on a widget moves none. 2026-10-22: every touch on
// home measured every surface every frame (58 measures a second while the user used home).
const touch = (e: Event) => (tracks || document.querySelector(".home.dragging")) && (why(e.type), kick());
for (const ev of ["touchstart", "touchmove", "touchend", "touchcancel"] as const) addEventListener(ev, touch, { capture: true, passive: true });
/**
 * The window came back (unlocked, resumed, shown again): the host dropped its regions while it was away, and the set
 * measured now is the same text as the last one sent - which isn't sent twice, so home sat unblurred until a page move
 * changed a region (2026-10-28: "no blur after I unlock before I move the page"). Forget what was sent and measure.
 */
function resend(cause: string) {
  if (document.hidden) return;
  why(cause);
  last = "";
  changed();
}
document.addEventListener("visibilitychange", () => resend("shown"));
addEventListener("focus", () => resend("focus"));
addEventListener("pageshow", () => resend("pageshow"));
powos.on("lock.shown", () => resend("lock.shown"));
powos.on("system.home", () => resend("system.home"));
// Another wallpaper: the rest glass is a render of the old one - live, then rendered again once still.
powos.on("system.glass", () => resend("system.glass"));
/** A transition or animation event on glass: a slider's slide keeps the kept set, anything else (a fade too) drops it. */
const slideEvent = (e: Event) => e instanceof TransitionEvent && SLIDE_PROPS.has(e.propertyName) && e.target instanceof Element && e.target.matches(SLIDERS);
const animated = (e: Event) => carries(e.target) && (slideEvent(e) || unfollow(e.type), why(e.type, e.target), kick());
for (const ev of ["transitionrun", "transitionstart", "transitionend", "transitioncancel", "animationstart", "animationend"]) addEventListener(ev, animated, { capture: true, passive: true });
addEventListener("resize", () => (why("resize"), changed()));
// A scroll moves only what's in the scrolled box: the drawer's list holds no glass (the launcher's is its frame's), so
// its scroll measures nothing - nothing re-sent, nothing re-read, a frame of the list is the list's alone.
document.addEventListener(
  "scroll",
  (e) => {
    const t = e.target;
    if (t === document || (t instanceof Element && t.querySelector(SURFACES))) unfollow("scroll"), why("scroll", t instanceof Node ? t : null), kick();
  },
  { capture: true, passive: true },
);
// Not "recents.drag" (12-23, swipe-home-cost: 89 full measures in a 90-frame swipe home): a swipe over an app moves
// nothing on home (recents.tsx frame), and over home the fade it writes on .screens is seen by the observer above.
for (const ev of ["theme.changed", "system.insets", "recents.begin", "recents.end", "recents.show", "recents.hide"]) powos.on(ev, () => (why(ev), (tracks = null), changed()));

/** For CDP: on or off for this page (`__glass.native(false)`: the CSS glass), the regions as sent, the host's knob. */
export const debug = {
  native: (on: boolean) => void (wanted.value = on),
  liquid: (on: boolean) => void (liquidWanted.value = on),
  /** The cached-backdrop lens (true: blurred once at 1/8, "sharp": a 1/4 copy, "uvmap": baked UV maps, false: the live blur). */
  lens: (on: boolean | "sharp" | "uvmap") => void (lensWanted.value = on === "sharp" || on === "uvmap" ? on : on ? "blur" : "off"),
  get state(): { native: boolean; host: boolean; port: boolean; backdrop: boolean; lens: Lens; method: GlassMethod; last: string } {
    return { native: nativeGlass.value, host: hostBlurs.value, port: !!native.value, backdrop: liveBackdrop.value, lens: lensWanted.value, method: glassMethod.value, last };
  },
  measure,
  /** This frame's regions as sent (computed during a drawer drag) and whether a drag is being computed. */
  regions,
  get tracking() {
    return !!tracks;
  },
  lag: (frames: number) => send(`b.lag ${frames}`),
  hold: (on: boolean) => void (held = on),
  /** The rest glass (`__glass.live.rest(false)`: the live regions always) and whether home is at rest now. */
  rest: (on: boolean) => void ((restOn = on), on ? (settle(), 0) : wake()),
  get resting() {
    return resting;
  },
  /** For CDP A/B (`__glass.live.sync(false)`): "b.r" as an older host gets, though this one says "b.sync 1". */
  sync: (on: boolean) => void (syncOff = !on),
  compute: (on: boolean) => void ((computing = on), (tracks = null)),
  /** For CDP A/B (`__glass.live.follow(false)`): every page swipe frame measured from the page, as before 11-26. */
  follow: (on: boolean) => void ((following = on), unfollow("follow switched")),
  /** Each followed frame measured as well (`checked`: frames, the largest difference): the gate's proof they match. */
  check: (on: boolean) => void ((checking = on), (checked = { frames: 0, worst: 0, at: "" })),
  get checked() {
    return checked;
  },
  /** Full measures of the page since load (every surface's rect read): a page swipe takes 0 or 1. */
  get measures() {
    return surfaceMeasures;
  },
  /** What made a followed frame a measured one, how often, most first. */
  get dropped() {
    return [...dropped].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} x${n}`);
  },
  /** What set off the last measures (cause, element), oldest first. */
  get kicks() {
    return [...kicks];
  },
  /** Measured frames and region sets sent per second since the last read (and reset). */
  get counts() {
    const secs = (performance.now() - counts.since) / 1000;
    const out = { secs: +secs.toFixed(1), measuredPerSec: +(counts.measured / secs).toFixed(2), sentPerSec: +(counts.sent / secs).toFixed(2) };
    counts.measured = counts.sent = 0;
    counts.since = performance.now();
    return out;
  },
};
