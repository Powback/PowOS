/**
 * Settings > style > glass (the user 12-01: "let me toggle blur method in the settings"; ui/screens.tsx GlassOption,
 * ui/nativeglass.ts glassMethod): runs in home's page, gate.mjs's glass-method case. With the live glass's stand-in (a
 * port, "b.state 1", "b.backdrop live" - what the phone's host says), each pick must send the host's own mode at once:
 * lens "b.lens <dpr> 1 ...", lens (sharp) "... 2 ...", live blur "... 0 ...", simple the CSS glass (no glass-native,
 * "b.r 1 0"); a host refusal puts the old pick back with why. glassReloaded: after a reload the page starts in the
 * stored method and the host's hello ("b.method <m>") brings the same b.lens.
 */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The live glass's stand-in; returns what the page sends the host from now on. */
async function liveGlass() {
  const N = await window.__gw.mod("./apps/native.ts");
  const sent = [];
  const ch = new MessageChannel();
  ch.port2.onmessage = (e) => sent.push(String(e.data));
  N.native.value = ch.port1;
  for (const f of N.fromNative) f("b.state 1");
  for (const f of N.fromNative) f("b.backdrop live");
  await window.__gw.frames(2);
  return { sent, host: (text) => { for (const f of N.fromNative) f(text); } };
}

/** The lens code in the last "b.lens" sent after [from], or null. */
const lastLens = (sent, from) => {
  const l = sent.slice(from).filter((t) => t.startsWith("b.lens ")).pop();
  return l ? Number(l.split(" ")[2]) : null;
};

const chip = (m) => document.querySelector(`[data-setting="glass"] [data-glass="${m}"]`);
const note = () => document.querySelector('[data-setting="glass"] .scr-glass-note')?.textContent ?? "";
const nativeOn = () => document.documentElement.classList.contains("glass-native");
/** The port's messages arrive as tasks: a few frames for what a pick sent to come in. */
const settle = () => window.__gw.frames(3);

/** Clicks [m]'s chip; whether it applied at once (before any answer) and what was sent by the next frames. */
async function pick(G, glass, m) {
  await settle();
  const from = glass.sent.length;
  chip(m).click();
  const atOnce = G.glassMethod.value === m;
  await settle();
  return { atOnce, sent: glass.sent.slice(from) };
}

/** Lens, lens (sharp), uv map, live blur: the host's lens codes 1, 2, 3, 0, each chip shown picked with its line. */
async function lensPicks(G, glass, fails) {
  for (const [m, code] of [["lens", 1], ["lens-sharp", 2], ["uvmap", 3], ["live", 0]]) {
    const { atOnce, sent } = await pick(G, glass, m);
    if (!atOnce) fails.push(`${m}: the pick didn't apply at once (method ${G.glassMethod.value})`);
    if (lastLens(sent, 0) !== code) fails.push(`${m}: sent b.lens ${lastLens(sent, 0) ?? "(none)"}, want ${code} (${sent.join(" | ")})`);
    if (!chip(m)?.classList.contains("on") || !note()) fails.push(`${m}: its chip isn't shown picked with a line`);
  }
}

/** Simple: the CSS glass, the regions cleared; lens after it: the native glass back, b.lens 1. */
async function simpleAndBack(G, glass, fails) {
  const simple = await pick(G, glass, "simple");
  if (nativeOn()) fails.push("simple: the page still has the native glass (html.glass-native)");
  if (!simple.sent.includes("b.r 1 0")) fails.push(`simple: the regions weren't cleared (b.r 1 0): ${simple.sent.join(" | ")}`);
  const lens = await pick(G, glass, "lens");
  if (!nativeOn()) fails.push("lens after simple: the native glass didn't come back");
  if (lastLens(lens.sent, 0) !== 1) fails.push(`lens after simple: sent b.lens ${lastLens(lens.sent, 0)}, want 1`);
}

/** A host refusal: the old pick back, with why. Then the host's word wins (another page or style.toml changed it). */
async function refusalAndHost(G, glass, fails) {
  window.__glassRefuse = true;
  chip("lens-sharp").click();
  await sleep(300);
  window.__glassRefuse = false;
  if (G.glassMethod.value !== "lens") fails.push(`refused: the method is ${G.glassMethod.value}, not back to lens`);
  if (!/couldn't/i.test(note())) fails.push(`refused: no reason shown (note "${note()}")`);
  await settle();
  const from = glass.sent.length;
  glass.host("b.method lens-sharp");
  await settle();
  if (G.glassMethod.value !== "lens-sharp" || lastLens(glass.sent, from) !== 2) fails.push(`host b.method lens-sharp: method ${G.glassMethod.value}, b.lens ${lastLens(glass.sent, from)}`);
}

export async function glassMethodSwitch() {
  const fails = [];
  const G = await window.__gw.mod("./ui/nativeglass.ts");
  const Sc = await window.__gw.mod("./screens.ts");
  const glass = await liveGlass();
  if (G.glassMethod.value !== "live") fails.push(`default: the glass method is ${G.glassMethod.value}, not live`);
  if (!nativeOn()) fails.push("the live glass stand-in didn't turn the native glass on");
  Sc.openScreen("style");
  await window.__gw.settled(() => chip("lens"));
  if (!chip("lens")) return { fails: [...fails, "Settings > style has no glass choice (data-setting=glass, data-glass=lens)"] };
  await lensPicks(G, glass, fails);
  await simpleAndBack(G, glass, fails);
  await refusalAndHost(G, glass, fails);
  return { fails, state: G.debug.state };
}

/** After a reload: the stored [want] from the first paint, and the host's hello bringing the same lens. */
export async function glassReloaded(want, code) {
  const fails = [];
  const G = await window.__gw.mod("./ui/nativeglass.ts");
  if (G.glassMethod.value !== want) fails.push(`reload: the page starts with ${G.glassMethod.value}, not the stored ${want}`);
  const { sent, host } = await liveGlass();
  host(`b.method ${want}`);
  await settle();
  const got = lastLens(sent, 0);
  if (got !== code) fails.push(`reload: sent b.lens ${got ?? "(none)"}, want ${code}`);
  if (G.debug.state.method !== want) fails.push(`reload: __glass.live.state.method ${G.debug.state.method}`);
  return { fails };
}
