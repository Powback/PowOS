#!/bin/bash
# lanes: phone
# bf-coldstart.sh [app:<appid>] [win:<window title>] [setup tokens] [cold|steam|frozen|pulse|fexcache|resume]...: (Mac
# side, queue it: queue.sh add <board-task> bf-coldstart.sh) where a Steam game's launch time goes, tap -> window ->
# task -> first frame per variant (bf-coldstart-phone.sh measures; default cold steam fexcache fexcache). `resume`
# runs bf-return.sh after (alone: only bf-return).
# The body is bf-coldstart.py on lib/powcheck.py (12-01: a game already running is never closed - not judged, saying
# if the user is playing; the phone side runs inside the budget; one verdict line, last). This shim only runs it.
# Exit 0 PASS, 1 FAIL, 2 bad arguments, 3 not judged, 5 ENV.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
exec python3 "$here/bf-coldstart.py" "$@"
