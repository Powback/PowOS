/**
 * host.net's binary request body (apps/net.ts; ShellNet.kt / the desktop's net.cpp decode "bodyBase64"): runs in home's
 * page, gate.mjs's net-binary case, against a stand-in host on the native port. Every byte value (0x00..0xff, so
 * 0x80 and up, which a UTF-8 string body mangled - PowCut's 16-bit WAV) round-trips byte-exact from a Uint8Array, an
 * ArrayBuffer and a Blob; a string body is unchanged; over MAX_BINARY_BODY is refused saying so; a host without
 * binary bodies (an older APK: "no such op: caps") refuses it with a clear message, nothing sent.
 */

/** A stand-in host: answers "caps" ([binary]: as a new one does, else as an older one), echoes a fetch's body. */
async function standIn(binary) {
  const N = await importShim("./apps/native.ts");
  const was = N.native.value;
  const fetches = [];
  const ch = new MessageChannel();
  const say = (m) => { for (const f of N.fromNative) f(`n.res ${JSON.stringify(m)}`); };
  ch.port2.onmessage = (e) => {
    const t = String(e.data);
    if (!t.startsWith("n.req ")) return;
    const r = JSON.parse(t.slice(6));
    if (r.op === "caps") return say(binary ? { id: r.id, bodyBase64: true, maxBody: 4 << 20 } : { id: r.id, error: "no such op: caps" });
    if (r.op !== "fetch") return say({ id: r.id, error: `no such op: ${r.op}` });
    fetches.push(r);
    // what the host would write on the wire: the decoded bytes (hex) or the string's UTF-8 bytes (hex)
    const bytes = "bodyBase64" in r ? Uint8Array.from(atob(r.bodyBase64), (c) => c.charCodeAt(0)) : new TextEncoder().encode(r.body ?? "");
    say({ id: r.id, status: 200, body: [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("") });
  };
  N.native.value = ch.port1;
  return { fetches, done: () => { N.native.value = was; ch.port1.close(); } };
}

const hex = (b) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
const post = (net, body) => net.fetch("local.powcut", "http://stt.pow/x", { method: "POST", body });
const failed = (p) => p.then(() => null, (e) => e);

/** A new host: every kind of binary body byte-exact, a string body unchanged, over the limit refused unsent. */
async function onNewHost(net, max, all, fails) {
  const host = await standIn(true);
  try {
    for (const [what, body, want] of [["Uint8Array", all, all], ["ArrayBuffer", all.buffer.slice(0), all], ["Blob", new Blob([all]), all], ["view's slice", new Uint8Array(all.buffer, 128, 256), all.subarray(128, 384)]]) {
      const r = await post(net, body);
      if (r.body !== hex(want)) fails.push(`a ${what} body arrived as ${r.body.length / 2} bytes, not the ${want.length} sent byte-exact`);
    }
    const s = await post(net, "Küche");
    if (s.body !== hex(new TextEncoder().encode("Küche")) || "bodyBase64" in host.fetches.at(-1)) fails.push(`a string body changed: ${JSON.stringify(host.fetches.at(-1))}`);
    const n = host.fetches.length;
    const big = await failed(post(net, new Uint8Array(max + 1)));
    if (!/too big/.test(big?.message)) fails.push(`a body over ${max} bytes wasn't refused saying so (${big?.message})`);
    if (host.fetches.length !== n) fails.push("a body over the limit was still sent");
  } finally {
    host.done();
  }
}

/** An older host (no "caps"): a binary body refused with a clear message, nothing sent. */
async function onOldHost(net, all, fails) {
  const old = await standIn(false);
  try {
    const e = await failed(post(net, all));
    if (!/update the PowOS app/.test(e?.message)) fails.push(`an older host took a binary body silently (${e?.message ?? "no error"})`);
    if (old.fetches.length) fails.push("an older host was sent a binary body it would drop");
  } finally {
    old.done();
  }
}

export async function netBinary() {
  const { net, MAX_BINARY_BODY } = await importShim("./apps/net.ts");
  const fails = [];
  const all = new Uint8Array(512).map((_, i) => i & 0xff);
  await onNewHost(net, MAX_BINARY_BODY, all, fails);
  await onOldHost(net, all, fails);
  return { fails };
}
