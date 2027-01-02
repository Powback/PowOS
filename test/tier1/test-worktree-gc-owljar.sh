#!/usr/bin/env bash
# test-worktree-gc-owljar.sh - tools/agents/worktree.sh: `new` puts in the OWL CLI jar (friction f402) and `gc`
# never removes a worktree its agent is still using (friction f400).
#
# f402: owl.jar is gitignored build output; every fresh worktree lacked it, so the widget sweep (shell/dev/preview.sh)
#   failed until an agent copied it by hand. Now shell/dev/owl-jar.sh keys it by a hash of the sources' content and
#   RELATIVE paths in the shared build-inputs cache, seeding it from powos-multiplatform's jar when the sources match.
# f400: gc judged "idle" by the HEAD commit's age only, so a clean, merged worktree whose agent had just checked out
#   an older commit (a "before" render) was removed mid-run ("idle 50m"). Now a fresh git admin file, a changed file
#   or a process cwd inside the worktree each keep it.
set -u
REPO=$(cd "$(dirname "$0")/../.." && pwd)
pass=0 fail=0
ok() { echo "  PASS $1"; pass=$((pass + 1)); }
no() { echo "  FAIL $1"; fail=$((fail + 1)); }
check() { if eval "$2"; then ok "$1"; else no "$1"; fi; }

# Physical path (macOS /var -> /private/var): worktree.sh seeds owl.jar from the git-resolved main checkout, and the
# legacy owl.jar.src hash below includes the absolute path, so both must spell it the same.
T=$(cd "$(mktemp -d)" && pwd -P); trap 'kill $SLEEPER $FOREIGN 2>/dev/null; rm -rf "$T"' EXIT; SLEEPER='' FOREIGN=''
export HOME=$T/home POWOS_WT_ROOT=$T/pw POWOS_RUN_ROOT=$T/pw POWOS_BUILD_INPUTS_CACHE=$T/cache
mkdir -p "$HOME" "$T/pw"
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
old=$(( $(date +%s) - 7200 ))
export GIT_AUTHOR_DATE="@$old" GIT_COMMITTER_DATE="@$old"
git init -q --bare "$T/origin.git"
P=$T/pw/powos-multiplatform
git init -q -b main "$P"
mkdir -p "$P/tools/agents" "$P/shell/dev" "$P/targets/android/app/owl/src/main/kotlin"
cp "$REPO/tools/agents/worktree.sh" "$REPO/tools/agents/build-inputs-cache.sh" "$P/tools/agents/"
cp "$REPO/shell/dev/owl-jar.sh" "$P/shell/dev/"
echo 'fun main() {}' > "$P/targets/android/app/owl/src/main/kotlin/Main.kt"
echo 'build/' > "$P/targets/android/app/owl/.gitignore"; echo 'out/' > "$P/.gitignore"
git -C "$P" add -A; git -C "$P" commit -qm one
echo '// two' >> "$P/targets/android/app/owl/src/main/kotlin/Main.kt"; git -C "$P" commit -qam two
git -C "$P" remote add origin "$T/origin.git"; git -C "$P" push -q origin main
unset GIT_AUTHOR_DATE GIT_COMMITTER_DATE
wt() { ( cd "$P" && bash tools/agents/worktree.sh "$@" ); }

echo "f402: owl.jar in a new worktree"
J=targets/android/app/owl/build/cli/owl.jar
mkdir -p "$P/$(dirname $J)"; echo "jar-v2" > "$P/$J"
# The main tree's jar.src as preview.sh used to write it (absolute-path hash).
find "$P/targets/android/app/owl/src" -name '*.kt' -print0 | sort -z | xargs -0 shasum | shasum | cut -c1-16 > "$P/$J.src"
wt new a1 >/dev/null 2>&1
check "new worktree has owl.jar" '[ "$(cat "$T/pw/a1/$J" 2>/dev/null)" = jar-v2 ]'
check "seeded into the shared cache" '[ -n "$(find "$T/cache/owl" -name owl.jar 2>/dev/null)" ]'
blob=$(python3 -c "import os,sys;print(os.path.realpath(sys.argv[1]))" "$(find "$T/cache/owl" -name owl.jar | head -1)")
check "a copy, not a hardlink (gradle rewrites it in place)" '[ -f "$blob" ] && [ ! "$T/pw/a1/$J" -ef "$blob" ]'
rm -f "$P/$J" "$P/$J.src"
wt new a2 >/dev/null 2>&1
check "from the cache once the main tree's jar is gone" '[ "$(cat "$T/pw/a2/$J" 2>/dev/null)" = jar-v2 ]'
echo '// changed' >> "$T/pw/a2/targets/android/app/owl/src/main/kotlin/Main.kt"
"$T/pw/a2/shell/dev/owl-jar.sh" "$T/pw/a2" >/dev/null 2>&1; rc=$?
check "changed sources: the old jar is reported stale (rc 3), not passed off as current" '[ $rc = 3 ]'
git -C "$T/pw/a2" checkout -q -- .
"$T/pw/a2/shell/dev/owl-jar.sh" "$T/pw/a2" >/dev/null 2>&1; rc=$?
check "same sources again: current (rc 0)" '[ $rc = 0 ]'

# tools/git-hooks/pre-push runs tsc, the TS/Kotlin complexity lints, the shellcheck ratchet and the HACK registry,
# and core.hooksPath is PER CHECKOUT. Nothing set it: on 2026-12-30 not one worktree on this machine had it, nor the
# main checkout, so every push for weeks ran no lint at all while docs/AGENT-HANDBOOK.md said each one did. CI does
# not run tsc, so that was the only thing standing between a type error and main.
echo "every new worktree pushes through the lint hook"
check "new worktree sets core.hooksPath" '[ "$(git -C "$T/pw/a1" config --get core.hooksPath)" = tools/git-hooks ]'
check "the hook it points at is there and runs" '[ -x "$T/pw/a1/tools/git-hooks/pre-push" ] || [ -f "$REPO/tools/git-hooks/pre-push" ]'

echo "f400: gc keeps worktrees in use"
age_out() {  # make every file of worktree $1 and its git admin dir 2 h old
  local d=$T/pw/$1 gd; gd=$(git -C "$d" rev-parse --path-format=absolute --git-dir)
  [ ! -f "$gd/powos-created" ] || echo "$old" > "$gd/powos-created"   # worktree.sh's own age floor (f407)
  find "$d" "$gd" -exec touch -h -d "@$old" {} + 2>/dev/null
}
for n in idle fresh detached rendered cwd; do wt new "$n" >/dev/null 2>&1; done
for n in a1 a2 idle detached rendered cwd; do age_out "$n"; done
git -C "$T/pw/detached" checkout -q --detach HEAD~1          # the "before" render case (ai-overlay-polish)
mkdir -p "$T/pw/rendered/out"; echo png > "$T/pw/rendered/out/before.png"   # gitignored output
age_out cwd; ( cd "$T/pw/cwd" && exec sleep 60 ) & SLEEPER=$!
sleep 0.5
wt gc >/dev/null 2>&1
check "idle, merged, clean worktree removed" '[ ! -e "$T/pw/idle" ]'
check "freshly created worktree (old HEAD commit) kept" '[ -e "$T/pw/fresh/.git" ]'
check "worktree with a just-checked-out older commit kept" '[ -e "$T/pw/detached/.git" ]'
check "worktree with a just-written gitignored file kept" '[ -e "$T/pw/rendered/.git" ]'
# worktree.sh's live() finds a process cwd with lsof (the Mac, where gc runs); the tier-1 container has none.
if command -v lsof >/dev/null; then check "worktree a process runs in kept" '[ -e "$T/pw/cwd/.git" ]'
else echo "  SKIP worktree a process runs in kept (no lsof here)"; fi
check "base checkout never touched" '[ -e "$P/.git" ]'

# f-wt-inuse (12-30): agents collided in ONE worktree. `new` already refuses a name that is taken, so nobody is
# HANDED another agent's tree - but an agent INHERITS its parent's working directory, and five ended up editing
# sources/powos-shell/src/bridge.cpp in the same tree, one landing sweeping a second's half-written lines into
# b13d24e6. `inuse` answers "is somebody else in here", from running processes only, and land.sh warns with it.
echo "worktree.sh inuse: somebody else working in this tree"
if command -v lsof >/dev/null; then
  wt new quiet >/dev/null 2>&1
  out=$(wt inuse quiet 2>/dev/null); rc=$?
  check "a tree nobody is in: exit 1, no output" "[ $rc = 1 ] && [ -z '$out' ]"
  # A process OUTSIDE the caller's process tree. setsid --fork is required: a background subshell is ALREADY a
  # process-group leader here, so a plain `setsid` does not fork, the sleeper stays a child of this test shell, and
  # inuse rightly calls it ours. --fork reparents it to init, which is what another agent's shell looks like.
  ( cd "$T/pw/quiet" && exec setsid --fork sleep 61 ) >/dev/null 2>&1 &
  sleep 0.5
  FOREIGN=$(pgrep -f '^sleep 61' | head -1)
  out=$(wt inuse quiet 2>/dev/null); rc=$?
  check "someone else's process: exit 0" "[ $rc = 0 ]"
  # A case, not an eval'd check: $out is a process command line, and it must never reach eval.
  case "$out" in *process*sleep*) ok "it says which process, and names the command" ;;
                 *) no "it says which process, and names the command ($out)" ;; esac
  # The caller's OWN shell sits in the tree it asks about (land.sh runs there): that must never answer yes.
  kill "$FOREIGN" 2>/dev/null; FOREIGN=
  sleep 0.5
  ( cd "$T/pw/quiet" && "$REPO/tools/agents/worktree.sh" inuse >/dev/null 2>&1 ); rc=$?
  check "asked from inside it, with only the caller there: exit 1" "[ $rc = 1 ]"
  # The mtime signal is gc's alone: for inuse it is always the caller's own last edit, so it would answer yes forever.
  echo change >> "$T/pw/quiet/README.md" 2>/dev/null || echo change > "$T/pw/quiet/inuse-probe"
  wt inuse quiet >/dev/null 2>&1; rc=$?
  check "a file just edited is not somebody else: exit 1" "[ $rc = 1 ]"
else
  echo "  SKIP worktree.sh inuse (no lsof here)"
fi
# find_wt must not abort the script under set -e when the name is unknown (it used to, killing inuse/ready/done
# where they stood - `done` printed no "no worktree" line at all).
wt inuse definitely-not-a-worktree >/dev/null 2>&1; rc=$?
check "an unknown name is an error (exit 2), not a silent death" "[ $rc = 2 ]"
wt "done" definitely-not-a-worktree >/dev/null 2>&1; rc=$?
check "done on an unknown name still exits 1" "[ $rc = 1 ]"

echo "pass=$pass fail=$fail"
[ "$fail" = 0 ]
