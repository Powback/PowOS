#!/bin/bash
# lanes: emu
# search-dock.sh [OUT]: the user's own move with the search widget (shell inbox 12-06, "Cannot read properties of null
# (reading 'item')" at searchwidget.tsx aimSearch; fixed 767f4f80, its ResizeObserver part e23bb963; gate SG1/RO1):
# edit mode -> press the foot's search pill (docksearch.tsx grabPill) -> drag it up onto an empty row of home -> let go.
# PASS: no error the page reports (index.html's boot guard, window.__powosBoot.errors - what reaches ShellErrors and the
# user), no console.error and no window error event (a ResizeObserver loop warning) during the move, and the widget is
# placed: a .home-tile[data-key="panel:search"] with its .search-face on the grid, and the home item there.
# It CHANGES the layout as the user did; the search goes back to the foot after (searchwidget.tsx putBackInBar) - page
# actions (also to start from the foot), so emulator only. Exit 1 + "FAIL:" lines on a failed step, 3 on a real touch /
# not runnable.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd); T=$here/..
OUT=${1:-$HOME/.cache/powos-verify/search-dock-$(date +%m%d-%H%M)}; mkdir -p "$OUT"
L=$HOME/.cache/powos-verify.lock
. "$here/base.sh"  # sh_ and the shared check helpers (tools/phone/verify/base.sh)
irq() { sh_ "awk '/touch-0/{s+=\$2+\$3+\$4+\$5+\$6+\$7+\$8+\$9} END{print s}' /proc/interrupts"; }
home() { sh_ "am start -W -a android.intent.action.MAIN -c android.intent.category.HOME >/dev/null"; }
q() { "$T/cdp.sh" eval home "$1" 2>/dev/null | tail -1 | tr -d '"\\\r'; }
. "$here/window-lock.sh"; window_lock search-dock 120 "${MAX_WAIT:-10800}"
RESTORE=0
restore() {
  [ "$RESTORE" = 1 ] && q '(async()=>{await (await importShim("./ui/searchwidget.tsx")).putBackInBar();return "restored"})()' >/dev/null
  q '(()=>{const w=window.__sdWrap;if(w){console.error=w.ce;removeEventListener("error",w.on,true);delete window.__sdWrap}return 1})()' >/dev/null
}
trap 'restore; sh_ "input keyevent 4"; home; [ "${LOCK_HELD:-0}" = 1 ] || rm -rf "$L"' EXIT
I0=$(irq); FAILS=0
chk() { [ "$(irq)" = "$I0" ] || { echo "STOP: a real touch at $1"; exit 3; }; }
step() { echo "== $*" | tee -a "$OUT/log.txt"; }
fail() { echo "FAIL: $*" | tee -a "$OUT/log.txt"; FAILS=$((FAILS + 1)); }
# An element's centre in device px ("x y").
at() { q "(()=>{const e=document.querySelector('$1');if(!e)return '';const r=e.getBoundingClientRect(),d=devicePixelRatio;return Math.round((r.left+r.width/2)*d)+' '+Math.round((r.top+r.height/2)*d)})()"; }
# The visible page (JS expression, for the probes below).
PG='[...document.querySelectorAll(".page")].find(p=>{const r=p.getBoundingClientRect();return r.left>=-2&&r.left<innerWidth/2})'

s=$(sh_ "dumpsys power | sed -n s/.*mWakefulness=//p | head -1")
[ "$s" = Awake ] || { echo "the screen is $s - not woken (rule); nothing done"; exit 3; }
home; sleep 1.5; chk home
# Home over home (a web window open counts as home in front) opens the switcher (ShellActivity.homePressed, e2e-lib.sh
# RC1): its layer covers the whole page. Back closes it to home; still up after two tries is a FAIL of its own.
up() { [ "$(q '(()=>{const l=document.querySelector(".recents");return !!l&&l.classList.contains("shown")})()')" = true ]; }
for _ in 1 2; do up || break; sh_ "input keyevent 4"; sleep 1.5; done
up && { fail "the switcher stays open over home after Back"; exit 1; }
# Not served yet (the ship service ships origin's tip when it's quiet): nothing touched.
has=$(q '(async()=>(await (await fetch("./ui/grid.tsx")).text()).includes("const lifted = carry.value"))()')
[ "$has" = true ] || { echo "the device doesn't serve the drop fix yet (grid.tsx, 767f4f80) - not run"; exit 3; }

# The user's start: the search is the foot's pill. On the grid already, or docked on this screen -> the foot first.
pre=$(q '(async()=>{const S=await importShim("./state.ts");const W=await importShim("./ui/searchwidget.tsx");const on=S.home.value.items.some(i=>i.key===W.SEARCH_KEY);const p=S.searchPlacement.value;const was=(on?"grid":"foot")+" spot="+(p?p.value:"none");if(p&&p.value!=="bar")p.value="bar";if(on)await W.putBackInBar();return was})()')
echo "before: $pre wide=$(q '!!document.querySelector(".home.wide")')" | tee -a "$OUT/log.txt"
case "$pre" in *"spot=none"*|"") echo "no folded/unfolded home here (got '$pre') - not run"; exit 3 ;; esac
RESTORE=1; sleep 1.5

step "edit mode: a long press on a bare spot of the page"
bare=$(q "(()=>{const pg=$PG;if(!pg)return '';const r=pg.getBoundingClientRect(),d=devicePixelRatio;for(let y=r.bottom-30;y>r.top+40;y-=20)for(let x=r.left+30;x<r.right-30;x+=20){const e=document.elementFromPoint(x,y);if(e&&e.matches('.page, .page-track, .pages'))return Math.round(x*d)+' '+Math.round(y*d)}return ''})()")
[ -n "$bare" ] || { fail "no bare spot to long-press for edit mode"; exit 1; }
set -- $bare; sh_ "input swipe $1 $2 $1 $2 900"; sleep 1.5; chk edit
[ "$(q '!!document.querySelector(".home.editing")')" = true ] || { fail "no edit mode"; exit 1; }
pill=$(at ".home > .bar")
# A free row of the visible page, from home's own model (grid.tsx aimOn: the row a carry lands on is
# round((clientY - top - grab.y - pad) / cellH), grab.y = the pill's half height pressed in its middle, a
# round button's: the carried row's half, docksearch.tsx grabSearch): the
# topmost row no tile takes, whose finger point is clear of the foot (footAimAt would take a drop there). "Y row" in
# device px; on none, what the grid holds. (A probe by elementFromPoint found no empty row in edit mode, 12-09 emulator.)
row=$(q '(async()=>{const S=await importShim("./state.ts"),G=await importShim("./ui/grid.tsx"),K=await importShim("./ui/stacks.tsx");const n=S.pages.value[S.page.value];if(n==null)return "no home page in view (page "+S.page.value+")";const g=G.geometry.value,d=devicePixelRatio,pill=document.querySelector(".home > .bar").getBoundingClientRect();const foot=Math.min(...[".home > .dock:not(.dock-tray)",".home > .edit-sheet",".home > .bar"].map(s=>document.querySelector(s)).filter(Boolean).map(e=>e.getBoundingClientRect().top).filter(t=>t>0));const gy=pill.width>2*pill.height?pill.height/2:g.cellH/2;const taken=K.homeView.value.filter(i=>i.page===n&&i.cell&&i.key!=="panel:search").map(i=>i.resizable?i.cell:{...i.cell,w:1,h:1});for(let r=0;r<g.rows;r++){if(taken.some(c=>c.y<=r&&r<c.y+c.h))continue;const y=g.top+g.pad+r*g.cellH+gy;if(y<foot-40)return Math.round(y*d)+" "+r}return "none free: rows "+g.rows+" top "+Math.round(g.top)+" cellH "+Math.round(g.cellH)+" foot "+Math.round(foot)+" taken "+JSON.stringify(taken)})()')
case "$row" in [0-9]*) ;; *) fail "edit mode: no free row on the page: $row"; exit 1 ;; esac
[ -n "$pill" ] || { fail "edit mode: no foot pill (.home > .bar)"; exit 1; }
echo "drop row: ${row#* } at y ${row%% *}" | tee -a "$OUT/log.txt"; row=${row%% *}
"$T/shot.sh" "$OUT/edit.png" 2>&1 | tee -a "$OUT/log.txt"

# Errors from here on: the boot guard's count, console.error, and the window's error events (a ResizeObserver loop
# warning carries no error object and index.html doesn't report it - counted here, RO1's half of the bug).
q '(()=>{const w={ce:console.error,errs:[],n:(window.__powosBoot&&window.__powosBoot.errors.length)||0};w.on=(e)=>w.errs.push("window: "+(e.message||e.error));console.error=(...a)=>{w.errs.push("console: "+a.map(String).join(" ").slice(0,300));return w.ce.apply(console,a)};addEventListener("error",w.on,true);window.__sdWrap=w;return 1})()' >/dev/null

step "press the search pill and drag it onto home's empty row ($pill -> y $row)"
set -- $pill; x=$1; y0=$2; y1=$row
sh_ "input motionevent DOWN $x $y0"; sleep 0.3
for k in 1 2 3 4 5 6 7 8 9 10; do sh_ "input motionevent MOVE $x $(( y0 + (y1 - y0) * k / 10 ))"; sleep 0.08; done
sleep 0.4
# Mid-drag: what home holds (12-09 emulator: no .search-carried read here, a drop spot drawn, then "PowOS isn't
# responding" - so the carry's key, edit mode and the page's own time are logged too).
mid=$(q '(async()=>{const S=await importShim("./state.ts");const c=S.carry.value;return (document.querySelector(".home.search-carried")?"carried":"not-carried")+" carry="+(c?(c.item?c.item.key:c.app):"none")+" editing="+S.editing.value+" spot="+!!document.querySelector(".drop-spot")})()')
"$T/shot.sh" "$OUT/carrying.png" 2>&1 | tee -a "$OUT/log.txt"
sh_ "input motionevent UP $x $y1"; sleep 2; chk drop
echo "while dragged: ${mid:-no answer from the page}" | tee -a "$OUT/log.txt"
case "$mid" in carried*) ;; *) fail "the pill was not picked up as the search widget mid-drag: ${mid:-no answer}" ;; esac
# The app not answering input (an ANR dialog over home) is the error surface too.
anr=$(sh_ "logcat -d -t 400 2>/dev/null | grep -E 'ANR in com.powos|Input dispatching timed out' | tail -3; dumpsys window 2>/dev/null | grep -m1 -o 'Application Not Responding: com.powos[^ ]*'")
[ -z "$anr" ] || fail "the app stopped answering input on the drag: $anr"

errs=$(q '(()=>{const w=window.__sdWrap;if(!w)return "the error hook is gone (page reloaded?)";const b=((window.__powosBoot&&window.__powosBoot.errors)||[]).slice(w.n).map(e=>"reported: "+e.kind+" "+e.message+" ("+e.file+":"+e.line+")");return [...b,...w.errs].join(" | ")})()')
echo "errors: ${errs:-none}" | tee -a "$OUT/log.txt"
[ -z "$errs" ] || fail "an error on the drop: $errs"
r=$(q '(async()=>{const S=await importShim("./state.ts");const t=document.querySelector(".home-tile[data-key=\"panel:search\"]");const it=S.home.value.items.find(i=>i.key==="panel:search");if(!it)return "no search item on home";if(!t)return "item on home but no tile on the grid";if(!t.querySelector(".search-face"))return "tile without its search face";const r=t.getBoundingClientRect();return "ok cell="+JSON.stringify(it.cell)+" page="+it.page+" "+Math.round(r.width)+"x"+Math.round(r.height)})()')
echo "placed: $r" | tee -a "$OUT/log.txt"
case "$r" in ok*) ;; *) fail "placed: $r" ;; esac
"$T/shot.sh" "$OUT/dropped.png" 2>&1 | tee -a "$OUT/log.txt"

restore; RESTORE=0
trap - EXIT; sh_ "input keyevent 4"; [ "${LOCK_HELD:-0}" = 1 ] || rm -rf "$L"
echo "artefacts: $OUT"
[ "$FAILS" = 0 ] && echo "PASS: search pill dragged onto home: placed on the grid, no error reported or logged" || { echo "FAIL: $FAILS step(s)"; exit 1; }
