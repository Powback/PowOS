#!/bin/bash
# Test: the emulator lane builds an APK only when APK inputs changed (12-03: 59 builds in 3 h, every check-script commit
# a ~6 min warm-builder build). tools/phone/apk-inputs.sh apk_base is the ship runner's predicate, shared; tools/emu/
# emu.sh up_to_date (the REAL function, its device calls stubbed) picks: nothing / a shell layer on the installed APK /
# another built APK + layer / a build.
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
fails=0
ok() { echo "ok - $*"; }
no() { echo "FAIL - $*"; fails=$((fails + 1)); }
die() { echo "die: $*"; return "${2:-1}"; }
say() { :; }
fn_of() { awk -v n="$2" '$0 ~ "^"n"\\(\\) *\\{" {on=1} on {print} on && /^}/ {exit}' "$1"; }
# shellcheck source=tools/phone/apk-inputs.sh
. "$ROOT/tools/phone/apk-inputs.sh"

REPO=$T/repo; mkdir -p "$REPO"; cd "$REPO" || exit 1
git init -q; git config user.email t@t; git config user.name t
mkdir -p targets/android/app shell/ui tools/phone/verify docs
echo 1 > targets/android/app/Main.kt; echo 1 > shell/ui/home.tsx; echo 1 > shell/ui/old.ts; echo 1 > tools/phone/verify/x.sh
git add .; git commit -qm A; A=$(git rev-parse HEAD)
echo 2 > tools/phone/verify/x.sh; echo d > docs/n.md; git add .; git commit -qm script-only; B=$(git rev-parse HEAD)
echo 2 > shell/ui/home.tsx; git rm -q shell/ui/old.ts; echo t > shell/dev/t 2>/dev/null || { mkdir -p shell/dev; echo t > shell/dev/t; }
git add .; git commit -qm shell; C=$(git rev-parse HEAD)
echo 2 > targets/android/app/Main.kt; git add .; git commit -qm kotlin; D=$(git rev-parse HEAD)
echo v > targets/android/app/version.properties; echo 3 > tools/phone/verify/x.sh; git add .; git commit -qm version; E=$(git rev-parse HEAD)
git checkout -q -b side "$A"; echo s > side.txt; git add .; git commit -qm side; S=$(git rev-parse HEAD); git checkout -q -

# --- the predicate ---
[ -z "$(apk_inputs "$A" "$B")" ] && ok "check-script/docs commit: no APK inputs" || no "check-script commit counted as APK input"
[ -z "$(apk_inputs "$A" "$C")" ] && ok "shell commit: no APK inputs" || no "shell commit counted as APK input"
[ -n "$(apk_inputs "$A" "$D")" ] && ok "Kotlin commit: APK inputs" || no "Kotlin change not an APK input"
[ -z "$(apk_inputs "$D" "$E")" ] && ok "version.properties alone: no APK inputs" || no "version.properties counted"
[ "$(apk_base "$B" "$A")" = "$A" ] && ok "apk_base: A's APK serves B" || no "apk_base B A"
[ "$(apk_base "$C" "$A")" = "$A" ] && ok "apk_base: A's APK serves C (shell layer)" || no "apk_base C A"
apk_base "$D" "$A" >/dev/null && no "apk_base: A's APK served a Kotlin change" || ok "apk_base: Kotlin change needs a build"
[ "$(apk_base "$E" "$A" "$D")" = "$D" ] && ok "apk_base: skips A, takes D" || no "apk_base E A D"
apk_base "$B" "$S" >/dev/null && no "apk_base: took a non-ancestor" || ok "apk_base: non-ancestor refused"
apk_base "$B" "" "nosuchcommit" >/dev/null && no "apk_base: took junk" || ok "apk_base: empty/junk candidates refused"
[ "$(delta "$A" "$C" | sort | paste -sd' ' -)" = "+ui/home.tsx -ui/old.ts" ] && ok "delta: payload only (+home -old, no dev/)" || no "delta A C: $(delta "$A" "$C" | paste -sd' ' -)"

# --- emu.sh up_to_date, device stubbed ---
src=$ROOT/tools/emu/emu.sh
for f in up_to_date apk_commit powapps_commit; do
  body=$(fn_of "$src" "$f"); [ -n "$body" ] || body=$(grep "^$f() " "$src")
  [ -n "$body" ] || { no "emu.sh: no $f"; continue; }; eval "$body"; done
# Globals the eval'd up_to_date / apk_commit / powapps_commit read (exported: shellcheck can't see eval's readers).
export STATE=$T/state POWAPPS_APK=$T/none.apk COMMIT_FILE=cf APK_FILE=af; mkdir -p "$STATE/apk"
declare -A dev
a() { case "$*" in "shell cat cf") echo "${dev[cf]:-}";; "shell cat af") echo "${dev[af]:-}";;
  "shell echo "*" > cf") v=${2#echo }; dev[cf]=${v% > cf};; "shell echo "*" > af") v=${2#echo }; dev[af]=${v% > af};;
  "install -r -d "*) echo "install $4" >> "$T/log";; esac; }
emu_commit() { a shell cat "$COMMIT_FILE"; }
install() { echo "build $1" >> "$T/log"; dev[cf]=$1; dev[af]=$1; }
shell_layer() { echo "layer ${1:0:7} ${2:0:7}" >> "$T/log"; }
# run REF: up_to_date in THIS shell (dev[] must keep its writes), then $r = what it did.
run() { : > "$T/log"; EMU_COMMIT=$1 up_to_date >/dev/null; r=$(paste -sd';' - < "$T/log"); }

dev[cf]=$A; dev[af]=$A
run "$A"; [ "$r" = "" ] && ok "same commit: nothing" || no "same commit did work"
run "$B"; [ "$r" = "layer ${A:0:7} ${B:0:7}" ] && ok "check-script commit: no build, layer on A's APK" || no "script-only: $r"
[ "${dev[cf]}" = "$B" ] && [ "${dev[af]}" = "$A" ] && ok "records B, APK still A" || no "recorded cf=${dev[cf]} af=${dev[af]}"
run "$C"; [ "$r" = "layer ${A:0:7} ${C:0:7}" ] && ok "shell commit: layer, no build" || no "shell: $r"
run "$D"; [ "$r" = "build $D" ] && ok "Kotlin commit: build" || no "kotlin: $r"
# Snapshot back on A's APK; D's APK was built before: reinstalled, not rebuilt.
dev[cf]=$A; dev[af]=$A; touch "$STATE/apk/$D.apk"
run "$E"; [ "$r" = "install $STATE/apk/$D.apk;layer ${D:0:7} ${E:0:7}" ] && ok "a built APK is reused (install, no build)" || no "reuse: $r"
# An emulator from before 12-03 (no APK_FILE): its COMMIT_FILE is its APK.
rm -f "$STATE/apk/$D.apk"; dev[cf]=$A; unset 'dev[af]'
run "$B"; [ "$r" = "layer ${A:0:7} ${B:0:7}" ] && ok "old emulator (no APK record): COMMIT_FILE is its APK" || no "old emulator: $r"

# --- the wiring ---
grep -q 'emu update' "$ROOT/tools/phone/verify/queue-emu.sh" && ! grep -q 'emu install' "$ROOT/tools/phone/verify/queue-emu.sh" &&
  ok "queue-emu.sh's ship wait uses emu.sh update" || no "queue-emu.sh still builds via emu install"
for f in tools/phone/ship.sh tools/phone/ship-apk.sh tools/emu/emu.sh; do
  grep -q 'apk-inputs.sh' "$ROOT/$f" && ! grep -q '^ *apk_inputs() {' "$ROOT/$f" && ok "$f sources the one predicate" || no "$f has its own APK-inputs copy"; done

[ "$fails" = 0 ] && { echo "PASS test-emu-apk-reuse"; exit 0; }
echo "FAIL test-emu-apk-reuse: $fails"; exit 1
