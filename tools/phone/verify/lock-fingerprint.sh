#!/bin/bash
# lanes: phone emu
# lock-fingerprint.sh (Mac side, board "Fingerprint unlocks straight from the lock face"): the path a fingerprint unlock
# takes out of the PowOS lock face. A real finger can't be injected, so on a phone WITHOUT a PIN the keyguard is
# dismissed the way the keyguard's own biometric unlock ends - from outside the face (`wm dismiss-keyguard`) - and the
# face must go by itself (LockFace.kt: USER_PRESENT), with no swipe on it. On a PIN phone (pin_locked, window-lock.sh;
# the OnePlus since 12-03) that dismiss only raises the PIN pad over the face and leaves it there - the PIN is never
# entered or asked for - so step 4 isn't run: the unlock is "not judged: PIN phone, needs a real finger" (SKIP) once
# steps 1-3 pass. In a free window:
#   1. the screen off and on: the face (PowosLockActivity) resumed within 8 s, the keyguard locked;
#   2. covered: home started over the face (as an `am start` home, a PIN pad, a fold's relaunch do), then the screen
#      off and on again: the face back in front within 8 s (LockFace.show: "face covered; brought back in front");
#   3. the fingerprint path armed: the face's receiver - the one that takes the face away on USER_PRESENT - heard the
#      screen's SCREEN_OFF/SCREEN_ON (PowosUnlock log); the lock page's sensor read (lock.sensor over read-only CDP):
#      kind, enrolled, spot, and the spot the page draws (an in-display one: it must be drawn, and in the hint);
#   4. (no PIN only) `wm dismiss-keyguard`: within 4 s the face is gone and the keyguard unlocked; logcat PowosUnlock
#      shows "broadcast USER_PRESENT" then "face gone" and no "dismiss requested" (nothing went through the face's swipe).
# PASS / FAIL; SKIP when the face never came up (a PIN-less phone with the lock screen off), and on a PIN phone whose
# steps 1-3 passed (the unlock itself needs a real finger).
# The EMULATOR lane (POWOS_DEVICE=emu): the AVD's lock screen is off (emu.sh: locksettings set-disabled true, so no
# other check meets a keyguard), so for this run only it is turned on - a swipe keyguard, no PIN, as a PIN-less phone -
# and turned off again at exit (dismissed, screen left on). The AVD has no PIN, so all four steps are judged there; its
# fingerprint sensor is a side/rear one (no in-display spot), and the finger itself is not judged on the emulator either
# (no enrolled finger: enrolling needs a PIN, which every other check would then meet) - step 4's outside dismiss is the
# path a fingerprint unlock's end takes, the same on both lanes.
set -u
cd "$(dirname "$0")/../../.." || exit 1
A=tools/phone/adb.sh
. tools/phone/verify/window-lock.sh
window_lock lock-fingerprint 60 || exit 3
if [ "${POWOS_DEVICE:-phone}" = emu ]; then
  [ "$("$A" shell 'locksettings get-disabled' </dev/null 2>/dev/null | tr -d '\r')" = true ] && EMU_KG_OFF=1 || EMU_KG_OFF=
  # Back as the lane keeps it: the lock screen off again, no keyguard left up, the screen on.
  emu_restore() { [ -n "$EMU_KG_OFF" ] && "$A" shell "locksettings set-disabled true" </dev/null >/dev/null 2>&1
    "$A" shell "input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard" </dev/null >/dev/null 2>&1; return 0; }
  trap 'emu_restore; wl_release' EXIT
  "$A" shell "locksettings set-disabled false" </dev/null >/dev/null 2>&1
  [ "$("$A" shell 'locksettings get-disabled' </dev/null 2>/dev/null | tr -d '\r')" = false ] ||
    { echo "FAIL: ENV: the emulator's lock screen couldn't be turned on (locksettings set-disabled false)"; exit 1; }
  echo "emulator: lock screen on for this run (a swipe keyguard, no PIN); off again at exit"
fi
# focus: the resumed activities on every display (window-lock.sh resumed_activities; mCurrentFocus named a second
# display's ConnectedPcPresentation 12-01 - a SKIP every run).
focus() { resumed_activities; }
locked() { "$A" shell "dumpsys window policy" </dev/null 2>/dev/null | tr -d '\r' | grep -m1 -E 'isKeyguardShowing|showing=' ; }
lockface() { "$A" shell "dumpsys activity activities" </dev/null 2>/dev/null | tr -d '\r' | grep -c 'PowosLockActivity'; }

# 1. Locked, the face up.
# Up to 8 s for the face: without root it comes as a full-screen intent a moment after the screen-off start is refused
# (LockFace.kt FSI_AFTER_MS). The keyguard locked but no face by then is the product's miss: FAIL, not SKIP.
offon() { "$A" shell "echo \$(( \$(date +%s) + 12 )) > /data/local/tmp/powos-selfinput; input keyevent KEYCODE_SLEEP; sleep 2; input keyevent KEYCODE_WAKEUP" </dev/null; }
# PageWatchdog too: a face whose page didn't answer in time is finished by it (LockFace.kt) - "face gone" with no
# USER_PRESENT and the keyguard still up (emulator 12-09 07:47) says which.
unlocklog() { "$A" logcat -d -s PowosUnlock PageWatchdog </dev/null 2>/dev/null | tr -d '\r'; }
"$A" logcat -c </dev/null 2>/dev/null
offon
up=""
wait_lockface 8 && up=1
echo "focus: $(focus) | $(locked)"
if [ -z "$up" ]; then
  case "$(locked)" in
    *true*) echo "FAIL: the keyguard is locked but the PowOS lock face isn't resumed 8 s after the screen went off and on ($(focus))"; exit 1 ;;
    *) echo "SKIP: the screen off and on didn't lock the phone (a lock delay / no lock screen) - the face can't come up ($(locked))"; exit 0 ;;
  esac
fi
pin=""; pin_locked && pin=1
echo "keyguard: $([ -n "$pin" ] && echo "secure (a PIN - never entered; the unlock step isn't run)" || echo "no PIN")"
fails=()
judged=("the face resumed within 8 s of the screen off and on")

# 3 (first half). The face's receiver heard the screen go off and on: the same receiver finishes the face on USER_PRESENT
# (a fingerprint unlock's broadcast), so it is armed for the fingerprint path.
# Waited for (up to 8 s), not read once: Android's broadcast queue can deliver SCREEN_ON seconds after the face is up
# (the emulator, 12-09: the face resumed, SCREEN_ON logged only later - a FAIL on one early read).
log_has() { local _; for _ in $(seq 1 $(( ${2:-8} * 2 ))); do unlocklog | grep -q "$1" && return 0; sleep 0.5; done; return 1; }
if log_has "broadcast SCREEN_ON" 8; then judged+=("its USER_PRESENT receiver live (heard SCREEN_ON)")
else fails+=("the face's receiver logged no SCREEN_ON - nothing would take the face away on a fingerprint's USER_PRESENT"); fi

# 2. Covered, then the screen off and on: the face back in front (9396f95b: a live but covered face was skipped).
"$A" logcat -c </dev/null 2>/dev/null
"$A" shell "am start -W -a android.intent.action.MAIN -c android.intent.category.HOME -p com.powos.app" </dev/null >/dev/null 2>&1
sleep 1
case "$(focus)" in
  *PowosLock*) echo "INFO: home didn't come over the face (it stayed resumed) - the covered case isn't judged" ;;
  *) offon
     if wait_lockface 8; then judged+=("back in front within 8 s after home covered it")
     else case "$(locked)" in *true*) fails+=("covered by home, then the screen off and on: the face isn't resumed within 8 s ($(focus))") ;;
       *) echo "INFO: the screen off and on after the cover didn't lock the phone - the covered case isn't judged" ;; esac; fi
     unlocklog | grep -E "face covered|face resumed|broadcast SCREEN" | sed 's/^/  /' | tail -6 ;;
esac

# 3 (second half). The sensor as the page has it (informational, but an in-display spot must be drawn).
sensor=$(tools/phone/cdp.sh eval lock 'new Promise((ok)=>{const H=window.__powosHost;const r=H.resolve;const id=987101;const t=setTimeout(()=>{H.resolve=r;ok("timeout")},5000);H.resolve=(i,v)=>{if(i===id){clearTimeout(t);H.resolve=r;const fp=document.querySelector(".lock-fp")?.getBoundingClientRect();ok(JSON.stringify({sensor:v,drawn:fp?[Math.round(fp.left+fp.width/2),Math.round(fp.top+fp.height/2),Math.round(fp.width/2)]:null,hint:document.querySelector(".lock-hint")?.textContent}))}else r(i,v)};window.PowosHost.postMessage(JSON.stringify([id,"lock.sensor","[]"]))})' 2>&1 | tail -1)
sensor=$(python3 -c 'import json,sys; s=sys.argv[1]; v=json.loads(s) if s.startswith("\"") else s; print(v)' "$sensor" 2>/dev/null || echo "$sensor")
echo "sensor: $sensor"
sens=$(python3 - "$sensor" <<'PY'
import json, sys
try: v = json.loads(sys.argv[1])
except Exception: print("INFO: no lock.sensor answer (older APK?)"); sys.exit(0)
s = v.get("sensor") or {}
print(f"INFO: kind {s.get('kind')}, enrolled {s.get('enrolled')}, spot {s.get('spot')}, drawn {v.get('drawn')}, hint \"{v.get('hint')}\"")
sys.exit(1 if s.get("kind") == "udfps" and s.get("enrolled") and not v.get("drawn") else 0)
PY
) && judged+=("the sensor on the face: $(sed -n 's/^INFO: //p' <<<"$sens" | cut -d, -f1-2)") || fails+=("an in-display sensor's spot isn't drawn on the face")
echo "$sens"

# 4. The keyguard dismissed from outside the face: the face must follow. Not on a PIN phone: the dismiss raises the PIN
# pad over the face and leaves it up (it covered the face for the next check too), and only the user's finger or PIN
# unlocks it.
if [ -z "$pin" ] && [ "$(lockface)" = 0 ]; then
  fails+=("the face was gone before the keyguard was dismissed ($(focus) | $(locked)) - step 4 can't be judged"); printf 'FAIL: %s\n' "${fails[@]}"; exit 1
fi
if [ -n "$pin" ]; then
  if [ ${#fails[@]} -gt 0 ]; then printf 'FAIL: %s\n' "${fails[@]}"; exit 1; fi
  j=$(printf '%s; ' "${judged[@]}"); echo "SKIP: not judged: PIN phone, needs a real finger - the unlock from the face (judged: ${j%; })"; exit 0
fi
"$A" logcat -c </dev/null 2>/dev/null
"$A" shell "wm dismiss-keyguard" </dev/null
gone=""
for _ in 1 2 3 4 5 6 7 8; do sleep 0.5; [ "$(lockface)" = 0 ] && { gone=1; break; }; done
# USER_PRESENT is a background broadcast: up to 8 s more for it (the emulator, 12-09: the face left the activity list
# at once, the broadcast was logged ~4 s after the dismiss - after a single read had said "no USER_PRESENT").
[ -n "$gone" ] && log_has "broadcast USER_PRESENT" 8
log=$(unlocklog)
echo "$log" | sed 's/^/  /' | tail -12
echo "after dismiss: focus $(focus) | $(locked)"
if [ -z "$gone" ]; then
  # A secure keyguard pin_locked missed: the PIN pad came up - not a product verdict (never entered).
  case "$(locked)" in *true*) [ ${#fails[@]} -gt 0 ] && { printf 'FAIL: %s\n' "${fails[@]}"; exit 1; }
      echo "SKIP: not judged: the keyguard stayed locked after wm dismiss-keyguard (a PIN pad - never entered), needs a real finger"; exit 0 ;;
    *) fails+=("the keyguard was dismissed but the PowOS lock face stayed up") ;; esac
fi
if ! echo "$log" | grep -q "broadcast USER_PRESENT"; then
  fails+=("no USER_PRESENT reached the face")
  # Why: the keyguard's own account of the dismiss (it unlocked or not), from the same window.
  "$A" logcat -d -s KeyguardViewMediator KeyguardService ActivityTaskManager </dev/null 2>/dev/null | tr -d '\r' |
    grep -iE "dismiss|keyguard|going ?away|occlu|PowosLock" | tail -15 | sed 's/^/  kg: /'
fi
echo "$log" | grep -q "dismiss requested" && fails+=("the face asked a dismiss itself - the check didn't test the outside path")
if [ ${#fails[@]} -gt 0 ]; then printf 'FAIL: %s\n' "${fails[@]}"; exit 1; fi
echo "PASS: the keyguard dismissed from outside the face (as its fingerprint unlock does) took the face with it (USER_PRESENT, face gone)"
