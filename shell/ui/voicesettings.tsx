/**
 * Settings > voice (docs/VOICE.md "Everything is a setting"; the owner 12-01: "it should all be configurable"): each
 * row of that table, stored in state.ts voicePrefs / speechEngine. The voice client (VoiceSession.kt) reads them on every
 * session start, so a change applies from the next turn. The choices - brains, voices - are VoiceAgent's own
 * (/llm-providers, /models, /voices through powos.voice.catalog); a voice's preview plays its /tts-preview sample.
 */
import { useEffect, useState } from "preact/hooks";
import { powos } from "../bridge.ts";
import { setVoicePrefs, speechEngine, voicePrefs, type VoicePrefs, type VoiceSurface } from "../state.ts";
import type { VoiceCatalog } from "../types.ts";
import { Action, Frame, Option, Section, Segmented } from "./scrkit.tsx";

const SURFACES: [VoiceSurface, string][] = [
  ["voice", "voice mode"],
  ["assistant", "assistant"],
  ["search", "search and commands"],
  ["keyboard", "keyboard reply"],
  ["apps", "apps"],
];
const SPEEDS = [0.8, 1, 1.2, 1.5];
const END_OF_SPEECH: VoicePrefs["endOfSpeech"][] = ["short", "adaptive", "long"];
const ENGINES: [string, string][] = [
  ["gpu", "GPU (streaming)"],
  ["gpu-http", "GPU (stt.pow)"],
  ["ondevice", "on the phone"],
];
const OFFLINE: [VoicePrefs["offline"], string][] = [
  ["ask", "ask"],
  ["on-device", "use the phone's (shown)"],
  ["error", "say so"],
];

const WAKE_PHRASES: [VoicePrefs["wakePhrase"], string][] = [
  ["hey_jarvis", "Hey Jarvis"],
  ["okay_nabu", "Okay Nabu"],
  ["hey_mycroft", "Hey Mycroft"],
];
const WAKE_WHEN: [VoicePrefs["wakeWhen"], string][] = [
  ["always", "always"],
  ["screen", "screen on"],
  ["charging", "charging"],
];

/** What the wake word's listener measured on this phone (WakeWordService.kt WakeStats, store "wake-stats"). */
interface WakeStats {
  listenMs?: number;
  cpuMs?: number;
  hits?: number;
}

/** Its cost per day of listening, from its own measured CPU time; nothing until it has listened 10 minutes. */
export function wakeCost(s: WakeStats | null): string {
  if (!s?.listenMs || s.listenMs < 600_000) return "cost: measured after 10 minutes of listening";
  const share = (s.cpuMs ?? 0) / s.listenMs;
  const perDay = (share * 24 * 60).toFixed(1);
  return `cost: ${perDay} min of CPU per day of listening (${(share * 100).toFixed(2)}% of a core) · ${s.hits ?? 0} wakes`;
}

/** The wake word's rows: the switch, then (on) its phrase, when it listens and what it costs. */
function WakeRows({ p }: { p: VoicePrefs }) {
  const [stats, setStats] = useState<WakeStats | null>(null);
  useEffect(() => {
    if (p.wakeWord) powos.store.get<WakeStats>("wake-stats").then(setStats, () => setStats(null));
  }, [p.wakeWord]);
  const toggle = <Segmented options={["off", "on"]} picked={p.wakeWord ? 1 : 0} onPick={(i) => setVoicePrefs({ wakeWord: i === 1 })} />;
  if (!p.wakeWord) return <Option label="wake word">{toggle}</Option>;
  return (
    <>
      <Option label="wake word">{toggle}</Option>
      <Option label="phrase">
        <Chips name="phrase" choices={WAKE_PHRASES} picked={p.wakePhrase} onPick={(v) => setVoicePrefs({ wakePhrase: v })} />
      </Option>
      <Option label="listens">
        <Chips name="listens" choices={WAKE_WHEN} picked={p.wakeWhen} onPick={(v) => setVoicePrefs({ wakeWhen: v })} />
      </Option>
      <div class="scr-note muted">{`On the phone only: nothing is recorded or sent until it hears the phrase. ${wakeCost(stats)}`}</div>
    </>
  );
}

/** A brain choice: [label, provider, model]; "" = Auto (the server's). */
type Brain = [string, string, string];

/** Auto, then each provider: Local (vllm) as one choice, the others one per model they list. */
function brainChoices(c: VoiceCatalog | null): Brain[] {
  const out: Brain[] = [["auto", "", ""]];
  for (const p of c?.providers ?? []) {
    if (p.id === "vllm") out.push(["local", "vllm", ""]);
    else for (const m of c?.models?.[p.id] ?? []) out.push([m, p.id, m]);
  }
  return out;
}

/** One row's choices as chips (a sideways strip when there are many). */
function Chips<T extends string | number>({ name, choices, picked, onPick }: { name: string; choices: [T, string][]; picked: T; onPick: (v: T) => void }) {
  return (
    <span class="scr-chips scroll" role="radiogroup" aria-label={name}>
      {choices.map(([v, label]) => (
        <button type="button" key={String(v)} role="radio" aria-checked={v === picked} data-choice={String(v)} class={`scr-chip ${v === picked ? "on" : ""}`} onClick={() => onPick(v)}>
          {label}
        </button>
      ))}
    </span>
  );
}

function BrainRow({ surface, label, choices }: { surface: VoiceSurface; label: string; choices: Brain[] }) {
  const now = voicePrefs.value.brains[surface] ?? { provider: "", model: "" };
  const at = Math.max(0, choices.findIndex(([, p, m]) => p === now.provider && m === now.model));
  const pick = (i: number) => setVoicePrefs({ brains: { ...voicePrefs.value.brains, [surface]: { provider: choices[i][1], model: choices[i][2] } } });
  return (
    <Option label={label}>
      <Chips name={label} choices={choices.map(([l], i) => [i, l] as [number, string])} picked={at} onPick={pick} />
    </Option>
  );
}

function VoicePick({ catalog }: { catalog: VoiceCatalog | null }) {
  const p = voicePrefs.value;
  const voices = catalog?.voices ?? [];
  const now = p.voice || catalog?.voice || "";
  return (
    <Option label="voice">
      <Chips name="voice" choices={voices.map((v) => [v, v] as [string, string])} picked={now} onPick={(v) => setVoicePrefs({ voice: v })} />
      {now && <Action icon="play" label={`hear ${now}`} onClick={() => void powos.voice.preview?.(now)} setting="preview" />}
    </Option>
  );
}

export function VoiceScreen() {
  const [catalog, setCatalog] = useState<VoiceCatalog | null>(null);
  useEffect(() => {
    let live = true;
    (powos.voice.catalog?.() ?? Promise.resolve<VoiceCatalog>({ error: "this host has no voice server" }))
      .then((c) => live && setCatalog(c))
      .catch((e) => live && setCatalog({ error: e instanceof Error ? e.message : String(e) }));
    return () => void (live = false);
  }, []);
  const p = voicePrefs.value;
  const brains = brainChoices(catalog);
  const onOff = (on: boolean, set: (on: boolean) => void) => <Segmented options={["off", "on"]} picked={on ? 1 : 0} onPick={(i) => set(i === 1)} />;
  return (
    <Frame icon="microphoneOutline" title="voice">
      <div class="scr-note muted">
        {catalog === null ? "asking the voice server…" : catalog.error ? `${catalog.error} - your picks stay and apply once it's back.` : "Every change applies from the next time you talk."}
      </div>
      <Section icon="robotOutline" title="brain">
        {SURFACES.map(([s, label]) => (
          <BrainRow key={s} surface={s} label={label} choices={brains} />
        ))}
      </Section>
      <Section icon="volumeHigh" title="speaking">
        <VoicePick catalog={catalog} />
        <Option label="speed">
          <Chips name="speed" choices={SPEEDS.map((v) => [v, `${v}×`] as [number, string])} picked={p.speed} onPick={(v) => setVoicePrefs({ speed: v })} />
        </Option>
        <Option label="listener cues">{onOff(p.backchannel, (on) => setVoicePrefs({ backchannel: on }))}</Option>
        <Option label="barge-in">{onOff(p.bargeIn, (on) => setVoicePrefs({ bargeIn: on }))}</Option>
      </Section>
      <Section icon="microphoneOutline" title="listening">
        <Option label="end of speech">
          <Segmented options={END_OF_SPEECH} picked={END_OF_SPEECH.indexOf(p.endOfSpeech)} onPick={(i) => setVoicePrefs({ endOfSpeech: END_OF_SPEECH[i] })} />
        </Option>
        <WakeRows p={p} />
        <Option label="transcription">
          <Chips name="transcription" choices={ENGINES} picked={speechEngine.value} onPick={(v) => (speechEngine.value = v)} />
        </Option>
        <Option label="when unreachable">
          <Chips name="when unreachable" choices={OFFLINE} picked={p.offline} onPick={(v) => setVoicePrefs({ offline: v })} />
        </Option>
      </Section>
      <Section icon="bluetooth" title="headset">
        <Option label="use headset mic during a session">{onOff(p.headsetMic, (on) => setVoicePrefs({ headsetMic: on }))}</Option>
        <Option label="headset button starts PowOS">{onOff(p.headsetButton, (on) => setVoicePrefs({ headsetButton: on }))}</Option>
      </Section>
      <div class="scr-note muted">Reach: the voice server is on your network only (LAN and WireGuard), never public.</div>
    </Frame>
  );
}

/** The settings hub's tile line. */
export function voiceLine(): string {
  const e = ENGINES.find(([v]) => v === speechEngine.value)?.[1] ?? ENGINES[0][1];
  return `brain, voice, speed, wake word · ${e}`;
}
