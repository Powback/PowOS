#!/bin/bash
# lanes: phone
# notif-snooze.sh [OUT] (Mac side; board snooze-a-notification, 31f14cfb/93f551d1): Snooze from the shade as the user
# does it - a test notification (the shell user's), the shade pulled down, its card long-pressed -> 15 min / 1 h / 2 h /
# Tomorrow; "15 min" takes it out of the shade and the host's list and Android holds it snoozed. Cleaned up on any exit.
# The body is notif-snooze.py on lib/powcheck.py (12-01: no shell-quoted JS - the cleanup's "SyntaxError" -, the shade
# page's bridge warmed first, waits instead of sleeps); this shim only takes the free window and the verify lock.
# Exit 0 PASS, 1 FAIL, 3 not now / a real touch / not judged, 5 SKIP (can't run).
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
L=$HOME/.cache/powos-verify.lock
. "$here/window-lock.sh"; window_lock notif-snooze 120
trap '[ "${LOCK_HELD:-0}" = 1 ] || rm -rf "$L"' EXIT
python3 "$here/notif-snooze.py" "$@"
