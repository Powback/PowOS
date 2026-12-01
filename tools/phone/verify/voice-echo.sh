#!/bin/bash
# lanes: phone
# tools/phone/verify/voice-echo.sh [question]: does a PowOS conversation hear its own reply? (user 12-01: "powos voice
# agent is missing the echo cancelling"; ui/VoiceAudio in HeadsetRoute.kt, ui/VoiceEchoTest.kt). No touch: a converse
# session (bridge voice.echoTest) on VoiceAgent with the stored Settings > voice, its question a synthesized WAV handed
# in as the wake word's pre-roll, its mic the real one (VOICE_COMMUNICATION + AEC/NS/AGC, MODE_IN_COMMUNICATION), the
# reply played on the loudspeaker on the mic's audio session. Logs the AEC/NS/AGC availability ("mic effects"), the
# route and audio mode, the server's transcript/interrupt events. PASS = a reply played and the server reported no
# interrupt and no transcript of the reply's own words. Exit 0 pass, 1 fail, 5 can't run (no voice server / no reply).
# Room noise or someone talking during the reply can fail it - run while the room is quiet.
set -uo pipefail
cd "$(git -C "$(dirname "$0")" rev-parse --show-toplevel)" || exit 5
q=${1:-"Tell me a short story about a lighthouse keeper and his cat, in three sentences."}
tmp=$HOME/.cache/powos-voice-echo; mkdir -p "$tmp"
say -v Albert -o "$tmp/q.aiff" "$q" && afconvert -f WAVE -d LEI16@16000 -c 1 "$tmp/q.aiff" "$tmp/q.wav" || exit 1
d=/sdcard/Android/data/com.powos.app/files/speech-test
tools/phone/adb.sh shell "mkdir -p $d" && tools/phone/adb.sh push "$tmp/q.wav" "$d/echo-q.wav" >/dev/null || { echo "voice-echo: push failed"; exit 5; }
tools/phone/adb.sh logcat -c
r=$(tools/phone/cdp.sh eval home "(()=>{window.PowosHost.postMessage(JSON.stringify([910002,'voice.echoTest',JSON.stringify(['echo-q.wav'])]));return 1})()" 2>&1)
echo "bridge: $r"
# The session runs 30 s (VoiceEchoTest.RUN_MS); its verdict line comes at its end.
for _ in $(seq 1 40); do
  sleep 1
  log=$(tools/phone/adb.sh shell 'logcat -d -v time -s voice:I' | tr -d '\r')
  grep -q "echo-test: reply" <<<"$log" && break
done
echo "== device: $(tools/phone/adb.sh shell getprop ro.product.model | tr -d '\r')"
echo "== audio path (mic effects / mode / route)"
grep -E "mic effects|audio mode|route:" <<<"$log" | tail -6
echo "== server events"
grep -E "echo-test: voice\.(transcript|interrupt|state|end|error)" <<<"$log" | sed -E 's/^.*echo-test: //' | grep -v '"text":""' | tail -25
v=$(grep -o "echo-test: reply.*" <<<"$log" | tail -1)
echo "== $v"
grep -q "mic effects.*aec on" <<<"$log" || echo "voice-echo: note - no platform AEC enabled on this device (see mic effects)"
case "$v" in
  *"verdict CLEAN"*) echo "voice-echo: PASS"; exit 0 ;;
  *"verdict ECHO"*) echo "voice-echo: FAIL - the agent heard its own reply"; exit 1 ;;
  *"NO REPLY"*) echo "voice-echo: no reply played (voice server/brain down?) - can't tell"; exit 5 ;;
  *) echo "voice-echo: no verdict (session didn't start? bridge: $r)"; exit 5 ;;
esac
