/**
 * Every app icon in one shape and at one visual size, on every surface that shows one (AppIcon: home, dock, its recent
 * apps, the drawer, folders, the library, the recent-apps widget). Each icon's picture is measured ONCE (its non-clear
 * box and what fills it) and kept by URL - the host's icon URLs name their pixels, so a measure never goes stale -
 * here and in localStorage, so a page load lays every known icon out in its first frame. AppIcon only places the img
 * in a squircle face (shell.css .app-icon-face, --icon-radius) from it: static layout, nothing per frame, and the
 * theme-recoloured copies (ui/icontint.ts) fit the same measure, being the same pixels in other colours.
 *
 * - "fill": the picture is a shape of its own (a full-bleed square, an Android adaptive icon - the app draws those in
 *   the squircle itself, AndroidApps -, a rounded square with clear padding): trimmed to its box and filling the face,
 *   the face's corners clip a square one. No plate behind it (the dock rule).
 * - "plate": a transparent or irregular picture (most Linux icons: Konsole, Foot, Dolphin; a round legacy icon): its
 *   box trimmed and fitted to GLYPH of the face, centred on the neutral frost plate (--icon-plate) of the same
 *   squircle, so its silhouette is the others'. A small one is scaled up, never shown small.
 * - A "fill" picture that wears a frame of its own - a thin plain line or plate band round its edge, unlike what is
 *   inside it (a vendor's outline, a legacy icon on a system plate a little bigger than it, a site's bordered tile) -
 *   is measured by what is inside that band, so the face's clip cuts the band off: an icon never shows a border (the
 *   S25, 12-01: "it still has like a border around all icons"). [rimOf].
 * - A tile in any surround - a translucent shadow/ring, padding, an opaque outline round an opaque rounded square or
 *   squircle (One UI's theme-pack icons, 12-11) - is measured by its opaque body, cropped so the face's outline lies on
 *   that body everywhere (corners too): it fills the face. [core], [isTile], [fit]. The second S25 screenshot (18:43,
 *   after shape3) was unchanged: One UI's squircle is rounder than a 0.88-solid tile (~0.86, diagonal at 0.39 of the
 *   side), so even its opaque body read as no tile. Before, the ring's translucent pixels widened the box past the body, the box read as not
 *   solid (~0.78 < 0.88), and the tile went on the plate at GLYPH: the S25 screenshot 12-11 ("the s25 still has like
 *   a border around the icons") shows exactly that - the plate (39,44,50) round a squircle 160/210 = 0.76 of the face,
 *   ringed by ~7 px of black at ~55% (17,17,17 over the plate), a second frame inside the first.
 */
import { signal } from "@preact/signals";

/** How much of the face a plated icon's longer side takes (the spec's minimum is ~70%). */
const GLYPH = 0.76;
/** The analysis canvas's edge, px: a box to 0.5%, and a 1 px outline on a 52 dp icon (~3 px at 3.75x) still >= 1 px. */
const N = 192;
/** Measures kept in localStorage, newest last (an icon that changed leaves its old URL behind). */
const KEEP = 600;
// "4": measures since any rounded tile is a fill whatever surrounds it, cropped to its body (12-11 evening); older keys
// ("3" soft ring, "2" rims trimmed, the first) are dropped, every icon measured once more.
const STORE = "powos.icons.shape4";

/** kind, then the picture's box as fractions of its square: x, y, w, h. */
export type Shape = { kind: "fill" | "plate"; x: number; y: number; w: number; h: number };

const shapes = new Map<string, Shape | null>();
try {
  const saved = JSON.parse(localStorage.getItem(STORE) ?? "[]") as [string, string][];
  for (const [src, v] of saved) shapes.set(src, decode(v));
  localStorage.removeItem("powos.icons.shape");
  for (const old of ["powos.icons.shape2", "powos.icons.shape3"]) localStorage.removeItem(old);
} catch {
  // No storage (a preview, a private window): measured again this load.
}

/** Bumped as a batch of measures is in: icons laid out unmeasured look again. */
const ready = signal(0);
const queue: string[] = [];
const queued = new Set<string>();
let saveTimer = 0;

/** [src]'s measure, or undefined while it's being taken (shown as it is meanwhile); null: shown as it is. */
export function shapeOf(src: string): Shape | null | undefined {
  if (!src || src.startsWith("blob:")) return null;
  const hit = shapes.get(src);
  if (hit !== undefined) return hit;
  void ready.value; // re-rendered when a batch is in
  if (!queued.has(src)) {
    queued.add(src);
    queue.push(src);
    if (queue.length === 1) schedule();
  }
  return undefined;
}

/** The img's place in the face for [s]: its box (the picture's square) so the measured box lands where it should. */
export function placement(s: Shape | null | undefined): Record<string, string> | undefined {
  if (!s) return undefined;
  const side = Math.max(s.w, s.h);
  const k = Math.min(4, (s.kind === "fill" ? 1 : GLYPH) / side);
  const pc = (v: number) => `${(v * 100).toFixed(2)}%`;
  return {
    width: pc(k),
    height: pc(k),
    left: pc(0.5 - k * (s.x + s.w / 2)),
    top: pc(0.5 - k * (s.y + s.h / 2)),
  };
}

const schedule = () =>
  "requestIdleCallback" in window ? requestIdleCallback(() => void pump(), { timeout: 300 }) : setTimeout(() => void pump(), 30);

async function pump() {
  for (let n = 0; n < 12 && queue.length; n++) {
    const src = queue.shift()!;
    // Not readable (another origin) or not drawn yet (a 404): shown as it is, this page only (not stored); a drawn
    // icon comes with a new URL.
    shapes.set(src, await measure(src).catch(() => null));
    queued.delete(src);
  }
  ready.value++;
  clearTimeout(saveTimer);
  saveTimer = window.setTimeout(save, 2000);
  if (queue.length) schedule();
}

function save() {
  const all = [...shapes].filter(([, s]) => s).slice(-KEEP);
  try {
    localStorage.setItem(STORE, JSON.stringify(all.map(([src, s]) => [src, encode(s!)])));
  } catch {
    // Full or blocked: the measures last this page only.
  }
}

const encode = (s: Shape) => `${s.kind[0]},${[s.x, s.y, s.w, s.h].map((v) => v.toFixed(3)).join(",")}`;
function decode(v: string): Shape | null {
  const [k, ...n] = v.split(",");
  const [x, y, w, h] = n.map(Number);
  return w > 0 && h > 0 ? { kind: k === "f" ? "fill" : "plate", x, y, w, h } : null;
}

/** The picture's box (alpha > 24), and whether it is a shape of its own (fill) or a glyph for the plate. */
async function measure(src: string): Promise<Shape | null> {
  const rgba = await pixelsOf(src);
  return rgba && shapeOfPixels(rgba);
}

/** The measure of an N x N RGBA picture (exported for the gate's checks). */
export function shapeOfPixels(rgba: Uint8ClampedArray): Shape | null {
  const alpha = new Uint8Array(N * N);
  for (let i = 0; i < alpha.length; i++) alpha[i] = rgba[i * 4 + 3];
  const b = box(alpha);
  if (!b) return null;
  if (isTile(alpha, b)) return filled(rgba, b);
  const body = core(alpha, b);
  if (body) return filled(rgba, body);
  const [x0, y0, w, h] = b;
  return { kind: "plate", x: x0 / N, y: y0 / N, w: w / N, h: h / N };
}

/**
 * A shape of its own: about square, and either its box nearly all solid (a rounded square, a squircle up to ~0.93) or a
 * rounded tile with straight sides (One UI's squircle is rounder: ~0.86 of its box, its diagonal at 0.39 of the side -
 * the S25 screenshots 12-11 - and fell to the plate on the 0.88 rule alone). A circle (~0.79, no straight side), a
 * monitor, a folder, a glyph are not - those go on the plate.
 */
function isTile(alpha: Uint8Array, b: [number, number, number, number]): boolean {
  const [x0, y0, w, h] = b;
  if (Math.abs(w - h) > 0.06 * Math.max(w, h)) return false;
  let solid = 0;
  for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) solid += alpha[y * N + x] > 200 ? 1 : 0;
  const share = solid / (w * h);
  return share >= 0.88 || (share >= 0.8 && straight(alpha, b));
}

/** Whether each side's middle half of box [b] is solid 5% in from the edge: a rounded tile's flat side, not a circle's. */
function straight(alpha: Uint8Array, [x0, y0, w, h]: [number, number, number, number]): boolean {
  const d = Math.max(1, Math.round(0.05 * Math.max(w, h)));
  let n = 0;
  let solid = 0;
  for (let t = 0.25; t <= 0.75; t += 0.02) {
    const x = x0 + Math.floor(t * w);
    const y = y0 + Math.floor(t * h);
    for (const o of [(y0 + d) * N + x, (y0 + h - 1 - d) * N + x, y * N + x0 + d, y * N + x0 + w - 1 - d]) {
      n++;
      solid += alpha[o] > 200 ? 1 : 0;
    }
  }
  return solid >= 0.95 * n;
}

/**
 * A fill measure of the tile in box [b]: inside any frame band it wears ([rimOf]), then cropped just enough that the
 * face's rounded square lies on the tile's body everywhere - a squircle rounder than the face would show what is round
 * it (a ring, a shadow, the band, clear) at the face's corners otherwise ([fit]).
 */
function filled(rgba: Uint8ClampedArray, b: [number, number, number, number]): Shape {
  const [x0, y0, w, h] = b;
  const d = fit(rgba, b, rimOf(rgba, b));
  return { kind: "fill", x: (x0 + d) / N, y: (y0 + d) / N, w: (w - 2 * d) / N, h: (h - 2 * d) / N };
}

/**
 * The opaque body's box (alpha > 200) when the picture is a tile in a surround of any kind - a soft shadow, a
 * translucent ring, an adaptive icon's padding (One UI's theme-pack icons, 12-11) -: that body a tile ([isTile]) and
 * at least 0.75 of the picture's box (smaller is a glyph on a translucent tile, or a detail of soft art). Null for anything else - a circle, a glyph keep
 * the plate.
 */
function core(alpha: Uint8Array, [, , w, h]: [number, number, number, number]): [number, number, number, number] | null {
  const c = box(alpha, 200);
  // At least 0.75 of the visible box: a glyph on a translucent tile (One UI's themed icons, 12-11 evening - a bubble or
  // a rect glyph, 0.5-0.66 of its tile) is never "the tile"; only a thin shadow/ring round an opaque body is dropped.
  return c && Math.max(c[2], c[3]) >= 0.75 * Math.max(w, h) && isTile(alpha, c) ? c : null;
}

/** The face's clip: a rounded square, corners --icon-radius (22%). */
const FACE_RADIUS = 0.22;
/** Points of the face's outline as fractions of its side, corners densely (where a rounder tile falls short). */
const OUTLINE: [number, number][] = (() => {
  const pts: [number, number][] = [];
  const r = FACE_RADIUS;
  for (const [cx, cy, sx, sy] of [[r, r, -1, -1], [1 - r, r, 1, -1], [r, 1 - r, -1, 1], [1 - r, 1 - r, 1, 1]])
    for (let i = 0; i <= 12; i++) {
      const a = (i / 12) * (Math.PI / 2);
      pts.push([cx + sx * r * Math.cos(a), cy + sy * r * Math.sin(a)]);
    }
  for (const t of [0.35, 0.5, 0.65]) pts.push([t, 0], [t, 1], [0, t], [1, t]);
  return pts;
})();

/**
 * Canvas px to crop tile box [b] by, each side, so the face's outline (1 px inside: its own anti-aliasing) falls on
 * the tile's body: opaque, and not the frame band's colour [band]. The smallest such, up to 12% of the side; failing
 * that, the one that leaves least of the outline off the body.
 */
function fit(rgba: Uint8ClampedArray, [x0, y0, w, h]: [number, number, number, number], band: number[] | null): number {
  const side = Math.min(w, h);
  const misses = (e: number) => {
    const s = side - 2 * e - 2;
    let n = 0;
    for (const [u, v] of OUTLINE) {
      const o = (Math.floor(y0 + e + 1 + v * s) * N + Math.floor(x0 + e + 1 + u * s)) * 4;
      if (rgba[o + 3] < 235 || (band && diff(rgba, o, band) <= SAME)) n++;
    }
    return n;
  };
  let best = 0;
  let least = Infinity;
  for (let e = 0; e <= 0.12 * side; e += 0.5) {
    const m = misses(e);
    if (m === 0) return e;
    if (m < least) [best, least] = [e, m];
  }
  return best;
}

/** Largest channel difference between the pixel at [o] and colour [c]. */
const diff = (rgba: Uint8ClampedArray, o: number, c: number[]) =>
  Math.max(Math.abs(rgba[o] - c[0]), Math.abs(rgba[o + 1] - c[1]), Math.abs(rgba[o + 2] - c[2]));

/** How deep (canvas px) a frame band may be: deeper is the icon's own ground (a plain tile with a glyph), not a rim. */
const RIM_MAX = 0.07;
/** Largest channel difference within which two pixels are the same band colour. */
const SAME = 28;

/**
 * The colour of a frame band round a fill picture's box [b], or null: along each side's middle half, the tile's first
 * opaque pixel in from that side (so it follows a squircle's curve, not the box) is of one colour everywhere, and
 * [RIM_MAX] of the side further in something else lies on every side. A plain ground that runs deeper is the icon
 * itself (Kate's orange round its K); a gradient has no one colour. [fit] crops the face inside the band.
 */
function rimOf(rgba: Uint8ClampedArray, b: [number, number, number, number]): number[] | null {
  const deep = Math.max(2, Math.round(Math.max(b[2], b[3]) * RIM_MAX)) + 1;
  const sides = edges(rgba, b);
  const outer = sides.flat().map(([o]) => o);
  if (outer.length < 8) return null;
  const c = [0, 1, 2].map((k) => outer.reduce((s, o) => s + rgba[o + k], 0) / outer.length);
  const near = (o: number) => diff(rgba, o, c) <= SAME;
  if (outer.filter(near).length < 0.9 * outer.length) return null;
  // Something else inside the band on every side: half its lines at [deep] in differ from the band.
  const inside = sides.every((lines) => lines.filter(([o, step]) => !near(o + step * deep)).length >= 0.5 * lines.length);
  return inside ? c : null;
}

/**
 * Per side of box [b], for lines across its middle half: the offset of the tile's first opaque pixel in from that side
 * and the offset step one pixel further in. Lines that meet no opaque pixel within a quarter of the side are left out.
 */
function edges(rgba: Uint8ClampedArray, [x0, y0, w, h]: [number, number, number, number]): [number, number][][] {
  const side = Math.max(w, h);
  const sides: [number, number][][] = [[], [], [], []];
  const walk = (s: number, start: number, step: number) => {
    for (let t = 0; t < side / 4; t++) {
      const o = start + step * t;
      if (rgba[o + 3] > 200) return void sides[s].push([o, step]);
    }
  };
  for (let i = Math.round(side / 4); i < side - Math.round(side / 4); i++) {
    const x = x0 + Math.min(i, w - 1);
    const y = y0 + Math.min(i, h - 1);
    walk(0, (y0 * N + x) * 4, N * 4);
    walk(1, ((y0 + h - 1) * N + x) * 4, -N * 4);
    walk(2, (y * N + x0) * 4, 4);
    walk(3, (y * N + x0 + w - 1) * 4, -4);
  }
  return sides;
}
/** [src] on an N x N canvas as RGBA, contained and centred as the img shows it (object-fit: contain). */
async function pixelsOf(src: string): Promise<Uint8ClampedArray | null> {
  const img = new Image();
  img.src = src;
  await img.decode();
  const iw = img.naturalWidth;
  const ih = img.naturalHeight;
  if (!iw || !ih) return null;
  const c = document.createElement("canvas");
  c.width = c.height = N;
  const g = c.getContext("2d", { willReadFrequently: true })!;
  const f = N / Math.max(iw, ih);
  g.drawImage(img, (N - iw * f) / 2, (N - ih * f) / 2, iw * f, ih * f);
  return g.getImageData(0, 0, N, N).data;
}

/** The box of the pixels with alpha > [min]: x, y, w, h in canvas px, or null when there are none. */
function box(alpha: Uint8Array, min = 24): [number, number, number, number] | null {
  const rows: number[] = [];
  const cols = new Uint8Array(N);
  for (let y = 0; y < N; y++) {
    let any = 0;
    for (let x = 0; x < N; x++) if (alpha[y * N + x] > min) any = cols[x] = 1;
    if (any) rows.push(y);
  }
  if (!rows.length) return null;
  const x0 = cols.indexOf(1);
  const x1 = cols.lastIndexOf(1);
  return [x0, rows[0], x1 - x0 + 1, rows[rows.length - 1] - rows[0] + 1];
}
