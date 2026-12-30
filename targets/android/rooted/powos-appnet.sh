#!/system/bin/sh
# powos-appnet.sh (phone, Android's side, as root; unit units/phone-android/app-network.json): each app's own way to the
# network - direct, a proxy, or none (docs/APP-NETWORK.md). The work is PowOS's lib/apps/powos-appnet; this starts it.
#   sh /data/powos/powos-appnet.sh boot     at boot, before apps start: the closing rules alone (plain shell, written at the
#                                           last change), then the rest in the background
#   sh /data/powos/powos-appnet.sh call     one JSON request on stdin, its answer on stdout (the shell's app menu)
#   sh /data/powos/powos-appnet.sh stop     every rule and process gone until the next boot or change; settings kept
#   sh /data/powos/powos-appnet.sh status
#   sh /data/powos/powos-appnet.sh remove   stop, and the settings and saved proxies deleted
# With no app set to anything but Normal there is no rule and no process.
R=/data/powos/root
S=$R/var/lib/powos/appnet
py() { chroot $R /usr/bin/env -i PATH=/usr/bin:/usr/sbin LANG=C.UTF-8 python3 /usr/lib/powos/apps/powos-appnet "$@"; }
alive() { p=$(cat $S/keeper.pid 2>/dev/null); [ -n "$p" ] && grep -q powos-appnet "/proc/$p/cmdline" 2>/dev/null; }
wanted() { [ -s $S/apps.json ] && [ "$(cat $S/apps.json)" != "{}" ]; }
start() {
  wanted && ! alive || return 0
  rm -f $S/stopped
  setsid sh /data/powos/powos-appnet.sh keep > /dev/null 2>&1 < /dev/null &
}

case "${1:-status}" in
boot)
  wanted || exit 0
  [ -f $S/closed.sh ] && sh $S/closed.sh
  start ;;
keep)
  # One keeper: a second, started at the same moment, would only spin on the forwarder's own lock.
  # (9>&9: Android's sh doesn't hand its own descriptors to a command unless told to)
  exec 9> $S/keep.lock; flock -n 9 9>&9 || exit 0
  echo $$ > $S/keeper.pid
  # Again whenever it ends while an app still needs it; what is closed stays closed meanwhile.
  while wanted && [ ! -e $S/stopped ]; do py run 2>> $S/log; sleep 1; done
  tail -c 20000 $S/log > $S/log.new 2>/dev/null && mv $S/log.new $S/log
  rm -f $S/keeper.pid ;;
call) py call; start ;;
stop)
  [ -d $S ] || exit 0
  touch $S/stopped; p=$(cat $S/pid 2>/dev/null)
  [ -n "$p" ] && grep -q powos-appnet "/proc/$p/cmdline" 2>/dev/null && kill "$p"
  i=0; while alive && [ $i -lt 20 ]; do sleep 0.5; i=$((i + 1)); done
  py off ;;
status) py status; alive && echo "running" || echo "not running" ;;
remove) sh "$0" stop; rm -rf $S ;;
*) sed -n 2,12p "$0"; exit 2 ;;
esac
