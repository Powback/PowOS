/**
 * IR1 (the user, 12-01 on the S25: "it still has like a border around all icons"; 11-23's "double border" fix only
 * unwrapped a tile inside a plate at most 94% its size): no app icon cell draws a border, outline or frame.
 *
 * iconRim():
 * - the measure (ui/iconshape.ts shapeOfPixels) trims a frame band - a thin plain line or plate rim round a tile, of
 *   one colour, something else inside it on every side - and leaves a plain tile with a glyph (its ground runs deep),
 *   a gradient and an un-rimmed squircle as they are;
 * - a tile in any surround (the user, 12-11 on the S25: "the s25 still has like a border around the icons"): One UI's
 *   theme-pack icon as the screenshots' pixels (a squircle rounder than a 0.88-solid tile, ringed by ~7 px of black at
 *   ~55%), an adaptive canvas's tile at 68% with a soft shadow, a tile in an 18% clear margin and a translucent ring, a
 *   tile in an opaque 2.5% outline - each a fill whose face outline, corners too, lies on the body (no ring, shadow,
 *   band, clear or plate shows); a circle, a shadowed circle and a clear glyph stay on the plate;
 * - live, at the page's size: an app whose picture wears a white rim and one with a 1 px grey outline are placed so
 *   the face's clip cuts the band off (the img overflows the face by at least the band), and no rendered
 *   .app/.app-icon/.app-icon-face/img in the dock or the launcher has a border, outline or box-shadow, nor a fill face
 *   a background (only .plate faces have the plate).
 */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const N = 192;

/** An N x N picture: a rounded square [inset] in, side N - 2*inset, of [fill]; [rim] px of [ring] inside its edge. */
function tile(spec) {
  const { inset, fill, ring, rim, glyph, gradient } = { inset: 0, fill: "#2f6fd8", ring: null, rim: 0, glyph: null, gradient: false, ...spec };
  const c = document.createElement("canvas");
  c.width = c.height = N;
  const g = c.getContext("2d", { willReadFrequently: true });
  const s = N - 2 * inset;
  paint(g, inset, s, gradient ? rainbow(g) : ring || fill);
  if (ring) paint(g, inset + rim, s - 2 * rim, fill);
  if (glyph) square(g, glyph);
  return c;
}

/** A rounded square at [at],[at], side [s], corners 22%, in [style]. */
function paint(g, at, s, style) {
  g.beginPath();
  g.roundRect(at, at, s, s, s * 0.22);
  g.fillStyle = style;
  g.fill();
}

function square(g, style) {
  g.fillStyle = style;
  g.fillRect(N * 0.3, N * 0.3, N * 0.4, N * 0.4);
}

function rainbow(g) {
  const lg = g.createLinearGradient(0, 0, N, N);
  lg.addColorStop(0, "#ff6a00");
  lg.addColorStop(1, "#7a00ff");
  return lg;
}

/** A superellipse |x|^n + |y|^n = 1 centred in the canvas, side [s], as points (One UI's squircle: n ~2.8, measured). */
function squircle(s, n = 2.8) {
  const pts = [];
  for (let i = 0; i < 256; i++) {
    const a = (i / 256) * 2 * Math.PI;
    const c = Math.cos(a);
    const k = Math.sin(a);
    pts.push([N / 2 + (s / 2) * Math.sign(c) * Math.abs(c) ** (2 / n), N / 2 + (s / 2) * Math.sign(k) * Math.abs(k) ** (2 / n)]);
  }
  return pts;
}

/**
 * The S25 12-11 ring icon, from the screenshots' pixels: a squircle body (29,33,36; diagonal at 0.39 of its side, so
 * n ~2.8, ~0.86 of its box) in ~7 px of black at ~55%, a white glyph. Here body side 150 (21..171), ring to 164.
 */
const RING = { halo: 164, body: 150, ring: "rgba(0,0,0,0.55)", fill: "#1d2124" };

/**
 * An N x N picture of [layers], each a squircle { s: side, n, style, shadow: [blur, dy, colour] }, the last the body,
 * and a white glyph ring on top ([glyph] false: none).
 */
function drawn(layers, glyph = true) {
  const c = document.createElement("canvas");
  c.width = c.height = N;
  const g = c.getContext("2d", { willReadFrequently: true });
  for (const { s, n, style, shadow } of layers) {
    g.save();
    if (shadow) [g.shadowBlur, g.shadowOffsetY, g.shadowColor] = shadow;
    g.beginPath();
    for (const [x, y] of squircle(s, n)) g.lineTo(x, y);
    g.closePath();
    g.fillStyle = style;
    g.fill();
    g.restore();
  }
  if (glyph) {
    g.beginPath();
    g.arc(N / 2, N / 2, 24, 0, 2 * Math.PI);
    g.lineWidth = 6;
    g.strokeStyle = "#ffffff";
    g.stroke();
  }
  return c;
}
const path = (s) => `M${squircle(s).map(([x, y]) => `${x.toFixed(2)},${y.toFixed(2)}`).join("L")}Z`;

/** Tiles in a surround (12-11 evening: the S25 still showed plate + ring after the soft-ring rule) - each must fill. */
const SURROUNDED = [
  ["S25 ring icon (One UI squircle in a 55% black ring)", [{ s: RING.halo, style: RING.ring }, { s: RING.body, style: RING.fill }], RING.fill, RING.body],
  ["adaptive 108 dp canvas, tile at 68% with a soft shadow", [{ s: 130, style: "#3a6ea5", shadow: [16, 3, "rgba(0,0,0,0.5)"] }], "#3a6ea5", 130],
  ["tile in an 18% clear margin and a light translucent ring", [{ s: 137, style: "rgba(255,255,255,0.4)" }, { s: 123, style: "#202428" }], "#202428", 123],
  ["tile with an opaque 2.5% contrasting outline", [{ s: 180, style: "#9a9a9a" }, { s: 170, style: "#202428" }], "#202428", 170],
  ["One UI squircle, nothing round it", [{ s: 176, style: "#202428" }], "#202428", 176],
];
/** Not tiles: stay on the plate. */
const LOOSE = [
  ["circle", [{ s: 150, n: 2, style: "#d33" }], false],
  ["circle with a soft shadow", [{ s: 140, n: 2, style: "#d33", shadow: [14, 3, "rgba(0,0,0,0.5)"] }], false],
  ["clear glyph, no tile", [], true],
];

/** The face's outline 2 px inside, mapped onto the picture by measure [m]: offsets of pixels that are not [body]/glyph. */
function offBody(rgba, m, body) {
  const [br, bg, bb] = [1, 3, 5].map((i) => parseInt(body.slice(i, i + 2), 16));
  const bad = [];
  const r = 0.22;
  for (const [cx, cy, sx, sy] of [[r, r, -1, -1], [1 - r, r, 1, -1], [r, 1 - r, -1, 1], [1 - r, 1 - r, 1, 1]])
    for (let i = 0; i <= 16; i++) {
      const a = (i / 16) * (Math.PI / 2);
      const side = m.w * N - 4;
      const x = Math.floor(m.x * N + 2 + (cx + sx * r * Math.cos(a)) * side);
      const y = Math.floor(m.y * N + 2 + (cy + sy * r * Math.sin(a)) * side);
      const o = (y * N + x) * 4;
      const near = Math.max(Math.abs(rgba[o] - br), Math.abs(rgba[o + 1] - bg), Math.abs(rgba[o + 2] - bb)) <= 16;
      if (rgba[o + 3] < 240 || !near) bad.push(`${x},${y}=${[...rgba.slice(o, o + 4)]}`);
    }
  return bad;
}

const data = (c) => c.getContext("2d").getImageData(0, 0, N, N).data;

async function measures() {
  const { shapeOfPixels } = await importShim("./ui/iconshape.ts");
  const fails = [];
  const at = (name, c, want) => {
    const s = shapeOfPixels(data(c));
    const x = s ? Math.round(s.x * N) : null;
    const ok = s?.kind === "fill" && x !== null && Math.abs(x - want) <= 1 && Math.abs(s.w * N - (N - 2 * want)) <= 2;
    if (!ok) fails.push(`IR1 measure ${name}: ${JSON.stringify(s)} (box from ${x} px), want a fill from ${want} px`);
  };
  at("white plate rim round a tile", tile({ ring: "#ffffff", rim: 6 }), 6);
  at("1 px grey outline", tile({ ring: "#9a9a9a", rim: 2, fill: "#e8e8e8" }), 2);
  at("thin rim inside clear padding", tile({ inset: 10, ring: "#ffffff", rim: 4, fill: "#1b8a3a" }), 14);
  at("plain tile with a glyph", tile({ fill: "#f67400", glyph: "#ffffff" }), 0);
  at("plain squircle", tile({}), 0);
  at("gradient squircle", tile({ gradient: true }), 0);
  return [...fails, ...surrounded(shapeOfPixels)];
}

/** [layers]' measure fills the face from [body] (side [side]) with nothing round it showing; else its fail. */
function onBody(shapeOfPixels, [name, layers, body, side]) {
  const px = data(drawn(layers));
  const m = shapeOfPixels(px);
  const bad = m?.kind === "fill" ? offBody(px, m, body) : ["not a fill"];
  if (m && m.w * N < 0.8 * side) bad.push(`cropped to ${(m.w * N).toFixed(1)} px of a ${side} px body`);
  return bad.length ? [`IR1 measure ${name}: ${JSON.stringify(m)} - ${bad.length} misses (${bad.slice(0, 3).join("; ")}): the plate or the surround frames it`] : [];
}

/** Tiles in a surround: a fill, the face's outline (corners too) all on the body - no ring, shadow, band or clear. */
function surrounded(shapeOfPixels) {
  const fails = SURROUNDED.flatMap((c) => onBody(shapeOfPixels, c));
  for (const [name, layers, glyph] of LOOSE) {
    const m = shapeOfPixels(data(drawn(layers, glyph)));
    if (m?.kind !== "plate") fails.push(`IR1 measure ${name}: ${JSON.stringify(m)}, want the plate (no tile of its own)`);
  }
  return fails;
}

/** An svg data URL: a white rimmed tile, or a pale tile in a 1 px grey outline. */
const svg = (b) => "data:image/svg+xml," + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="192" height="192">${b}</svg>`);
const RIMMED = svg('<rect width="192" height="192" rx="42" fill="#fff"/><rect x="8" y="8" width="176" height="176" rx="38" fill="#2f6fd8"/>');
const RINGED = svg(`<path d="${path(RING.halo)}" fill="${RING.ring}"/><path d="${path(RING.body)}" fill="${RING.fill}"/><circle cx="96" cy="96" r="24" fill="none" stroke="#fff" stroke-width="6"/>`);
const OUTLINED = svg('<rect width="192" height="192" rx="42" fill="#8c8c8c"/><rect x="3" y="3" width="186" height="186" rx="40" fill="#f2f2f2"/><circle cx="96" cy="96" r="40" fill="#d33"/>');

export async function iconRim() {
  const fails = await measures();
  const B = (await importShim("./bridge.ts")).powos;
  const S = await importShim("./state.ts");
  const list = B.apps.list.bind(B.apps);
  const own = [
    { key: "a:rim.rimmed", label: "Rimmed", kind: "android", icon: RIMMED },
    { key: "a:rim.outlined", label: "Outlined", kind: "android", icon: OUTLINED },
    { key: "a:rim.ringed", label: "Ringed", kind: "android", icon: RINGED },
  ];
  B.apps.list = async () => [...own, ...(await list())];
  window.__mockEvents.emit("apps.changed", {});
  await sleep(600);
  S.dock.value = [...own.map((a) => a.key), ...S.dock.value.filter((k) => !k.startsWith("a:rim."))].slice(0, 5);
  S.drawer.value = 1;
  await placed();
  const cells = [...document.querySelectorAll(".app[data-key^='a:rim.']")];
  if (cells.length < 3) fails.push(`IR1 live: ${cells.length} rimmed app cells drawn (dock + launcher), want 3+`);
  for (const cell of cells) fails.push(...clipped(cell));
  for (const el of document.querySelectorAll(":is(.dock, .drawer-page) .app :is(.app-icon, .app-icon-face, .app-icon img)")) fails.push(...framed(el));
  S.drawer.value = 0;
  B.apps.list = list;
  return fails;
}

/** Until the rimmed apps' faces are placed by their measure (taken in idle time, a batch at a time), up to 6 s. */
async function placed() {
  for (let i = 0; i < 40; i++) {
    await sleep(150);
    const faces = [...document.querySelectorAll(".app[data-key^='a:rim.'] .app-icon-face")];
    if (faces.length >= 3 && faces.every((f) => f.classList.contains("placed"))) return;
  }
}

/** [cell]'s img reaches past its face by at least its picture's band (8/192 white rim, 3/192 grey outline, 21/192 ring). */
function clipped(cell) {
  const face = cell.querySelector(".app-icon-face");
  const img = face?.querySelector("img");
  if (!face || !img) return [`IR1 live ${cell.dataset.key}: no icon face/img`];
  const f = face.getBoundingClientRect();
  const r = img.getBoundingClientRect();
  const band = { "a:rim.rimmed": 8, "a:rim.outlined": 3, "a:rim.ringed": (N - RING.body) / 2 }[cell.dataset.key] ?? 3;
  const need = (r.width * band) / 192 - 0.5;
  const over = Math.min(f.left - r.left, r.right - f.right, f.top - r.top, r.bottom - f.bottom);
  const ok = face.classList.contains("placed") && !face.classList.contains("plate") && over >= need;
  const where = cell.closest(".dock") ? "dock" : "launcher";
  return ok ? [] : [`IR1 live ${cell.dataset.key} (${where}): face ${face.className}, img overflows it by ${over.toFixed(2)} px, the band is ${need.toFixed(2)} px - the rim shows`];
}

/** A border, outline or shadow on [el] (an icon, its face or img), or a background on a fill face. */
function framed(el) {
  const css = getComputedStyle(el);
  const what = `IR1 ${el.closest(".app")?.dataset.key}: ${el.className || el.tagName}`;
  const out = [];
  const width = ["Top", "Right", "Bottom", "Left"].map((s) => parseFloat(css[`border${s}Width`]) || 0);
  if (width.some((w) => w > 0)) out.push(`${what} has a ${width.join("/")} px border`);
  if (css.outlineStyle !== "none" && parseFloat(css.outlineWidth) > 0) out.push(`${what} has an outline`);
  if (css.boxShadow !== "none") out.push(`${what} has a box-shadow (${css.boxShadow})`);
  if (fillFace(el) && !["rgba(0, 0, 0, 0)", "transparent"].includes(css.backgroundColor))
    out.push(`${what}: a fill face has a background (${css.backgroundColor}) - a frame round the icon`);
  return out;
}

/** [el] is the face of a drawn picture that fills it (not the plate, the Pow folder, a loading or initials icon). */
function fillFace(el) {
  const icon = el.closest(".app-icon");
  if (!el.classList.contains("app-icon-face") || icon?.matches(".loading, .initials")) return false;
  return !el.classList.contains("plate") && !el.classList.contains("pow-face");
}
