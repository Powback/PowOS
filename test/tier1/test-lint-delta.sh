#!/bin/bash
# test-lint-delta.sh: tools/lint/changed-lints.sh refuses a push only for line-lint findings (shell pitfalls, verify
# checks) on lines the push adds or changes; findings already in a touched file are warned with a count (12-02
# lint-delta: six agents lost 1-2 push rounds each to old findings). Whole-file `set -u` blocks only a new file; a
# broken python heredoc blocks when the push touched it; no usable base = every finding blocks (never a silent pass).
set -uo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
T=$(mktemp -d "${TMPDIR:-/tmp}/lintdelta.XXXXXX"); trap 'rm -rf "$T"' EXIT
fails=0; ok() { echo "PASS $1"; }; bad() { echo "FAIL $1${2:+ - $2}"; fails=$((fails + 1)); }
R=$T/repo; mkdir -p "$R/tools/lint" "$R/tools/agents" "$R/tools/phone/verify" "$R/test/tier1" "$R/bin"
cp "$root/tools/lint/changed-lints.sh" "$root/tools/lint/delta-filter.py" "$root/tools/lint/verify-scripts.py" "$R/tools/lint/"
cp "$root/tools/agents/shell-pitfalls.py" "$R/tools/agents/"
printf '#!/bin/bash\nexit 0\n' > "$R/test/tier1/test-hack-registry.sh"   # the registry is not what this tests
g() { git -C "$R" "$@"; }
g init -q && g config user.email t@t && g config user.name t
# An old check: no `set -u` (whole-file rule), a nomatch-grep (pitfall) on line 3, a python heredoc on lines 5-7.
V=tools/phone/verify/old.sh
printf '%s\n' '#!/bin/bash' 'set -eo pipefail' 'n=$(grep -c TODO notes.txt)' 'echo "$n"' 'python3 - <<"EOF"' 'print(1)' 'EOF' > "$R/$V"
chmod +x "$R/$V"
printf '%s\n' '#!/bin/bash' 'set -euo pipefail' 'x=$(git status --porcelain | grep -v node_modules | sort)' 'echo "$x"' > "$R/bin/old-tool"
chmod +x "$R/bin/old-tool"
g add -A && g commit -qm base; base=$(g rev-parse HEAD)
lints() { (cd "$R" && LINT_BASE=${LB-$base} GATE_LINT=0 bash tools/lint/changed-lints.sh "$@" 2>&1); }

# 1. touch both old files away from their findings: refused before 12-02, passes now with warnings.
echo 'echo done' >> "$R/$V"; echo 'echo done' >> "$R/bin/old-tool"
out=$(lints "$V" bin/old-tool); rc=$?
if [ $rc = 0 ] && grep -q 'warn shell pitfalls (pre-existing): bin/old-tool:3' <<<"$out" &&
   grep -q 'warn verify check (pre-existing): tools/phone/verify/old.sh:1: no `set -u`' <<<"$out" &&
   grep -q 'pre-existing finding(s) in touched files' <<<"$out"; then ok "old findings in touched files warn, push passes"
else bad "old findings pass" "rc=$rc $out"; fi

# 2. a new finding on an added line blocks - only that one is FAIL.
echo 'm=$(grep -c FIXME notes.txt)' >> "$R/bin/old-tool"
out=$(lints bin/old-tool); rc=$?
if [ $rc = 1 ] && grep -q 'FAIL shell pitfalls: bin/old-tool:6: nomatch-grep' <<<"$out" &&
   grep -q 'warn shell pitfalls (pre-existing): bin/old-tool:3' <<<"$out"; then ok "an added finding blocks, the old one only warns"
else bad "added finding blocks" "rc=$rc $out"; fi
g checkout -q -- bin/old-tool

# 3. changing the old finding's own line blocks it.
sed -i.bak 's/TODO/XXX/' "$R/$V" && rm -f "$R/$V.bak"
out=$(lints "$V"); rc=$?
[ $rc = 1 ] && grep -q "FAIL shell pitfalls: $V:3" <<<"$out" && ok "a changed line's finding blocks" || bad "changed line blocks" "rc=$rc $out"
g checkout -q -- "$V"

# 4. breaking the old heredoc's body blocks (the finding sits on the heredoc's first line, the edit inside it).
sed -i.bak 's/^print(1)$/print(1/' "$R/$V" && rm -f "$R/$V.bak"
out=$(lints "$V"); rc=$?
[ $rc = 1 ] && grep -q "FAIL verify check: $V:5: the python heredoc" <<<"$out" && ok "an edit inside a heredoc blocks its compile error" || bad "heredoc blocks" "rc=$rc $out"
g checkout -q -- "$V"

# 5. a new check without `set -u` blocks (whole-file rule, new file).
printf '%s\n' '#!/bin/bash' 'echo "$1"' > "$R/tools/phone/verify/new.sh"; chmod +x "$R/tools/phone/verify/new.sh"
out=$(lints tools/phone/verify/new.sh); rc=$?
[ $rc = 1 ] && grep -q 'FAIL verify check: tools/phone/verify/new.sh:1: no `set -u`' <<<"$out" && ok "a new check without set -u blocks" || bad "new file set -u" "rc=$rc $out"
rm -f "$R/tools/phone/verify/new.sh"

# 6. no usable base: every finding blocks, as before.
echo 'echo done' >> "$R/bin/old-tool"
out=$(LB=0000000 lints bin/old-tool); rc=$?
[ $rc = 1 ] && grep -q 'FAIL shell pitfalls: bin/old-tool:3' <<<"$out" && ok "no usable base: old behaviour (blocks)" || bad "no base" "rc=$rc $out"

# 7. the pre-push hook hands its range base over.
grep -q 'LINT_BASE=\$base' "$root/tools/git-hooks/pre-push" && ok "pre-push passes LINT_BASE" || bad "pre-push LINT_BASE"
[ $fails = 0 ] && echo "PASS test-lint-delta" || { echo "FAIL test-lint-delta: $fails"; exit 1; }
