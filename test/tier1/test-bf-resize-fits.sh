#!/bin/bash
# game-resize.sh's (bf-resize.sh's) G1/G3 test (board task games-resize-live-to-their-container-portrait-la): the game's
# X window must BE its screen's size (within 1 % per side), not just its shape - the old aspect-only match passed a
# half-size window (1134x1220 on the 2268x2440 inner screen) and a 314x208 Unity first map on a wide screen. Also: the
# start doesn't wait out the 130 s sleep grace (GRACE_S=0), the wait that ran the 10-28 check out of its 300 s budget.
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd); V=$ROOT/tools/phone/verify
pass=0 fail=0
ok() { if [ "$2" = "$3" ]; then pass=$((pass + 1)); else fail=$((fail + 1)); echo "FAIL $1: got '$2', want '$3'"; fi; }
f=$(mktemp); trap 'rm -f "$f"' EXIT
sed -n '/^fits() {/,/; }$/p; /^boxed() {/,/; }$/p; /^scaled() {/,/; }$/p; /^samebox() {/,/; }$/p; /^judge_fixed() {/,/; }$/p; /^live_frames() {/,/; }$/p' "$V/game-resize.sh" > "$f"
ok "fits() found" "$(grep -c '^fits()' "$f")" 1
. "$f"
fit() { fits "$1" "$2" && echo yes || echo no; }
ok "inner, 1 px short" "$(fit 2268x2439 2268x2440)" yes
ok "inner, exact" "$(fit 2268x2440 2268x2440)" yes
ok "inner landscape" "$(fit 2440x2268 2440x2268)" yes
ok "cover landscape" "$(fit 2484x1116 2484x1116)" yes
ok "cover portrait" "$(fit 1116x2484 1116x2484)" yes
ok "half size (scaled)" "$(fit 1134x1220 2268x2440)" no
ok "launch size kept" "$(fit 314x208 2484x1116)" no
ok "not rotated" "$(fit 2268x2440 2440x2268)" no
ok "cover size on inner" "$(fit 2484x1116 2440x2268)" no
ok "no window" "$(fit 0x0 2268x2440)" no
ok "no screen" "$(fit 2268x2440 '')" no
ok "start without the grace" "$(grep -c 'GRACE_S=0 bash' "$V/game-resize.sh")" 1
# G3 letterbox / pillarbox: both opposite edges black, each > 1.5 % of the side, within a third of each other.
ok "boxed() found" "$(grep -c '^boxed()' "$f")" 1
ok "full picture" "$(boxed 'top=0 bottom=0 left=0 right=0' 2268x2440)" ""
ok "Besiege 2268x1600 in 2268x2440" "$(boxed 'top=420 bottom=420 left=0 right=0' 2268x2440)" "letterbox-420/420"
ok "4:3 on the cover" "$(boxed 'top=0 bottom=0 left=498 right=498' 2484x1116)" "pillarbox-498/498"
ok "dark art one edge" "$(boxed 'top=0 bottom=900 left=0 right=0' 2268x2440)" ""
ok "thin edges (< 1.5 %)" "$(boxed 'top=20 bottom=20 left=0 right=0' 2268x2440)" ""
ok "black screen" "$(boxed 'top=2440 bottom=2440 left=2268 right=2268' 2268x2440)" ""
ok "no screen size" "$(boxed 'top=420 bottom=420 left=0 right=0' '')" ""
# A game KWin scales (kwin 0085, "fixed render size"): judged against where the scaled picture must be. Noita, 12-25 21:58.
j() { judge_fixed "$@"; }
ok "Noita unfolded" "$(j 1280x720 2268x2440 1280x720 2268x2440 2268x2440 letterbox-582/582 '')" ""
ok "Noita cover, root as wide as it" "$(j 1280x720 1116x2484 1280x720 1116x2484 1280x2484 letterbox-928/928 '')" ""
ok "Noita cover landscape" "$(j 1280x720 2484x1116 1280x720 2484x1116 2484x1116 pillarbox-250/250 '')" ""
ok "Noita in the corner (no centred bars)" "$(j 1280x720 2268x2440 1280x720 2268x2440 2268x2440 '' '')" " G3-no-bars-expected-letterbox-582/582"
ok "smaller than it could be" "$(j 1280x720 2268x2440 1280x720 2268x2440 2268x2440 letterbox-860/860 '')" " G3-letterbox-860/860-expected-letterbox-582/582"
ok "its window was resized" "$(j 1280x720 2268x2440 2268x2440 2268x2440 2268x2440 '' '')" " G1-fixed-window-2268x2440-is-not-its-own-size-1280x720"
ok "scaled into the old screen" "$(j 1280x720 1116x2484 1280x720 2268x2440 2268x2440 letterbox-582/582 '')" " G1-scaled-into-1116x2484-not-the-screen-2268x2440"
# A still picture: only the game's own window's newest 5 s count, by its task's latest title.
K='kwin_backend_anland: window task'
L="$K 20 live, QSize(1, 2) for \"Steam Dialog\"
$K 6 live, QSize(1116, 2484) pre-rotated 0 for \"Teardown\""
ok "still, drawing" "$(live_frames "$L
$K 6 frames: last 5 s 402 commits, 400 drawn (80 fps)" Teardown)" 402
ok "still, stopped" "$(live_frames "$L
$K 6 frames: last 5 s 0 commits, 3 drawn (0.6 fps)" Teardown)" 0
ok "only another window draws" "$(live_frames "$L
$K 20 frames: last 5 s 119 commits, 119 drawn" Teardown)" 0
ok "no line at all" "$(live_frames "$L" Teardown)" 0
ok "its task is another window's now" "$(live_frames "$L
$K 6 live, QSize(1, 2) for \"Teardown has crashed\"
$K 6 live, QSize(1, 2) for \"Steam\"
$K 6 frames: last 5 s 99 commits, 99 drawn" Teardown)" 0
ok "bf-resize wraps game-resize" "$(grep -c '^exec .*game-resize.sh' "$V/bf-resize.sh")" 1
ok "fold-phone honours GRACE_S" "$(grep -c 'g=${GRACE_S:-130}' "$V/bf-fold-phone.sh")" 1
echo "Results: $pass passed, $fail failed"
[ $fail = 0 ]
