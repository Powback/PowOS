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
# (up to the meter's 120 s auto-stop + 15 s). PASS: the recording ended at the screen off - summary.ended "screen off"
# (the host's "system.screen" won) or "page hidden" (StatusChrome's web.onPause() won: the same moment) - only the
# screen off ends a recording that way, and its length (reported against the record-tap-to-sleep-key time) is not
# judged: on a loaded emulator the key took 4.7 s to reach SCREEN_OFF (12-11 10:23:26 "Going to sleep" -> 10:23:31).
# FAIL: the decay - it ran on to the 120 s cap, the frames recorded with the screen off listed by 10 s.
# The frames while the screen is still on are judged on the phone only (p50 >= 30 fps). The emulator's are reported,
# not judged: its GPU is the Mac's, shared and headless (-gpu host, ANGLE), and under host load a window's frame stalls
# in HWUI's command phase for seconds (12-11: 2 frames in 17 s, native "command" 2113 ms, a 4.7 s long animation frame
# with 0 ms blocking; minutes later the same bar measured 60 fps idle and ~30 fps recording) - the Mac's load, not the
# bar's. The 12-09 emulator run (p50 59.9 fps) failed only on its label and one 883 ms frame with the screen still on.
# The emulator is woken again at the end; the phone is left asleep (never woken by key events - rule; it is the user's
# idle phone, it would sleep anyway).
# --stay-on: the other half - a full 2 min recording (the meter's own 120 s stop) with the screen left on must NOT decay
# (perf-decay.py: the median frame of its last 30 s against its first 30 s). Journey "perf-screen-on".
#   perf-screen-off.sh [--stay-on] [--round R]
set -u
here=$(cd "$(dirname "$0")" && pwd)
. "$here/e2e-lib.sh"
SCREEN_ON_S=${SCREEN_ON_S:-10}
STAY=; [ "${1:-}" = --stay-on ] && { STAY=1; shift; }
e2e_args "$@"
e2e_init "perf-screen-$([ -n "$STAY" ] && echo on || echo off)"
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

step record "the fps meter records, $([ -n "$STAY" ] && echo "2 min with the screen left on" || echo "${SCREEN_ON_S} s with the screen on, then the screen goes off")"
BEFORE=$(newest)
REC_AT=$SECONDS
ev "(window.__perfSource='verify',document.querySelector('.fps-meter').click(),'ok')" statusbar >/dev/null
for _ in 1 2 3 4 5 6 7 8 9 10; do sleep 0.4; [ "$(ev "document.querySelector('.fps-meter').classList.contains('rec')" statusbar)" = true ] && break; done
[ "$(ev "document.querySelector('.fps-meter').classList.contains('rec')" statusbar)" = true ] || { fail "the meter didn't start recording"; meter_back; e2e_finish; exit 1; }
pass "recording"
if [ -n "$STAY" ]; then
  f=
  while [ $((SECONDS - REC_AT)) -lt 140 ]; do sleep 5; chk record; f=$(newest); [ -n "$f" ] && [ "$f" != "$BEFORE" ] && break; f=; done
  step trace "two minutes with the screen on: the frames don't get slower"
  if [ -z "$f" ]; then fail "no new perf trace in $((SECONDS - REC_AT)) s of recording"
  else
    "$A" exec-out "su -c 'cat $PDIRF/$f'" 2>/dev/null > "$OUT/rec.json"
    log "trace $f -> $OUT/rec.json"
    v=$(python3 -I "$here/perf-decay.py" "$OUT/rec.json" "${POWOS_DEVICE:-phone}")
    echo "RESULT: $v" | tee -a "$OUT/log.txt"
    case $v in PASS*) pass "${v#PASS }" ;; *) fail "${v#FAIL }" ;; esac
  fi
  meter_back
  e2e_finish
  exit
fi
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
  v=$(python3 -I - "$OUT/rec.json" "$SCREEN_ON_S" "$((OFF_AT - REC_AT))" "${POWOS_DEVICE:-phone}" <<'PY'
import json, sys
d = json.load(open(sys.argv[1])); on = float(sys.argv[2]) * 1000 + 1000; off = float(sys.argv[3]) * 1000; emu = sys.argv[4] == "emu"
s = d.get("summary") or {}; t = d.get("frameTimes") or []; dt = d.get("frameDeltas") or []
late = [(a, b) for a, b in zip(t, dt) if a > on]
by10 = {}
for a, b in late: by10.setdefault(int(a // 10000) * 10, []).append(b)
decay = " ".join(f"{k}s:{round(sum(v) / len(v))}ms" for k, v in sorted(by10.items()))
worst = max([b for _, b in late] or [0])
ended = s.get("ended") or ""
at_off = ended.startswith(("screen off", "page hidden"))
p50 = (s.get("fps") or {}).get("p50") or 0
on_ok = emu or p50 >= 30
why = "" if at_off and on_ok else " - ran on past the screen off" if not at_off else " - under 30 fps with the screen on"
note = "; screen-on fps not judged on the emulator (the Mac's shared GPU)" if emu else ""
print("PASS" if at_off and on_ok else "FAIL", f"duration {round(s.get('durationMs', 0) / 1000, 1)} s, {s.get('frames')} frames, fps {s.get('fps')},",
      f"sleep key at ~{round(off / 1000)} s, ended: {ended or 'not at the screen off'}; frames after {round(on / 1000)} s: {len(late)}, worst {worst} ms; mean by 10 s: {decay or 'none'}{note}{why}")
PY
)
  echo "RESULT: $v" | tee -a "$OUT/log.txt"
  case $v in PASS*) pass "${v#PASS }" ;; *) fail "${v#FAIL }" ;; esac
fi
if [ "${POWOS_DEVICE:-phone}" = emu ]; then sh_ "input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard" >/dev/null; sleep 2; fi
meter_back
e2e_finish
