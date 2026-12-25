#!/bin/bash
# A look at the phone that the link dropped is not a touch (12-25 10:32: checks stopped on a phone nobody had touched
# for 54 min): idle.sh marks it " unread", wl_touched asks again and only believes a real answer.
set -u
cd "$(dirname "$0")/../.." || exit 1
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
fail=0
is() { if [ "$2" = "$3" ]; then echo "PASS $1"; else echo "FAIL $1: got '$2', want '$3'"; fail=1; fi; }

cp tools/phone/idle.sh "$T/idle.sh"
adb() { printf '#!/bin/bash\n%s\n' "$1" > "$T/adb.sh"; chmod +x "$T/adb.sh"; }
adb 'exit 0'
is "no answer" "$("$T/idle.sh")" "idle=0 screen= act=0 unread"
adb 'case "$*" in *ensure*) echo "touch=3246"; echo " lastUserActivityTime=5 (9000 ms ago)"; echo " mWakefulness=Awake" ;; esac'
is "full answer" "$("$T/idle.sh")" "idle=3246 screen=Awake act=9"

# shellcheck source=/dev/null
. tools/phone/verify/window-lock.sh
WL_WOKE=$T/woke; echo "at=$(( $(date +%s) - 60 ))" > "$WL_WOKE"
mkdir "$T/p"
look() { printf '#!/bin/bash\n%s\n' "$1" > "$T/p/idle.sh"; chmod +x "$T/p/idle.sh"; if wl_touched "$T/p"; then echo touched; else echo no; fi; }
is "dropped look" "$(look 'echo "idle=0 screen= act=0 unread"')" no
is "idle since before the wake" "$(look 'echo "idle=3246 screen=Awake act=5"')" no
is "a real touch" "$(look 'echo "idle=3 screen=Awake act=3"')" touched
is "dropped, then a real touch" "$(look "[ -e '$T/n' ] && echo 'idle=3 screen=Awake act=3' || { : > '$T/n'; echo 'idle=0 screen= act=0 unread'; }")" touched
is "the watcher silent twice" "$(look 'echo "idle=4 screen=Awake act=4 unread"')" touched

# The Python checks' own touch test (lib/powcheck.py) decides the same.
py() { printf '#!/bin/bash\n%s\n' "$1" > "$T/p/idle.sh"; chmod +x "$T/p/idle.sh"
  POWCHECK_IDLE="$T/p/idle.sh" python3 -c 'import sys; sys.path.insert(0, "tools/phone/verify/lib"); import powcheck
p = powcheck.Phone(); p.t0 -= 60; print("touched" if p.touched() else "no")'; }
is "powcheck: dropped look" "$(py 'echo "idle=0 screen= act=0 unread"')" no
is "powcheck: idle since before the run" "$(py 'echo "idle=6502 screen=Awake act=5"')" no
is "powcheck: a real touch" "$(py 'echo "idle=3 screen=Awake act=3"')" touched
rm -f "$T/n"
is "powcheck: dropped, then a real touch" "$(py "[ -e '$T/n' ] && echo 'idle=3 screen=Awake act=3' || { : > '$T/n'; echo 'idle=0 screen= act=0 unread'; }")" touched
exit $fail
