# Voice in PowOS — one voice layer, many surfaces, a chosen brain

Status: plan (12-01). Owner: coordinator. Survey behind it: VoiceAgent repo + PowOS voice paths (12-01).

## Where we are (measured / read, 12-01)

- **VoiceAgent** (`~/Projects/VoiceAgent`, `VoiceAgentWeb/services/voice-agent/server.py`, FastAPI :9000) runs on gpu-195,
  deployed by PowOS (`hosts/gpu-195/`, quadlets voice-agent / voice-web / voice-stt / voice-llm-gateway / voice-tts):
  - STT: faster-whisper large-v3-turbo (GPU1). TTS: Kokoro (`bf_emma`, GPU1). LLM: Qwen3-8B-AWQ via voice-llm-gateway
    (GPU0), or `litellm` → llm.pow per session.
  - Silero VAD, adaptive end-of-speech (250–500 ms), speculative STT, merged pauses, barge-in (~325 ms), listener cues
    (`backchannel.py`), wake words, speaker ID, recall (ChromaDB).
  - `/ws` session modes `full` and `transcription_only`; server→client `transcript`, `llm_token`, `state`, `interrupt`,
    `backchannel`, `tool_use`, `diarization`, `error`.
  - End-of-speech → first audio: **671 ms** through Traefik (GPU-SERVERS-PLAN.md:262-275).
- **PowOS uses only `transcription_only`**: dictation (`ui/GpuSpeech.kt`, `ui/VoiceSocket.kt`, `shell/ui/dictation.ts`),
  engine "gpu" by default, no silent on-device fallback (ac5b2d72).
- **Nothing in PowOS speaks.** No TTS in code; the assistant plan (POWAI-ASSISTANT.md:341) names Google TTS.
- The assistant (power-button overlay, `assist/*`, `shell/ui/assist.tsx`) is dictation → a turn-based manager reply in text.
- `/ws` has **no auth** → LAN/VPN only (`PowStation/config/traefik/dynamic/voiceagent.yml`).
- VoiceAgent's tools live in its own `tools.py`, not PowOS's manager/App API.
- Two STT backends for the same model: `voiceagent.pow/ws` (realtime) and `stt.pow` (batch).
- VoiceAgent's README describes an older server.

## The design

### 1. One voice layer: VoiceAgent is the engine, PowOS owns the client

- Every surface talks to VoiceAgent `/ws` through **one PowOS client**, `VoiceSession` (Kotlin, in the app; the shell gets
  `powos.voice.*`). It replaces the transcription-only use of GpuSpeech and adds the rest of the protocol: audio
  playback of TTS, `llm_token` streaming text, `state`, `interrupt` (stop playback at once), `backchannel`, `tool_use`.
- Session modes from the client: `dictate` (= transcription_only), `converse` (= full), `command` (full, short, a
  device-action brain, see §3).
- `stt.pow` stays for **batch** only (voice notes, files, recordings); realtime always goes through `/ws`.
- Offline / server down: a **visible** fallback, never silent (keeps ac5b2d72's intent) — the mic shows "on-device"
  and uses Android SpeechRecognizer + Android TextToSpeech. A setting decides: ask / use on-device / error.

### 2. Surfaces

| Surface | Mode | What it does |
|---|---|---|
| Keyboard mic key (tap) | dictate | Text into the field, live partials, punctuation; voice edits ("delete that", "new line", "send"). |
| Keyboard mic key (hold) / ✨ voice reply | dictate → drafts | The existing AI reply drafts (screenshot + voice, `reply_drafts.py`) take the spoken intent; drafts stay in the keys area. |
| Search bar / launcher mic | dictate → search, or command | Plain words search; "open/turn on/play…" go to command. |
| Power-button assistant | converse | Talks back (Kokoro), barge-in, listener cues; shows live transcript + tool steps. |
| Voice mode (new) | converse | Full-screen/overlay conversation, hands-free, stays open; entered from the assistant ("keep talking"), a control-center tile, or the lock screen; later glasses/headset. |
| Apps (App API) | command | "Reply to Anna on Discord I'm late" → App API actions through the manager. |

### 3. Who answers: the brain

Every converse/command session has a **brain**, picked per surface in Settings → voice, and switchable mid-conversation
("ask Claude", "use the local one"):

| Brain | What it is | Use for | Latency |
|---|---|---|---|
| **Local** | VoiceAgent's own LLM (Qwen3-8B on gpu-195) | chit-chat, quick facts, timers, simple Q&A, private | fastest (671 ms to audio) |
| **Manager** | PowOS AI manager (the agents/App API, device + Linux side) | doing things: apps, settings, messages, files, devices, the board | slower; speaks a short "on it" from Local first |
| **Claude** | Claude via claude-auth (the user's subscription), like PowOS AI chat | hard questions, writing, reasoning | slower; same filler pattern |
| **Auto** (default proposal) | Local answers or routes: device intent → Manager, hard/long → Claude | everything | Local's speed when it can |

How routing works: VoiceAgent's turn goes to the brain over one interface — VoiceAgent's `llm_providers` gets two new
providers, `powos-manager` and `claude`, and its `tool_use` calls are **forwarded to the PowOS manager / App API** instead
of VoiceAgent's own `tools.py` (one tool system). The conversation history lives in the PowOS AI conversation, so a
voice chat shows up as a normal PowOS AI thread you can continue by typing (and the keyboard chat, 053100d9, is the
same thread).

### 4. Conversation feel

- Targets: end of speech → first audio ≤ 700 ms (Local), ≤ 1.5 s to a spoken "on it" for Manager/Claude.
- Barge-in stops audio within one frame on the phone (`interrupt` → stop AudioTrack), listener cues on by default.
- On screen: one bubble per turn, live partial transcript, a state pill (listening / thinking / speaking / doing X),
  tool steps as they run (pending-change rule: shown at once).
- Wake word on the phone: off by default (battery); push-to-talk and "keep talking" first.

### 5. Security, reach, ownership

- **Reach: `.pow` only (owner decision 12-01).** No public `voiceagent.powback.com` route. Off-LAN voice goes through
  WireGuard (the phones are peers), so the same `ws://voiceagent.pow/ws` works everywhere.
- **Auth**: `/ws` still takes a PowAuth device identity on the handshake (VoiceAgent verifies with PowAuth, stores nothing),
  so a LAN/VPN device that isn't ours can't use the voice server or the Manager/Claude brains behind it.
- **Ownership**: VoiceAgent repo = the voice server (pipeline, providers, protocol). PowOS = the client, surfaces,
  routing to brains, deployment (`hosts/gpu-195`). The protocol gets a written spec in VoiceAgent (`docs/PROTOCOL.md`),
  and its README is rewritten to what's deployed.
- GPU: STT/TTS on GPU1 next to llm-pool — measure voice latency under pool load before Phase 2 ships.

## Phases

### Phase 1 — speak back + one client (first slice, this week)
- [ ] `VoiceSession` client: full `/ws` protocol incl. TTS playback, `interrupt`, `state`, `llm_token`; dictation moves onto it (no behaviour change).
  - [x] 12-01 `ui/VoiceSession.kt`: `VoiceProtocol` (start from Settings > voice values, every server message,
    WAV chunks), `VoicePlayer` (streaming AudioTrack, assistant usage, low latency; `interrupt` = pause+flush within one
    20 ms write; `playback_complete` when drained; cues on a second track; speed is VoiceAgent's TTS speed since
    3e00463, sent on `start`), converse records VOICE_COMMUNICATION (echo-cancelled, so the reply doesn't barge in on itself). Shell:
    `powos.voice.start(mode, settings)/stop/send` + `voice.*` events (types.ts), mock VoiceAgent in bridge.ts
    (`window.__voiceMock`). Measures end of speech -> first audio (`voice.latency`, logcat tag `voice`).
  - [x] 12-01 dictation (`StreamSession`, GpuSpeech.kt) onto VoiceSession (DICTATE): its `voice.*` events in, the mic
    through the session (levels read on the way), `VoiceSession.flush` at the stop; the duplicate `VoiceAgentProtocol`
    parser is gone (`VoiceProtocol` holds the URL, frame size, rechunker). Same partials/finals/errors to the page; a
    dictation's start stays the bare `transcription_only`. Settings travel on `start` (VoiceAgent 3e00463: speed,
    end_of_speech, backchannel, barge_in, provider/model/voice; per session, never persisted) - the session no longer
    sends `config`, which wrote the server's saved preferences on every start. The server's `settings` reply is
    `voice.settings`.
  - [x] 12-01 Settings > voice screen (`shell/ui/voicesettings.tsx`, gate VO1); see Phase 3's settings row.
- [x] 12-01 Assistant overlay uses `converse` with the **Local** brain (`shell/ui/assistvoice.tsx`): summoned, it starts
  converse with provider `vllm` + the store's `voice` settings (listener cues = its `backchannel`); one bubble per turn
  (live partial, then the reply as written), state pill listening / thinking / speaking; barge-in by talking over it or a
  tap on the bubble (`barge_in`); typing or the mic ends the session; each finished turn lands in the PowOS AI
  conversation via `ai.record` (PowosAiChat.record: shown in the thread, not yet in the manager's own context - Phase 2).
  `assist.talk` = "off" keeps the old summoning dictation; no voice server (unavailable/unconfigured) falls back to it.
  Gate: `assist-talk-*` (dev/assist-talk-check.js). Left: the on-device check (Kokoro audible, barge-in latency).
- [ ] Voice-latency check on the phone (end of speech → first audio), recorded in GPU-SERVERS-PLAN.md.
- [ ] VoiceAgent `docs/PROTOCOL.md` + README rewrite.

### Phase 2 — brains
- [ ] VoiceAgent providers `powos-manager` and `claude`; `tool_use` forwarded to the PowOS manager / App API.
- [ ] Auto routing (Local decides; filler line while Manager/Claude work).
- [ ] Voice turns land in the PowOS AI conversation.
- [x] Settings → voice: every setting in the table below, sent on each session start. 12-01: `shell/ui/voicesettings.tsx`
  (searchable: voice / speech / wake; gate VO1 `dev/voice-settings-check.js`). Stored as state.ts `voicePrefs` -> the
  shell store `voice` (shell-data/voice.json: brains per surface + the shared fields) and `speech` {engine, offline}.
  `VoiceSession` reads voice.json on every start (ShellBridge `voiceSettings`: converse = the "voice" surface's brain,
  dictate = "keyboard"; the page's own start fields win) and sends every field on VoiceAgent's per-session `start`
  (a conversation's start; dictation's stays bare), plus `wake_word` and `language`. Choices from
  VoiceAgent via `powos.voice.catalog()` (/voices, /llm-providers, /models), preview via `voice.preview` (/tts-preview).
  The keyboard reads engine + offline via KeyboardAi `voice.settings`.
  - [ ] Brain choices Manager / Claude once VoiceAgent has those providers (Phase 2); routing rules row with them.
  - [ ] "When unreachable" is stored and handed to the keyboard; the app's own dictation (GpuSpeech.kt) still fails
    visibly regardless - wire "ask" / "on-device" there.

### Phase 3 — surfaces
- [ ] Keyboard: voice edits, hold-to-reply into the AI drafts, live partials in the field.
- [ ] Voice mode screen (hands-free, tile, lock screen entry).
- [ ] Launcher/search mic splits search vs command.

### Phase 4 — reach and polish
- [ ] PowAuth device identity on `/ws` (no public route: `.pow` + WireGuard only, owner 12-01).
- [ ] Visible on-device fallback (Android STT/TTS) when offline.
- [ ] PowOS desktop: the same client in the desktop shell.
- [ ] Glasses/headset, wake word (opt-in).

## Everything is a setting (owner 12-01: "it should all be configurable")

Nothing above is a fixed product decision; each is a setting with a default, in **Settings → voice** (synced with the
other style prefs), and every surface reads it live:

| Setting | Default | Choices |
|---|---|---|
| Brain, per surface (keyboard reply, search/command, assistant, voice mode, apps) | Auto | Auto / Local / Manager / Claude / any model from the AI catalogue (docs/AI-BRAINS.md) |
| Auto routing rules | Local decides | which intents go to Manager / Claude; "always ask before acting" |
| Voice (TTS) | `bf_emma` | every voice VoiceAgent's `/voices` lists, with a preview button |
| Speech speed / listener cues / barge-in | 1.0 / on / on | slider / on-off / on-off |
| End-of-speech sensitivity | adaptive (250–500 ms) | short / adaptive / long |
| Wake word | off | off / on with the phrase list VoiceAgent supports |
| STT engine | gpu (`/ws`) | gpu / gpu-http (stt.pow) / on-device |
| When the server is unreachable | ask | ask / use on-device (shown) / error |
| Reach | `.pow` (LAN + WireGuard) | fixed: no public route (owner 12-01) |

The VoiceAgent server already takes most of these per session (`/ws` start message: mode, provider, voice, VAD,
backchannel); the client sends the current settings on every session start, so changing one applies to the next turn.

## Echo cancelling (user 12-01: "powos voice agent is missing the echo cancelling")

A conversation is one voice call, so the platform AEC has the reply as its far-end reference (`ui/HeadsetRoute.kt`
VoiceAudio + HeadsetRouter, `ui/GpuSpeech.kt` MicSource/MicEffects, `ui/VoiceSession.kt` VoicePlayer): the phone in
MODE_IN_COMMUNICATION for the session (the previous mode restored), the mic VOICE_COMMUNICATION with
AcousticEchoCanceler + NoiseSuppressor + AutomaticGainControl attached (each one's availability logged: `voice` tag,
"mic effects"), the reply USAGE_VOICE_COMMUNICATION / CONTENT_TYPE_SPEECH on the mic's own audio session, routed to the
headset or else the loudspeaker (never the call-mode earpiece). Before, the reply played as USAGE_ASSISTANT on its own
session: no reference, and the agent barged in on its own voice. Dictation is unchanged (voice recognition, no call
mode). VoiceAgent's server-side barge-in thresholds are unchanged. Check: `tools/phone/verify/voice-echo.sh` (no touch:
a synthesized question via the pre-roll, the real mic, PASS = no interrupt and no transcript of the reply's words).

## Wake word and headsets (owner 12-01)

"Use the voice agent natively by just saying its name, with and without a Bluetooth headset — but don't always record and
transcribe just to listen for the wake word."

- **Wake word = on-device only.** A tiny keyword-spotting model (openWakeWord / microWakeWord class, ~100 KB TFLite) runs on
  the phone over a RAM-only ring buffer: no file, no network, no transcription. On a hit it opens VoiceSession (converse)
  and hands over the last ~0.5 s so the first words aren't cut. PowOS holds the assistant role, so it uses Android's
  HotwordDetectionService path where the device allows (sandboxed, no network), the privileged path on the rooted
  OnePlus (system module), and a plain low-power AudioRecord loop otherwise. A visible indicator while it listens.
- **Settings → voice**: wake word off/on (default off until battery is measured), the name (trainable phrase; default
  "hey luna" / the persona's name), which mic (phone; headset only while a session runs), when (always / screen on /
  charging), and a per-day battery cost line.
- **Headsets (AirPods, Galaxy Buds, any BT/LE Audio):** long-press on the bud = Android's assistant action → PowOS
  converse. During a session, mic + TTS route to the headset (AudioManager.setCommunicationDevice: LE Audio where
  available, else SCO/HFP); outside a session the headset link stays A2DP (no always-open SCO — it drains the buds and
  drops music quality). The wake word keeps listening on the phone mic while buds are worn; replies go to the buds.
  **Built (12-01):** `assist/HeadsetVoiceActivity.kt` takes HFP's voice recognition (`VOICE_COMMAND`) and the media
  button's long press (`VOICE_SEARCH_HANDS_FREE` / `WEB_SEARCH`) to the assistant session (`PowosVoiceInteractionService.show`,
  which talks as the side button does; PowOS must hold the assistant role). `ui/HeadsetRoute.kt` routes a converse
  session (LE Audio > SCO), plays the reply as voice communication while routed, falls back to the phone when the headset
  drops mid-session, takes up one that connects, and clears the device at the session's end ("voice.route" event,
  `voice: route:` log). Settings → voice → headset: "use headset mic during a session", "headset button starts PowOS"
  (off disables the activity, so the press goes to another app). Device check: `tools/phone/verify/bt-headset-route.sh`
  (read-only; skips without a headset). Dictation stays on the phone mic.
- **Built 12-01** (`targets/android/app/.../wake/`):
  - [x] Model: **microWakeWord** v2 (esphome/micro-wake-word-models, **Apache-2.0**, 52-60 KB int8 streaming TFLite each;
    bundled `assets/wake/` hey_jarvis, okay_nabu, hey_mycroft + NOTICE). openWakeWord was rejected: its pretrained
    wake-word heads are CC BY-NC-SA 4.0 (non-commercial) and it needs three models (~1.3 MB) per phrase. Runtime: LiteRT
    1.0.1 (`com.google.ai.edge.litert`), one thread, CPU. No "hey luna" model exists yet: a custom phrase means training
    one with microWakeWord's pipeline (left).
  - [x] Features: `MicroFrontend.kt`, a 1:1 port of TFLite Micro's fixed-point microfrontend with pymicro-features'
    settings (30 ms / 10 ms, 40 mel 125-7500 Hz, noise reduction, PCAN, log); unit-tested against pymicro-features on
    `say "hey jarvis"` (WakeWordTest). Reference on the Mac (pymicro-features + ai-edge-litert): hey_jarvis scores
    255/255 on that clip, 0/255 on 3 s of other speech.
  - [x] `WakeWordService`: foreground service type microphone (Android's mic indicator), VOICE_RECOGNITION 16 kHz, 10 ms
    reads into a 1.5 s RAM ring (`AudioRing`) + the detector; hit = mean of the last 5 probabilities over the model's
    cutoff after 20 warm-up steps (ESPHome's rule). Yields the mic to every other recording (`MicGate.tryEnter`: never
    preempts, any `enter` preempts it), listens again once the mic is free. A hit puts the last 0.5 s in `Preroll` and
    opens the assistant (`PowosVoiceInteractionService.show`), whose converse sends that audio first.
  - [x] Settings > voice: wake word on/off (default off), phrase, listens always / screen on / charging, and the cost
    line from the listener's own thread CPU time (`shell-data/wake-stats.json`, store "wake-stats"). Wake keys stay on
    the phone (never sent as VoiceAgent's `wake_word`). Gate VO1 covers the rows.
  - Non-root path = the foreground service. `HotwordDetectionService` needs `CAPTURE_AUDIO_HOTWORD`/
    `MANAGE_HOTWORD_DETECTION` (privileged, preinstalled assistant): on the rooted OnePlus that is the system module's
    priv-app path (left); Android refuses a microphone service started from the background, so it starts from home
    (the store write) and the app's start, and logs a refusal (tag `wakeword`).
  - [ ] Measure on the OnePlus (queue.sh, no touch): CPU % + battery mA over 30 min screen off and on, wake word on vs
    off; false accepts on 30 min of room/media audio; misses on spoken triggers; wake -> listening time. Results here.
- Measure: battery/CPU of the wake-word loop per hour (screen off, screen on), false accepts per hour on a day of
  audio, misses on 50 spoken triggers; voice session start time from wake → listening.

## Native tools: better than Siri at the phone's everyday jobs (owner 12-01)

One tool layer for every brain (Local voice LLM, Manager, Claude, Automations): **App API "system" actions** —
the phone's own functions as App API actions (tools/app-api, 127.0.0.1:3411; Automations already calls it, consumer
`automation`). VoiceAgent's `tool_use` is forwarded to the phone (VoiceSession) → App API → result back as
`tool_result`, so the Local brain does device jobs in one round trip; the Manager/Claude get the same list over MCP.

System actions (each with a JSON schema, a spoken confirmation line, and undo where possible):
- **Time**: alarms (set/list/change/delete/skip next, repeat days, label, sound), timers (several, named, add time,
  pause), stopwatch, world clock, bedtime — through AlarmClock intents + the clock app's provider where readable.
- **Reminders & calendar**: create/move/cancel events (CalendarContract), reminders with time/place ("when I get home",
  via Automations' geofence), "what's next / am I free at 3".
- **Communication**: call / message / read unread / reply (notification RemoteInput — works for WhatsApp, Discord,
  SMS), "read my notifications", announce incoming messages on headsets.
- **Device**: Wi-Fi, BT, DND/focus modes, flashlight, volume/ringer, brightness, rotation, battery status, screenshot,
  screen record, find my devices (FindMy), lock.
- **Media**: play/pause/skip/what's playing (MediaSession), play X in app Y, volume.
- **Apps & content**: open app/page/setting, search the phone (Pow search), Live Text on the screen, "send this to my
  PC" (drops/Handoff), clipboard.
- **Home**: lights/scenes (Hue), other PowStation devices.
- **Navigation**: directions / ETA / share location (maps intents, FindMy locate).
  Built 12-01 (app side, `system/actions/`): `SystemActions` = the registry ({name, summary, safety, input_schema},
  run -> {ok, say, data, undo} / {confirm, say, args}: a CONFIRM action's yes is for the resolved args it asked about);
  comms `notifications.read|reply`, `contacts.find`, `phone.call`, `sms.send`, `message_send` (dialer / Messages fallback without
  CALL_PHONE / SEND_SMS); media `media.now|control|play`; `apps.open`, `phone.search`, `livetext.open`,
  `clipboard.get|set`, `drops.send`; `maps.directions`, `location.share`. Home stays the `hue` App API app.
  Built 12-01 (`systemtools/`): time - `alarm_set|list|change|delete|skip_next` (AlarmClock intents into the clock app;
  no app can read another's alarms, so PowOS keeps a ledger of the ones it set + AlarmManager's next alarm clock),
  `timer_start|list|add|pause|resume|cancel` (PowOS's own: several named timers, exact alarms + countdown notifications,
  which the clock intents can't do), `stopwatch`; calendar `event_create|move|cancel`, `events_next`, `free_at`
  (CalendarContract); `reminder_set|cancel` (a one-off automation: time, or arrive/leave a place via Automations'
  proximity alert); device `wifi`, `bluetooth`, `dnd`, `focus`, `flashlight`, `volume`, `ringer`, `brightness`,
  `rotation`, `battery`, `screenshot`, `screen_record`, `lock`, `find_my` (this phone). One registry: these are
  `SystemActions` entries too (`systemtools/SystemToolActions.kt`), so voice (PhoneTools) gets them with the rest;
  `SystemTools.run(action, args)` is the page's/automations' call into it (`confirm:true` = the yes; unconfirmed
  destructive -> `needs_confirm` + the question). One schema list: `tools/app-api/examples/system.appcap.json`
  (50 actions, generated from the Kotlin by `system_spec_sync.py`; test-system-tools.py holds spec = app). Transport:
  the page `host.systemTools.tool` (ShellBridge `system.tool`), Automations' App API action with app `system`
  (in-process), voice tool_call; the Linux runtime previews them and refuses to send (they run in the app). Device
  check: `tools/phone/verify/system-tools.sh` (test alarm + 1-min timer, cleaned up). Not yet: the Manager/Claude's
  MCP path into the app (the runtime has no app transport for writes yet).
- Context the brain gets per turn: time, place (coarse), what's on screen (with the assist screenshot), what's playing,
  next event — so "remind me about this" and "reply yes" work.

Quality bar, measured: a fixed **phone-tasks benchmark** (tools/voice/bench, ~120 Siri-style requests in plain speech,
incl. follow-ups and corrections) run through the Local brain: success rate, end-of-speech → action done (target
< 1.5 s for alarm/timer/toggle), wrong-action rate (target 0 for destructive ones: confirmation first). Tracked in this
doc per change.

### Phone tools: wired + measured (12-01)

- **VoiceAgent** (`phone_tools.py`, docs/PROTOCOL.md "Phone tools"): `start` carries `tools` (or `tools_url`); the
  LLM's call goes to the client as `tool_call`, the client answers `tool_result`, the turn continues (15 s cap).
  `PHONE_PROMPT` = the rules tuned below (one tool at once, 24-hour times, the coming week's dates listed, follow-ups
  change the last thing made by its id, ids only from results, "turn off" ≠ delete, ask when who/what is missing,
  needs_confirm → speak the question, confirm only after a yes). Also a typed turn: `{"type":"text"}`.
- **PowOS** (`ui/PhoneTools.kt`, `VoiceSession`): the tool list is the system-actions core's own schemas at runtime
  (`SystemActions.schemas()`; one naming style since 12-01: snake_case, `phone_call`, `media_control`, `alarm_set` -
  the older `phone.call` / wire `phone__call` still run through `SystemActions.resolve`), run through the core as consumer `voice`
  (`appcap_serve.py`/`appcap_run.py` accept `voice`). CONFIRM actions: the first call answers needs_confirm with the
  core's question; only a later `confirm:true` runs it, with the args the question named.
- **Phone state** (12-01): `PhoneTools.state` - PowOS's alarms (label = handle), running timers, the coming week's
  events with their ids (`events_next` now returns ids), what's playing, the phone's clock - goes to VoiceAgent as
  `phone_state` at the start, each time it listens for a new turn and before each `tool_result`; `phone_tools.py`
  puts it in the prompt as "Phone now" (VoiceAgent docs/PROTOCOL.md). The model picks an existing alarm/event from it
  instead of inventing an id.
- **Benchmark** `tools/voice/bench/run.sh` (125 requests: alarms, timers, reminders, calendar, messages, calls, toggles,
  media, navigation, apps, home, follow-ups/corrections, chit-chat/unclear), text in through the Local brain
  (Qwen3-8B-AWQ, thinking off, on gpu-195's voice-llm-gateway), phone mocked with the confirm guard. Since 12-01 its
  tools are the real ones (`tools/app-api/examples/system.appcap.json`, 49 actions generated from SystemActions) and
  the mocked phone feeds the same phone state; the cases moved to the real names/args (123 requests: things the
  phone has no tool for - lights, another device's Find my, hotspot - now expect "can't" with no action).
  `bench.py --rescore <results.json>` re-scores a run's calls after a scoring fix, without the LLM.

| run (12-01) | success | wrong action | wrong destructive | tool call p50/p90 | reply p50/p90 |
|---|---|---|---|---|---|
| prompt v1 (alarm cases only) | 18/22 | 1 | 0 | 0.32 / 0.50 s | 0.50 / 0.65 s |
| prompt v2 (ids, turn off ≠ delete, ask when unclear) | 105/125 (84.0%) | 13 | 0 | 0.29 / 0.45 s | 0.40 / 0.59 s |
| prompt v3 (+ coming week's dates, am/pm defaults, event ≠ alarm, bare pause = media) | 111/125 (88.8%) | 9 | 0 | 0.30 / 0.48 s | 0.42 / 0.64 s |
| **real tools** (system.appcap.json, 123 cases), prompt v3, no phone state - the new baseline | 100/123 (81.3%) | - | 0 | - | - |
| real tools + phone state + prompt v4 (pick from "Phone now", new alarm copies nothing) | 101/123 (82.1%) | - | - | 0.38 / 0.64 s | 0.49 / 1.83 s |
| + days as words (`friday 09:00`, resolved on the phone: `SystemToolCore.dayTime`), a bare time keeps an event's day, tool routing rule | 110/123 (89.4%) | 6 | 1 | 0.35 / 0.54 s | 0.51 / 1.77 s |
| same, re-run before round 2 (run-to-run spread) | 109/123 (88.6%) | 5 | 1 | 0.35 / 0.53 s | 0.49 / 1.71 s |
| **round 2** (VoiceAgent 2bbc33c): text-written calls run as calls, `message_send`, prompt v5, spoken clock words, resume = play; 124 cases (+ Telegram) | **122/124 (98.4%)** | 1 | 1 | 0.48 / 0.78 s | 0.78 / 2.73 s |

Round 2 (12-01, /tmp/vb-acc2-before.json -> /tmp/vb-acc2-after3.json): (1) VoiceAgent's tool loop runs a phone tool
call the model wrote as text (`phone_tools.text_calls`: `{"name", "arguments"}` JSON, `<tool_call>`, `<location_share />`,
`<sms_send to="Sara" .../>`; client tools only) - bench.py does the same; (2) new CONFIRM action `message_send(app, to,
text)` (CommsActions): WhatsApp opens the contact's chat by number (api.whatsapp.com/send), Signal / SMS by `smsto:`,
Telegram / Discord a share into the app (the user picks the chat) - the user's tap sends; (3) prompt v5 (message_send
routing, no app = SMS, bare number = phone_call, "open my X" = apps_open, a timer's corrected length = timer_add, place
reminders in `place`, "schedule X at" = event, the first send/call/delete call has no confirm), `SystemToolCore.minutes`
reads spoken clock words ("quarter to eight", "half past 5 pm", "noon"), media_control's schema says resume = play (the
phone already mapped it; the bench mock now does too). Left (2): "send a message to mom" -> message_send app SMS
(opens Messages, not a direct sms_send), "call mom" -> phone_search first then a confirm:true without the question.
Latency rose (tool call p50 0.35 -> 0.48 s) with the longer prompt and a busier gateway - re-measure before trimming.

Real-tools runs (12-01, `bench.py` results /tmp/voicebench-*.json): the id misses are gone - existing alarms/events
are picked from the phone state by label/id (dentist moved/cancelled by id 101, "my seven o'clock alarm" = "work").
Remaining misses (v4, 13): a tool call written as text instead of called (battery, sms_send, `<location_share />`: 3 -
the next fix, a text-JSON fallback in VoiceAgent's tool loop), WhatsApp/Discord messages (no "new message in app X"
action: notifications_reply only replies, so the model reaches for phone_call - the 1 wrong destructive, asked first
and confirmed by the bench's "yes"), "resume" → command "resume" (enum: play), "open my calendar" → events_next,
"no, 12" for a timer starts a second one, a place reminder with "at" words, a raw number call → phone_search.

Latency = LLM request → first tool call (the action itself is the phone's, not in it). Remaining misses (v3): ids
invented for existing alarms/events instead of listing first, calendar moves/deletes, "ring the office" →
find_device, "open my calendar" → calendar_list, "call her" called. Next: per-turn phone context (alarms, today's
events, timers) in the start/turn so no id lookup is needed; target ≥ 90%. Destructive-action guard held in every run
(the model passed confirm:true on a first call several times; the client asked anyway).
