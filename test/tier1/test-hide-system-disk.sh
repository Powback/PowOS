#!/bin/bash
# The system's own filesystem must be hidden from udisks on every disk it spans.
# A Dolphin click on the second member of a two-disk system btrfs mounted the
# raw btrfs root over / (bootc's fstab entry) and broke every namespaced service.
set -u
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
H="$ROOT/lib/udev/powos-system-fs"
R="$ROOT/config/udev/61-powos-hide-system-disk.rules"
P=0; FAIL=0
ok(){ echo -e "\033[0;32m✓\033[0m $1"; P=$((P+1)); }
bad(){ echo -e "\033[0;31m✗\033[0m $1"; FAIL=$((FAIL+1)); }

[[ -x "$H" ]] && ok "helper is executable" || bad "helper missing or not executable: $H"
grep -q 'IMPORT{program}="/usr/lib/powos/udev/powos-system-fs $env{ID_FS_UUID}"' "$R" \
    && ok "rule imports the helper with the fs UUID" || bad "rule does not call the helper"
grep -q 'config/udev/61-powos-hide-system-disk.rules /usr/lib/udev/rules.d/' "$ROOT/Containerfile" \
    && ok "Containerfile ships the rule" || bad "Containerfile does not ship the rule"

# Behaviour, with findmnt stubbed: the system UUID is hidden, anything else is not.
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
printf '#!/bin/sh\necho sys-uuid\n' > "$T/findmnt"; chmod +x "$T/findmnt"
[[ "$(PATH="$T:$PATH" "$H" sys-uuid)" == "UDISKS_IGNORE=1" ]] && ok "system fs is ignored" || bad "system fs not ignored"
[[ -z "$(PATH="$T:$PATH" "$H" other-uuid)" ]] && ok "other disks stay visible" || bad "other disk was hidden"
[[ -z "$(PATH="$T:$PATH" "$H" '')" ]] && ok "no UUID: no output" || bad "empty UUID produced output"

echo "passed $P, failed $FAIL"; [[ $FAIL -eq 0 ]]
