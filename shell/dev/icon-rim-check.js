/**
 * IR1 (the user, 12-01 on the S25: "it still has like a border around all icons"; 11-23's "double border" fix only
 * unwrapped a tile inside a plate at most 94% its size): no app icon cell draws a border, outline or frame.
 *
 * iconRim():
 * - the measure (ui/iconshape.ts shapeOfPixels) trims a frame band - a thin plain line or plate rim round a tile, of
 *   one colour, something else inside it on every side - and leaves a plain tile with a glyph (its ground runs deep),
 *   a gradient and an un-rimmed squircle as they are;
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
  return fails;
}

/** An svg data URL: a white rimmed tile, or a pale tile in a 1 px grey outline. */
const svg = (b) => "data:image/svg+xml," + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="192" height="192">${b}</svg>`);
const RIMMED = svg('<rect width="192" height="192" rx="42" fill="#fff"/><rect x="8" y="8" width="176" height="176" rx="38" fill="#2f6fd8"/>');
const OUTLINED = svg('<rect width="192" height="192" rx="42" fill="#8c8c8c"/><rect x="3" y="3" width="186" height="186" rx="40" fill="#f2f2f2"/><circle cx="96" cy="96" r="40" fill="#d33"/>');

export async function iconRim() {
  const fails = await measures();
  const B = (await importShim("./bridge.ts")).powos;
  const S = await importShim("./state.ts");
  const list = B.apps.list.bind(B.apps);
  const own = [
    { key: "a:rim.rimmed", label: "Rimmed", kind: "android", icon: RIMMED },
    { key: "a:rim.outlined", label: "Outlined", kind: "android", icon: OUTLINED },
  ];
  B.apps.list = async () => [...own, ...(await list())];
  window.__mockEvents.emit("apps.changed", {});
  await sleep(600);
  S.dock.value = [...own.map((a) => a.key), ...S.dock.value.filter((k) => !k.startsWith("a:rim."))].slice(0, 5);
  S.drawer.value = 1;
  await placed();
  const cells = [...document.querySelectorAll(".app[data-key^='a:rim.']")];
  if (cells.length < 2) fails.push(`IR1 live: ${cells.length} rimmed app cells drawn (dock + launcher), want 2+`);
  for (const cell of cells) fails.push(...clipped(cell));
  for (const el of document.querySelectorAll(":is(.dock, .drawer-page) .app :is(.app-icon, .app-icon-face, .app-icon img)")) fails.push(...framed(el));
  S.drawer.value = 0;
  B.apps.list = list;
  return fails;
}

/** Until both rimmed apps' faces are placed by their measure (taken in idle time, a batch at a time), up to 6 s. */
async function placed() {
  for (let i = 0; i < 40; i++) {
    await sleep(150);
    const faces = [...document.querySelectorAll(".app[data-key^='a:rim.'] .app-icon-face")];
    if (faces.length >= 2 && faces.every((f) => f.classList.contains("placed"))) return;
  }
}

/** [cell]'s img reaches past its face by at least its picture's band (8/192 white rim, 3/192 grey outline). */
function clipped(cell) {
  const face = cell.querySelector(".app-icon-face");
  const img = face?.querySelector("img");
  if (!face || !img) return [`IR1 live ${cell.dataset.key}: no icon face/img`];
  const f = face.getBoundingClientRect();
  const r = img.getBoundingClientRect();
  const need = (r.width * (cell.dataset.key === "a:rim.rimmed" ? 8 : 3)) / 192 - 0.5;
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
