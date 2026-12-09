#!/bin/bash
# lanes: phone emu
# aod.sh [OUT] (Mac side, board always-on-display-shows-now-playing-and-the-fing): the screen-off display
# (shell/ui/aod.tsx) shown the no-root way - PowOS's "when charging" screensaver held upright - with its now-playing
# line exactly when the phone plays and the fingerprint spot only for an in-display sensor. Not charging = SKIP.
# The body is aod.py on lib/powcheck.py (12-01: dream_start/stop/restore, settings put back, the bridge's answer as a
# value - no ash pipes, su -c quoting or quote-stripped greps). OUT (argv or env): $OUT/aod.png. Exit 0 PASS/SKIP,
# 1 FAIL, 3 not judged.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
exec python3 "$here/aod.py" "${1:-${OUT:-}}"
