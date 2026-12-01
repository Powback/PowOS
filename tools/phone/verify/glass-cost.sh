#!/bin/bash
# lanes: phone
# glass-cost.sh (research docs/research/glass-cost.md; user 11-29 "it's quite expensive with blur"): what home's glass
# costs on the phone, per glass mode x scenario, with no touch at all (only the bridge and CDP):
#   modes      live    - the compositor's blur regions (GlassBlur.kt, the shipped default)
#              css     - `__glass.live.native(false)` on home + shade (the page's pre-blurred picture) and the shade
#                        window's own blur at 0 (powos.shade.blur(0)), so SurfaceFlinger blurs nothing
#              liquid  - live + LiquidGlass.kt's AGSL rims (`__glass.live.liquid(true)`; OFF by default since 10-21)
#              lens    - the cached-backdrop lens (`__glass.live.lens(true)`: the wallpaper blurred ONCE at 1/8, each
#                        surface drawn whole by LiquidGlass.kt's lens shader), no compositor blur on home's surfaces;
#                        an older host without "b.lens" keeps the live blur (the state's `lens` says what was asked)
#              lens-sharp - the same lens on a plain 1/4 copy, no blur at all (method c)
#              uvmap   - the UV-remap lens (`__glass.live.lens('uvmap')`): per surface shape the lens baked once into
#                        small R/G/B-offset + specular maps (UvMap.kt), per frame only lookups over a tiny 1/16 copy
#   scenarios  idle    - home at rest IDLE_S (8) s
#              pages   - home's page changed by state.ts (page 0 <-> 1, the real slide), PAGE_REPS (6) times, 1.2 s apart
#              shade   - the shade opened by the bridge's shade.open, held 1.5 s, put away (Back), SHADE_REPS (3) times
# Per (mode, scenario): kgsl gpu_busy_percentage + battery current_now sampled every 200 ms on the phone (mean, p95),
# SurfaceFlinger's --timestats (frames, missed, client-composition frames, renderEngine / frame-duration p50/p95),
# gfxinfo of com.powos.app (frames, janky, p50/p95). One "RESULT:" line each (the queue puts it on the board); all of it
# in $OUT/glass-cost.json; one screencap per mode on home and over the shade in $OUT (pulled by the Mac).
# Restores everything it set: the page, native/liquid per page, the shade's blur (put back here; the page also re-sends its own on each open), timestats
# off. Only while the user is idle (e2e's gate; a real touch aborts, exit 3).
# METER=off (swipe-jank 11-30): the status bar's fps meter (store perf.meter) off while measuring, put back after - with it
# on, home's sampler (fpssample.ts) asks a rAF every vsync while anything moves (a main frame, style recalc and commit
# each frame) and the bar repaints its graph: the meter's own cost is in every number. Rows are named "<mode>-nometer".
#   glass-cost.sh [--modes live,css,liquid,lens,lens-sharp,uvmap] [--only idle|pages|shade] [--round R]
here=$(cd "$(dirname "$0")" && pwd)
. "$here/e2e-lib.sh"
MODES=live,css,liquid; ONLY=; ARGS=()
IDLE_S=${IDLE_S:-8}; PAGE_REPS=${PAGE_REPS:-6}; SHADE_REPS=${SHADE_REPS:-3}
while [ $# -gt 0 ]; do case "$1" in --modes) MODES=$2; shift 2 ;; --only) ONLY=$2; shift 2 ;; *) ARGS+=("$1"); shift ;; esac; done
e2e_args "${ARGS[@]}"
e2e_init glass-cost
e2e_setup
KG=/sys/class/kgsl/kgsl-3d0
BAT=/sys/class/power_supply/battery
SAMP=/data/local/tmp/glass-cost-samples
SCN=glass-cost.json; : > "$OUT/$SCN.lines"
result() { echo "RESULT: $*" | tee -a "$OUT/log.txt"; }
# Everything set back, also on an abort: native + liquid as the page had them, timestats off, the sampler killed.
NAT0=$(ev 'String(window.__glass&&window.__glass.live?window.__glass.live.state.native:"")')
METER0=
glass_back() {
  [ -n "$METER0" ] && { ev "importShim('./bridge.ts').then(b=>b.powos.store.set('perf.meter',$METER0)).then(()=>'ok')" >/dev/null 2>&1; log "perf.meter back to $METER0"; METER0=; }
  # The shade window's radius back to the page's own (css mode set it to 0; the page also says it again on each open).
  ev "importShim('./bridge.ts').then(b=>b.powos.shade.blur(parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--shade-blur-native'))||160)).then(()=>'ok',e=>'ERR '+e)" shade >/dev/null 2>&1
  for p in home shade; do ev "(window.__glass&&window.__glass.live&&(window.__glass.live.native(true),window.__glass.live.liquid(false),window.__glass.live.lens&&window.__glass.live.lens(false)),'ok')" $p >/dev/null 2>&1; done
  sh_ "dumpsys SurfaceFlinger --timestats -disable -clear >/dev/null; [ -f $SAMP.pid ] && kill \$(cat $SAMP.pid) 2>/dev/null; rm -f $SAMP.pid" >/dev/null 2>&1
}
on_exit() { local rc=$?; glass_back; (exit "$rc"); e2e_abort; }
trap on_exit EXIT
log "glass at start: native=${NAT0:-?}; modes $MODES"
TAG=
if [ "${METER:-}" = off ]; then
  METER0=$(ev 'importShim("./bridge.ts").then(b=>b.powos.store.get("perf.meter")).then(v=>JSON.stringify(v??null))')
  case $METER0 in null|\{*) ev "importShim('./bridge.ts').then(b=>b.powos.store.set('perf.meter',{on:false})).then(()=>'ok')" >/dev/null; TAG=-nometer; log "perf.meter off for the run (was $METER0)"; sleep 1 ;;
    *) log "perf.meter unreadable ($METER0) - left as it is"; METER0= ;; esac
fi

# mode <name>: the glass mode on home and the shade page (the shade's page exists while its window does: set again on
# each open, in shade_open).
mode() {
  local js
  case $1 in
    live) js="window.__glass.live.native(true),window.__glass.live.liquid(false),$LENS(false)" ;;
    css) js="window.__glass.live.native(false),window.__glass.live.liquid(false),$LENS(false)" ;;
    liquid) js="window.__glass.live.native(true),window.__glass.live.liquid(true),$LENS(false)" ;;
    lens) js="window.__glass.live.native(true),window.__glass.live.liquid(false),$LENS(true)" ;;
    lens-sharp) js="window.__glass.live.native(true),window.__glass.live.liquid(false),$LENS('sharp')" ;;
    uvmap) js="window.__glass.live.native(true),window.__glass.live.liquid(false),$LENS('uvmap')" ;;
    *) fail "unknown mode $1"; return 1 ;;
  esac
  MODEJS="(window.__glass&&window.__glass.live?($js,JSON.stringify(window.__glass.live.state)):'no __glass')"
  log "mode $1: home $(ev "$MODEJS")"
  # The lens's backdrop captures in a short burst after it's turned on (WallpaperBackdrop: 4/s for 3 s, the picture
  # made only on a change): let it finish before measuring.
  case $1 in lens*|uvmap) sleep 3.5 ;; *) sleep 1.5 ;; esac
}
# The page's lens switch; a page without it says 'nolens' (an old shell).
LENS="(window.__glass.live.lens||(()=>'nolens'))"
shade_open() {
  hcall shade.open "[]" "()=>'ok'" >/dev/null; sleep 0.6
  ev "$MODEJS" shade >/dev/null
  [ "$M" = css ] && ev "importShim('./bridge.ts').then(b=>b.powos.shade.blur(0)).then(()=>'ok',e=>'ERR '+e)" shade >/dev/null
  sleep 0.9
}

# meas_on / meas_off <mode> <scenario>: the phone-side sampler + SF/gfxinfo counters around one scenario.
meas_on() {
  ash <<EOF
dumpsys SurfaceFlinger --timestats -disable -clear >/dev/null; dumpsys SurfaceFlinger --timestats -enable -clear >/dev/null
dumpsys gfxinfo com.powos.app reset >/dev/null
[ -f $SAMP.pid ] && kill \$(cat $SAMP.pid) 2>/dev/null
: > $SAMP; nohup sh -c 'while :; do echo "\$(cat $KG/gpu_busy_percentage | tr -dc 0-9) \$(cat $KG/gpuclk) \$(cat $BAT/current_now) \$(cat $BAT/voltage_now)" >> $SAMP; sleep 0.2; done' >/dev/null 2>&1 </dev/null &
echo \$! > $SAMP.pid
EOF
}
meas_off() {
  local tag="$1-$2"
  sh_ "kill \$(cat $SAMP.pid) 2>/dev/null; rm -f $SAMP.pid" >/dev/null
  sh_ "cat $SAMP" > "$OUT/$tag.samples"
  sh_ "dumpsys SurfaceFlinger --timestats -dump" > "$OUT/$tag.timestats"
  sh_ "dumpsys SurfaceFlinger --timestats -disable -clear >/dev/null"
  sh_ "dumpsys gfxinfo com.powos.app" > "$OUT/$tag.gfxinfo"
  local line; line=$(python3 -I "$here/glass-cost-sum.py" "$1" "$2" "$OUT/$tag.samples" "$OUT/$tag.timestats" "$OUT/$tag.gfxinfo")
  echo "$line" >> "$OUT/$SCN.lines"
  result "$(python3 -I -c 'import json,sys;d=json.loads(sys.argv[1]);print(d["text"])' "$line")"
}
sc_idle() { meas_on; sleep "$IDLE_S"; meas_off "$M$TAG" idle; }
sc_pages() {
  local i; meas_on
  for i in $(seq 1 "$PAGE_REPS"); do chk "pages$i"; setpage $((i % 2)); sleep 0.2; done
  meas_off "$M$TAG" pages; setpage "$PAGE0"
}
sc_shade() {
  local i; meas_on
  for i in $(seq 1 "$SHADE_REPS"); do chk "shade$i"; shade_open; shade_shut "rep $i"; [ "$(shadeup)" = up ] && sh_ "input keyevent 4"; sleep 0.8; done
  meas_off "$M$TAG" shade
}
shot() { sh_ "screencap -p /data/local/tmp/glass-cost.png; chmod 644 /data/local/tmp/glass-cost.png"; "$A" exec-out "cat /data/local/tmp/glass-cost.png" > "$OUT/$1.png" 2>/dev/null; log "screencap $OUT/$1.png ($(wc -c < "$OUT/$1.png" | tr -d ' ') bytes)"; }

setpage 0
for M in ${MODES//,/ }; do
  mode "$M"
  chk "shot-$M"; shot "home-$M"
  for s in idle pages shade; do
    [ -z "$ONLY" ] || [ "$ONLY" = "$s" ] || continue
    chk "$M-$s"; step "$M-$s" "glass $M, $s measured"; "sc_$s" && pass "measured" || fail "$M-$s failed"
  done
  shade_open; shot "shade-$M"; shade_shut "after the shot"
done
python3 -I -c 'import json,sys;print(json.dumps([json.loads(l) for l in open(sys.argv[1]) if l.strip()],indent=1))' "$OUT/$SCN.lines" > "$OUT/$SCN"
log "table: $OUT/$SCN"
glass_back
setpage "$PAGE0"
e2e_finish
