#!/bin/bash
# lanes: emu phone
# system-tools.sh [OUT] (Mac side; docs/VOICE.md "Native tools", systemtools/SystemTools.kt): the App API "system"
# actions through home's bridge (system.tool): battery read; a test alarm set/listed/confirm-gated/deleted; a 1-minute
# timer started/listed/shown/cancelled before it rings. No touch; alarm and timer removed on any exit.
# The body is system-tools.py on lib/powcheck.py (12-01: its old `*'"ok":true'*` matches never passed through base.sh's
# quote-stripping hcall_once - now the answers are real JSON, mutating calls get 30 s and one try); this shim only
# takes the free window and the verify lock.
# Exit 0 PASS, 1 FAIL, 3 no window / not judged, 5 + "ENV:" when it can't run.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
L=$HOME/.cache/powos-verify.lock
. "$here/window-lock.sh"; window_lock system-tools 60 "${MAX_WAIT:-10800}"
trap '[ "${LOCK_HELD:-0}" = 1 ] || rm -rf "$L"' EXIT
python3 "$here/system-tools.py" "$@"
