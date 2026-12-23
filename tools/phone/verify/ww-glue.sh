#!/bin/bash
# lanes: phone
# screen: inner
# tools/phone/verify/ww-glue.sh: N1 of docs/WEB_WINDOWS.md "Native-glued windows" on the phone - a web window stays glued
# to its page through page switches (the user, 11-07: "the pages should have the windows absolutely glued to them ...
# page switching etc works instantly and 100% natively no race condition in updating window positions"), and a resize
# drops no frames. Needs home unfolded and the user idle 2+ min. With no web window on home's page it opens one itself
# (WW_GLUE_APPS, default Kate then Dolphin: the first the user isn't running, through home's launch path - apps.launch),
# measures on it, and closes it after (its window, and the app when it wasn't running before); never one of the user's.
#
#   ww-glue.sh --dry-run  read-only: what the run would open / measure / close now (no input, nothing opened)
#   ww-glue.sh            two page swipes (there and back) on an empty spot of the page, the slide to PowOS AI's page and
#                         back (N1b: from home's first page a swipe right), then an edge drag of the window
#   ww-glue.sh --read     read-only: the counts so far (no input)
#
# PASS needs, over the swipes:
#   page   every "ww glue: N frames, M off-thread" line (PowosShell, one per motion, ui/webwindows.tsx glueEnd) has M = 0
#          and at least one has N >= 10: no frame of the slide moved the window by a compositor-run animation (each
#          such frame = the app's layer a frame's travel behind its page)
#   host   FrameSync's page-frame lag over the swipes ("pf=a/b/c/d" in the host's "w.f" log, the difference before ->
#          after): reported as the share applied on the draw that shows its page frame (pf0); informative
#   resize gfxinfo over the edge drag: janky frames <= 5 % (Android's own frame stats for home's window - its own
#          "Window:" block, both ways summed); each way's late frames split by stage (gfx-stages.py), framestats saved
# Steam (informative): KWin's "also draws override-redirect" lines (0062) - its menus drawn into its window.
# raf    (informative) home's rAF frame times over the swipes: p50/p95/max dt and missed vsyncs (dt > 1.5 periods).
# N2 (frame-ahead prediction) was removed 12-09 after this check's 11-10 A/B (docs/WEB_WINDOWS.md N2): no knob left.
set -uo pipefail
T=$(cd "$(dirname "$0")/.." && pwd)
. "$T/verify/ww-lib.sh"
ww_nogame
# KWin's log length at the start: the Steam lines below are this run's only. 11-10 (jobs 034944, 025644): "window task
# 38 also draws override-redirect ... ww-popup-probe.py popup" read as a probe popup left drawn - it was `tail -3` of
# the whole log, ww-popup-x11's 06:28 run (that probe had quit; its menu was gone).
HYL0=$(printf '%s\n' 'wc -l < /run/powos-app/hyprland.log' > "${TMPDIR:-/tmp}/wwg-hy.$$"; "$T/root.sh" "${TMPDIR:-/tmp}/wwg-hy.$$" 2>/dev/null | tr -dc 0-9; rm -f "${TMPDIR:-/tmp}/wwg-hy.$$")
adb="$T/adb.sh"
PKG=com.powos.app
fail=0
say() { echo "$*"; }
bad() { echo "FAIL $*"; fail=1; }

pf() { "$adb" shell 'logcat -d -s PowosWebWindows:I' | grep -oE "pf=[0-9]+/[0-9]+/[0-9]+/[0-9]+" | tail -1 | cut -d= -f2; }
since=$("$adb" shell 'date +%m-%d\ %H:%M:%S.000' | tr -d '\r')
pf0=$(pf)

# setup_window: a web window on home's page - the one shown, else one this opens (OPENED, closed on exit).
OPENED="" OPENED_PROC=""   # only an app that wasn't running is ever opened (ww_running), so its process is ours
closeup() { [ -n "$OPENED" ] || return 0
  ww_close "$OPENED"; sleep 1.5
  ww_us "pkill -x '$OPENED_PROC'; true" >/dev/null   # the app this started: its process too
  say "closed $OPENED ($OPENED_PROC): this check opened it"; OPENED=""; }
trap "closeup; ww_pad_back" EXIT
setup_window() { local a key why
  rects=$(ev "$WWRECTS")
  [ -n "$rects" ] && [ "$rects" != null ] && { say "a web window on home's page already: $rects"; return 0; }
  ww_ready || { echo "SKIP home has no web windows here (folded, off): nothing to open one on"; exit 3; }
  for a in ${WW_GLUE_APPS:-kate dolphin}; do
    if ww_running "$a"; then say "$a: the user's $a runs - not opened over it"; continue; fi
    key=l:org.kde.$a
    if [ "${DRY:-0}" = 1 ]; then say "dry-run: would open $a ($key) via apps.launch, measure on it, close it after"; return 0; fi
    say "no web window on home's page: opening $a ($key) through home's launch path"
    OPENED_PROC=$a; if why=$(ww_open "$key" 45); then OPENED=$why; sleep 2; else echo "FAIL setup: $why"; exit 1; fi
    rects=$(ev "$WWRECTS")
    [ -n "$rects" ] && [ "$rects" != null ] || { echo "FAIL setup: $a opened as $OPENED but shows on no page on screen"; exit 1; }
    say "opened $OPENED ($a) at $rects"; return 0
  done
  echo "SKIP every candidate app (${WW_GLUE_APPS:-kate dolphin}) is the user's, running now: not opened over"; exit 3; }

if [ "${1:-}" = --dry-run ]; then
  DRY=1; read -r screen < <("$T/idle.sh"); say "phone: $screen"
  setup_window; say "dry-run: then 4 page swipes from an empty spot, an edge drag of the top window, the counts; nothing done"
  exit 0
fi
if [ "${1:-}" != --read ]; then
  "$T/idle.sh" --wait 120 1800 >/dev/null || { echo "SKIP phone busy (not idle 2 min within 30 min)"; exit 3; }
  read -r screen < <("$T/idle.sh")
  case "$screen" in *screen=Awake*) ;; *) echo "SKIP screen not on ($screen)"; exit 3 ;; esac
  setup_window
  ww_pad_away
  # An empty spot of the page, device px (as the gate's homeGesturesScene finds one): never a window, tile or bar.
  at=$(ev "(()=>{const d=devicePixelRatio;for(let y=innerHeight*0.3;y<=innerHeight*0.7;y+=12)for(let x=innerWidth*0.9;x>=innerWidth*0.55;x-=12){const e=document.elementFromPoint(x,y);if(e&&e.closest('.page-track')&&!e.closest('.webwindow,.tile,.home-tile,.app,.panel,.widget,.island,button,a,input,textarea,.bar,.dock,[data-key]'))return Math.round(x*d)+' '+Math.round(y*d)}return ''})()")
  [ -n "$at" ] || { echo "SKIP no empty spot on home's page to swipe from"; exit 3; }
  read -r x y <<<"$at"
  say "swipe from $x,$y (windows at $rects)"
  # Home's rAF times over the swipes (informative): the page's own frame pacing.
  ev "(()=>{const s=window.__wwDt=[];let l=0;window.__wwDtStop=false;const f=t=>{if(l)s.push(t-l);l=t;if(!window.__wwDtStop&&s.length<4000)requestAnimationFrame(f)};requestAnimationFrame(f);return 'ok'})()" >/dev/null
  "$adb" shell "input swipe $x $y $((x - 900)) $y 220"
  sleep 1.5
  "$adb" shell "input swipe $((x - 900)) $y $x $y 220"
  sleep 1.5
  # N1b: on home's first page now, the same swipe right is the slide to PowOS AI's page; then back.
  "$adb" shell "input swipe $((x - 900)) $y $x $y 220"
  sleep 1.5
  "$adb" shell "input swipe $x $y $((x - 900)) $y 220"
  sleep 1.5
  raf=$(ev "(()=>{window.__wwDtStop=true;const s=[...(window.__wwDt||[])].sort((a,b)=>a-b);if(s.length<10)return 'too few frames ('+s.length+')';const q=p=>s[Math.min(s.length-1,Math.floor(p*s.length))].toFixed(1),per=Math.min(...s.filter(v=>v>4))||16.7,miss=s.filter(v=>v>1.5*per).length;return 'n='+s.length+' dt p50 '+q(0.5)+' p95 '+q(0.95)+' max '+s.at(-1).toFixed(1)+' ms, missed vsyncs '+miss+' (period ~'+per.toFixed(1)+' ms)'})()")
  say "raf: ${raf:-none}"
  # The resize: the top window's bottom-right grab, 300 px out and back, 1.2 s each, with home's frame stats reset.
  # WG1 (12-12: "11.71% janky frames" and nothing else, so the run could not be attributed): the top window is the
  # focused one (the last in the DOM was taken before - not its z), each way is measured on its own, its framestats
  # saved and split by window and stage (gfx-stages.py: start/ui/sync/render/swap/gpu), and the host's lift (LH1) and
  # relayout lines for it printed. Judged: home's own window (HomeShell's block - the process-wide line also counted
  # the status bar, the edge handle and the verify pill), both ways summed.
  top=$(ev "(()=>{const d=devicePixelRatio,on=$WWON,l=[...document.querySelectorAll('.webwindow[data-wwid]')].filter(on),e=l.find(e=>e.classList.contains('focused'))||l.at(-1);if(!e)return '';const r=e.getBoundingClientRect();return e.dataset.wwid+' '+[r.left,r.top,r.right,r.bottom].map(v=>Math.round(v*d)).join(' ')})()")
  read -r wid l t r b <<<"${top:-0 $(echo "${rects##*,}")}"
  say "resize: window w$wid at $l $t $r $b (the focused one)"
  OUT=${WWG_OUT:-$HOME/.cache/powos-verify/ww-glue-$(date +%m%d-%H%M)}; mkdir -p "$OUT"
  rsince=$("$adb" shell 'date +%m-%d\ %H:%M:%S.000' | tr -d '\r')
  tf=0 tj=0
  for way in in out; do   # in: smaller (from the corner), out: back to its size
    if [ $way = in ]; then from="$((r - 4)) $((b - 4))" to="$((r - 304)) $((b - 204))"; else from="$((r - 304)) $((b - 204))" to="$((r - 4)) $((b - 4))"; fi
    "$adb" shell "dumpsys gfxinfo $PKG reset" >/dev/null
    "$adb" shell "input swipe $from $to 1200"
    sleep 0.7
    "$adb" shell "dumpsys gfxinfo $PKG framestats" | tr -d '\r' >"$OUT/resize-$way.gfx"
    g=$(python3 "$T/verify/gfx-stages.py" HomeShell <"$OUT/resize-$way.gfx")
    echo "$g" | grep -v '^gfx-judge' | sed "s/^/resize $way: /"
    read -r _ _ f j _ <<<"$(echo "$g" | grep '^gfx-judge')"
    tf=$((tf + ${f:-0})) tj=$((tj + ${j:-0}))
  done
  "$adb" shell "logcat -d -T '$rsince' -s PowosWebWindows:I" 2>/dev/null | grep -E "window $wid: (lifted|resize drag over|resize:)" | sed 's/^.*PowosWebWindows[^:]*: /host: /' | head -6
  pct=$(awk -v f="$tf" -v j="$tj" 'BEGIN{if (f > 0) printf "%.2f", 100 * j / f}')
  say "resize: ${tf} frames of home's window, janky ${tj} ${pct:-?} (count %); framestats in $OUT"
  [ -n "$pct" ] || bad "resize: no frame stats for home's window (dumpsys gfxinfo framestats: $OUT)"
  [ -n "$pct" ] && awk -v p="$pct" 'BEGIN{exit !(p > 5)}' && bad "resize: ${pct}% janky frames (want <= 5)"
fi

lines=$("$adb" shell "logcat -d -T '$since' -s PowosShell:I" 2>/dev/null | grep -oE 'ww glue: [0-9]+ frames, [0-9]+ off-thread.*' )
say "${lines:-no ww glue lines}"
if [ "${1:-}" != --read ]; then
  [ -n "$lines" ] || bad "page: no \"ww glue\" line over the swipes (an APK without N1, or no window moved)"
  echo "$lines" | awk '/ww glue/ { if ($5 + 0 > 0) bad = 1; if ($3 + 0 >= 10) long = 1 } END { exit !(bad || !long) }' &&
    bad "page: a motion moved the window off the main thread, or none was 10+ frames: $(echo "$lines" | tr '\n' ';')"
fi
pf1=$(pf)
if [ -n "$pf0" ] && [ -n "$pf1" ]; then
  python3 -c "
a=[int(v) for v in '$pf0'.split('/')]; b=[int(v) for v in '$pf1'.split('/')]; d=[y-x for x,y in zip(a,b)]; n=sum(d)
print('host: %d applies over the run, pf0..3 = %s (%.0f%% on the draw of their page frame)' % (n, '/'.join(map(str,d)), 100.0*d[0]/n if n else 0))"
fi
probe=$(mktemp -d)/steam-popups.sh
echo "tail -n +\$(( ${HYL0:-0} + 1 )) /run/powos-app/hyprland.log | grep -a 'also draws override-redirect' | tail -3" > "$probe"
"$T/root.sh" "$probe" 2>/dev/null | grep -v pushed | sed 's/^/steam: /'
rm -rf "$(dirname "$probe")"
[ "$fail" = 0 ] && echo PASS
exit "$fail"
