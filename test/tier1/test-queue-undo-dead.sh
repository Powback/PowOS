#!/bin/bash
# shellcheck disable=SC1090,SC2034  # queue.sh's functions are eval'd here and read these vars
# test-queue-undo-dead.sh: a verify runner that died mid-check (the Mac's panic, 12-27 21:45) left the folded phone
# forced open, at brightness 1 and a 30 min screen timeout. The next runner puts all three back (queue.sh's vfold,
# vfold_reset, undo_dead with window-lock.sh's wl_stale and wl_sleep, against a fake adb.sh) - and leaves them alone
# while a live process holds the verify lock.
set -uo pipefail
here=$(cd "$(dirname "$0")/../.." && pwd)/tools/phone/verify
T=$(mktemp -d "${TMPDIR:-/tmp}/undo-dead.XXXXXX"); trap 'rm -rf "$T"' EXIT
export WL_WOKE=$T/woke WL_LOCK=$T/lock
Q=$T/q phone=$T/phone; mkdir -p "$Q" "$phone"
printf '#!/bin/bash\necho "$*" >> %q\n' "$T/calls" > "$phone/adb.sh"
printf '#!/bin/bash\necho "idle=0 screen=Awake"\n' > "$phone/idle.sh"; chmod +x "$phone"/*.sh
. "$here/window-lock.sh"
eval "$(sed -n '/^vfold() {/,/^  wl_sleep "\$phone"; }$/p' "$here/queue.sh")"
declare -F vfold vfold_reset undo_dead >/dev/null || { echo "FAIL couldn't find vfold/vfold_reset/undo_dead in queue.sh"; exit 1; }
sleep() { :; }; screen_now() { echo cover; }
fails=0; ok() { echo "PASS $1"; }; bad() { echo "FAIL $1"; fails=$((fails + 1)); }
has() { grep -q -- "$1" "$T/calls" 2>/dev/null; }
die_mid_check() { VFOLD=0; vfold inner >/dev/null; printf 'b=5171\nm=0\nt=30000\nat=1\n' > "$WL_WOKE"; VFOLD=0; : > "$T/calls"; }
lock() { mkdir -p "$WL_LOCK"; echo "verify-queue 21:42:36 (pid $1)" > "$WL_LOCK/who"; }

die_mid_check; lock 999999; undo_dead >/dev/null
has "device_state state reset" && ok "the fold follows the hinge again" || bad "the forced fold stayed"
has "screen_brightness 5171" && has "screen_off_timeout 30000" && ok "brightness and timeout are the user's again" || bad "brightness/timeout stayed"
[ ! -e "$Q/vfold" ] && [ ! -e "$WL_WOKE" ] && [ ! -d "$WL_LOCK" ] && ok "nothing left on file" || bad "vfold/woke/lock left on file"
: > "$T/calls"; undo_dead; [ ! -s "$T/calls" ] && ok "nothing to undo: the phone isn't asked" || bad "undid with nothing left"
die_mid_check; lock $PPID; undo_dead >/dev/null
[ ! -s "$T/calls" ] && [ -e "$Q/vfold" ] && ok "a live window's settings are left alone" || bad "undid a live window's settings"
exit $((fails > 0))
