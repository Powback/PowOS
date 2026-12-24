#!/bin/bash
# lanes: phone
# kwin-idle-popups.sh [OUT]: Linux notifications that come and go while nobody sees the Linux desktop are let go of by
# KWin (patch 0082). Before it, each closed popup stayed in a closing animation that never ran and kept one of Plasma's
# 4 buffers; from about the fourth on, plasmashell and kwin_wayland asked each other for a free one ~5,000 times a
# second - over one core, until the session restarted (12-24, home2-4.pftrace).
# Counts the closed windows KWin still holds (a KWin script: stackingOrder's deleted ones) before and after 6 silent
# notifications of 2 s. Not CPU: off screen plasmashell is frozen, and 0 % says nothing (that passed on the broken KWin).
# No touches, nothing opened. Exit: 0 passed; 1 FAIL; 5 can't run (no session).
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd); T=$here/..
OUT=${1:-$HOME/.cache/powos-verify/kwin-idle-popups-$(date +%m%d-%H%M)}; mkdir -p "$OUT"
cat > "$OUT/popups.sh" <<'S'
d=$(mktemp -d); trap 'kill $mon 2>/dev/null; rm -rf "$d"' EXIT
cat > "$d/count.js" <<'J'
const held = workspace.stackingOrder.filter((w) => w.deleted);
callDBus("org.freedesktop.Notifications", "/x", "powos.check", "Held", "held=" + held.length + " " + held.map((w) => w.resourceClass).join(","));
J
kw() { gdbus call --session -d org.kde.KWin -o /Scripting -m "org.kde.kwin.Scripting.$1" "${@:2}" >/dev/null; }
held() {
  local before; before=$(grep -c 'held=' "$d/bus.txt")
  kw loadScript "$d/count.js" "powos-held-$1" && kw start || return 5
  for _ in $(seq 30); do [ "$(grep -c 'held=' "$d/bus.txt")" -gt "$before" ] && break; sleep 0.1; done
  kw unloadScript "powos-held-$1"
  grep -o 'held=.*' "$d/bus.txt" | tail -1 | tr -d '"'
}
dbus-monitor --session "interface='powos.check'" > "$d/bus.txt" 2>&1 & mon=$!
sleep 1
echo "before $(held a)"
for i in 1 2 3 4 5 6; do
  notify-send -u low -t 2000 -h boolean:suppress-sound:true -h boolean:transient:true "PowOS check" "popup $i" || exit 5
  sleep 3
done
sleep 2
echo "after $(held b)"
S
"$T/user.sh" "$OUT/popups.sh" | tee "$OUT/result.txt"
n() { sed -n "s/^$1 held=\([0-9]*\).*/\1/p" "$OUT/result.txt"; }
a=$(n before) b=$(n after)
[ -n "$a" ] && [ -n "$b" ] || { echo "can't run: KWin gave no count"; exit 5; }
# One may still wait for the frame that was in flight as the desktop went out of sight.
[ $((b - a)) -le 1 ] || { echo "FAIL: KWin still holds $((b - a)) of 6 closed notifications"; exit 1; }
echo "PASS: KWin let go of the 6 closed notifications ($a held before, $b after)"
