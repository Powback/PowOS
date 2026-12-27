#!/bin/bash
# lanes: phone
# screen: inner
# needs: home
# linux-fullsize.sh: a Linux app's window (one the user isn't running) made full size: its title bar sits right below
# the phone's status bar, never under it (the user, 12-26: "fix the fullscreen size so that it didn't go over the
# titlebar"), and made small again it is back at its frame. Chrome's (Android, and an app's own full screen) is
# titlebar-autohide.sh; a Steam game opens as its own full-screen task, with no title bar (game-resize.sh's pictures).
# Exit 0 PASS, 1 FAIL, 3 not now.
set -uo pipefail
# shellcheck disable=SC2034  # wwc-lib.sh's
NAME=linux-fullsize; . "$(dirname "$0")/wwc-lib.sh"
wwc_start
app=$(wwc_pick kcalc dolphin kate) || wwc_skip "kcalc, dolphin and kate all run (the user's)"
wwc_open "$app" || wwc_end
# "<full size 0|1> <frame top> <status bar bottom> <title bar top> <x y w h>" in CSS px.
state() { ev "importShim('./ui/webwindows.tsx').then(m=>{const w=m.webWins.value.find(w=>w.id===${WID#w}),e=document.querySelector('.webwindow[data-wwid=\"${WID#w}\"]'),r=Math.round;if(!w||!e)return 'gone';return [w.restore?1:0,r(e.getBoundingClientRect().top),r(parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--inset-top'))||0),r(e.querySelector(':scope > .webwindow-title').getBoundingClientRect().top),[w.x,w.y,w.w,w.h].map(r).join(',')].join(' ')})"; }
toggle() { ev "importShim('./ui/webwindows.tsx').then(m=>(m.toggleMaximise(${WID#w}),'ok'))" >/dev/null; sleep 2; }
was=$(state); say "as it opened: $was"
[ "${was%% *}" = 0 ] || { toggle; was=$(state); say "made small first: $was"; }
toggle; s=$(state); say "full size: $s (full size, window top, status bar bottom, title bar top, frame)"
"$T/shot.sh" "$OUT/full-size.png" >/dev/null 2>&1
read -r max top inset bar _ <<<"$s"
if [ "$max" != 1 ]; then bad "the window isn't full size: $s"
elif [ "${inset:-0}" -le 0 ] || [ "$top" != "$inset" ] || [ "$bar" -lt "$inset" ]; then bad "the window starts at $top, its title bar at $bar, the status bar ends at $inset"; fi
toggle; back=$(state)
[ "${back##* }" = "${was##* }" ] || bad "small again: at ${back##* }, was at ${was##* }"
wwc_end "$app full size: $s"
