#!/bin/bash
# test-powos-shell-build.sh - the native desktop-shell host (sources/powos-shell/src/, ~90 KB of C++) actually
# compiles. Nothing else in the tree checks it: tools/lint/changed-lints.sh covers shell/*.ts|css and shell scripts,
# and build.sh is only ever run by the overlay/image build - so a broken bridge method was found at the next image
# build, hours later. Every desktop bridge method the shell grows goes through this C++.
#
# It compiles in sources/powos-shell/dev's container (dev/build.sh), because a PowOS box has no Qt6/KF6 headers and
# a read-only /usr. SKIP (exit 0, a `SKIP` line run-all.sh surfaces) when podman/docker or that image is missing -
# only someone touching the C++ pays for the image.
#   podman build --target build -t localhost/powos-shell-build:f45 sources/powos-shell/dev   # once, several minutes
# The BUILD_DEPS check below needs no container and always runs.
#
# The build dir persists (~/.cache/powos-shell-build/tier1), so re-runs are incremental and finish in seconds; the
# FIRST compile is a few minutes and can outrun run-all.sh's 300 s timeout - warm it with
# `sources/powos-shell/dev/build.sh` before a full suite run.
set -u
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SRC="$ROOT/sources/powos-shell"
pass=0; fail=0
ok()   { echo "  PASS $*"; pass=$((pass+1)); }
bad()  { echo "  FAIL $*"; fail=$((fail+1)); }

# 1. dev/Containerfile carries source.conf's BUILD_DEPS. Drift here is why the compile gate would pass while the
#    image build fails (or the reverse): the two lists are maintained by hand, so check them against each other.
# shellcheck source=/dev/null
deps=$(sed -n 's/^BUILD_DEPS="\(.*\)"$/\1/p' "$SRC/source.conf")
if [ -z "$deps" ]; then
    bad "source.conf has no BUILD_DEPS line"
else
    missing=""
    # Word-for-word, fixed strings: a package name can hold regex metacharacters (gcc-c++).
    words=$(tr -s ' \t\\' '\n' < "$SRC/dev/Containerfile")
    for p in $deps; do
        printf '%s\n' "$words" | grep -qxF "$p" || missing="$missing $p"
    done
    [ -z "$missing" ] && ok "dev/Containerfile has every BUILD_DEPS package" \
                      || bad "dev/Containerfile is missing BUILD_DEPS:$missing"
fi

# 2. The host compiles.
ENGINE=${POWOS_SHELL_ENGINE:-podman}
IMAGE=${POWOS_SHELL_IMAGE:-localhost/powos-shell-build:f45}
if ! command -v "$ENGINE" >/dev/null; then
    echo "  SKIP no $ENGINE - cannot compile sources/powos-shell here"
elif ! "$ENGINE" image exists "$IMAGE" 2>/dev/null; then
    echo "  SKIP no $IMAGE (build it: $ENGINE build --target build -t $IMAGE sources/powos-shell/dev)"
else
    out=$(POWOS_SHELL_BUILD_OUT="$HOME/.cache/powos-shell-build/tier1" \
          bash "$SRC/dev/build.sh" "$ROOT" 2>&1)
    rc=$?
    if [ $rc -eq 0 ] && [ -x "$HOME/.cache/powos-shell-build/tier1/powos-shell" ]; then
        ok "powos-shell compiles ($(echo "$out" | sed -n 's/^built in \([0-9]*\) s.*/\1 s/p'))"
    else
        bad "powos-shell does not compile:"
        echo "$out" | grep -E 'error|Error|FAILED' | head -15 | sed 's/^/      /'
        [ -n "$(echo "$out" | grep -E 'error|Error|FAILED')" ] || echo "$out" | tail -15 | sed 's/^/      /'
    fi
fi

echo "Results: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
