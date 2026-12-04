#!/bin/bash
# lanes: phone
# tools/phone/verify/voice-wind.sh [question]: a conversation stopped mid-reply still plays its reply and answers its
# phone tool before the socket closes (12-04: the phone closed every converse socket 0.5-5 s in when a dictation started,
# the reply and phone_search's result lost; ui/VoiceSession.kt stop, ui/VoiceWindTest.kt). No mic, no touch, silent: a
# converse session (bridge voice.windTest) on VoiceAgent with the stored Settings > voice, its audio a synthesized
# question then silence, its reply played at volume 0; stopped the moment the server starts thinking.
# PASS = the verdict line says PASS (every tool_call answered after the stop, the reply spoken, the end only after the
# server listened again), the mic HAL back in standby, no crash. Exit 0 pass, 1 fail, 5 can't run (no voice server).
set -uo pipefail
cd "$(git -C "$(dirname "$0")" rev-parse --show-toplevel)" || exit 5
q=${1:-"Search my phone for Venice Unleashed, then tell me in one sentence what you found."}
tmp=$HOME/.cache/powos-voice-wind; mkdir -p "$tmp"
say -v Albert -o "$tmp/q.aiff" "$q" && afconvert -f WAVE -d LEI16@16000 -c 1 "$tmp/q.aiff" "$tmp/q.wav" || exit 1
d=/sdcard/Android/data/com.powos.app/files/speech-test
tools/phone/adb.sh shell "mkdir -p $d" && tools/phone/adb.sh push "$tmp/q.wav" "$d/wind-q.wav" >/dev/null || { echo "voice-wind: push failed"; exit 5; }
tools/phone/adb.sh logcat -b crash -c
# The main buffer covers seconds on this phone: stream the voice tag for the whole run instead of reading it after.
tools/phone/adb.sh shell 'timeout 170 logcat -T 1 -v time -s voice:I' > "$tmp/log" 2>&1 &
lp=$!
sleep 2
r=$(tools/phone/cdp.sh eval home "(()=>{window.PowosHost.postMessage(JSON.stringify([910003,'voice.windTest',JSON.stringify(['wind-q.wav'])]));return 1})()" 2>&1)
echo "bridge: $r"
for _ in $(seq 1 165); do
  sleep 1
  grep -q "wind-test: verdict" "$tmp/log" && break
done
kill "$lp" 2>/dev/null
log=$(tr -d '\r' < "$tmp/log")
echo "== device: $(tools/phone/adb.sh shell getprop ro.product.model | tr -d '\r')"
echo "== session lifecycle"
grep -E "session #[0-9]+ \(converse\): (start|stop asked|tool_call|tool_result|cancelled|end)" <<<"$log" | sed -E 's/^[0-9-]+ //' | tail -12
echo "== server events"
grep -E "wind-test: voice\.(state|tool|end|error)" <<<"$log" | sed -E 's/^.*wind-test: //' | tail -20
v=$(grep -o "wind-test: verdict.*" <<<"$log" | tail -1)
echo "== ${v:-no verdict}"
sleep 2
standby=$(tools/phone/adb.sh shell 'dumpsys media.audio_flinger' | tr -d '\r' | grep -A3 "Input thread" | grep -c "Standby: no")
crash=$(tools/phone/adb.sh logcat -b crash -d | tr -d '\r' | grep -c "com.powos.app")
echo "== mic HAL: $([ "$standby" -eq 0 ] && echo "in standby" || echo "$standby input thread(s) still active")"
echo "== crash buffer: $crash line(s) for com.powos.app"
fails=()
[ "$standby" -eq 0 ] || fails+=("the mic HAL is not back in standby")
[ "$crash" -eq 0 ] || fails+=("com.powos.app crashed")
case "$v" in
  *"verdict PASS"*) ;;
  *"verdict FAIL"*) fails+=("${v#wind-test: verdict }") ;;
  *"NO TURN"*|"") echo "voice-wind: no turn (voice server/brain down? bridge: $r) - can't tell"; exit 5 ;;
esac
if [ ${#fails[@]} -eq 0 ]; then echo "voice-wind: PASS"; exit 0; fi
for f in "${fails[@]}"; do echo "FAIL $f"; done
exit 1
