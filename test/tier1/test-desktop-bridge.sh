#!/bin/bash
# test-desktop-bridge.sh - the PC host's bridge surface, written down and kept honest: every method
# sources/powos-shell/src/bridge.cpp answers is in shell/dev/desktop-bridge.json, every method it stopped answering
# is out of it, and every area it leaves unsupported has a line saying what that costs the desktop. Reads two files -
# no browser, no compositor, no powos-shell running. Runs shell/dev/desktop-bridge-check.mjs; SKIP (exit 0) without
# a node new enough for `node --test`.
set -u
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
command -v node >/dev/null || { echo "  skip node not installed"; exit 0; }
major=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)
[ "${major:-0}" -ge 22 ] || { echo "  skip node $major is older than node --test"; exit 0; }
exec node --test "$ROOT/shell/dev/desktop-bridge-check.mjs"
