#!/bin/bash
# lanes: emu? phone
# e2e-desktop.sh --round R --part 1|2|3 [--of 3] [--android-only]: the unfolded home used like a user, for the
# manager's review - shim for e2e-desktop.py (the journey itself, on lib/e2e.py + lib/powcheck.py; its header says
# what each part does). --android-only (the emulator lane, no KWin/Kate/Plasma): Kate-from-search and Dolphin/Gwenview
# in part 1 are a NOTE, not a FAIL; parts 2 (Calculator) and 3 (Chrome, the drawer, edit mode) run unchanged.
# (board manager-end-to-end-user-journeys-on-the-phone-qa; lib/e2e.py has the rules: screenshots + steps.txt in
# /home/powos/design-qa/e2e-desktop/<round>/, never the verify pill, a real touch stops it, only its own windows
# closed, layout untouched; a FAILed step's logcat next to its screenshot; the last part mails the manager.)
# Queue it with tools/phone/verify/e2e-queue.sh (a whole round: the 3 parts of this one, then e2e-appapi.sh).
# 12-01: all three parts moved off e2e-lib.sh (35 days: 84% of its FAILs were the check - fixed settles, timeouts,
# unbound variables); this shim only takes the free window and the verify lock.
# Exit: 0 PASS; 1 FAIL; 3 not judged / the user touched it / mostly not judged (re-queued); 5 can't run.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
L=$HOME/.cache/powos-verify.lock
. "$here/window-lock.sh"; window_lock e2e-desktop 120 "${MAX_WAIT:-10800}"
trap '[ "${LOCK_HELD:-0}" = 1 ] || rm -rf "$L"' EXIT
python3 "$here/e2e-desktop.py" "$@"
