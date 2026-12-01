#!/bin/bash
# lanes: emu phone
# automations.sh [OUT] (Mac side; board automations-triggers-and-actions): a time-trigger automation saved through home's
# bridge for the phone's next minute, its one action a harmless notification, runs from the app (Automations.kt's exact
# alarm): its last-run line says "notified" and the notification is posted. No touch. The user's own list is put back.
# The body is automations.py on lib/powcheck.py (12-01: the tested primitives - no su -c quoting, the bridge's argument
# list checked, a budget that ends with a verdict); this shim only takes the free window and the verify lock.
# Exit 0 PASS, 1 FAIL, 3 no window / not judged, 5 + "ENV:" when it can't run.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
L=$HOME/.cache/powos-verify.lock
. "$here/window-lock.sh"; window_lock automations 60 "${MAX_WAIT:-10800}"
trap '[ "${LOCK_HELD:-0}" = 1 ] || rm -rf "$L"' EXIT
python3 "$here/automations.py" "$@"
