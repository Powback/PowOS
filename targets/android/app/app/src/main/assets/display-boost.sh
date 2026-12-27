#!/system/bin/sh
# display-boost.sh <state> - the root holder of the display boost while a window is dragged (shell/DisplayBoost.kt).
#
# HACK: during a window drag every display frame is composited by SurfaceFlinger on the GPU (glass, rounded corners) and
# must be done ~10 ms after SurfaceFlinger wakes. Two things the vendor leaves low made it late, and a late one is a
# vsync home's ready frame missed (12-25, 12 traced drags on the OnePlus Open, docs/research/window-bench.md):
#   - SurfaceFlinger's threads on a little core: its RenderEngine takes 5.3 ms a frame there, 1.7 ms on a big one; 70
#     vsyncs lost in 236 frames against 36 in 485. The vendor's resource daemon keeps them on the big cores (mask f8)
#     only for ~300 ms at gestures it knows; a window drag isn't one. Here: the cpuset of its threads is the big cores.
#   - the GPU stays at 220 of 680 MHz: its governor sees a half-busy GPU, not a deadline. 4.7 ms a frame at 220 MHz,
#     3.1-3.5 with a 401 MHz floor. Here: that floor. The max (thermal's) is never touched.
#   - the page's frame waits on the app's geometry thread (ShellNative.Geometry), and that one waited for a core: 261 ms
#     over a drag at the display's priority, 2 ms at real-time priority (12-27, traced). Here: SCHED_FIFO for it. Not a
#     core mask: kept on the big cores it once sat 89 ms behind Calculator's own thread.
# All only while a drag lasts, back as they were after. Real fix: SurfaceFlinger telling the scheduler and the GPU
# governor its deadline (AOSP's power hint sessions, off in this vendor's build), or a vendor scene PowOS may ask for.
#
# The app writes a line to its stdin: "1 <tid>" a drag is on (again every second; the geometry thread, 0 when not known
# yet), "0" it is over. No line for LEASE_S while on, or the app gone (end of file): put back. Shell builtins only but
# for one chrt at a drag's start and one at its end.
STATE=$1
SET=${DISPLAY_BOOST_CPUSET:-/dev/cpuset/sf}/cpus
GPU=${DISPLAY_BOOST_GPU:-/sys/class/kgsl/kgsl-3d0/devfreq}
CPU=${DISPLAY_BOOST_CPU:-/sys/devices/system/cpu}
LEASE_S=${DISPLAY_BOOST_LEASE_S:-3}
CHRT=${DISPLAY_BOOST_CHRT:-chrt}
GPU_FLOOR=400000000

# Every core above the smallest capacity, as a cpu list; none when all are alike.
big_cores() {
  least='' big=''
  for d in $CPU/cpu[0-9]*; do read -r c 2>/dev/null < $d/cpu_capacity || continue; [ -z "$least" ] || [ $c -lt $least ] && least=$c; done
  for d in $CPU/cpu[0-9]*; do read -r c 2>/dev/null < $d/cpu_capacity || continue; [ $c -gt $least ] && big="$big,${d##*cpu}"; done
  big=${big#,}
}
# The GPU's lowest step from GPU_FLOOR up; none without a kgsl GPU.
gpu_floor() {
  floor=
  read -r steps 2>/dev/null < $GPU/available_frequencies || return
  for s in $steps; do [ $s -ge $GPU_FLOOR ] && { [ -z "$floor" ] || [ $s -lt $floor ]; } && floor=$s; done
}
now() { cpus='' min='' max=''; read -r cpus 2>/dev/null < $SET; read -r min 2>/dev/null < $GPU/min_freq; read -r max 2>/dev/null < $GPU/max_freq; }
# <state> holds what was there and what this set ("set <was> <is>", "gpu <was>"), so a killed holder's is put back too.
boost() {
  now
  if [ -n "$big" ] && [ -n "$cpus" ] && [ -z "$set_was" ]; then
    set_was=$cpus; echo $big 2>/dev/null > $SET; read -r set_is < $SET
  fi
  if [ -n "$floor" ] && [ -n "$min" ] && [ $min -lt $floor ] && [ ${max:-0} -ge $floor ]; then
    [ -z "$gpu_was" ] && gpu_was=$min
    echo $floor 2>/dev/null > $GPU/min_freq
  fi
  echo "${set_was:--} ${set_is:--} ${gpu_was:--}" > "$STATE"
}
# The geometry thread $1 at real-time priority, once a drag (toybox: the pid, then the priority).
hurry() {
  [ "${1:-0}" -gt 0 ] 2>/dev/null && [ "$1" != "$rt" ] || return
  $CHRT -f -p "$1" 2 > /dev/null 2>&1 && rt=$1
}
calm() { [ -n "$rt" ] && $CHRT -o -p "$rt" 0 > /dev/null 2>&1; rt=''; }
# A value someone else wrote meanwhile stays theirs.
back() {
  now
  [ -n "$set_was" ] && [ "$cpus" = "$set_is" ] && echo $set_was 2>/dev/null > $SET
  [ -n "$gpu_was" ] && [ "$min" = "$floor" ] && echo $gpu_was 2>/dev/null > $GPU/min_freq
  set_was='' set_is='' gpu_was=''
  : > "$STATE"
}

big_cores; gpu_floor; set_was='' set_is='' gpu_was='' rt=''
if read -r a b c 2>/dev/null < "$STATE"; then
  [ "$a" != - ] && set_was=$a; [ "$b" != - ] && set_is=$b; [ "$c" != - ] && gpu_was=$c
  back
fi
trap 'back; calm; exit 0' TERM INT HUP
exec 3<&0
echo "holder ready (cores ${big:-none}, GPU floor ${floor:-none})"
while read -r m t <&3; do
  [ "$m" = 1 ] && said=
  while [ "$m" = 1 ]; do
    boost; hurry "$t"
    [ -z "$said" ] && said=1 && echo "boost: cores $cpus -> ${set_is:-as they were}, GPU floor ${floor:-none}, real-time ${rt:-none}"
    # shellcheck disable=SC3045  # Android's sh is mksh: it has read -t
    read -t $LEASE_S -r m t <&3 || m=
  done
  [ -n "$set_was$gpu_was" ] && back
  calm
done
back; calm
