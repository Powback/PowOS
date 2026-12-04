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

/**
 * Sessions this page started whose "voice.end" hasn't come yet. Each ends once, the older first (a start ends the one
 * before it), so an end while a newer one is open is the older's - it must not end the talk under way (a summoning's
 * stop + start used to get the stopped session's late end and go "off" over the new one).
 */
let open = 0;

/**
 * Stopped while its reply was under way (a dictation took the mic, typing, the panel went away): the host plays the
 * reply out and answers its phone tool before closing (VoiceSession.stop) - closing at once lost both (12-04). The
 * bubble stays meanwhile; the turn lands when it ends.
 */
let winding = false;

/** Summoned while winding down: a new talk starts once that reply has played. */
let talkAfter = false;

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
  // A reply still playing out after a stop: its turn lands now (the new session replaces it).
  if (winding) record();
  winding = talkAfter = false;
  said = "";
  barged = false;
  set({ phase: "listening", heard: "", reply: "" });
  open++;
  const r = await powos.voice.start("converse", await settings()).catch(() => "unavailable" as const);
  if (r === "started") return true;
  open--;
  set({ phase: "off" });
  return false;
}

/** The reply under way (thinking or speaking) and not stopped: a summoning lets it go on. */
export const replying = () => !winding && (talk.value.phase === "processing" || talk.value.phase === "speaking");

/**
 * Summoned again while talking: a reply under way goes on (then it listens, the same conversation); one winding down
 * after a stop gets a new talk once it has played. False: nothing under way - the caller starts afresh.
 */
export function summonTalk(): boolean {
  if (replying()) return (console.info("talk: summoned mid-reply, the conversation goes on"), true);
  if (!winding) return false;
  console.info("talk: summoned while a stopped reply plays out, a new talk after it");
  talkAfter = true;
  return true;
}

/**
 * Stops talking ([why]: logged by the host, logcat "voice"): the turn so far lands in the conversation. Mid-reply the
 * reply still plays and its tools are answered first (the bubble stays until it has); otherwise it ends now.
 */
export function stopTalk(why: string) {
  if (talk.value.phase === "off" || winding) return;
  void powos.voice.stop(why).catch(() => {});
  if (talk.value.phase === "processing" || talk.value.phase === "speaking") {
    console.info(`talk: stopped mid-reply (${why}), the reply plays out`);
    winding = true;
    return;
  }
  record();
  set({ phase: "off", heard: "", reply: "" });
}

/** The talk is over (its session ended, or a stopped reply has played): the turn lands; a summoning meanwhile talks again. */
function over() {
  const again = talkAfter;
  winding = talkAfter = false;
  record();
  set({ phase: "off" });
  if (again) void startTalk();
}

/** A tap on the reply: it stops at once (barge_in silences it on the phone too), and it listens again. */
export function bargeIn() {
  if (talk.value.phase !== "speaking" && talk.value.phase !== "processing") return;
  if (winding) return void powos.voice.send({ type: "barge_in" }).catch(() => {});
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
  // Back to listening after a reply: that turn is done - and a stopped talk with it (the host closes it now).
  if (phase === "listening" && talk.value.phase !== "listening") {
    if (winding) return over();
    record();
  }
  set({ phase });
});
powos.on("voice.interrupt", () => {
  if (talk.value.phase === "off") return;
  record();
  barged = true;
  set({ phase: "listening", reply: "" });
});
powos.on("voice.end", () => {
  open = Math.max(0, open - 1);
  // An older session's end (stopped, then replaced): the talk under way goes on.
  if (open > 0 || talk.value.phase === "off") return;
  over();
});

// The mic has one user: a dictation starting (the mic tapped or held) stops the talking - a reply under way still
// plays out and its phone tool is answered (12-04: this closed the conversation mid-reply, the tool result lost).
effect(() => void (speech.value.listening && talk.peek().phase !== "off" && stopTalk("a dictation started")));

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
