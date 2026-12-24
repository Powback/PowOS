// The viewer's page (dev/omalauncher/viewer/ViewerActivity.kt serves it): one file, drawn by what it is. Everything is
// local; the page has no network (the activity blocks it) until the user asks for a document's web images.
const $ = (id) => document.getElementById(id);
const doc = $("doc");
const native = (m) => window.powosViewer?.postMessage(JSON.stringify(m));
const el = (tag, props = {}, ...kids) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids); return e; };
const lib = (src) => new Promise((ok, no) => document.head.append(el("script", { src: "lib/" + src, onload: ok, onerror: () => no(new Error(src)) })));

const TEXT_MAX = 4 << 20, COLOR_MAX = 300_000, ROWS_MAX = 5000;
const info = await (await fetch("info.json")).json();
for (const [k, v] of Object.entries(info.colors)) document.documentElement.style.setProperty("--" + k, v);
document.documentElement.style.colorScheme = info.dark ? "dark" : "light";
if (info.dark) for (const [k, v] of Object.entries({ kw: "#c79bf0", str: "#9fd08c", num: "#efb07a", com: "#858a9f", fn: "#86aef5" })) document.documentElement.style.setProperty("--" + k, v);

const ext = (info.name.match(/\.([^.]+)$/)?.[1] ?? "").toLowerCase();
const bytes = async () => (await fetch("file")).arrayBuffer();
const size = (n) => (n < 0 ? "" : n < 1024 ? `${n} B` : n < 1 << 20 ? `${(n / 1024).toFixed(0)} KB` : `${(n / (1 << 20)).toFixed(1)} MB`);

function note(text, action, run) {
  $("note").replaceChildren(text, ...(action ? [el("button", { textContent: action, onclick: run })] : []));
  $("note").hidden = false;
}

/** The text of a file whatever wrote it: UTF-8, UTF-16 with a mark, else Windows' Latin. */
function decode(buf) {
  const b = new Uint8Array(buf);
  const cut = b.length > TEXT_MAX;
  const part = cut ? b.subarray(0, TEXT_MAX) : b;
  if (cut) note(`A big file: the first ${size(TEXT_MAX)} of ${size(b.length)}.`);
  const mark = b[0] === 0xff && b[1] === 0xfe ? "utf-16le" : b[0] === 0xfe && b[1] === 0xff ? "utf-16be" : null;
  if (mark) return new TextDecoder(mark).decode(part);
  try { return new TextDecoder("utf-8", { fatal: true }).decode(part, { stream: cut }); } catch { return new TextDecoder("windows-1252").decode(part); }
}
const binary = (buf) => new Uint8Array(buf, 0, Math.min(8000, buf.byteLength)).includes(0) && !/^(\xff\xfe|\xfe\xff)/.test(String.fromCharCode(...new Uint8Array(buf, 0, Math.min(2, buf.byteLength))));

/** Someone else's HTML, made harmless: no scripts, styles, forms or frames. */
function clean(html) {
  return DOMPurify.sanitize(html, { FORBID_TAGS: ["style", "form", "iframe", "button", "select", "textarea"], FORBID_ATTR: ["style"], RETURN_DOM_FRAGMENT: true });
}

function prose(fragment) {
  const root = el("article", { className: "prose" });
  root.append(fragment);
  for (const t of root.querySelectorAll("table")) { const s = el("div", { className: "scroll" }); t.replaceWith(s); s.append(t); }
  const web = [...root.querySelectorAll("img")].filter((i) => /^(https?:)?\/\//.test(i.getAttribute("src") ?? ""));
  if (web.length && !info.images) note(`${web.length} image${web.length > 1 ? "s" : ""} from the web not loaded.`, "Load", () => native({ do: "images" }));
  for (const i of root.querySelectorAll("img:not([src^='data:'])")) if (!info.images || !web.includes(i)) i.replaceWith(el("span", { className: "dim", textContent: `[${i.alt || "image"}]` }));
  return root;
}

const slug = (s) => s.toLowerCase().trim().replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s/g, "-");

async function markdown(text) {
  await Promise.all([lib("marked.umd.js"), lib("purify.min.js"), lib("highlight.min.js")]);
  const front = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  const root = prose(clean(marked.parse(front ? text.slice(front[0].length) : text, { gfm: true })));
  if (front) root.prepend(el("pre", { className: "front", textContent: front[1] }));
  const seen = {};
  for (const h of root.querySelectorAll("h1,h2,h3,h4,h5,h6")) { const s = slug(h.textContent); h.id = s in seen ? `${s}-${++seen[s]}` : ((seen[s] = 0), s); }
  for (const c of root.querySelectorAll("pre code[class*=language-]")) color(c, c.className.match(/language-(\S+)/)[1]);
  return root;
}

function color(node, lang) {
  if (node.textContent.length > COLOR_MAX || !hljs.getLanguage(lang)) return;
  node.innerHTML = hljs.highlight(node.textContent, { language: lang, ignoreIllegals: true }).value; // hljs escapes the text
}

async function code(text, lang) {
  await lib("highlight.min.js");
  const pre = el("pre", { className: "code", textContent: text });
  if (lang) color(pre, lang);
  return pre;
}

function table(rows) {
  if (rows.length > ROWS_MAX) note(`The first ${ROWS_MAX} of ${rows.length} rows.`);
  const t = el("table", { className: "grid" });
  for (const r of rows.slice(0, ROWS_MAX)) t.append(el("tr", {}, ...Array.from(r, (c) => el("td", { textContent: c ?? "" }))));
  return el("div", { className: "scroll" }, t);
}

async function sheets(data, opts) {
  await lib("xlsx.full.min.js");
  const book = XLSX.read(data, { ...opts, cellDates: true });
  const at = el("div");
  const show = (n) => at.replaceChildren(table(XLSX.utils.sheet_to_json(book.Sheets[n], { header: 1, raw: false, defval: "" })));
  const tabs = book.SheetNames.map((n) => el("button", { textContent: n, onclick: () => pick(n) }));
  const pick = (n) => { tabs.forEach((t) => t.setAttribute("aria-pressed", t.textContent === n)); show(n); };
  pick(book.SheetNames[0]);
  return el("div", {}, ...(tabs.length > 1 ? [el("nav", { className: "sheets" }, ...tabs)] : []), at);
}

async function word(buf) {
  await Promise.all([lib("mammoth.browser.min.js"), lib("purify.min.js")]);
  return prose(clean((await mammoth.convertToHtml({ arrayBuffer: buf })).value));
}

let pdfFind = null;
async function pdf(buf) {
  const js = await import("./lib/pdf.min.mjs");
  js.GlobalWorkerOptions.workerSrc = "lib/pdf.worker.min.mjs";
  const at = new URL("lib/", location.href).href;
  const task = js.getDocument({ data: buf, cMapUrl: at + "cmaps/", standardFontDataUrl: at + "standard_fonts/", wasmUrl: at + "wasm/", isEvalSupported: false });
  task.onPassword = (again) => {
    const input = el("input", { type: "password", id: "pw", placeholder: "Password" });
    const form = el("form", { className: "home", onsubmit: (e) => { e.preventDefault(); again(input.value); } }, el("p", { textContent: "This PDF is locked." }), input, el("button", { textContent: "Open" }));
    doc.replaceChildren(form);
  };
  const file = await task.promise;
  $("meta").textContent += ` · ${file.numPages} page${file.numPages > 1 ? "s" : ""}`;
  const root = el("div", { className: "pages" });
  const first = (await file.getPage(1)).getViewport({ scale: 1 });
  const pages = Array.from({ length: file.numPages }, (_, i) => Object.assign(el("section", { className: "page" }), { n: i + 1, shape: first }));
  const width = () => Math.min(document.documentElement.clientWidth - 12, 900);
  const lay = (p) => { p.style.width = width() + "px"; p.style.height = (width() * p.shape.height) / p.shape.width + "px"; };
  pages.forEach(lay);
  root.append(...pages);
  // Only the pages near the screen are drawn; the ones far from it give their memory back.
  const draw = async (p) => {
    if (p.drawn) return;
    const mine = (p.drawn = {});
    const page = await file.getPage(p.n);
    p.shape = page.getViewport({ scale: 1 });
    lay(p);
    const scale = width() / p.shape.width;
    const dense = Math.min(devicePixelRatio * 1.5, 4096 / Math.max(p.shape.width * scale, p.shape.height * scale));
    const view = page.getViewport({ scale: scale * dense });
    const canvas = el("canvas", { width: view.width, height: view.height });
    // Not on the GPU: each GPU canvas is a layer of its own, and so is the text over it. Android's WebView then runs
    // out of tile memory and leaves pages blank.
    await page.render({ canvas: null, canvasContext: canvas.getContext("2d", { willReadFrequently: true }), viewport: view }).promise;
    const layer = el("div", { className: "textLayer" });
    layer.style.setProperty("--total-scale-factor", scale);
    for (const v of ["--scale-round-x", "--scale-round-y"]) layer.style.setProperty(v, "1px");
    await new js.TextLayer({ textContentSource: page.streamTextContent(), container: layer, viewport: page.getViewport({ scale }) }).render();
    if (p.drawn === mine) p.replaceChildren(canvas, layer);
  };
  const near = new IntersectionObserver((es) => es.forEach(({ target: p, isIntersecting: on }) => {
    if (on) draw(p).catch((e) => { p.drawn = null; console.warn("page", p.n, e); });
    else if (p.drawn) { p.drawn = null; p.replaceChildren(); }
  }), { rootMargin: "150% 0px" });
  pages.forEach((p) => near.observe(p));
  let wide = width();
  addEventListener("resize", () => { if (width() === wide) return; wide = width(); pages.forEach((p) => { p.drawn = null; p.replaceChildren(); lay(p); near.unobserve(p); near.observe(p); }); });
  let texts, hits = [], at2 = -1, last = "";
  pdfFind = async (q, step) => {
    if (q !== last) {
      last = q;
      texts ??= await Promise.all(pages.map(async (p) => (await (await file.getPage(p.n)).getTextContent()).items.map((i) => i.str).join(" ").toLowerCase()));
      hits = q ? pages.filter((p) => texts[p.n - 1].includes(q.toLowerCase())) : [];
      at2 = -1;
    }
    if (!hits.length) return ($("hits").textContent = q ? "none" : "");
    at2 = (at2 + step + hits.length) % hits.length;
    $("hits").textContent = `page ${hits[at2].n} (${at2 + 1}/${hits.length})`;
    hits[at2].scrollIntoView();
    await draw(hits[at2]);
    const found = ranges(hits[at2], q);
    CSS.highlights?.set("hit", new Highlight(...found));
    found[0]?.startContainer.parentElement.scrollIntoView({ block: "center" });
  };
  return root;
}
/** The words found, marked in the page's own text. */
function ranges(node, q) {
  const out = [], walk = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
  for (let t; (t = walk.nextNode()); ) for (let s = t.data.toLowerCase(), i = -1; (i = s.indexOf(q.toLowerCase(), i + 1)) >= 0; ) { const r = new Range(); r.setStart(t, i); r.setEnd(t, i + q.length); out.push(r); }
  return out;
}

/** A web page saved as a file: shown as it looks, without scripts, network or this page's origin. */
const page = (text) => el("iframe", { sandbox: "", srcdoc: `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:">${text}` });

const LANG = { kt: "kotlin", kts: "kotlin", py: "python", js: "javascript", mjs: "javascript", jsx: "javascript", ts: "typescript", tsx: "typescript", rs: "rust", sh: "bash", bash: "bash", zsh: "bash", yml: "yaml", h: "c", hpp: "cpp", cc: "cpp", cs: "csharp", rb: "ruby", pl: "perl", ps1: "powershell", htm: "xml", html: "xml", xml: "xml", svg: "xml", toml: "ini", conf: "ini", cfg: "ini", service: "ini", desktop: "ini", patch: "diff", jsonc: "json", geojson: "json", ipynb: "json" };
const has = (...xs) => xs.includes(ext);

/** What to draw for this file: [the view, its source view if it has one]. */
async function views() {
  const m = info.mime;
  if (/^(video|audio)\//.test(m)) return [() => el("div", { className: "media" }, el(m.startsWith("video") ? "video" : "audio", { src: "file", controls: true }))];
  if (m.startsWith("image/") && !has("svg")) return [() => {
    const img = el("img", { src: "file", alt: info.name, onload: () => ($("meta").textContent += ` · ${img.naturalWidth} × ${img.naturalHeight}`), onerror: () => fail("This picture can't be shown.") });
    return el("div", { className: "picture" }, img);
  }];
  const buf = await bytes();
  const head = String.fromCharCode(...new Uint8Array(buf, 0, Math.min(5, buf.byteLength)));
  if (head === "%PDF-") return [() => pdf(buf)];
  if (has("docx") || m.includes("wordprocessingml")) return [() => word(buf)];
  if (has("xlsx", "xls", "xlsm", "xlsb", "ods") || /spreadsheet|ms-excel/.test(m) && !has("csv", "tsv")) return [() => sheets(buf)];
  if (binary(buf)) return [];
  const text = decode(buf);
  const plain = () => code(text, LANG[ext] ?? ext);
  if (has("md", "markdown", "mdown", "mkd", "mdx") || m.includes("markdown")) return [() => markdown(text), plain];
  if (has("csv", "tsv") || /csv|tab-separated/.test(m)) return [() => sheets(text, { type: "string", raw: true }), plain];
  if (has("svg")) return [() => el("div", { className: "picture" }, el("img", { src: URL.createObjectURL(new Blob([text], { type: "image/svg+xml" })), alt: info.name })), plain];
  if (has("html", "htm") || m === "text/html") return [() => page(text), plain];
  if (has("json") || m === "application/json") { try { const nice = JSON.stringify(JSON.parse(text), null, 2); return [() => code(nice, "json"), plain]; } catch { /* not valid: as it is */ } }
  return [plain];
}

function fail(text) {
  doc.replaceChildren(el("div", { className: "home" }, el("p", { textContent: text }), el("button", { textContent: "Open in another app", onclick: () => native({ do: "other" }) })));
}

function home() {
  $("name").textContent = "Viewer";
  $("open").hidden = true;
  doc.replaceChildren(el("div", { className: "home" }, el("p", { textContent: "Markdown, PDF, Word, Excel, code, pictures, video." }),
    el("button", { textContent: "Open a file", onclick: () => native({ do: "open" }) }),
    el("ul", {}, ...info.recent.map((r) => el("li", {}, el("button", { textContent: r.name, onclick: () => native({ do: "recent", uri: r.uri }) }))))));
}

$("open").onclick = () => native({ do: "open" });
$("share").onclick = () => native({ do: "share" });
$("search").onclick = () => { $("find").hidden = false; $("q").focus(); };
const seek = (step) => (pdfFind ? pdfFind($("q").value, step) : native({ do: "find", q: $("q").value, step }));
$("q").oninput = () => seek(1);
$("find").onsubmit = (e) => { e.preventDefault(); seek(1); };
$("prev").onclick = () => seek(-1);
$("done").onclick = () => { $("find").hidden = true; $("q").value = ""; CSS.highlights?.clear(); seek(1); };
window.powosViewer?.addEventListener?.("message", (e) => ($("hits").textContent = e.data));
// A link in a document: its own headings scroll, the web opens in the browser, anything else does nothing.
document.addEventListener("click", (e) => {
  const a = e.target.closest?.("a[href]");
  if (!a) return;
  e.preventDefault();
  const to = a.getAttribute("href");
  if (to.startsWith("#")) document.getElementById(decodeURIComponent(to.slice(1)))?.scrollIntoView({ behavior: "smooth" });
  else if (/^(https?|mailto|tel):/i.test(to)) native({ do: "link", url: to });
});

if (!info.name) home();
else {
  $("name").textContent = info.name;
  $("meta").textContent = size(info.size);
  $("share").hidden = false;
  try {
    const [view, source] = await views();
    if (!view) fail(`${ext ? "." + ext : "This"} files can't be shown here.`);
    else {
      doc.replaceChildren(await view());
      $("search").hidden = !!doc.querySelector(":scope > :is(.picture, .media, iframe)");
      if (source) {
        let raw = false;
        $("raw").hidden = false;
        $("raw").textContent = "Source";
        $("raw").onclick = async () => { raw = !raw; doc.replaceChildren(await (raw ? source() : view())); $("raw").textContent = raw ? "View" : "Source"; };
      }
    }
  } catch (e) {
    console.error(e);
    fail("This file is damaged or can't be read.");
  }
}
document.documentElement.dataset.ready = "1";
