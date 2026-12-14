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
grep -q 'IMPORT{program}="/usr/lib/powos/udev/powos-system-fs $env{ID_FS_UUID} $devnode"' "$R" \
    && ok "rule imports the helper with the fs UUID" || bad "rule does not call the helper"
grep -q 'config/udev/61-powos-hide-system-disk.rules /usr/lib/udev/rules.d/' "$ROOT/Containerfile" \
    && ok "Containerfile ships the rule" || bad "Containerfile does not ship the rule"

# Behaviour, with findmnt stubbed: /sysroot is sys-uuid, mounted from /dev/sda1.
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
cat > "$T/findmnt" <<'STUB'
#!/bin/sh
case "$*" in *--target*) echo sys-uuid ;; *SOURCE*) printf '/dev/sda1[/root]\ncomposefs\n' ;; esac
STUB
chmod +x "$T/findmnt"
run(){ PATH="$T:$PATH" "$H" "$@"; }
[[ "$(run sys-uuid /dev/sdb1)" == "UDISKS_IGNORE=1" ]] && ok "unmounted member of the system fs is hidden" || bad "unmounted member not hidden"
[[ -z "$(run sys-uuid /dev/sda1)" ]] && ok "mounted member stays visible (true free space)" || bad "mounted member was hidden"
[[ -z "$(run other-uuid /dev/sdc1)" ]] && ok "other disks stay visible" || bad "other disk was hidden"
[[ -z "$(run '' /dev/sdc1)" ]] && ok "no UUID: no output" || bad "empty UUID produced output"
grep -q '\$devnode' "$R" && ok "rule passes the device node" || bad "rule does not pass \$devnode"

echo "passed $P, failed $FAIL"; [[ $FAIL -eq 0 ]]
