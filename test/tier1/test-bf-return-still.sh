#!/bin/bash
# bf-return: a game that sat on a still screen before leaving ("launch: no new frame in 10 s") can't show "the first
# changed frame after the resume" - bf-lib step_resume reports NOTJUDGED (status 3) instead of FAIL resume-open-task,
# when everything else about the resume held and the caller opted in (bf-return-phone.sh); bf-return.sh then exits 3.
# 11-05 11:47 / 13:10 bf-return: still launch, thawed, same game, mapped, no frame -> "FAIL resume-open-task".
# Runs bf-lib's step_resume with its phone helpers stubbed, no phone.
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd); V=$ROOT/tools/phone/verify
pass=0 fail=0
ok() { if [ "$2" = "$3" ]; then pass=$((pass + 1)); else fail=$((fail + 1)); echo "FAIL $1: got '$2', want '$3'"; fi; }
fn=$(awk '/^step_resume\(\) \{/{f=1} f{print} f&&/^}/{exit}' "$V/bf-lib.sh")
ok "step_resume found" "$([ -n "$fn" ] && echo yes)" yes
# run <LAUNCH_STILL> <STILL_NOT_JUDGED> <frame: none|ms> <cgroup>: "<status>|<FAIL/NOTJUDGED/resume words>"
run() {
  bash -c '
    set -u; eval "$1"
    FAILS=""; W=0x4200001 GAME=Broforce RESUME_MS=10000 LAUNCH_STILL=$2 STILL_NOT_JUDGED=$3 FRAME=$4 CG=$5
    fail() { echo "FAIL $1: $2"; FAILS="$FAILS $1"; }
    touched() { :; }; pill() { :; }; watcher() { echo w; }; reaper() { echo 4001; }; now() { echo 0; }
    ms() { echo "$2"; }; mapped() { echo IsViewable; }; active() { echo 69206017; }; cg() { echo "$CG"; }
    first_change() { echo "$FRAME"; }; open_task() { echo "powos-open-task: task"; }
    step_resume open-task open_task 30 steam_app_274190; echo "rc=$?"' _ "$fn" "$@" |
    awk '/^rc=/{rc=substr($0,4)} /^(FAIL|NOTJUDGED|resume)/{split($0,a,":"); w=w a[1] ";"} END{print rc "|" w}'
}
ok "still launch, resumed, no frame: not judged" "$(run 1 1 none '')" "3|NOTJUDGED resume-open-task;"
ok "a launch that drew, no frame: FAIL" "$(run 0 1 none '')" "1|FAIL resume-open-task;"
ok "still launch but Steam left frozen: FAIL" "$(run 1 1 none /sys/fs/cgroup/powos/sleep/gui-11017)" "1|FAIL resume-open-task;"
ok "still launch, caller not opted in: FAIL" "$(run 1 0 none '')" "1|FAIL resume-open-task;"
ok "a changed frame: PASS" "$(run 1 1 420 '')" "0|resume (open-task);"
ok "frame past RESUME_MS: FAIL" "$(run 1 1 12000 '')" "1|FAIL resume-open-task;"
# the wiring: step_launch records the still screen, bf-return-phone opts in + carries it from launch to back, and
# bf-return.sh turns a NOTJUDGED with no FAIL into exit 3
ok "step_launch sets LAUNCH_STILL" "$(grep -c 'LAUNCH_STILL=\$(\[ "\$e" = none \]' "$V/bf-lib.sh")" 1
ok "bf-return-phone opts in" "$(grep -c '^STILL_NOT_JUDGED=1' "$V/bf-return-phone.sh")" 1
ok "bf-return-phone saves LAUNCH_STILL" "$(grep -c 'LAUNCH_STILL=%s' "$V/bf-return-phone.sh")" 1
ok "back marks status 3" "$(grep -c '\[ \$? = 3 \] && NJ=1' "$V/bf-return-phone.sh")" 1
tail=$(awk '/^finish$/{f=1} f' "$V/bf-return.sh")
ok "bf-return exits 3 on NOTJUDGED without FAIL" "$(printf '%s\n' "$tail" | grep -c "grep -q '^NOTJUDGED'")" 1
echo "test-bf-return-still: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
