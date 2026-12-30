// What the PC host actually answers. Node 22+, no browser, no device, no compositor - it reads two files.
//
//   node --test shell/dev/desktop-bridge-check.mjs      the check (test/tier1/test-desktop-bridge.sh runs it)
//   node shell/dev/desktop-bridge-check.mjs --update    rewrite dev/desktop-bridge.json from the sources
//   node shell/dev/desktop-bridge-check.mjs --report    the implemented / stub / unsupported table, as markdown
//
// The page can send ~310 wire methods (every call("x.y") in bridge.ts); sources/powos-shell/src/
// bridge.cpp's Bridge::dispatch answers some of them and throws Unsupported("unsupported: x.y") for the rest, which
// is what a dark surface on the desktop looks like from the page. That list was rediscovered by hand twice (the
// 2026-12-30 baseline probed it over DevTools); dev/desktop-bridge.json is it written down, and this check fails
// when bridge.cpp and the ledger drift apart in either direction. Measured against the real host on 12-30: the
// source parse below and a live probe of the running binary agreed on all 60 methods, so reading the file is enough
// - no instance has to be started to know this.
//
// If shell/hosts/unsupported.ts ever lands (the gate's desktop-shaped host mock), its DESKTOP_METHODS is checked
// against the same list here, so the mock can never drift from the C++ host either.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const DEV = path.dirname(fileURLToPath(import.meta.url));
const SHELL = path.join(DEV, "..");
const ROOT = path.join(SHELL, "..");
const CPP = path.join(ROOT, "sources/powos-shell/src/bridge.cpp");
const LEDGER = path.join(DEV, "desktop-bridge.json");

/** The body of the first brace-balanced block after [from] in [src]. */
function block(src, from) {
  const open = src.indexOf("{", from);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}" && --depth === 0) return src.slice(open, i);
  }
  throw new Error("unbalanced braces");
}

/** Every wire method the page can send: the call("x.y") sites in bridge.ts (native() and the helpers it calls). */
export function pageMethods() {
  const src = fs.readFileSync(path.join(SHELL, "bridge.ts"), "utf8");
  const out = new Set();
  for (const m of src.matchAll(/call(?:<[^()]*?>)?\(\s*"([a-zA-Z]+\.[a-zA-Z]+)"/g)) out.add(m[1]);
  return [...out].sort();
}

/** Every method the C++ host answers: the `method == QLatin1String("x.y")` branches of Bridge::dispatch. */
export function hostMethods() {
  const src = fs.readFileSync(CPP, "utf8");
  const body = block(src, src.indexOf("QJsonValue Bridge::dispatch"));
  const out = new Set();
  for (const m of body.matchAll(/method == QLatin1String\("([^"]+)"\)/g)) out.add(m[1]);
  return [...out].sort();
}

const ledger = JSON.parse(fs.readFileSync(LEDGER, "utf8"));
const have = fs.existsSync(CPP);
const area = (m) => m.split(".")[0];
const diff = (a, b) => a.filter((x) => !b.includes(x));

if (process.argv.includes("--update")) {
  ledger.implemented = hostMethods();
  ledger.gaps = Object.fromEntries(
    Object.entries(ledger.gaps).filter(([a]) => pageMethods().some((m) => area(m) === a && !ledger.implemented.includes(m))),
  );
  fs.writeFileSync(LEDGER, `${JSON.stringify(ledger, null, 1)}\n`);
  console.log(`desktop-bridge.json: ${ledger.implemented.length} implemented, ${Object.keys(ledger.gaps).length} gap areas`);
} else if (process.argv.includes("--report")) {
  const page = pageMethods();
  const gaps = diff(page, ledger.implemented);
  console.log("| area | implemented | stub | unsupported | what the gap costs the desktop |");
  console.log("|---|---|---|---|---|");
  for (const a of [...new Set(page.map(area))].sort()) {
    const mine = page.filter((m) => area(m) === a);
    const yes = mine.filter((m) => ledger.implemented.includes(m) && !ledger.stub[m]);
    const stub = mine.filter((m) => ledger.stub[m]);
    const no = mine.filter((m) => gaps.includes(m));
    console.log(`| ${a} | ${yes.join(" ") || "-"} | ${stub.join(" ") || "-"} | ${no.join(" ") || "-"} | ${ledger.gaps[a] ?? "nothing: the whole area is answered."} |`);
  }
}

test("every method bridge.cpp answers is written down in dev/desktop-bridge.json", { skip: have ? false : "no sources/powos-shell/src/bridge.cpp in this checkout" }, () => {
  const host = hostMethods();
  assert.deepEqual(diff(host, ledger.implemented), [], "in bridge.cpp, missing from desktop-bridge.json's implemented list - run: node shell/dev/desktop-bridge-check.mjs --update");
  assert.deepEqual(diff(ledger.implemented, host), [], "in desktop-bridge.json's implemented list, gone from bridge.cpp - run: node shell/dev/desktop-bridge-check.mjs --update");
});

test("the host answers nothing the page cannot ask for", { skip: have ? false : "no bridge.cpp" }, () => {
  const page = pageMethods();
  assert.deepEqual(diff(hostMethods(), page), [], "answered by bridge.cpp and sent by no call() in bridge.ts - a typo on one side");
});

test("a stub is a method the host answers", () => {
  assert.deepEqual(diff(Object.keys(ledger.stub), ledger.implemented), [], "listed as a stub and not implemented at all");
});

test("every area the host leaves unsupported says what that costs", () => {
  const page = pageMethods();
  const dark = [...new Set(diff(page, ledger.implemented).map(area))].sort();
  assert.deepEqual(diff(dark, Object.keys(ledger.gaps)), [], "unsupported on the desktop with no line in desktop-bridge.json's gaps - add one saying what the desktop loses, then: node shell/dev/desktop-bridge-check.mjs --update");
  assert.deepEqual(diff(Object.keys(ledger.gaps), dark), [], "a gap note for an area that is fully implemented now - delete the line");
});

test("the gate's host mock, when there is one, matches the C++ host", { skip: fs.existsSync(path.join(SHELL, "hosts/unsupported.ts")) ? false : "hosts/unsupported.ts has not landed yet" }, () => {
  const src = fs.readFileSync(path.join(SHELL, "hosts/unsupported.ts"), "utf8");
  const mock = [...block(src, src.indexOf("DESKTOP_METHODS")).matchAll(/"([a-zA-Z]+\.[a-zA-Z]+)"/g)].map((m) => m[1]).sort();
  assert.deepEqual(diff(mock, ledger.implemented), [], "in DESKTOP_METHODS, not in bridge.cpp");
  assert.deepEqual(diff(ledger.implemented, mock), [], "in bridge.cpp, not in DESKTOP_METHODS");
});
