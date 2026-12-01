/**
 * VO1 - Settings > voice (ui/voicesettings.tsx, docs/VOICE.md "Everything is a setting"): runs in home's page against the
 * mock bridge's voice.catalog / voice.preview (bridge.ts). The hub's voice tile opens the screen; the brains and voices
 * are the catalogue's; each pick lands at once in the shell's store "voice" (what VoiceSession.kt reads on every start)
 * and the engine + when-unreachable in "speech" (GpuSpeech.kt, the keyboard's voice.settings); the preview plays the
 * picked voice; the wake word's phrase and "listens" rows show once it's on; the settings search finds the screen by
 * "voice", "speech", "wake" and "headset" (its Bluetooth headset rows: mic during a session, the button starts PowOS -
 * assist/HeadsetVoiceActivity.kt).
 */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const $ = (s, root = document) => root.querySelector(s);
const $$ = (s, root = document) => [...root.querySelectorAll(s)];

async function until(f, ms = 2000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(25)) if (f()) return true;
  return !!f();
}

const option = (label) => $(`.scr-option[data-setting="${label}"]`);
const choices = (label) => (option(label) ? $$(".scr-chip, .scr-seg button", option(label)) : []);
const chipIn = (label, text) => choices(label).find((b) => b.textContent.trim() === text);

async function tap(label, text, fails) {
  const b = chipIn(label, text);
  if (!b) return fails.push(`VO1: "${label}" has no "${text}" choice (${choices(label).map((x) => x.textContent.trim()).join(", ")})`);
  b.click();
  await window.__gw.frames(2);
  if (!b.classList.contains("on") && !chipIn(label, text)?.classList.contains("on")) fails.push(`VO1: "${label}: ${text}" isn't shown picked at once`);
}

const PICKS = [
  ["voice mode", "general"],
  ["keyboard reply", "local"],
  ["voice", "af_heart"],
  ["speed", "1.2×"],
  ["listener cues", "off"],
  ["barge-in", "off"],
  ["end of speech", "long"],
  ["wake word", "on"],
  ["phrase", "Okay Nabu"],
  ["listens", "screen on"],
  ["transcription", "on the phone"],
  ["when unreachable", "say so"],
  ["use headset mic during a session", "off"],
  ["headset button starts PowOS", "off"],
];
const WANT = {
  voice: "af_heart",
  speed: 1.2,
  backchannel: false,
  bargeIn: false,
  endOfSpeech: "long",
  wakeWord: true,
  wakePhrase: "okay_nabu",
  wakeWhen: "screen",
  offline: "error",
  headsetMic: false,
  headsetButton: false,
};

/** The hub's voice tile opens the screen with the catalogue's brains; null or why not. */
async function openVoice() {
  const S = await window.__gw.mod("./screens.ts");
  S.screens.value = ["settings"];
  if (!(await until(() => $('.scr-tile[data-setting="voice"]')))) return "VO1: the settings hub has no voice tile";
  $('.scr-tile[data-setting="voice"]').click();
  if (await until(() => S.screens.value.at(-1) === "voice" && chipIn("voice mode", "general"))) return null;
  return `VO1: the voice screen didn't show the catalogue's brains (top ${S.screens.value.at(-1)}; ${$(".scr-body")?.textContent.slice(0, 160)})`;
}

/** What the picks left in the shell's store ("voice": VoiceSession.kt; "speech": GpuSpeech.kt and the keyboard). */
async function stored(fails) {
  const { powos } = await window.__gw.mod("./bridge.ts");
  const voice = (await powos.store.get("voice")) ?? {};
  const wrong = Object.entries(WANT).filter(([k, v]) => voice[k] !== v);
  if (wrong.length) fails.push(`VO1: store "voice" has ${wrong.map(([k]) => `${k}=${JSON.stringify(voice[k])}`).join(", ")}; want ${JSON.stringify(WANT)}`);
  const brains = JSON.stringify(voice.brains);
  const want = JSON.stringify({ voice: { provider: "litellm", model: "general" }, keyboard: { provider: "vllm", model: "" } });
  if (brains !== want) fails.push(`VO1: the brains stored as ${brains}, not ${want}`);
  const speech = JSON.stringify(await powos.store.get("speech"));
  if (speech !== JSON.stringify({ engine: "ondevice", offline: "error" })) fails.push(`VO1: store "speech" is ${speech}`);
}

/** The settings search finds the screen by "voice", "speech" and "wake". */
async function searchable(fails) {
  const { settingDestinations } = await window.__gw.mod("./search.ts");
  for (const word of ["voice", "speech", "wake", "headset"]) {
    const hit = settingDestinations.some((d) => d.screen === "voice" && `${d.label} ${d.keywords ?? ""}`.toLowerCase().includes(word));
    if (!hit) fails.push(`VO1: the settings search doesn't find the voice screen by "${word}"`);
  }
}

export async function voiceSettings() {
  const opened = await openVoice();
  if (opened) return { fails: [opened] };
  const fails = [];
  for (const [label, text] of PICKS) await tap(label, text, fails);
  $$(".scr-act", option("voice")).find((b) => /hear/.test(b.textContent))?.click();
  await sleep(150);
  const previews = window.__voiceMock?.previews ?? [];
  if (previews.at(-1) !== "af_heart") fails.push(`VO1: the preview played ${JSON.stringify(previews)}, not af_heart`);
  await stored(fails);
  await searchable(fails);
  const body = $(".scr-body");
  if (body && body.scrollWidth > body.clientWidth + 1) fails.push(`VO1: the voice screen scrolls sideways (${body.scrollWidth} > ${body.clientWidth})`);
  return { fails };
}
