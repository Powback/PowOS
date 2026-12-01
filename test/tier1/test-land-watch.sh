#!/bin/bash
# test-land-watch.sh: tools/agents/land-watch + tools/agents/land.sh --committed against a throwaway bare origin and
# agent worktrees (agent/* branches) - no real repo, phone, board or ship. Commit ages come from GIT_COMMITTER_DATE.
#   aged commit            -> landed on origin; a fresh one (< LAND_WATCH_MIN) is not
#   aged commit + dirty    -> only the committed HEAD lands; the uncommitted edit/untracked file stay untouched
#   failing land (conflict)-> one inbox line + .land-watch-failed; no retry on the same HEAD; a new commit retries
#   abandoned (> MAX_H), runner checkout, non-agent branch -> never landed
# Usage: bash test/tier1/test-land-watch.sh
set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
WATCH="$ROOT/tools/agents/land-watch"
PASS=0; FAIL=0
ok()  { echo "  ok   - $1"; PASS=$((PASS+1)); }
bad() { echo "  FAIL - $1"; FAIL=$((FAIL+1)); [ -n "${2:-}" ] && echo "         $2"; }

TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
export LAND_BASE=main LAND_REMOTE=origin LAND_WATCH_MIN=8 LAND_WATCH_MAX_H=12
export LAND_WATCH_ROOT="$TMP/pw" LAND_WATCH_REPO="$TMP/repo" LAND_WATCH_LOG="$TMP/land-watch.log"
export LAND_WATCH_INBOX="$TMP/inbox.jsonl" LAND_WATCH_LAND="$ROOT/tools/agents/land.sh"
printf '#!/bin/bash\nprintf "%%s\\n" "$@" >> "$0.log"\n' > "$TMP/ship.sh"; chmod +x "$TMP/ship.sh"
export LAND_SHIP="$TMP/ship.sh" LAND_TMP_ROOT="$TMP/land-tmp"

BARE="$TMP/origin.git"; git init -q --bare "$BARE"
git clone -q "$BARE" "$TMP/repo" 2>/dev/null
git -C "$TMP/repo" checkout -q -b main
for f in a b c d e f g; do echo "$f base" > "$TMP/repo/$f.txt"; done
git -C "$TMP/repo" add . && git -C "$TMP/repo" commit -q -m seed && git -C "$TMP/repo" push -q origin main
mkdir -p "$TMP/pw"
wt() { git -C "$TMP/repo" fetch -q origin main; git -C "$TMP/repo" worktree add -q -b "${2:-agent/$1}" "$TMP/pw/$1" origin/main; }
commit_aged() {   # commit_aged <wt> <file> <text> <minutes ago>
  echo "$3" > "$TMP/pw/$1/$2"
  ( cd "$TMP/pw/$1" && git add "$2" &&
    GIT_COMMITTER_DATE="@$(( $(date +%s) - $4 * 60 )) +0000" GIT_AUTHOR_DATE="@$(( $(date +%s) - $4 * 60 )) +0000" \
      git commit -q -m "$1: $3" )
}
on_origin() { git -C "$BARE" log main --format=%s | grep -qxF "$1"; }
run() { python3 "$WATCH" run; }

# -- 1. aged commit lands, fresh one waits ------------------------------------------------------------------------
wt aged;  commit_aged aged a.txt "aged change" 20
wt fresh; commit_aged fresh b.txt "fresh change" 2
run
on_origin "aged: aged change" && ok "a commit 20 min old auto-lands" || bad "a commit 20 min old auto-lands" "$(cat "$LAND_WATCH_LOG")"
on_origin "fresh: fresh change" && bad "a 2-min-old commit waits" || ok "a 2-min-old commit waits"
grep -q "aged: landed" "$LAND_WATCH_LOG" && ok "the landing is logged" || bad "the landing is logged" "$(cat "$LAND_WATCH_LOG")"
[ -z "$(git -C "$TMP/pw/aged" cherry origin/main HEAD | grep '^+')" ] && ok "the clean worktree has nothing unlanded after" \
  || bad "the clean worktree has nothing unlanded after" "$(git -C "$TMP/pw/aged" cherry origin/main HEAD)"
n=$(git -C "$BARE" rev-list --count main); run
[ "$(git -C "$BARE" rev-list --count main)" = "$n" ] && ok "a second pass lands nothing twice" || bad "a second pass lands nothing twice"

# -- 2. dirty tree: only the committed HEAD lands ------------------------------------------------------------------
wt dirty; commit_aged dirty c.txt "committed part" 15
echo "uncommitted edit" > "$TMP/pw/dirty/d.txt"; echo "also uncommitted" >> "$TMP/pw/dirty/c.txt"
echo new > "$TMP/pw/dirty/untracked.txt"
before=$(git -C "$TMP/pw/dirty" status --porcelain); head_before=$(git -C "$TMP/pw/dirty" rev-parse HEAD)
run
on_origin "dirty: committed part" && ok "dirty tree: the committed HEAD lands" || bad "dirty tree: the committed HEAD lands" "$(tail -20 "$LAND_WATCH_LOG")"
[ "$(git -C "$BARE" show main:c.txt)" = "committed part" ] && ok "dirty tree: origin has the committed content only" \
  || bad "dirty tree: origin has the committed content only" "$(git -C "$BARE" show main:c.txt)"
[ "$(git -C "$BARE" show main:d.txt)" = "d base" ] && ok "dirty tree: the uncommitted edit did not land" || bad "dirty tree: the uncommitted edit did not land"
[ "$(git -C "$TMP/pw/dirty" status --porcelain)" = "$before" ] && [ "$(cat "$TMP/pw/dirty/d.txt")" = "uncommitted edit" ] \
  && [ "$(tail -1 "$TMP/pw/dirty/c.txt")" = "also uncommitted" ] && [ -f "$TMP/pw/dirty/untracked.txt" ] \
  && ok "dirty tree: working changes untouched" || bad "dirty tree: working changes untouched" "$(git -C "$TMP/pw/dirty" status --porcelain)"
[ "$(git -C "$TMP/pw/dirty" rev-parse HEAD)" = "$head_before" ] && ok "dirty tree: its branch is not moved" || bad "dirty tree: its branch is not moved"
[ -z "$(git -C "$TMP/repo" stash list)" ] && ok "no stash used" || bad "no stash used"
n=$(git -C "$BARE" rev-list --count main); run
[ "$(git -C "$BARE" rev-list --count main)" = "$n" ] && ! grep -q "dirty: landing" <(sed -n '/dirty: landed/,$p' "$LAND_WATCH_LOG" | tail -n +2) \
  && ok "dirty tree: the landed HEAD is not landed again" || bad "dirty tree: the landed HEAD is not landed again" "$(tail -5 "$LAND_WATCH_LOG")"

# -- 3. failing land: inbox + marker, no retry until a new commit -------------------------------------------------
wt conflict; commit_aged conflict e.txt "mine" 30
( cd "$TMP/repo" && git pull -q --rebase origin main 2>/dev/null; echo theirs > e.txt && git commit -qam "theirs" && git push -q origin main )
run
on_origin "conflict: mine" && bad "a conflicting commit does not land" || ok "a conflicting commit does not land"
[ "$(grep -c '"from": "land-watch"' "$LAND_WATCH_INBOX" 2>/dev/null)" = 1 ] && ok "the failure is one coordinator-inbox message" \
  || bad "the failure is one coordinator-inbox message" "$(cat "$LAND_WATCH_INBOX" 2>/dev/null)"
python3 -c 'import json,sys; [json.loads(l) for l in open(sys.argv[1])]' "$LAND_WATCH_INBOX" && grep -q '"to": "coordinator"' "$LAND_WATCH_INBOX" \
  && ok "inbox line is coordinator-relay JSON" || bad "inbox line is coordinator-relay JSON"
[ -f "$TMP/pw/conflict/.land-watch-failed" ] && grep -q "conflict" "$TMP/pw/conflict/.land-watch-failed" \
  && ok ".land-watch-failed has the reason" || bad ".land-watch-failed has the reason"
[ -z "$(git -C "$TMP/pw/conflict" status --porcelain --untracked-files=no)" ] && [ ! -d "$(git -C "$TMP/pw/conflict" rev-parse --git-path rebase-merge)" ] \
  && ok "the failed land left no rebase behind" || bad "the failed land left no rebase behind"
run
[ "$(grep -c '"from": "land-watch"' "$LAND_WATCH_INBOX")" = 1 ] && ok "same HEAD: not retried" || bad "same HEAD: not retried" "$(cat "$LAND_WATCH_INBOX")"
( cd "$TMP/pw/conflict" && git fetch -q origin && git rebase -q origin/main >/dev/null 2>&1; git checkout -q --theirs e.txt 2>/dev/null
  echo "mine, merged" > e.txt; git add e.txt; GIT_EDITOR=true git rebase --continue >/dev/null 2>&1 )
commit_aged conflict f.txt "fixed" 9
run
on_origin "conflict: fixed" && ok "a new commit makes it land again" || bad "a new commit makes it land again" "$(tail -15 "$LAND_WATCH_LOG")"
[ ! -f "$TMP/pw/conflict/.land-watch-failed" ] && ok ".land-watch-failed cleared after a landing" || bad ".land-watch-failed cleared after a landing"

# -- 4. never: abandoned work, runner checkouts, non-agent branches -----------------------------------------------
wt old;    commit_aged old g.txt "two days old" 2880
wt runner; commit_aged runner g.txt "runner" 30; echo verify-runner > "$TMP/pw/runner/.powos-runner-checkout"
wt other other-branch; commit_aged other g.txt "not an agent branch" 30
run
on_origin "old: two days old" && bad "abandoned (> MAX_H) work is not auto-landed" || ok "abandoned (> MAX_H) work is not auto-landed"
grep -q "old: .*abandoned" "$LAND_WATCH_LOG" && ok "abandoned work is logged" || bad "abandoned work is logged"
on_origin "runner: runner" && bad "a runner checkout is never landed" || ok "a runner checkout is never landed"
on_origin "other: not an agent branch" && bad "a non-agent/* branch is never landed" || ok "a non-agent/* branch is never landed"

# -- 5. one land per worktree: a held lock -> exit 4, nothing pushed ----------------------------------------------
wt locked; commit_aged locked g.txt "locked" 20
lk=$(git -C "$TMP/pw/locked" rev-parse --path-format=absolute --git-path powos-land.lock); mkdir "$lk"; echo $$ > "$lk/pid"
run
on_origin "locked: locked" && bad "a held land lock blocks the landing" || ok "a held land lock blocks the landing"
grep -q "locked: another land is running" "$LAND_WATCH_LOG" && ok "busy is logged, not a failure" || bad "busy is logged, not a failure" "$(tail -5 "$LAND_WATCH_LOG")"
rm -rf "$lk"

echo "== Results: $PASS passed, $FAIL failed =="
[ "$FAIL" -eq 0 ]
