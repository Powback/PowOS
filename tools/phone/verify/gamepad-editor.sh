#!/bin/bash
# lanes: phone
# gamepad-editor.sh (Mac side; board gamepad-edit-select-then-edit-not-resize-dots-on + gamepad-edit-back-button-dead-
# backpad-unmapped-s, f47db9d8): the on-screen controller's editor (GamepadOverlay) over a PowOS test window - the
# window checks' test app (TEST_APP, Calculator; never Steam or a game) - not over the user's game:
#   1. the controller window shown (pad.overlay, put back as it was) and its editor opened (pad.edit; logcat "editor
#      opened"): NO control shows a resize handle (the handle's opaque #4FC3F7 dot, counted in a screencap)
#   2. a real tap on one button (its zone from the saved layout, else the built-in preset): exactly ONE handle, at that
#      control's bottom-right corner - no handles on the others
#   3. Android Back: the editor closes (logcat "editor closed, layout saved") and no handle is left on screen
#   4. the backpad's right-hand index/middle buttons are R1/R2 (rb/rt) unless the user mapped them (powos_coverpad
#      prefs out3/out4: unset = the defaults)
# The editor saves the layout on close - unchanged here (a tap selects, nothing moved). Screencaps are analysed on the
# phone (PowOS's python, the raw file deleted after). Exit 0 PASS, 1 FAIL, 3 not now / touched, 5 SKIP.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd); T=$here/..; A="$T/adb.sh"
OUT=${OUT:-$HOME/.cache/powos-verify/gamepad-editor-$(date +%m%d-%H%M)}; mkdir -p "$OUT"
. "$here/base.sh"
. "$here/window-lock.sh"
window_lock gamepad-editor 120
export CDP_TIMEOUT_S=${CDP_TIMEOUT_S:-20}
TEST_APP=${TEST_APP:-com.oneplus.calculator}
log() { echo "$*" | tee -a "$OUT/log.txt"; }
NF=0; bad() { log "FAIL: $*"; NF=$((NF + 1)); }
T0=$SECONDS
touched() { local i; i=$("$T/idle.sh" | sed -nE 's/.*idle=([0-9]+).*/\1/p'); [ -n "$i" ] && [ "$i" -lt $((SECONDS - T0)) ]; }
chk() { touched && { log "STOP: a real touch at $1 - not judged"; sh_ "input motionevent CANCEL 1 1" >/dev/null; exit 3; }; return 0; }
RAW=/data/local/tmp/powos-e2e-gpad.raw
PREFS=/data/data/com.powos.app/shared_prefs
WAS="" MINE_T="" EDITING=0
cleanup() {
  # Still editing (a step failed before Back): Back closes it (saves the unchanged layout).
  [ "$EDITING" = 1 ] && sh_ "input keyevent KEYCODE_BACK" >/dev/null && sleep 1
  [ -n "$WAS" ] && hcall pad.overlay "[$WAS]" 'v=>String(v)' >/dev/null
  [ -n "$MINE_T" ] && sh_ "am stack remove $MINE_T" >/dev/null
  sh_ "rm -f $RAW"
  sh_ "am start -a android.intent.action.MAIN -c android.intent.category.HOME >/dev/null"
  [ "${LOCK_HELD:-0}" = 1 ] || rm -rf "$HOME/.cache/powos-verify.lock"
}
trap cleanup EXIT
# handles: a screencap, the handle colour's pixels found on the phone -> "<n> <x0> <y0> <x1> <y1> <clusters>" (device px;
# clusters = groups more than 3 handle radii apart).
handles() {
  rsh <<EOF
screencap $RAW || exit 0
R=/data/powos/root
PYTHONHOME=\$R/usr \$R/usr/lib/ld-linux-aarch64.so.1 --library-path \$R/usr/lib \$R/usr/bin/python3 - $RAW <<'PY'
import re, struct, sys
d = open(sys.argv[1], "rb").read()
w, h = struct.unpack("<II", d[:8]); hdr = len(d) - w * h * 4
pts = [((m.start() - hdr) // 4) for m in re.finditer(rb"[\x4a-\x54][\xbe-\xc8][\xf2-\xfc]\xff", d) if (m.start() - hdr) % 4 == 0]
xy = [(p % w, p // w) for p in pts]
if len(xy) < 40: print(len(xy), 0, 0, 0, 0, 0); sys.exit()
cl = []
for x, y in xy[:: max(1, len(xy) // 2000)]:
    for c in cl:
        if abs(c[0] - x) < 0.066 * min(w, h) and abs(c[1] - y) < 0.066 * min(w, h): break
    else: cl.append((x, y))
xs, ys = [p[0] for p in xy], [p[1] for p in xy]
print(len(xy), min(xs), min(ys), max(xs), max(ys), len(cl))
PY
rm -f $RAW
EOF
}
o=$("$T/home-front.sh"); rc=$?; log "$o"; [ $rc = 0 ] || { echo "SKIP: not now - $o"; exit 3; }
case $(sh_ "dumpsys activity activities" | grep -E "topResumedActivity|ResumedActivity" | head -2) in
  *steam*|*[Gg]ame*) echo "SKIP: a game/Steam is in front - this check never runs over the user's game"; exit 3 ;; esac
WAS=$(hcall pad.state '[]' 'v=>String(v)')
case $WAS in true|false) ;; *) WAS=""; echo "SKIP: this APK can't say the controller's state ($(printf %s "$WAS" | cut -c1-80))"; exit 5 ;; esac

# The test window: Calculator (its task, when this check started it, removed after).
had=$(sh_ "am stack list" | grep -c "$TEST_APP/")
sh_ "monkey -p $TEST_APP -c android.intent.category.LAUNCHER 1" >/dev/null; sleep 2.5
[ "$had" = 0 ] && MINE_T=$(sh_ "am stack list" | grep "$TEST_APP/" | sed -nE 's/.*taskId=([0-9]+):.*/\1/p' | head -1)
log "test window: $TEST_APP (task ${MINE_T:-none of ours - the user one is kept})"
sh_ "logcat -c" >/dev/null
r=$(hcall pad.overlay '[true]' 'v=>String(v)'); [ "$r" = true ] || { bad "the controller window didn't come up (pad.overlay: $r)"; echo "FAIL: gamepad-editor: $NF step(s) - $OUT"; exit 1; }
sleep 1
r=$(hcall pad.edit '[]' 'v=>String(v)'); EDITING=1; sleep 1.5; chk edit
lc=$(sh_ "logcat -d -s GamepadOverlay:I" | tr -d '\r')
grep -q "editor opened" <<<"$lc" || bad "pad.edit ($r): no 'editor opened' from GamepadOverlay"
GAME=$(grep -oE "layout for .*" <<<"$lc" | tail -1 | sed -E 's/^layout for //')
case $GAME in ""|"the desktop (default)") LKEY=layout ;; *) LKEY="layout:$GAME" ;; esac
frame=$(sh_ "dumpsys window windows" | awk '/^ *Window #/{f=(index($0,"PowOS controller")>0)} f' | grep -oE ' frame=\[-?[0-9]+,-?[0-9]+\]\[-?[0-9]+,-?[0-9]+\]' | head -1 | tr -c '0-9\n-' ' ')
read -r FX FY FR FB <<<"$frame"
[ -n "${FB:-}" ] || { bad "no 'PowOS controller' window frame"; echo "FAIL: gamepad-editor: $NF step(s) - $OUT"; exit 1; }
log "controller window [$FX,$FY][$FR,$FB], layout key $LKEY"
"$T/shot.sh" "$OUT/1-editor.png" >/dev/null 2>&1
h0=$(handles); log "editor open, nothing tapped: handle pixels $h0"
set -- $h0; [ "${1:-0}" -lt 40 ] 2>/dev/null || bad "handles show before any control is tapped ($1 px of the handle colour, $6 group(s))"

# The button to tap: from the saved layout (that key, else the default one), else the preset (GamepadOverlay
# DEFAULT_LAYOUT's A button). Prints "<cx> <cy> <right> <bottom> <what>" in device px.
xml=$(sh_ "cat $PREFS/powos_gamepad.xml 2>/dev/null")
pick=$(python3 - "$xml" "$LKEY" "$FX" "$FY" "$FR" "$FB" <<'PY'
import json, sys, xml.etree.ElementTree as ET
raw, key = sys.argv[1], sys.argv[2]
fx, fy, fr, fb = map(int, sys.argv[3:7]); W, H = fr - fx, fb - fy
lay = None
try:
    s = {e.get("name"): e.text for e in ET.fromstring(raw).iter("string")}
    lay = s.get(key) or s.get("layout")
except Exception: pass
src = "saved " + key if lay else "preset"
mods = json.loads(lay)["modules"] if lay else [{"type": "button", "zone": [0.74, 0.78, 0.83, 0.87], "output": "a"}]
b = [m for m in mods if m.get("type") == "button"]
b.sort(key=lambda m: m.get("output") != "a")
if not b: print("none"); sys.exit()
z = b[0]["zone"]
print(round(fx + (z[0] + z[2]) / 2 * W), round(fy + (z[1] + z[3]) / 2 * H), round(fx + z[2] * W), round(fy + z[3] * H), f"{src}:{b[0].get('output')}")
PY
)
log "tap target: $pick"
[ "$pick" = none ] && { bad "no button in the layout to tap"; echo "FAIL: gamepad-editor: $NF step(s) - $OUT"; exit 1; }
read -r CX CY ZR ZB WHAT <<<"$pick"
tap "$CX" "$CY"; sleep 1; chk tap
"$T/shot.sh" "$OUT/2-selected.png" >/dev/null 2>&1
h1=$(handles); log "after the tap on $WHAT at $CX,$CY: handle pixels $h1 (want one group at ~$ZR,$ZB)"
set -- $h1
if [ "${1:-0}" -lt 40 ] 2>/dev/null; then bad "no handle after the tap on $WHAT ($1 px) - nothing selected"
else
  [ "$6" = 1 ] || bad "handles in $6 places after one tap (select-then-edit: only the tapped control)"
  mx=$(( ($2 + $4) / 2 )) my=$(( ($3 + $5) / 2 )) tol=$(( (FR - FX) / 20 ))
  [ $(( mx > ZR ? mx - ZR : ZR - mx )) -le $tol ] && [ $(( my > ZB ? my - ZB : ZB - my )) -le $tol ] ||
    bad "the handle sits at $mx,$my, not at the tapped control's corner $ZR,$ZB (±$tol)"
fi

sh_ "input keyevent KEYCODE_BACK" >/dev/null; sleep 1.5; chk back
lc=$(sh_ "logcat -d -s GamepadOverlay:I" | tr -d '\r')
if grep -q "editor closed" <<<"$lc"; then EDITING=0; log "Back: editor closed"; else bad "Back didn't leave the editor (no 'editor closed' in logcat)"; fi
"$T/shot.sh" "$OUT/3-after-back.png" >/dev/null 2>&1
h2=$(handles); set -- $h2; [ "${1:-0}" -lt 40 ] 2>/dev/null || bad "handles still on screen after Back ($1 px)"

cp=$(sh_ "cat $PREFS/powos_coverpad.xml 2>/dev/null")
bp=$(python3 - "$cp" <<'PY'
import sys, xml.etree.ElementTree as ET
try: s = {e.get("name"): e.text for e in ET.fromstring(sys.argv[1]).iter("string")}
except Exception: s = {}
o3, o4 = s.get("out3"), s.get("out4")
if o3 is None and o4 is None: print("OK defaults (out3/out4 unset): R1 (rb) / R2 (rt)")
elif (o3 or "rb") == "rb" and (o4 or "rt") == "rt": print("OK R1 (rb) / R2 (rt)")
else: print(f"USER mapped by the user: index {o3}, middle {o4} - the defaults are not in effect, not judged")
PY
)
log "backpad: $bp"
[ "$NF" = 0 ] && { echo "PASS: gamepad-editor: no handles until a tap; one handle on the tapped $WHAT only; Back left the editor; backpad ${bp#* }"; exit 0; }
touched && { echo "SKIP: a real touch during the run - not judged"; exit 3; }
echo "FAIL: gamepad-editor: $NF step(s) - $OUT"; exit 1
