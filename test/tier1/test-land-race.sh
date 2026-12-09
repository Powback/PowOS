#!/bin/bash
# test-land-race.sh: tools/agents/land.sh when main keeps moving underneath it (12-09: agents landing concurrently got
# "cannot lock ref" / non-fast-forward and land.sh gave up after one retry). A throwaway repo + local bare remote; a
# `git` shim on PATH lands a rival commit right before each of land.sh's first N pushes (a genuine race), and the
# repo's pre-push hook is the real tools/git-hooks/pre-push over a stub changed-lints.sh that counts its runs.
#   1. three races in a row, rivals touch other files -> lands after 3 retries, lints ran once (later tries skip)
#   2. a rival edits the landed file -> the retry re-runs the lints
#   3. a lint refusal -> no retry, exit 3, nothing pushed
#   4. "cannot lock ref" on fetch -> retried, lands
#   5. races beyond LAND_PUSH_TRIES -> gives up (exit 3), never --force
# Usage: bash test/tier1/test-land-race.sh. No pipefail (see test-land.sh): assertions grep captured variables.
set -u
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
LAND="$ROOT/tools/agents/land.sh"
PASS=0; FAIL=0
ok()  { echo "  ok   - $1"; PASS=$((PASS+1)); }
bad() { echo "  FAIL - $1"; FAIL=$((FAIL+1)); [ -n "${2:-}" ] && echo "         $2"; }
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
export LAND_RETRY_PAUSE=0 LAND_BASE=main LAND_REMOTE=origin LAND_AGENTS_CLI=/usr/bin/true LAND_SHIP=/usr/bin/true LAND_QUEUE=/usr/bin/true
REAL_GIT=$(command -v git)

BARE="$TMP/remote.git"; git init -q --bare "$BARE"
SEED="$TMP/seed"; git clone -q "$BARE" "$SEED" 2>/dev/null
git -C "$SEED" config user.email t@t; git -C "$SEED" config user.name t; git -C "$SEED" checkout -q -b main
mkdir -p "$SEED/tools/lint" "$SEED/tools/git-hooks"
cp "$ROOT/tools/git-hooks/pre-push" "$SEED/tools/git-hooks/pre-push"
# The stub lint: counts runs in $LINT_LOG, refuses when a pushed file contains LINTFAIL.
cat > "$SEED/tools/lint/changed-lints.sh" <<'EOF'
#!/bin/bash
echo run >> "$LINT_LOG"
for f in "$@"; do grep -q LINTFAIL "$f" 2>/dev/null && { echo "lint: $f fails" >&2; exit 1; }; done
exit 0
EOF
printf 'a\nb\nc\nd\ne\n' > "$SEED/mine.txt"; echo seed > "$SEED/other.txt"
git -C "$SEED" add -A; git -C "$SEED" commit -q -m seed; git -C "$SEED" push -q origin main

new_worktree() {
  git clone -q "$BARE" "$1" 2>/dev/null; git -C "$1" checkout -q main
  git -C "$1" config user.email t@t; git -C "$1" config user.name t
  git -C "$1" config core.hooksPath tools/git-hooks
}
RIVAL="$TMP/rival"; new_worktree "$RIVAL"; git -C "$RIVAL" config core.hooksPath /dev/null
# shim <races> <rival file> [fetch-locks]: before each of the first <races> pushes, the rival lands a commit on
# <rival file>; the first [fetch-locks] fetches fail with git's lock error.
shim() {
  local bin="$TMP/bin-$RANDOM"; mkdir -p "$bin"; echo 0 > "$bin/pushes"; echo 0 > "$bin/fetches"
  cat > "$bin/git" <<EOF
#!/bin/bash
if [ "\$1" = fetch ]; then
  n=\$(( \$(cat "$bin/fetches") + 1 )); echo \$n > "$bin/fetches"
  [ \$n -le ${3:-0} ] && { echo "error: cannot lock ref 'refs/remotes/origin/main': is at 1 but expected 2" >&2; exit 1; }
fi
if [ "\$1" = push ]; then
  n=\$(( \$(cat "$bin/pushes") + 1 )); echo \$n > "$bin/pushes"
  if [ \$n -le $1 ]; then
    ( cd "$RIVAL" && "$REAL_GIT" pull -q --rebase origin main && echo "rival \$n" >> "$2" &&
      "$REAL_GIT" commit -qam "rival \$n" && "$REAL_GIT" push -q origin main ) >/dev/null 2>&1
  fi
fi
exec "$REAL_GIT" "\$@"
EOF
  chmod +x "$bin/git"; echo "$bin"
}
land_in() {   # land_in <worktree> <shim bin> <land args...>
  local w=$1 bin=$2; shift 2
  (cd "$w" && PATH="$bin:$PATH" "$LAND" "$@" 2>&1)
}

# == 1. three races, rivals on other.txt: lands after 3 retries, lints once ===========================
W="$TMP/w1"; new_worktree "$W"; export LINT_LOG="$TMP/lint1.log"; : > "$LINT_LOG"
sed -i.bak 's/^a$/A1/' "$W/mine.txt"; rm -f "$W/mine.txt.bak"
out=$(land_in "$W" "$(shim 3 other.txt)" "mine 1" -- mine.txt --no-ship); rc=$?
[ $rc -eq 0 ] && ok "3 races in a row: lands" || bad "3 races in a row: lands" "rc=$rc: $out"
grep -q "after 3 retries" <<<"$out" && ok "reports 3 retries" || bad "reports 3 retries" "$out"
log=$(git -C "$BARE" log main --format=%s)
grep -q "^mine 1$" <<<"$log" && grep -q "^rival 3$" <<<"$log" && ok "both on main, on top of the rivals" || bad "both on main" "$log"
[ "$(head -1 <<<"$log")" = "mine 1" ] && ok "mine is the tip (rebased, not forced over the rivals)" || bad "mine is the tip" "$log"
runs=$(wc -l < "$LINT_LOG" | tr -d ' ')
[ "$runs" -eq 1 ] && ok "lints ran $runs time(s): retries with untouched files skip them" || bad "lints re-ran on untouched files" "runs=$runs: $out"

# == 2. a rival edits mine.txt (another line): the retry re-runs the lints ===========================
W="$TMP/w2"; new_worktree "$W"; export LINT_LOG="$TMP/lint2.log"; : > "$LINT_LOG"
sed -i.bak 's/^b$/B2/' "$W/mine.txt"; rm -f "$W/mine.txt.bak"
out=$(land_in "$W" "$(shim 1 mine.txt)" "mine 2" -- mine.txt --no-ship); rc=$?
[ $rc -eq 0 ] && ok "rival on the same file: lands" || bad "rival on the same file: lands" "rc=$rc: $out"
runs=$(wc -l < "$LINT_LOG" | tr -d ' ')
# The rejected first push may or may not have run the hook (git decides non-fast-forward first): >= 1 run, and the
# landed try ran it on the rebased content (not skipped).
grep -q "not re-run" <<<"$out" && bad "lints skipped although the rebase changed mine.txt" "$out" || ok "lints re-ran after the rebase changed the file (runs=$runs)"

# == 3. a lint refusal is final ======================================================================
W="$TMP/w3"; new_worktree "$W"; export LINT_LOG="$TMP/lint3.log"; : > "$LINT_LOG"
echo LINTFAIL >> "$W/mine.txt"
before=$(git -C "$BARE" rev-parse main)
out=$(land_in "$W" "$(shim 0 other.txt)" "mine 3" -- mine.txt --no-ship); rc=$?
[ $rc -eq 3 ] && ok "lint refusal exits 3" || bad "lint refusal exits 3" "rc=$rc: $out"
grep -q "push raced" <<<"$out" && bad "a lint refusal was retried" "$out" || ok "a lint refusal isn't retried"
[ "$(git -C "$BARE" rev-parse main)" = "$before" ] && ok "nothing pushed" || bad "nothing pushed"

# == 4. "cannot lock ref" on fetch is retried ========================================================
W="$TMP/w4"; new_worktree "$W"; export LINT_LOG="$TMP/lint4.log"; : > "$LINT_LOG"
sed -i.bak 's/^c$/C4/' "$W/mine.txt"; rm -f "$W/mine.txt.bak"
out=$(land_in "$W" "$(shim 0 other.txt 2)" "mine 4" -- mine.txt --no-ship); rc=$?
[ $rc -eq 0 ] && grep -q "^mine 4$" <<<"$(git -C "$BARE" log main --format=%s)" && ok "fetch lock race retried, lands" || bad "fetch lock race retried, lands" "rc=$rc: $out"

# == 5. more races than LAND_PUSH_TRIES: gives up, never forces =======================================
W="$TMP/w5"; new_worktree "$W"; export LINT_LOG="$TMP/lint5.log"; : > "$LINT_LOG"
sed -i.bak 's/^d$/D5/' "$W/mine.txt"; rm -f "$W/mine.txt.bak"
out=$(cd "$W" && PATH="$(shim 9 other.txt):$PATH" LAND_PUSH_TRIES=2 "$LAND" "mine 5" -- mine.txt --no-ship 2>&1); rc=$?
[ $rc -eq 3 ] && grep -q "push failed 2 times" <<<"$out" && ok "gives up after LAND_PUSH_TRIES" || bad "gives up after LAND_PUSH_TRIES" "rc=$rc: $out"
log=$(git -C "$BARE" log main --format=%s)
grep -q "^rival 2$" <<<"$log" && ! grep -q "^mine 5$" <<<"$log" && ok "the rivals' commits kept (no force-push)" || bad "rivals kept" "$log"

echo "== Results: $PASS passed, $FAIL failed =="
[ $FAIL -eq 0 ]
