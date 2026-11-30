#!/bin/bash
# lanes: emu phone
# swipe-trace.sh (research docs/research/swipe-jank.md; glass-cost 11-30: home's page switches miss 35-50% of SF frames
# in every glass mode, so the cost is the page's): what every WebView page does while home's page is switched by
# state.ts (page 0 <-> 1, the real slide), PAGE_REPS (6) times, 1.2 s apart - the glass-cost `pages` scenario - with no
# touch at all (CDP only). Three passes, each over the same switches:
#   trace     cdp.sh idle over every page: frames, paints, layouts, style recalcs, script ms/s, the events' ms/s by name
#             (msPerSec) and the scripts by function (scriptsMsPerSec), who asked for rAF/timers/style recalcs
#   profile   cdp.sh profile home: the JS CPU profile (self, inclusive, components)
#   sbar      cdp.sh profile statusbar: the status bar page's JS during home's switches
# Output: $OUT/{trace.json,profile-home.txt,profile-statusbar.txt}; one RESULT line per page from the trace.
# Restores home's page. Only while the user is idle (e2e's gate; a real touch aborts, exit 3).
#   swipe-trace.sh [--round R]
here=$(cd "$(dirname "$0")" && pwd)
. "$here/e2e-lib.sh"
PAGE_REPS=${PAGE_REPS:-6}
e2e_args "$@"
e2e_init swipe-trace
e2e_setup
on_exit() { local rc=$?; (exit "$rc"); e2e_abort; }
trap on_exit EXIT
result() { echo "RESULT: $*" | tee -a "$OUT/log.txt"; }
SECS=$((PAGE_REPS * 6 / 5 + 3))
switches() { local i; sleep 1; for i in $(seq 1 "$PAGE_REPS"); do chk "pages$i"; setpage $((i % 2)); sleep 0.2; done; }

setpage 0
step trace "every page's trace over $PAGE_REPS page switches"
"$T/cdp.sh" idle "$SECS" > "$OUT/trace.json" 2> "$OUT/trace.err" & tp=$!
switches; wait "$tp" && pass "trace $(wc -c < "$OUT/trace.json" | tr -d ' ') bytes" || fail "cdp idle: $(tail -1 "$OUT/trace.err")"
python3 -I - "$OUT/trace.json" <<'EOF' | while IFS= read -r l; do result "$l"; done
import json, sys
d = json.load(open(sys.argv[1]))
for p in d["pages"]:
    ps = p["perSec"]
    if not (ps["compositorFrames"] or ps["scriptMs"] or ps["styleRecalcs"]):
        continue
    top = ", ".join(f"{k} {v}" for k, v in p.get("msPerSec", [])[:6])
    print(f"{p['page']}: frames/s {ps['compositorFrames']} paints/s {ps['paints']} layouts/s {ps['layouts']} "
          f"style/s {ps['styleRecalcs']} script {ps['scriptMs']} ms/s; ms/s {top}")
EOF
setpage 0

step profile "home's JS profile over $PAGE_REPS page switches"
"$T/cdp.sh" profile "$SECS" home > "$OUT/profile-home.txt" 2>&1 & pp=$!
switches; wait "$pp" && pass "profile" || fail "cdp profile: $(tail -1 "$OUT/profile-home.txt")"
sed -n 1,12p "$OUT/profile-home.txt" | tee -a "$OUT/log.txt"
setpage 0

step sbar "the status bar's JS profile over $PAGE_REPS page switches"
"$T/cdp.sh" profile "$SECS" statusbar > "$OUT/profile-statusbar.txt" 2>&1 & sp=$!
switches; wait "$sp" && pass "profile" || fail "cdp profile: $(tail -1 "$OUT/profile-statusbar.txt")"
sed -n 1,10p "$OUT/profile-statusbar.txt" | tee -a "$OUT/log.txt"

setpage "$PAGE0"
e2e_finish
