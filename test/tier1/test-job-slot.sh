#!/usr/bin/env bash
# test/tier1/test-job-slot.sh
# tools/jobs/job.sh job_slot against a fake pow-slot: what a run books, that a ship never waits, one slot per process
# tree, and that a run goes ahead without one.
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
D=$(mktemp -d); trap 'rm -rf "$D"' EXIT
pass=0 fail=0
ok() { if [ "$2" = "$3" ]; then pass=$((pass + 1)); echo "  ✓ $1"; else fail=$((fail + 1)); echo "  ✗ $1: got '$2', want '$3'"; fi; }
cat > "$D/pow-slot" <<'SH'
#!/usr/bin/env bash
echo "$*" >> "$LOG"; [ -n "${NONE:-}" ] || echo pow-slot-x
SH
chmod +x "$D/pow-slot"
export LOG="$D/log" POW_SLOT="$D/pow-slot"
run() { : > "$LOG"; env "${@:3}" bash -c '. "$1/tools/jobs/job.sh"; JOB_CTX=$3; job_slot "$2"; job_slot "$2"; echo "$? ${JOB_SLOT:-}"' _ "$ROOT" "$1" "$2"; }
ok "gate gets a slot" "$(run gate pow58 A=1)" "0 pow-slot-x"
ok "asked once, for what a gate uses" "$(sed 's/pid:[0-9]*/pid/' "$LOG")" "acquire --cpus 4 --mem 12g --name powos-gate --owner pid --wait 600 --priority 50 --max 2h"
run gate pow58 GATE_PRIORITY=ship >/dev/null
ok "a ship never waits, and goes first" "$(grep -oE -- '--wait 0 --priority 80' "$LOG")" "--wait 0 --priority 80"
ok "no slot free: the run goes on" "$(run tier1 pow58 NONE=1)" "0 none"
ok "asked once then, too" "$(wc -l < "$LOG" | tr -d ' ')" 1
ok "nothing on the hub" "$(run gate colima A=1)$(cat "$LOG")" "0 "
ok "nothing without PowStation" "$(run gate pow58 POW_SLOT=/nonexistent)" "0 "
ok "nothing for the Gradle pool" "$(run apk pow58 JOB_NO_SLOT=1)$(cat "$LOG")" "0 "
# A busy .58: docker does not answer in time, the scheduler does (and not when it is really down).
mkdir "$D/bin"; printf '#!/bin/sh\ncase "$*" in *"context show"*) echo colima ;; *) exit 1 ;; esac\n' > "$D/bin/docker"; chmod +x "$D/bin/docker"
where() { env PATH="$D/bin:$PATH" POW_JOB_CONTEXT="$1" POW_SLOT="$2" JOB_WAIT_S="$3" bash -c '. "$1/tools/jobs/job.sh"; sleep() { SECONDS=999; }; job_context 2>/dev/null; echo "$JOB_CTX"' _ "$ROOT"; }
ok "busy but up: the gate stays on .58" "$(where pow58 "$D/pow-slot" 9)" pow58
ok "busy: a job the hub can do goes there" "$(where pow58 "$D/pow-slot" 0)" colima
ok "really down: the hub" "$(where pow58 /usr/bin/false 9)" colima
ok "another machine: docker decides" "$(where gpu195 "$D/pow-slot" 0)" colima
echo "Results: $pass passed, $fail failed"
[ "$fail" = 0 ]
