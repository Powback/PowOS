#!/bin/bash
# lanes: phone
# tools/phone/verify/home-start.sh: home is ready within 5 s (median) after PowOS restarts, five times, with none of the
# page's modules left to compile on the phone (/_pack/app's x-powos-stale is []: 12-24, four stale files cost 2 s a start).
# It ends com.powos.app each time, so the phone must be free (the queue's window). Exit 0 PASS, 1 FAIL.
set -uo pipefail
cd "$(dirname "$0")/../../.." || exit 1
unset POWOS_DEVICE PHONE_SERIAL
. tools/phone/verify/window-lock.sh
A=tools/phone/adb.sh
ts='' stale=0
for i in 1 2 3 4 5; do
  $A shell "$(self_input_for 14)input keyevent KEYCODE_WAKEUP; $WL_UNLOCK_SH; su -c 'kill \$(pidof com.powos.app)'; sleep 16" >/dev/null 2>&1
  r=
  for _ in 1 2 3; do
    r=$(CDP_FWD_CACHE_S=0 CDP_TIMEOUT_S=25 tools/phone/cdp.sh eval index.html 'fetch("/_pack/app").then(p=>[window.__powosBoot.readyMs,Math.round(performance.now()),"stale",p.headers.get("x-powos-stale"),"tsx",performance.getEntriesByType("resource").filter(e=>/\.tsx?(\?|$)/.test(e.name)&&e.startTime<60000).length].join(" "))' 2>&1 | tail -1 | tr -d '"')
    [[ "$r" =~ ^[0-9] ]] && break; sleep 3
  done
  echo "start $i: $r"; ts="$ts ${r%% *}"; case "$r" in *"stale [] "*|[!0-9]*|"") ;; *) stale=1 ;; esac
done
med=$(tr ' ' '\n' <<<"$ts" | grep -E '^[0-9]' | sort -n | awk '{a[NR]=$1} END{print int(a[int((NR+1)/2)])}')
echo "ready ms:$ts - median $med"
[ "${med:-0}" -gt 0 ] || { echo "FAIL: no start measured"; exit 1; }
[ "$stale" = 0 ] || { echo "FAIL: modules left to compile on the phone (x-powos-stale above)"; exit 1; }
[ "$med" -le 5000 ] || { echo "FAIL: home ready in $med ms (want <= 5000)"; exit 1; }
echo "PASS: home ready in $med ms (median of 5 app restarts)"
