#!/bin/bash
# The phone's system tier sees mounts made after it started (the app's run dir, bound at the session's start): its mount
# namespace is a slave of Android's. Private, agent mail from another device never woke the manager (2026-12-27).
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
tier=$(sed -n '/^system_tier() {/,/^}/p' "$ROOT/targets/android/rooted/powos-start.sh")
[ -n "$tier" ] || { echo "FAIL: no system_tier() in powos-start.sh"; exit 1; }
grep -q -- '--make-rslave /' <<< "$tier" || { echo "FAIL: the system tier's mounts are not slaves"; exit 1; }
if grep -q -- '--make-r\{0,1\}private' <<< "$tier"; then echo "FAIL: the system tier makes its mounts private"; exit 1; fi
echo "test-system-tier-mounts: ok"
