#!/bin/bash
# lanes: phone
# shade-panel.sh [OUT] (Mac side; board "shade over-pull moves the whole panel" - the cover screen's shade): the shade's
# PANEL follows the finger opening, over-pulled and shutting, and the blur covers it. Phone lane only (the cover
# screen's task; the emulator has no cover screen and no hardware blur).
# The body is shade-panel.py on lib/powcheck.py (12-01: every wait on the panel's state with its own deadline, the
# over-pull skipped when the panel already reaches the bottom / is shown whole at open, a shut shade counts as folded,
# a budget that ends with a verdict); this shim only takes the free window and the verify lock.
# Exit 0 PASS, 1 FAIL, 3 no window / not judged, 5 + "ENV:" when it can't run.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
L=$HOME/.cache/powos-verify.lock
. "$here/window-lock.sh"; window_lock shade-panel 120 "${MAX_WAIT:-10800}"
trap '[ "${LOCK_HELD:-0}" = 1 ] || rm -rf "$L"' EXIT
python3 "$here/shade-panel.py" "$@"
