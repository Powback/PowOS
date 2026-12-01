#!/bin/bash
# lanes: phone
# notif-snooze.sh (Mac side; board snooze-a-notification, 31f14cfb/93f551d1): Snooze from the shade, done as the user
# does it. A test notification is posted as the SHELL user (plain `adb shell cmd notification post`, package
# com.android.shell - as root it lists nothing, 2f7e6f20), the notifications shade pulled down (a real swipe from the
# status bar's left half), its card long-pressed (real input) -> the Snooze choices (15 min, 1 h, 2 h, Tomorrow); a real
# tap on "15 min" -> the card leaves the shade, the host's list (notifications.list) no longer has it, and Android
# holds it as snoozed (dumpsys notification's snoozed section names its tag). Cleanup on any exit: the test
# notification unsnoozed (`cmd notification unsnooze <key>`) and dismissed through the host (notifications.dismiss,
# only keys of com.android.shell with this tag), the shade put away.
# Exit 0 PASS, 1 FAIL, 3 not now / a real touch, 5 SKIP (can't run).
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd); T=$here/..; A="$T/adb.sh"
OUT=${OUT:-$HOME/.cache/powos-verify/notif-snooze-$(date +%m%d-%H%M)}; mkdir -p "$OUT"
. "$here/base.sh"
. "$here/window-lock.sh"
window_lock notif-snooze 120
export CDP_TIMEOUT_S=${CDP_TIMEOUT_S:-20}
q() { "$T/cdp.sh" eval shade "$1" 2>/dev/null | tail -1 | tr -d '"\\\r'; }
log() { echo "$*" | tee -a "$OUT/log.txt"; }
NF=0; bad() { log "FAIL: $*"; NF=$((NF + 1)); }
PB='((m,a)=>new Promise((ok,no)=>{const h=window.__powosHost,P=window.PowosHost;if(!h||!P||!P.postMessage)return no("no bridge");const r=h.resolve,j=h.reject,id=951000+Math.floor(Math.random()*9000);const done=f=>v=>{h.resolve=r;h.reject=j;f(v)};h.resolve=(i,v)=>i===id?done(ok)(v):r(i,v);h.reject=(i,x)=>i===id?done(no)(x):j(i,x);setTimeout(()=>done(no)("no answer"),8000);P.postMessage(JSON.stringify([id,m,JSON.stringify(a)]))}))'
TAG=powos-snooze-check TEXT="snooze check $(date +%H%M%S)"
# This check's notification's keys in the host's list ("0|com.android.shell|<id>|$TAG|2000"), one per line.
KEYS="$PB"'("notifications.list",[]).then(l=>(l.items||[]).map(n=>String(n.key)).filter(k=>{const p=k.split("|");return p[1]==="com.android.shell"&&p[3]==="'"$TAG"'"}).join(" "),e=>"err "+e)'
snoozed() { sh_ "dumpsys notification" | awk '/[Ss]noozed/{f=1} f' | grep -c -- "$TAG"; }
KEY=""
cleanup() {
  [ -n "$KEY" ] && "$A" shell "cmd notification unsnooze '$KEY'" >/dev/null 2>&1
  sleep 1
  local k; for k in $(q "$KEYS"); do q "$PB(\"notifications.dismiss\",[\"$k\"]).then(()=>\"ok\",e=>\"err\")" >/dev/null; done
  log "cleanup: left listed: '$(q "$KEYS")', snoozed lines: $(snoozed)"
  sh_ "cmd statusbar collapse; input keyevent 4; am start -a android.intent.action.MAIN -c android.intent.category.HOME >/dev/null"
  [ "${LOCK_HELD:-0}" = 1 ] || rm -rf "$HOME/.cache/powos-verify.lock"
}
trap cleanup EXIT
T0=$SECONDS
touched() { local i; i=$("$T/idle.sh" | sed -nE 's/.*idle=([0-9]+).*/\1/p'); [ -n "$i" ] && [ "$i" -lt $((SECONDS - T0)) ]; }
chk() { touched && { log "STOP: a real touch at $1 - not judged"; sh_ "input motionevent CANCEL 1 1" >/dev/null; exit 3; }; return 0; }

o=$("$T/home-front.sh"); rc=$?; log "$o"; [ $rc = 0 ] || { echo "SKIP: not now - $o"; exit 3; }
case $(q "$PB('notifications.list',[]).then(l=>String(l.snooze),()=>'err')") in
  true) ;; *) echo "SKIP: this APK's notifications.list has no snooze (an older host) - nothing to judge"; exit 5 ;; esac

po=$("$A" shell "cmd notification post -t 'Snooze check' $TAG '$TEXT'" 2>&1 | tr -d '\r'); log "post (shell uid): $po"
for _ in 1 2 3 4 5 6; do KEY=$(q "$KEYS"); [ -n "$KEY" ] && [ "${KEY#err}" = "$KEY" ] && break; KEY=""; sleep 1; done
[ -n "$KEY" ] || { bad "the test notification wasn't listed within 6 s of its post ('$po')"; echo "FAIL: notif-snooze: no test notification"; exit 1; }
KEY=${KEY%% *}; log "key: $KEY"

read -r W H < <(sh_ "wm size" | sed -nE 's/.*: ([0-9]+)x([0-9]+).*/\1 \2/p' | tail -1)
W=${W:-1116}; H=${H:-2484}
sh_ "cmd statusbar collapse" >/dev/null; sleep 0.3
swipe $((W * 250 / 1000)) 8 $((W * 250 / 1000)) $((H * 600 / 1000)) 350; sleep 1.5; chk pull
CARD='(()=>{const c=[...document.querySelectorAll(".notif-panel.shown .notif.tile")].find(e=>(e.textContent||"").includes("'"$TEXT"'"));if(!c)return "";c.scrollIntoView({block:"center"});const r=c.getBoundingClientRect(),d=devicePixelRatio;return Math.round((r.left+Math.min(60,r.width/4))*d)+" "+Math.round((r.top+Math.min(30,r.height/3))*d)})()'
p=""; for _ in 1 2 3 4 5; do p=$(q "$CARD"); [ -n "$p" ] && break; sleep 0.6; done
"$T/shot.sh" "$OUT/1-shade.png" >/dev/null 2>&1
[ -n "$p" ] || { bad "no card for the test notification in the open shade"; echo "FAIL: notif-snooze: $NF step(s) - $OUT"; exit 1; }
log "card at $p: long press"
set -- $p; sh_ "input swipe $1 $2 $1 $2 750" >/dev/null; sleep 0.8; chk press
MENU='(()=>{const c=[...document.querySelectorAll(".notif-panel.shown .notif.tile")].find(e=>(e.textContent||"").includes("'"$TEXT"'"));if(!c)return "NOCARD";const b=[...c.querySelectorAll(".notif-snooze button[role=menuitem]")];if(!b.length)return "NOMENU";const f=b.find(x=>x.textContent.trim()==="15 min");const r=f.getBoundingClientRect(),d=devicePixelRatio;return b.map(x=>x.textContent.trim()).join("|")+" "+Math.round((r.left+r.width/2)*d)+" "+Math.round((r.top+r.height/2)*d)})()'
m=$(q "$MENU"); log "menu: $m"
"$T/shot.sh" "$OUT/2-menu.png" >/dev/null 2>&1
case $m in "15 min|1 h|2 h|Tomorrow "*) ;; *) bad "a long press on the card didn't open the four Snooze choices ($m)"; echo "FAIL: notif-snooze: $NF step(s) - $OUT"; exit 1 ;; esac
set -- $m; log "tap 15 min at $2,$3"; tap "$2" "$3"; sleep 0.3; chk tap
gone=$(q "(()=>String(![...document.querySelectorAll('.notif-panel.shown .notif.tile')].some(e=>(e.textContent||'').includes('$TEXT'))))()")
[ "$gone" = true ] || bad "the card is still in the shade right after '15 min' (not taken out at once)"
sleep 3
left=$(q "$KEYS"); n=$(snoozed); log "after: listed '$left', snoozed lines naming $TAG: $n"
"$T/shot.sh" "$OUT/3-after.png" >/dev/null 2>&1
[ -z "$left" ] || bad "the host still lists it after the snooze ($left)"
[ "${n:-0}" -ge 1 ] 2>/dev/null || bad "Android holds no snoozed notification with tag $TAG (dumpsys notification)"
sh_ "dumpsys notification" | awk '/[Ss]noozed/{f=1} f' | grep -m3 -- "$TAG" | cut -c1-200 | while IFS= read -r l; do log "snoozed: $l"; done
[ "$NF" = 0 ] && { echo "PASS: notif-snooze: long press on the card -> 15 min / 1 h / 2 h / Tomorrow; 15 min took it out of the shade and the list, Android holds it snoozed (cleaned up)"; exit 0; }
touched && { echo "SKIP: a real touch during the run - not judged"; exit 3; }
echo "FAIL: notif-snooze: $NF step(s) - $OUT"; exit 1
