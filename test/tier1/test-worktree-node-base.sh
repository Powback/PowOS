#!/usr/bin/env bash
# shellcheck disable=SC2016,SC2034  # check() evals its single-quoted conditions; out/dry/G/L are read there
# test-worktree-node-base.sh - tools/agents/node-base.sh + worktree.sh: every new worktree gets shell/node_modules from
# ONE shared install per shell/package-lock.json, and nothing type-checks silently without it.
#
# 12-09: worktree.sh linked shell/node_modules from the powos-multiplatform checkout; that checkout was retired, new
# worktrees got none, and shell/dev/gate.sh printed "tsc: skipped" and passed - agents gated without type-checking.
# Covered here: the install happens once per lock (also when two `new`s race), a lock bump gets its own key, gc prunes
# only keys nothing links to (never the one in use, never anything outside node-base), and the gate / the push lints
# fail with the fix command instead of skipping.
set -u
REPO=$(cd "$(dirname "$0")/../.." && pwd)
pass=0 fail=0
ok() { echo "  PASS $1"; pass=$((pass + 1)); }
no() { echo "  FAIL $1"; fail=$((fail + 1)); }
check() { if eval "$2"; then ok "$1"; else no "$1"; return 1; fi; }

T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
export HOME=$T/home POWOS_WT_ROOT=$T/pw POWOS_RUN_ROOT=$T/pw POWOS_BUILD_INPUTS_CACHE=$T/cache
export POWOS_WT_PREP=0 POWOS_WT_TASK=0 POWOS_WT_CONTEXT=0 POWOS_WT_RMLOG=$T/rm.log
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
mkdir -p "$HOME" "$T/pw" "$T/bin"
NB=$T/pw/node-base
# A stub npm: counts its runs, takes a second (so racing `new`s overlap), and installs a tsc.
cat > "$T/bin/npm" <<EOF
#!/bin/bash
echo "run pid=\$\$ ppid=\$PPID dir=\$PWD t=\$(date +%s)" >> "$T/npm-calls"; sleep 1
[ "\$1" = ci ] && [ -f package-lock.json ] || exit 1
mkdir -p node_modules/.bin && printf '#!/bin/sh\necho tsc\n' > node_modules/.bin/tsc && chmod +x node_modules/.bin/tsc
EOF
chmod +x "$T/bin/npm"; export POWOS_NODE_BASE_NPM=$T/bin/npm
calls() { wc -l < "$T/npm-calls" 2>/dev/null | tr -d ' ' || echo 0; }

git init -q --bare "$T/origin.git"
P=$T/main; git init -q -b main "$P"
mkdir -p "$P/tools/agents" "$P/shell"
cp "$REPO/tools/agents/worktree.sh" "$REPO/tools/agents/node-base.sh" "$P/tools/agents/"
echo '{"name":"s"}' > "$P/shell/package.json"; echo '{"lock":1}' > "$P/shell/package-lock.json"
echo node_modules > "$P/shell/.gitignore"
git -C "$P" add -A; git -C "$P" commit -qm one; git -C "$P" remote add origin "$T/origin.git"; git -C "$P" push -q origin main
wt() { ( cd "$P" && bash tools/agents/worktree.sh "$@" ); }

echo "new: one shared install per lock"
out=$(wt new a1 2>&1)
k1=$(shasum "$P/shell/package-lock.json" | cut -c1-16)
check "a1's shell/node_modules links to node-base/<lockhash>" '[ "$(readlink "$T/pw/a1/shell/node_modules")" = "$NB/$k1/node_modules" ]'
check "tsc runs through the link" '[ "$("$T/pw/a1/shell/node_modules/.bin/tsc")" = tsc ]'
check "ready line does not list node_modules as missing" '! echo "$out" | grep -q "missing:.*shell/node_modules"'
check "npm ran once" '[ "$(calls)" = 1 ]'
wt new a2 >/dev/null 2>&1 & wt new a3 >/dev/null 2>&1; wait
check "a2 and a3 reuse it (no second npm ci)" '[ "$(calls)" = 1 ] && [ -x "$T/pw/a2/shell/node_modules/.bin/tsc" ] && [ -x "$T/pw/a3/shell/node_modules/.bin/tsc" ]'
check "the link isn't work (dirty=0)" 'wt list | grep "^a1 " | grep -q "dirty=0"'

echo "a lock bump gets its own key, racing installs once"
echo '{"lock":2}' > "$P/shell/package-lock.json"; git -C "$P" commit -qam two; git -C "$P" push -q origin main
k2=$(shasum "$P/shell/package-lock.json" | cut -c1-16)
wt new b1 > "$T/b1.log" 2>&1 & wt new b2 > "$T/b2.log" 2>&1; wait
check "b1, b2 on the new key" '[ "$(readlink "$T/pw/b1/shell/node_modules")" = "$NB/$k2/node_modules" ] && [ "$(readlink "$T/pw/b2/shell/node_modules")" = "$NB/$k2/node_modules" ]'
check "one npm ci for the two racing news" '[ "$(calls)" = 2 ]' ||
  { sed 's/^/FAIL | npm /' "$T/npm-calls"; for n in b1 b2; do grep -E 'node-base|worktree.sh|fatal|error' "$T/$n.log" | sed "s/^/FAIL | $n: /"; done; }   # FAIL-prefixed: run-all shows only those
check "the old key is kept for a1" '[ -x "$NB/$k1/node_modules/.bin/tsc" ]'
check "no lock or temp left" '[ -z "$(ls -A "$NB" | grep "^\.")" ]'

echo "link: a dangling link (the retired checkout's) is replaced"
rm "$T/pw/b2/shell/node_modules"; ln -s "$T/pw/powos-multiplatform/shell/node_modules" "$T/pw/b2/shell/node_modules"
"$P/tools/agents/node-base.sh" link "$T/pw/b2" >/dev/null 2>&1
check "relinked to the shared install" '[ "$(readlink "$T/pw/b2/shell/node_modules")" = "$NB/$k2/node_modules" ]'

echo "gc: prunes only keys nothing links to"
mkdir -p "$T/pw/other-cache"; touch -t 202001010000 "$NB/$k1" "$NB/$k2" "$T/pw/other-cache"
(cd "$P" && "$P/tools/agents/node-base.sh" gc) >/dev/null 2>&1
check "old key kept while a1-a3 link to it" '[ -d "$NB/$k1" ]'
for n in a1 a2 a3; do wt "done" "$n" >/dev/null 2>&1; done
dry=$(cd "$P" && "$P/tools/agents/node-base.sh" gc --dry-run 2>&1)
check "dry-run names the unused key, removes nothing" 'echo "$dry" | grep -q "would remove $k1" && [ -d "$NB/$k1" ]'
(cd "$P" && "$P/tools/agents/node-base.sh" gc) >/dev/null 2>&1
check "unused old key removed" '[ ! -e "$NB/$k1" ]'
check "the key in use kept" '[ -x "$NB/$k2/node_modules/.bin/tsc" ]'
check "nothing outside node-base touched" '[ -d "$T/pw/other-cache" ]'
for n in b1 b2; do wt "done" "$n" >/dev/null 2>&1; done
(cd "$P" && "$P/tools/agents/node-base.sh" gc) >/dev/null 2>&1
check "origin/main's key kept with no worktree left" '[ -d "$NB/$k2" ]'

echo "no silent tsc skip"
G=$REPO/shell/dev/gate.sh L=$REPO/tools/lint/changed-lints.sh
check "gate.sh: no 'tsc: skipped (no shell/node_modules' path" '! grep -q "tsc: skipped (no" "$G"'
check "gate.sh: missing tsc is a FAIL with node-base.sh link, exit 1" 'grep -A3 "! -x \"\$SHELL_DIR/node_modules/.bin/tsc\"" "$G" | grep -q "FAIL tsc:.*node-base.sh link" && grep -A4 "! -x \"\$SHELL_DIR/node_modules/.bin/tsc\"" "$G" | grep -q "exit 1"'
check "changed-lints.sh: missing tsc fails (s=1), not skipped" 'grep "\[ ! -x \"\$tsc\" \]" "$L" | grep -q "FAIL tsc.*s=1"'
check "worktree.sh no longer links from powos-multiplatform" '! grep -q "powos-multiplatform/shell/node_modules" "$REPO/tools/agents/worktree.sh" "$REPO/tools/phone/ship.sh" "$REPO/tools/phone/verify/queue.sh"'

echo "test-worktree-node-base: $pass passed, $fail failed"
[ "$fail" = 0 ]
