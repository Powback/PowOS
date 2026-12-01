#!/bin/bash
# lanes: phone
# direct-scanout-on.sh <check> [args...]: (Mac; queue it: queue.sh add <task> tools/phone/verify/direct-scanout-on.sh
# bf-quiet.sh 600) runs a tools/phone/verify check with window-task direct scanout ON (docs/research/window-task-
# direct-scanout.md step 5), the previous value back on any exit. Needs kwin 3.66+ and an APK with direct_scanout.c.
# The body is direct-scanout-on.py on lib/powcheck.py (12-01: the prop confirmed before the run, the game's window task
# connecting after it watched, a game already running = not judged and never closed, the LAST line is the verdict
# naming the wrapped check's own result - it was "debug.powos.direct_scanout back to '0'"). This shim only runs it.
# Exit 0 PASS, 1 FAIL (incl. the wrapped check's FAIL), 3 not judged, 5 ENV.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
exec python3 "$here/direct-scanout-on.py" "$@"
