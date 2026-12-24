/**
 * The shell's modules compiled ahead: node dev/compile.mjs <shell dir> <out dir> writes <out>/<path>.js for each
 * .ts/.tsx the phone gets. Every page start compiled all ~213 of them in the page, on a cold phone six pages at once
 * (home took over 20 s to start, 12-23). Each begins with its source's CRC-32 (on the code's first line, so line
 * numbers hold): ShellHost serves it only for exactly that source (ShellCompiled.kt), so a file changed on the phone
 * is still compiled in the page - no build step between an edit and the screen.
 *
 * And packs: everything a page's entry imports, in one file (pack-app.txt, pack-chrome.txt). The host answers a page's
 * requests one by one, and seven pages starting together asked for ~1,000 modules: 20-26 s (12-24). A pack is one JSON
 * line, [[path, source crc32, bytes], ...], then each module's code in that order (ShellPack.kt, index.html's loader).
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { pathToFileURL } from "node:url";

const [src, out] = process.argv.slice(2).map((p) => path.resolve(p));
if (!src || !out) {
  console.error("usage: compile.mjs <shell dir> <out dir>");
  process.exit(2);
}
const from = (f) => import(pathToFileURL(path.join(src, f)).href);
const { transform } = await from("vendor/sucrase.js");
const { compileOptions } = await from("compile-options.js");
const SKIP = new Set(["dev", "node_modules", "js-built"]);

function* sources(dir) {
  for (const e of fs.readdirSync(path.join(src, dir), { withFileTypes: true })) {
    const f = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (!SKIP.has(f)) yield* sources(f);
    } else if (/\.tsx?$/.test(e.name) && !e.name.endsWith(".d.ts")) yield f;
  }
}

fs.rmSync(out, { recursive: true, force: true });
let n = 0;
const crc = (bytes) => zlib.crc32(bytes).toString(16).padStart(8, "0");
/** @type {Map<string, { crc: string, code: string }>} */
const made = new Map();
for (const f of sources("")) {
  const bytes = fs.readFileSync(path.join(src, f));
  const { code } = transform(bytes.toString("utf8"), compileOptions(f));
  const to = path.join(out, `${f}.js`);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.writeFileSync(to, `/*crc32:${crc(bytes)}*/${code}`);
  made.set(f, { crc: crc(bytes), code });
  n++;
}

// What the entries import, statically (a module loaded later is asked for by itself; one missed here too).
const libs = JSON.parse(fs.readFileSync(path.join(src, "index.html"), "utf8").match(/<script type="importmap-shim">([^]*?)<\/script>/)[1]).imports;
const IMPORT = /^[ \t]*(?:import|export)\b(?:[^"';]*?\bfrom)?\s*["']([^"']+)["']/gm;
function moduleAt(f) {
  if (made.has(f)) return made.get(f);
  const file = path.join(src, f);
  if (!/\.m?js$/.test(f) || !fs.existsSync(file)) return null;
  const bytes = fs.readFileSync(file);
  made.set(f, { crc: crc(bytes), code: bytes.toString("utf8") });
  return made.get(f);
}
/** The modules [f] imports that a pack can hold. */
function importsOf(f) {
  return [...moduleAt(f).code.matchAll(IMPORT)]
    .map(([, to]) => (libs[to] ? path.normalize(libs[to]) : to.startsWith(".") ? path.join(path.dirname(f), to) : null))
    .filter((dep) => dep && moduleAt(dep));
}
for (const [name, entries] of Object.entries({ app: ["entry.ts", "app.tsx"], chrome: ["entry.ts", "chrome.tsx"] })) {
  const files = new Set(entries);
  for (const f of files) importsOf(f).forEach((dep) => files.add(dep));
  const parts = [...files].map((f) => [f, made.get(f).crc, Buffer.from(made.get(f).code)]);
  const index = JSON.stringify(parts.map(([f, c, code]) => [f, c, code.length]));
  fs.writeFileSync(path.join(out, `pack-${name}.txt`), Buffer.concat([Buffer.from(`${index}\n`), ...parts.map((p) => p[2])]));
  console.log(`compile: pack-${name}: ${files.size} modules`);
}
console.log(`compile: ${n} shell modules in ${out}`);
