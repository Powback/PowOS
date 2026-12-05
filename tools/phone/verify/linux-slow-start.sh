#!/bin/bash
# lanes: phone
# linux-slow-start.sh [OUT]: (Mac side; queue it: queue.sh add <task> tools/phone/verify/linux-slow-start.sh) a Linux
# launch slower than powos-open-task's WAIT_S (an x86 app under FEX: the user 12-05, "shown as FAILED while it is still
# starting") is never ended while its process tree runs. This checkout's powos-open-task runs in the phone's session (a
# copy in /var/tmp - nothing installed) as RootedGuest.openAsTask runs it, on a command with no window that lives
# SLOW_S (45) s: past WAIT_S it says "desktop" and STAYS (no "failed" while the tree runs), and once the tree ends it says
# "failed: exited 0" within GONE_GRACE_S + 2 s and exits 3 - the caller's ("apps.launchfailed") only failure. No window,
# no touch, nothing on screen: the "desktop" line goes to this check's file, not to the PowOS app.
# Exit: 0 PASS; 1 FAIL; 5 ENV.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd); T=$here/..; A="$T/adb.sh"
SLOW_S=${SLOW_S:-45}
OUT=${1:-$HOME/.cache/powos-verify/linux-slow-start-$(date +%m%d-%H%M)}; mkdir -p "$OUT"
. "$here/base.sh"
O=/data/local/tmp/powos-slow-start.out
cleanup() { sh_ "rm -f /data/local/tmp/powos-open-task-slow /data/powos/root/var/tmp/powos-open-task-slow $O"; }
trap cleanup EXIT
[ -n "$(sh_ "pidof kwin_wayland")" ] || { echo "SKIP: KWin isn't running in the session"; exit 5; }
"$A" push "$here/../../../targets/android/session/powos-open-task" /data/local/tmp/powos-open-task-slow >/dev/null \
  || { echo "FAIL setup: can't push powos-open-task"; exit 1; }
sh_ "install -m 755 /data/local/tmp/powos-open-task-slow /data/powos/root/var/tmp/powos-open-task-slow"
rsh <<SH
rm -f $O
WAYLAND_DISPLAY=wayland-0 setsid sh /data/powos/powos-run.sh "/var/tmp/powos-open-task-slow --app-id powos-slow-start-check -- 'sleep $SLOW_S'; echo rc=\\\$?" </dev/null > $O 2>&1 &
SH
t0=$(date +%s); desktop=""; failed=""; rc=""; early=""
while [ $(( $(date +%s) - t0 )) -lt $((SLOW_S + 20)) ]; do
  o=$(sh_ "cat $O"); now=$(( $(date +%s) - t0 ))
  [ -z "$desktop" ] && grep -q '^powos-open-task: desktop' <<<"$o" && desktop=$now
  [ -z "$failed" ] && grep -q '^powos-open-task: failed' <<<"$o" && failed=$now && [ $now -lt $((SLOW_S - 1)) ] && early=1
  rc=$(sed -n 's/^rc=//p' <<<"$o" | tail -1); [ -n "$rc" ] && break
  sleep 1
done
echo "$o" > "$OUT/helper.out"
echo "desktop at ${desktop:--} s, failed at ${failed:--} s, rc=${rc:--} (tree lived $SLOW_S s)"
[ -z "$early" ] || { echo "FAIL: the launch was ended (failed) at $failed s while its process tree still ran ($SLOW_S s)"; exit 1; }
[ -n "$desktop" ] || { echo "FAIL: no \"desktop\" past WAIT_S: the helper's slow start isn't there - $OUT/helper.out"; exit 1; }
[ -n "$failed" ] && [ "$failed" -le $((SLOW_S + 6)) ] || { echo "FAIL: no \"failed\" within GONE_GRACE_S of the tree's end - $OUT/helper.out"; exit 1; }
[ "$rc" = 3 ] || { echo "FAIL: the helper exited ${rc:-never} (want 3: failed) - $OUT/helper.out"; exit 1; }
echo "PASS: no window for $SLOW_S s with its tree alive: \"desktop\" at $desktop s, the helper stayed, \"failed: exited 0\" at $failed s once the tree ended (exit 3)"
