#!/bin/bash
# lanes: emu phone
# tools/phone/verify/perf-screen-off.sh: an fps-meter recording that runs into a screen off (board task
# screen-slows-to-1-fps-and-keeps-getting-worse). The user's trace of 12-09 (perf-1796845416594) recorded 93 s of a
# screen that was off: the status bar's WebView (an overlay window, not hidden by the screen going off) still asked for
# frames that were never drawn, Chromium skipped its BeginFrames and rAF came ever slower - 60 ms, 213 ms at 35 s,
# 770 ms by 115 s - and the meter saved that as "slows to ~1 fps and keeps getting worse".
# The fix (StatusChrome.kt "system.screen" + the bar's page paused; fpsmeter.tsx seenChanged) ends the recording at the
# screen off. This: the meter's record clicked over CDP (a check's recording, __perfSource = "verify"), SCREEN_ON_S of
# the screen on, the screen put to sleep (KEYCODE_SLEEP, marked as the check's own input), then the new trace waited for
# (up to the meter's 120 s auto-stop + 15 s). PASS: the recording ended at the screen off (summary.ended) and no frame
# after the first SCREEN_ON_S + 1 s is > 100 ms. FAIL: the decay - the frames recorded with the screen off listed by 10 s.
# The emulator is woken again at the end; the phone is left asleep (never woken by key events - rule; it is the user's
# idle phone, it would sleep anyway).
#   perf-screen-off.sh [--round R]
set -u
here=$(cd "$(dirname "$0")" && pwd)
. "$here/e2e-lib.sh"
SCREEN_ON_S=${SCREEN_ON_S:-10}
e2e_args "$@"
e2e_init perf-screen-off
PDIRF=/data/data/com.powos.app/files/run/powos-ai-shared
newest() { sh_ "ls -t $PDIRF 2>/dev/null | grep -m1 '^perf-[0-9]*\.json$'"; }
METER0=
meter_back() { [ -n "$METER0" ] && ev "importShim('./bridge.ts').then(b=>b.powos.store.set('perf.meter',$METER0)).then(()=>'ok')" >/dev/null; METER0=; }
e2e_setup
METER0=$(ev 'importShim("./bridge.ts").then(b=>b.powos.store.get("perf.meter")).then(v=>JSON.stringify(v??null))')
case $METER0 in null|\{*) ;; *) METER0= ;; esac
log "perf.meter at start: ${METER0:-unreadable}"
ev "importShim('./bridge.ts').then(b=>b.powos.store.set('perf.meter',{on:true})).then(()=>'ok')" >/dev/null
for _ in 1 2 3 4 5 6 7 8 9 10; do [ "$(ev "!!document.querySelector('.fps-meter') && !document.querySelector('.fps-meter').hidden" statusbar)" = true ] && break; sleep 0.5; done

step record "the fps meter records, ${SCREEN_ON_S} s with the screen on, then the screen goes off"
BEFORE=$(newest)
ev "(window.__perfSource='verify',document.querySelector('.fps-meter').click(),'ok')" statusbar >/dev/null
for _ in 1 2 3 4 5 6 7 8 9 10; do sleep 0.4; [ "$(ev "document.querySelector('.fps-meter').classList.contains('rec')" statusbar)" = true ] && break; done
[ "$(ev "document.querySelector('.fps-meter').classList.contains('rec')" statusbar)" = true ] || { fail "the meter didn't start recording"; meter_back; e2e_finish; exit 1; }
pass "recording"
sleep "$SCREEN_ON_S"
chk sleep
sh_ "echo \$(( \$(date +%s) + 8 )) > /data/local/tmp/powos-selfinput; input keyevent KEYCODE_SLEEP" >/dev/null
OFF_AT=$SECONDS; log "screen off at t=$OFF_AT s"

# The trace: at once after the screen off (fixed), or at the 120 s auto-stop (the decay).
f=
while [ $((SECONDS - OFF_AT)) -lt $((135 - SCREEN_ON_S)) ]; do sleep 3; f=$(newest); [ -n "$f" ] && [ "$f" != "$BEFORE" ] && break; f=; done
step trace "the recording ends at the screen off, with no frames recorded while it is off"
if [ -z "$f" ]; then fail "no new perf trace in $((SECONDS - OFF_AT)) s after the screen off"
else
  "$A" exec-out "su -c 'cat $PDIRF/$f'" 2>/dev/null > "$OUT/rec.json"
  log "trace $f after $((SECONDS - OFF_AT)) s of screen off -> $OUT/rec.json"
  v=$(python3 -I - "$OUT/rec.json" "$SCREEN_ON_S" <<'PY'
import json, sys
d = json.load(open(sys.argv[1])); on = float(sys.argv[2]) * 1000 + 1000
s = d.get("summary") or {}; t = d.get("frameTimes") or []; dt = d.get("frameDeltas") or []
late = [(a, b) for a, b in zip(t, dt) if a > on]
by10 = {}
for a, b in late: by10.setdefault(int(a // 10000) * 10, []).append(b)
decay = " ".join(f"{k}s:{round(sum(v) / len(v))}ms" for k, v in sorted(by10.items()))
worst = max([b for _, b in late] or [0])
ok = bool(s.get("ended", "").startswith("screen off")) and worst <= 100
print(("PASS" if ok else "FAIL"), f"duration {round(s.get('durationMs', 0) / 1000, 1)} s, {s.get('frames')} frames, fps {s.get('fps')},",
      f"ended: {s.get('ended', 'not at the screen off')}; frames after {round(on / 1000)} s: {len(late)}, worst {worst} ms; mean by 10 s: {decay or 'none'}")
PY
)
  echo "RESULT: $v" | tee -a "$OUT/log.txt"
  case $v in PASS*) pass "${v#PASS }" ;; *) fail "${v#FAIL }" ;; esac
fi
if [ "${POWOS_DEVICE:-phone}" = emu ]; then sh_ "input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard" >/dev/null; sleep 2; fi
meter_back
e2e_finish
