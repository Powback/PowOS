#!/bin/bash
# test-queue-robust.sh: the verify queue's 12-01 robustness (the user: "the on device tests really suck"):
# (1) every pause ends - default 2 h, the pill's minutes, CLI --until - and a pause over 1 h with jobs waiting gives one
# line (the AI page's "pausedlong", the coordinator's mail); (2) the same SKIP reason 3 times -> "needs: <reason>" and
# add refuses another run; (3) jobs over 3 days old whose task is done are dropped; (4) `queue.sh status` is one line.
# Drives queue.sh's own helpers (the block between its "12-01 queue robustness" markers) + the wiring in the runner.
set -uo pipefail
src=$(cd "$(dirname "$0")/../.." && pwd)/tools/phone/verify/queue.sh
fns=$(sed -n '/^# --- 12-01 queue robustness/,/^# --- end 12-01 queue robustness/p' "$src")
dj=$(sed -n '/^drop_job() {/,/echo "dropped queued .*; }$/p' "$src")
[ -n "$fns" ] && [ -n "$dj" ] || { echo "FAIL couldn't find the 12-01 helpers / drop_job in queue.sh"; exit 1; }
eval "$fns"; eval "$dj"
T=$(mktemp -d "${TMPDIR:-/tmp}/q-robust.XXXXXX"); trap 'rm -rf "$T"' EXIT
Q=$T/q; E=$Q/emu; mkdir -p "$Q/done" "$E"
fails=0; ok() { echo "PASS $1"; }; bad() { echo "FAIL $1${2:+ - $2}"; fails=$((fails + 1)); }
expect() { [ "$2" = "$3" ] && ok "$1" || bad "$1" "got '$2', want '$3'"; }
now=1764590400   # 2025-12-01 12:00 UTC

# (1) pause ends
expect "no --until: 2 h default end" "$(pause_end "" $now)" $((now + 7200))
expect "QUEUE_PAUSE_DEFAULT_S" "$(QUEUE_PAUSE_DEFAULT_S=60 pause_end "" $now)" $((now + 60))
expect "the pill's minutes (45)" "$(pause_end 45 $now)" $((now + 2700))
expect "30m" "$(pause_end 30m $now)" $((now + 1800))
expect "+2h" "$(pause_end +2h $now)" $((now + 7200))
expect "never" "$(pause_end never $now)" 0
expect "an epoch" "$(pause_end 1764600000 $now)" 1764600000
t=$(pause_end 23:59 $now); [ -n "$t" ] && [ "$t" -gt "$now" ] && [ "$t" -le $((now + 86400)) ] && ok "HH:MM is the next such time" || bad "HH:MM" "$t"
pause_end bogus $now >/dev/null && bad "a bad spec is refused" || ok "a bad spec is refused"

pause_write "the phone" "Phone checks paused" "" $now
grep -q "^until_s=$((now + 7200))$" "$Q/paused" && ok "the pill's plain x writes an end (until_s)" || bad "pause_write until_s" "$(cat "$Q/paused")"
pause_over $((now + 7199)) && bad "not over before its end" || ok "not over before its end"
[ -e "$Q/paused" ] || bad "the pause file stays before its end"
pause_over $((now + 7200)) && [ ! -e "$Q/paused" ] && ok "over at its end: removed" || bad "pause over at its end"
grep -q "ended by itself" "$Q/runner.log" && ok "runner.log says the pause ended" || bad "runner.log line"

printf 'who=x\nwhy=y\nuntil=\nat=%s\n' $now > "$Q/paused"   # an old-format pause (11-30: the pill's, no until)
pause_over $((now + 7200)) && ok "an old pause without until_s ends after the default too" || bad "old pause ends"
pause_write cli "hold" never $now
pause_over $((now + 86400 * 3)) && bad "--until never stays" || ok "--until never stays"

# long pause line: over 1 h, jobs waiting
pause_write "the phone" "Phone checks paused" "" $now
pause_long $((now + 3600)) >/dev/null && bad "no line with nothing waiting" || ok "no long-pause line with nothing waiting"
printf 'task=a\nqt=%s\ncmd=(true)\n' $now > "$Q/20251201-120000-1-a.job"
pause_long $((now + 3599)) >/dev/null && bad "no line under 1 h" || ok "no long-pause line under 1 h"
l=$(pause_long $((now + 4320))); [[ $l == "phone checks paused 1 h 12 min by the phone"*"1 waiting"* ]] && ok "long pause line: $l" || bad "long pause line" "$l"

# (2) SKIP streaks
expect "1st SKIP" "$(skip_note t1 chk 'test error (rc 5): adb timed out after 15 s')" 1
expect "2nd SKIP, other numbers = same reason" "$(skip_note t1 chk 'test error (rc 5): adb timed out after 30 s')" 2
skip_needs t1 chk >/dev/null && bad "not yet needs: at 2" || ok "no needs: at 2"
expect "3rd SKIP" "$(skip_note t1 chk 'test error (rc 5): adb timed out after 9 s')" 3
n=$(skip_needs t1 chk); [[ $n == *"adb timed out"* ]] && ok "needs: $n" || bad "skip_needs at 3" "$n"
skip_needs t1 other >/dev/null && bad "another check isn't affected" || ok "another check isn't affected"
expect "another reason starts at 1" "$(skip_note t1 chk 'killed (rc 137)')" 1
skip_note t1 chk 'killed (rc 137)' >/dev/null; skip_note t1 chk 'killed (rc 137)' >/dev/null
skip_needs t1 chk >/dev/null && ok "3x killed -> needs" || bad "3x killed -> needs"
expect "a verdict clears the streak" "$(skip_note t1 chk '')" 0
skip_needs t1 chk >/dev/null && bad "cleared" || ok "a PASS/FAIL clears needs:"
expect "SKIP phone in use is never counted" "$(skip_note t1 chk 'phone in use')" 0

# (3) stale jobs
mk() { printf 'task=%s\nqt=%s\ncmd=(true)\n' "$2" "$3" > "$Q/$1.job"; }
rm -f "$Q"/*.job
mk old-done done-task $((now - 4 * 86400)); mk old-open open-task $((now - 4 * 86400)); mk new-done done-task $((now - 86400))
drop_stale "$(printf 'done-task\nother\n')" $now >/dev/null
[ ! -f "$Q/old-done.job" ] && [ -f "$Q/cancelled/old-done.job" ] && ok "a 4-day-old job of a done task is dropped (cancelled/)" || bad "stale done job dropped" "$(ls "$Q" "$Q/cancelled" 2>&1)"
[ -f "$Q/old-open.job" ] && ok "an old job of an open task stays" || bad "old open job stays"
[ -f "$Q/new-done.job" ] && ok "a 1-day-old job of a done task stays" || bad "young done job stays"
grep -q "^dropped=stale.*4.*days" "$Q/cancelled/old-done.job" && ok "the drop says why" || bad "drop reason"
drop_stale "" $now; [ -f "$Q/old-open.job" ] && ok "no board answer: nothing dropped" || bad "no board answer"

# (4) status line
runner_up() { return 0; }
rm -f "$Q/paused"; echo "20251201-1-x $((now - 125))" > "$Q/running"
s=$(status_line $now); [[ $s == "queue: running (20251201-1-x, 2m) · 2 waiting · oldest 4d0h" ]] && ok "status: $s" || bad "status line" "$s"
pause_write "agent-x" "kernel flash" 2h $((now - 600))
s=$(status_line $now); [[ $s == "queue: paused (by agent-x: kernel flash, 10m so far, until "*") · 2 waiting · oldest 4d0h" ]] && ok "status paused: $s" || bad "status paused" "$s"
# waiting: window_lock's reason (wl_say -> <queue>/waitwhy) - a PIN keyguard says so (12-09)
rm -f "$Q/paused" "$Q/running"; echo "phone locked with PIN - waiting for the user to unlock" > "$Q/waitwhy"
s=$(status_line $now); [[ $s == "queue: waiting (phone locked with PIN - waiting for the user to unlock) · 2 waiting · oldest 4d0h" ]] && ok "status waiting says why: $s" || bad "status waiting why" "$s"
rm -f "$Q/waitwhy"
runner_up() { return 1; }; rm -f "$Q/paused" "$Q"/*.job
expect "status idle, empty" "$(status_line $now)" "queue: idle · 0 waiting · oldest -"
[ "$(wc -l <<<"$(status_line $now)" | tr -d ' ')" = 1 ] && ok "status is one line" || bad "one line"

# The runner and add use them (the runner itself needs a phone).
for w in 'pause_over "$(date +%s)" &&' 'pause_long "$(date +%s)")' 'drop_stale "$di"' 'skip_note "$task"' 'skip_needs "$task" "$name"' 'needs: ' 'status_line "$(date +%s)" ;;' 'pause_write "the phone"' 'pausedlong' '> "$Q/running"' 'check not runnable (rc $rc)' "isn't on origin/\$BASE" 'quality.py" --days 1'; do
  grep -qF -- "$w" "$src" && ok "wired: $w" || bad "wired: $w"
done
bash -n "$src" && ok "queue.sh parses" || bad "queue.sh parses"
[ $fails = 0 ] && echo "PASS test-queue-robust" || { echo "FAIL test-queue-robust: $fails"; exit 1; }
