#!/bin/bash
# lanes: phone emu
# live-text.sh [OUT] (board: select-text-in-images-and-the-camera; docs/research/live-text.md): Live Text reads the
# fixture image on the device through the share sheet's entry point (LiveTextActivity, ACTION_SEND + the report extra),
# no touch: PASS when the device read (ML Kit) has the fixture's lines and its phone, link, email and address;
# PowStation's read is reported, not judged. The fixture leaves MediaStore at the end.
# The body is live-text.py on lib/powcheck.py (12-01: its logcat from this run's own marker, never `logcat -c`).
# Exit 0 PASS, 1 FAIL, 2 SKIP (no device, app without Live Text yet), 3 not judged.
set -uo pipefail
python3 "$(cd "$(dirname "$0")" && pwd)/live-text.py" "$@"
