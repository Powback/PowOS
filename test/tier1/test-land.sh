#!/bin/bash
# test-land.sh: tools/agents/land.sh against a throwaway git repo + bare remote (no real PowOS phone/board
# needed - the board/ship/queue steps are pointed at tiny stub scripts via LAND_AGENTS_CLI/LAND_SHIP/
# LAND_QUEUE). Nothing here touches the real worktree tree, origin, phone or board.
#
# Usage: bash test/tier1/test-land.sh
#
# Deliberately NO pipefail (see test/tier1/run-all.sh's note): `cmd | grep -q` can SIGPIPE the writer once
# grep finds its match, which under pipefail reports the pipeline as failed even though grep matched. Every
# assertion below captures into a variable first, then greps the variable.
set -u

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
LAND="$ROOT/tools/agents/land.sh"

PASS=0; FAIL=0
ok()  { echo "  ok   - $1"; PASS=$((PASS+1)); }
bad() { echo "  FAIL - $1"; FAIL=$((FAIL+1)); [ -n "${2:-}" ] && echo "         $2"; }

TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
export LAND_BASE=main LAND_REMOTE=origin

if [ ! -x "$LAND" ]; then
  echo "== Results: 0 passed, 1 failed =="
  echo "tools/agents/land.sh missing or not executable"; exit 1
fi

# -- bare remote + the branch land.sh pushes to --------------------------------------------------------
BARE="$TMP/remote.git"; git init -q --bare "$BARE"
SEED="$TMP/seed"; git clone -q "$BARE" "$SEED"
git -C "$SEED" config user.email t@t; git -C "$SEED" config user.name t
git -C "$SEED" checkout -q -b "$LAND_BASE"
echo seed > "$SEED/tracked.txt"; git -C "$SEED" add tracked.txt
git -C "$SEED" commit -q -m seed
git -C "$SEED" push -q origin "$LAND_BASE"

new_worktree() {   # new_worktree <dir>: a clone tracking $LAND_BASE, like a real agent worktree.
  git clone -q "$BARE" "$1" >/dev/null
  git -C "$1" checkout -q "$LAND_BASE"
  git -C "$1" config user.email t@t; git -C "$1" config user.name t
}

stub() {   # stub <path>: a script that logs its argv (one per line) to <path>.log and exits 0.
  cat > "$1" <<'EOF'
#!/bin/bash
printf '%s\n' "$@" >> "$0.log"
exit 0
EOF
  chmod +x "$1"
}

# == 1. basic landing: commit, rebase, push, board step, ship, queue ===================================
W1="$TMP/w1"; new_worktree "$W1"
echo change1 > "$W1/tracked.txt"
STUB_CLI="$TMP/cli1"; stub "$STUB_CLI"
STUB_SHIP="$TMP/ship1.sh"; stub "$STUB_SHIP"
STUB_QUEUE="$TMP/queue1.sh"; stub "$STUB_QUEUE"
out=$(cd "$W1" && LAND_AGENTS_CLI="$STUB_CLI" LAND_SHIP="$STUB_SHIP" LAND_QUEUE="$STUB_QUEUE" \
  "$LAND" "test change" -- tracked.txt --task t1 --step "landed" --ship "note to the user" \
  --queue t1 tools/phone/verify/fake.sh --round 1 2>&1)
rc=$?
[ $rc -eq 0 ] && ok "basic land exits 0" || bad "basic land exits 0" "rc=$rc: $out"
grep -q "committed" <<<"$out" && ok "prints a commit summary line" || bad "prints a commit summary line" "$out"
grep -q "pushed to $LAND_BASE" <<<"$out" && ok "prints a push summary line" || bad "prints a push summary line" "$out"
remote_log=$(git -C "$BARE" log "$LAND_BASE" --oneline 2>/dev/null)
grep -q "test change" <<<"$remote_log" \
  && ok "the commit landed on the bare remote's $LAND_BASE" \
  || bad "the commit landed on the bare remote's $LAND_BASE" "$remote_log"
grep -qx "t1" "$STUB_CLI.log" 2>/dev/null && ok "board stub got the task id" || bad "board stub got the task id" "$(cat "$STUB_CLI.log" 2>/dev/null)"
grep -qx "note to the user" "$STUB_SHIP.log" 2>/dev/null && ok "ship stub got the note" || bad "ship stub got the note" "$(cat "$STUB_SHIP.log" 2>/dev/null)"
# --queue args arrive as separate words, not one joined string.
[ "$(cat "$STUB_QUEUE.log" 2>/dev/null)" = "$(printf 'add\nt1\ntools/phone/verify/fake.sh\n--round\n1\n')" ] \
  && ok "--queue args forwarded as separate words" \
  || bad "--queue args forwarded as separate words" "$(cat "$STUB_QUEUE.log" 2>/dev/null)"

# == 1b. --queue argv mapping onto `queue.sh add [flags] <board-task> <cmd> [args...]` (11-24: agents got queue.sh's
# usage text back). Each case lands one change against a fresh stub queue.sh and asserts its exact argv.
qcase() {   # qcase <name> <expected argv, one per line> <land args after the paths...>
  local name=$1 want=$2; shift 2
  local w="$TMP/wq$((++QN))" q="$TMP/queueq$QN.sh"
  new_worktree "$w"; echo "q$QN" > "$w/tracked.txt"; stub "$q"
  out=$(cd "$w" && LAND_AGENTS_CLI="$STUB_CLI" LAND_SHIP="$STUB_SHIP" LAND_QUEUE="$q" \
    "$LAND" "queue case $QN" -- tracked.txt --no-ship "$@" 2>&1); rc=$?
  got=$(cat "$q.log" 2>/dev/null)
  [ $rc -eq 0 ] && [ "$got" = "$want" ] && ok "--queue: $name" || bad "--queue: $name" "rc=$rc argv=[$(tr '\n' ' ' <<<"$got")] $out"
}
QN=0
qcase "explicit task, flags, cmd + args" "$(printf 'add\n--dev\nemu\n--name\ntwo words\nt1\ntools/phone/verify/fake.sh\n--round\n1')" \
  --task t1 --step s --queue --dev emu --name "two words" t1 tools/phone/verify/fake.sh --round 1
qcase "task left out -> --task's id put first" "$(printf 'add\nt1\ntools/phone/verify/fake.sh\n--round\n1')" \
  --task t1 --step s --queue tools/phone/verify/fake.sh --round 1
qcase "task left out, cmd with no args" "$(printf 'add\n--close\nt1\ntools/phone/verify/fake.sh')" \
  --task t1 --step s --queue --close tools/phone/verify/fake.sh
qcase "a PATH command (bash) is not taken for a task id" "$(printf 'add\nt1\nbash\ntools/phone/verify/fake.sh')" \
  --task t1 --step s --queue bash tools/phone/verify/fake.sh
qcase "one quoted string: task + cmd + quoted arg" "$(printf 'add\nt2\ntools/phone/verify/fake.sh\n--note\na b')" \
  --queue "t2 tools/phone/verify/fake.sh --note 'a b'"
qcase "task + one quoted cmd line" "$(printf 'add\nt2\nenv\nPROFILE=1\ntools/x.sh\n12')" \
  --queue t2 "env PROFILE=1 tools/x.sh 12"
qcase "quoted cmd line, task from --task" "$(printf 'add\nt1\ntools/phone/verify/fake.sh\n--round\n1')" \
  --task t1 --step s --queue "tools/phone/verify/fake.sh --round 1"
qcase "a different explicit task than --task is kept" "$(printf 'add\nother-task\ntools/phone/verify/fake.sh')" \
  --task t1 --step s --queue other-task tools/phone/verify/fake.sh
qcase "--title is forwarded (names a task queue.sh creates)" "$(printf 'add\n--title\nWake word\nt1\ntools/phone/verify/fake.sh')" \
  --task t1 --step s --queue --title "Wake word" tools/phone/verify/fake.sh
# f568 (12-02): --try-emu (and flags written after the task id) reach queue.sh as flags, the task id once.
qcase "--try-emu before the task" "$(printf 'add\n--try-emu\nt1\ntools/phone/verify/fake.sh')" \
  --task t1 --step s --queue --try-emu t1 tools/phone/verify/fake.sh
qcase "--try-emu, task from --task" "$(printf 'add\n--try-emu\nt1\ntools/phone/verify/fake.sh\n--round\n2')" \
  --task t1 --step s --queue --try-emu tools/phone/verify/fake.sh --round 2
qcase "flags after the task id (--close --dev phone)" "$(printf 'add\n--close\n--dev\nphone\nt2\ntools/phone/verify/fake.sh')" \
  --task t1 --step s --queue t2 --close --dev phone tools/phone/verify/fake.sh
WQX="$TMP/wq_badflag"; new_worktree "$WQX"; echo x > "$WQX/tracked.txt"; QX="$TMP/queue_badflag.sh"; stub "$QX"
out=$(cd "$WQX" && LAND_QUEUE="$QX" "$LAND" "bad flag" -- tracked.txt --no-ship --task t1 --step s --queue --emu tools/phone/verify/fake.sh 2>&1); rc=$?
[ $rc -eq 2 ] && [ ! -e "$QX.log" ] && grep -q 'not a queue.sh add option' <<<"$out" \
  && ok "--queue: an unknown flag is refused before landing" || bad "--queue: an unknown flag is refused before landing" "rc=$rc $out"
# 12-01: no task named, but the worktree has one (worktree.sh new wrote <git-dir>/powos-task) - that one is used.
WQT="$TMP/wq_wt"; new_worktree "$WQT"; echo wt > "$WQT/tracked.txt"; QT="$TMP/queue_wt.sh"; stub "$QT"
echo wt-task > "$(git -C "$WQT" rev-parse --absolute-git-dir)/powos-task"
out=$(cd "$WQT" && LAND_QUEUE="$QT" "$LAND" "wt task" -- tracked.txt --no-ship --queue tools/phone/verify/fake.sh 2>&1); rc=$?
got=$(cat "$QT.log" 2>/dev/null)
[ $rc -eq 0 ] && [ "$got" = "$(printf 'add\nwt-task\ntools/phone/verify/fake.sh')" ] \
  && ok "--queue with no task uses the worktree's own board task" || bad "--queue with no task uses the worktree's own board task" "rc=$rc argv=[$got] $out"
# No task id anywhere: refused BEFORE anything lands, with the fix in the message, and queue.sh never called.
WQ="$TMP/wq_none"; new_worktree "$WQ"; echo none > "$WQ/tracked.txt"; QSTUB="$TMP/queue_none.sh"; stub "$QSTUB"
out=$(cd "$WQ" && LAND_QUEUE="$QSTUB" "$LAND" "no task" -- tracked.txt --no-ship --queue tools/phone/verify/fake.sh 2>&1); rc=$?
[ $rc -eq 2 ] && grep -q "needs the board task first" <<<"$out" && [ ! -e "$QSTUB.log" ] \
  && [ -z "$(git -C "$BARE" log "$LAND_BASE" --oneline --grep='^no task$')" ] \
  && ok "--queue with no board task is refused before landing" \
  || bad "--queue with no board task is refused before landing" "rc=$rc: $out"

# == 2. refuses a path with no uncommitted change =======================================================
W2="$TMP/w2"; new_worktree "$W2"
out=$(cd "$W2" && "$LAND" "nothing changed" -- tracked.txt 2>&1); rc=$?
[ $rc -ne 0 ] && grep -qi "no uncommitted change" <<<"$out" \
  && ok "refuses an unchanged path" || bad "refuses an unchanged path" "rc=$rc: $out"
remote_log=$(git -C "$BARE" log "$LAND_BASE" --oneline)
grep -q "nothing changed" <<<"$remote_log" \
  && bad "an unchanged-path landing must not reach the remote" \
  || ok "an unchanged-path landing never reaches the remote"

# == 3. refuses to run from the shared worktree path, old location =======================================
GUARD="$TMP/.claude/worktrees/powos-multiplatform"; mkdir -p "$(dirname "$GUARD")"
new_worktree "$GUARD"
out=$(cd "$GUARD" && "$LAND" "msg" -- tracked.txt 2>&1); rc=$?
[ $rc -ne 0 ] && grep -qi "shared base worktree" <<<"$out" \
  && ok "refuses to run from .claude/worktrees/powos-multiplatform" \
  || bad "refuses to run from .claude/worktrees/powos-multiplatform" "rc=$rc: $out"

# == 3b. refuses to run from the shared worktree path, new location ($POWOS_RUN_ROOT - wt-move-rest) =====
GUARD2="$TMP/pw/powos-multiplatform"; mkdir -p "$(dirname "$GUARD2")"
new_worktree "$GUARD2"
out=$(cd "$GUARD2" && POWOS_RUN_ROOT="$TMP/pw" "$LAND" "msg" -- tracked.txt 2>&1); rc=$?
[ $rc -ne 0 ] && grep -qi "shared base worktree" <<<"$out" \
  && ok "refuses to run from \$POWOS_RUN_ROOT/powos-multiplatform" \
  || bad "refuses to run from \$POWOS_RUN_ROOT/powos-multiplatform" "rc=$rc: $out"

# == 4. a push race: land.sh fetches, rebases cleanly (its own commit touches a different file than the
# rival's, so no content conflict), and only THEN - between its rebase and its push, simulating real
# concurrency - another worktree lands on origin first. The first push is rejected (non-fast-forward); a
# `git` shim on PATH injects the rival's push at that exact moment so this is a genuine race, not a
# sequenced setup. land.sh must fetch+rebase+push ONE more time and succeed. ========================
W4="$TMP/w4"; new_worktree "$W4"
echo change4 > "$W4/mine.txt"
W4B="$TMP/w4-rival"; new_worktree "$W4B"
echo rival > "$W4B/rival.txt"

REAL_GIT=$(command -v git)
RACE_BIN="$TMP/race-bin"; mkdir -p "$RACE_BIN"
RACE_MARKER="$TMP/race-fired"
cat > "$RACE_BIN/git" <<EOF
#!/bin/bash
if [ "\$1" = push ] && [ ! -e "$RACE_MARKER" ]; then
  touch "$RACE_MARKER"
  ( cd "$W4B" && "$REAL_GIT" add rival.txt && "$REAL_GIT" commit -q -m "rival landed first" \\
      && "$REAL_GIT" push -q origin "$LAND_BASE" ) >/dev/null 2>&1
fi
exec "$REAL_GIT" "\$@"
EOF
chmod +x "$RACE_BIN/git"

out=$(cd "$W4" && PATH="$RACE_BIN:$PATH" "$LAND" "mine, after the rival" -- mine.txt 2>&1); rc=$?
[ $rc -eq 0 ] && ok "a push race is retried once and succeeds" || bad "a push race is retried once and succeeds" "rc=$rc: $out"
grep -q "after 1 retry" <<<"$out" && ok "reports the retry" || bad "reports the retry" "$out"
log=$(git -C "$BARE" log "$LAND_BASE" --oneline)
grep -q "rival landed first" <<<"$log" && grep -q "mine, after the rival" <<<"$log" \
  && ok "both the rival's and this agent's commits are on $LAND_BASE" \
  || bad "both the rival's and this agent's commits are on $LAND_BASE" "$log"

# == 5. board unreachable: skipped with a note, the landing itself still succeeds =======================
W5="$TMP/w5"; new_worktree "$W5"
echo change5 > "$W5/tracked.txt"
DOWN_CLI="$TMP/cli-down.sh"
cat > "$DOWN_CLI" <<'EOF'
#!/bin/bash
echo "powos agents: the powos-agents module isn't reachable at http://127.0.0.1:3410 (nope)" >&2
exit 1
EOF
chmod +x "$DOWN_CLI"
out=$(cd "$W5" && LAND_AGENTS_CLI="$DOWN_CLI" "$LAND" "board is down" -- tracked.txt --task t5 --step "x" 2>&1); rc=$?
[ $rc -eq 0 ] && ok "an unreachable board does not fail the landing" || bad "an unreachable board does not fail the landing" "rc=$rc: $out"
grep -qi "board unreachable, skipped" <<<"$out" && ok "reports the board was skipped" || bad "reports the board was skipped" "$out"

# == 5b. 12-01: --task not on the board yet - created (board-task-ensure), then its step set ===================
W5B="$TMP/w5b"; new_worktree "$W5B"; echo change5b > "$W5B/tracked.txt"
NEW_CLI="$TMP/cli-new.sh"
cat > "$NEW_CLI" <<'EOF'
#!/bin/bash
echo "$*" >> "$0.log"
case "$1 $2" in
  "task set") [ -e "$0.added" ] || { echo "powos agents: no task has the id 't5b'" >&2; exit 1; }; echo t5b ;;
  "task list") [ -e "$0.added" ] && echo '[{"id":"t5b","status":"working"}]' || echo '[]' ;;
  "task add") touch "$0.added"; echo t5b ;;
esac
EOF
chmod +x "$NEW_CLI"
out=$(cd "$W5B" && LAND_AGENTS_CLI="$NEW_CLI" LAND_TASK_ENSURE="$ROOT/tools/agents/board-task-ensure" \
  "$LAND" "new task" -- tracked.txt --no-ship --task t5b --step "landed" 2>&1); rc=$?
log=$(cat "$NEW_CLI.log" 2>/dev/null)
{ [ $rc -eq 0 ] && grep -q 'board task t5b step set' <<<"$out" && grep -q '^task add T5b --id t5b --status working' <<<"$log" \
  && [ "$(grep -c '^task set t5b --step landed' <<<"$log")" = 2 ]; } \
  && ok "a --task not on the board is created, then its step set" || bad "a --task not on the board is created, then its step set" "rc=$rc $out | $log"

# == 6. a new file under a gitignored dir (like the real .claude/) still lands - AGENT-HANDBOOK.md's documented
# exception (`git add` refuses it, `git commit -m ... -- <path>` works) ===============================
W6="$TMP/w6"; new_worktree "$W6"
echo '.ignored/' >> "$W6/.gitignore"
mkdir -p "$W6/.ignored"; echo hidden > "$W6/.ignored/new.txt"
out=$(cd "$W6" && "$LAND" "land a gitignored file" -- .ignored/new.txt 2>&1); rc=$?
[ $rc -eq 0 ] && ok "lands a new file under a gitignored dir" || bad "lands a new file under a gitignored dir" "rc=$rc: $out"
remote_log=$(git -C "$BARE" log "$LAND_BASE" --oneline)
grep -q "land a gitignored file" <<<"$remote_log" \
  && ok "the gitignored file's commit reached $LAND_BASE" \
  || bad "the gitignored file's commit reached $LAND_BASE" "$remote_log"

# == 7. warns (without blocking) when origin already changed the SAME lines, in a commit pushed while this
# worktree was working - the two-agents-fixed-the-same-bug case (f115). Both sides make the identical textual
# fix, so git's rebase sees no real conflict (the result the patch wants is already there) and the land still
# succeeds; the warning is the only way either agent would notice they just did the same work twice.
WSETUP7="$TMP/w-setup7"; new_worktree "$WSETUP7"
printf 'l1\nl2\nold\nl4\nl5\n' > "$WSETUP7/shared.txt"
git -C "$WSETUP7" add shared.txt; git -C "$WSETUP7" commit -q -m "add shared.txt"
git -C "$WSETUP7" push -q origin "$LAND_BASE"

W7="$TMP/w7"; new_worktree "$W7"   # branches from the tip that already has shared.txt
sed -i '' 's/^old$/new/' "$W7/shared.txt" 2>/dev/null || sed -i 's/^old$/new/' "$W7/shared.txt"   # edits line 3

W7B="$TMP/w7-rival"; new_worktree "$W7B"   # a rival lands the identical fix first
sed -i '' 's/^old$/new/' "$W7B/shared.txt" 2>/dev/null || sed -i 's/^old$/new/' "$W7B/shared.txt"
git -C "$W7B" add shared.txt
git -C "$W7B" commit -q -m "fix the typo in shared.txt"
git -C "$W7B" push -q origin "$LAND_BASE"

out=$(cd "$W7" && "$LAND" "same fix, done in parallel" -- shared.txt 2>&1); rc=$?
[ $rc -eq 0 ] && ok "lands cleanly even though origin had the identical change" \
  || bad "lands cleanly even though origin had the identical change" "rc=$rc: $out"
grep -qi "origin already changed shared.txt lines 3-3" <<<"$out" \
  && ok "warns about the file and line range origin already changed" \
  || bad "warns about the file and line range origin already changed" "$out"
grep -qi "fix the typo in shared.txt" <<<"$out" && ok "names the overlapping origin commit's subject" \
  || bad "names the overlapping origin commit's subject" "$out"
grep -qi "check you're not duplicating it" <<<"$out" && ok "explains why it's warning" \
  || bad "explains why it's warning" "$out"
final=$(git -C "$BARE" show "$LAND_BASE:shared.txt")
grep -q "^new$" <<<"$final" \
  && ok "the fix is live on $LAND_BASE regardless of which agent's commit carried it" \
  || bad "the fix is live on $LAND_BASE regardless of which agent's commit carried it" "$final"

# == 7b. warns (without blocking) when ANOTHER AGENT'S PROCESS is working in this very worktree (12-30): agents
# inherit their parent's working directory, five ended up editing sources/powos-shell/src/bridge.cpp in one tree,
# and one landing swept a second agent's half-written docs/DESKTOP-SHELL.md lines into commit b13d24e6. A pathspec
# commit is only as private as the tree it reads from, so land.sh asks worktree.sh inuse before it commits.
# setsid --fork, not plain setsid: a background subshell is already a process-group leader here, so setsid would
# not fork and the sleeper would stay a child of this test - which inuse rightly calls ours, not somebody else's.
if command -v lsof >/dev/null && [ -x "$ROOT/tools/agents/worktree.sh" ]; then
  W7C="$TMP/w7-shared"; new_worktree "$W7C"
  echo mine > "$W7C/mine.txt"
  ( cd "$W7C" && exec setsid --fork sleep 63 ) >/dev/null 2>&1 &
  sleep 0.5
  INTRUDER=$(pgrep -f '^sleep 63' | head -1)
  out=$(cd "$W7C" && "$LAND" "land with somebody else in the tree" -- mine.txt 2>&1); rc=$?
  kill "$INTRUDER" 2>/dev/null
  [ $rc -eq 0 ] && ok "lands anyway - the in-use check warns, it never blocks" \
    || bad "lands anyway - the in-use check warns, it never blocks" "rc=$rc: $out"
  grep -qi "has its cwd in it" <<<"$out" && ok "says another process is working in this worktree" \
    || bad "says another process is working in this worktree" "$out"
  grep -qi "check the paths below are yours" <<<"$out" && ok "tells you what to check before it commits" \
    || bad "tells you what to check before it commits" "$out"
else
  echo "SKIP another agent in the same worktree (no lsof here)"
fi

# == 8. no warning for a commit that changed a DIFFERENT, non-overlapping part of the same file =======================
WSETUP8="$TMP/w-setup8"; new_worktree "$WSETUP8"
printf 'a1\na2\na3\na4\na5\na6\na7\na8\n' > "$WSETUP8/shared2.txt"
git -C "$WSETUP8" add shared2.txt; git -C "$WSETUP8" commit -q -m "add shared2.txt"
git -C "$WSETUP8" push -q origin "$LAND_BASE"

W8="$TMP/w8"; new_worktree "$W8"
sed -i '' 's/^a1$/a1x/' "$W8/shared2.txt" 2>/dev/null || sed -i 's/^a1$/a1x/' "$W8/shared2.txt"   # line 1

W8B="$TMP/w8-rival"; new_worktree "$W8B"
sed -i '' 's/^a8$/a8x/' "$W8B/shared2.txt" 2>/dev/null || sed -i 's/^a8$/a8x/' "$W8B/shared2.txt"   # line 8, no overlap
git -C "$W8B" add shared2.txt; git -C "$W8B" commit -q -m "unrelated fix elsewhere in shared2.txt"
git -C "$W8B" push -q origin "$LAND_BASE"

out=$(cd "$W8" && "$LAND" "a different line, no overlap" -- shared2.txt 2>&1); rc=$?
[ $rc -eq 0 ] && ok "lands cleanly for a non-overlapping change" || bad "lands cleanly for a non-overlapping change" "rc=$rc: $out"
grep -qi "origin already changed" <<<"$out" && bad "a non-overlapping origin commit must not warn" "$out" \
  || ok "no false warning for a non-overlapping origin commit"

# == 9. untracked files warning: with an untracked test file present, the warning names it ===============
W9="$TMP/w9"; new_worktree "$W9"
echo change9 > "$W9/tracked.txt"
echo test_code > "$W9/test_x.sh"   # untracked test file
out=$(cd "$W9" && "$LAND" "test with untracked file" -- tracked.txt 2>&1); rc=$?
[ $rc -eq 0 ] && ok "lands successfully with untracked files present" || bad "lands successfully with untracked files present" "rc=$rc: $out"
grep -q "untracked file" <<<"$out" && ok "warns about untracked files" || bad "warns about untracked files" "$out"
grep -q "test_x.sh" <<<"$out" && ok "names the untracked test file" || bad "names the untracked test file" "$out"

# == 10. final SHA is printed: land.sh must print the final SHA (after rebase) as the last line for agents to use
# when closing friction items - the SHA changes during rebase, so the committed SHA is stale (f203) ==============
W10="$TMP/w10"; new_worktree "$W10"
echo change10 > "$W10/tracked.txt"
out=$(cd "$W10" && "$LAND" "final sha test" -- tracked.txt 2>&1); rc=$?
[ $rc -eq 0 ] && ok "final SHA test lands successfully" || bad "final SHA test lands successfully" "rc=$rc: $out"
# The output must contain a line like "land: pushed <sha> <subject>" as the final summary line
pushed_line=$(echo "$out" | grep "^land: pushed")
[ -n "$pushed_line" ] && ok "prints the final SHA with 'land: pushed' format" || bad "prints the final SHA with 'land: pushed' format" "$(echo "$out" | tail -5)"
# The pushed line should be the last line of the output (after the rebased/pushed line)
last_line=$(echo "$out" | tail -1)
echo "$last_line" | grep -q "^land: pushed" && ok "final SHA is the last output line" || bad "final SHA is the last output line" "last_line=$last_line"

# == 10b. -F <file|->: the message VERBATIM, body and trailers intact. Agents landed one-line commits and then
# reported that land.sh "dropped" their Co-Authored-By; nothing dropped it - `land.sh "msg"` is a subject and
# nothing more, and a body does not survive a shell argument (backticks in -m run as commands). ===============
W10b="$TMP/w10b"; new_worktree "$W10b"
echo change10b > "$W10b/tracked.txt"
msgfile="$TMP/msg10b.txt"
printf 'subject line here\n\nA body paragraph that must survive, with `backticks` in it.\n\nCo-Authored-By: Someone <nobody@example.com>\n' > "$msgfile"
out=$(cd "$W10b" && "$LAND" -F "$msgfile" -- tracked.txt 2>&1); rc=$?
[ $rc -eq 0 ] && ok "-F FILE lands" || bad "-F FILE lands" "rc=$rc: $out"
body=$(cd "$W10b" && git log -1 --format=%B)
grep -q "^subject line here$" <<<"$body" && ok "-F keeps the subject" || bad "-F keeps the subject" "$body"
grep -q 'with `backticks` in it' <<<"$body" && ok "-F keeps a body with backticks, unexecuted" || bad "-F keeps a body with backticks, unexecuted" "$body"
grep -q "^Co-Authored-By: Someone <nobody@example.com>$" <<<"$body" && ok "-F keeps the trailer" || bad "-F keeps the trailer" "$body"
grep -q "land: committed .* \"subject line here\"" <<<"$out" && ok "the log line shows the subject alone" || bad "the log line shows the subject alone" "$out"

W10c="$TMP/w10c"; new_worktree "$W10c"
echo change10c > "$W10c/tracked.txt"
out=$(cd "$W10c" && printf 'from stdin\n\nbody\n' | "$LAND" -F - -- tracked.txt 2>&1); rc=$?
[ $rc -eq 0 ] && ok "-F - reads stdin" || bad "-F - reads stdin" "rc=$rc: $out"
grep -q "^from stdin$" <<<"$(cd "$W10c" && git log -1 --format=%B)" && ok "-F - keeps the message" || bad "-F - keeps the message" "$(cd "$W10c" && git log -1 --format=%B)"

out=$(cd "$W10c" && "$LAND" -F /nonexistent-message-file -- tracked.txt 2>&1); rc=$?
[ $rc -eq 2 ] && grep -q "cannot read the message file" <<<"$out" && ok "-F refuses an unreadable file" || bad "-F refuses an unreadable file" "rc=$rc: $out"
out=$(cd "$W10c" && printf '' | "$LAND" -F - -- tracked.txt 2>&1); rc=$?
[ $rc -eq 2 ] && grep -q "message is empty" <<<"$out" && ok "-F refuses an empty message" || bad "-F refuses an empty message" "rc=$rc: $out"

# == 11. auto-ship for shell/ changes: a shell/ path triggers automatic ship request ===
W11="$TMP/w11"; new_worktree "$W11"
mkdir -p "$W11/shell/ui"
echo change11 > "$W11/shell/ui/test.tsx"
STUB_SHIP_11="$TMP/ship11.sh"; stub "$STUB_SHIP_11"
out=$(cd "$W11" && LAND_SHIP="$STUB_SHIP_11" "$LAND" "shell change" -- shell/ui/test.tsx 2>&1); rc=$?
[ $rc -eq 0 ] && ok "auto-ship for shell/ lands successfully" || bad "auto-ship for shell/ lands successfully" "rc=$rc: $out"
grep -q "ship requested" <<<"$out" && ok "shell/ change triggers automatic ship request" || bad "shell/ change triggers automatic ship request" "$out"
grep -q "shell change" "$STUB_SHIP_11.log" 2>/dev/null && ok "auto-ship uses commit subject as note" || bad "auto-ship uses commit subject as note" "$(cat "$STUB_SHIP_11.log" 2>/dev/null)"

# == 12. no auto-ship for docs-only changes: a docs/ path does not trigger automatic ship request ===
W12="$TMP/w12"; new_worktree "$W12"
mkdir -p "$W12/docs"
echo change12 > "$W12/docs/test.md"
STUB_SHIP_12="$TMP/ship12.sh"; stub "$STUB_SHIP_12"
out=$(cd "$W12" && LAND_SHIP="$STUB_SHIP_12" "$LAND" "docs change" -- docs/test.md 2>&1); rc=$?
[ $rc -eq 0 ] && ok "docs-only change lands successfully" || bad "docs-only change lands successfully" "rc=$rc: $out"
grep -q "ship requested" <<<"$out" && bad "docs-only change must not trigger auto-ship" "$out" \
  || ok "docs-only change does not trigger automatic ship request"
[ ! -f "$STUB_SHIP_12.log" ] && ok "ship was not called for docs-only change" || bad "ship was not called for docs-only change" "$(cat "$STUB_SHIP_12.log" 2>/dev/null)"

# == 13. --no-ship suppresses auto-ship: a shell/ path with --no-ship does not request ship ===
W13="$TMP/w13"; new_worktree "$W13"
mkdir -p "$W13/shell/ui"
echo change13 > "$W13/shell/ui/test.tsx"
STUB_SHIP_13="$TMP/ship13.sh"; stub "$STUB_SHIP_13"
out=$(cd "$W13" && LAND_SHIP="$STUB_SHIP_13" "$LAND" "shell change with no-ship" -- shell/ui/test.tsx --no-ship 2>&1); rc=$?
[ $rc -eq 0 ] && ok "--no-ship suppresses auto-ship" || bad "--no-ship suppresses auto-ship" "rc=$rc: $out"
grep -q "ship requested" <<<"$out" && bad "--no-ship must suppress auto-ship" "$out" \
  || ok "--no-ship prevents automatic ship request for shell/ changes"
[ ! -f "$STUB_SHIP_13.log" ] && ok "ship was not called with --no-ship" || bad "ship was not called with --no-ship" "$(cat "$STUB_SHIP_13.log" 2>/dev/null)"

# == 14. explicit --ship overrides auto-ship note: --ship "custom" uses custom note even for auto-triggered ships ===
W14="$TMP/w14"; new_worktree "$W14"
mkdir -p "$W14/shell/ui"
echo change14 > "$W14/shell/ui/test.tsx"
STUB_SHIP_14="$TMP/ship14.sh"; stub "$STUB_SHIP_14"
out=$(cd "$W14" && LAND_SHIP="$STUB_SHIP_14" "$LAND" "shell change" -- shell/ui/test.tsx --ship "custom note" 2>&1); rc=$?
[ $rc -eq 0 ] && ok "explicit --ship overrides auto-ship" || bad "explicit --ship overrides auto-ship" "rc=$rc: $out"
grep -q "custom note" "$STUB_SHIP_14.log" 2>/dev/null && ok "explicit --ship note is used instead of commit subject" || bad "explicit --ship note is used" "$(cat "$STUB_SHIP_14.log" 2>/dev/null)"

# == 15. auto-ship for targets/android/, apps/, lib/, tools/app-api/ paths ===
for path_prefix in "targets/android" "apps" "lib" "tools/app-api"; do
  idx=$((15 + $(echo "$path_prefix" | tr -cd '/' | wc -c)))
  W_AUTO="$TMP/w_auto_$idx"; new_worktree "$W_AUTO"
  mkdir -p "$W_AUTO/$path_prefix/test"
  echo "change_$idx" > "$W_AUTO/$path_prefix/test/file.txt"
  STUB_SHIP_AUTO="$TMP/ship_auto_$idx.sh"; stub "$STUB_SHIP_AUTO"
  out=$(cd "$W_AUTO" && LAND_SHIP="$STUB_SHIP_AUTO" "$LAND" "change in $path_prefix" -- "$path_prefix/test/file.txt" 2>&1); rc=$?
  [ $rc -eq 0 ] && ok "auto-ship for $path_prefix/ lands successfully" || bad "auto-ship for $path_prefix/ lands successfully" "rc=$rc: $out"
  grep -q "ship requested" <<<"$out" && ok "$path_prefix/ change triggers automatic ship request" || bad "$path_prefix/ change triggers automatic ship request" "$out"
done

# == 16. a new HACK marker without a registry row is refused, with the row to add; with the row it lands ======
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
WH="$TMP/w_hack"; new_worktree "$WH"
mkdir -p "$WH/test/tier1" "$WH/docs"
cp "$REPO_ROOT/test/tier1/test-hack-registry.sh" "$WH/test/tier1/"
printf '# reg\n<!-- hack-registry:start -->\n| file | why | fix |\n|---|---|---|\n<!-- hack-registry:end -->\n' > "$WH/docs/REMOTE-POWOS.md"
git -C "$WH" add test docs && git -C "$WH" commit -q -m "registry" && git -C "$WH" push -q origin "$LAND_BASE"
printf 'a\n# HACK''%s why. Real fix: later.\n' ':' > "$WH/hacky.sh"
out=$(cd "$WH" && "$LAND" "add a hack" -- hacky.sh --no-ship 2>&1); rc=$?
[ $rc -ne 0 ] && grep -q '| `hacky.sh:2` |' <<<"$out" \
  && ok "a marker without a row is refused with the row to add (hacky.sh:2)" \
  || bad "a marker without a row is refused with the row to add (hacky.sh:2)" "rc=$rc: $out"
printf '| `hacky.sh:2` | why | fix |\n' > "$TMP/row"
sed -i.bak "/^|---|/r $TMP/row" "$WH/docs/REMOTE-POWOS.md" && rm -f "$WH/docs/REMOTE-POWOS.md.bak"
out=$(cd "$WH" && "$LAND" "add a hack" -- hacky.sh docs/REMOTE-POWOS.md --no-ship 2>&1); rc=$?
[ $rc -eq 0 ] && ok "the marker with its row in the same landing lands" || bad "the marker with its row in the same landing lands" "rc=$rc: $out"

# == 17. 12-01: a deletion lands - `git rm` (staged D, gone from the index: `git add -- <path>` says "pathspec did not
# match"), a plain rm (unstaged D), a `git rm -r` directory, together with an ordinary change, and in --committed mode ===
WD="$TMP/w_del"; new_worktree "$WD"
mkdir -p "$WD/deldir"; echo a > "$WD/gone-staged.txt"; echo b > "$WD/gone-plain.txt"; echo c > "$WD/deldir/x.txt"
git -C "$WD" add . && git -C "$WD" commit -q -m "files to delete" && git -C "$WD" push -q origin "$LAND_BASE"
git -C "$WD" rm -q gone-staged.txt; rm "$WD/gone-plain.txt"; git -C "$WD" rm -rq deldir; echo del17 > "$WD/tracked.txt"
out=$(cd "$WD" && "$LAND" "delete files" -- gone-staged.txt gone-plain.txt deldir tracked.txt --no-ship 2>&1); rc=$?
rtree=$(git -C "$BARE" ls-tree -r --name-only "$LAND_BASE")
{ [ $rc -eq 0 ] && ! grep -qE '^(gone-staged.txt|gone-plain.txt|deldir/x.txt)$' <<<"$rtree" && [ "$(git -C "$BARE" show "$LAND_BASE:tracked.txt")" = del17 ]; } \
  && ok "deletions (git rm, plain rm, git rm -r dir) land with a change" || bad "deletions land" "rc=$rc: $out"
WDC="$TMP/w_delc"; new_worktree "$WDC"
echo d > "$WDC/gone-committed.txt"; git -C "$WDC" add . && git -C "$WDC" commit -q -m add-d && git -C "$WDC" push -q origin "$LAND_BASE"
git -C "$WDC" rm -q gone-committed.txt && git -C "$WDC" commit -q -m "delete d"
out=$(cd "$WDC" && "$LAND" --committed --no-ship 2>&1); rc=$?
{ [ $rc -eq 0 ] && ! git -C "$BARE" cat-file -e "$LAND_BASE:gone-committed.txt" 2>/dev/null; } \
  && ok "--committed lands a commit that deletes a file" || bad "--committed lands a deletion" "rc=$rc: $out"

# == 18. 12-01: append-only docs merge by union (.gitattributes merge=union): two worktrees each append a line at the
# same end of docs/LOG.md - a plain rebase conflict; with the union driver the land succeeds and keeps both lines ===
WU="$TMP/w_union"; new_worktree "$WU"; mkdir -p "$WU/docs"
printf 'docs/*.md merge=union\n' > "$WU/.gitattributes"; printf '# log\n- one\n' > "$WU/docs/LOG.md"
git -C "$WU" add . && git -C "$WU" commit -q -m "union docs" && git -C "$WU" push -q origin "$LAND_BASE"
WU2="$TMP/w_union2"; new_worktree "$WU2"
echo '- theirs' >> "$WU2/docs/LOG.md"; (cd "$WU2" && "$LAND" "theirs" -- docs/LOG.md --no-ship >/dev/null 2>&1)
echo '- mine' >> "$WU/docs/LOG.md"
out=$(cd "$WU" && "$LAND" "mine" -- docs/LOG.md --no-ship 2>&1); rc=$?
rdoc=$(git -C "$BARE" show "$LAND_BASE:docs/LOG.md")
{ [ $rc -eq 0 ] && grep -qx -- '- theirs' <<<"$rdoc" && grep -qx -- '- mine' <<<"$rdoc" && ! grep -q '^<<<<<<<' <<<"$rdoc"; } \
  && ok "union-merged doc conflict lands with both lines" || bad "union-merged doc conflict lands" "rc=$rc: $out / $rdoc"

# == 19. a real conflict (no union driver) names the file, the origin commit that changed it and a one-line fix ===
WC="$TMP/w_conf"; new_worktree "$WC"; WC2="$TMP/w_conf2"; new_worktree "$WC2"
echo theirs19 > "$WC2/tracked.txt"; (cd "$WC2" && "$LAND" "theirs19 subject" -- tracked.txt --no-ship >/dev/null 2>&1)
echo mine19 > "$WC/tracked.txt"
out=$(cd "$WC" && "$LAND" "mine19" -- tracked.txt --no-ship 2>&1); rc=$?
{ [ $rc -ne 0 ] && grep -q "conflict in tracked.txt" <<<"$out" && grep -q "theirs19 subject" <<<"$out" && grep -q "git rebase $LAND_REMOTE/$LAND_BASE" <<<"$out" \
  && [ -z "$(git -C "$WC" status --porcelain --untracked-files=no)" ] && [ "$(git -C "$WC" log -1 --format=%s)" = mine19 ]; } \
  && ok "a rebase conflict prints the file, origin's commit and the resolution line" || bad "rebase conflict message" "rc=$rc: $out"

# == 20. a union-merged shell test that no longer parses (both sides edited the same line: union keeps both) is not pushed ===
WS="$TMP/w_unsh"; new_worktree "$WS"
printf 'test-*.sh merge=union\n' > "$WS/.gitattributes"; printf 'f() {\n  echo base\n}\n' > "$WS/test-x.sh"
git -C "$WS" add . && git -C "$WS" commit -q -m "union sh" && git -C "$WS" push -q origin "$LAND_BASE"
WS2="$TMP/w_unsh2"; new_worktree "$WS2"
printf 'g() {\n  echo base\n}\n' > "$WS2/test-x.sh"; (cd "$WS2" && "$LAND" "theirs20" -- test-x.sh --no-ship >"$TMP/t20" 2>&1)
printf 'h() {\n  echo base\n}\n' > "$WS/test-x.sh"
out=$(cd "$WS" && "$LAND" "mine20" -- test-x.sh --no-ship 2>&1); rc=$?
{ [ $rc -ne 0 ] && grep -q "no longer parses" <<<"$out" && [ "$(git -C "$BARE" log -1 --format=%s "$LAND_BASE")" = theirs20 ]; } \
  && ok "a union-merged .sh that no longer parses is refused, not pushed" || bad "union .sh parse guard" "rc=$rc: $out / theirs: $(cat "$TMP/t20") / $(git -C "$BARE" log -3 --format=%s "$LAND_BASE")"

# == 21. a legacy job-named board task (worktree.sh new's pre-12-09 default: one per agent job, never closed) is retired
# by the land that lands the job: merged into its parent, or done citing the pushed commit. A fake JSON board - never the real one.
JB="$TMP/jboard"; mkdir -p "$JB"; JCLI="$TMP/jcli"
cat > "$JCLI" <<'EOF2'
#!/usr/bin/env python3
import json, os, sys
f = os.path.join(os.environ["JB"], "board.json"); b = json.load(open(f)); a = sys.argv[1:]
open(os.path.join(os.environ["JB"], "calls"), "a").write(" ".join(a) + "\n")
if a[:2] == ["task", "list"]:
    want = a[a.index("--id") + 1]; print(json.dumps([t for t in b if t["id"] == want]))
elif a[:2] in (["task", "done"], ["task", "merge"]):
    t = next(t for t in b if t["id"] == a[2]); t["status"] = "done"
    t["note"] = ("merged into " + a[a.index("--into") + 1]) if a[1] == "merge" else a[a.index("--note") + 1]
    if "--commit" in a: t["commit"] = a[a.index("--commit") + 1]
    json.dump(b, open(f, "w")); print(t["id"])
else: sys.exit(1)
EOF2
chmod +x "$JCLI"; export JB
jrow() { python3 -c 'import json,sys; print(next((json.dumps(t, sort_keys=True) for t in json.load(open(sys.argv[1])) if t["id"] == sys.argv[2]), ""))' "$JB/board.json" "$1"; }
cat > "$JB/board.json" <<'EOF2'
[{"id":"jobA","status":"working","note":"created by worktree.sh new jobA","created":1},
 {"id":"jobB","status":"working","note":"created by worktree.sh new jobB","parent":"epic","created":1},
 {"id":"epic","status":"working"},
 {"id":"jobC","status":"working","note":"created by worktree.sh new jobC","created":1},
 {"id":"userD","status":"working","note":"a user task","created":1}]
EOF2
jland() {   # jland <worktree-name> <recorded task> [land args...]: a worktree that recorded <task>, landed once
  local w="$TMP/$1" t=$2; shift 2; new_worktree "$w"; echo "x-$RANDOM" > "$w/j-$(basename "$w").txt"
  echo "$t" > "$(git -C "$w" rev-parse --absolute-git-dir)/powos-task"
  (cd "$w" && LAND_JOB_CLOSE="$ROOT/tools/agents/board-job-task-close" LAND_AGENTS_CLI="$JCLI" LAND_QUEUE="$STUB_QUEUE" "$LAND" "land $(basename "$w")" -- "j-$(basename "$w").txt" --no-ship "$@" 2>&1)
}
out=$(jland jobA jobA); sha=$(git -C "$BARE" log -1 --format=%h "$LAND_BASE")
{ grep -q '"status": "done"' <<<"$(jrow jobA)" && grep -q "\"commit\": \"$sha\"" <<<"$(jrow jobA)" && grep -q "land: board: job task jobA closed (landed $sha)" <<<"$out" \
  && [ ! -e "$(git -C "$TMP/jobA" rev-parse --absolute-git-dir)/powos-task" ]; } \
  && ok "a legacy job-named task is closed citing the landed commit" || bad "legacy job task closed on land" "$out | $(jrow jobA)"
out=$(jland jobB jobB)
grep -q '"note": "merged into epic"' <<<"$(jrow jobB)" && grep -q '"status": "working"' <<<"$(jrow epic)" \
  && ok "a legacy job task with a parent is merged into it" || bad "legacy job task merged into parent" "$out | $(jrow jobB)"
out=$(jland jobC jobC --queue tools/phone/verify/fake.sh)
grep -q '"status": "working"' <<<"$(jrow jobC)" && grep -q "left open - the check just queued on it decides" <<<"$out" \
  && ok "a job task this land queues a check on stays open" || bad "job task with a queued check kept" "$out | $(jrow jobC)"
: > "$JB/calls"; out=$(jland wtE userD)
grep -q '"status": "working"' <<<"$(jrow userD)" && [ ! -s "$JB/calls" ] \
  && ok "an attached user task (another name) is never closed, nor the board asked" || bad "user task kept on land" "$out | $(cat "$JB/calls")"
out=$(jland userD userD)
grep -q '"status": "working"' <<<"$(jrow userD)" && ! grep -q "land: board:" <<<"$out" \
  && ok "a user task sharing the worktree's name (not made by new) is left alone" || bad "same-name user task kept" "$out | $(jrow userD)"

echo ""
# == 20. a staged exec bit survives under core.fileMode=false (the shared checkout's setting) ==============
# 12-14: `git commit -- <paths>` rebuilt the entry from disk and dropped `update-index --chmod=+x`, so
# lib/udev/powos-system-fs landed 100644, and the leftover staged mode then blocked the rebase.
WX="$TMP/wx"; new_worktree "$WX"
git -C "$WX" config core.fileMode false
git -C "$WX" update-index --chmod=+x tracked.txt
out=$(cd "$WX" && LAND_AGENTS_CLI="$STUB_CLI" LAND_SHIP="$STUB_SHIP" LAND_QUEUE="$STUB_QUEUE" \
  "$LAND" "exec bit" -- tracked.txt --no-ship 2>&1); rc=$?
mode=$(git -C "$BARE" ls-tree "$LAND_BASE" tracked.txt | cut -d' ' -f1)
[ $rc -eq 0 ] && [ "$mode" = 100755 ] && ok "a staged chmod +x lands (and pushes) under core.fileMode=false" \
  || bad "a staged chmod +x lands (and pushes) under core.fileMode=false" "rc=$rc mode=$mode $out"
[ -z "$(git -C "$WX" diff --cached --name-only)" ] && ok "nothing is left staged after the landing" \
  || bad "nothing is left staged after the landing" "$(git -C "$WX" diff --cached --name-status)"

echo "== Results: $PASS passed, $FAIL failed =="
[ $FAIL -eq 0 ]
