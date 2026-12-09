#!/bin/bash
# lanes: phone
# needs: kwin
# kbd-text-x11.sh: the Android keyboard's text arrives as typed whatever the app's keyboard layout (board
# typing-and-in-linux-apps: "@ types \" and æøå can't be typed at all" in Linux windows / BF3). Its own fresh apps
# only, never the user's: a Wayland terminal (Konsole: text-input v3) and an X11 one through Xwayland (xterm: XIM,
# the way Wine takes text), each running `read -n 4` into a file under /tmp. The text "@æøå" is committed as the
# keyboard commits it (UserActionReceiver's "text" extra -> SystemIME.DESKTOP -> KWin AnlandBackend::commitText:
# text-input for Konsole; X11Commit -> powos-ime-bridge -> IBus for xterm, kwin patch 0077). PASS: both files read
# exactly "@æøå". Exit 0 PASS, 1 FAIL, 3 not now / a KWin without 0077 / no xterm yet.
set -uo pipefail
# shellcheck disable=SC2034 # NAME and T0 are wwc-lib.sh's (its OUT dir, touched())
NAME=kbd-text-x11; . "$(dirname "$0")/wwc-lib.sh"
WANT='@æøå'
kw=$(ww_us 'pacman -Q kwin' | tail -1)
case $(wwc_ses 'dbus-send --session --print-reply --dest=org.kde.KWin /org/powos/Keyboard org.freedesktop.DBus.Introspectable.Introspect') in
  *X11Commit*) ;; *) echo "SKIP running KWin ($kw) has no X11Commit (patch 0077 loads with the next session)"; exit 3 ;; esac
# No xterm = the rooted deploy that installs it (12-09 c83dfa35) hasn't reached the phone yet: not judged, stays queued.
[ -n "$(wwc_ses 'command -v xterm')" ] || { echo "SKIP no xterm in the rootfs yet (installed by a rooted deploy from 12-09 on - pending)"; exit 3; }
s=$("$T/idle.sh"); case $s in *screen=Awake*) ;; *) echo "SKIP screen not on ($s)"; exit 3 ;; esac
# shellcheck disable=SC2034
T0=$SECONDS
wwc_extra() { wwc_ses 'pkill -f powos-kbt-; rm -f /tmp/powos-kbt-*.txt; true' >/dev/null; }
# case <name> <command line that runs the reader $R in a fresh terminal window>
case_() { local name=$1 cmd=$2 got f=/tmp/powos-kbt-$1.txt
  wwc_ses "rm -f $f; R='read -r -n 4 -t 40 l; printf %s \"\$l\" > $f'; LANG=C.UTF-8 setsid $cmd >/dev/null 2>&1 &" >/dev/null
  sleep 6 # the window up and focused (a new window takes the keyboard focus)
  sh_ "am broadcast -n com.powos.app/andro.marchy.UserActionReceiver --es text '$WANT'" >/dev/null
  for _ in 1 2 3 4 5 6 7 8 9 10; do sleep 1; got=$(wwc_ses "cat $f 2>/dev/null"); [ -n "$got" ] && break; done
  if [ "$got" = "$WANT" ]; then say "ok $name read '$got'"; else bad "$name read '${got:-nothing}', want '$WANT'"; fi
  wwc_ses "pkill -f powos-kbt-$name; true" >/dev/null; }
case_ wayland 'konsole --separate -p tabtitle=powos-kbt-wayland -e bash -c "$R"'
case_ x11 'env -u WAYLAND_DISPLAY xterm -T powos-kbt-x11 -e bash -c "$R"'
wwc_ses 'tail -n 3 "$XDG_RUNTIME_DIR/powos-ime-bridge.log" 2>/dev/null' | sed 's/^/   bridge: /'
wwc_end "Konsole and xterm read '$WANT' (kwin $kw)"
