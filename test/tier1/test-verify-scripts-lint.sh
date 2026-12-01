#!/bin/bash
# test-verify-scripts-lint.sh: tools/lint/verify-scripts.py (run by tools/lint/changed-lints.sh at push) catches a phone
# check that would die on the phone in its own code (12-01 check-quality: bash syntax, no set -u, a python heredoc
# that doesn't compile, a .py that doesn't compile) and passes a clean one and a sourced lib.
set -uo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd); lint=$root/tools/lint/verify-scripts.py
T=$(mktemp -d "${TMPDIR:-/tmp}/vsl.XXXXXX"); trap 'rm -rf "$T"' EXIT
V=$T/tools/phone/verify; mkdir -p "$V"
fails=0; ok() { echo "PASS $1"; }; bad() { echo "FAIL $1${2:+ - $2}"; fails=$((fails + 1)); }
w() { printf '%s\n' "$2" > "$V/$1"; [ "${3:-x}" = x ] && chmod +x "$V/$1"; }
w good.sh $'#!/bin/bash\nset -uo pipefail\npython3 -I - "$1" <<\'PY\'\nimport sys\nprint(sys.argv)\nPY\necho ok'
w lib.sh $'# sourced\nf() { echo hi; }' noexec
w nou.sh $'#!/bin/bash\necho "$2"'
w syn.sh $'#!/bin/bash\nset -u\nif then fi'
w heredoc.sh $'#!/bin/bash\nset -eu\npython3 - <<"EOF"\nprint(1\nEOF'
w bad.py $'def f(:\n  pass' noexec
w sleeps.py $'from powcheck import Check\nimport time\ntime.sleep(1.5)' noexec
w waits.py $'from powcheck import Check\np = Check("x").phone\np.shell("input motionevent MOVE 1 1; sleep 0.03")\np.wait(lambda: 1, 3)' noexec
w plain.py $'import time\ntime.sleep(1)' noexec
out=$(python3 "$lint" "$V/good.sh" "$V/lib.sh"); [ $? = 0 ] && [ -z "$out" ] && ok "a clean check and a sourced lib pass" || bad "clean" "$out"
out=$(python3 "$lint" "$V/waits.py" "$V/plain.py"); [ $? = 0 ] && [ -z "$out" ] && ok "a powcheck check waiting on state (phone-side sleep in a string) and a non-lib .py pass" || bad "waits" "$out"
for f in nou.sh:set\ -u syn.sh:bash\ -n heredoc.sh:heredoc bad.py:compile sleeps.py:wait\ on\ a\ state; do
  out=$(python3 "$lint" "$V/${f%%:*}"); [ $? = 1 ] && grep -q "${f#*:}" <<<"$out" && ok "${f%%:*}: $out" || bad "${f%%:*} caught" "$out"
done
python3 "$lint" "$root/test/tier1/test-verify-scripts-lint.sh" >/dev/null && ok "files outside tools/phone/verify are not looked at" || bad "scope"
grep -q 'verify-scripts.py' "$root/tools/lint/changed-lints.sh" && ok "changed-lints.sh runs it at push" || bad "wired into changed-lints.sh"
[ $fails = 0 ] && echo "PASS test-verify-scripts-lint" || { echo "FAIL test-verify-scripts-lint: $fails"; exit 1; }
