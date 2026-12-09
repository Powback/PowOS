#!/bin/bash
# Installs PowOS into the Android rootfs: everything comes from the published PowOS Deck image's manifest
# (.github/workflows/phone-manifest.yml), mapped by phone-rules.conf; only phone-specific parts are here.
# Runs inside the aarch64 rootfs, called by Andromarchy's build/build-inside.sh at the step where it used to
# install Omarchy (patches/andromarchy/0001-build-inside-powos.patch). Inputs, staged by build-rootfs.sh in $P:
#   manifest/  leaves.tsv, packages.tsv, flatpaks.txt, content.tar.zst, image.txt (tools/fetch-manifest.sh)
#   phone-rules.conf, resolve-packages.py
#   pkgs/      our built packages (kwin with the Anland backend)
#   session/   the session launcher + first-boot/first-session
#   shims/     stand-ins for Omarchy commands Andromarchy's engine calls
#
# POWOS_TARGET=vm installs the same PowOS for a virtual machine instead (targets/web: PowOS in the browser):
# everything but the phone-specific section, plus a kernel and a normal systemd boot. P= points at the inputs.
set -euo pipefail
POWOS_TARGET=${POWOS_TARGET:-phone}
P=${P:-/tmp/lotfix/powos}
L=/tmp/lotfix
C=/etc/pacman.conf
echo "powos: from $(cat $P/manifest/image.txt)"

# ── Plasma at our KWin's version (tools/plasma-pin.sh, staged by build-rootfs.sh as plasma-pin/) ───────────────
# KWin links Plasma's libraries; Arch Linux ARM's current Plasma (6.8.1 since 2026-10) under our kwin 6.7.5 stops KWin
# from starting at all ("undefined symbol ScreenLocker::KSldApp::lock", the 11-04 base). A repo ahead of [core]: pacman
# takes a package from the first repo that has it, so every pinned name comes from here and none is upgraded past it.
# Plasma packages of the newer release with no build at our version (POWOS_PLASMA_HELD: added to PowOS after the rootfs
# the pin comes from) are not installed. Both go in IgnorePkg at the end, so a later -Syu on the phone can't move them either.
# HACK: Plasma held back (and the held ones left out) because KWin is ours at 6.7.5; the real fix is pkgs/kwin's
# patches ported to Arch's current Plasma, or Plasma built at our version (see tools/plasma-pin.sh).
POWOS_PLASMA_PIN= POWOS_PLASMA_HELD=
if [ -s "$P/plasma-pin/powos-plasma.db.tar.gz" ]; then
  plasma_ver() { LC_ALL=C pacman -Si "$1" | awk '/^Version/ {print $3}' | sed 's/^[0-9]*://; s/-[^-]*$//'; }
  new_ver=$(plasma_ver extra/kscreenlocker)
  # KDE's packages of Arch's release (by URL: another project can share the version number).
  cand=$(pacman -Sl extra | awk -v v="$new_ver" '{x = $3; sub(/^[0-9]+:/, "", x); sub(/-[^-]*$/, "", x)} x == v {print "extra/" $2}')
  kde=$(LC_ALL=C pacman -Si $cand | awk '/^Name/ {n = $3} /^URL/ && $3 ~ /kde\.org/ {print n}')
  # Ours among them (pkgs/: kwin, kglobalacceld, plasma-desktop, breeze) go in the pin repo too: otherwise the first
  # install pulls Arch's newer build of them, with its newer dependencies.
  for f in "$P"/pkgs/*.pkg.tar.*; do
    n=$(basename "$f" | sed -E 's/-[^-]+-[^-]+-[^-]+\.pkg\.tar\..*$//')
    grep -qxF "$n" <<< "$kde" && cp "$f" "$P/plasma-pin/" && repo-add -q "$P/plasma-pin/powos-plasma.db.tar.gz" "$P/plasma-pin/${f##*/}" &&
      echo "$n" >> "$P/plasma-pin/ours.txt"
  done
  POWOS_PLASMA_PIN="$(cat "$P/plasma-pin/pinned.txt") $(cat "$P/plasma-pin/ours.txt" 2>/dev/null | tr '\n' ' ')"
  grep -q '^\[powos-plasma\]' $C ||
    sed -i "0,/^\[core\]/s##[powos-plasma]\nSigLevel = Optional TrustAll\nServer = file://$P/plasma-pin\n\n[core]#" $C
  pacman -Sy
  pin_ver=$(plasma_ver powos-plasma/kscreenlocker)
  [ "$new_ver" = "$pin_ver" ] ||
    POWOS_PLASMA_HELD=$(grep -vxF -f <(printf '%s\n' $POWOS_PLASMA_PIN) <<< "$kde" | tr '\n' ' ' || true)
  echo "powos: Plasma pinned at $pin_ver (Arch Linux ARM: $new_ver); held out: ${POWOS_PLASMA_HELD:-none}"
fi

# ── What the phone session itself needs (not PowOS content: the Plasma session on Android) ─────────────
pacman -S --noconfirm --needed plasma-workspace xdg-desktop-portal-kde kscreen python zstd
# `powos login github` / `powos self push` (units/phone/github-cli.json): the 11-04 and 11-08 images had no gh although
# phone-rules.conf maps the Containerfile's gh to github-cli - the package manifest the resolver read predates it.
pacman -S --noconfirm --needed github-cli

# ── Our packages (build-pkgs.sh): KWin with the Anland backend, FEX, and PowOS packages Arch Linux ARM doesn't
# build (recipes.list: upstream recipes built for aarch64). First, so the mapping below finds them.
# --ask 4: a package of ours that replaces an Arch one (vulkan-freedreno-kgsl -> vulkan-freedreno) removes it.
pacman -U --noconfirm --ask 4 "$P"/pkgs/*.pkg.tar.*

# ── PowOS's packages: EVERY RPM in the image, mapped to Arch by phone-rules.conf ───────────────────────
# Not only the top-level ones: Fedora and Arch split dependencies differently, so Arch's dependency closure of
# the top level missed real PowOS software (embree, mtools, alsa-utils, bluez's tools... found by
# phone-parity.py). The report (what each RPM became, MISSING ones first) stays in the image for review.
mkdir -p /usr/share/powos
# Available = package names plus the names they provide: Arch's perl ships the core modules Fedora splits into
# ~130 perl-* RPMs, tinyxxd provides xxd... (pacman -S installs a provider by such a name).
{ pacman -Slq; pacman -Qq
  LC_ALL=C pacman -Si | awk '/^[A-Za-z][A-Za-z ]* *: / {p = ($1 == "Provides")} p {sub(/^Provides *: */, ""); print}' \
    | tr -s ' ' '\n' | sed 's/[<>=].*//' | grep -v -x -e None -e ''
} | sort -u > /tmp/arch-available.txt
POWOS_TARGET=$POWOS_TARGET python3 $P/resolve-packages.py $P/manifest/packages.tsv $P/phone-rules.conf /tmp/arch-available.txt \
  /tmp/powos-install.txt /usr/share/powos/phone-report.txt
# Ours are installed already (and in no repo, so pacman -S would not find them).
pacman -Qq | sort -u > /tmp/installed.txt
sort -u /tmp/powos-install.txt | comm -23 - /tmp/installed.txt > /tmp/r && mv /tmp/r /tmp/powos-install.txt
# Plasma held out above (no build at our KWin's version): listed in the report instead of installed.
for p in $POWOS_PLASMA_HELD; do
  grep -qxF "$p" /tmp/powos-install.txt && echo "HELD     $p  Plasma $new_ver only (KWin is ours at $pin_ver: tools/plasma-pin.sh)" >> /tmp/powos-held.txt
done
[ -z "$POWOS_PLASMA_HELD" ] || { grep -vxF -f <(tr ' ' '\n' <<< "$POWOS_PLASMA_HELD" | grep .) /tmp/powos-install.txt > /tmp/r || true; mv /tmp/r /tmp/powos-install.txt; }
# PowOS's choice among alternative providers first (PipeWire for JACK and PulseAudio, as Fedora/PowOS does):
# otherwise a dependency pulls in pacman's default provider (jack2) and pipewire-jack then conflicts with it.
pacman -S --noconfirm --needed --ask 4 pipewire-jack pipewire-pulse
# One transaction first; if any single package breaks it (a conflict, a repo hiccup), the rest still go
# in one by one and the ones that failed are listed at the top of the report.
if ! pacman -S --noconfirm --needed $(cat /tmp/powos-install.txt); then
  for p in $(cat /tmp/powos-install.txt); do
    pacman -S --noconfirm --needed "$p" >/dev/null 2>&1 || echo "FAILED   $p  pacman could not install it" >> /tmp/powos-failed.txt
  done
  [ -s /tmp/powos-failed.txt ] && { cat /tmp/powos-failed.txt /usr/share/powos/phone-report.txt > /tmp/r && mv /tmp/r /usr/share/powos/phone-report.txt; }
fi

# Our KWin (Anland backend) over Arch's, then pinned: pacman must never swap it for Arch's, which has no
# way to draw on Android. HACK: IgnorePkg means Plasma updates need a matching rebuild of our kwin
# (pacman warns about the held package); the real fix is the Anland backend upstream in KWin.
grep -q '^IgnorePkg.*\bkwin\b' $C || sed -i "/^IgnorePkg/ s/$/ kwin/" $C
# Held with it: the kglobalacceld our kwin builds against (see pkgs/kglobalacceld/PKGBUILD).
grep -q '^IgnorePkg.*\bkglobalacceld\b' $C || sed -i "/^IgnorePkg/ s/$/ kglobalacceld/" $C

# FEX: PowOS's Steam (Valve's bootstrapper is 32-bit x86) and x86 games run through it, as on Valve's own ARM
# hardware. The engine's execve hands x86 programs to FEXInterpreter (patches/andromarchy/0002), standing in for
# the binfmt_misc registration an Android app cannot make. FEX's x86 rootfs comes from FEX's own fetcher,
# extracted: no FUSE mounts on Android.
FEXRootFSFetcher -y -x --distro-list-first --force-ui tty
# System-wide, so every user and service finds it: FEX's global config + rootfs location. (The fetcher's own
# "set as default" writes no config in this rootfs; verified on the S25: FEX then saw an empty RootFS path.)
mkdir -p /usr/share/fex-emu/RootFS
for d in ~/.local/share/fex-emu/RootFS/*/; do mv "$d" /usr/share/fex-emu/RootFS/; done
rm -rf ~/.local/share/fex-emu/RootFS
fexroot=$(ls -d /usr/share/fex-emu/RootFS/*/ | head -1)
printf '{"Config":{"RootFS":"%s"}}\n' "${fexroot%/}" > /usr/share/fex-emu/Config.json

# Windows games: powos-play runs a .exe through Proton without Steam's container runtime (pressure-vessel needs
# user namespaces; see play/powos-play). Proton itself (GE-Proton's aarch64 build, ~2 GB) is downloaded on first
# use, not shipped. What ARM64 Wine loads at run time (dlopen, so no package depends on it), and vulkaninfo for
# checking the GPU from a terminal.
pacman -S --noconfirm --needed vulkan-icd-loader vulkan-tools libxinerama libxcomposite libxrandr libxcursor \
  libxi libxkbcommon sdl2-compat gnutls freetype2 fontconfig gst-plugins-base-libs
install -m 755 "$P/play/powos-play" /usr/bin/powos-play
install -m 755 "$P/play/powos-pack" /usr/bin/powos-pack   # packs the base image leaves out (rootfs-packs.conf)
install -m 755 "$P/play/powos-progress" /usr/bin/powos-progress   # long jobs' progress as an Android notification (Progress.java)
# Steam: Valve's native ARM64 client (play/powos-steam bootstraps it on first use, ~110 MB + its own update).
# What it links that Valve's Steam Runtime would otherwise provide (gtk2 is ours, recipes.list).
pacman -S --noconfirm --needed alsa-lib libasyncns at-spi2-core libcups gdk-pixbuf2 libibus libnm nspr \
  nss openal libpipewire libpulse libsndfile libvdpau libxdamage libxtst libxss
install -m 755 "$P/play/powos-steam" /usr/bin/powos-steam

# ── PowOS's files: everything in the image no package owns (PowOS layer, Bazzite's system_files, Deck
# presets...), architecture-independent only. Unpacked after the packages, as the image's layers sit on top
# of its packages.
# Never over an Arch package's own file (outside /etc, where PowOS's configs are meant to win): the image's
# unowned files can carry Fedora-specific copies of things Arch packages provide (a libgcc_s.so.1 symlink did).
# Nor over a directory an Arch package owns: Fedora's compatibility symlinks can sit where Arch has a real
# directory (usr/share/fonts/noto-cjk -> google-noto-sans-cjk-fonts, vs noto-fonts-cjk's noto-cjk/), and tar
# can't replace one. The content holds only files and symlinks (no directories), so skipping such a path drops
# exactly that one entry.
python3 - "$P/manifest/content.list" > /tmp/powos-content-skip <<'PY'
import glob, sys
owned = set()
for f in glob.glob('/var/lib/pacman/local/*/files'):
    for l in open(f):
        l = l.strip()
        if l and not l.startswith('%'):
            owned.add(l.rstrip('/'))
for l in open(sys.argv[1]):
    l = l.strip()
    if l in owned and not l.startswith('etc/'):
        print(l)
PY
echo "powos: $(wc -l < /tmp/powos-content-skip) content files left to the Arch packages that own them"
zstd -dc $P/manifest/content.tar.zst | tar -x -C / --no-same-owner --exclude-from=/tmp/powos-content-skip
# The PowOS widgets from the checkout being built, over the published image's copies: a widget fix reaches these
# targets with the build instead of waiting for the next image (the content is the image's; widgets are QML only).
[ -d $P/plasmoids ] && cp -a $P/plasmoids/. /usr/share/plasma/plasmoids/
# Keep the phone's PowOS code at the release revision even when the Deck manifest is older.
if [ -d "$P/current" ]; then
  # One routine for fresh installs, the rooted deploy and `powos self`: lib/self-phone.sh. It copies bin/ and lib/,
  # stamps revision + marker, bakes /usr/lib/powos/src and seeds /var/lib/powos/src only when absent (an existing
  # tree holds the user's edits). No systemd here, so nothing else seeds it. `powos self status|pull` work from this.
  . "$P/current/src/lib/self-phone.sh"
  self_phone_bake "$P/current/src" "$(cat "$P/current/revision")"
fi
cp $P/manifest/flatpaks.txt /usr/share/powos/phone-flatpaks.txt

# HACK: bun is an x86 binary the PowOS image puts outside any package (Containerfile curl), so the manifest
# can't carry it; the aarch64 build of the same release. Real fix: the manifest lists such binaries too.
curl -fsSL -o /tmp/bun.zip https://github.com/oven-sh/bun/releases/latest/download/bun-linux-aarch64.zip
bsdtar -xf /tmp/bun.zip -C /tmp && install -m 755 /tmp/bun-linux-aarch64/bun /usr/bin/bun && rm -rf /tmp/bun*
# The Rust -> wasm toolchain `powos app build` uses for an app's module on the phone itself, offline (gh#13 A3):
# rustup's stable + wasm32 and the app template's crates prebuilt, in /opt/powos-rust (rootfs-packs.conf: the rust pack,
# added once from Settings > Storage or when `powos app build` asks). Not fatal here (`powos app builder user@host`
# still builds), but build-rootfs.sh refuses to publish packs whose rust pack came out empty.
if [ -d "$P/current/src/lib/apps/templates/module/module" ]; then
  sh "$P/current/src/targets/android/tools/app-toolchain.sh" /opt/powos-rust "$P/current/src/lib/apps/templates/module/module" ||
    echo "powos: the app toolchain (/opt/powos-rust) failed - modules build on an app builder" >&2
fi
# Claude Code out of the box (the user, 11-09 on the non-root razr: "claude is not installed"): the vendor's native
# installer, the same one `powos ai install claude` and the manager's first use run, into the app user's home
# (/root/.local/bin, on every login shell's PATH) so it keeps updating itself there. Fail the image build rather
# than publish a base that still has no AI. pipefail catches a failed download even when bash consumes empty input.
HOME=/root bash -o pipefail -c 'curl -fsSL https://claude.ai/install.sh | bash'
test -x /root/.local/bin/claude || { echo "powos: Claude Code missing after installation" >&2; exit 1; }
# ...and that claude signs in through this device's endpoint (unit claude-code): every login shell exports
# /etc/powos/ai/endpoint.conf (the fleet's claude-auth.pow + the device's own token, written by enrollment's
# `powos devices ai-apply`). No systemd here, so environment.d never reached a terminal's `claude`, which then ran its
# own login. Without endpoint.conf (not one of the owner's devices) Claude Code's own sign-in stays.
# Plain "$P/current/src/..." lines: tools/phone-files.sh maps them, so powos-core brings both to installed phones too.
install -Dm 644 "$P/current/src/config/etc/profile.d/45-powos-claude-endpoint.sh" /etc/profile.d/45-powos-claude-endpoint.sh
# Its unit record: the manifest is PRIVATE fleet state (units/ moved to Powback/powos-fleet, 5a630fa4 - this source tree
# and powos-core's tarball no longer carry it; copying it from there failed every powos-core build since, 12-04..12-05).
# Recorded from this device's fleet checkout (`powos units fleet sync`), else said and skipped.
fleet_unit=${POWOS_FLEET_DIR:-/var/lib/powos/fleet}/units/phone/claude-code.json
if [ -f "$fleet_unit" ]; then install -Dm 644 "$fleet_unit" /etc/powos/units.d/claude-code.json
else echo "powos: no fleet checkout - unit claude-code not recorded (powos units fleet sync records it)"; fi
# claude-login (~/Projects/claude-login, staged by build-rootfs.sh via tools/stage-claude-login.sh): the real `claude
# /login` run headless, which PowOS's native Claude sign-in (lib/ai/manager/fleet_login.py, direct mode) drives. Without
# it the AI page's Login said "the sign-in stopped - try again" at once. The /usr/bin wrapper is a plain shims/ line, so
# tools/phone-files.sh maps it and powos-core (which also carries the module) brings both to installed phones (11-14).
install -Dm 755 "$P/shims/claude-login" /usr/bin/claude-login
if [ -s $P/claude-login/cli.js ]; then install -Dm 644 -t /usr/lib/claude-login $P/claude-login/*.js; fi
mkdir -p /etc/powos && echo "$POWOS_TARGET" > /etc/powos/platform

if [ "$POWOS_TARGET" = phone ]; then
# ── Phone-specific ──────────────────────────────────────────────────────────────────────────────────────
# No systemd on Android: startplasma must start the session's services itself, not ask systemd to.
mkdir -p /etc/xdg
printf '[General]\nsystemdBoot=false\n' > /etc/xdg/startkderc
# No KDE splash: the PowOS app shows its own while the session starts (SplashScreen), over the desktop's surface;
# ksplashqml only drew on a screen nobody sees, a QML+GPU client competing with plasmashell at startup.
printf '[KSplash]\nEngine=none\nTheme=None\n' > /etc/xdg/ksplashrc
# Android's own lock screen guards the phone; KDE's idle lock on top asked for a password nobody set (the session
# runs as root).
printf '[Daemon]\nAutolock=false\nLockOnResume=false\n' > /etc/xdg/kscreenlockerrc
# Android owns the panel's power and timeout. PowerDevil's idle "turn off screen" can't switch it; it only faded KWin's
# scene to transparent, leaving the Android wallpaper where the desktop was (the default AC profile, i.e. on the charger).
for p in AC Battery LowBattery; do
  printf '[%s][Display]\nDimDisplayWhenIdle=false\nTurnOffDisplayWhenIdle=false\n\n' $p
done > /etc/xdg/powerdevilrc
# The app's user is root with home /root: seed it from /etc/skel as useradd would for a new user.
cp -a /etc/skel/. /root/ 2>/dev/null || true
# The PowOS widgets poll by spawning processes; podman (Containers widget, list + stats every 5 s) takes seconds of CPU
# per call here and kept a core busy. Every 30 s on a battery device.
mkdir -p /etc/powos && echo 'interval_scale=6' > /etc/powos/widgets.conf

# Session + Omarchy-name stand-ins
install -m 755 "$P/session/Hyprland" /usr/bin/Hyprland            # HACK: see the file
install -Dm 755 "$P/session/first-session.sh" /opt/powos/first-session.sh
# Android apps as PowOS windows (scrcpy on a virtual display, through adb to the phone itself; see the file).
pacman -S --noconfirm --needed scrcpy android-tools pyside6
# The PowOS Terminal widget (desktop/plasmoid/com.powos.terminal): its terminal component, Qt 6 build (Fedora, which
# the image comes from, only has a Qt 5 one, so the RPM mapping can't bring it).
pacman -S --noconfirm --needed qmltermwidget
install -m 755 "$P/session/powos-android-app" /usr/local/bin/powos-android-app
# Andromarchy's NetworkManager stand-in with the ObjectManager libnm reads (Steam's login waited 10-20 s without it).
install -m 755 "$P/session/android-nm" /usr/local/bin/android-nm
install -m 755 "$P/session/powos-android-tasks" /usr/local/bin/powos-android-tasks
install -m 755 "$P/session/powos-apps-export" /usr/local/bin/powos-apps-export
install -m 755 "$P/session/powos-apps-watch" /usr/local/bin/powos-apps-watch
install -Dm 644 "$P/session/powos-apps-watch.desktop" /etc/xdg/autostart/powos-apps-watch.desktop
install -m 755 "$P/session/powos-plasma-bridge" /usr/local/bin/powos-plasma-bridge
install -Dm 644 "$P/session/powos-plasma-bridge.desktop" /etc/xdg/autostart/powos-plasma-bridge.desktop
install -Dm 644 "$P/session/plasma/org.powos.plasma.desktop" /usr/share/applications/org.powos.plasma.desktop
install -m 755 "$P/session/powos-open-task" /usr/local/bin/powos-open-task
# A swiped window task's app ends (KWin 0042 "quit" runs it 3 s after closing the window, if it's still there).
install -m 755 "$P/session/powos-app-quit" /usr/local/bin/powos-app-quit
install -m 755 "$P/session/powos-android-open" /usr/local/bin/powos-android-open   # links -> the phone's browser
install -Dm 644 "$P/session/powos-android-open.desktop" /usr/share/applications/powos-android-open.desktop
# The app's touch controls as a gamepad (started by powos-rooted-session).
install -m 755 "$P/session/powos-padd" /usr/bin/powos-padd
install -m 755 "$P/session/powos-focus-watch" /usr/bin/powos-focus-watch
# Android's keyboard for X11 apps' text fields (unit x11-ime-bridge; after the image's content, whose ibus.desktop and
# plasma-workspace env/ibus.sh these replace).
# xterm: the X11 text client the bridge's XIM path is checked with (tools/phone/verify/kbd-text-x11.sh: XIM is how
# Wine/Proton games take text, and no other XIM client is in the image - Konsole/Qt and GTK reach IBus over D-Bus,
# not XIM), and an X11 terminal for the user. ~1 MB. Also ensured on rooted deploys (rooted/powos-deploy.sh).
pacman -S --noconfirm --needed xterm
install -m 755 "$P/session/powos-ime-bridge" /usr/bin/powos-ime-bridge
install -Dm 644 "$P/session/powos-ime-bridge.desktop" /etc/xdg/autostart/ibus.desktop
install -Dm 644 "$P/session/plasma/powos-ime.sh" /etc/xdg/plasma-workspace/env/ibus.sh
install -Dm 644 "$P/session/plasma/powos-ime.sh" /etc/profile.d/60-powos-ime.sh
install -Dm 644 "$P/session/powos-android-tasks.desktop" /etc/xdg/autostart/powos-android-tasks.desktop
# The desktop over Android's wallpaper (the app's surface is translucent): a transparent wallpaper, made the desktop's
# once per user by a Plasma update script.
install -Dm 644 "$P/session/plasma/org.powos.transparent/metadata.json" /usr/share/plasma/wallpapers/org.powos.transparent/metadata.json
install -Dm 644 "$P/session/plasma/org.powos.transparent/contents/ui/main.qml" /usr/share/plasma/wallpapers/org.powos.transparent/contents/ui/main.qml
install -Dm 644 "$P/session/plasma/powos-transparent-desktop.js" /usr/share/plasma/shells/org.kde.plasma.desktop/contents/updates/powos-transparent-desktop.js
# KWin then paints the transparent desktop as translucent (see its main.js: no trails under it).
install -Dm 644 "$P/session/plasma/powos-translucent-desktop/metadata.json" /usr/share/kwin/scripts/powos-translucent-desktop/metadata.json
install -Dm 644 "$P/session/plasma/powos-translucent-desktop/contents/code/main.js" /usr/share/kwin/scripts/powos-translucent-desktop/contents/code/main.js
# The phone's Android apps as a category of their own in the application menu (entries: andro.marchy.AndroidApps).
install -Dm 644 "$P/session/plasma/menus/powos-android.menu" /etc/xdg/menus/applications-merged/powos-android.menu
install -Dm 644 "$P/session/plasma/menus/powos-android.directory" /usr/share/desktop-directories/powos-android.directory
# Window edges a finger can grab (see the file).
install -Dm 644 "$P/session/plasma/breezerc" /etc/xdg/breezerc
install -Dm 755 "$P/session/powos-devtest-agent" /usr/lib/powos/phone/powos-devtest-agent
# first-boot.sh goes to /opt/lotfix/ in build-inside.sh's own install step (patched to take ours).
# HACK: Omarchy command names the engine calls; see each file. omarchy-dns is Andromarchy's own
# Android version (resolv.conf from Android's network), unchanged.
install -m 755 "$L/native/omarchy-dns-android.sh" /usr/local/bin/omarchy-dns
install -m 755 "$P/shims/omarchy-toggle-idle" /usr/local/bin/omarchy-toggle-idle
install -m 755 "$P/shims/omarchy-lock-screen" /usr/local/bin/omarchy-lock-screen
else
# ── Virtual machine (targets/web) ───────────────────────────────────────────────────────────────────────
# A normal boot: Arch Linux ARM's kernel, systemd as init, the root filesystem on the VM's first virtio disk.
# PowOS's login (powos/powos, as in PowOS's docs).
pacman -S --noconfirm --needed linux-aarch64 mkinitcpio
# The VM's initramfs: only what mounting the root needs (virtio disk + ext4), busybox init (base hook, no
# systemd/udev in the initramfs). The browser downloads it before booting, so size is time: ~3 MB instead of
# the ~185 MB generic one, and emulated systemd-in-initrd was the slow stage that also timed out waiting for
# /dev/vda (devtmpfs makes the node as soon as virtio_blk loads).
cat > /etc/mkinitcpio-powos-vm.conf <<'EOF'
MODULES=(virtio_pci virtio_blk ext4)
BINARIES=()
FILES=()
HOOKS=(base)
COMPRESSION=zstd
COMPRESSION_OPTIONS=(-19)
EOF
mkinitcpio -k "$(ls /usr/lib/modules | head -1)" -c /etc/mkinitcpio-powos-vm.conf -g /boot/initramfs-powos-vm.img
echo '/dev/vda / ext4 rw,relatime 0 1' > /etc/fstab
echo powos > /etc/hostname
# Arch Linux ARM ships a default user alarm/alarm (uid 1000): a known password, and Bazzite's autologin picks the
# first uid >= 1000 - it logged the VM in as alarm. PowOS has one user, powos.
id alarm >/dev/null 2>&1 && userdel -r alarm 2>/dev/null
id powos >/dev/null 2>&1 || useradd -m -G wheel -s /bin/bash powos
echo powos:powos | chpasswd
echo '%wheel ALL=(ALL:ALL) ALL' > /etc/sudoers.d/10-wheel && chmod 440 /etc/sudoers.d/10-wheel
# The browser shows PowOS's desktop: SDDM logs powos straight into Plasma (Wayland), and KWin composites in software
# with QPainter - no GPU in the VM, and OpenGL on llvmpipe is far slower under emulation.
mkdir -p /etc/sddm.conf.d
# zzz-: SDDM applies /etc/sddm.conf.d in name order, last wins, and Bazzite ships zz-bazzite-autologin (User) and
# zz-holo-autologin (Session=Steam game mode). Game mode is gamescope on Vulkan - the VM has no GPU, so it exits.
rm -f /etc/sddm.conf.d/10-powos-vm-autologin.conf
printf '[Autologin]\nUser=powos\nSession=plasma\n' > /etc/sddm.conf.d/zzz-powos-vm-autologin.conf
grep -q '^KWIN_COMPOSE=' /etc/environment || echo 'KWIN_COMPOSE=Q' >> /etc/environment
grep -q '^QT_QUICK_BACKEND=' /etc/environment || echo 'QT_QUICK_BACKEND=software' >> /etc/environment
# The PowOS widgets poll by spawning processes (ps, nvidia-smi, podman, ...) every 3-30 s - ~10% of a real CPU, which
# saturates an emulated one. 20x less often in the VM; real hardware keeps interval_scale 1 (no file).
mkdir -p /etc/powos && echo 'interval_scale=20' > /etc/powos/widgets.conf
# Arch enables nothing on install (Fedora's presets do it for Bazzite): without these graphical.target is reached
# with no display manager at all, and the machine sits at a text login.
systemctl enable sddm.service
systemctl set-default graphical.target
# Login autostarts the VM can't use (x86 Steam client, first-run wizards, printers, SPICE) or can't afford in 1 GB
# of emulated RAM (file indexer, KDE Connect, a second input method): hidden for powos only - real hardware keeps them.
mkdir -p /home/powos/.config/autostart
for a in steam bazzite-desktop-bootstrap bazzite-announcement bazzite-portal baloo_file org.kde.kdeconnect.daemon ibus \
         geoclue-demo-agent input-remapper-autoload print-applet spice-vdagent \
         org.gnome.SettingsDaemon.DiskUtilityNotify org.kde.kunifiedpush-distributor; do
  printf '[Desktop Entry]\nHidden=true\n' > /home/powos/.config/autostart/$a.desktop
done
chown -R powos:powos /home/powos/.config
# Bazzite's "Return to Gaming Mode" desktop shortcut: game mode is gamescope on Vulkan, which the VM can't run.
rm -f /home/powos/Desktop/*[Gg]am*[Mm]ode*.desktop /etc/skel/Desktop/*[Gg]am*[Mm]ode*.desktop
fi

# Parity with the PowOS image: every command, app, autostart entry and enabled unit it offers, checked here.
# Gaps are listed by the PowOS package they come from; the report stays in the image.
install -Dm 644 $P/manifest/index.tsv /usr/share/powos/phone-index.tsv
install -Dm 755 $P/phone-parity.py /usr/lib/powos/phone/phone-parity.py
python3 /usr/lib/powos/phone/phone-parity.py /usr/share/powos/phone-index.tsv > /usr/share/powos/phone-parity.txt || true

# After the summary line (the report's first line is what the build prints).
[ -s /tmp/powos-held.txt ] && cat /tmp/powos-held.txt >> /usr/share/powos/phone-report.txt
# Plasma pin (top): nothing at the newer Plasma release got in as a dependency, then the build-time repo goes (its
# directory is staged input, gone from the image; the names stay in IgnorePkg).
if [ -n "$POWOS_PLASMA_PIN" ]; then
  late=$(for p in $POWOS_PLASMA_HELD; do pacman -Q "$p" 2>/dev/null || true; done
         for p in $POWOS_PLASMA_PIN; do pacman -Q "$p" 2>/dev/null | awk -v v="$pin_ver" '{x = $2; sub(/^[0-9]+:/, "", x); sub(/-[^-]*$/, "", x)} x != v' || true; done)
  [ -z "$late" ] || { echo "powos: Plasma past our KWin's $pin_ver got in: $(echo $late) - KWin would not start" >&2; exit 1; }
  sed -i '/^\[powos-plasma\]/,/^$/d' $C
  # Held only now: during the build an IgnorePkg dependency is refused under --noconfirm (plasma-workspace's deps).
  grep -q '^IgnorePkg' $C || sed -i '/^\[options\]/a IgnorePkg =' $C
  sed -i "/^IgnorePkg/ s/$/ $POWOS_PLASMA_PIN $POWOS_PLASMA_HELD/" $C
fi
echo "powos installed: $(head -1 /usr/share/powos/phone-report.txt)"
sed -n '2,7p' /usr/share/powos/phone-parity.txt
