#!/bin/bash
# lanes: phone
# kwin-idle-popups.sh [OUT]: Linux notifications that come and go while no Linux desktop is on screen leave KWin and
# Plasma idle (KWin patch 0082). Before it, each closed popup kept a buffer in a closing animation that never ran; from
# about the fourth on, plasmashell and kwin_wayland asked each other for a free one ~5,000 times a second - over one
# core, in every app, until the session restarted (12-24, home2-4.pftrace).
# Sends 8 silent low-urgency notifications (2 s each), waits for them to go, then reads both processes' CPU over 10 s.
# No touches, nothing opened. Exit: 0 passed; 1 FAIL; 5 can't run (no session).
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd); T=$here/..
OUT=${1:-$HOME/.cache/powos-verify/kwin-idle-popups-$(date +%m%d-%H%M)}; mkdir -p "$OUT"
MAX=${MAX_PCT:-15}
cat > "$OUT/send.sh" <<'S'
for i in 1 2 3 4 5 6 7 8; do
  notify-send -u low -t 2000 -h boolean:suppress-sound:true -h boolean:transient:true "PowOS check" "popup $i" || exit 5
  sleep 3
done
S
cat > "$OUT/cpu.sh" <<'S'
t() { for n in plasmashell kwin_wayland; do p=$(pgrep -x "$n" | head -1); [ -n "$p" ] || exit 5; awk '{print $14+$15}' "/proc/$p/stat"; done; }
a=$(t) || exit 5; sleep 10; b=$(t) || exit 5
# 100 ticks a second over 10 s: a tenth of the difference is percent of one core.
paste -d' ' <(echo "$a") <(echo "$b") | awk '{printf "%d ", ($2-$1)/10}'
S
before=$("$T/root.sh" "$OUT/cpu.sh" | tail -1) || { echo "can't run: no Linux session"; exit 5; }
"$T/user.sh" "$OUT/send.sh" || { echo "can't run: notify-send failed"; exit 5; }
sleep 5
read -r plasma kwin < <("$T/root.sh" "$OUT/cpu.sh" | tail -1)
echo "plasmashell / kwin_wayland CPU, % of a core: before $before, after 8 popups $plasma $kwin" | tee "$OUT/result.txt"
[ "${plasma:-999}" -le "$MAX" ] && [ "${kwin:-999}" -le "$MAX" ] || { echo "FAIL: busy after the popups went (want <= $MAX % each)"; exit 1; }
echo "PASS: both idle after 8 notifications came and went"
