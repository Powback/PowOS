#!/bin/bash
# lanes: emu phone
# needs: kwin home
# linux-win-screen-off.sh: a Linux app opens as a window after KDE's idle "turn off screen" (kwin 0083; 12-24: every X11
# window was unmapped for it, so none became a window of home any more - and those open were lost at the app's next
# restart - until the Plasma desktop was opened). Asks KWin for screen off as PowerDevil does (kscreen-doctor), then
# opens an xterm of its own: PASS when it becomes a web window in 20 s and is mapped. Screen on asked for at the end.
# Never Steam, Wine or a game. Exit 0 PASS, 1 FAIL, 3 not now.
set -uo pipefail
# shellcheck disable=SC2034 # NAME is wwc-lib.sh's (its OUT dir)
NAME=linux-win-screen-off; . "$(dirname "$0")/wwc-lib.sh"
[ -n "$(wwc_ses 'command -v xterm')" ] || { echo "SKIP no xterm in the rootfs yet"; exit 3; }
dpms() { wwc_ses "WAYLAND_DISPLAY=\${WAYLAND_DISPLAY:-wayland-0} QT_QPA_PLATFORM=wayland kscreen-doctor --dpms $1" >/dev/null; }
wwc_extra() { wwc_ses "pkill -f 'xterm -name powos-screen-off'; true" >/dev/null; dpms on; }
new() { comm -13 <(echo "$before" | tr ' ' '\n' | sort) <(wwids "l:" | tr ' ' '\n' | sort) | xargs; }
ww_nogame
wwc_start
before=$(wwids "l:")
dpms off
sleep 2 # KWin's own fade (250 ms) and the unmapping after it
wwc_ses "LANG=C.UTF-8 setsid env -u WAYLAND_DISPLAY xterm -name powos-screen-off -class powos-screen-off -T 'Screen off' -e sleep 300 >/dev/null 2>&1 &" >/dev/null
for _ in $(seq 20); do sleep 1; MINE_W=$(new); [ -n "$MINE_W" ] && break; done
if [ -n "$MINE_W" ]; then say "opened: $MINE_W"; else bad "the X11 window opened after a screen off never became a window of home (20 s)"; fi
state=$(wwc_ses "xwininfo -name 'Screen off' | grep -o 'Is[A-Z][A-Za-z]*'" | tail -1)
[ "$state" = IsViewable ] || bad "KWin has the window ${state:-gone} after a screen off, want IsViewable"
wwc_end "an X11 window opens as a window of home after KDE's idle screen off"
