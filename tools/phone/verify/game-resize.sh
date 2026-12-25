#!/bin/bash
# lanes: phone
# game-resize.sh <appid> [window name]: (Mac side; queue it: queue.sh add [--close] <board-task> game-resize.sh <appid>)
# ANY installed Steam game's picture follows its container (board task games-resize-live-to-their-container-portrait-la,
# kwin 0032 = 6.7.5-3.37): the game's X window takes its Android task's shape and size - phone upright -> portrait,
# rotated -> landscape, unfolded -> the inner screen - and the game draws its whole screen, no letterbox/pillarbox.
# bf-resize.sh is this for Broforce (274190). The window: Proton's class steam_app_<appid> (largest visible one), else
# the window named [window name] (default: Steam's name for the game, appmanifest) - bf-fold-phone.sh gamewin.
# Steps (one free window, the user's phone handed over): the game up the way the user starts it (bf-fold-phone.sh
# start: powos-open-task, Steam cold or warm, a frozen one of the user's resumed; GRACE_S=0 - no 130 s wait for the sleep
# grace) -> unfolded (state 3, inner 2268x2440) -> rotated landscape (user_rotation 1) -> folded (state 0, cover
# 2484x1116 landscape) -> cover portrait (user_rotation 0, 1116x2484) -> unfolded again. Each step (board steps G1-G3):
#   G1 the X window's size (xwininfo, bf-fold-phone.sh state geom) IS the screen's (shot.sh) within 1 % per side - the
#      game renders at its container's size, no scaling (an aspect-only match let a half-size window pass);
#   G2 it gets there by itself after the change (every step after the first is a rotation or a fold mid-game): polled every ~1 s for SETTLE_S (12) s, the time logged ("settled
#      N s"; Unity maps 314x208 first and goes full screen later), and the window still drawing (xframes count);
#   G3 the game's layer is what SurfaceFlinger composes full screen (bf-onscreen.sh: own task or home's full-screen web
#      window, logged as how=task|web), and no letterbox / pillarbox in the screencap: flat pure-black bars (bars.py:
#      a dark scene - Besiege's starry menu - is no bar; PowOS's status bar / handle over a bar are allowed) on BOTH opposite
#      edges, each > 1.5 % of that side and within a third of each other (Proton's fullscreen hack centres a game that
#      renders a smaller / other-shaped mode than its window: Besiege's saved 2268x1600 in a 2268x2440 window). One
#      dark edge alone is the game's art, logged only. BARS=note keeps bars a note (a game whose menu is black-framed).
#      A wholly black screencap fails too (G3-black-frame).
#   G2 input: the game's window is still KWin's active window after each change (focused=yes in its state line).
# Also logged once: the game's own command line's size arguments (unity-screen / unreal's -ResX), from /proc.
# G4 (controller layout per orientation) is pad-fullscreen.sh's.
# Rotation and device state are always put back. Not covered: a floating task's drag-resize (no scripted drag yet).
#   G1 root: Xwayland's root (Wine's / Unity's monitor) IS the screen too (kwin 0061, 6.7.5-3.69: the output follows the
#      app's "screen"): it stayed 2268x2440 in every state (11-07), a rotated game got 2268x2268 and Besiege left full screen.
# GAME_ENV=K=V[,K=V]: that environment for this one launch; WINDOW_MODE=borderless: that window override for it (below). Exit 3 = no window / user input. KWIN_MIN default 6.7.5-3.78 (0070: the window takes the task size, not stale buffers; queue kwin-install.sh 6.7.5-3.78 before it).
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd); P=$here/..; A=$P/adb.sh
APP=${1:-${APP:-}} WIN_NAME=${2:-${WIN_NAME:-}} MIN=${KWIN_MIN:-6.7.5-3.78} NAME=${CHECK_NAME:-game-resize}
case $APP in ""|*[!0-9]*) echo "usage: game-resize.sh <steam appid> [window name]"; exit 2 ;; esac
case "$WIN_NAME" in *[!A-Za-z0-9_.-]*) echo "WIN_NAME: one word (letters, digits, _ . -)"; exit 2 ;; esac
OUT=${OUT:-$HOME/.cache/powos-verify/$NAME-$APP-$(date +%F_%H%M)}; mkdir -p "$OUT"
# Its own deadline (the queue's 300 s default budget): a step that no longer fits with the close after it is "not
# reached" (a FAIL with the step named), the game is closed in time. 11-10 09:40 (346010): start + ready took 2 min,
# the queue killed it at 300 s "at step: closing the game" with the game left running. PROBE_S / CLOSE_S: a probe's
# and the close's worst case.
T0=$(date +%s) BUDGET_S=${BUDGET_S:-${QUEUE_BUDGET_S:-300}} PROBE_S=${PROBE_S:-45} CLOSE_S=${CLOSE_S:-45}
left() { echo $(( T0 + BUDGET_S - $(date +%s) )); }
room() { [ "$(left)" -ge $(( PROBE_S + CLOSE_S + ${1:-0} )) ]; }
rot0=$("$A" shell settings get system accelerometer_rotation | tr -d '\r'); urot0=$("$A" shell settings get system user_rotation | tr -d '\r')
restore() { "$A" shell "cmd device_state state reset; settings put system user_rotation ${urot0:-0}; settings put system accelerometer_rotation ${rot0:-1}" >/dev/null 2>&1; }
WL_TRAP='restore'
. "$here/window-lock.sh"; window_lock "$NAME.sh" 120
kf0=$("$A" shell "su -c 'wc -l < /data/powos/root/run/powos-app/hyprland.log'" | tr -d '\r ')  # before the launch: fixed_line
# GAME_ENV=K=V[,K=V]: extra environment for THIS launch only (e.g. GAME_ENV=WINE_DISABLE_FULLSCREEN_HACK=1), the
# bf-pacing env: way - ~/.config/powos/proton-settings.json (steam's user_settings.py reads it at the game's start).
# Written just before the launch, removed as soon as the start returns and again on every exit: never the user's Steam
# launch options or the prefix. A file already there (another check's) is never overwritten: exit 2.
PS=/data/powos/root/home/powos/.config/powos/proton-settings.json ps_mine=
env_off() { [ -n "$ps_mine" ] && "$A" shell "su -c 'rm -f $PS'" >/dev/null 2>&1; ps_mine=; }
# WINDOW_MODE=borderless: `powos game <appid> window borderless` (unity-screen --window) for this check's launch only -
# set before the launch, `default` again after the check closed the game (puts the game's own values back at once).
# Not when the user had it on already (left so), nor for a game already running (the user's: not launched here).
US_BIN=/home/powos/.local/share/powos/unity-screen wm_mine=
usw() { "$A" shell "su -c 'sh /data/powos/powos-run.sh \"$US_BIN --window $APP $1\"'" 2>&1 | tr -d '\r' | tail -1; }
wm_off() { [ -n "$wm_mine" ] && log "window mode: $(usw default)"; wm_mine=; }
trap 'wm_off; env_off; restore; [ "${WL_LOCK:-}" ] && rm -rf "$WL_LOCK"' EXIT
log() { echo "$(date +%T) $*" | tee -a "$OUT/run.txt"; }
BF_ADB=$A . "$here/bf-lib.sh"
for f in bf-fold-phone.sh bf-stop.sh bf-lib.sh bf-xframes.py bf-onscreen.sh; do "$A" push "$here/$f" "/data/local/tmp/powos-$f" >/dev/null || { echo "ENV: can't push $f to the phone (a stale /data/local/tmp copy would run instead)"; exit 5; }; done
"$A" shell "su -c 'cd /data/local/tmp && cp powos-bf-fold-phone.sh powos-bf-stop.sh powos-bf-lib.sh powos-bf-xframes.py /data/powos/root/var/tmp/ && chmod 644 /data/powos/root/var/tmp/powos-bf-*'"
ph() { "$A" shell "su -c 'sh /data/powos/powos-run.sh \"APP=$APP WIN_NAME=$WIN_NAME GRACE_S=0 bash /var/tmp/powos-bf-fold-phone.sh $*\"'" | tr -d '\r'; }
irq() { "$A" shell "cat /proc/interrupts" | awk '/touch-0/{s+=$2+$3+$4+$5+$6+$7+$8+$9} END{print s}'; }
I0=$(irq); touched() { [ "$(irq)" != "$I0" ] && { log "user input - stopping"; return 0; }; return 1; }
printf 'v=$(pacman -Q kwin | cut -d" " -f2); echo "$v $(vercmp "$v" %s)"\n' "$MIN" > "$OUT/q.sh"
kv=$("$P/root.sh" "$OUT/q.sh" 2>/dev/null | tail -1 | tr -d '\r'); log "kwin $kv (needs >= $MIN)"
[ "${kv##* }" -ge 0 ] 2>/dev/null || { log "FAIL: KWin ${kv%% *} older than $MIN (queue kwin-install.sh $MIN first)"; exit 1; }
# The RUNNING KWin must be that package too (11-18: kwin 3.81-3.83 were installed by the rooted deploy, but the session's
# kwin_wayland was 4 h old - every game-resize run "on 3.82" ran the old compositor). Its libkwin mapped as deleted = stale.
printf 'k=$(pgrep -x kwin_wayland | head -1); n=0; [ -n "$k" ] && ! grep -q "libkwin.*(deleted)" /proc/$k/maps && n=1; echo "kwin=${k:--} kwin_new=$n"\n' > "$OUT/q2.sh"
ks=$("$P/root.sh" "$OUT/q2.sh" 2>/dev/null | tail -1 | tr -d '\r'); log "running $ks"
[[ $ks == *kwin_new=1* ]] || { log "FAIL: the running KWin is not the installed ${kv%% *} ($ks) - queue kwin-install.sh $MIN first"; exit 1; }

touched && exit 3
pill "${WIN_NAME:-app $APP} up"
if [ -n "${GAME_ENV:-}" ]; then
  [ -n "$("$A" shell "su -c 'ls $PS 2>/dev/null'" | tr -d '\r')" ] && { log "FAIL: $PS exists (another check's environment) - not overwritten"; exit 2; }
  # Split only at a comma that starts the next K= (a value may hold commas, bf-pacing settings()).
  printf '%s' "$GAME_ENV" | python3 -c 'import json,re,sys; print(json.dumps(dict(kv.split("=", 1) for kv in re.split(r",(?=[A-Za-z_][A-Za-z0-9_]*=)", sys.stdin.read()))))' > "$OUT/settings.json" && [ -s "$OUT/settings.json" ] || { log "FAIL: GAME_ENV: can't parse '$GAME_ENV'"; exit 2; }
  "$A" push "$OUT/settings.json" /data/local/tmp/powos-settings.json >/dev/null || { log "ENV: can't push GAME_ENV"; exit 5; }
  ps_mine=1
  "$A" shell "su -c 'd=\$(dirname $PS); mkdir -p \$d; cp /data/local/tmp/powos-settings.json $PS; chown \$(stat -c %u:%g \$d) $PS; chmod 644 $PS; rm /data/local/tmp/powos-settings.json'"
  log "GAME_ENV for this launch: $(cat "$OUT/settings.json")"
fi
case ${WINDOW_MODE:-} in
  '') ;;
  borderless)
    if [ "$(usw '')" = borderless ]; then log "window mode: already borderless (the user's setting, left on)"
    elif [ "$(ph state | grep -o 'reaper=[^ ]*')" != reaper=- ]; then
      log "window mode: the game is already running - WINDOW_MODE not applied"
    else wm_mine=1; log "window mode for this launch: $(usw borderless)"; fi ;;
  *) log "FAIL: WINDOW_MODE is borderless or unset, not '$WINDOW_MODE'"; exit 2 ;;
esac
r=$(ph start); echo "$r" >> "$OUT/run.txt"; mine=$([[ $r == *mine=1* ]] && echo 1 || echo 0)
if [ -n "${GAME_ENV:-}" ]; then env_off
  [ "$mine" = 1 ] || log "  GAME_ENV not applied: the game was already running (the user's), not launched by this check"; fi
stop() { if [ "$mine" = 1 ]; then pill "closing the game"
    log "closed: $("$A" shell "su -c 'sh /data/powos/powos-run.sh \"APP=$APP timeout 35 bash /var/tmp/powos-bf-stop.sh || echo stop: no answer in 35 s\"'" 2>&1 | tr -d '\r' | tail -1)"
  elif [[ $r == *mine=0* ]]; then log "the user's $WIN_NAME: $(ph refreeze | tail -1)"; fi; }
[[ $r == *"user input"* ]] && { log "user input during the start"; exit 3; }
# Steam holds the launch for a question (Firehawk's launch options, 12-25: five states probed with no game, 5 min each run).
[[ $r == *"SKIP Steam is asking"* ]] && { log "SKIP: ${WIN_NAME:-app $APP}: $(echo "$r" | grep -m1 -o 'Steam is asking.*')"; stop; exit 5; }
[[ $r == *FAIL* || $r != *mine=* ]] && { log "FAIL: ${WIN_NAME:-app $APP} didn't come up: $(echo "$r" | grep -m1 FAIL)"; stop; exit 1; }
# Ready: the window drawing before the first probe (a game's own load screen after its window maps - Besiege, 32-bit
# Unity under x86 Proton + FEX, sat on a black 1135x1365 window for minutes), at most READY_S (90) s; logged.
# Past its intro too: two readings in a row at READY_N (15) new pictures in 3 s. 12-25 16:15 (Broforce): 5 pictures in 3 s
# was the studio logo while loading, and the first probe then met the game's own black cut to its menu (menu: 29 in 3 s).
# A game that never draws that fast is probed after READY_S as before; the probes' own rules (G3-black-frame) are the same.
t0=$(date +%s) steady=0; while [ $(($(date +%s) - t0)) -lt "${READY_S:-90}" ] && room 60; do c=$(ph changes 3)
  if [ "${c#changes=}" -ge "${READY_N:-15}" ] 2>/dev/null; then steady=$((steady + 1)); [ $steady -ge 2 ] && break; else steady=0; fi
  touched && { stop; exit 3; }; done
log "ready: $c after $(($(date +%s) - t0)) s; game args: $(ph args | tail -1)"
# A game that holds at a "press any key" notice gets one Space, only when this check launched it: Teardown's warning is a few
# words on black (12-26: every step G3-black-frame with the picture whole and centred), its menu shows the real picture.
case $APP in 1167630) key=62 ;; *) key='' ;; esac; key=${START_KEY:-$key}
if [ -n "$key" ] && [ "$mine" = 1 ]; then "$A" shell "$(self_input_for 14)input keyevent $key"; sleep "${START_KEY_S:-12}"; log "past the start notice: key $key"; fi
bars() { python3 "$here/bars.py" "$1"; }  # flat pure-black rows/columns at each edge of a screencap (bars.py: why)
# boxed "<bars line>" <WxH>: "letterbox-<top>/<bottom>" or "pillarbox-<left>/<right>" when both opposite edges are black
# for > 1.5 % of that side and within a third of each other (a centred smaller picture), else nothing.
boxed() { awk -v s="$1" -v wh="$2" 'BEGIN { split(wh, d, "x"); n = split(s, kv, " "); for (i = 1; i <= n; i++) { split(kv[i], e, "="); b[e[1]] = e[2] + 0 }
    if (d[1] + 0 <= 0 || d[2] + 0 <= 0) exit
    if (pair(b["top"], b["bottom"], d[2])) { printf "letterbox-%d/%d", b["top"], b["bottom"]; exit }
    if (pair(b["left"], b["right"], d[1])) printf "pillarbox-%d/%d", b["left"], b["right"] }
  function pair(a, c, side) { return a * 1000 > side * 15 && c * 1000 > side * 15 && a * 3 >= c * 2 && c * 3 >= a * 2 && a < side / 2 }'; }
fails=0 sizes=
SETTLE_S=${SETTLE_S:-12}
fits() {  # fits <win WxH> <screen WxH>: the same size within 1 % per side (G1: no scaling, not just the same shape)
  awk -v g="$1" -v s="$2" 'BEGIN { split(g, a, "x"); split(s, b, "x"); dw = a[1] - b[1]; dh = a[2] - b[2]
    ok = (b[1] + 0 > 0) && (b[2] + 0 > 0) && (dw * dw * 10000 <= b[1] * b[1]) && (dh * dh * 10000 <= b[2] * b[2]); exit !ok }'; }
# A game that ignores every resize (Noita, Teardown; `powos game <id> window` = fixed, kwin 0085) keeps its OWN window size
# and KWin scales it into the task. Its window is then never the screen's size, so G1/G3 ask what must hold instead:
# scaled "<win WxH>" "<screen WxH>": where a centred, aspect-kept fit puts the bars, as boxed() words it ("" = none).
scaled() { awk -v g="$1" -v s="$2" 'BEGIN { split(g, a, "x"); split(s, b, "x"); if (a[1] <= 0 || a[2] <= 0) exit
    k = b[1] / a[1]; if (b[2] / a[2] < k) k = b[2] / a[2]; x = (b[1] - a[1] * k) / 2; y = (b[2] - a[2] * k) / 2
    if (y * 1000 > b[2] * 15) printf "letterbox-%d/%d", y, y; else if (x * 1000 > b[1] * 15) printf "pillarbox-%d/%d", x, x }'; }
# samebox "<measured>" "<expected>" <WxH>: the same kind of bars, each within 1.5 % of its side.
samebox() { [ "${1%%-*}" = "${2%%-*}" ] && awk -v m="${1#*-}" -v e="${2#*-}" -v k="${1%%-*}" -v wh="$3" 'BEGIN { split(m, a, "/"); split(e, b, "/"); split(wh, d, "x")
    t = (k == "letterbox" ? d[2] : d[1]) * 0.015; for (i = 1; i <= 2; i++) if (a[i] - b[i] > t || b[i] - a[i] > t) exit 1 }'; }
# fixed_line: KWin's newest word on it since this check started: "<own WxH> <shown in WxH>", nothing for other games.
fixed_line() { "$A" shell "su -c 'tail -n +$((${kf0:-0} + 1)) /data/powos/root/run/powos-app/hyprland.log | grep \"fixed render size\" | tail -1'" | tr -d '\r' |
  sed -nE 's/.*QSizeF?\(([0-9]+)[0-9.]*, ([0-9]+)[0-9.]*\) px shown in QSize\(([0-9]+), ([0-9]+)\).*/\1x\2 \3x\4/p'; }
own=  # that game's window size at the first probe: it may not change after
judge_fixed() {  # judge_fixed <own> <shown in> <win> <screen> <root> <box> <black frame: yes|"">: what is wrong, G1/G3 words
  local want m; m=$(awk -v a="$3" -v b="$4" 'BEGIN { split(a, x, "x"); split(b, y, "x"); printf "%dx%d", (x[1] > y[1] ? x[1] : y[1]), (x[2] > y[2] ? x[2] : y[2]) }')
  fits "$3" "$1" || printf ' G1-fixed-window-%s-is-not-its-own-size-%s' "$3" "$1"
  fits "$2" "$4" || printf ' G1-scaled-into-%s-not-the-screen-%s' "$2" "$4"
  fits "$5" "$4" || fits "$5" "$m" || printf ' G1-root-%s-is-neither-the-screen-nor-%s' "$5" "$m"
  want=$(scaled "$3" "$4"); [ -n "$7" ] || [ "$6" = "$want" ] || samebox "$6" "$want" "$4" || printf ' G3-%s-expected-%s' "${6:-no-bars}" "${want:-no-bars}"; }
# A still picture is not a stopped game: Besiege's "Besiege Together" pop-up, Teardown's "press any key" and Dwarf Fortress's
# menu show the same pixels while the game draws on (the user left the call to us, 12-25). Then KWin's own count decides:
# live_frames "<log lines>" <name>: the commits of the game's window in its newest "last 5 s" line of those lines (0 = none).
live_frames() { printf '%s\n' "$1" | awk -v n="$2" 'match($0, /window task [0-9]+ /) { t = $3 + 0; for (i = 1; i <= NF; i++) if ($i == "task") { t = $(i + 1) + 0; break } }
  / live, / { if (index($0, "\"" n)) own = t; else if (t == own) own = "" } / frames: last 5 s / && own != "" && t == own { for (i = 1; i <= NF; i++) if ($i ~ /^commits/) c = $(i - 1) } END { print c + 0 }'; }
STILL_MIN=${STILL_MIN:-25}  # commits in 5 s a still but living game needs (5 fps); a frozen one has none
drawing_on() {  # the lines are read after a fresh 5 s window: only what the game delivered since now counts
  local n0 live new; n0=$("$A" shell "su -c 'wc -l < /data/powos/root/run/powos-app/hyprland.log'" | tr -d '\r ')
  sleep 11
  live=$("$A" shell "su -c 'head -n $n0 /data/powos/root/run/powos-app/hyprland.log | grep \"window task .* live, \" | tail -40'" | tr -d '\r')
  new=$("$A" shell "su -c 'tail -n +$((n0 + 1)) /data/powos/root/run/powos-app/hyprland.log | grep -E \"window task .*( live, |frames: last 5 s)\"'" | tr -d '\r')
  live_frames "$live
$new" "$WIN_NAME"; }
probe() {  # probe <label>
  local st g c s wh bad= t0 dt on rt fx n black=
  pill "$1: the game's window vs its screen"
  if "$P/shot.sh" "$OUT/$1-0.png" >/dev/null 2>&1; then
    wh=$(ffprobe -v error -select_streams v:0 -show_entries stream=width,height -of csv=p=0:s=x "$OUT/$1-0.png")
  else wh=; fi
  t0=$(date +%s); st=$(ph state); g=$(echo "$st" | grep -o 'geom=[0-9]*x[0-9]*' | cut -d= -f2)
  while [ -n "$wh" ] && ! fits "${g:-0x0}" "$wh" && [ $(($(date +%s) - t0)) -lt "$SETTLE_S" ]; do
    sleep 1; st=$(ph state); g=$(echo "$st" | grep -o 'geom=[0-9]*x[0-9]*' | cut -d= -f2); done
  dt=$(($(date +%s) - t0))
  c=$(ph changes 3)
  on=$("$A" shell sh /data/local/tmp/powos-bf-onscreen.sh | tr -d '\r'); set -- "$1" $on
  if "$P/shot.sh" "$OUT/$1.png" >/dev/null 2>&1; then s=$(bars "$OUT/$1.png"); else s="no screencap"; fi
  box=$(boxed "$s" "$wh")
  log "$1: $st $c screen=${wh:--} settled=${dt}s how=${4:-none} $s"
  sizes+=" $1=${g:--}/${wh:--}"
  [[ $st == *reaper=-* ]] && bad+=" game-gone"
  [ -n "$g" ] && [ -n "$wh" ] || bad+=" no-geometry"
  rt=$(echo "$st" | grep -o 'root=[0-9]*x[0-9]*' | cut -d= -f2); fx=$(fixed_line)
  # Wholly black = no row AND no column lit: a narrow picture between wide bars lights no row by itself (Dwarf Fortress
  # 1116x2484 in 2484x1116, 12-26: a fifth of each row, whole and centred, read as black).
  case $s in top=*) [ -n "$wh" ] && [ "$(echo "$s" | sed 's/^top=\([0-9]*\).*/\1/')" -ge "${wh#*x}" ] && [ "$(echo "$s" | sed 's/.*left=\([0-9]*\).*/\1/')" -ge "${wh%x*}" ] && black=yes ;; esac
  if [ -n "$fx" ] && [ -n "$g" ] && [ -n "$wh" ]; then
    own=${own:-${fx% *}}; log "  $1 fixed render size $own, scaled into ${fx#* }: bars expected $(scaled "$g" "$wh")"
    bad+=$(judge_fixed "$own" "${fx#* }" "$g" "$wh" "$rt" "$box" "$black"); box=
  else
    [ -n "$g" ] && [ -n "$wh" ] && ! fits "$g" "$wh" && bad+=" G1-window-${g}-is-not-the-screen-${wh}-after-${SETTLE_S}s"
    [ -n "$rt" ] && [ -n "$wh" ] && ! fits "$rt" "$wh" && bad+=" G1-root-${rt}-is-not-the-screen-${wh}"
  fi
  [ "${3:-0}" -ge 1 ] 2>/dev/null || bad+=" G3-no-full-screen-game-layer(${on:-?})"
  if ! [ "${c#changes=}" -ge 3 ] 2>/dev/null; then n=0; [[ $st == *reaper=-* ]] || n=$(drawing_on)
    if [ "${n:-0}" -ge "$STILL_MIN" ]; then log "  $1 a still picture, but the game delivers frames: $n in 5 s"; else bad+=" not-drawing(${n:-0}-frames-in-5s)"; fi; fi
  # Input after a rotation / fold (the user, 11-07: "rotating breaks the games"): the game's window is still KWin's
  # active one - its keys and the pad's events go to it (touch: G1's size = its input region).
  [[ $st == *focused=yes* ]] || bad+=" G2-input-not-the-game's($(echo "$st" | grep -o 'focused=[a-z]*'))"
  # A wholly black screencap is no picture at all, not "no bars" (11-10 11:16 346010 unfolded-landscape: top=bottom=2268
  # of 2268 passed G3). bars() returns the full side when no row is lit.
  [ -n "$black" ] && bad+=" G3-black-frame"
  [ -n "$box" ] && { if [ "${BARS:-verdict}" = note ]; then log "  $1 note: $box (BARS=note)"; else bad+=" G3-$box"; fi; }
  [ -n "$bad" ] && { fails=$((fails + 1)); log "  $1 bad:$bad"; }
  # logcat per step: the end-of-run dump had rotated away everything before the last step (11-11 01:15 346010: why
  # no consumer came back after the rotation was gone; logcat.txt started at the cover portrait).
  "$A" logcat -d -v time -T "$lc0" -s PowosWindow:I WindowTasks:I Andromarchy:I > "$OUT/logcat-$1.txt" 2>/dev/null
  return 0
}
# rebase: the touch-interrupt baseline taken again after a fold / rotate this check made - the panels' own interrupts on a
# display switch read as "user input" (Besiege 11-07 01:10 and 01:16, Broforce 01:03: every run stopped after the cover
# portrait step, before "unfolded again"); touches during the probes still stop it.
rebase() { I0=$(irq); }
rotate() { "$A" shell "settings put system accelerometer_rotation 0; settings put system user_rotation $1"; sleep 5; rebase; }
"$A" shell cmd device_state state 3; rotate 0; touched && { [ "$mine" = 1 ] && stop; exit 3; }
# Evidence for a G1 miss: the app's surface/consumer lines and KWin's window-task lines of this run. 11-10 07:47/07:53
# (346010, 557340): after a rotation KWin sized the window to the task's new size bounded by its OLD buffers
# (taskSize() = task.boundedTo(buffers): 2440x2268 in 2268x2440 -> 2268x2268, cover portrait 1116x1116) and no new
# consumer went live - logcat had rotated away by the time anyone looked, so it's kept here.
lc0=$("$A" shell date "'+%m-%d %H:%M:%S.000'" | tr -d '\r'); kl0=$("$A" shell "su -c 'wc -l < /data/powos/root/run/powos-app/hyprland.log'" | tr -d '\r ')
evidence() { "$A" logcat -d -v time -T "$lc0" -s PowosWindow:I WindowTasks:I Andromarchy:I > "$OUT/logcat.txt" 2>/dev/null
  "$A" shell "su -c 'tail -n +$((${kl0:-0} + 1)) /data/powos/root/run/powos-app/hyprland.log | grep -E \"window task|app.s screen|output|imported buffer|Xwayland|minimi|full screen kept\" | grep -vE \"frames: last|draw: \"'" > "$OUT/kwin.txt" 2>/dev/null; }
skip() { fails=$((fails + 1)); sizes+=" $1=not-reached"; log "  $1 bad: not-reached ($(left) s of the ${BUDGET_S} s budget left)"; }
if room; then probe unfolded; else skip unfolded; fi
if room 6; then rotate 1; log "rotated landscape"; probe unfolded-landscape; else skip unfolded-landscape; fi
if room 7; then "$A" shell cmd device_state state 0; sleep 6; rebase; log "folded (cover)"; probe folded-landscape; else skip folded-landscape; fi
if room 6; then rotate 0; log "cover portrait"; probe folded-portrait; else skip folded-portrait; fi
touched && { restore; [ "$mine" = 1 ] && stop; exit 3; }
if room 7; then "$A" shell cmd device_state state 3; sleep 6; rebase; log "unfolded again"; probe unfolded-again; else skip unfolded-again; fi
restore
evidence
stop
"$A" shell "su -c 'rm -f /data/local/tmp/powos-bf-* /data/powos/root/var/tmp/powos-bf-fold-phone.sh /data/powos/root/var/tmp/powos-bf-lib.sh /data/powos/root/var/tmp/powos-bf-xframes.py'"
log "RESULT $NAME $APP: $([ $fails = 0 ] && echo PASS || echo "FAIL ($fails bad steps)") - window sizes:$sizes; artefacts $OUT"
[ $fails = 0 ]
