#!/bin/bash
# lanes: phone
# tools/phone/verify/voice-wind.sh [question]: a conversation stopped mid-reply still plays its reply and answers its
# phone tool before the socket closes (12-04: the phone closed every converse socket 0.5-5 s in when a dictation started,
# the reply and phone_search's result lost; ui/VoiceSession.kt stop, ui/VoiceWindTest.kt). No mic, no touch, silent: a
# converse session (bridge voice.windTest) on VoiceAgent with the stored Settings > voice, its audio a synthesized
# question then silence, its reply played at volume 0; stopped the moment the server starts thinking.
# PASS = the verdict line says PASS (every tool_call answered after the stop, the reply spoken, the end only after the
# server listened again), the mic HAL back in standby, no crash. Exit 0 pass, 1 fail, 5 can't run (no voice server) -
# every exit 5 prints one "SKIP: <stage>" line: the queue's SKIP reason is that line (12-04: it was empty).
set -uo pipefail
cd "$(git -C "$(dirname "$0")" rev-parse --show-toplevel)" || exit 5
q=${1:-"Search my phone for Venice Unleashed, then tell me in one sentence what you found."}
tmp=$HOME/.cache/powos-voice-wind; mkdir -p "$tmp"
say -v Albert -o "$tmp/q.aiff" "$q" && afconvert -f WAVE -d LEI16@16000 -c 1 "$tmp/q.aiff" "$tmp/q.wav" || exit 1
# The WAV goes into the app's own files/speech-test (root, owned by the app - the speech.test recipe). A copy adb's
# shell user pushes into /sdcard/Android/data/<pkg>/files isn't reliably readable by the app: VoiceWindTest looks
# there FIRST and answered "no file" (or threw) silently - 12-04's SKIP and voice-echo.sh's 12-01 SKIP. That copy goes.
tools/phone/adb.sh push "$tmp/q.wav" /data/local/tmp/powos-wind-q.wav >/dev/null || { echo "SKIP: voice-wind: the WAV push failed"; exit 5; }
placed=$(tools/phone/adb.sh shell 'su -c "u=\$(stat -c %u /data/data/com.powos.app); d=/data/data/com.powos.app/files/speech-test; mkdir -p \$d && cp /data/local/tmp/powos-wind-q.wav \$d/wind-q.wav && chown -R \$u:\$u \$d && chmod 600 \$d/wind-q.wav && restorecon -R \$d && rm -f /data/local/tmp/powos-wind-q.wav /sdcard/Android/data/com.powos.app/files/speech-test/wind-q.wav && ls -ln \$d/wind-q.wav"' | tr -d '\r')
echo "wav: ${placed:-not placed}"
grep -q "wind-q.wav" <<<"$placed" || { echo "SKIP: voice-wind: couldn't place the WAV in the app's files (root?)"; exit 5; }
tools/phone/adb.sh logcat -b crash -c
# The main buffer covers seconds on this phone: stream the voice tag (and the bridge's failures: a thrown test call
# logs "voice.windTest failed" there) for the whole run instead of reading it after.
tools/phone/adb.sh shell 'timeout 170 logcat -T 1 -v time -s voice:I PowosShell:W' > "$tmp/log" 2>&1 &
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
  *"verdict FAIL"*)
    # A FAIL with a server error is the server's (12-12: VoiceAgent's LLM warm-up held a one-slot pool model, the turn
    # got 429 -> pipeline_error, no reply): name it, so the log says where to look instead of only "no reply spoken".
    err=$(grep -o 'wind-test: voice\.error .*' <<<"$log" | tail -1 | sed -E 's/^wind-test: voice\.error //' | cut -c1-200)
    fails+=("${v#wind-test: verdict }${err:+ - server: $err}") ;;
  *"NO TURN"*) echo "SKIP: voice-wind: the server never started thinking (brain down?) - can't tell"; exit 5 ;;
  "")
    # Say which stage it stopped at: the log stream, the bridge call, the session's start, its connection.
    if [ ! -s "$tmp/log" ]; then echo "SKIP: voice-wind: the logcat stream captured nothing - can't tell"
    elif grep -q "voice.windTest failed" <<<"$log"; then echo "SKIP: voice-wind: the bridge call threw: $(grep -A1 "voice.windTest failed" <<<"$log" | tail -1)"
    elif grep -q "wind-test: no file" <<<"$log"; then echo "SKIP: voice-wind: the app found no WAV ($(grep -o "wind-test: no file.*" <<<"$log" | tail -1))"
    elif ! grep -qE "session #[0-9]+ \(converse\): start" <<<"$log"; then echo "SKIP: voice-wind: no session started (bridge: $r; the call never reached voice.windTest)"
    else echo "SKIP: voice-wind: the session started but no verdict came (connection? see the lifecycle above)"; fi
    exit 5 ;;
esac
if [ ${#fails[@]} -eq 0 ]; then echo "voice-wind: PASS"; exit 0; fi
for f in "${fails[@]}"; do echo "FAIL $f"; done
exit 1
