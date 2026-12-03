#!/bin/bash
# test-emu-warm-skip.sh: the emulator lane's warm skip (tools/phone/verify/queue-emu.sh warm_skip/job_needs): a running
# emulator whose build has every waiting job's commit isn't started again (12-03: `emu start` on a running emulator
# cost 92 s of a /bin/echo job). Also queue.sh's lanes_marker on a binary command (/bin/echo: awk's "towc: multibyte
# conversion failure").
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
T=$(mktemp -d "${TMPDIR:-/tmp}/emu-warm-skip.XXXXXX"); trap 'rm -rf "$T"' EXIT
fails=0
ok() { echo "ok - $*"; }
no() { echo "FAIL - $*"; fails=$((fails + 1)); }
fn_of() { awk -v n="$2" '$0 ~ "^"n"\\(\\) *\\{" {on=1} on {print} on && /^}/ {exit}' "$1"; }

Q=$ROOT/tools/phone/verify/queue-emu.sh
for f in warm_skip job_needs idle_wait; do b=$(fn_of "$Q" $f); [ -n "$b" ] || no "queue-emu.sh: no $f"; eval "$b"; done

ER=$T/repo; E=$T/emu; git init -q "$ER"
c() { git -C "$ER" -c user.email=t@t -c user.name=t commit -q --allow-empty -m "$1"; git -C "$ER" rev-parse HEAD; }
A=$(c a); B=$(c b); git -C "$ER" checkout -q -b side "$A"; C=$(c c)
X=0123456789abcdef0123456789abcdef01234567   # a commit this checkout doesn't know (an unpushed one)

warm_skip "" && no "no emulator commit skipped start" || ok "no emulator commit: start"
warm_skip "$X" "$A" && no "an unknown emulator commit skipped start" || ok "unknown emulator commit: start"
warm_skip "$B" && ok "warm, no needs: skip" || no "warm, no needs: started"
warm_skip "$B" "$A" "$B" "" && ok "warm with every job's commit: skip" || no "warm with every commit: started"
warm_skip "$A" "$B" && no "a job newer than the emulator's build skipped start" || ok "newer job: start"
warm_skip "$B" "$A" "$C" && no "a job off another line skipped start" || ok "job not in the build: start"
warm_skip "$B" "$X" && ok "unknown job commit counts as had (as the ship wait)" || no "unknown job commit: started"

mkdir -p "$E"
printf 'task=a\nneed=%s\ncmd=(true)\n' "$A" > "$E/1.job"; printf 'task=b\nneed=\ncmd=(true)\n' > "$E/2.job"
[ "$(job_needs | grep -c .)" = 1 ] && [ "$(job_needs)" = "$A" ] && ok "job_needs reads need= lines" || no "job_needs: $(job_needs)"
# shellcheck disable=SC2046
warm_skip "$B" $(job_needs) && ok "jobs' needs in the build: skip" || no "jobs' needs in the build: started"
EMU_IDLE_GRACE_S=0 idle_wait && ok "idle_wait: a waiting job returns 0" || no "idle_wait missed a waiting job"
rm -f "$E"/*.job; EMU_IDLE_GRACE_S=0 idle_wait && no "idle_wait: empty queue returned 0" || ok "idle_wait: empty queue ends"

grep -q '^warm)' "$ROOT/tools/emu/emu.sh" && ok "emu.sh has warm" || no "emu.sh: no warm subcommand"

eval "$(grep '^lanes_marker()' -A1 "$ROOT/tools/phone/verify/queue.sh")"
out=$(lanes_marker /bin/echo 2>&1); rc=$?
[ $rc = 0 ] && [ -z "$out" ] && ok "lanes_marker: a binary has no marker, no awk error" || no "lanes_marker /bin/echo: rc=$rc '$out'"
printf '#!/bin/bash\n# lanes: phone emu\n' > "$T/x.sh"
[ "$(lanes_marker "$T/x.sh")" = "phone emu" ] && ok "lanes_marker: a script's marker" || no "lanes_marker x.sh: $(lanes_marker "$T/x.sh")"

[ $fails = 0 ] && echo "PASS test-emu-warm-skip" || { echo "FAIL test-emu-warm-skip ($fails)"; exit 1; }
