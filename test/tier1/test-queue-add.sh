#!/bin/bash
# test-queue-add.sh: friction f164/f165 - unknown task id (created on the board since 12-01; refused when that
# fails or the task is done) and list with no results.
# f164: queue.sh add should refuse unknown task IDs when the board can answer, and allow with a
#       warning when the board is unreachable and there's no cache.
# f165: queue.sh list should exit 0 with "no results yet" when there are no done logs.
set -uo pipefail
src=$(cd "$(dirname "$0")/../.." && pwd)
T=$(mktemp -d "${TMPDIR:-/tmp}/queue-add-test.XXXXXX")
cleanup() { pkill -f "$T" >/dev/null 2>&1 || true; [ -n "${KEEP:-}" ] && echo "kept $T" || rm -rf "$T"; }
trap cleanup EXIT
export HOME=$T/home GIT_CONFIG_GLOBAL=$T/gitconfig
mkdir -p "$HOME/.cache"
git config --global user.email t@t; git config --global user.name t; git config --global init.defaultBranch main

fails=0
ok()  { echo "PASS $1"; }
bad() { echo "FAIL $1"; fails=$((fails + 1)); [ -n "${2:-}" ] && echo "       $2"; }

# ============================================= Prepare ======================================
VA="$T/verify-agent"
git init -q --bare "$T/origin.git"
git clone -q "$T/origin.git" "$VA" 2>/dev/null
(cd "$VA" && git checkout -q -b main
  mkdir -p tools/phone/verify lib/ai/agents
  cp "$src/tools/phone/verify/queue.sh" tools/phone/verify/queue.sh
  mkdir -p tools/agents && cp "$src/tools/agents/board-task-ensure" tools/agents/
  echo "#!/bin/bash" > lib/ai/agents/powos-agents-cli
  chmod +x lib/ai/agents/powos-agents-cli
  echo "#!/bin/bash" > dummy.sh && chmod +x dummy.sh
  git add -A && git commit -qm seed && git push -q origin main 2>/dev/null)

VQ="$T/verify-queue"
mkdir -p "$VQ"

# Fake board CLI that we control
BOARD_STATE="$T/board-state"
echo "up" > "$BOARD_STATE"

cat > "$VA/lib/ai/agents/powos-agents-cli" <<'EOF'
#!/usr/bin/env python3
import sys
import json
import os

state = open(os.environ.get("BOARD_STATE", "/dev/null")).read().strip() if os.environ.get("BOARD_STATE") else "up"

# Tasks added with `task add` (12-01 auto-create) live in $BOARD_ADDED, one JSON object per line.
added_f = os.environ.get("BOARD_ADDED", "")
added = [json.loads(l) for l in open(added_f)] if added_f and os.path.exists(added_f) else []
if len(sys.argv) > 2 and sys.argv[1] == 'task' and sys.argv[2] == 'add':
    if state in ("down", "noadd"):
        sys.exit(1)
    a = sys.argv[3:]
    tid = a[a.index("--id") + 1]
    note = a[a.index("--note") + 1] if "--note" in a else ""
    with open(added_f, "a") as f:
        f.write(json.dumps({"id": tid, "title": a[0], "status": a[a.index("--status") + 1], "note": note}) + "\n")
    print(tid)
    sys.exit(0)
# Handle both 'task list' and 'task list --all' / 'task list --json'
if len(sys.argv) > 2 and sys.argv[1] == 'task' and sys.argv[2] == 'list':
    if state == "down":
        sys.exit(1)
    tasks = [{"id": "t1"}, {"id": "t2"}, {"id": "t3"}] + added
    # --id: done tasks too (the real list shows a done task only when named)
    if "--id" in sys.argv:
        want = sys.argv[sys.argv.index("--id") + 1]
        tasks = [t for t in tasks + [{"id": "old-done", "status": "done"}] if t["id"] == want]
    print(json.dumps(tasks))
else:
    sys.exit(127)
EOF
chmod +x "$VA/lib/ai/agents/powos-agents-cli"

BOARD_ADDED="$T/board-added"; : > "$BOARD_ADDED"
# QUEUE_UNPUSHED_OK=1: the scripts these tests write aren't on origin (the 12-01 origin look has its own test below).
run_queue() { (cd "$VA" && QUEUE_DIR="$VQ" BOARD_STATE="$BOARD_STATE" BOARD_ADDED="$BOARD_ADDED" QUEUE_UNPUSHED_OK=${QUEUE_UNPUSHED_OK:-1} bash tools/phone/verify/queue.sh "$@") 2>&1; }

# ============================================= 12-01: unknown task id is created ===============
# Test 1: board is up, task doesn't exist - created on the board (working, title from the id, note names the check),
# one line says so, and the check is queued against it.
echo "up" > "$BOARD_STATE"
out=$(run_queue add voice-dictate_aec dummy.sh echo test 2>&1); rc=$?
row=$(grep '"voice-dictate_aec"' "$BOARD_ADDED")
{ [ $rc -eq 0 ] && grep -q "board task 'voice-dictate_aec' created" <<<"$out" && grep -q '"title": "Voice dictate aec"' <<<"$row" \
  && grep -q '"status": "working"' <<<"$row" && grep -q '"note": "created by queue for dummy"' <<<"$row" \
  && grep -q "the result goes to board task voice-dictate_aec" <<<"$out" && grep -qx "task=voice-dictate_aec" "$VQ"/*.job; } \
  && ok "12-01: an unknown task is created (title from the id, working, note) and the check queued on it" \
  || bad "12-01: an unknown task is created and the check queued on it" "rc=$rc: $out | $row"
# Created once: a second add finds it.
out=$(run_queue add --name other voice-dictate_aec dummy.sh echo test2 2>&1)
{ ! grep -q "created" <<<"$out" && [ "$(grep -c voice-dictate_aec "$BOARD_ADDED")" = 1 ]; } \
  && ok "12-01: the created task isn't created again" || bad "12-01: the created task isn't created again" "$out"
# --title names it.
out=$(run_queue add --title "Wake word on cover screen" wake-word dummy.sh echo test 2>&1); rc=$?
{ [ $rc -eq 0 ] && grep -q '"id": "wake-word", "title": "Wake word on cover screen"' "$BOARD_ADDED"; } \
  && ok "12-01: --title names the created task" || bad "12-01: --title names the created task" "rc=$rc: $out"
# The create fails (board answers lists, refuses adds): refused as before, with the did-you-mean.
echo "noadd" > "$BOARD_STATE"
out=$(run_queue add no-such-task dummy.sh echo test 2>&1); rc=$?
[ $rc -ne 0 ] && grep -q "no board task 'no-such-task'.*couldn't be created" <<<"$out" && ok "f164: refuses an unknown task it can't create" \
  || bad "f164: refuses an unknown task it can't create" "rc=$rc: $out"
echo "up" > "$BOARD_STATE"

# Test 1b (11-28): a DONE task - refused with how to reopen it (an agent bypassed with QUEUE_NEW_TASK=1)
out=$(run_queue add old-done dummy.sh echo test 2>&1); rc=$?
[ $rc -ne 0 ] && grep -q "board task 'old-done' is done" <<<"$out" && grep -q "task set old-done --status working" <<<"$out" \
  && ok "11-28: a done task's refusal says how to reopen it" || bad "11-28: a done task's refusal says how to reopen it" "rc=$rc: $out"

# Test 2: board is up, task exists - should accept
out=$(run_queue add t1 dummy.sh echo test 2>&1); rc=$?
[ $rc -eq 0 ] && ok "f164: accepts known task when board is up" || bad "f164: accepts known task when board is up" "rc=$rc: $out"

# Test 3: board is down - should allow with warning
echo "down" > "$BOARD_STATE"
out=$(run_queue add unknown-task dummy.sh echo test 2>&1); rc=$?
# When the board is unreachable, it should allow with a warning
if [ $rc -eq 0 ] && grep -q "board not reachable\|offline\|unavailable" <<<"$out"; then
  ok "f164: allows when board is unreachable, with warning"
else
  bad "f164: allows when board is unreachable, with warning" "rc=$rc: $out"
fi

# Test 4: QUEUE_NEW_TASK=1 still skips the board lookup
echo "up" > "$BOARD_STATE"
out=$(cd "$VA" && QUEUE_DIR="$VQ" QUEUE_NEW_TASK=1 bash tools/phone/verify/queue.sh add no-such-task dummy.sh echo test 2>&1); rc=$?
[ $rc -eq 0 ] && ok "f164: QUEUE_NEW_TASK=1 allows unknown task" || bad "f164: QUEUE_NEW_TASK=1 allows unknown task" "rc=$rc: $out"

# ============================================= f165: list with no results ===================
# Clean verify queue
rm -rf "$VQ"
mkdir -p "$VQ"

out=$(run_queue list); rc=$?
[ $rc -eq 0 ] && grep -q "no results yet\|^$" <<<"$out" && ok "f165: list exits 0 when no done logs" \
  || bad "f165: list exits 0 when no done logs" "rc=$rc"

# Test 2: add a done log and list should work
mkdir -p "$VQ/done"
echo "PASS: test log" > "$VQ/done/test.log"
out=$(run_queue list); rc=$?
[ $rc -eq 0 ] && ok "f165: list exits 0 with done logs" || bad "f165: list exits 0 with done logs" "rc=$rc"

# ============================================= f258: stale-need duplicate is replaced ========
rm -rf "$VQ"; mkdir -p "$VQ"; echo "up" > "$BOARD_STATE"
out=$(run_queue add t1 dummy.sh echo dup 2>&1); j1=$(ls "$VQ"/*.job 2>/dev/null | head -1)
out=$(run_queue add t1 dummy.sh echo dup 2>&1)
{ grep -q "already queued" <<<"$out" && [ "$(ls "$VQ"/*.job | wc -l | tr -d " ")" = 1 ]; } && ok "f258: same need is still a duplicate" || bad "f258: same need is still a duplicate" "$out"
(cd "$VA" && echo x > x && git add x && git commit -qm newer)
sleep 1
out=$(run_queue add t1 dummy.sh echo dup 2>&1)
new=$(git -C "$VA" rev-parse HEAD)
{ grep -q "dropped queued .*: replaced by a re-add" <<<"$out" && [ "$(ls "$VQ"/*.job | wc -l | tr -d " ")" = 1 ] && grep -qx "need=$new" "$VQ"/*.job \
  && grep -q '^dropped=replaced' "$VQ/cancelled/$(basename "$j1")" && grep -q "$(basename "$j1" .job): dropped without a verdict - replaced" "$VQ/runner.log"; } \
  && ok "f258: older-need job replaced by newer add (cancelled/ with its reason, a runner.log line)" || bad "f258: older-need job replaced by newer add" "$out"
(cd "$VA" && git reset -q --hard HEAD~1)
out=$(run_queue add t1 dummy.sh echo dup 2>&1)
grep -q "already queued" <<<"$out" && ok "f258: newer-need job kept against an older add" || bad "f258: newer-need job kept against an older add" "$out"

# ============================================= f317: the newest add of the same check wins ===
rm -rf "$VQ"; mkdir -p "$VQ"; echo "up" > "$BOARD_STATE"
printf '#!/bin/bash\necho VERSION "$1"\nkwin_install\n' > "$VA/kwin-install.sh"; chmod +x "$VA/kwin-install.sh"
run_queue add t1 dummy.sh --round 7 --part 1 >/dev/null; sleep 1
run_queue add t1 dummy.sh --round 7 --part 2 >/dev/null; sleep 1
run_queue add t2 dummy.sh --round 7 --part 1 >/dev/null; sleep 1
out=$(run_queue add t1 dummy.sh --round 8 --part 1 2>&1)
n=$(ls "$VQ"/*.job | wc -l | tr -d ' ')
{ grep -q "dropped queued .*: superseded" <<<"$out" && [ "$n" = 3 ] && ! grep -l 'round 7 --part 1' "$VQ"/*.job | xargs grep -q 'task=t1' \
  && grep -q 'round 8 --part 1' "$VQ"/*.job && grep -q '^dropped=superseded' "$VQ"/cancelled/*.job && grep -q 'dropped without a verdict - superseded' "$VQ/runner.log"; } \
  && ok "f317: an e2e part of a newer round replaces the same part of an older one (other parts/tasks kept)" \
  || bad "f317: an e2e part of a newer round replaces the same part of an older one" "n=$n $out"
run_queue add t1 kwin-install.sh 3.35 >/dev/null; sleep 1
out=$(run_queue add t1 kwin-install.sh 3.36 2>&1)
{ grep -q "dropped queued .*: superseded" <<<"$out" && ! grep -q 'kwin-install.sh 3.35' "$VQ"/*.job && grep -q 'kwin-install.sh 3.36' "$VQ"/*.job; } \
  && ok "f317: a newer kwin-install version replaces the queued older one" || bad "f317: a newer kwin-install version replaces the queued older one" "$out"

# ============================================= f368: e2e-queue fails loudly on a refused add =
E="$T/e2e"; mkdir -p "$E/tools/phone/verify"; cp "$src/tools/phone/verify/e2e-queue.sh" "$E/tools/phone/verify/"
printf '#!/bin/bash\necho "queue.sh: no board task x" >&2; exit 2\n' > "$E/tools/phone/verify/queue.sh"; chmod +x "$E/tools/phone/verify/queue.sh"
mkdir -p "$HOME/.cache/powos-e2e"; echo 41 > "$HOME/.cache/powos-e2e/round"
out=$(QUEUE_DIR="$T/eq" bash "$E/tools/phone/verify/e2e-queue.sh" 2>&1); rc=$?
{ [ $rc != 0 ] && grep -q "NOT queued" <<<"$out" && ! grep -q "round 42 queued" <<<"$out" && [ "$(cat "$HOME/.cache/powos-e2e/round")" = 41 ]; } \
  && ok "f368: e2e-queue exits non-zero, says NOT queued, gives the round number back" || bad "f368: e2e-queue on refused adds" "rc=$rc $out"
printf '#!/bin/bash\necho "queued $*"\n' > "$E/tools/phone/verify/queue.sh"
out=$(QUEUE_DIR="$T/eq" bash "$E/tools/phone/verify/e2e-queue.sh" 2>&1); rc=$?
{ [ $rc = 0 ] && grep -q "round 42 queued" <<<"$out" && grep -q -- "--budget 450" <<<"$out"; } \
  && ok "f368: e2e-queue still queues a round (450 s parts) when every add succeeds" || bad "f368: e2e-queue happy path" "rc=$rc $out"

# Final result
# ============================================= 11-11: "# screen:" header ======================
# A check whose header says "# screen: inner" is queued waiting for the inner screen without --screen; --screen wins.
rm -f "$VQ"/*.job
printf '#!/bin/bash\n# lanes: phone\n# screen: inner\necho hi\n' > "$VA/inner-check.sh"; chmod +x "$VA/inner-check.sh"
out=$(run_queue add t2 inner-check.sh 2>&1); j=$(ls "$VQ"/*.job 2>/dev/null | head -1)
{ [ -n "$j" ] && grep -q "^screen=inner$" "$j" && grep -q "needs the inner screen" <<<"$out"; } && ok "screen header: queued for the inner screen" || bad "screen header: queued for the inner screen" "$out $(cat "$j" 2>/dev/null)"
rm -f "$VQ"/*.job
out=$(run_queue add --screen cover t2 env X=1 inner-check.sh 2>&1); j=$(ls "$VQ"/*.job 2>/dev/null | head -1)
{ [ -n "$j" ] && grep -q "^screen=cover$" "$j"; } && ok "screen header: --screen overrides it" || bad "screen header: --screen overrides it" "$out $(cat "$j" 2>/dev/null)"
rm -f "$VQ"/*.job
out=$(run_queue add t2 env X=1 inner-check.sh 2>&1); j=$(ls "$VQ"/*.job 2>/dev/null | head -1)
{ [ -n "$j" ] && grep -q "^screen=inner$" "$j"; } && ok "screen header: found behind env" || bad "screen header: found behind env" "$out $(cat "$j" 2>/dev/null)"
rm -f "$VQ"/*.job
out=$(run_queue add t2 dummy.sh 2>&1); j=$(ls "$VQ"/*.job 2>/dev/null | head -1)
{ [ -n "$j" ] && grep -q "^screen=''$" "$j"; } && ok "screen header: none -> either screen" || bad "screen header: none -> either screen" "$out $(cat "$j" 2>/dev/null)"

# ============================================= 12-01: --dev auto is the default ================
# A check whose "# lanes:" header says emu goes to the emulator lane without any --dev (so it never waits for the
# phone); behind `env A=1` too; --dev phone still forces the phone; a phone-only or unmarked check stays on the phone.
rm -rf "$VQ"/*.job "$VQ"/emu
printf '#!/bin/bash\n# lanes: emu phone\necho hi\n' > "$VA/emu-check.sh"; chmod +x "$VA/emu-check.sh"
rq() { (cd "$VA" && QUEUE_UNPUSHED_OK=1 QUEUE_NO_RUN=1 QUEUE_DIR="$VQ" BOARD_STATE="$BOARD_STATE" BOARD_ADDED="$BOARD_ADDED" bash tools/phone/verify/queue.sh "$@") 2>&1; }
out=$(rq add t2 emu-check.sh)
{ ls "$VQ"/emu/*.job >/dev/null 2>&1 && ! ls "$VQ"/*.job >/dev/null 2>&1 && grep -q "lane emu" <<<"$out"; } && ok "default lane: an emu-marked check goes to the emulator" || bad "default lane: emu-marked -> emulator" "$out"
rm -rf "$VQ"/*.job "$VQ"/emu
out=$(rq add t2 env X=1 emu-check.sh)
ls "$VQ"/emu/*.job >/dev/null 2>&1 && ok "default lane: found behind env" || bad "default lane: found behind env" "$out"
rm -rf "$VQ"/*.job "$VQ"/emu
out=$(rq add --dev phone t2 emu-check.sh)
{ ls "$VQ"/*.job >/dev/null 2>&1 && ! ls "$VQ"/emu/*.job >/dev/null 2>&1; } && ok "default lane: --dev phone overrides" || bad "default lane: --dev phone overrides" "$out"
rm -rf "$VQ"/*.job "$VQ"/emu
out=$(rq add t2 inner-check.sh); out2=$(rq add t3 dummy.sh)
{ [ "$(ls "$VQ"/*.job 2>/dev/null | wc -l)" -eq 2 ] && ! ls "$VQ"/emu/*.job >/dev/null 2>&1; } && ok "default lane: phone-only and unmarked checks stay on the phone" || bad "default lane: phone/unmarked stay on the phone" "$out $out2"
rm -rf "$VQ"/*.job "$VQ"/emu
# 12-02 --try-emu: one emulator trial of a phone-only check without editing its header; the `bash x.sh` bypass (the
# marker was read from "bash") is refused now; hardware names and --close stay refused.
out=$(rq add --dev emu t2 bash inner-check.sh); rc=$?
{ [ $rc = 2 ] && grep -q "says phone only" <<<"$out" && grep -q -- "--try-emu" <<<"$out" && ! ls "$VQ"/emu/*.job >/dev/null 2>&1; } && ok "12-02: --dev emu ... bash <phone-only>.sh is refused (names --try-emu)" || bad "12-02: bash bypass refused" "rc=$rc $out"
out=$(rq add --try-emu t2 inner-check.sh); rc=$?; j=$(ls "$VQ"/emu/*.job 2>/dev/null | head -1)
{ [ $rc = 0 ] && [ -n "$j" ] && grep -q "emulator TRIAL" <<<"$out" && grep -q "try-emu" "$j" && ! ls "$VQ"/*.job >/dev/null 2>&1 && grep -q '^# lanes: phone$' "$VA/inner-check.sh"; } && ok "12-02: --try-emu queues one emulator run, header untouched" || bad "12-02: --try-emu queues" "rc=$rc $out"
rm -rf "$VQ"/*.job "$VQ"/emu
out=$(rq add --try-emu --close t2 inner-check.sh); rc=$?
{ [ $rc = 2 ] && grep -q "not the task's proof" <<<"$out"; } && ok "12-02: --try-emu --close refused" || bad "12-02: --try-emu --close" "rc=$rc $out"
printf '#!/bin/bash\n# lanes: phone\necho hi\n' > "$VA/steam-x.sh"; chmod +x "$VA/steam-x.sh"
out=$(rq add --try-emu t2 steam-x.sh); rc=$?
{ [ $rc = 2 ] && grep -q "phone-hardware" <<<"$out"; } && ok "12-02: --try-emu still refuses hardware checks" || bad "12-02: --try-emu hardware" "rc=$rc $out"
rm -rf "$VQ"/*.job "$VQ"/emu "$VA/steam-x.sh"
# 12-01 check-quality class 1 (15 rc 127 in 35 days): a script of this worktree that isn't on origin is refused - the
# runner runs origin's copy and would die rc 127 there.
rm -f "$VQ"/*.job
printf '#!/bin/bash\n# lanes: phone\necho hi\n' > "$VA/unpushed-check.sh"; chmod +x "$VA/unpushed-check.sh"
out=$(QUEUE_UNPUSHED_OK=0 run_queue add t2 unpushed-check.sh 2>&1); rc=$?
{ [ $rc != 0 ] && grep -q "isn't on origin" <<<"$out" && ! ls "$VQ"/*.job >/dev/null 2>&1; } && ok "12-01: a script not on origin is refused (rc 127 on the runner)" || bad "12-01: unpushed script refused" "rc=$rc $out"

echo ""
if [ $fails -eq 0 ]; then
  echo "All tests passed"
  exit 0
else
  echo "$fails tests failed"
  exit 1
fi
