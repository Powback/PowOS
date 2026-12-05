#!/bin/bash
# lanes: phone
# statusbar-immersive.sh [OUT] (board powos-status-bar-stays-over-full-screen-apps; the user 12-05 watching Jellyfin:
# "theres still a huge titlebar" / "statusbar"): an app that hides Android's status bar (full screen / immersive) hides
# PowOS's status bar strip too, and home brings it back. The app: the camera (STILL_IMAGE_CAMERA intent - a stock,
# full-screen app on every phone); nothing is tapped or captured. The strip is a status bar to the window manager (it
# provides a statusBars insets source, ShadeHost.providesStatusBar): read Android's own source and PowOS's (dumpsys
# window: the provider whose mWindowContainer is "PowOS status bar") - Android's policy hides and shows both together.
# Restores: home. Exit: 0 passed; 1 FAIL; 3 not now (no free window / the camera kept the status bar); 5 can't run.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd); T=$here/..
OUT=${1:-$HOME/.cache/powos-verify/statusbar-immersive-$(date +%m%d-%H%M)}; mkdir -p "$OUT"
L=$HOME/.cache/powos-verify.lock
. "$here/base.sh"
log() { echo "$*" | tee -a "$OUT/log.txt"; }
home() { sh_ "am start -a android.intent.action.MAIN -c android.intent.category.HOME >/dev/null"; }
. "$here/window-lock.sh"
window_lock statusbar-immersive.sh 120
trap 'home; [ "${LOCK_HELD:-0}" = 1 ] || rm -rf "$L"' EXIT
fail() { echo "FAIL: $*" | tee -a "$OUT/log.txt"; "$T/shot.sh" "$OUT/fail.png" >/dev/null 2>&1; exit 1; }
# The display's statusBars source: "visible=true|false" (InsetsStateController's state, the first one dumpsys prints).
bar() { sh_ "dumpsys window" | tr -d '\r' | grep -m1 -E 'InsetsSource.*type=statusBars' | grep -oE 'visible=(true|false)' | head -1; }
# PowOS's own statusBars source: "true" | "false" | "" (the strip provides none - the fix is missing).
strip() { sh_ "dumpsys window" | tr -d '\r' | awk '/mSource=InsetsSource .*type=statusBars/{v=$0} /mWindowContainer=Window\{.*PowOS status bar\}/{if (v) {print v; exit}}' | grep -oE 'visible=(true|false)' | sed 's/.*=//'; }
s=$(sh_ "dumpsys power | sed -n s/.*mWakefulness=//p | head -1")
[ "$s" = Awake ] || { echo "the screen is $s - not woken (rule); nothing done"; exit 3; }
home; sleep 2
log "home: status bar $(bar)"
sh_ "am start -W -a android.media.action.STILL_IMAGE_CAMERA >/dev/null 2>&1" || { echo "no camera app to start"; exit 5; }
sleep 3
b=$(bar); st=$(strip)
log "camera: status bar $b, PowOS strip source visible=${st:-none}"
"$T/shot.sh" "$OUT/camera.png" >/dev/null 2>&1
[ "$b" = visible=false ] || { echo "the camera kept Android's status bar ($b) - nothing to check here"; exit 3; }
[ -n "$st" ] || fail "PowOS's strip provides no statusBars source (ShadeHost.providesStatusBar didn't take)"
[ "$st" = false ] || fail "Android's status bar is hidden but PowOS's strip still shows (its source visible=$st)"
home; sleep 2
b=$(bar); st=$(strip)
log "home again: status bar $b, PowOS strip source visible=${st:-none}"
[ "$st" = true ] || fail "back home the strip didn't come back (source visible=${st:-none})"
echo "PASS: the camera hid the status bar and PowOS's strip with it; home brought both back"
