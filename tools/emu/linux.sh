#!/bin/bash
# tools/emu/linux.sh: a second emulator that also runs PowOS's Linux side (KWin, Xwayland, Plasma), so the checks of
# Linux windows don't wait for the phone. Beside the everyday lane (emu.sh's powos-open, port 5584), which has none:
# its own AVD (powos-linux, port 5586), state and golden copy.
#   linux.sh create        emu.sh create, then the base image + app pack from the NAS, this checkout's rooted deploy,
#                          the session up, and all of it saved as emu.sh's "powos-ready" (start and reset give it back)
#   linux.sh pkg FILE...   Arch packages (targets/android/out/pkgs/kwin-*.pkg.tar.*) into it, the session restarted
#   linux.sh check NAME    tools/phone/verify/NAME.sh against it
#   linux.sh <other>       emu.sh's own subcommand on it (start, stop, status, update REF, reset, save, ...)
# A test device (/data/powos/test-device): rooted.sh deploy then installs no owner secrets, settings, VPN or timers.
# The Mac's emulator CPU has no SVE but its kernel says it has SVE2: nosve.c hides that from the Linux programs.
# From a background shell (nice > 0) it starves: this script runs itself again over ssh at normal priority.
# It installs nothing on the Mac but this emulator's own disk and cache (units/mac/emu-linux-mac.json); the packages and
# files below go into the emulator, a throwaway test device that is no host of units/.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd -P)
ROOT=$(cd "$here/../.." && pwd -P)
[ "$(ps -o nice= -p $$ | tr -d ' ')" = 0 ] || [ -n "${POWOS_LINUX_EMU_SSH:-}" ] \
  || exec ssh -o BatchMode=yes macback@127.0.0.1 "POWOS_LINUX_EMU_SSH=1 $(printf '%q ' "$here/$(basename "$0")" "$@")"
export PATH=/opt/homebrew/bin:$PATH POWOS_DEVICE=emu
export EMU_AVD=powos-linux EMU_PORT=5586 EMU_DATA_GB=24 EMU_RAM_MB=8192 EMU_CPUS=6
STATE=$HOME/.cache/powos-emu-$EMU_AVD
IMAGES=${POWOS_IMAGES:-/mnt/nas/cdn/powos/android/images/PowOS}
GUEST=/data/powos/root
ADB=${ANDROID_SDK_ROOT:-$HOME/Library/Android/sdk}/platform-tools/adb
a() { "$ADB" -s "emulator-$EMU_PORT" "$@"; }
say() { echo "linux-emu: $*"; }
guest() { a shell "chroot $GUEST /usr/bin/env PATH=/usr/bin:/usr/local/bin HOME=/root LANG=C.UTF-8 bash -c $(printf %q "$1")"; }
session() { a shell "sh /data/powos/powos-session.sh $1"; }

unpack() { local f
  a shell "mkdir -p $GUEST /data/adb/service.d && touch /data/powos/test-device /data/powos/system-tier.off"
  for f in powos-rootfs-base powos-pack-apps; do
    say "unpacking $f"
    gzip -dc "$IMAGES/$f.tar.gz" | a shell -T "tar -xp -C $GUEST"
  done
}
nosve() {
  docker run --rm --platform linux/arm64 -v "$here:/src:ro" -v "$STATE:/out" debian:bookworm-slim sh -c \
    'apt-get -qq update && apt-get -qq install -y gcc libc6-dev >/dev/null && gcc -shared -fPIC -O2 -o /out/nosve.so /src/nosve.c'
  a push "$STATE/nosve.so" "$GUEST/usr/lib/powos-nosve.so" >/dev/null
  a shell "chmod 755 $GUEST/usr/lib/powos-nosve.so; echo /usr/lib/powos-nosve.so > $GUEST/etc/ld.so.preload"
}
packages() {
  # The mounts and the guest's resolv.conf: pacman needs both.
  a push "$ROOT/targets/android/rooted/powos-start.sh" /data/powos/ >/dev/null; a shell "sh /data/powos/powos-start.sh" || true
  # shellcheck disable=SC2016 # expanded in the guest
  guest 'grep -q "^\[powos\]" /etc/pacman.conf || sed -i "0,/^\[core\]/s//[powos]\nSigLevel = Optional TrustAll\nServer = http:\/\/android.pow\/apk\/repo\n\n[core]/" /etc/pacman.conf
    pacman -Sy --noconfirm && pacman -S --noconfirm --needed powos/kwin powos/xwayland-kgsl xterm kcalc'
}
pkg() { local f
  for f in "$@"; do a push "$f" "$GUEST/tmp/" >/dev/null; done
  guest "cd /tmp && pacman -U --noconfirm $(for f in "$@"; do printf '%q ' "./$(basename "$f")"; done)"
  session restart
}

case ${1:-} in
create)
  "$here/emu.sh" create; "$here/emu.sh" start
  unpack; nosve; packages
  PATH=$ROOT/tools/phone/bin:$PATH DEPLOY_NOW=1 "$ROOT/targets/android/rooted/rooted.sh" deploy --silent
  a shell am force-stop com.powos.app; "$here/emu.sh" wake
  "$here/emu.sh" save ;;
pkg) shift; pkg "$@" ;;
check) shift; c=$1; shift; "$here/emu.sh" wake; exec env LOCK_HELD=1 "$ROOT/tools/phone/verify/$c.sh" "$@" ;;
"" | -h | --help) sed -n 2,14p "$0" | sed 's/^# \{0,1\}//'; exit 2 ;;
*) exec "$here/emu.sh" "$@" ;;
esac
