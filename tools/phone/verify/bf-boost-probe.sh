#!/system/bin/sh
# bf-boost-probe.sh <since epoch> (phone, root; pushed and run by bf-coldstart.py): the game boost's evidence for a
# launch (docs/research/game-launch-time.md 11-11: the LPROF clocks alone can't tell "the holder never engaged" from
# "category_4 at a hot gear" from "a hook APK without reevaluateOnMarker"): the holder's log, the oplus-hook APK on the
# phone, when com.oplus.battery started, every vendor category evaluation and hook line since the check began.
# Read-only (Android side: the holder's own log, dumpsys, ps, logcat). Was a heredoc inside bf-coldstart.sh.
set -u
since=${1:?usage: bf-boost-probe.sh <since epoch>}
S=/data/powos/state/game-boost; from=$(date -d @$since '+%F %T' 2>/dev/null || echo 0)
awk -v f="$from" '($1 " " $2) >= f' $S/log 2>/dev/null | tail -n 30 | sed 's/^/holder /'
echo "hook $(dumpsys package com.powos.oplushook 2>/dev/null | grep -m2 -E 'versionName|lastUpdateTime' | tr -s ' ' | tr '\n' ' ')"
echo "battery_started $(ps -A -o STIME,NAME 2>/dev/null | grep -m1 ' com.oplus.battery$')"
logcat -d -b all -v epoch -t $since.0 2>/dev/null | grep -E 'ThermalControllHandler: tempLevel|PowOS-oplushook' | tail -n 12 | sed 's/^ */vendor /'
# The hook's own lines survive in Vector's module log (logcat's 256 KiB main buffer holds ~1 min: 11-11 21:30 "category: -"
# was the wrap, the hook had answered appType 4); the clamp now, after the run, shows a cap that no category lifts.
fromv=$(echo "$from" | tr ' ' T)
cat /data/adb/lspd/log/modules_*.log 2>/dev/null | grep 'PowOS-oplushook: gameClass' | awk -v f="$fromv" '$2 >= f' | tail -n 6 | sed 's/^/hooklog /'
echo "clamp_after $(for p in /sys/devices/system/cpu/cpufreq/policy*; do printf '%s=%s/%s ' "${p##*/}" "$(cat $p/scaling_max_freq)" "$(cat $p/cpuinfo_max_freq)"; done)"
