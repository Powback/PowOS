#!/bin/bash
# lanes: phone emu
# screen-record-nonroot.sh (board screen-record-works-on-galaxy-and-razr): on the UNROOTED razr fold (RAZR serial, default
# its Mac-adb mdns name adb-ZY22MQL54Q, as nonroot-desktop.sh), the control center's screen-record path short of the
# user's consent (which only a tap can give):
#   - the installed APK has PowOS's own recorder (system/ScreenRecord.kt: ScreenRecordConsentActivity + its
#     mediaProjection|microphone service) and the phone has no OnePlus recorder app (so the tile takes this path),
#   - its start intent (the tile's own path; --es audio none skips the audio sheet) brings up Android's screen-capture
#     consent (SystemUI's MediaProjectionPermissionActivity) and logs "consent asked",
#   - sent home afterwards: the consent is left unanswered and no recording runs (no PowosScreenRec "recording" line).
# The razr is a PRODUCTION phone: waits for its own idle (screen on, unlocked, no touch for RAZR_IDLE_S=120 s), exits 3
# (stays queued) when away/in use/locked or when the APK predates the recorder. No input is injected; it ends with a
# HOME intent (nothing force-stopped).
# Also the EMULATOR lane (POWOS_DEVICE=emu, emulator-$EMU_PORT): 11-27..12-09 the razr-only form was retried 131 times
# with the razr off and never ran once. The tile's path depends only on the OnePlus recorder app being absent
# (QuickSettings.screenRecord), not on root - ScreenRecord.kt never uses su - so the AVD (rooted, no OnePlus apps,
# Android's own MediaProjectionPermissionActivity) judges the same path; the rooted-phone SKIP is for the OnePlus,
# whose tile opens its recorder app. The emulator has no user: no idle wait there.
set -u
ADB=${ADB:-$HOME/Library/Android/sdk/platform-tools/adb}
PKG=com.powos.app
emu=; [ "${POWOS_DEVICE:-phone}" = emu ] && emu=1
if [ -n "$emu" ]; then
  S=emulator-${EMU_PORT:-5584}
  "$ADB" devices | grep -q "^${S}[[:space:]]*device$" || { echo "FAIL: ENV: the emulator ($S) isn't on adb"; exit 1; }
else
  S=${RAZR:-$("$ADB" devices | awk '/^(adb-ZY22MQL54Q[^ \t]*|192\.168\.50\.203:[0-9]+)[ \t]+device$/{print $1; exit}')}
  [ -n "$S" ] || { echo "the razr isn't on the Mac's adb (adb mdns services: no adb-ZY22MQL54Q) - stays queued"; exit 3; }
fi
sh_() { perl -e 'alarm 30; exec @ARGV' "$ADB" -s "$S" shell "$@" | tr -d '\r'; }
[ -z "$emu" ] && [ "$(sh_ 'su -c id 2>/dev/null | grep -c uid=0')" = 1 ] && { echo "SKIP: $S is rooted - this check is for the unrooted path"; exit 5; }

# The keyguard through the shared helpers (window-lock.sh: WL_PIN_SH / pin_locked / keyguard_off - one rule, a PIN is
# never dismissed or entered), over this device's own adb ($A = adb_s).
. "$(dirname "$0")/window-lock.sh"
adb_s() { perl -e 'alarm 30; exec @ARGV' "$ADB" -s "$S" "$@"; }
A=adb_s
# The emulator has no user: its screen brought up first (wake + home), its swipe keyguard dismissed (keyguard_off).
if [ -n "$emu" ]; then
  sh_ 'input keyevent KEYCODE_WAKEUP; am start -a android.intent.action.MAIN -c android.intent.category.HOME' >/dev/null; sleep 2
  keyguard_off || { echo "FAIL: ENV: the emulator's keyguard stayed up after the dismisses"; exit 1; }
fi
pw=$(sh_ 'dumpsys power' 2>/dev/null)
grep -q 'mWakefulness=Awake' <<<"$pw" || { echo "screen not awake ($S) - stays queued"; exit 3; }
ago=$(sed -n 's/.*mLastUserActivityTime=.*(\([0-9][0-9]*\) ms ago).*/\1/p' <<<"$pw" | head -1)
[ -n "$emu" ] || [ -n "$ago" ] || { echo "razr idle unreadable - stays queued"; exit 3; }
[ -n "$emu" ] || [ "$ago" -ge $(( ${RAZR_IDLE_S:-120} * 1000 )) ] || { echo "razr in use (last touch $((ago / 1000)) s ago) - stays queued"; exit 3; }
# The razr is read, never unlocked (production phone): a PIN keyguard -> the shared "waiting for the user" reason, any
# other keyguard showing -> not now.
if [ -z "$emu" ]; then
  pin_locked "$A" && { echo "$WL_PIN_WHY - stays queued"; exit 3; }
  sh_ 'dumpsys window' 2>/dev/null | grep -q 'isKeyguardShowing=true' && { echo "razr keyguard showing - stays queued"; exit 3; }
fi
# The front: the shade by its focused window; the app in front by the resumed activity. mCurrentFocus=null is NOT a
# lock - home's window is FLAG_NOT_FOCUSABLE at times (4eb1951b) and the AVD often has no focused window at all (12-09
# 01:47: "razr locked/shade in front (mCurrentFocus=null)" on the emulator, never judged).
focus=$(sh_ 'dumpsys window' 2>/dev/null | awk '/mCurrentFocus=/{print; exit}')
case "$focus" in *NotificationShade*) echo "the shade is in front ($focus) - stays queued"; exit 3 ;; esac
echo "front: $(resumed_activities | cut -c1-200)${focus:+ (${focus# *})}"

pkg=$(sh_ "dumpsys package $PKG")
ver=$(awk -F= '/versionName=/{print $2; exit}' <<<"$pkg")
grep -q 'ScreenRecordConsentActivity' <<<"$pkg" || { echo "PowOS $ver on $S predates the recorder (no ScreenRecordConsentActivity) - stays queued until the ship"; exit 3; }
oplus=$(sh_ 'pm path com.oplus.screenrecorder 2>/dev/null')
echo "screen-record-nonroot: $S, PowOS $ver, OnePlus recorder app: ${oplus:-none}"
[ -z "$oplus" ] || { echo "FAIL: com.oplus.screenrecorder is installed - the tile would open it, not PowOS's recorder"; exit 1; }

since=$(sh_ "date '+%m-%d %H:%M:%S.000'")
sh_ "am start -W -a com.powos.app.action.SCREEN_RECORD -n $PKG/dev.omalauncher.system.ScreenRecordConsentActivity --es audio none" | grep -E 'Status|Error' | tr '\n' ' '; echo
consent=
for _ in $(seq 10); do
  sleep 1
  # Every resumed activity (one per display/root task - the AVD lists home's first), not only the first line's.
  top=$(sh_ 'dumpsys activity activities' 2>/dev/null | awk '/ResumedActivity/{for (i = 1; i <= NF; i++) if ($i ~ /\//) { print $i; break }}' | sort -u | tr '\n' ' ')
  c=$(tr ' ' '\n' <<<"$top" | grep -iE 'MediaProjectionPermissionActivity|mediaprojection' | head -1)
  [ -n "$c" ] && { consent=$c; break; }
done
log=$(sh_ "logcat -d -v brief -t '$since' -s PowosScreenRec:*" 2>/dev/null)
sh_ 'am start -a android.intent.action.MAIN -c android.intent.category.HOME' >/dev/null
sleep 2
log2=$(sh_ "logcat -d -v brief -t '$since' -s PowosScreenRec:*" 2>/dev/null)
grep -E 'PowosScreenRec' <<<"$log2" | tail -6
grep -q 'consent asked' <<<"$log" || { echo "FAIL: no 'consent asked' from PowosScreenRec - the recorder's start didn't run"; exit 1; }
[ -n "$consent" ] || { echo "FAIL: Android's capture consent never came to the front (front: ${top:-?})"; exit 1; }
grep -q ' recording ' <<<"$log2" && { echo "FAIL: a recording started without consent"; exit 1; }
echo "PASS: unrooted screen record reaches Android's capture consent ($consent) from PowOS's recorder; left unanswered, nothing recorded"
