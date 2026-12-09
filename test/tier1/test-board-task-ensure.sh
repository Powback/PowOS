#!/usr/bin/env bash
# test-board-task-ensure.sh - 12-01: every agent hit "no board task" (queue.sh add / land.sh --queue) and fell back
# to QUEUE_NEW_TASK=1 by hand. tools/agents/board-task-ensure creates a missing task (working, title from the id or
# --title, note), keeps a done one refused, and worktree.sh new --task T attaches/creates T (powos-task). 12-09: `new`
# without --task creates NO task (one per agent job piled up open), and `done` closes a legacy job-named one
# (tools/agents/board-job-task-close: merged into its parent, or done citing the commit; a user task is never touched).
# A fake board CLI (BOARD_CLI) - nothing touches the real board.
set -u
REPO=$(cd "$(dirname "$0")/../.." && pwd)
ENS=$REPO/tools/agents/board-task-ensure
pass=0 fail=0
ok() { echo "  PASS $1"; pass=$((pass + 1)); }
no() { echo "  FAIL $1"; fail=$((fail + 1)); [ -n "${2:-}" ] && echo "       $2"; }
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT

# Fake board: $T/board.json is the task list; `task add` appends; $T/state "down" fails everything.
export BOARD_CLI=$T/cli BOARD_DIR=$T
echo '[{"id":"open-one","status":"working"},{"id":"old-done","status":"done"}]' > "$T/board.json"
cat > "$BOARD_CLI" <<'EOF'
#!/usr/bin/env python3
import json, os, sys
d = os.environ["BOARD_DIR"]
if open(os.path.join(d, "state")).read().strip() == "down": sys.exit(1)
b = json.load(open(os.path.join(d, "board.json")))
a = sys.argv[1:]
if a[:2] == ["task", "list"]:
    want = a[a.index("--id") + 1] if "--id" in a else None
    print(json.dumps([t for t in b if want is None or t["id"] == want]))
elif a[:2] == ["task", "add"]:
    r = {"id": a[a.index("--id") + 1], "title": a[2], "status": a[a.index("--status") + 1],
         "note": a[a.index("--note") + 1] if "--note" in a else ""}
    b.append(r); json.dump(b, open(os.path.join(d, "board.json"), "w")); print(r["id"])
elif a[:2] in (["task", "done"], ["task", "merge"]):
    t = next(t for t in b if t["id"] == a[2])
    if t.get("refuse"): print(f"'{t['id']}' can't be done: 1 planned step to do"); sys.exit(1)
    if a[1] == "merge":
        p = next(x for x in b if x["id"] == a[a.index("--into") + 1])
        if p["status"] == "done": print("already done"); sys.exit(1)
        t["note"] = "merged into " + p["id"]
    else:
        t["note"] = a[a.index("--note") + 1]; t["commit"] = a[a.index("--commit") + 1]; t["no_check"] = a[a.index("--no-check") + 1]
    t["status"] = "done"; json.dump(b, open(os.path.join(d, "board.json"), "w")); print(t["id"])
else: sys.exit(127)
EOF
chmod +x "$BOARD_CLI"; echo up > "$T/state"
row() { python3 -c 'import json,sys; print(next((json.dumps(t, sort_keys=True) for t in json.load(open(sys.argv[1])) if t["id"] == sys.argv[2]), ""))' "$T/board.json" "$1"; }

echo "board-task-ensure"
out=$("$ENS" open-one 2>"$T/err"); rc=$?
[ $rc = 0 ] && [ "$out" = open-one ] && [ ! -s "$T/err" ] && ok "an open task: its id, silently" || no "an open task: its id, silently" "rc=$rc $out $(cat "$T/err")"
out=$("$ENS" bt-headset_aec 2>"$T/err"); rc=$?
r=$(row bt-headset_aec)
{ [ $rc = 0 ] && [ "$out" = bt-headset_aec ] && grep -q '"status": "working"' <<<"$r" && grep -q '"title": "Bt headset aec"' <<<"$r" \
  && [ "$(wc -l < "$T/err" | tr -d " ")" = 1 ] && grep -q "board task 'bt-headset_aec' created" "$T/err"; } \
  && ok "a missing task is created (working, title from the id), one line" || no "a missing task is created" "rc=$rc $out | $r | $(cat "$T/err")"
out=$("$ENS" lights-s25 --title "Lights on the S25" --note "created by test" 2>/dev/null); r=$(row lights-s25)
grep -q '"title": "Lights on the S25"' <<<"$r" && grep -q '"note": "created by test"' <<<"$r" && ok "--title/--note used" || no "--title/--note used" "$r"
n=$(python3 -c 'import json,sys; print(len(json.load(open(sys.argv[1]))))' "$T/board.json")
"$ENS" lights-s25 >/dev/null 2>&1
[ "$(python3 -c 'import json,sys; print(len(json.load(open(sys.argv[1]))))' "$T/board.json")" = "$n" ] && ok "not created twice" || no "not created twice"
"$ENS" old-done >/dev/null 2>"$T/err"; rc=$?
[ $rc = 3 ] && grep -q "is done.*task set old-done --status working" "$T/err" && [ -z "$(row old-done | grep working)" ] \
  && ok "a done task: refused (rc 3) with how to reopen, not touched" || no "a done task refused" "rc=$rc $(cat "$T/err")"
echo down > "$T/state"; "$ENS" whatever >/dev/null 2>&1; rc=$?
[ $rc = 4 ] && ok "board unreachable: rc 4" || no "board unreachable: rc 4" "rc=$rc"
echo up > "$T/state"
"$ENS" 'bad id!' >/dev/null 2>&1; [ $? = 2 ] && ok "a bad id is refused" || no "a bad id is refused"

echo "worktree.sh new"
export HOME=$T/home POWOS_WT_ROOT=$T/pw POWOS_RUN_ROOT=$T/pw POWOS_BUILD_INPUTS_CACHE=$T/cache POWOS_WT_PREP=0 POWOS_WT_CONTEXT=0
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
mkdir -p "$HOME" "$T/pw"
git init -q --bare "$T/origin.git"; P=$T/pw/base; git init -q -b main "$P"; mkdir -p "$P/tools/agents" "$P/sources/powstream"; : > "$P/sources/powstream/source.conf"   # ready_line reads it
cp "$REPO/tools/agents/worktree.sh" "$ENS" "$REPO/tools/agents/board-job-task-close" "$P/tools/agents/"
git -C "$P" add -A; git -C "$P" commit -qm one; git -C "$P" remote add origin "$T/origin.git"; git -C "$P" push -q origin main
wt() { ( cd "$P" && bash tools/agents/worktree.sh "$@" ); }
n0=$(python3 -c 'import json,sys; print(len(json.load(open(sys.argv[1]))))' "$T/board.json")
wt new wake-word >/dev/null 2>"$T/err"
gd=$(git -C "$T/pw/wake-word" rev-parse --absolute-git-dir)
{ [ ! -e "$gd/powos-task" ] && [ -z "$(row wake-word)" ] && grep -q "board task: none" "$T/err" \
  && [ "$(python3 -c 'import json,sys; print(len(json.load(open(sys.argv[1]))))' "$T/board.json")" = "$n0" ]; } \
  && ok "new <name>: NO board task created or recorded (an agent job isn't a task)" || no "new <name>: no board task" "$(cat "$T/err") | $(row wake-word)"
wt new w2 --task open-one >/dev/null 2>"$T/err"
gd=$(git -C "$T/pw/w2" rev-parse --absolute-git-dir)
{ [ "$(cat "$gd/powos-task" 2>/dev/null)" = open-one ] && [ -z "$(row w2)" ]; } && ok "new <name> --task T: attaches T, creates nothing" || no "--task attaches" "$(cat "$T/err")"
wt new w4 --task user-ask >/dev/null 2>"$T/err"
gd=$(git -C "$T/pw/w4" rev-parse --absolute-git-dir)
{ [ "$(cat "$gd/powos-task" 2>/dev/null)" = user-ask ] && grep -q '"status": "working"' <<<"$(row user-ask)"; } \
  && ok "new <name> --task T (missing): T created + recorded" || no "--task missing creates" "$(cat "$T/err")"
echo down > "$T/state"
wt new w3 --task open-one >/dev/null 2>"$T/err"; rc=$?
[ $rc = 0 ] && [ -d "$T/pw/w3" ] && grep -q "board task: none attached" "$T/err" && ok "board down: worktree still made, says so" || no "board down" "rc=$rc $(cat "$T/err")"
echo up > "$T/state"

echo "worktree.sh done: legacy job-named tasks"
# legacy <name> <row-json>: a worktree as the pre-12-09 `new` left it - powos-task = its name - and that row on the board.
legacy() {
  wt new "$1" >/dev/null 2>&1; echo "$1" > "$(git -C "$T/pw/$1" rev-parse --absolute-git-dir)/powos-task"
  python3 -c 'import json,sys; b=json.load(open(sys.argv[1])); b.append(json.loads(sys.argv[2])); json.dump(b, open(sys.argv[1],"w"))' "$T/board.json" "$2"
}
head=$(git -C "$P" rev-parse --short HEAD)
legacy n2del '{"id":"n2del","status":"working","note":"created by worktree.sh new n2del","created":1}'
out=$(wt "done" n2del 2>&1); r=$(row n2del)
{ grep -q '"status": "done"' <<<"$r" && grep -q "\"commit\": \"$head\"" <<<"$r" && grep -q "landed $head" <<<"$r" && grep -q "job task n2del closed" <<<"$out"; } \
  && ok "done: a job-named task is closed citing the landed commit (--no-check)" || no "done closes a job task" "$out | $r"
python3 -c 'import json,sys; b=json.load(open(sys.argv[1])); b.append({"id":"epic","status":"working"}); json.dump(b, open(sys.argv[1],"w"))' "$T/board.json"
legacy gatespeed '{"id":"gatespeed","status":"working","note":"created by worktree.sh new gatespeed","parent":"epic","created":1}'
out=$(wt "done" gatespeed 2>&1); r=$(row gatespeed)
{ grep -q '"note": "merged into epic"' <<<"$r" && grep -q '"status": "done"' <<<"$r" && grep -q '"status": "working"' <<<"$(row epic)"; } \
  && ok "done: a job task with a parent is merged into it" || no "done merges into the parent" "$out | $r"
legacy term-picker '{"id":"term-picker","status":"working","note":"user named it","created":1}'
out=$(wt "done" term-picker 2>&1)
grep -q '"status": "working"' <<<"$(row term-picker)" && ! grep -q "board:" <<<"$out" \
  && ok "done: a user task sharing the worktree's name (not made by new) is left alone" || no "user task kept" "$out | $(row term-picker)"
legacy planned '{"id":"planned","status":"working","note":"created by worktree.sh new planned","refuse":1,"created":1}'
out=$(wt "done" planned 2>&1)
grep -q '"status": "working"' <<<"$(row planned)" && grep -q "job task planned left open - .*planned step" <<<"$out" && [ ! -d "$T/pw/planned" ] \
  && ok "done: a refused close (open steps) is left open and said; the worktree still goes" || no "refused close" "$out | $(row planned)"
out=$(wt "done" w2 2>&1)
grep -q '"status": "working"' <<<"$(row open-one)" && ! grep -q "board:" <<<"$out" && ok "done: an attached --task user task is never closed" || no "--task task kept" "$out"

echo "pass=$pass fail=$fail"
[ "$fail" = 0 ]
