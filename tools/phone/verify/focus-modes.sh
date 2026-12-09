#!/bin/bash
# lanes: phone emu
# focus-modes.sh [OUT] (Mac side; board focus-modes-and-a-notification-digest): the control center's focus tile turns a
# focus mode + Do not disturb on; a notification posted then (the shell user's, com.android.shell) is held on the digest
# card, not listed as a card; the tile again ends it, Do not disturb off, the digest stays and its Show lists it.
# The body is focus-modes.py on lib/powcheck.py (12-01: no shell-quoted JS, the shade page's bridge warmed first, waits
# instead of sleeps); this shim only takes the free window and the verify lock.
# Exit 0 PASS, 1 FAIL, 3 a real touch / no window / not judged, 5 + "ENV:" when it can't run.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
L=$HOME/.cache/powos-verify.lock
. "$here/window-lock.sh"; window_lock focus-modes 150 "${MAX_WAIT:-10800}"
trap '[ "${LOCK_HELD:-0}" = 1 ] || rm -rf "$L"' EXIT
python3 "$here/focus-modes.py" "$@"
