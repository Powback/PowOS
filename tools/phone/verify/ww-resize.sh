#!/bin/bash
# lanes: phone
# screen: inner
# needs: kwin
# tools/phone/verify/ww-resize.sh [OUT]: N4 of docs/WEB_WINDOWS.md "Native-glued windows" - a web window (Kate, Dolphin,
# Calculator, opened by the check) resizes by its edge and corner with no missed shell vsync, no blank frame, every
# KWin commit drawn, its corner radius kept, and no layer left after its close. The body is ww-resize.py on
# lib/powcheck.py (12-01: 18 check FAILs + 81 not-judged tries in 35 days - INCONCLUSIVE diagnostics and "budget: not
# measured" are now not judged, the inner screen is forced (be_on), every settle is a wait on state with a deadline,
# the budget ends with a verdict); this shim only takes the free window and the verify lock.
# Env: WWR_APPS="kate dolphin calc" (queue one app a job: WWR_APPS=kate), WWR_GESTURES, WWR_REC, WWR_TRACE,
# WWR_DIAGNOSTIC_ONLY, WWR_GLASS_PAUSE, WWR_BUDGET_S - see ww-resize.py.
# Exit 0 PASS, 1 FAIL, 3 no window / not judged, 5 + "ENV:" when it can't run.
set -uo pipefail
here=${WWR_HERE:-$(cd "$(dirname "$0")" && pwd)}
L=$HOME/.cache/powos-verify.lock
. "$here/window-lock.sh"; window_lock ww-resize.sh 120 "${MAX_WAIT:-10800}"
trap '[ "${LOCK_HELD:-0}" = 1 ] || rm -rf "$L"' EXIT
WWR_HERE=$here python3 "$here/ww-resize.py" "$@"
