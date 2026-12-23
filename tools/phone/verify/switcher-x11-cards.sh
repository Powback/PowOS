#!/bin/bash
# lanes: phone
# needs: kwin home
# switcher-x11-cards.sh: Linux windows no desktop entry names have a real switcher card (board
# linux-wine-windows-show-blank-cards-in-the-switc; the user 12-09 19:46, "these two windows dont rend": Wine's vu.com
# console and its "Activation" dialog were empty grey cards with a blank icon). Two X11 (Xwayland) windows of its own
# shaped like them - an xterm of class "vu.com" titled as Wine's console (black, grey text) and one of class
# "powos-activation" titled "Activation" (Wine's grey, one line) - neither has a .desktop file. The switcher opened
# (KEYCODE_APP_SWITCH) over them: PASS when each card's head shows an icon (kwin 0080's window icon, /_wicon/) and its
# body a picture or that icon - never the blank placeholder; the console's must be its picture (ThumbCache's blank check
# no longer averages dark text away). Shot: $OUT/switcher.png. Never Steam, Wine or a game. Exit 0 PASS, 1 FAIL, 3 not now.
set -uo pipefail
# (-name too: KWin names a window by its instance, and xterm's own has a desktop entry - 12-23, both cards said XTerm.)
# shellcheck disable=SC2034 # NAME is wwc-lib.sh's (its OUT dir)
NAME=switcher-x11-cards; . "$(dirname "$0")/wwc-lib.sh"
CON='Z:\home\powos\Games\VeniceUnleashed\client\vu.com'
ACT='Activation'
[ -n "$(wwc_ses 'command -v xterm')" ] || { echo "SKIP no xterm in the rootfs yet"; exit 3; }
# (A Qt string literal is UTF-16: its zero bytes out first - a plain grep never found it, and this check never ran.)
wwc_ses "tr -d '\\000' < /usr/lib/libkwin.so.6 | grep -aq window-icons && echo yes" | grep -q yes || { echo "SKIP the installed KWin has no window icons (patch 0080, kwin 3.87): queue kwin-install.sh first"; exit 3; }
recents() { CDP_TIMEOUT_S=10 ev '!!document.querySelector(".recents.open")'; }
wwc_extra() {
  [ "$(recents)" = true ] && sh_ "input keyevent KEYCODE_BACK"
  wwc_ses "pkill -f 'xterm -name vu.com'; pkill -f 'xterm -name powos-activation'; true" >/dev/null; }
ww_nogame
wwc_start
before=$(wwids "l:")
wwc_ses "LANG=C.UTF-8 setsid env -u WAYLAND_DISPLAY xterm -name vu.com -class vu.com -T '$CON' -bg black -fg grey -e bash -c 'echo Venice Unleashed client; echo Loading...; sleep 300' >/dev/null 2>&1 &" >/dev/null
wwc_ses "LANG=C.UTF-8 setsid env -u WAYLAND_DISPLAY xterm -name powos-activation -class powos-activation -T '$ACT' -bg '#d4d0c8' -fg black -geometry 60x8 -e bash -c 'echo Please activate your copy; sleep 300' >/dev/null 2>&1 &" >/dev/null
for _ in $(seq 30); do sleep 1; n=$(comm -13 <(echo "$before" | tr ' ' '\n' | sort) <(wwids "l:" | tr ' ' '\n' | sort) | grep -c .); [ "$n" -ge 2 ] && break; done
[ "${n:-0}" -ge 2 ] || bad "the two X11 windows didn't both become web windows in 30 s (new: ${n:-0})"
MINE_W=$(comm -13 <(echo "$before" | tr ' ' '\n' | sort) <(wwids "l:" | tr ' ' '\n' | sort) | xargs)
say "opened: $MINE_W"
sleep 3 # both drew their first frames
sh_ "input keyevent KEYCODE_APP_SWITCH"
for _ in 1 2 3 4 5 6; do sleep 1; [ "$(recents)" = true ] && break; done
[ "$(recents)" = true ] || bad "KEYCODE_APP_SWITCH opened no switcher"
sleep 3 # the cards' pictures loaded
"$T/shot.sh" "$OUT/switcher.png" >/dev/null 2>&1; say "shot: $OUT/switcher.png"
# card <title>: "<head icon ok>|<body: pic|icon|blank>|<icon src>" of the card labelled <title>.
card() {
  ev "(()=>{const t=[...document.querySelectorAll('.recents .task')].find(c=>(c.querySelector('.task-label')||{}).textContent===$(printf '%s' "$1" | python3 -c 'import json,sys;print(json.dumps(sys.stdin.read()))'));if(!t)return 'none';
    const ok=i=>!!i&&i.tagName==='IMG'&&i.complete&&i.naturalWidth>0;const h=t.querySelector('.task-head img.task-icon');const s=t.querySelector('.task-shot');
    const body=ok(s)?'pic':ok(t.querySelector('img.task-ph-icon'))?'icon':'blank';return (ok(h)?'1':'0')+'|'+body+'|'+(h?h.getAttribute('src'):'')})()"
}
say "cards: $(ev "JSON.stringify([...document.querySelectorAll('.recents .task')].map(c=>(c.querySelector('.task-label')||{}).textContent))")"
c=$(card "$CON"); a=$(card "$ACT"); say "console card: $c"; say "activation card: $a"
case $c in 1\|pic\|*) ;; none) bad "no switcher card for the console window" ;; *) bad "console card: $c (want its icon and its picture)" ;; esac
case $a in 1\|pic\|* | 1\|icon\|*) ;; none) bad "no switcher card for the Activation window" ;; *) bad "Activation card: $a (want its icon, and a picture or the icon)" ;; esac
sh_ "grep -E 'Linux card|window-icons' /data/data/com.powos.app/files/window-log.txt | tail -3" | sed 's/^/   log: /'
wwc_end "both X11 windows without a desktop entry have an icon and a picture on their switcher cards"
