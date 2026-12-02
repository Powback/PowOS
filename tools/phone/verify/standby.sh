#!/bin/bash
# lanes: emu phone
# standby.sh [OUT] (Mac side, board standby-clock-and-widgets-when-charging-in-lands): StandBy, PowOS's "when charging"
# screensaver (PowosDozeService in standby mode, shell/ui/standby.tsx), on the phone - no root. Picked as the
# screensaver, landscape, dreamed; its page shows the clock and both stacks; a tap ends it. Not charging = SKIP.
# The body is standby.py on lib/powcheck.py (12-01: dream_start/stop/restore, settings put back, wait-only - no ash
# pipes or su -c quoting). OUT (argv or env): $OUT/standby.png. Exit 0 PASS/SKIP, 1 FAIL, 3 not judged.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
exec python3 "$here/standby.py" "${1:-${OUT:-}}"
