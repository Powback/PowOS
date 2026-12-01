#!/bin/bash
# lanes: phone
# units-drift.sh (Mac side; board units-drift-phone-android-shows-507-files-colima, 10240daf): the phone's units have
# no drift - `powos units check` on Android's side (/data/powos/powos-units.sh, POWOS_UNITS_HOST=phone-android) and in
# PowOS's root (powos-run.sh) both say "no drift" - and PowOS's /data/local/tmp holds none of the staged copies the
# verify tools used to leave there (lib-install.sh's powos-lib-*, a coordinator note powos-mgr-msg.txt; 12-01 the last
# 4 files of the drift). lib-install.sh removes its copy after each install since then. Read-only, no touch.
# Exit 0 PASS, 1 FAIL, 5 SKIP (the phone can't be reached).
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd); T=$here/..; A="$T/adb.sh"
. "$here/base.sh"
NF=0; bad() { echo "FAIL: $*"; NF=$((NF + 1)); }
a=$(sh_ "sh /data/powos/powos-units.sh check 2>&1 | tail -20")
[ -n "$a" ] || { echo "SKIP: no answer from the phone's units check (adb?)"; exit 5; }
echo "phone-android: $(head -1 <<<"$a")"
grep -q "no drift" <<<"$a" || bad "phone-android: $(tr '\n' ' ' <<<"$a" | cut -c1-400)"
p=$(sh_ "sh /data/powos/powos-run.sh 'powos units check 2>&1 | tail -20'" | grep -v sysvipc)
echo "phone: $(head -1 <<<"$p")"
grep -q "no drift" <<<"$p" || bad "phone (PowOS root): $(tr '\n' ' ' <<<"$p" | cut -c1-400)"
left=$(sh_ "ls /data/powos/root/data/local/tmp/ /data/local/tmp/ 2>/dev/null" | grep -E '^powos-(lib-|mgr-msg)' | tr '\n' ' ')
[ -z "$left" ] || bad "staged copies left in /data/local/tmp: $left"
[ "$NF" = 0 ] && { echo "PASS: units: no drift on phone-android and in PowOS's root; no lib-install/manager scratch left in /data/local/tmp"; exit 0; }
echo "FAIL: units-drift: $NF"; exit 1
