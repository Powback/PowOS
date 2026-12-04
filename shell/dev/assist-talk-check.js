/**
 * The side button's assistant talking (assistvoice.tsx, docs/VOICE.md Phase 1), against the mock VoiceAgent
 * (bridge.ts window.__voiceMock). Runs in the page (gate.mjs "assist-talk-*", index.html?mode=assist):
 * - summoned, it starts a converse session with the Local brain (provider vllm), the store's voice settings with it;
 * - one bubble for the turn: the live partial transcript, then the reply as it's written; the state pill goes
 *   listening -> thinking -> speaking -> listening;
 * - the finished turn lands in the PowOS AI conversation (ai.record) and the chat shows it;
 * - barge-in: a tap on the bubble while it speaks sends barge_in and it listens at once; the user talking over it
 *   (the server's interrupt) does the same;
 * - a dictation starting mid-reply (the mic has one user) doesn't cut the reply: the session stays open, the reply
 *   plays out and lands in the conversation, then the session closes (12-04: the socket closed mid-reply, the reply and
 *   its phone tool's result lost); a summoning mid-reply keeps the same conversation;
 * - typing takes over: the session stops, the field works as before.
 */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const q = (sel) => document.querySelector(sel);
const pill = () => q(".assist-talk-pill")?.textContent ?? "";

async function until(what, f, fails, ms = 3000) {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(20)) if (f()) return true;
  fails.push(`timed out waiting for ${what} (pill "${pill()}", heard "${q(".assist-talk-heard")?.textContent ?? ""}")`);
  return false;
}

/** A summoning: the turn's whole course, then it lands in the chat. */
async function turn(mock, S, fails) {
  const starts = mock.starts;
  window.__mockEvents.emit("assist.reset");
  if (!(await until("the converse session", () => mock.starts > starts && mock.open, fails))) return;
  if (mock.mode !== "converse") fails.push(`started ${mock.mode}, not converse`);
  if (mock.settings?.provider !== "vllm") fails.push(`brain ${JSON.stringify(mock.settings)}, not the Local one (vllm)`);
  await until("the listening pill", () => pill() === "listening", fails);
  // A partial: the words as they're said, before the final sentence.
  await until("a live partial transcript", () => /^what is the/.test(q(".assist-talk-heard")?.textContent ?? ""), fails);
  await until("the thinking pill", () => pill() === "thinking" || pill() === "speaking", fails);
  await until("the reply streaming in the bubble", () => /Sunny/.test(q(".assist-talk-reply")?.textContent ?? ""), fails);
  await until("the speaking pill", () => pill() === "speaking", fails);
  if (document.querySelectorAll(".assist-talk").length !== 1) fails.push("not one bubble for the turn");
  await until("listening again after the reply", () => pill() === "listening", fails, 4000);
  const items = S.chat.value.items;
  const u = items.findLast((i) => i.kind === "user");
  const a = items.findLast((i) => i.kind === "assistant");
  if (u?.text !== "What is the weather tomorrow?") fails.push(`the conversation's user turn: ${JSON.stringify(u)}`);
  if (a?.text !== "Sunny, around eighteen degrees.") fails.push(`the conversation's reply: ${JSON.stringify(a)}`);
  await until("the chat showing the turn", () => q(".assist-panel .ai-page-chat"), fails);
}

/** Barge-in: a summoning, then [stop] while it speaks - it listens again at once. */
async function bargeIn(mock, stop, name, fails) {
  window.__mockEvents.emit("assist.reset");
  if (!(await until(`${name}: speaking`, () => pill() === "speaking", fails))) return;
  stop();
  await sleep(30);
  if (pill() !== "listening") fails.push(`${name}: the pill says "${pill()}" right after, not listening`);
}

/** A dictation starts while the reply is under way: the reply still plays out and lands, then the session closes. */
async function dictationMidReply(mock, S, fails) {
  const D = await importShim("./ui/dictation.ts");
  window.__mockEvents.emit("assist.reset");
  if (!(await until("mid-reply: thinking", () => pill() === "thinking" || pill() === "speaking", fails))) return;
  const starts = mock.starts;
  // Summoned again mid-reply: the same conversation goes on.
  window.__mockEvents.emit("assist.reset");
  await sleep(30);
  if (mock.starts !== starts || !mock.open) fails.push(`mid-reply: a summoning started a new session (starts ${starts} -> ${mock.starts}, open ${mock.open})`);
  const was = D.speech.value;
  D.speech.value = { ...was, listening: true };
  await sleep(30);
  if (mock.stops.at(-1) !== "a dictation started") fails.push(`mid-reply: stopped for ${JSON.stringify(mock.stops.at(-1))}, not the dictation`);
  if (!mock.open) fails.push("mid-reply: the dictation closed the session before the reply played");
  if (!(await until("mid-reply: the reply still playing", () => pill() === "speaking", fails))) return void (D.speech.value = was);
  await until("mid-reply: the session closed once the reply played", () => !mock.open && !q(".assist-talk"), fails, 4000);
  D.speech.value = was;
  const a = S.chat.value.items.findLast((i) => i.kind === "assistant");
  if (a?.text !== "Sunny, around eighteen degrees.") fails.push(`mid-reply: the reply that landed: ${JSON.stringify(a)}`);
}

export async function assistTalk() {
  const fails = [];
  const S = await importShim("./state.ts");
  const V = await importShim("./ui/assistvoice.tsx");
  V.talkMode.value = "on";
  const mock = window.__voiceMock;
  await turn(mock, S, fails);
  if (fails.length) return fails;
  const sent = mock.sent.length;
  await bargeIn(mock, () => q(".assist-talk").click(), "tap", fails);
  if (!mock.sent.slice(sent).some((m) => m?.type === "barge_in")) fails.push("tap: no barge_in sent to the server");
  await bargeIn(mock, () => mock.interrupt(), "speaking over it", fails);
  // Typing takes over: the session ends, the field takes the text.
  const f = q(".assist-ask textarea");
  f.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
  await sleep(50);
  if (mock.open) fails.push("typing: the voice session still open");
  if (q(".assist-talk")) fails.push("typing: the talk bubble still shown");
  f.value = "and the day after?";
  f.dispatchEvent(new Event("input", { bubbles: true }));
  if (f.value !== "and the day after?") fails.push("typing: the field didn't take the text");
  await dictationMidReply(mock, S, fails);
  return fails;
}
