/**
 * The shell's modules compiled ahead: node dev/compile.mjs <shell dir> <out dir> writes <out>/<path>.js for each
 * .ts/.tsx the phone gets. Every page start compiled all ~213 of them in the page, on a cold phone six pages at once
 * (home took over 20 s to start, 12-23). Each begins with its source's CRC-32 (on the code's first line, so line
 * numbers hold): ShellHost serves it only for exactly that source (ShellCompiled.kt), so a file changed on the phone
 * is still compiled in the page - no build step between an edit and the screen.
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
for (const f of sources("")) {
  const bytes = fs.readFileSync(path.join(src, f));
  const { code } = transform(bytes.toString("utf8"), compileOptions(f));
  const to = path.join(out, `${f}.js`);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.writeFileSync(to, `/*crc32:${zlib.crc32(bytes).toString(16).padStart(8, "0")}*/${code}`);
  n++;
}
console.log(`compile: ${n} shell modules in ${out}`);
