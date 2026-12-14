#!/bin/bash
# test-bin-executable.sh - every shipped script in bin/ must be executable.
#
# Containerfile does `COPY bin/ /usr/bin/`, which preserves the source mode. A
# script committed 100644 therefore lands in /usr/bin non-executable, and any
# systemd unit whose ExecStart points at it fails with EACCES at boot — while
# the file is visibly present, which makes it look like a unit problem.
#
# This was not hypothetical: powos-install-wizard (the guided installer),
# powos-firstboot-apply, powos-firstboot-disk, powos-safemode and five others
# all shipped non-executable.
#
# Checks the GIT INDEX mode, not the working tree: a local chmod is not what
# gets built, the committed mode is.
#
# Usage:  bash test/tier1/test-bin-executable.sh

set -u

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"

PASS=0; FAIL=0
ok()  { echo "  ok   - $1"; PASS=$((PASS+1)); }
bad() { echo "  FAIL - $1"; FAIL=$((FAIL+1)); }

cd "$ROOT" || { echo "cannot cd to $ROOT"; exit 1; }

if ! command -v git >/dev/null 2>&1 || ! git rev-parse --git-dir >/dev/null 2>&1; then
    echo "  skip - not a git checkout (mode is only meaningful in the index)"
    echo ""
    echo "== Results: 0 passed, 0 failed =="
    exit 0
fi

echo "== bin/ file modes =="

non_exec=$(git ls-files -s bin/ | awk '$1=="100644"{print $4}')
if [[ -z "$non_exec" ]]; then
    ok "every file in bin/ is committed executable (100755)"
else
    while IFS= read -r f; do
        [[ -n "$f" ]] || continue
        bad "$f is committed 100644 — will land in /usr/bin non-executable"
    done <<< "$non_exec"
    echo "         fix: git update-index --chmod=+x <file>"
fi

# Anything with a shebang is meant to be run; catch a file that is executable
# but somehow lost its interpreter line too.
echo ""
echo "== bin/ shebangs =="
missing=""
while IFS= read -r f; do
    [[ -n "$f" ]] || continue
    [[ -f "$f" ]] || continue
    head -1 "$f" | grep -q '^#!' || missing="$missing $f"
done < <(git ls-files bin/)
if [[ -z "$missing" ]]; then
    ok "every file in bin/ starts with a shebang"
else
    for f in $missing; do bad "$f has no shebang"; done
fi

# lib/ lands in /usr/lib/powos via `COPY lib/ /usr/lib/powos/`, which also keeps
# the committed mode. A lib/ file that a unit's Exec*= or a udev
# IMPORT{program}/RUN{program} runs directly must be 100755 too.
# 12-14: lib/udev/powos-system-fs went in 100644 (core.fileMode=false in the
# shared checkout), so udev could not run it and the system disk stayed visible;
# controller-apply.sh and gkeys/powos-gkeysd.py were the same.
echo ""
echo "== lib/ programs run by systemd / udev =="
lib_bad=0
while IFS= read -r p; do
    [[ -n "$p" ]] || continue
    mode=$(git ls-files -s "lib/$p" | awk '{print $1}')
    [[ -n "$mode" ]] || continue   # not in the tree: units guard these with ConditionPathExists
    if [[ "$mode" != "100755" ]]; then
        bad "lib/$p is committed $mode but is executed directly by a unit or udev rule"
        lib_bad=1
    fi
done < <(git grep -hoE '(Exec[A-Za-z]*=|program\}=")[-@+!:]*/usr/lib/powos/[^ "]+' -- systemd config desktop 2>/dev/null \
         | sed -E 's#.*/usr/lib/powos/##' | sort -u)
if [[ $lib_bad -eq 0 ]]; then
    ok "every lib/ program a unit or udev rule executes is committed executable"
else
    echo "         fix: git update-index --chmod=+x <file>"
fi

echo ""
echo "== Results: $PASS passed, $FAIL failed =="
[[ $FAIL -eq 0 ]]
