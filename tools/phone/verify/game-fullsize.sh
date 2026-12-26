#!/bin/bash
# lanes: phone
# screen: inner
# needs: home
# game-fullsize.sh [appid]: a Steam game opened from home (default Broforce 274190), its window made full size: its
# title bar sits right below the phone's status bar, never under it (the user, 12-26: "fix the fullscreen size so that
# it didn't go over the titlebar"); a game that hides the status bar itself has the whole screen instead. Queue it with
# --budget 480. The game is closed after (bf-stop.sh); not run while the user plays one.
# Exit 0 PASS, 1 FAIL, 3 not now.
set -uo pipefail
APP=${1:-274190}; case $APP in ""|*[!0-9]*) echo "usage: game-fullsize.sh [appid]"; exit 2 ;; esac
NAME=game-fullsize WWC_DEADLINE_S=${WWC_DEADLINE_S:-400}; . "$(dirname "$0")/wwc-lib.sh"
ww_nogame
STARTED=0
wwc_extra() { [ "$STARTED" = 1 ] && say "closing the game: $(ww_us "$(printf 'export APP=%s\n' "$APP"; cat "$T/verify/bf-stop.sh")" | tail -1)"; STARTED=0; }
wwc_start
page() { ev "importShim('./$1').then(m=>{$2}).catch(e=>'ERR '+e)"; }
name=$(ww_us "sed -nE 's/^[[:space:]]*\"name\"[[:space:]]*\"(.*)\"/\\1/p' ~/.local/share/Steam/steamapps/appmanifest_$APP.acf" | head -1)
[ -n "$name" ] || wwc_skip "game $APP isn't installed"
key=$(page state.ts "return m.apps.value.find(a=>a.label==='$name'&&a.key.startsWith('l:'))?.key||''")
[ -n "$key" ] || { bad "home has no app called $name"; wwc_end; }
STARTED=1; WID=$(ww_open "$key" 240) || { bad "open $name ($key): $WID"; wwc_end; }
MINE_W=$WID; say "$name ($key) is $WID"
sleep 20   # past the game's splash: it sets its own full screen by then
# "<full size> <immersive> <own frame> <frame top> <status bar bottom> <title bar top|->" in CSS px.
state() { page ui/webwindows.tsx "const w=m.webWins.value.find(w=>w.id===${WID#w}),e=document.querySelector('.webwindow[data-wwid=\"${WID#w}\"]');if(!w||!e)return 'gone';const b=e.querySelector(':scope > .webwindow-title'),r=x=>Math.round(x);return [w.restore?1:0,w.immersive?1:0,w.ownFrame?1:0,r(e.getBoundingClientRect().top),r(parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--inset-top'))||0),b?r(b.getBoundingClientRect().top):'-'].join(' ')"; }
say "as it opened: $(state)"
page ui/webwindows.tsx "const w=m.webWins.value.find(w=>w.id===${WID#w});if(w&&!w.restore)m.toggleMaximise(w.id);return 'ok'" >/dev/null
sleep 4; s=$(state); say "full size: $s (full size, immersive, own frame, window top, status bar bottom, title bar top)"
"$T/shot.sh" "$OUT/full-size.png" >/dev/null 2>&1
read -r max imm own top inset _ <<<"$s"
if [ "$max" != 1 ]; then bad "the window isn't full size: $s"
elif [ "$imm" = 1 ] && [ "$own" = 0 ]; then [ "$top" = 0 ] || bad "the game has the whole screen but starts at $top"
elif [ "${inset:-0}" -le 0 ] || [ "$top" != "$inset" ]; then bad "the window starts at $top, the status bar ends at $inset"; fi
wwc_end "$name full size: $s"
