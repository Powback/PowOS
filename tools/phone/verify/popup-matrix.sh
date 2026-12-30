#!/bin/bash
# lanes: phone
# screen: inner
# needs: kwin home
# popup-matrix.sh: the sub-windows of a Linux app's web window ANSWER, over Xwayland and Wayland (docs/WEB_WINDOWS.md
# 3.2). ww-popups.sh and ww-popup-x11.sh prove a menu shows; both passed 12-27 while no tap on any menu reached its app.
# Its own app (popup-matrix-probe.py, PySide6) logs what the APP got, and that is what is judged:
#   pick     a tap on a menu's row picks that row (app: "pick Save")
#   outside  a tap on home beside the window closes the menu; with kwin 3.99+ one on the window's own body does too, and is
#            no click for the app (Wayland)
#   minimise the menu closes with its window (it stood open again when the window came back)
#   grow     kwin 3.99+: an override-redirect window mapped at 4x2 px that grows into a menu shows, and takes a tap
#   nested   kwin 3.99+: one tap outside closes a submenu and its menu
#   tooltip  kwin 3.99+: a tap outside a tooltip sends the app no Escape
# Without the phone: tools/emu/linux.sh check popup-matrix. Exit 0 PASS, 1 FAIL, 3 not now.
set -uo pipefail
# shellcheck disable=SC2034  # wwc-lib.sh reads NAME
NAME=popup-matrix; WWC_DEADLINE_S=${WWC_DEADLINE_S:-270}; . "$(dirname "$0")/wwc-lib.sh"
D=/data/powos/root/tmp/powos-pm
wwc_extra() { sh_ "echo quit > $D/cmd; sleep 1; rm -rf $D /data/powos/root/tmp/popup-matrix-probe.py"; }
kw=$(ww_us 'pacman -Q kwin' | tail -1)
new=$(python3 -c "import sys; r=sys.argv[1].split('-')[-1]; print(int(tuple(map(int,r.split('.')))>=(3,99)))" "${kw:-x 0-0}" 2>/dev/null)
wwc_start
"$A" push "$(dirname "$0")/popup-matrix-probe.py" /data/local/tmp/popup-matrix-probe.py >/dev/null 2>&1
sh_ "cp /data/local/tmp/popup-matrix-probe.py /data/powos/root/tmp/ && chmod 644 /data/powos/root/tmp/popup-matrix-probe.py && rm /data/local/tmp/popup-matrix-probe.py"
tap() { sh_ "echo \$(( \$(date +%s) + 3 )) > /data/local/tmp/powos-selfinput; input tap $1 $2"; }
n=0
cmd() { n=$(sh_ "wc -l < $D/log" | tr -dc 0-9); sh_ "echo $1 > $D/c && chmod 666 $D/c && mv $D/c $D/cmd"; sleep "${2:-2}"; }
since() { sh_ "tail -n +$((${n:-0} + 1)) $D/log"; }
# want <what> <regex> <why>: the app's log since the last command has it; never <...>: it hasn't.
want() { local l; l=$(since); if grep -qE "$2" <<<"$l"; then say "ok $1"; else bad "$1: $3 (app log: $(tr '\n' ';' <<<"$l" | cut -c1-200))"; fi; }
never() { local l; l=$(since); if grep -qE "$2" <<<"$l"; then bad "$1: $3 (app log: $(tr '\n' ';' <<<"$l" | cut -c1-200))"; else say "ok $1"; fi; }
# popat <fraction down>: the middle of the last popup at that height, screen px (KWin's "popup P N at X,Y WxH").
popat() { "$A" shell "logcat -d -s PowosPopups:*" 2>/dev/null | tr -d '\r' | grep -oE 'popup [0-9]+ [0-9]+ at [-0-9]+,[-0-9]+ [0-9]+x[0-9]+' | tail -1 |
  python3 -c "import re,sys; x,y,w,h=map(int,re.search(r'at (-?\d+),(-?\d+) (\d+)x(\d+)',sys.stdin.read()).groups()); l,t=map(int,'$BODY'.split()[:2]); print(l+x+w//2, t+y+int(h*$1))"; }
# tappop <fraction down>: a tap there.
tappop() { local x y; read -r x y <<<"$(popat "$1")"; tap "$x" "$y"; }
page_upd() { ev "importShim('./ui/webwindows.tsx').then(m=>{m.update(${W#w},$1);return 'ok'})" >/dev/null; }

run() { local be=$1 before
  before=$(wwids l:)
  wwc_ses "mkdir -p /tmp/powos-pm; rm -f /tmp/powos-pm/*; QT_QPA_PLATFORM=$be setsid python3 /tmp/popup-matrix-probe.py /tmp/powos-pm qt >/tmp/powos-pm/out 2>&1 </dev/null &" >/dev/null
  W=$(wwnew 40 "$before" l:); W=${W%%[[:space:]]*}
  [ -n "$W" ] || { bad "$be: the probe came as no web window in 40 s"; return; }
  MINE_W="$MINE_W $W"; sleep 3; BODY=$(wwbody "$W"); say "$be: $W body $BODY ($kw)"
  local l t r b; read -r l t r b <<<"$BODY"
  cmd menu; tappop 0.18; sleep 1.5; want "$be pick" '^pick Save' "a tap on the menu's Save picked nothing"
  cmd close 1; cmd menu; tap $((r + 60)) $((t + 40)); sleep 1.5; want "$be outside" '^gone menu' "a tap beside the window left the menu open"
  cmd close 1; cmd menu; page_upd '{minimised:true}'; sleep 1.5; want "$be minimise" '^gone menu' "the menu outlived its window's minimise"
  page_upd '{minimised:false}'; sleep 1.5; cmd close 1
  [ "$new" = 1 ] || { say "$kw: the 3.99 cases not run"; return; }
  cmd menu; tappop 0.43; sleep 1.5; want "$be submenu" '^up submenu' "a tap on Recent opened no submenu"
  tap $((r + 60)) $((t + 40)); sleep 2; want "$be nested" '^gone menu' "a tap outside closed the submenu only"
  cmd close 1
  if [ "$be" = wayland ]; then
    cmd menu; tap $((r - 60)) $((b - 60)); sleep 1.5; want "$be body closes" '^gone menu' "a tap on the window left the menu open"
    never "$be click-through" '^click' "the tap that closed the menu clicked the window under it"
  else
    cmd grow 2.5; want "$be grow" '^grown' "the probe's window did not grow"
    tappop 0.36; sleep 1.5; want "$be grow pick" '^pick grow Save' "the grown menu did not show or took no tap"
    cmd close 1; cmd tooltip 1; tap $((r + 60)) $((t + 40)); sleep 1.5; never "$be tooltip" '^key .* 16777216' "a tap outside a tooltip sent the app an Escape"
  fi; }
run xcb
cmd quit 2
run wayland
wwc_end "menus answer taps and close as on a desktop, over Xwayland and Wayland ($kw)"
