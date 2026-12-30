#!/system/bin/sh
# Installs the rooted-mode scripts pushed to /data/local/tmp by `rooted.sh deploy` (run as root on the phone).
#   /data/powos/powos-start.sh + /data/adb/service.d/powos.sh   mounts + sshd, at every boot
#   /data/powos/powos-session.sh                                the desktop session the PowOS app starts (rooted mode)
#   /data/powos/root/usr/bin/powos-rooted-session               its part inside PowOS
# Plus: patches/andromarchy/0004 for an already installed rootfs (the no-root sudo shim runs commands directly when
# it is real root), and the flag the PowOS app checks for rooted mode (persist.powos.root=1, Magisk's resetprop -p).
set -e
T=/data/local/tmp
R=/data/powos/root
# A test device (tools/emu/linux.sh) never acts as the user's phone: no timers, no adb or VPN upkeep, nothing published.
real_phone() { [ ! -e /data/powos/test-device ]; }
# Every package this deploy needs goes through here. Before 12-23 a failed pacman was ignored: the Wi-Fi reconnected
# in the middle of a deploy, no name resolved for a few seconds, xterm was never installed and the deploy still said
# "deployed" with rc 0. Now: waits (up to 90 s) until the mirror resolves, tries again with fresh databases (Arch Linux
# ARM keeps only the current version of a package), and what is still missing makes the deploy fail at its END - the
# rest is installed as usual. Only the missing packages are installed: naming the present ones too upgraded them past
# their libraries (12-23, fresh databases: android-tools without its protobuf, pyside6 without its shiboken6). A new
# package can still need a newer library than the phone has, so its programs and libraries are checked (ldd).
# PKG_RC 69 = no network (ship.sh then waits and deploys again), 1 = pacman's own failure.
# The unit registry check reads the names from the `pkgs ...` calls; the bare powos-units line below says the pacman
# line itself names none.
# `pkgs -f`: reinstall even when pacman already lists it (its files were removed or replaced by hand).
PKG_RC=0
pkgs() {
  rc=0
  chroot $R /usr/bin/env -i PATH=/usr/bin:/usr/sbin /bin/bash -c '
    need=--needed
    if [ "$1" = -f ]; then need=; shift; else set -- $(pacman -T "$@"); [ $# -gt 0 ] || exit 0; fi
    host=$(sed -n "s|^Server *= *[a-z]*://\([^/:]*\).*|\1|p" /etc/pacman.d/mirrorlist | head -1)
    n=0; until getent hosts "${host:-mirror.archlinuxarm.org}" >/dev/null; do
      n=$((n + 1)); [ $n -lt 30 ] || exit 69; sleep 3; done
    # powos-units:
    pacman -S --noconfirm $need "$@" >/dev/null || pacman -Sy --noconfirm $need "$@" >/dev/null || exit 1
    lost=$(pacman -Qlq "$@" | grep -E "/bin/[^/]+$|\.so[.0-9]*$" | while read -r f; do ldd "$f" 2>/dev/null; done | grep "not found" | sort -u)
    [ -z "$lost" ] || { echo "packages: $* installed but missing libraries: $lost"; exit 1; }
  ' pkgs "$@" || rc=$?
  [ $rc = 0 ] || { PKG_RC=$rc; echo "packages: NOT installed (rc $rc): $*"; }
}
# PowOS's own code: the pushed tree's bin/ -> /usr/bin and lib/ -> /usr/lib/powos, revision stamped, through the ONE
# routine the rootfs build and `powos self apply` use (lib/self-phone.sh self_phone_apply). Before 12-05 only
# hand-picked files were installed and the tree only SEEDED /var/lib/powos/src: lib/mods, common.sh and the rest stayed
# at the 10-28 rootfs while /usr/bin/powos was current (382260f9's vu.sh fix never reached the phone). First, so the
# phone-only installs below land over it and everything run below runs the new code. lib/ai/sandbox is left out: unit
# ai-sandbox swaps it in whole (sources + deps) below. /var/lib/powos/src (the user's edits) is only seeded when absent.
if [ -f $T/powos-src.tar ] && [ -f $T/self-phone.sh ]; then
  . $T/self-phone.sh
  rm -rf $T/powos-src && mkdir -p $T/powos-src
  if [ -e $R/var/lib/powos/src ]; then tar -x -C $T/powos-src -f $T/powos-src.tar bin lib; else tar -x -C $T/powos-src -f $T/powos-src.tar; fi
  [ -e $R/var/lib/powos/src ] || { self_phone_seed $T/powos-src $R && echo "source: seeded /var/lib/powos/src"; }
  rm -rf $T/powos-src/lib/ai/sandbox
  if self_phone_apply $T/powos-src "$(cat $T/powos-src.rev)" $R; then echo "source: bin/ + lib/ applied ($(cut -c1-9 $T/powos-src.rev))"
  else echo "source: FAILED to apply bin/ + lib/ - the phone runs the previous code"; fi
  rm -rf $T/powos-src
else
  echo "source: no powos-src.tar pushed - bin/ and lib/ not updated"
fi
rm -f $T/powos-src.tar $T/powos-src.rev $T/self-phone.sh
install -m 755 $T/powos-start.sh /data/powos/powos-start.sh
mkdir -p /data/adb/service.d
install -m 755 $T/powos-start.sh /data/adb/service.d/powos.sh
install -m 755 $T/powos-session.sh /data/powos/powos-session.sh
install -m 755 $T/powos-run.sh /data/powos/powos-run.sh
# The app's data kept safe (backup/restore/rebase + the hourly light backup powos-start.sh starts); the idle re-base
# runner, which refuses without it. Never `pm uninstall-system-updates com.powos.app` by hand: it wipes the app's data.
install -m 755 $T/powos-appdata.sh /data/powos/powos-appdata.sh
install -m 755 $T/powos-idle-sysupdate.sh /data/powos/powos-idle-sysupdate.sh
# `powos units` for Android's side (Magisk, /data/powos, /data/local/tmp), PowOS's python run from there.
install -m 755 $T/powos-units.sh /data/powos/powos-units.sh
# The VPN client kept running while the phone rests (unit vpn-keep): applied now, and at every boot by powos-start.sh.
install -m 755 $T/powos-vpn-keep.sh /data/powos/powos-vpn-keep.sh
real_phone && sh /data/powos/powos-vpn-keep.sh apply || true
# Each app's own way to the network (unit app-network): only put in place; with no app set to one it does nothing.
install -m 755 $T/powos-appnet.sh /data/powos/powos-appnet.sh
# The Mac's adb key kept authorized (unit adb-mac-key-heal): the guarded heal (that one key, append-only), run at boot by
# its Magisk hook and every 10 min by powos-periodic.sh, and once now. 11-08 the phone dropped the key and every phone
# check waited ~8 h. The key alone is not the whole grant on this Oplus phone (docs/REMOTE-POWOS.md, adb authorization).
install -m 755 $T/adb-key-heal.sh /data/powos/adb-key-heal.sh
install -m 755 $T/powos-adbkey-heal.sh /data/adb/service.d/powos-adbkey-heal.sh
real_phone && sh /data/powos/adb-key-heal.sh || true
# The phone's timers (unit powos-periodic: App API health every 10 min, units published every 15): restarted onto
# the new copy (started at every boot by powos-start.sh).
install -m 755 $T/powos-periodic.sh /data/powos/powos-periodic.sh
sh /data/powos/powos-periodic.sh stop
real_phone && (setsid sh /data/powos/powos-periodic.sh run > /dev/null 2>&1 < /dev/null &) || true
install -m 755 $T/powos-rooted-session $R/usr/bin/powos-rooted-session
install -m 755 $T/powos-session-locale $R/usr/bin/powos-session-locale
# The running session's language compiled now (its apps restarted after this find it), not only at the next session start.
SL=$(tr '\0' '\n' < /proc/$(cat /data/powos/session.pid 2>/dev/null)/environ 2>/dev/null | sed -n 's/^LANG=//p')
[ -n "$SL" ] && chroot $R /usr/bin/env -i PATH=/usr/bin:/usr/sbin /usr/bin/powos-session-locale "$SL" || true
install -m 755 $T/powos-android-app $R/usr/local/bin/powos-android-app
install -m 755 $T/powos-android-tasks $R/usr/local/bin/powos-android-tasks
# PowOS's apps for Android: the PowOS app's drawer, search and Android shortcuts (it runs this, rooted mode).
install -m 755 $T/powos-apps-export $R/usr/local/bin/powos-apps-export
# ...kept current when kded6 rebuilds KSycoca (inotify, nothing polls), and Plasma itself as an app in that drawer.
install -m 755 $T/powos-apps-watch $R/usr/local/bin/powos-apps-watch
install -m 644 $T/powos-apps-watch.desktop $R/etc/xdg/autostart/powos-apps-watch.desktop
install -Dm 644 $T/powos-plasma/org.powos.plasma.desktop $R/usr/share/applications/org.powos.plasma.desktop
# Plasma's notifications in PowOS's shade and the clipboard both ways (D-Bus signals + inotify, nothing polls).
install -m 755 $T/powos-plasma-bridge $R/usr/local/bin/powos-plasma-bridge
install -m 644 $T/powos-plasma-bridge.desktop $R/etc/xdg/autostart/powos-plasma-bridge.desktop
# A PowOS app tapped on Android opens in its own Android task, like a phone app (the PowOS app runs this).
install -m 755 $T/powos-open-task $R/usr/local/bin/powos-open-task
# Another machine's Linux app as a PowOS window over waypipe (unit waypipe; docs/research/native-window-remoting.md §8.8).
install -m 755 $T/powos-remote-app $R/usr/local/bin/powos-remote-app
# A swiped window task's app ends (KWin 0042 "quit" runs it 3 s after closing the window, if it's still there).
install -m 755 $T/powos-app-quit $R/usr/local/bin/powos-app-quit
install -m 644 $T/powos-android-tasks.desktop $R/etc/xdg/autostart/powos-android-tasks.desktop
# Links open in the phone's own browser (Android's default, Chrome) - the PowOS app's OpenSpool: powos-android-open,
# the user's http/https handler (their mimeapps.list, which outranks every other default) and every shell's $BROWSER.
install -m 755 $T/powos-android-open $R/usr/local/bin/powos-android-open
install -m 644 $T/powos-android-open.desktop $R/usr/share/applications/powos-android-open.desktop
printf '%s\n' '# PowOS rooted mode (rooted/powos-deploy.sh): links open in the phone'"'"'s own browser.' \
  'export BROWSER=powos-android-open' > $R/etc/profile.d/60-powos-browser.sh
M=$R/home/powos/.config/mimeapps.list
mkdir -p $R/home/powos/.config && touch $M
grep -q '^\[Default Applications\]' $M || printf '[Default Applications]\n' >> $M
# The image's GNU sed (Android's toybox sed differs on `a`), by full path: chroot keeps Android's PATH, which has no
# /usr/bin ("exec sed: No such file" stopped every rooted deploy here from 10-29 to 10-30).
for s in http https; do
  chroot $R /usr/bin/sed -i "/^x-scheme-handler\/$s=/d; /^\[Default Applications\]/a x-scheme-handler/$s=powos-android-open.desktop" \
    /home/powos/.config/mimeapps.list
done
chown $(stat -c %u /data/data/com.powos.app):$(stat -c %u /data/data/com.powos.app) $M
# Linux apps the size of Android apps' windows: the output scale, set once by the session (powos-rooted-session) - and
# here in the running session, once (it does nothing after its first run: the scale is the user's then).
install -m 755 $T/powos-output-scale $R/usr/local/bin/powos-output-scale
[ -f /data/powos/session.pid ] && WAYLAND_DISPLAY=wayland-0 sh /data/powos/powos-run.sh powos-output-scale || true
# The session's NetworkManager stand-in (Andromarchy's, with the D-Bus ObjectManager libnm needs: without it libnm saw
# no NetworkManager and Steam's login waited 10-20 s for a network at every start). A changed one replaces the running
# one at once, with the environment the session gave it (powos-rooted-session starts it as root on the system bus).
if ! cmp -s $T/android-nm $R/usr/local/bin/android-nm; then
  install -m 755 $T/android-nm $R/usr/local/bin/android-nm
  if pkill -f 'python3 /usr/local/bin/android-nm' 2>/dev/null; then
    chroot $R /usr/bin/env -i HOME=/home/powos XDG_RUNTIME_DIR=/run/powos-app PATH=/usr/local/bin:/usr/bin:/usr/sbin \
      DBUS_SYSTEM_BUS_ADDRESS=unix:path=/run/powos-app/system_bus DBUS_SESSION_BUS_ADDRESS=unix:path=/run/powos-app/bus \
      setsid -f sh -c 'exec android-nm >> /run/powos-app/android-nm.log 2>&1' < /dev/null > /dev/null 2>&1
  fi
fi
rm -f $R/usr/local/bin/omarchy-dns  # android-nm alone writes resolv.conf
# The phone's controller (Steam Deck over uhid) and the focus watcher, which the session starts (powos-rooted-session).
install -m 755 $T/powos-play $R/usr/bin/powos-play
install -m 755 $T/powos-pack $R/usr/bin/powos-pack
install -m 755 $T/powos-progress $R/usr/bin/powos-progress
install -m 755 $T/powos-steam $R/usr/bin/powos-steam
install -m 755 $T/powos-padd $R/usr/bin/powos-padd
install -m 755 $T/powos-focus-watch $R/usr/bin/powos-focus-watch
# Android's keyboard for X11 apps' text fields (unit x11-ime-bridge): IBus with powos-ime-bridge as its panel, started
# by the session's autostart (ours replaces the image's ibus.desktop), and the IBus environment for every app.
install -m 755 $T/powos-ime-bridge $R/usr/bin/powos-ime-bridge
install -Dm 644 $T/powos-ime-bridge.desktop $R/etc/xdg/autostart/ibus.desktop
install -Dm 644 $T/powos-plasma/powos-ime.sh $R/etc/xdg/plasma-workspace/env/ibus.sh
install -Dm 644 $T/powos-plasma/powos-ime.sh $R/etc/profile.d/60-powos-ime.sh
# The panel's launcher as the full-screen app grid (Application Dashboard), once per user (bin/powos-panel-phone;
# KWin's swipe-up on the desktop/taskbar opens the same launcher). Part of the PowOS image; installed here too so a
# rooted phone whose rootfs came from an older image has it.
install -m 755 $T/powos-panel-phone $R/usr/bin/powos-panel-phone
install -m 644 $T/powos-panel-phone.desktop $R/etc/xdg/autostart/powos-panel-phone.desktop
# Left twice on an empty prompt in a tmux session: back to its session picker (config/etc/profile.d, as the image).
install -Dm 644 $T/60-powos-picker-key.sh $R/etc/profile.d/60-powos-picker-key.sh
rm -f $T/powos-panel-phone $T/powos-panel-phone.desktop $T/60-powos-picker-key.sh
# The desktop over Android's wallpaper (as install-powos-android.sh): transparent wallpaper + its update script.
W=$R/usr/share/plasma/wallpapers/org.powos.transparent
install -Dm 644 $T/powos-plasma/org.powos.transparent/metadata.json $W/metadata.json
install -Dm 644 $T/powos-plasma/org.powos.transparent/contents/ui/main.qml $W/contents/ui/main.qml
install -Dm 644 $T/powos-plasma/powos-transparent-desktop.js \
  $R/usr/share/plasma/shells/org.kde.plasma.desktop/contents/updates/powos-transparent-desktop.js
# The phone's Android apps as a category of their own in the application menu (as install-powos-android.sh).
install -Dm 644 $T/powos-plasma/menus/powos-android.menu $R/etc/xdg/menus/applications-merged/powos-android.menu
install -Dm 644 $T/powos-plasma/menus/powos-android.directory $R/usr/share/desktop-directories/powos-android.directory
K=$R/usr/share/kwin/scripts/powos-translucent-desktop
install -Dm 644 $T/powos-plasma/powos-translucent-desktop/metadata.json $K/metadata.json
install -Dm 644 $T/powos-plasma/powos-translucent-desktop/contents/code/main.js $K/contents/code/main.js
# Window edges a finger can grab (see the file).
install -Dm 644 $T/powos-plasma/breezerc $R/etc/xdg/breezerc
# No KDE splash under the app's own (as install-powos-android.sh; a rootfs from an older image lacks it).
printf '[KSplash]\nEngine=none\nTheme=None\n' > $R/etc/xdg/ksplashrc
rm -rf $T/powos-plasma
# PowOS's desktop widgets, as the image installs them (Containerfile: desktop/plasmoid -> /usr/share/plasma/plasmoids).
# powos-units: /data/powos/root/usr/share/plasma/plasmoids/com.powos.*
cp -a $T/powos-plasmoids/. $R/usr/share/plasma/plasmoids/
rm -rf $T/powos-plasmoids
# FEX's config (as the fex-emu package installs it): RootFS + thunks, GPU on, ALSA off (see pkgs/fex-emu/PKGBUILD).
install -Dm644 $T/fex-Config.json $R/usr/share/fex-emu/Config.json
install -Dm644 $T/fex-thunks.json $R/usr/share/fex-emu/thunks.json
rm -f $T/fex-Config.json $T/fex-thunks.json
rm -f $T/powos-start.sh $T/powos-session.sh $T/powos-run.sh $T/powos-rooted-session $T/powos-android-app $T/powos-android-tasks \
  $T/powos-units.sh $T/powos-vpn-keep.sh $T/powos-appnet.sh $T/powos-periodic.sh $T/powos-appdata.sh $T/powos-idle-sysupdate.sh \
  $T/adb-key-heal.sh $T/powos-adbkey-heal.sh \
  $T/powos-android-tasks.desktop $T/powos-padd $T/powos-focus-watch $T/powos-apps-export $T/powos-open-task $T/powos-remote-app \
  $T/powos-apps-watch $T/powos-apps-watch.desktop $T/powos-plasma-bridge $T/powos-plasma-bridge.desktop \
  $T/powos-ime-bridge $T/powos-ime-bridge.desktop $T/powos-output-scale $T/android-nm \
  $T/powos-android-open $T/powos-android-open.desktop $T/powos-app-quit

# The user: powos, as on every PowOS (password powos, sudo through wheel). Its uid is the PowOS app's Android uid:
# the app's run dir (display socket, phone state) is then the user's own, as XDG_RUNTIME_DIR should be. Re-run
# after reinstalling the app (new Android uid). Arch Linux ARM's default user alarm goes, as in the VM build.
# Steam Input gives a game the controller as its own virtual pad, written to /dev/uinput; on Android that is
# root:uhid 0660 (SteamOS lets the desktop user write it, by udev rule; there's no udev here). So powos joins a group
# "uhid" with Android's gid - Android's node stays as it is. Without it Steam logs "Couldn't initialize virtual
# gamepad: Couldn't open /dev/uinput for writing" and games get no controller.
# The same for the game's side: the pad Steam Input writes to /dev/uinput turns up as /dev/input/eventN, created by
# Android's kernel as root:input(Android's gid 1004) 0660 - and games (Proton's winebus/SDL, native SDL) open that
# node as powos. With no udev to hand it over, PowOS's "input" group takes Android's input gid, so powos (in it, as on
# any desktop) can read every pad node the moment it appears. Without it Steam shows the controller, but games see
# none ("controller doesn't do anything in games", 2026-10-20). Running processes keep their old groups: restart Steam.
U=$(stat -c %u /data/data/com.powos.app)
UHID=$(stat -c %g /dev/uinput)
INPUT=$(stat -c %g /dev/input/event0)
chroot $R /usr/bin/env -i PATH=/usr/bin:/usr/sbin /bin/bash -s "$U" "$UHID" "$INPUT" <<'EOF'
u=$1 uhid=$2 input=$3
getent group uhid >/dev/null || groupadd -g "$uhid" uhid
[ "$(getent group uhid | cut -d: -f3)" = "$uhid" ] || groupmod -g "$uhid" uhid
getent group input >/dev/null || groupadd -g "$input" input
old=$(getent group input | cut -d: -f3)
if [ "$old" != "$input" ]; then
  groupmod -g "$input" input
  find / -xdev -gid "$old" -exec chgrp -h input {} + 2>/dev/null   # files that had the old number
fi
id alarm >/dev/null 2>&1 && userdel -r alarm 2>/dev/null
sed -i "/^android:x:$u:/d" /etc/passwd            # the no-root engine's name for the app uid (session/first-boot.sh)
getent group powos >/dev/null || groupadd -g "$u" powos
[ "$(getent group powos | cut -d: -f3)" = "$u" ] || groupmod -g "$u" powos
if ! id powos >/dev/null 2>&1; then
  useradd -m -u "$u" -g powos -s /bin/bash powos && echo powos:powos | chpasswd
elif [ "$(id -u powos)" != "$u" ]; then
  usermod -u "$u" powos
fi
usermod -aG wheel,video,audio,input,uhid powos
echo '%wheel ALL=(ALL:ALL) ALL' > /etc/sudoers.d/10-wheel && chmod 440 /etc/sudoers.d/10-wheel
echo "user powos uid $u"
EOF

# Android apps as PowOS windows (powos-android-app: scrcpy through adb to the phone itself, 127.0.0.1:5555 - adbd
# listens there with persist.adb.tcp.port, rooted.sh wifi). The phone never shows its "Allow USB debugging?" prompt
# for a connection from itself, so PowOS's adb key is authorized here directly (the same as "Always allow";
# revoke: remove its line from /data/misc/adb/adb_keys).
pkgs scrcpy android-tools pyside6 foot fzf ibus libnm openal xterm
chroot $R /usr/bin/env -i PATH=/usr/bin:/usr/sbin /bin/bash -c '
  [ -f /home/powos/.android/adbkey.pub ] || setpriv --reuid=powos --regid=powos --init-groups -- \
    env HOME=/home/powos adb keygen /home/powos/.android/adbkey >/dev/null 2>&1'
K=$R/home/powos/.android/adbkey.pub
if [ -f $K ] && ! grep -qF "$(cat $K)" /data/misc/adb/adb_keys 2>/dev/null; then
  { cat $K; echo; } >> /data/misc/adb/adb_keys && chown system:shell /data/misc/adb/adb_keys && chmod 640 /data/misc/adb/adb_keys
  echo "adb: PowOS's key authorized"
fi
[ "$(getprop persist.adb.tcp.port)" = 5555 ] || setprop persist.adb.tcp.port 5555

# Rootless containers (podman/distrobox) as powos: newuidmap/newgidmap need their file capabilities (Arch ships them
# with setcap; the rootfs tarball lost them), and podman must leave cgroups alone (Android owns /sys/fs/cgroup) and
# log to a file (no journald).
pkgs podman distrobox fuse-overlayfs
chroot $R /usr/bin/env -i PATH=/usr/bin:/usr/sbin /bin/sh -c '
  setcap cap_setuid+ep /usr/bin/newuidmap && setcap cap_setgid+ep /usr/bin/newgidmap'
# distrobox shares the host's PID namespace by default, which podman refuses without cgroups: its own instead.
mkdir -p $R/etc/distrobox
grep -qs '^unshare_process=1' $R/etc/distrobox/distrobox.conf ||
  printf '%s\n' '# PowOS rooted mode (rooted/powos-deploy.sh): no cgroups for containers -> a private PID namespace.' \
    'unshare_process=1' >> $R/etc/distrobox/distrobox.conf
# The kernel refuses rootless overlayfs on Android's f2fs data partition; fuse-overlayfs does the same in userspace.
C=$R/home/powos/.config/containers
mkdir -p $C && printf '%s\n' '# PowOS rooted mode (rooted/powos-deploy.sh): no rootless kernel overlayfs on f2fs.' \
  '[storage]' 'driver = "overlay"' '[storage.options.overlay]' 'mount_program = "/usr/bin/fuse-overlayfs"' \
  > $C/storage.conf && chown -R $U:$U $R/home/powos/.config
mkdir -p $R/etc/containers/containers.conf.d
printf '%s\n' '# PowOS rooted mode on Android (rooted/powos-deploy.sh): Android owns the cgroups; no journald.' \
  '[containers]' 'cgroups = "disabled"' '# /dev/net/tun is Android'"'"'s VPN device (not for apps): containers use the phone'"'"'s network.' 'netns = "host"' '# No IPC namespace without System V IPC (Android'"'"'s kernel has neither).' 'ipcns = "host"' 'log_driver = "k8s-file"' '[engine]' 'cgroup_manager = "cgroupfs"' 'events_logger = "file"' \
  > $R/etc/containers/containers.conf.d/50-powos-phone.conf

# The no-root engine's sudo shim (fakeroot) first on PATH would shadow the real sudo: rooted mode has real root.
# Moved aside, not deleted; the no-root app's own rootfs keeps it.
S=$R/usr/local/bin/sudo
[ -f $S ] && mv $S $S.noroot-engine && echo "sudo: real sudo (shim moved to $S.noroot-engine)"
# Same for bubblewrap (Steam's pressure-vessel, Flatpak): the no-root engine's bwrap stand-in replaced
# /usr/bin/bwrap with a link to it; rooted mode has user namespaces (powos-session.sh: pivot_root, and a kernel with
# CONFIG_USER_NS - targets/native/config/gki/namespaces.config), so the real one goes back.
B=$R/usr/local/bin/bwrap
if [ -f $B ] || [ ! -e $R/usr/bin/bwrap ]; then
  [ -f $B ] && mv $B $B.noroot-engine
  rm -f $R/usr/bin/bwrap
  sed -i '/^NoExtract = usr\/bin\/bwrap$/d' $R/etc/pacman.conf   # the no-root engine kept pacman from installing it
  pkgs -f bubblewrap
  echo "bwrap: real bubblewrap (shim moved to $B.noroot-engine)"
fi
# The Agents view's reporter (lib/ai/agents, docs/AGENTS-VIEW-DESIGN.md Phase 1): the hook and powos-agentsd, and
# comms writing the view's feed. The hooks go into the powos user's own Claude settings, next to whatever is there
# (install-hooks.py keeps the rest; a backup of the file as it was, once), so every claude in PowOS reports - the
# manager and hand-started sessions alike. Async: they never hold a tool call up - but for the approval hook
# (powos-agent-ask: Allow / Deny from the phone), which waits up to 60 s for an answer and then lets Claude ask at its
# terminal as it would have. Undo: install-hooks.py ... --remove.
A=$R/usr/lib/powos/ai/agents
mkdir -p $A
install -m 755 $T/powos-agents/powos-agent-hook $T/powos-agents/powos-agent-ask $T/powos-agents/powos-agentsd \
  $T/powos-agents/install-hooks.py $T/powos-agents/powos-agents-cli $A/
install -m 644 $T/powos-agents/claude-hooks.json $A/claude-hooks.json
install -m 755 $T/comms-mcp.py $R/usr/lib/powos/ai/comms/comms-mcp.py
# The manager (unit ai-manager): PowOS AI's chat starts a turn of it per message.
if [ -d $T/powos-manager ]; then
  mkdir -p $R/usr/lib/powos/ai/manager
  # Every file of it: fleet_login.py (the native Claude sign-in, `powos manager --fleet-login`) was left out when only
  # manager.py + manager.sh were named, so the sign-in's Login stopped at once ("the sign-in stopped - try again").
  # And every file, not a *.py/*.sh glob: the glob skipped the extensionless powos-device-context (added 11-09), so the
  # 16:55 deploy put a manager.sh that runs it next to no such file -> every PowAI turn "exit 127" (11-09 22:20).
  for f in $T/powos-manager/*; do [ -f "$f" ] && install -m 644 "$f" $R/usr/lib/powos/ai/manager/; done
fi
# powos-where (tools/agents/where) + its pack: the manager's code retrieval over the phone's source (unit ai-manager).
[ -f $T/powos-where ] && install -m 755 $T/powos-where $R/usr/bin/powos-where
[ -f $T/where.pack ] && mkdir -p $R/usr/share/powos && install -m 644 $T/where.pack $R/usr/share/powos/where.pack
[ -f $T/manager-agent.conf ] && mkdir -p $R/etc/powos/ai/agents/manager &&
  install -m 644 $T/manager-agent.conf $R/etc/powos/ai/agents/manager/agent.conf
rm -rf $T/powos-agents $T/comms-mcp.py $T/powos-manager $T/powos-where $T/where.pack $T/manager-agent.conf
# The manager's TypeScript sandbox (unit ai-sandbox): its sources plus its deps from its lock, which rooted.sh built
# (sandbox.sh setup, stamped) - unpacked beside the old one, then swapped in whole (a running sandbox server keeps
# what it loaded). PowOS's bun runs it; manager.sh wires it in when `powos sandbox status` says deps ok.
# powos-units: /data/powos/root/usr/lib/powos/ai/sandbox
if [ -f $T/powos-sandbox.tar.gz ]; then
  S=$R/usr/lib/powos/ai
  rm -rf $S/.sandbox.new $S/.sandbox.old && mkdir -p $S/.sandbox.new
  if tar -xzf $T/powos-sandbox.tar.gz -C $S/.sandbox.new && [ -f $S/.sandbox.new/sandbox/node_modules/.powos-lock ]; then
    chown -R 0:0 $S/.sandbox.new && chmod -R a+rX,go-w $S/.sandbox.new
    [ -d $S/sandbox ] && mv $S/sandbox $S/.sandbox.old
    mv $S/.sandbox.new/sandbox $S/sandbox
    echo "sandbox: $(du -sh $S/sandbox | cut -f1) in /usr/lib/powos/ai/sandbox"
  else
    echo "sandbox: the tarball didn't unpack - the old one kept"
  fi
  rm -rf $S/.sandbox.new $S/.sandbox.old $T/powos-sandbox.tar.gz
fi
# App API's runtime (unit app-api, docs/APP-API-CAPTURE.md 1b.0): appcap_*.py and the example specs, run by the system
# tier's app-api service (lib/apps/services/app-api.json: appcap_serve.py on 127.0.0.1:3411, port-locked).
if [ -d $T/powos-app-api ]; then
  rm -rf $R/usr/lib/powos/app-api && mkdir -p $R/usr/lib/powos/app-api/examples $R/usr/lib/powos/app-api/sample
  install -m 644 $T/powos-app-api/*.py $R/usr/lib/powos/app-api/
  # Its health check (unit app-api-health), run at boot and every 10 min by powos-periodic.sh.
  [ -f $T/powos-app-api/health-check.sh ] && install -m 755 $T/powos-app-api/health-check.sh $R/usr/lib/powos/app-api/
  install -m 644 $T/powos-app-api/examples/*.appcap.json $R/usr/lib/powos/app-api/examples/
  if ls $T/powos-app-api/sample/*.openapi.json >/dev/null 2>&1; then
    install -m 644 $T/powos-app-api/sample/*.openapi.json $R/usr/lib/powos/app-api/sample/
  fi
  rm -rf $T/powos-app-api
  # The service loaded its routes at start: new files under a running appcap_serve.py gave "no such route" for every
  # new endpoint (+ add app, 2026-10-24). The system tier's supervisor restarts a service that exits.
  pkill -f 'python3 /usr/lib/powos/app-api/appcap_serve.py' 2>/dev/null && echo "app-api: service restarted onto the new files"
fi
chroot $R /usr/bin/env -i PATH=/usr/bin:/usr/sbin /usr/bin/setpriv --reuid=powos --regid=powos --init-groups -- \
  /usr/bin/env HOME=/home/powos python3 /usr/lib/powos/ai/agents/install-hooks.py /home/powos/.claude/settings.json \
  --command "POWOS_AGENTS_HOST=phone /usr/lib/powos/ai/agents/powos-agent-hook" \
  --ask "POWOS_AGENTS_HOST=phone /usr/lib/powos/ai/agents/powos-agent-ask" \
  --backup /home/powos/.claude/settings.json.bak-agents-view
# PowOS apps (docs/POWOS-APPS-FEASIBILITY.md): SpacetimeDB (our package of the official aarch64 binaries, pinned), the
# runtime switch + the system tier's supervisor + the app CLI (lib/apps -> /usr/lib/powos/apps), the service manifests,
# the registry's module, and the CLI's front doors (`powos app`, `powos config app-runtime`). The system tier starts
# from powos-start.sh (at boot, and now); its data and settings are the user's, under /var/lib/powos.
A=$T/powos-apps
# older <pkgname> <file>: true when <file> is older than the installed <pkgname>. A deploy installs the newest build in
# ITS checkout's out/pkgs, which can be an old one: it downgraded xwayland-kgsl 24.1.13-2 -> -1 (friction f29,
# 2026-10-23). Never downgrade here; POWOS_ALLOW_DOWNGRADE=1 to mean it.
older() {
  local have want; have=$(chroot $R /usr/bin/pacman -Q "$1" 2>/dev/null | cut -d' ' -f2); [ -n "$have" ] || return 1
  want=$(basename "$2" | sed -E "s/^$1-//; s/-[^-]+\.pkg\.tar\..*$//")
  [ "${POWOS_ALLOW_DOWNGRADE:-0}" != 1 ] && [ "$(chroot $R /usr/bin/vercmp "$want" "$have")" -lt 0 ] &&
    echo "$1: keeping $have (this deploy's package is older: $want)"
}
if [ -d $A ]; then
  # powos-units: pkg:spacetimedb
  for p in $A/spacetimedb-*.pkg.tar.*; do
    [ -e "$p" ] || continue; older spacetimedb "$p" && continue
    # --ask 4: the patched build replaces spacetimedb-bin (pacman's "remove the conflicting package?" answered yes).
    cp "$p" $R/tmp/ && chroot $R /usr/bin/env -i PATH=/usr/bin:/usr/sbin /bin/sh -c "pacman -U --noconfirm --ask 4 --needed /tmp/${p##*/} >/dev/null && rm -f /tmp/${p##*/}" &&
      echo "spacetimedb: $(chroot $R /usr/bin/spacetime --version 2>/dev/null | head -1)"
  done
  # The desktop's Xwayland, our package (pkgs/xwayland-kgsl), in /usr/local/bin ahead of Arch's: --overwrite takes over
  # the copy an older rootfs's build left there unowned. The running session keeps its Xwayland until it restarts.
  # powos-units: pkg:xwayland-kgsl
  for p in $A/xwayland-kgsl-*.pkg.tar.*; do
    [ -e "$p" ] || continue; older xwayland-kgsl "$p" && continue
    cp "$p" $R/tmp/ && chroot $R /usr/bin/env -i PATH=/usr/bin:/usr/sbin /bin/sh -c "pacman -U --noconfirm --needed --overwrite /usr/local/bin/Xwayland /tmp/${p##*/} >/dev/null && rm -f /tmp/${p##*/}" &&
      echo "xwayland-kgsl: $(chroot $R /usr/bin/pacman -Q xwayland-kgsl 2>/dev/null)"
  done
  # Turnip, our package (pkgs/vulkan-freedreno-kgsl): --ask 4 replaces Arch's vulkan-freedreno (whose files the rootfs
  # build had overwritten with the same lfdevs Mesa). New Vulkan processes load it; a running game keeps its copy.
  # powos-units: pkg:vulkan-freedreno-kgsl
  for p in $A/vulkan-freedreno-kgsl-*.pkg.tar.*; do
    [ -e "$p" ] || continue; older vulkan-freedreno-kgsl "$p" && continue
    cp "$p" $R/tmp/ && chroot $R /usr/bin/env -i PATH=/usr/bin:/usr/sbin /bin/sh -c "pacman -U --noconfirm --ask 4 --needed /tmp/${p##*/} >/dev/null && rm -f /tmp/${p##*/}" &&
      echo "vulkan-freedreno-kgsl: $(chroot $R /usr/bin/pacman -Q vulkan-freedreno-kgsl 2>/dev/null)"
  done
  # KWin, our package (pkgs/kwin: the Anland backend). The running session keeps its KWin until it restarts.
  # powos-units: pkg:kwin
  for p in $A/kwin-*.pkg.tar.*; do
    [ -e "$p" ] || continue; older kwin "$p" && continue
    cp "$p" $R/tmp/ && chroot $R /usr/bin/env -i PATH=/usr/bin:/usr/sbin /bin/sh -c "pacman -U --noconfirm --needed /tmp/${p##*/} >/dev/null && rm -f /tmp/${p##*/}" &&
      echo "kwin: $(chroot $R /usr/bin/pacman -Q kwin 2>/dev/null)"
  done
  # waypipe and socat, our packages (pkgs/waypipe: 0.11.3 + the ARGB video patch; pkgs/socat: built on the rootfs's
  # openssl 3): remote Linux windows on KWin over TCP (docs/research/native-window-remoting.md §8.7). Tools; nothing
  # runs until something starts them.
  # steam (pkgs/steam): a running Steam keeps its environment; the new one applies from its next start.
  # powos-units: pkg:waypipe pkg:socat pkg:steam
  for n in socat waypipe steam; do
    for p in $A/$n-[0-9]*.pkg.tar.*; do
      [ -e "$p" ] || continue; older $n "$p" && continue
      cp "$p" $R/tmp/ && chroot $R /usr/bin/env -i PATH=/usr/bin:/usr/sbin /bin/sh -c "pacman -U --noconfirm --needed /tmp/${p##*/} >/dev/null && rm -f /tmp/${p##*/}" &&
        echo "$n: $(chroot $R /usr/bin/pacman -Q $n 2>/dev/null)"
    done
  done
  L=$R/usr/lib/powos/apps
  mkdir -p $L/services $L/registry
  # powos-container: containers with hard limits in Android's cgroups (docs/PHONE-KERNEL-CONTAINERS.md section 12;
  # `powos containers run`, the runtime's container mode). It installs its OCI hooks itself on first use.
  # powos-units: /data/powos/root/usr/lib/powos/apps/powos-runtime /data/powos/root/usr/lib/powos/apps/powos-supervisor /data/powos/root/usr/lib/powos/apps/powos-app /data/powos/root/usr/lib/powos/apps/powos-container /data/powos/root/usr/lib/powos/apps/powos-units /data/powos/root/usr/bin/powos-runtime /data/powos/root/usr/bin/powos-supervisor /data/powos/root/usr/bin/powos-app /data/powos/root/usr/bin/powos-container /data/powos/root/usr/bin/powos-units
  for f in powos-runtime powos-supervisor powos-app powos-container powos-units; do install -m 755 $A/$f $L/$f; ln -sf /usr/lib/powos/apps/$f $R/usr/bin/$f; done
  # powos-units: /data/powos/root/usr/lib/powos/apps/powos-platform /data/powos/root/usr/bin/pow-compose
  install -m 755 $A/powos-platform $L/powos-platform
  install -m 755 $A/pow-compose $R/usr/bin/pow-compose
  # powos-container's autosleep (section 13) and the never-sleep list + manifest key every sleeper shares: modules,
  # loaded from next to powos-container. Their unit manifests come with the rest (units/phone, below).
  for f in powos-autosleep powos-sleep-common; do install -m 755 $A/$f $L/$f; done
  # Unified sleep (docs/UNIFIED-SLEEP.md): `powos sleep`, the system-tier sleeper (powos-start.sh starts it) and the
  # session's GUI watcher with its KWin script (powos-rooted-session starts it).
  # A changed GUI watcher is restarted (TERM thaws what it froze; the session's `keep` starts the new file): before
  # 12-25 the running one kept the old code until the next session.
  cmp -s $A/powos-sleep-gui $L/powos-sleep-gui && sg_new= || sg_new=1
  for f in powos-sleep powos-sleepd powos-sleep-gui; do install -m 755 $A/$f $L/$f; done
  # No `-TERM`: with it Android's toybox pkill never restarted the watcher (12-27); TERM is its default.
  [ -n "$sg_new" ] && pkill -f '^python3 /usr/bin/powos-sleep-gui' && echo "sleep-gui: restarted onto the new file"
  # `powos glasses` (docs/GLASSES.md): the smart glasses the app drives, through its run dir.
  install -m 755 $A/powos-glasses $L/powos-glasses
  # `powos pet` (the pet on home, the local.pet app): speaks through the app's module.
  install -m 755 $A/powos-pet $L/powos-pet
  # Account sync (unit powos-account-sync; its manifest comes with the services below, so the supervisor starts it):
  # apps' account-scoped tables on every device of the owner (docs/REMOTE-POWOS.md section 2.5). A running one is
  # restarted onto the new file.
  install -m 755 $A/powos-account-sync $L/powos-account-sync
  pkill -f 'python3 /usr/lib/powos/apps/powos-account-sync run' 2>/dev/null && echo "account-sync: restarted onto the new file"
  # `powos terms` (the AI page's terminals: every linked host's tmux sessions, view-first) and `powos transcribe` (speech
  # to text on stt.pow). bin/powos runs both from here; test-powos-dispatch.py fails on a subcommand whose file no
  # deploy installs (2026-11-01: `powos terms list` failed on the phone, so the page showed only its own tmux).
  for f in powos-terms powos-transcribe powos-progress-cli; do install -m 755 $A/$f $L/$f; done
  # `powos ps5` (docs/PS-REMOTE.md, unit ps5-cli): PS5 Remote Play through chiaki-ng - find the PS5, the pairing guide;
  # it reads the upstream pin next to it (upstream/chiaki-ng.json). On the phone chiaki-ng itself is the PowApps APK.
  install -m 755 $A/powos-ps5 $L/powos-ps5
  mkdir -p $L/upstream && install -m 644 $A/upstream/chiaki-ng.json $L/upstream/chiaki-ng.json
  # `powos compose` (docs/COMPOSER.md): widgets made from building blocks, and the one module every composition runs
  # (apps/composed: its source, and its build when rooted.sh had one - then nothing builds per composition).
  install -m 755 $A/powos-compose $L/powos-compose
  if [ -d $A/composed ]; then rm -rf $L/composed && cp -r $A/composed $L/composed && chmod -R a+rX $L/composed; fi
  # powos-units: /data/powos/root/usr/bin/powos-sleepd /data/powos/root/usr/bin/powos-sleep-gui
  for f in powos-sleepd powos-sleep-gui; do ln -sf /usr/lib/powos/apps/$f $R/usr/bin/$f; done
  rm -rf $L/sleep && cp -r $A/sleep $L/sleep && chmod -R a+rX $L/sleep
  # Their unit manifests come with the rest (units/phone, below).
  install -m 644 $A/services/*.json $L/services/
  # A service manifest the running supervisor doesn't run yet (a new one, e.g. powos-account-sync) starts now, not at
  # the next boot (11-25: account sync was installed and never ran): SIGUSR1 makes the supervisor load new manifests.
  # One from before 11-25 doesn't: it is stopped and started again on the new file (rooted.sh system stop + on: ~1 s
  # without SpacetimeDB and the other services; the desktop session, its apps and Steam keep running).
  sys_ids() { for f in $L/services/*.json; do sed -n 's/^ *"id": *"\([^"]*\)".*/\1/p' "$f" | head -1; done; }
  sys_missing() { for i in $(sys_ids); do grep -q "\"id\": \"$i\"" $R/run/powos-system/status.json 2>/dev/null || echo "$i"; done; }
  sup=$(cat $R/run/powos-system/supervisor.pid 2>/dev/null || true)
  if [ ! -e /data/powos/system-tier.off ] && [ -n "$sup" ] && grep -q powos-supervisor /proc/$sup/cmdline 2>/dev/null && [ -n "$(sys_missing)" ]; then
    kill -USR1 "$sup"
    for _ in $(seq 30); do [ -z "$(sys_missing)" ] && break; sleep 0.5; done
    if [ -n "$(sys_missing)" ]; then
      echo "system tier: restarting the supervisor for $(sys_missing | tr '\n' ' ')(it predates loading new manifests)"
      kill "$sup"
      for _ in $(seq 40); do [ -d /proc/$sup ] || break; sleep 0.25; done
      sh /data/powos/powos-start.sh
      for _ in $(seq 40); do [ -z "$(sys_missing)" ] && break; sleep 0.5; done
    fi
    [ -z "$(sys_missing)" ] && echo "system tier: every service manifest running" || echo "system tier: not running yet: $(sys_missing | tr '\n' ' ')"
  fi
  # The device agent (unit powos-deviced; its manifest came with the services above, so the supervisor starts it):
  # `powos devices` runs it from here. A running one is restarted onto the new file (the supervisor restarts it).
  # powos-units: /data/powos/root/usr/lib/powos/devices
  if [ -f $A/devices/powos-deviced ]; then
    mkdir -p $R/usr/lib/powos/devices && install -m 755 $A/devices/powos-deviced $R/usr/lib/powos/devices/powos-deviced
    pkill -f 'python3 /usr/lib/powos/devices/powos-deviced serve' 2>/dev/null && echo "deviced: restarted onto the new file"
  fi
  # Dolphin's places (unit dolphin-places): the phone's storage and the owner's devices in the sidebar, started by the
  # session's autostart (a running one moves onto the new file at the next login).
  if [ -f $A/devices/powos-places ]; then
    install -m 755 $A/devices/powos-places $R/usr/lib/powos/devices/powos-places
    install -m 644 $A/devices/powos-places.desktop $R/etc/xdg/autostart/powos-places.desktop
    # The places now, without waiting for the next login (only the user's places file changes; Dolphin reloads it).
    chroot $R /usr/bin/env -i PATH=/usr/bin:/usr/sbin /usr/bin/setpriv --reuid=powos --regid=powos --init-groups -- \
      /usr/bin/env HOME=/home/powos timeout 30 /usr/lib/powos/devices/powos-places apply || true
  fi
  # `powos app new`'s templates (lib/apps/templates).
  if [ -d $A/templates ]; then rm -rf $L/templates && cp -r $A/templates $L/templates && chmod -R a+rX $L/templates; fi
  [ -f $A/registry.wasm ] && install -m 644 $A/registry.wasm $L/registry/module.wasm
  U=$(stat -c %u /data/data/com.powos.app)
  for d in /var/lib/powos/runtime /var/lib/powos/stdb /var/lib/powos/sleep; do mkdir -p $R$d && chown $U:$U $R$d; done
  mkdir -p $R/var/log/powos
  rm -rf $A
fi
# unity-screen (targets/android/steam/unity-screen): the copy a Unity game's Steam LaunchOptions run
# (`~/.local/share/powos/unity-screen %command%`, set by `unity-screen --install <appid>`). Refreshed on every deploy so
# the launch option always runs the shipped version; the LaunchOptions themselves stay the user's (--install/--remove).
if [ -f $T/unity-screen ]; then
  D=$R/home/powos/.local/share/powos
  mkdir -p $D && chown $U:$U $R/home/powos/.local $R/home/powos/.local/share $D
  install -m 755 $T/unity-screen $D/unity-screen && chown $U:$U $D/unity-screen
  rm -f $T/unity-screen
fi
# The ship gate's secret + url (rooted.sh deploy pushes them from the Mac when it has them): into powos's
# ~/.config/powos/ (mode 600, owner powos), only when missing or different. Never echoed; consumed from /data/local/tmp.
G=$R/home/powos/.config/powos
if [ -s $T/ship-gate.secret ]; then
  mkdir -p $G && chown $U:$U $G && chmod 700 $G
  cmp -s $T/ship-gate.secret $G/ship-gate.secret || { (umask 077; cp $T/ship-gate.secret $G/ship-gate.secret) && chown $U:$U $G/ship-gate.secret && chmod 600 $G/ship-gate.secret && echo "ship gate: secret installed"; }
fi
if [ -s $T/ship-gate.conf ]; then
  mkdir -p $G && chown $U:$U $G
  cmp -s $T/ship-gate.conf $G/ship-gate.conf || { cp $T/ship-gate.conf $G/ship-gate.conf && chown $U:$U $G/ship-gate.conf && chmod 644 $G/ship-gate.conf && echo "ship gate: url configured"; }
fi
rm -f $T/ship-gate.secret $T/ship-gate.conf
# The owner config (rooted.sh deploy renders it with powos-deviced owner-apply; HACK there): the session's one file
# (~/.config/powos/owner.conf) and the launcher's copy (the app's files/run = /run/powos-app), only when different.
if [ -s $T/owner.conf ]; then
  mkdir -p $G && chown $U:$U $G
  cmp -s $T/owner.conf $G/owner.conf || { cp $T/owner.conf $G/owner.conf && chown $U:$U $G/owner.conf && chmod 644 $G/owner.conf && echo "owner config: installed"; }
  O=/data/data/com.powos.app/files/run
  if [ -d $O ]; then cp $T/owner.conf $O/owner.conf && chown $U:$U $O/owner.conf && chmod 644 $O/owner.conf; fi
fi
rm -f $T/owner.conf
# The units (lib/apps/powos-units): every file and process this deploy put on the phone, registered with its owner,
# purpose, limits and how to remove it - PowOS's side in /etc/powos/units.d, Android's in /data/powos/units.d. Then the
# running ones with limits go into cgroups of their own (the containers' hybrid cgroups). `powos units check` flags
# whatever has no unit (test/tier1/test-units-registry.sh: a deploy that installs without one fails).
U=$T/powos-units
if [ -d $U ]; then
  mkdir -p $R/etc/powos/units.d /data/powos/units.d
  install -m 644 $U/phone/*.json $R/etc/powos/units.d/
  install -m 644 $U/phone-android/*.json /data/powos/units.d/
  rm -rf $U
  chroot $R /usr/bin/env -i PATH=/usr/bin:/usr/sbin python3 /usr/lib/powos/apps/powos-units enforce || true
  sh /data/powos/powos-units.sh enforce || true
  if real_phone; then
    chroot $R /usr/bin/env -i PATH=/usr/bin:/usr/sbin python3 /usr/lib/powos/apps/powos-units publish || true
    sh /data/powos/powos-units.sh publish || true
  fi
fi
# (the emulator has no Magisk; its adb root may set the property itself)
if command -v resetprop >/dev/null; then resetprop -p persist.powos.root 1; else setprop persist.powos.root 1; fi
[ $PKG_RC = 0 ] || { echo "deployed, but packages are missing (see above) - rc $PKG_RC"; exit $PKG_RC; }
echo "deployed (persist.powos.root=$(getprop persist.powos.root))"
