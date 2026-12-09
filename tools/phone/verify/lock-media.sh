#!/bin/bash
# lanes: phone
# lock-media.sh (board lock-screen-media-controls-when-something-is-pla + lock-screen-camera-flashlight-shortcuts; the
# user 11-25: "we are missing basic features such as a media control on the lockscreen if media is playing", "lock
# screen camera button or whatever?"). In a free window (window-lock.sh), on the device as the user would:
#   1. nothing of the user's may be playing (any active session PLAYING: SKIP - never touch their music);
#   2. the check's own player (tools/emu/testwin `build.sh player`, dev.powos.testplayer: a near-silent looped tone in
#      a foreground media service with an active MediaSession), installed for the run and uninstalled at its end; its
#      session must reach PLAYING. (12-03: a WAV opened through MediaStore went to YouTube Music's preview activity,
#      which never published a session - "SKIP: no player played the tone" judged nothing. Same player on phone + emu.)
#   3. the screen off and on: the PowOS lock face (PowosLockActivity) must show the media card with the tone's title;
#   4. play/pause on the card (an input tap at the card's button, the rect read over read-only CDP): the session must go
#      PAUSED, then PLAYING again - with the phone still locked;
#   5. the torch shortcut held (a long press): the face shows it on, held again: off;
#   6. the camera shortcut held: a camera activity in front over the lock (keyguard still locked), Back to the face;
#   7. stock's double-press power for the camera, over the face (informational: SystemUI's own gesture, never failed on);
#   8. the player stopped and uninstalled, the face swiped up (it has no PIN; never enter a credential).
# Screens go to $OUT (lock face with the card, torch on). FAIL on the card or controls; exit 5 with a SKIP line naming
# the stage when the check's own player didn't build, install or play (the check broken, never a product FAIL).
set -u
cd "$(dirname "$0")/../../.." || exit 1
A=tools/phone/adb.sh
OUT=${OUT:-$HOME/.cache/powos-verify-queue/lock-media-$(date +%Y%m%d-%H%M%S)}
mkdir -p "$OUT"
. tools/phone/verify/window-lock.sh
window_lock lock-media 60 || exit 3
PKG=dev.powos.testplayer
SVC=$PKG/dev.powos.testplayer.PlayerService

# The MediaSession records: "pkg state" per active session (dumpsys media_session).
sessions() {
  "$A" shell dumpsys media_session </dev/null 2>/dev/null | python3 -c '
import re, sys
pkg = None
for line in sys.stdin:
    m = re.search(r"\bpackage=(\S+)", line)
    if m: pkg = m.group(1)
    s = re.search(r"state=PlaybackState \{state=(\w+)", line)
    if s and pkg: print(pkg, s.group(1)); pkg = None
'
}
state_of() { sessions | awk -v p="$1" '$1 == p { print $2; exit }'; }
# focus: the resumed activities on every display (window-lock.sh resumed_activities): the first mCurrentFocus named a
# second display's window (ConnectedPcPresentation, 12-01) while the face was up on the phone's screen.
focus() { resumed_activities; }
locked() { "$A" shell "dumpsys window policy" </dev/null 2>/dev/null | tr -d '\r' | grep -m1 -E 'isKeyguardShowing|showing='; }
# The lock page's state (read-only CDP): the card, its play button's centre and the corners', in device px.
face() {
  tools/phone/cdp.sh eval lock 'JSON.stringify((()=>{const d=devicePixelRatio,c=(e)=>{if(!e)return null;const b=e.getBoundingClientRect();return [Math.round((b.left+b.width/2)*d),Math.round((b.top+b.height/2)*d)]};const card=document.querySelector(".lock-media-slide .cc-media"),root=document.querySelector(".lock");return {root:!!root&&root.getBoundingClientRect().height>0&&document.visibilityState==="visible",card:!!card,title:card?.querySelector(".cc-label")?.textContent??null,play:card?.querySelector(".cc-play")?.getAttribute("aria-label")??null,playAt:c(card?.querySelector(".cc-play")),torchAt:c(document.querySelector(".lock-shortcut[data-shortcut=torch]")),torchOn:document.querySelector(".lock-shortcut[data-shortcut=torch]")?.classList.contains("on")??null,cameraAt:c(document.querySelector(".lock-shortcut[data-shortcut=camera]"))}})())' 2>/dev/null | tail -1 |
    python3 -c 'import json,sys; s=sys.stdin.read().strip(); v=json.loads(s) if s else {}; v=json.loads(v) if isinstance(v,str) else v; print(json.dumps(v))' 2>/dev/null
}
field() { python3 -c 'import json,sys; v=json.loads(sys.argv[1]).get(sys.argv[2]); print(" ".join(map(str,v)) if isinstance(v,list) else v)' "$1" "$2" 2>/dev/null; }
# anr: an "isn't responding" dialog's window, if one is up (it covers whatever the check reads).
anr() { "$A" shell 'dumpsys window windows' </dev/null 2>/dev/null | tr -d '\r' | grep -m1 -oE 'Application Not Responding: [^ }]*'; }
shot() { "$A" shell "screencap -p /data/local/tmp/lm.png" </dev/null && "$A" pull /data/local/tmp/lm.png "$OUT/$1.png" >/dev/null 2>&1; }
hold() { "$A" shell "echo \$(( \$(date +%s) + 3 )) > /data/local/tmp/powos-selfinput; input swipe $1 $2 $1 $2 750" </dev/null; sleep 1.2; }
tap() { "$A" shell "echo \$(( \$(date +%s) + 3 )) > /data/local/tmp/powos-selfinput; input tap $1 $2" </dev/null; sleep 1.5; }

read -r W H < <("$A" shell wm size </dev/null | grep -o '[0-9]*x[0-9]*' | tail -1 | tr x ' ')
before=$(sessions)
echo "sessions before: ${before:-none}"
if echo "$before" | grep -q ' PLAYING'; then echo "SKIP: something of the user's is playing - not touched"; exit 0; fi

fails=()
player=""
installed=""
cleanup() {
  # Only our own player: never a media-button dispatch, which reaches whatever session holds the buttons.
  [ -n "$installed" ] && "$A" shell "am stopservice -n $SVC; sleep 0.5; pm uninstall $PKG" </dev/null >/dev/null 2>&1
  # The face swiped up (no PIN on this phone; a PIN pad that comes up is left alone).
  case "$(focus)" in *PowosLock*) "$A" shell "input swipe $((W / 2)) $((H * 85 / 100)) $((W / 2)) $((H * 25 / 100)) 250" </dev/null; sleep 1.5 ;; esac
}
trap cleanup EXIT

# The emulator lane runs with its keyguard off (emu.sh settings_like_phone: locksettings set-disabled true), and a face
# over an unlocked screen goes by itself (PowosLockActivity.onResume) - the 12-09 trial read a face that was never up.
# For this run a swipe keyguard, as on the phone (no PIN); off again at the end.
if [ "${POWOS_DEVICE:-phone}" = emu ]; then
  "$A" shell 'locksettings set-disabled false' </dev/null >/dev/null 2>&1
  emu_cleanup() { "$A" shell 'locksettings set-disabled true; wm dismiss-keyguard' </dev/null >/dev/null 2>&1; }
  trap 'cleanup; emu_cleanup' EXIT
fi

# 2. The check's own player (tools/emu/testwin/build.sh player): installed, notifications granted (its MediaStyle
# notification), its foreground media service started from the shell.
apk=$(tools/emu/testwin/build.sh player) || { echo "SKIP: the test player didn't build (tools/emu/testwin/build.sh player)"; exit 5; }
"$A" install -r "$apk" </dev/null >/dev/null 2>&1 || { echo "SKIP: the test player didn't install ($apk)"; exit 5; }
installed=1
"$A" shell "pm grant $PKG android.permission.POST_NOTIFICATIONS" </dev/null >/dev/null 2>&1
started=$("$A" shell "am start-foreground-service -n $SVC" </dev/null 2>&1 | tr -d '\r')
for _ in 1 2 3 4 5 6 7 8; do sleep 1; [ "$(state_of "$PKG")" = PLAYING ] && { player=$PKG; break; }; done
if [ -z "$player" ]; then
  echo "SKIP: the check's own player ($PKG) never reached PLAYING (am: ${started:-nothing}; sessions: $(sessions | tr '\n' ';')) - the check is broken, the lock face not judged"
  exit 5
fi
echo "player: $player (PLAYING)"

# 3. Locked: the face with the card.
# Up to 8 s for the face (without root it comes as a full-screen intent a moment later, LockFace.kt FSI_AFTER_MS).
"$A" shell "echo \$(( \$(date +%s) + 12 )) > /data/local/tmp/powos-selfinput; input keyevent KEYCODE_SLEEP; sleep 2; input keyevent KEYCODE_WAKEUP" </dev/null
up=""; wait_lockface 8 && up=1
echo "focus: $(focus) | $(locked)"
if [ -z "$up" ]; then
  case "$(locked)" in
    *true*) echo "FAIL: the keyguard is locked but the PowOS lock face isn't resumed 8 s after the screen went off and on ($(focus))"; exit 1 ;;
    *) echo "SKIP: the screen off and on didn't lock the phone (a lock delay / no lock screen) - the face can't come up ($(locked))"; exit 0 ;;
  esac
fi
# Only a face that is really up is judged: the keyguard locked under it, its page drawn and visible, nothing (an ANR
# dialog, a setup step) over it. Otherwise "not judged" (rc 5), never a FAIL read off an empty page (12-09 emu trial).
lk=$(locked)
case "$lk" in *true*) ;; *) echo "SKIP: not judged: the face resumed but the keyguard isn't showing under it ($lk; front: $(focus))"; exit 5 ;; esac
# Up to 8 s for the page: its root drawn, then the media card (the session reaches the page a moment after the face).
f=""; for _ in $(seq 8); do
  f=$(face); [ "$(field "$f" root)" = True ] && [ "$(field "$f" card)" = True ] && break; sleep 1; done
echo "face: $f"
shot face-playing
if [ "$(field "$f" root)" != True ] || [ -n "$(anr)" ]; then
  w=$(anr)
  echo "SKIP: not judged: lock face not up (front: $(focus)${w:+; $w over it}; page: ${f:-no answer}) - shot $OUT/face-playing.png"
  exit 5
fi
[ "$(field "$f" card)" = True ] || fails+=("no media card on the lock face while $player plays")
[ "$(field "$f" play)" = pause ] || fails+=("the card's button says '$(field "$f" play)', not pause, while it plays")

# 4. Play/pause from the face, still locked.
if [ "$(field "$f" card)" = True ]; then
  # shellcheck disable=SC2046  # playAt is "x y": split on purpose into tap's two args
  tap $(field "$f" playAt); s=$(state_of "$player"); echo "after pause tap: $s"
  [ "$s" = PAUSED ] || fails+=("a tap on pause left the session $s")
  # shellcheck disable=SC2046  # playAt is "x y": split on purpose into tap's two args
  tap $(field "$f" playAt); s=$(state_of "$player"); echo "after play tap: $s"
  [ "$s" = PLAYING ] || fails+=("a tap on play left the session $s")
  case "$(focus)" in *PowosLock*) ;; *) fails+=("play/pause left the lock face ($(focus))") ;; esac
fi

# 5. The torch: held on, held off.
f=$(face); at=$(field "$f" torchAt)
if [ -n "$at" ] && [ "$at" != None ]; then
  hold $at; f2=$(face); echo "torch held: $(field "$f2" torchOn)"; shot face-torch
  [ "$(field "$f2" torchOn)" = True ] || fails+=("holding the torch shortcut didn't show it on")
  hold $at; f2=$(face); echo "torch held again: $(field "$f2" torchOn)"
  [ "$(field "$f2" torchOn)" = False ] || fails+=("holding the torch again didn't turn it off")
else
  fails+=("no torch shortcut on the face (the APK without lock.shortcuts?)")
fi

# 6. The camera over the lock, then Back to the face.
at=$(field "$f" cameraAt)
if [ -n "$at" ] && [ "$at" != None ]; then
  hold $at; sleep 1.5; fc=$(focus); lk=$(locked); echo "camera held: $fc | $lk"; shot camera
  case "$fc" in *[Cc]amera*) ;; *) fails+=("holding the camera shortcut didn't bring a camera in front ($fc)") ;; esac
  case "$lk" in *true*) ;; *) fails+=("the camera opened but the phone isn't locked under it ($lk)") ;; esac
  "$A" shell input keyevent KEYCODE_BACK </dev/null; sleep 2
  case "$(focus)" in *PowosLock*) ;; *) fails+=("Back from the camera didn't return to the lock face ($(focus))") ;; esac
else
  fails+=("no camera shortcut on the face")
fi

# 7. Stock's double-press power: informational.
"$A" shell "echo \$(( \$(date +%s) + 8 )) > /data/local/tmp/powos-selfinput; input keyevent KEYCODE_POWER KEYCODE_POWER" </dev/null; sleep 2.5
fc=$(focus); echo "double-press power: $fc"
case "$fc" in *[Cc]amera*) echo "INFO: double-press power opens the camera over the face"; "$A" shell input keyevent KEYCODE_BACK </dev/null; sleep 1.5 ;;
  *) echo "INFO: double-press power didn't bring the camera (gesture off in settings, or injected keys don't count)"
     "$A" shell "echo \$(( \$(date +%s) + 8 )) > /data/local/tmp/powos-selfinput; input keyevent KEYCODE_WAKEUP" </dev/null; sleep 1 ;;
esac

if [ ${#fails[@]} -gt 0 ]; then printf 'FAIL: %s\n' "${fails[@]}"; echo "shots: $OUT"; exit 1; fi
echo "PASS: media card on the lock face for $player, play/pause from it while locked (PAUSED, PLAYING), torch on/off by hold, camera over the lock and Back; shots $OUT"
