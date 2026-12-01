/**
 * The side button's assistant talks (docs/VOICE.md Phase 1: "Assistant overlay uses converse with the Local brain"):
 * summoned, it opens a VoiceSession converse (powos.voice, ui/VoiceSession.kt) on VoiceAgent with the Local brain
 * (provider "vllm") and Settings > voice's values (the store's "voice"; listener cues = its backchannel). On screen: one
 * bubble per turn - what's heard as it's said, then the reply as it's written - and a state pill (listening / thinking
 * / speaking). Barge-in: talking over the reply stops it (VoiceAgent), and so does a tap on the bubble or the pill.
 * Each finished turn lands in the PowOS AI conversation (ai.record), so it can be read and continued by typing there.
 * The host without a voice server (unavailable / unconfigured): the caller falls back to dictation.
 */
import { effect, signal } from "@preact/signals";
import { powos } from "../bridge.ts";
import { stored, type VoicePrefs } from "../state.ts";
import { speech } from "./dictation.ts";
import type { VoiceSettings } from "../types.ts";

/** Talk back when summoned ("on", the default) or only dictate into the field ("off"). */
export const talkMode = stored("assist.talk", "on");

export type TalkPhase = "off" | "listening" | "processing" | "speaking";
/** The turn under way: its phase, what's heard so far, the reply so far. */
export const talk = signal<{ phase: TalkPhase; heard: string; reply: string }>({ phase: "off", heard: "", reply: "" });

/** A turn landed in the conversation since the panel opened: its chat shows (assist.tsx clears it on a summoning). */
export const talked = signal(false);

/** The last final transcript, kept until its turn is recorded (a turn = heard + its reply, or heard alone). */
let said = "";

/** The reply was stopped (a tap, or talked over): its late tokens don't refill the bubble until the next turn's words. */
let barged = false;

const set = (next: Partial<typeof talk.value>) => (talk.value = { ...talk.value, ...next });

/** The turn ended (its reply spoken, interrupted, or the session over): into the PowOS AI conversation, once. */
function record() {
  const user = said.trim();
  const reply = talk.value.reply.trim();
  said = "";
  if (!user) return;
  talked.value = true;
  void powos.ai.record?.(user, reply).catch(() => {});
}

/**
 * The assistant's brain from Settings > voice (the store's "voice": state.ts voicePrefs, brains.assistant): Local unless
 * the user picked another. The host adds the rest of Settings > voice itself (ShellBridge voiceSettings).
 */
async function settings(): Promise<VoiceSettings> {
  const own = await powos.store.get<VoicePrefs>("voice").catch(() => null);
  const brain = own?.brains?.assistant;
  return brain?.provider ? { provider: brain.provider, model: brain.model } : { provider: "vllm" };
}

/** Starts talking. False: no voice server here (the caller dictates instead). */
export async function startTalk(): Promise<boolean> {
  said = "";
  barged = false;
  set({ phase: "listening", heard: "", reply: "" });
  const r = await powos.voice.start("converse", await settings()).catch(() => "unavailable" as const);
  if (r === "started") return true;
  set({ phase: "off" });
  return false;
}

/** Stops talking (typing took over, the panel went away): the turn so far still lands in the conversation. */
export function stopTalk() {
  if (talk.value.phase === "off") return;
  record();
  set({ phase: "off", heard: "", reply: "" });
  void powos.voice.stop().catch(() => {});
}

/** A tap on the reply: it stops at once (barge_in silences it on the phone too), and it listens again. */
export function bargeIn() {
  if (talk.value.phase !== "speaking" && talk.value.phase !== "processing") return;
  record();
  barged = true;
  set({ phase: "listening", reply: "" });
  void powos.voice.send({ type: "barge_in" }).catch(() => {});
}

powos.on("voice.transcript", (t: { text: string; final: boolean }) => {
  if (talk.value.phase === "off") return;
  // A new turn heard: the last one (if its reply never finished) lands first, then this one's bubble starts fresh.
  if (said && !t.final) record(), set({ reply: "" });
  barged = false;
  set({ heard: t.text });
  if (t.final) said = t.text;
});
powos.on("voice.token", (t: { token: string }) => {
  if (talk.value.phase !== "off" && !barged) set({ reply: talk.value.reply + t.token });
});
powos.on("voice.state", (s: { phase: string; mode: string }) => {
  if (s.mode !== "converse" || talk.value.phase === "off") return;
  const phase = s.phase === "idle" ? "listening" : (s.phase as TalkPhase);
  // Back to listening after a reply: that turn is done.
  if (phase === "listening" && talk.value.phase !== "listening") record();
  set({ phase });
});
powos.on("voice.interrupt", () => {
  if (talk.value.phase === "off") return;
  record();
  barged = true;
  set({ phase: "listening", reply: "" });
});
powos.on("voice.end", () => {
  if (talk.value.phase === "off") return;
  record();
  set({ phase: "off" });
});

// The mic has one user: a dictation starting (the mic tapped or held) ends the talking, its turn so far kept.
effect(() => void (speech.value.listening && talk.peek().phase !== "off" && stopTalk()));

const PILL: Record<TalkPhase, string> = { off: "", listening: "listening", processing: "thinking", speaking: "speaking" };

/** The turn under way as one bubble (heard, then the reply) and the state pill; a tap stops the reply. */
export function TalkTurn() {
  const t = talk.value;
  if (t.phase === "off") return null;
  return (
    <div class={`assist-talk ${t.phase}`} onClick={bargeIn}>
      <span class={`assist-talk-pill ${t.phase}`} role="status">
        {PILL[t.phase]}
      </span>
      {t.heard && <p class="assist-talk-heard">{t.heard}</p>}
      {t.reply && <p class="assist-talk-reply">{t.reply}</p>}
    </div>
  );
}
