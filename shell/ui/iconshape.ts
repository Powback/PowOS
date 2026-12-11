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
 * - A tile wearing a soft ring - a translucent shadow/outline round an opaque rounded square (One UI's theme-pack
 *   icons, 12-11) - is measured by its opaque body, cropped so the face's corners cut the ring off as well: it fills
 *   the face. [haloed]. Before, the ring's translucent pixels widened the box past the body, the box read as not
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
// "3": measures since a tile in a soft ring is a fill (12-11); "2" (rims trimmed, 12-01) and the first key's are
// dropped, every icon measured once more.
const STORE = "powos.icons.shape3";

/** kind, then the picture's box as fractions of its square: x, y, w, h. */
export type Shape = { kind: "fill" | "plate"; x: number; y: number; w: number; h: number };

const shapes = new Map<string, Shape | null>();
try {
  const saved = JSON.parse(localStorage.getItem(STORE) ?? "[]") as [string, string][];
  for (const [src, v] of saved) shapes.set(src, decode(v));
  localStorage.removeItem("powos.icons.shape");
  localStorage.removeItem("powos.icons.shape2");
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
  if (isTile(alpha, b)) return filled(rgba, b, 0);
  const core = haloed(alpha, b);
  if (core) return filled(rgba, core, cornerCrop(alpha, core));
  const [x0, y0, w, h] = b;
  return { kind: "plate", x: x0 / N, y: y0 / N, w: w / N, h: h / N };
}

/**
 * A shape of its own: about square, and its box nearly all solid (a squircle is ~96%, a rounded square more; a
 * circle ~79% and a monitor, a folder, a glyph less, or not square) - those go on the plate.
 */
function isTile(alpha: Uint8Array, [x0, y0, w, h]: [number, number, number, number]): boolean {
  if (Math.abs(w - h) > 0.06 * Math.max(w, h)) return false;
  let solid = 0;
  for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) solid += alpha[y * N + x] > 200 ? 1 : 0;
  return solid / (w * h) >= 0.88;
}

/** A fill measure of the tile in box [b], inside any frame band it wears, cropped [crop] canvas px more each side. */
function filled(rgba: Uint8ClampedArray, b: [number, number, number, number], crop: number): Shape {
  const [x0, y0, w, h] = b;
  const d = rimOf(rgba, b) + crop;
  return { kind: "fill", x: (x0 + d) / N, y: (y0 + d) / N, w: (w - 2 * d) / N, h: (h - 2 * d) / N };
}

/** How much of the picture's box a soft ring may take, per side: deeper is a glyph's own shadow or soft art, a plate. */
const HALO_MAX = 0.1;

/**
 * The opaque body's box (alpha > 200) when the picture is a tile in a soft ring: that body about square and solid (a
 * rounded square / squircle), and the translucent rest only a thin band round it ([HALO_MAX] a side at most). Null for
 * anything else - a circle, a glyph, soft art keep the plate.
 */
function haloed(alpha: Uint8Array, [, , w, h]: [number, number, number, number]): [number, number, number, number] | null {
  const core = box(alpha, 200);
  const thin = core && Math.max(core[2], core[3]) >= (1 - 2 * HALO_MAX) * Math.max(w, h);
  return thin && isTile(alpha, core) ? core : null;
}

/** Where the face's clip (a rounded square, --icon-radius 22%) meets its diagonal, from the centre, per axis. */
const FACE_CORNER = 0.5 - 0.22 + 0.22 / Math.SQRT2;

/**
 * Canvas px to crop a ringed tile's box [b] by, so the face's corners lie on its opaque body and cut the ring there too:
 * a squircle reaches less far along its diagonal than the face's rounded square, and the ring would show in the gap.
 */
function cornerCrop(alpha: Uint8Array, [x0, y0, w, h]: [number, number, number, number]): number {
  const half = Math.min(w, h) / 2;
  const cx = x0 + w / 2;
  const cy = y0 + h / 2;
  let reach = half;
  for (const [sx, sy] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) {
    let t = 0;
    while (t < half && alpha[Math.floor(cy + sy * (t + 0.5)) * N + Math.floor(cx + sx * (t + 0.5))] > 200) t++;
    reach = Math.min(reach, t);
  }
  const q = reach / (2 * half);
  return Math.min(0.06, Math.max(0, (1 - q / FACE_CORNER) / 2)) * 2 * half;
}

/** How deep (canvas px) a frame band may be: deeper is the icon's own ground (a plain tile with a glyph), not a rim. */
const RIM_MAX = 0.07;
/** Largest channel difference within which two pixels are the same band colour. */
const SAME = 28;

/**
 * The depth (canvas px) of a frame round a fill picture's box [b]: a band along all four straight sides (the middle
 * halves; the corners are the shape's curve) of one colour, at most [RIM_MAX] of the side deep, with something else
 * just inside it on every side. 0 when there is none - a plain ground that runs deeper is the icon itself (Kate's
 * orange round its K), a picture that differs at once has no band.
 */
function rimOf(rgba: Uint8ClampedArray, [x0, y0, w, h]: [number, number, number, number]): number {
  const side = Math.max(w, h);
  const deepest = Math.max(1, Math.round(side * RIM_MAX));
  const from = Math.round(side / 4);
  const to = side - from;
  // Row/column [d] in from each side's straight middle, as pixel offsets, per side.
  const band = (d: number) => {
    const sides: number[][] = [[], [], [], []];
    for (let i = from; i < to; i++) {
      sides[0].push(((y0 + d) * N + x0 + Math.min(i, w - 1)) * 4);
      sides[1].push(((y0 + h - 1 - d) * N + x0 + Math.min(i, w - 1)) * 4);
      sides[2].push(((y0 + Math.min(i, h - 1)) * N + x0 + d) * 4);
      sides[3].push(((y0 + Math.min(i, h - 1)) * N + x0 + w - 1 - d) * 4);
    }
    return sides;
  };
  const near = (o: number, c: number[]) =>
    rgba[o + 3] > 200 && Math.max(Math.abs(rgba[o] - c[0]), Math.abs(rgba[o + 1] - c[1]), Math.abs(rgba[o + 2] - c[2])) <= SAME;
  // The band's colour from depth 1 (depth 0 is the anti-aliased edge), the mean of all four sides.
  const first = band(1).flat();
  const c = [0, 1, 2].map((k) => first.reduce((s, o) => s + rgba[o + k], 0) / first.length);
  const share = (offs: number[]) => offs.filter((o) => near(o, c)).length / offs.length;
  if (share(first) < 0.9) return 0;
  for (let d = 2; d <= deepest + 1; d++) {
    const sides = band(d);
    if (sides.every((s) => share(s) < 0.5)) return d <= deepest ? d : 0;
    if (share(sides.flat()) < 0.9) return 0;
  }
  return 0;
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
