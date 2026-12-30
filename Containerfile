# PowOS - a minimal customization layer on Bazzite.
#
# This is DELIBERATELY the smallest possible layer on top of Bazzite:
#   1. Create a `powos` user (password `powos`, wheel group)
#   2. Enable sshd
#   3. Ship the `powos` CLI + helper libraries in /usr/lib/powos
#   4. Ship a source-tree snapshot at /usr/lib/powos/src (immutable reference)
#      + a tmpfiles.d rule that seeds a writable copy at /var/lib/powos/src on
#      first boot — that's what `powos self test/pull/push` operates on.
#   5. Ship the two KDE Plasma widgets + an XDG autostart script that adds
#      them to the Plasma panel exactly ONCE per user on first login.
#   6. Ship a system-wide KDE no-auto-suspend default.
#   7. Install a desktop peripheral stack: OpenRGB (motherboard/RAM/case),
#      Piper (Logitech gaming mouse) with ratbagd, and LogiOps for Logitech
#      G-key macros. Daemons enabled at boot; user launches OpenRGB/Piper
#      GUIs from the app menu.
#
# All new services here are userspace-plus-config: ratbagd is DBus-activated
# so enabling is a no-op until an app calls it; logid has a safe empty
# device list so the daemon starts and idles. No initramfs is rebuilt.
# No sysext is pre-built. No kargs.d is modified. No podman/distrobox
# reinstall (Bazzite already has them). The only tmpfiles.d entry we add
# just seeds /var from /usr — cannot break the boot path.
#
# The rationale: every previous "bootc upgrade bricked my machine" incident
# came from PowOS layers doing things at boot that surprised Bazzite. This
# image adds a userspace CLI and widgets — nothing more. `bootc upgrade`
# from stock Bazzite to this image changes zero boot behavior; rollback
# works exactly as bootc promises.
#
# Advanced PowOS features (sysext overlays, hardware profile chameleon,
# ramboot, layer sync) still ship as sources/service files under
# /var/lib/powos and /usr/lib/systemd/system — dormant until the user
# explicitly `systemctl enable`s them.
#
# Base image is a build ARG so you can target your GPU:
#   ghcr.io/ublue-os/bazzite-nvidia-open:stable  NVIDIA open (RTX 40/50-series)
#   ghcr.io/ublue-os/bazzite-nvidia:stable       NVIDIA closed (Maxwell/Pascal)
#   ghcr.io/ublue-os/bazzite:stable              AMD / Intel
ARG BASE_IMAGE=ghcr.io/ublue-os/bazzite-nvidia-open:stable
# Source of the compiled KDE artifacts. MUST be global (declared before the
# first FROM) — an ARG used in a FROM is only visible if it is global scope.
# Default builds them in-tree; CI overrides with a content-addressed image.
ARG KDE_BUILDER=kde-builder-local

# Where the BASE-ONLY PREFIX comes from. Same trick as KDE_BUILDER, for the same
# reason and with much bigger stakes.
#
# MEASURED, because the shape of this cost is not what it looks like: on this
# box `podman commit` takes ~27 SECONDS for a layer on this image whether that
# layer contains four files or none at all. Mounting the 141-layer image and
# running a command takes 0.43s, so the layer COUNT is not the problem. The
# problem is that podman reports `Native Overlay Diff: false` — because
# `overlay.mountopt` sets `metacopy=on`, which makes containers/storage fall
# back to the NAIVE diff, and the naive diff walks the entire ~11 GB tree on
# every single commit.
#
#   4 no-op RUNs with    --layers : 111.6s   (4 commits)
#   4 no-op RUNs with --layers=false: 28.5s  (1 commit)
#
# So the build is priced per COMMIT, not per instruction and not per byte. The
# split below exists to make the number of commits per edit-verify cycle ONE:
# everything that depends only on the base image lives in the `powos-base`
# stage, is built once with --layers and tagged content-addressed; the payload
# stage is then built with --layers=false and commits exactly once.
#
# Default `powos-base` resolves to the in-file stage, so a bare `podman build .`
# still works end to end — it is simply slower. build/iterate.sh overrides it.
ARG POWOS_BASE=powos-base

# Staging stage — assemble every file drop into one scratch tree so the final
# image gets a single COPY layer instead of one per source directory. Nothing
# from this stage ships; it exists purely to consolidate layers.
#
# .snapshot/ is a `git archive HEAD` extraction produced by CI right before
# `podman build`. Bundling it under /usr/lib/powos/src lets `powos self`
# operate on the running box: tmpfiles.d seeds a writable copy at
# /var/lib/powos/src on first boot, then the user edits there directly.
FROM scratch AS staging
COPY bin/                                 /usr/bin/
COPY lib/                                 /usr/lib/powos/
COPY desktop/plasmoid/                    /usr/share/plasma/plasmoids/
COPY desktop/autostart/                   /etc/xdg/autostart/
# The "Install PowOS" launcher: on the live desktop it opens the guided
# installer, whose dialogs are kdialog there (text on a console).
COPY desktop/welcome/powos-install.desktop /usr/share/applications/powos-install.desktop
# "PS5" in the launcher: Remote Play through chiaki-ng, installed on first open (docs/PS-REMOTE.md).
COPY desktop/apps/powos-ps5.desktop      /usr/share/applications/powos-ps5.desktop
# Hide the system's own filesystem from udisks/Dolphin on every disk it spans: a
# Dolphin click on a 2nd btrfs member mounted the raw root over / (helper: lib/udev/).
COPY config/udev/61-powos-hide-system-disk.rules /usr/lib/udev/rules.d/61-powos-hide-system-disk.rules
COPY config/kde/powermanagementprofilesrc /etc/xdg/powermanagementprofilesrc
COPY config/kde/kglobalshortcutsrc        /etc/xdg/kglobalshortcutsrc
# One Plasma session per user: a second greeter login switches to the running one.
COPY config/xdg/plasma-workspace/env/      /etc/xdg/plasma-workspace/env/
COPY config/kde/kwinrc                    /etc/xdg/kwinrc
# Dark by default. See the file — this is a default, not an override.
COPY config/kde/kdeglobals                /etc/xdg/kdeglobals
COPY config/sddm.conf.d/                  /etc/sddm.conf.d/
COPY config/etc/systemd/logind.conf.d/60-powos-deck-power.conf /usr/share/powos/logind-deck-power.conf
COPY config/kde/konsolerc                 /etc/xdg/konsolerc
COPY config/kde/konsole/                  /usr/share/konsole/
# Rebrand the login MOTD from Bazzite → PowOS. /usr/libexec/ublue-motd renders
# this exact path (with %IMAGE_NAME%/%GREENBOOT% substitutions through glow), so
# overwriting it swaps the banner while keeping the renderer + themes intact.
COPY config/ublue-os/motd/powos.md        /usr/share/ublue-os/motd/bazzite.md
# AI agent/client/context configs. `lib/ai/agent.sh` resolves agents from
# AI_CONFIG_DIR=/etc/powos/ai on an installed system, so an agent that isn't
# copied here does not exist at runtime — `powos ai manager` fell back to
# "Warning: Agent 'manager' not found, using defaults". The pre-strip
# Containerfile shipped this as part of a blanket `COPY config/ /etc/powos/`;
# the curated list that replaced it dropped config/ai entirely, and the older
# agents only kept working because they survived in the ostree /etc merge from
# a pre-strip deployment.
COPY config/ai/                           /etc/powos/ai/
COPY config/zones/                        /etc/powos/zones/
COPY config/logid/logid.cfg               /etc/logid.cfg
COPY config/tmpfiles.d/                   /etc/tmpfiles.d/
# Seeded into new users' homes: the power button must sleep the device when
# the Plasma session is the one running. See the file.
COPY config/skel/                         /etc/skel/
# Staged, not installed: this must only take effect for the deck variant.
COPY config/dracut.conf.d/95-powos-deck-slim.conf /usr/share/powos/dracut-deck-slim.conf
# Keep sshd enabled against Bazzite's preset, which disables it. See the file.
COPY config/systemd-preset/              /usr/lib/systemd/system-preset/
COPY config/sysctl.d/                     /etc/sysctl.d/
COPY config/NetworkManager/conf.d/        /etc/NetworkManager/conf.d/
COPY config/etc/containers/systemd/users/  /etc/containers/systemd/users/
COPY config/etc/ssh/sshd_config.d/         /etc/ssh/sshd_config.d/
COPY config/etc/ssh/authorized_keys.d/     /etc/ssh/authorized_keys.d/
COPY config/etc/systemd/logind.conf.d/     /etc/systemd/logind.conf.d/
COPY config/etc/containers/oci/hooks.d/     /etc/containers/oci/hooks.d/
COPY config/etc/containers/containers.conf.d/ /etc/containers/containers.conf.d/
COPY config/etc/profile.d/                  /etc/profile.d/
# Askpass. Three environments can raise a password prompt with no terminal to
# explain itself, and each needs its own drop-in — profile.d (above) covers
# shells, plasma-workspace/env covers anything launched from the desktop, and
# environment.d covers `systemd --user` units. All three point SUDO_ASKPASS and
# SSH_ASKPASS at /usr/bin/powos-askpass. See the files and docs/auth-prompts.md.
COPY config/kde/plasma-env/                 /etc/xdg/plasma-workspace/env/
COPY config/etc/environment.d/              /usr/lib/environment.d/
COPY config/tmux/tmux.conf                  /etc/tmux.conf
# Login-availability fix (exception to zero-boot-services, deliberately):
# Plasma Login Manager's greeter can wedge into a broken-QML state after a
# session exit ("...not a function" TypeErrors, black frozen login screen —
# hit on real hardware 2026-07-09). greeter-watchdog detects that signature
# and bounces plasmalogin; it NEVER touches an active user session. A broken
# login screen is exactly the "bricked feeling" the zero-boot-services rule
# exists to prevent — hence the exception.
#
# The restart policy is upstream's and stays upstream's: both plasmalogin and
# sddm already ship Restart=always with StartLimitIntervalSec=30/Burst=2. We
# used to override that here and every version of the override was worse — the
# last one weakened Restart to on-failure and *loosened* the limit to 60/3
# while its own comment claimed to be tightening it. The drop-ins now carry
# nothing but [Install].
COPY systemd/greeter-watchdog.service     /usr/lib/systemd/system/greeter-watchdog.service
COPY systemd/greeter-watchdog.timer       /usr/lib/systemd/system/greeter-watchdog.timer
COPY systemd/plasmalogin.service.d/       /usr/lib/systemd/system/plasmalogin.service.d/
# Same treatment for sddm, the display manager the deck variant uses (it has no
# plasma-login-manager). See the drop-in for why the alias alone is not enough.
COPY systemd/sddm.service.d/              /usr/lib/systemd/system/sddm.service.d/
# Bound the plymouth handoff. Without these the boot can stop dead at
# "Starting plymouth-quit-wait.service" and never reach a display manager —
# reproduced in QEMU off our own image and on a Steam Deck. See the drop-ins.
COPY systemd/plymouth-quit.service.d/     /usr/lib/systemd/system/plymouth-quit.service.d/
COPY systemd/plymouth-quit-wait.service.d/ /usr/lib/systemd/system/plymouth-quit-wait.service.d/
# Drop cardwired's Wants= on the deprecated udev-settle, which was stalling
# sysinit.target — and therefore the desktop — for ~4.6s. See the drop-in.
COPY systemd/cardwired.service.d/         /usr/lib/systemd/system/cardwired.service.d/
# Bound the network wait rather than removing greenboot's dependency on it —
# removing it turns "slow when offline" into a reboot loop. See the drop-in.
COPY systemd/NetworkManager-wait-online.service.d/ /usr/lib/systemd/system/NetworkManager-wait-online.service.d/
# Replace greenboot's network-online drop-in so the desktop is not gated on
# DHCP — 5.0s on the critical path, measured. See the drop-in for why this is
# safe and why the earlier revert was based on a misdiagnosis.
COPY systemd/greenboot-healthcheck.service.d/ /usr/lib/systemd/system/greenboot-healthcheck.service.d/
# Bootloader updates are not something to wait at a blank screen for.
COPY systemd/bootloader-update.service.d/ /usr/lib/systemd/system/bootloader-update.service.d/
# Windows before background jobs (systemd/user/jobs.slice says why)
COPY systemd/user/jobs.slice                /usr/lib/systemd/user/jobs.slice
COPY systemd/user/app.slice.d/                /usr/lib/systemd/user/app.slice.d/
COPY systemd/user/session.slice.d/            /usr/lib/systemd/user/session.slice.d/
COPY systemd/user/run-.scope.d/               /usr/lib/systemd/user/run-.scope.d/
COPY systemd/user/run-.service.d/             /usr/lib/systemd/user/run-.service.d/

# First-boot appliers. bin/powos-firstboot-apply already shipped (COPY bin/
# above), but its UNIT never did — so on every installed system the applier sat
# in /usr/bin and nothing ever invoked it, and the guided installer's hostname,
# user, password, SSH key, RAM-boot, AI and restore choices were silently
# dropped. Both units are self-disabling via ConditionPathExists, so this does
# not violate the zero-boot-services rule: with no install.conf and no pending
# variant they are skipped outright.
COPY systemd/powos-firstboot.service      /usr/lib/systemd/system/powos-firstboot.service
COPY systemd/powos-variant-retry.service  /usr/lib/systemd/system/powos-variant-retry.service
# The boot-menu entries install-to-usb.sh writes are useless without these two.
# "Install PowOS to disk" appends powos.install=1 and boots multi-user.target;
# with powos-installer.service absent NOTHING starts the wizard, so choosing it
# gave a black screen. Likewise the Safe mode / AI Debug entries append
# powos.mode= and did nothing. Both are ConditionKernelCommandLine-gated, so
# they stay inert on a normal boot.
COPY systemd/powos-installer.service      /usr/lib/systemd/system/powos-installer.service
COPY systemd/powos-safemode.service       /usr/lib/systemd/system/powos-safemode.service
COPY systemd/powos-boot-entries.service   /usr/lib/systemd/system/powos-boot-entries.service
COPY systemd/powos-firstboot-notice.service /usr/lib/systemd/system/powos-firstboot-notice.service
COPY systemd/powos-initramfs-slim.service /usr/lib/systemd/system/powos-initramfs-slim.service
# PowOS apps on the desktop (docs/POWOS-APPS-FEASIBILITY.md section 6.3): the device's SpacetimeDB (its manifest,
# lib/apps/services/spacetimedb.json, run by powos-runtime) and, after it, the image's shell databases published plus
# the account sync (lib/apps/powos-noroot-services --desktop). 12-14 (.58): without them every web-shell widget backed
# by SpacetimeDB said "WebSocket error". Both are ConditionPathExists-gated on the binaries the base stage installs.
COPY systemd/dev.powos.spacetimedb.service /usr/lib/systemd/system/dev.powos.spacetimedb.service
COPY systemd/powos-apps-desktop.service   /usr/lib/systemd/system/powos-apps-desktop.service
# Unmerges /var sysexts that no longer link against this image (bin/powos-sysext-guard). Gated on a
# non-empty /var/lib/extensions, so a machine without extensions skips it outright.
COPY systemd/powos-sysext-guard.service   /usr/lib/systemd/system/powos-sysext-guard.service

# LAST in this stage on purpose. .snapshot/ is a `git archive HEAD` extraction,
# so it differs on every single commit. Anywhere earlier in the list and the
# COPYs after it are invalidated too — it used to be third of fifty-one, which
# re-committed forty-eight layers per build for no change in their content.
# Nothing else in this stage writes under /usr/lib/powos/src, so the resulting
# tree is byte-identical wherever this line sits.
COPY .snapshot/                           /usr/lib/powos/src/

# KDE-builder stage — bakes sources/kde/patches/<app>/ into the image.
# Built FROM THE SAME base image so the rebuilt bits match the shipped app's
# exact version and ABI (the script clones the tag matching the installed
# rpm). Only patch dirs + config are copied in (upstream/ is a gitignored
# multi-GB clone cache — never part of the build context). A patch that no
# longer applies/builds fails the image build loudly. Discarded after COPY.
FROM ${BASE_IMAGE} AS kde-builder-local
COPY sources/kde/dev.conf sources/kde/image-build.sh /tmp/kde/
COPY sources/kde/patches/ /tmp/kde/patches/
RUN chmod +x /tmp/kde/image-build.sh && /tmp/kde/image-build.sh /tmp/kde /kde-out

# Where the KDE artifacts come from. Defaults to building them right here, so a
# plain `podman build .` still works with no arguments.
#
# CI overrides it with a prebuilt, content-addressed image:
#   --build-arg KDE_BUILDER=ghcr.io/<owner>/powos-kde:<hash-of-sources/kde>
# and buildah then SKIPS the kde-builder-local stage entirely, because nothing
# references it. Compiling plasma-desktop takes ~30 min and its inputs change
# maybe monthly, so rebuilding it on every commit was the dominant CI cost.
#
# Deliberately NOT solved with --cache-to: that has never once worked here
# (podman/buildah#5148, the COPY --from=staging race) and, worse, it fails
# SILENTLY into a cold build. A missing builder image is a hard error you can
# see; a missing cache entry is a 40-minute mystery.
FROM ${KDE_BUILDER} AS kde-builder

# powos-shell-builder: the desktop web shell's host (sources/powos-shell/, docs/DESKTOP-WEB-SHELL.md) and the web UI
# it serves (shell/ -> /usr/share/powos/shell). FROM the same base image so it links the image's own Qt / KF6 /
# libtaskmanager (no ABI promise there). Shipped, not started: nothing in the session runs powos-shell yet (phase 0
# runs it by hand next to plasmashell). Only sources/powos-shell + shell/ are copied in, so other edits don't
# rebuild it. Discarded after COPY.
FROM ${BASE_IMAGE} AS powos-shell-builder
COPY sources/powos-shell/ /tmp/powos-shell/
COPY shell/ /tmp/shell/
RUN bash /tmp/powos-shell/image-build.sh /tmp/powos-shell /tmp/shell /powos-shell-out

# The shell's own SpacetimeDB modules (shell/vendor/VERSIONS "generated" lines: apps/registry, apps/pet, apps/agents),
# Rust -> wasm, for the desktop's SpacetimeDB (powos-apps-desktop.service publishes them). The same crates and lock
# files apps/build.sh builds for the phone (its rust:1-bookworm, wasm32-unknown-unknown), here for the image so a
# desktop needs no toolchain. Out: /usr/lib/powos/apps/bundled/<database>.wasm, and the registry also at
# /usr/lib/powos/apps/registry/module.wasm (lib/apps/powos-app's REGISTRY_WASM). Only these three modules are copied
# in, so an edit elsewhere in apps/ keeps this stage cached; a new "generated" line fails the build until it is added.
FROM docker.io/library/rust:1-bookworm AS powos-modules-builder
COPY shell/vendor/VERSIONS               /src/VERSIONS
COPY apps/registry/powos-app.json        /src/registry/powos-app.json
COPY apps/registry/module/               /src/registry/module/
COPY apps/pet/powos-app.json             /src/pet/powos-app.json
COPY apps/pet/module/                    /src/pet/module/
COPY apps/agents/powos-app.json          /src/agents/powos-app.json
COPY apps/agents/module/                 /src/agents/module/
RUN set -eu; \
    rustup target add wasm32-unknown-unknown; \
    out=/out/usr/lib/powos/apps; mkdir -p "$out/bundled" "$out/registry"; \
    for app in $(sed -n 's|^[a-z0-9-]*\.js  *generated  *apps/\([a-z0-9-]*\):.*|\1|p' /src/VERSIONS); do \
      [ -f "/src/$app/module/Cargo.toml" ] || { echo "BUILD ERROR: shell/vendor/VERSIONS names apps/$app - COPY it into powos-modules-builder" >&2; exit 1; }; \
      db=$(sed -n 's/.*"database": *"\([^"]*\)".*/\1/p' "/src/$app/powos-app.json" | head -1); \
      [ -n "$db" ] || { echo "BUILD ERROR: apps/$app/powos-app.json names no module.database" >&2; exit 1; }; \
      crate=$(sed -n 's/^name = "\(.*\)"/\1/p' "/src/$app/module/Cargo.toml" | head -1 | tr - _); \
      (cd "/src/$app/module" && CARGO_TARGET_DIR=/tmp/target cargo build --locked --release --target wasm32-unknown-unknown -q); \
      cp "/tmp/target/wasm32-unknown-unknown/release/$crate.wasm" "$out/bundled/$db.wasm"; \
      echo "module: apps/$app -> $db.wasm ($(stat -c %s "$out/bundled/$db.wasm") bytes)"; \
    done; \
    cp "$out/bundled/powos-registry.wasm" "$out/registry/module.wasm"

FROM ${BASE_IMAGE} AS powos-base

LABEL org.opencontainers.image.title="PowOS"
LABEL org.opencontainers.image.description="Minimal PowOS layer on Bazzite (CLI + KDE widgets, zero boot-time services)"

# powos user (uid 1000, wheel), default password, sshd enabled.
# openssh-server is already in Bazzite base.
RUN useradd -m -d /home/powos -G wheel -u 1000 powos 2>/dev/null || true && \
    echo "powos:powos" | chpasswd && \
    systemctl enable sshd.service && \
    mkdir -p /usr/lib/systemd/system/multi-user.target.wants && \
    ln -sf ../sshd.service /usr/lib/systemd/system/multi-user.target.wants/sshd.service && \
    mkdir -p /var/lib/systemd/linger && touch /var/lib/systemd/linger/powos

# Desktop peripheral + dev-runtime stack.
#   openrgb  motherboard/RAM/case RGB via SMBus (i2c_dev/i2c_piix4 already
#            loaded in the kernel; udev rules already shipped by Bazzite)
#   piper    Logitech gaming mouse config GUI; pulls libratbag + ratbagd
#   logiops  Logitech G-key macros + advanced button mapping
#   uv       Astral's Python package/env manager. Backs `powos ai install
#            aider` and other Python tools. Modern replacement for
#            pip/venv/pipenv; single fast Rust binary.
# openrgb, piper, logiops, and uv are all in main Fedora 44 repos. bun is
# NOT in Fedora repos, so we download the official Linux glibc build from
# GitHub releases and drop it directly into /usr/bin. Can't use /usr/local
# because on Fedora Atomic/Silverblue (and thus Bazzite) /usr/local is a
# symlink into an unpopulated /var target — mkdir -p /usr/local/bin fails
# during container build. Using bun.sh/install would try to put it under
# $HOME/.bun which isn't the right layout for an OS-image build either.
# Native RPMs beat Flatpak/curl-installers here: Flatpak Piper pulls ~200MB
# of GNOME Platform, and vendor curl-installers bypass the OS package
# manager entirely which makes rollback via bootc noisier. Total install
# ~120MB and everything shares Bazzite's existing Qt/KF6 + glibc runtime.
# podman-compose + podman-docker make `podman compose up` AND `docker compose up`
# work out of the box on this Podman-native OS: podman-compose is the compose
# provider, podman-docker ships /usr/bin/docker→podman plus the `nodocker` file
# that silences the emulation notice. No Docker daemon, fully rootless.
#
# PowStream runtime dep. NOTE: PowStream ITSELF is deliberately NOT in this
# image — it's a private repo, so it ships as a sysext overlay
# (sources/powstream/) built on the target with `powos overlay build
# powstream`. What's baked here is only its one missing GStreamer plugin, so
# that building the overlay later doesn't ALSO require layering an RPM onto an
# atomic OS. `powos stream` tells you if the overlay isn't installed yet.
#
# Bazzite already ships gstreamer1, -plugins-base, -plugins-good,
# -plugins-bad-free (webrtcbin/dtls/srtp), -plugin-pipewire (pipewiresrc),
# and nvcodec (nvh264enc) via the NVIDIA image. The ONE package it omits is
# libnice-gstreamer1 — the GStreamer plugin for ICE (nicesink/nicesrc), which
# webrtcbin needs at runtime to negotiate WebRTC connections. Without it the
# stream hangs at "Negotiating" with "missing a plug-in" in the server log.
# akmod-openrgb's %post builds a kernel module and refuses to run as root
# ("Not to be used as root; start as user or 'akmodsbuild' instead"), which
# fails the whole rpm transaction on the bazzite-deck base. It succeeds on the
# desktop bases, so the akmod is excluded ONLY on Deck images rather than
# stripping RGB kernel support from desktops. No loss there: that module drives
# motherboard/RAM lighting over SMBus, which a Steam Deck does not have. The
# openrgb userspace tool still installs.
RUN . /etc/os-release; \
    EXCL=""; \
    . /etc/os-release 2>/dev/null || true; \
    case "${VARIANT_ID:-}${IMAGE_ID:-}" in *deck*) EXCL="--exclude=akmod-openrgb" ;; esac; \
    dnf5 -y install --setopt=install_weak_deps=False $EXCL \
        openrgb piper logiops uv unzip podman-compose podman-docker \
        libnice-gstreamer1 maliit-keyboard gh && \
    curl -fsSL "https://github.com/oven-sh/bun/releases/latest/download/bun-linux-x64.zip" \
        -o /tmp/bun.zip && \
    unzip -q -j /tmp/bun.zip 'bun-linux-x64/bun' -d /usr/bin/ && \
    chmod +x /usr/bin/bun && \
    rm -f /tmp/bun.zip && \
    curl -fsSL "https://github.com/gerritdevriese/kzones/releases/download/v0.9.2/kzones.kwinscript" \
        -o /tmp/kzones.kwinscript && \
    mkdir -p /usr/share/kwin/scripts && \
    unzip -q /tmp/kzones.kwinscript -d /usr/share/kwin/scripts/kzones && \
    rm -f /tmp/kzones.kwinscript && \
    dnf5 -y clean all && \
    systemctl enable ratbagd.service logid.service

# SpacetimeDB, the device's one server (dev.powos.spacetimedb.service; docs/POWOS-APPS-FEASIBILITY.md section 6.3):
# the official x86_64 release binaries, unchanged, PINNED by version and sha256 - one version fleet-wide, the same as
# the phone's targets/android/pkgs/spacetimedb-bin and the shell's vendored client SDK (shell/vendor/VERSIONS); bump
# all three together, deliberately. Same layout as that package: /usr/lib/spacetimedb/<ver>/, /usr/bin/spacetime
# (the CLI: publishes, `powos app install`) and /usr/bin/spacetimedb-standalone (the server).
ARG STDB_VERSION=2.12.0
ARG STDB_SHA256=154853dd882abe1e6f8b96e169f9ca43a075df006dd33116b85d03c59a912f89
RUN set -eu; \
    d=/usr/lib/spacetimedb/${STDB_VERSION}; mkdir -p "$d"; \
    curl -fsSL "https://github.com/clockworklabs/SpacetimeDB/releases/download/v${STDB_VERSION}/spacetime-x86_64-unknown-linux-gnu.tar.gz" \
        -o /tmp/stdb.tgz; \
    echo "${STDB_SHA256}  /tmp/stdb.tgz" | sha256sum -c -; \
    tar -xzf /tmp/stdb.tgz -C "$d"; rm -f /tmp/stdb.tgz; \
    chmod 755 "$d/spacetimedb-standalone" "$d/spacetimedb-cli"; \
    ln -sf "$d/spacetimedb-cli" /usr/bin/spacetime; \
    ln -sf "$d/spacetimedb-standalone" /usr/bin/spacetimedb-standalone; \
    /usr/bin/spacetimedb-standalone --version

# tmux session persistence ACROSS REBOOT. The resume picker only ever survived a
# closed tab, a logout or an SSH drop — the tmux server dies with the kernel, so
# a restart still lost everything. resurrect snapshots sessions/windows/panes and
# their working directories; continuum autosaves on a timer and restores on
# server start. Vendored and PINNED at build time rather than through tpm, which
# clones from GitHub on first run — unacceptable in an image and broken offline.
ARG TMUX_RESURRECT_VER=v4.0.0
ARG TMUX_CONTINUUM_VER=v3.1.0
RUN mkdir -p /usr/share/tmux-plugins && \
    curl -fsSL "https://github.com/tmux-plugins/tmux-resurrect/archive/refs/tags/${TMUX_RESURRECT_VER}.tar.gz" \
        | tar xz -C /usr/share/tmux-plugins && \
    mv /usr/share/tmux-plugins/tmux-resurrect-* /usr/share/tmux-plugins/tmux-resurrect && \
    curl -fsSL "https://github.com/tmux-plugins/tmux-continuum/archive/refs/tags/${TMUX_CONTINUUM_VER}.tar.gz" \
        | tar xz -C /usr/share/tmux-plugins && \
    mv /usr/share/tmux-plugins/tmux-continuum-* /usr/share/tmux-plugins/tmux-continuum && \
    test -x /usr/share/tmux-plugins/tmux-resurrect/resurrect.tmux && \
    test -x /usr/share/tmux-plugins/tmux-continuum/continuum.tmux


# ── DECK ONLY: initramfs trim, hoisted ahead of the PowOS payload ──
#
# This logic used to live only in the big post-COPY fixup layer below. It is the
# most expensive single step in the build — a full dracut regeneration plus, in
# the old form, FIVE separate lsinitrd runs, each of which decompresses a ~100 MB
# image just to grep it. Its inputs are the BASE IMAGE and the one dracut config
# file copied immediately above: nothing from bin/, lib/, config/, systemd/ or
# the source snapshot. Sitting after `COPY --from=staging / /` meant that every
# commit, however trivial, threw the layer away and regenerated the initramfs.
# Hoisted here it stays cached until the base image or that dracut config
# actually changes, which is the truth about what it depends on.
#
# ORDERING THAT MUST NOT DRIFT: this runs BEFORE the firmware trim further down,
# exactly as it did when it lived downstream. dracut may pull firmware into the
# initramfs, so regenerating after the trim is not guaranteed to produce the
# same image and is not what has been booted and shipped.
#
# The downstream copy is deliberately kept. It tests for this exact file and
# reports "already trimmed in an earlier stage, leaving it" — a branch that was
# written in anticipation of this move — so it becomes a no-op here and remains
# the fallback for any variant or build order where the hoist does not apply.
#
# The three greps are the same assertions as before, against one decompression
# instead of five. ostree-prepare-root is the one that matters: an initramfs
# regenerated without it boots nothing while looking like a perfect trim, and
# that is exactly what once shipped on a stick.
COPY config/dracut.conf.d/95-powos-deck-slim.conf /usr/share/powos/dracut-deck-slim.conf
RUN . /etc/os-release 2>/dev/null || true; \
    case "${VARIANT_ID:-}${IMAGE_ID:-}${POWOS_VARIANT:-}" in \
      *deck*) \
        install -Dm644 /usr/share/powos/dracut-deck-slim.conf \
                /usr/lib/dracut/dracut.conf.d/95-powos-deck-slim.conf; \
        KVER=$(ls /usr/lib/modules | head -1); \
        BEFORE=$(stat -c %s "/usr/lib/modules/$KVER/initramfs.img"); \
        dracut --force --no-hostonly --kver "$KVER" \
               "/usr/lib/modules/$KVER/initramfs.img"; \
        AFTER=$(stat -c %s "/usr/lib/modules/$KVER/initramfs.img"); \
        echo "initramfs: $((BEFORE/1048576))MB -> $((AFTER/1048576))MB (deck trim)"; \
        [ "$AFTER" -lt "$BEFORE" ] || { echo "BUILD ERROR: initramfs did not shrink"; exit 1; }; \
        lsinitrd "/usr/lib/modules/$KVER/initramfs.img" 2>/dev/null > /tmp/lsinitrd.list; \
        for _need in ostree-prepare-root plymouthd amdgpu; do \
          grep -q "$_need" /tmp/lsinitrd.list \
            || { echo "BUILD ERROR: regenerated initramfs is missing $_need — it cannot switch root / show boot"; \
                 rm -f /tmp/lsinitrd.list; exit 1; }; \
        done; \
        rm -f /tmp/lsinitrd.list; \
        echo "initramfs: ostree-prepare-root, plymouth and amdgpu verified present"; \
        ;; \
      *) echo "initramfs: left generic (not the deck variant)" ;; \
    esac


# ══════════════════════════════════════════════════════════════════
#  BASE-ONLY LAYERS — everything from here to `COPY --from=staging`
#  depends ONLY on the base image and the build ARGs above it.
#
#  Nothing below this line until the payload COPY may read a file that
#  PowOS ships. That is the whole point: these layers are the slow ones
#  (dracut, ~700 localedef deletions, several full-tree du/rm passes) and
#  they are cached across every commit that does not change the base or an
#  ARG. They used to sit AFTER the payload COPY, where a one-character edit
#  to a shell script invalidated all of them.
#
#  If you add a step here that greps /etc, /usr/share/plasma or /usr/bin for
#  something PowOS put there, it will silently see the base image's version
#  instead. Put that step after the payload COPY.
# ══════════════════════════════════════════════════════════════════

# ── Icon themes: keep the referenced set ───────────────────────────
#
#   podman build --build-arg POWOS_ICON_THEMES="breeze breeze-dark" ...
#
# 205M of themes, most never selected. Trimmed the same way as wallpapers --
# by REFERENCE, not by size -- because two of these are load-bearing in ways
# their size does not hint at:
#
#   hicolor          the freedesktop fallback theme. breeze declares
#                    Inherits=hicolor, so dropping it does not remove one theme,
#                    it breaks icon lookup for everything.
#   breeze_cursors   the cursor theme. Losing it gives you an X11 default
#                    cursor, or none.
#   Adwaita          what GTK apps fall back to; KDE-only keep-lists miss it.
#
# Two modes, because the first version was decorative — it unioned the arg with
# every referenced theme, so oxygen (54M) could never be dropped no matter what
# you passed, and the arg only ever ADDED.
#
#   POWOS_ICON_THEMES=""            derive the keep-list from look-and-feel
#                                   defaults (safe; keeps oxygen)
#   POWOS_ICON_THEMES="breeze ..."  YOUR list is authoritative; the reference
#                                   union is skipped, so unused themes go
#
# The floor is not negotiable in either mode: hicolor (breeze Inherits it, so
# losing it breaks icon lookup everywhere), breeze_cursors, and Adwaita for GTK.
# Build fails if the list comes back empty or hicolor went missing.
ARG POWOS_ICON_THEMES=""
RUN set -eu; \
    keep="hicolor breeze_cursors Adwaita"; \
    if [ -n "${POWOS_ICON_THEMES}" ]; then \
      keep="$keep ${POWOS_ICON_THEMES}"; \
      echo "icons: explicit keep-list, reference union NOT applied"; \
    else \
      keep="$keep $(grep -rhs '^Theme=' /usr/share/plasma/look-and-feel/*/contents/defaults \
                      2>/dev/null | sed 's/^Theme=//; s/^org\.kde\.//; s/\.desktop$//' | sort -u)"; \
    fi; \
    keep=$(printf '%s\n' $keep | sort -u); \
    [ -n "$keep" ] || { echo "BUILD ERROR: icon keep-list is EMPTY"; exit 1; }; \
    if [ -d /usr/share/icons ]; then \
      before=$(du -sm /usr/share/icons | cut -f1); \
      for d in /usr/share/icons/*/; do \
        [ -d "$d" ] || continue; n=$(basename "$d"); \
        printf '%s\n' $keep | grep -qxF "$n" || rm -rf "$d"; \
      done; \
      [ -d /usr/share/icons/hicolor ] \
        || { echo "BUILD ERROR: hicolor removed — breeze Inherits it, icon lookup breaks"; exit 1; }; \
      after=$(du -sm /usr/share/icons | cut -f1); \
      echo "icons: ${before}M -> ${after}M (kept: $(printf '%s ' $keep))"; \
    fi

# ── overlay: stop asking the kernel for metacopy it does not have ──
#
# Fedora/Bazzite ship /usr/share/containers/storage.conf with
#
#     mountopt = "nodev,metacopy=on"
#
# metacopy requires CONFIG_OVERLAY_FS_REDIRECT_DIR. This kernel does not have it
# (/sys/module/overlay/parameters/redirect_dir reads N), so containers/storage
# asks, is refused, and falls back to naive copying — logging
#
#     "Not using native diff for overlay, this may cause degraded performance
#      for building images: kernel has no CONFIG_OVERLAY_FS_REDIRECT_DIR enabled"
#
# The cost is not theoretical. It is why importing the offline variant off the
# install medium sits on "Getting image source signatures" for minutes: every
# layer is copied in full rather than diffed. The same fallback makes
# `podman commit` take ~27s regardless of what changed, which was 71% of the
# image build time before the build was restructured.
#
# So drop metacopy and keep the rest of the vendor config. This LOSES NOTHING:
# the option was never functional on this kernel. /etc wins over /usr/share, and
# the file must be complete rather than a fragment — containers/storage reads
# one or the other, it does not merge them.
#
# If a future kernel gains CONFIG_OVERLAY_FS_REDIRECT_DIR, revisit: metacopy is
# genuinely faster where it works.
# 2026-11-13: the base's storage.conf stopped setting metacopy (CI: every variant's
# build failed on the old "vendor no longer sets metacopy=on" guard). Then there is
# nothing to drop and NO /etc override is written - a frozen copy of the vendor file
# would only rot. What stays a build error: metacopy in any vendor storage config
# that this step does not strip (a drop-in, or a form the sed below misses).
RUN set -eu; \
    src=/usr/share/containers/storage.conf; \
    [ -f "$src" ] || { echo "BUILD ERROR: $src missing; cannot derive /etc override"; exit 1; }; \
    for d in /usr/share/containers/storage.conf.d /etc/containers/storage.conf.d; do \
      if [ -d "$d" ] && grep -rq 'metacopy' "$d"; then \
        echo "BUILD ERROR: metacopy set in a $d drop-in - extend this override"; exit 1; \
      fi; \
    done; \
    if ! grep -q 'metacopy' "$src"; then \
      echo "overlay: vendor storage.conf has no metacopy ($(grep -m1 '^mountopt' "$src" || echo 'no mountopt')) - no /etc override needed"; \
      exit 0; \
    fi; \
    mkdir -p /etc/containers; \
    sed 's/^\(mountopt[[:space:]]*=.*\)metacopy=on,\?/\1/; s/,\"$/\"/; s/^\(mountopt[[:space:]]*=[[:space:]]*\"\),/\1/' \
        "$src" > /etc/containers/storage.conf; \
    grep -q 'metacopy' /etc/containers/storage.conf \
      && { echo "BUILD ERROR: metacopy survived the rewrite"; exit 1; }; \
    echo "overlay: $(grep -m1 '^mountopt' /etc/containers/storage.conf) (metacopy dropped - kernel lacks REDIRECT_DIR)"

# ── Optional extras a handheld never runs ──────────────────────────
#
#   podman build --build-arg POWOS_EXTRAS="cosign godot-runner tailscale" ...
#   POWOS_EXTRAS="" keeps everything (default).
#
# rpm -e, NOT rm. Three reasons, each learned the hard way today:
#   * tailscale ships tailscaled.service, tailscale-wait-online.service and
#     tailscale-online.target. Deleting just the binary leaves units pointing at
#     nothing — a failed unit every boot, which is the exact class of bug that
#     made a Deck look broken.
#   * rpm REFUSES if anything depends on the package, so the dependency check is
#     free and always current. `rm` gives you no such thing, and "nothing
#     references it" has been wrong five times in this codebase (ath10k was the
#     wifi, webkit2gtk4.1 is Lutris, llvm15 is OpenCL).
#   * rpm keeps its database honest; rm desyncs it.
#
# NOT offered here: lto-dump (39M) belongs to gcc and cannot be removed without
# taking the compiler, and bun (77M) is unowned by any package — something put
# it there deliberately and rpm cannot reason about it.
ARG POWOS_EXTRAS=""
RUN set -eu; \
    if [ -z "${POWOS_EXTRAS}" ]; then \
      echo "extras: keeping all (POWOS_EXTRAS empty)"; \
    else \
      before=$(rpm -qa | wc -l); \
      for pkg in ${POWOS_EXTRAS}; do \
        if ! rpm -q "$pkg" >/dev/null 2>&1; then \
          echo "extras: $pkg not installed, skipping"; \
        elif rpm -e "$pkg" 2>/dev/null; then \
          echo "extras: removed $pkg"; \
        else \
          echo "extras: REFUSED to remove $pkg — something depends on it"; \
        fi; \
      done; \
      echo "extras: $before -> $(rpm -qa | wc -l) packages"; \
      for u in tailscaled tailscale-wait-online; do \
        [ -f "/usr/lib/systemd/system/$u.service" ] \
          && [ ! -x /usr/bin/tailscaled ] \
          && { echo "BUILD ERROR: $u.service survived without its binary — it will fail every boot"; exit 1; }; \
      done; true; \
    fi

# ── Homebrew: fetch on demand, do not ship the payload ─────────────
#
# homebrew.tar.zst is 125M of payload unpacked into /home/linuxbrew on first
# boot. It is worth dropping not because of the size but because of what it is:
# lib/install-router.sh rates brew UNSANDBOXED, "opt-in only (-m brew); never
# chosen automatically — this is the supply-chain surface". The sandbox backend
# does the same job for CLI tools with a separate $HOME, so on a machine that
# never types `-m brew` this is dormant attack surface being carried forever.
#
# SAFE BECAUSE brew-setup.service is ALREADY gated on the tarball:
#     ConditionPathExists=/usr/share/homebrew.tar.zst
# so removing it makes the unit no-op rather than fail. No drop-in, no masking,
# nothing left in `systemctl --failed`.
#
# POWOS_BREW=bundled keeps it for an install that must have brew offline.
ARG POWOS_BREW="bundled"
RUN set -eu; \
    if [ "${POWOS_BREW}" = "bundled" ]; then \
      echo "brew: bundled (payload kept)"; \
    elif [ -f /usr/share/homebrew.tar.zst ]; then \
      sz=$(du -sm /usr/share/homebrew.tar.zst | cut -f1); \
      rm -f /usr/share/homebrew.tar.zst; \
      grep -q 'ConditionPathExists=/usr/share/homebrew.tar.zst' \
           /usr/lib/systemd/system/brew-setup.service 2>/dev/null \
        || echo "brew: WARNING — brew-setup.service is not gated on the payload; it may now fail at boot"; \
      echo "brew: fetch-on-demand (dropped ${sz}M payload)"; \
    else \
      echo "brew: no payload present"; \
    fi

# ── Languages: keep only what this build needs ─────────────────────
#
#   podman build --build-arg POWOS_LOCALES="en_US nb_NO de_DE" ...
#
# Empty ("") keeps everything. 700 languages ship by default, which is ~886M
# across TWO trees that need completely different handling:
#
#   /usr/share/locale  663M  gettext .mo app translations, one dir per language.
#                            A plain prune. Note both "nb" and "nb_NO" forms
#                            exist, so the language prefix must be kept too or
#                            translations vanish while the locale still works.
#   /usr/lib/locale    223M  NOT per-language files — a single binary
#                            locale-archive. `rm` does nothing useful here;
#                            entries come out with localedef --delete-from-archive.
#
# C and POSIX are never removed: they are the fallback every program lands on,
# and losing them breaks things in ways that look unrelated to locale.
ARG POWOS_LOCALES="en_US nb_NO"
RUN set -eu; \
    if [ -z "${POWOS_LOCALES}" ]; then \
      echo "locales: keeping all (POWOS_LOCALES empty)"; \
    else \
      before=$(( $(du -sm /usr/share/locale 2>/dev/null | cut -f1) \
               + $(du -sm /usr/lib/locale   2>/dev/null | cut -f1) )); \
      keep="C POSIX"; \
      for l in ${POWOS_LOCALES}; do keep="$keep $l ${l%%_*}"; done; \
      for d in /usr/share/locale/*/; do \
        [ -d "$d" ] || continue; n=$(basename "$d"); \
        case " $keep " in *" $n "*) ;; *) rm -rf "$d" ;; esac; \
      done; \
      if command -v localedef >/dev/null 2>&1; then \
        for e in $(localedef --list-archive 2>/dev/null); do \
          b=${e%%.*}; \
          case " $keep " in \
            *" $b "*) ;; \
            *) localedef --delete-from-archive "$e" 2>/dev/null || true ;; \
          esac; \
        done; \
      fi; \
      for m in C POSIX; do \
        [ -d "/usr/share/locale/$m" ] || true; \
      done; \
      after=$(( $(du -sm /usr/share/locale 2>/dev/null | cut -f1) \
              + $(du -sm /usr/lib/locale   2>/dev/null | cut -f1) )); \
      echo "locales: ${before}M -> ${after}M (kept: ${POWOS_LOCALES})"; \
      for l in ${POWOS_LOCALES}; do \
        [ -d "/usr/share/locale/${l}" ] || [ -d "/usr/share/locale/${l%%_*}" ] \
          || echo "locales: note — no translation dir for '$l' (locale itself may still work)"; \
      done; \
    fi

# ── DECK ONLY: firmware for hardware a Deck does not have ──────────
#
# linux-firmware ships blobs for every vendor and lands in every variant. The
# gpu-amd / gpu-nvidia / gpu-intel capabilities in sources/ scope the DRIVERS
# per variant, but not these blobs — so a Deck image carries 285M of firmware
# it can never load.
#
# WHAT MUST SURVIVE, because getting this wrong bricks connectivity rather than
# just wasting space:
#   amdgpu   the GPU. Obviously.
#   ath*     THE WIFI. The LCD Deck (Jupiter) uses a Qualcomm Atheros QCA6174,
#            so ath10k is required. `ath` looks like a removable vendor blob and
#            is not — it very nearly went into a removal list on that basis.
#   qcom     Qualcomm; the OLED Deck (Galileo) uses a WCN6855.
#
# NOT mediatek: MediaTek USB wifi/ethernet adapters exist and a Deck is
# routinely docked. It was in the removal list on the reasoning that the Deck
# has no MediaTek silicon — true of the built-in hardware, and irrelevant to
# what gets plugged into it. rtl_nic (41 files, Realtek RTL8153) is likewise
# what most USB-C dock ethernet needs and is deliberately untouched.
#
# Only vendors with NO presence on either Deck are removed, and the build fails
# loudly if a required tree went with them.
RUN . /etc/os-release 2>/dev/null || true; \
    case "${VARIANT_ID:-}${IMAGE_ID:-}${POWOS_VARIANT:-}" in \
      *deck*) \
        before=$(du -sm /usr/lib/firmware 2>/dev/null | cut -f1); \
        rm -rf /usr/lib/firmware/nvidia \
               /usr/lib/firmware/intel \
               /usr/lib/firmware/i915 \
               ; \
        for _keep in amdgpu ath10k qcom; do \
          ls -d /usr/lib/firmware/${_keep}* >/dev/null 2>&1 \
            || { echo "BUILD ERROR: firmware trim removed $_keep — the Deck needs it (gpu/wifi)"; exit 1; }; \
        done; \
        after=$(du -sm /usr/lib/firmware 2>/dev/null | cut -f1); \
        echo "firmware: ${before}M -> ${after}M (deck: dropped nvidia/intel/i915)"; \
        ;; \
      *) echo "firmware: left complete (not the deck variant)" ;; \
    esac

# ── Trim base-image bulk the system never uses ─────────────────────
#
# All of this comes from the Bazzite base; PowOS adds none of it. Removing it
# takes ~555 MB off the DEPLOYED system.
#
# It does NOT shrink the download, and it is worth being explicit about that so
# nobody re-measures it expecting one. The build runs with --layers and no
# squash, so a delete here is a whiteout in a NEW layer while the bytes stay in
# the base layer and are still fetched — the 135-layer, ~7 GB first pull is
# unchanged, possibly a few KB larger. Shrinking THAT means squashing or moving
# off the base image, which is a different job.
#
# Three deliberate exclusions:
#   /usr/share/licenses  a SEPARATE tree from /usr/share/doc (14 MB), so the
#                        license texts survive. Do not fold it in.
#   /usr/share/locale    663 MB, but pruning to English drops nb_NO with it.
#   /usr/share/fonts     409 MB, mostly Noto CJK — that is what renders
#                        Japanese and Chinese game titles in Steam.
#
# Wallpapers are TRIMMED TO THE REFERENCED SET, not emptied. Plasma's
# look-and-feel defaults name specific wallpapers, and deleting one leaves the
# default desktop pointing at a missing image. The keep-list is derived from
# those files at build time rather than hardcoded, so it cannot drift when the
# base changes its defaults, and the build fails loudly if that derivation
# comes back empty — which would otherwise delete every wallpaper silently.

RUN set -eu; \
    keep=$(grep -rhs '^Image=' /usr/share/plasma/look-and-feel/*/contents/defaults 2>/dev/null \
             | sed 's/^Image=//' | sort -u); \
    keep="$keep $(grep -rhso '/usr/share/wallpapers/[A-Za-z0-9_-]*' \
             /usr/share/plasma /usr/share/sddm /etc 2>/dev/null | sed 's|.*/||' | sort -u)"; \
    keep=$(printf '%s\n' $keep | sort -u); \
    if [ -d /usr/share/wallpapers ]; then \
      [ -n "$keep" ] || { echo "BUILD ERROR: wallpaper keep-list is EMPTY; refusing to delete them all"; exit 1; }; \
      for d in /usr/share/wallpapers/*/; do \
        [ -d "$d" ] || continue; \
        n=$(basename "$d"); \
        printf '%s\n' $keep | grep -qxF "$n" || rm -rf "$d"; \
      done; \
    fi; \
    rm -rf /usr/share/doc /usr/share/man /usr/share/help; \
    [ -d /usr/share/licenses ] \
      || { echo "BUILD ERROR: /usr/share/licenses was removed - license texts must survive"; exit 1; }; \
    echo "trim: /usr/share is now $(du -sh /usr/share 2>/dev/null | cut -f1)"


# ══════════════════════════════════════════════════════════════════
#  POWOS PAYLOAD — from here down, layers see the files PowOS ships and
#  are therefore invalidated by every commit. Keep this section cheap.
# ══════════════════════════════════════════════════════════════════

# One layer for every file we ship (CLI + libs + plasmoids + KDE default).
FROM ${POWOS_BASE}

COPY --from=staging / /

# Version-matched rebuilds of patched KDE apps (sources/kde/patches/).
COPY --from=kde-builder /kde-out/ /
# ...and proof they match THIS base: same package version as the builder saw, every shipped ELF resolves all
# its libraries. 12-14: a builder image reused after Bazzite moved to Plasma 6.8.4 shipped a task manager
# linked to libPlasma.so.7 (the base has .so.8) - every Plasma panel lost its taskbar. Now that fails here.
RUN set -eu; m=/usr/share/powos/kde-builder.manifest; bad=0; \
    [ -f "$m" ] || exit 0; \
    while read -r kind a b; do \
      case "$kind" in \
        pkg) have=$(rpm -q --qf '%{VERSION}-%{RELEASE}' "$a" 2>/dev/null || echo missing); \
             [ "$have" = "$b" ] || { echo "BUILD ERROR: kde-builder built $a $b, base has $have (stale builder image)" >&2; bad=1; } ;; \
        file) [ "$(head -c4 "$a" | od -An -c | tr -d ' ')" = '177ELF' ] || continue; \
              miss=$(ldd "$a" 2>/dev/null | awk '/=> not found/ {print $1}' | tr '\n' ' '); \
              [ -z "$miss" ] || { echo "BUILD ERROR: $a needs missing $miss(stale kde-builder image)" >&2; bad=1; } ;; \
      esac; \
    done < "$m"; \
    exit "$bad"

# The desktop web shell's host + shell/ (sources/powos-shell/).
COPY --from=powos-shell-builder /powos-shell-out/ /

# The shell's SpacetimeDB modules as wasm (powos-modules-builder), published on the desktop by powos-apps-desktop.
COPY --from=powos-modules-builder /out/ /

# Mask all sleep-related systemd targets — no code path can suspend the box.
# Must run in the real base stage (not the scratch staging stage, which has no
# shell). Complements config/etc/systemd/logind.conf.d/50-powos-no-suspend.conf
# which blocks the trigger side (lid/keys/idle); this blocks the target side so
# a rogue systemctl suspend or systemd-inhibit --shell suspend has no effect.
# A HANDHELD IS THE EXCEPTION, and getting this wrong produces a boot that
# looks broken. PowOS ships PowerButtonAction=1 (suspend-to-RAM) so the Deck's
# power button behaves like stock SteamOS. If the sleep targets are ALSO masked,
# the two fight: PowerDevil asks logind to suspend, logind starts a masked
# target, the request fails, and each attempt tears down and re-initialises the
# display — which is when amdgpu logs "DTM TA is not initialized". The screen
# blanks and returns over and over and the machine looks wedged.
#
# The deck also gets 60-powos-deck-power.conf: the power button has three
# possible owners (Steam in game mode, PowerDevil in Plasma, nobody at the
# greeter) and the old blanket ignore left the third case dead. See that file.
#
# So: masked everywhere EXCEPT the deck variant, which is allowed to sleep and
# whose power button is expected to.
RUN . /etc/os-release 2>/dev/null || true; \
    case "${VARIANT_ID:-}${IMAGE_ID:-}${POWOS_VARIANT:-}" in \
      *deck*) \
        echo "sleep: ALLOWED (handheld — power button suspends)"; \
        rm -f /etc/systemd/system/sleep.target \
              /etc/systemd/system/suspend.target \
              /etc/systemd/system/hibernate.target \
              /etc/systemd/system/hybrid-sleep.target; \
        rm -f /etc/systemd/logind.conf.d/50-powos-no-suspend.conf; \
        install -Dm644 /usr/share/powos/logind-deck-power.conf \
                /etc/systemd/logind.conf.d/60-powos-deck-power.conf; \
        ;; \
      *) \
        echo "sleep: BLOCKED (infra box — suspend kills Traefik/containers)"; \
        ln -sf /dev/null /etc/systemd/system/sleep.target; \
        ln -sf /dev/null /etc/systemd/system/suspend.target; \
        ln -sf /dev/null /etc/systemd/system/hibernate.target; \
        ln -sf /dev/null /etc/systemd/system/hybrid-sleep.target; \
        # Nothing may ASK for a suspend that cannot happen: leaving
        # PowerButtonAction=1 here recreates the same fight on a desktop.
        if [ -f /etc/skel/.config/powerdevilrc ]; then \
          sed -i 's/^PowerButtonAction=1/PowerButtonAction=0/' \
              /etc/skel/.config/powerdevilrc; \
        fi; \
        ;; \
    esac

# Exec bits + SELinux relabel + silence setroubleshootd (crash-loops processing
# initial denials from our /usr additions on first boot) + src-commit marker,
# all in a single layer so post-copy fixups don't multiply layers either.
# POWOS_SRC_COMMIT is used by `powos self pull` to know the true base when
# comparing local edits against upstream. Injected by CI:
#   podman build --build-arg POWOS_SRC_COMMIT="$(git rev-parse HEAD)" ...
# Marker lives under /usr/lib/powos/ (part of the read-only OS image) so it
# ALWAYS reflects the currently-booted image. Writing it to /var was a bug:
# bootc only seeds /var on the FIRST deployment of a stateroot, so a
# `bootc switch` or `bootc upgrade` from a machine with an existing /var
# would silently keep the old (or missing) marker.
ARG POWOS_SRC_COMMIT=""
RUN chmod +x /usr/bin/powos /usr/bin/pinstall /usr/bin/premove /usr/bin/powos-boot /usr/bin/powos-pty-run /usr/bin/powos-widget-autoadd /usr/bin/greeter-watchdog /usr/bin/pow-collision-check /usr/bin/powos-askpass 2>/dev/null || true && \
    find /usr/lib/powos -type f \( -name '*.sh' -o -name '*.py' \) -exec chmod +x {} + 2>/dev/null || true && \
    # Guard: OCI hook JSON must never ship without its binary. crun fails
    # opaquely ("error executing hook … (exit code: 1)") on EVERY container
    # start when the binary is missing — this broke docker compose for an
    # agent on 2026-07-14. Fail the build here so the misalignment is caught
    # before the image is published.
    if [ -f /etc/containers/oci/hooks.d/pow-collision-check.json ] && \
       [ ! -x /usr/bin/pow-collision-check ]; then \
      echo "BUILD ERROR: OCI hook JSON shipped without /usr/bin/pow-collision-check" >&2; \
      exit 1; \
    fi && \
    # Same shape of guard for askpass. environment.d is KEY=VALUE only, so the
    # `test -x` guard the two shell drop-ins carry cannot be expressed there —
    # an image that shipped the env files without an executable helper would
    # break every `sudo -A` in the session with no warning at build time.
    if [ -f /usr/lib/environment.d/zz-powos-askpass.conf ] && \
       [ ! -x /usr/bin/powos-askpass ]; then \
      echo "BUILD ERROR: askpass env drop-ins shipped without an executable /usr/bin/powos-askpass" >&2; \
      exit 1; \
    fi && \
    # HACK: Deck base only. steamdeck-kde-presets' set-return-icon.sh runs `set -eu`, and Plasma sources every env/
    # script into ONE shell: the next unset variable (ssh-agent.sh's SSH_AUTH_SOCK), or its own `ln -s` onto the link
    # an earlier login made, ended that shell and lost the whole session environment (CI 12-24, deck image red).
    # Run it in a subshell and let the link be replaced. Real fix: the same change in the package upstream.
    ri=/etc/xdg/plasma-workspace/env/set-return-icon.sh; \
    if [ -f "$ri" ]; then \
      sed -i -e '1i (' -e '$a )' -e 's/^\( *\)ln -s /\1ln -sfn /' "$ri" && bash -n "$ri" || exit 1; \
    fi && \
    # The whole fix hinges on glob order: these drop-ins must sort AFTER the
    # base image's ksshaskpass ones or they are silently overwritten and the
    # only symptom is the original bad dialog. Assert it rather than trust it.
    for d in /etc/profile.d /etc/xdg/plasma-workspace/env; do \
      [ -d "$d" ] || continue; \
      last_ap=$(ls "$d" | grep -i askpass | sort | tail -1); \
      case "$last_ap" in \
        zz-powos-askpass.sh) ;; \
        "") ;; \
        *) echo "BUILD ERROR: $d/$last_ap sorts after our askpass drop-in" >&2; exit 1 ;; \
      esac; \
    done && \
    systemctl enable greeter-watchdog.timer && \
    systemctl enable powos-firstboot.service && \
    systemctl enable powos-variant-retry.service && \
    systemctl enable powos-installer.service && \
    systemctl enable powos-safemode.service && \
    systemctl enable powos-boot-entries.service && \
    systemctl enable powos-firstboot-notice.service && \
    systemctl enable powos-initramfs-slim.service && \
    systemctl enable dev.powos.spacetimedb.service && \
    systemctl enable powos-apps-desktop.service && \
    systemctl enable powos-sysext-guard.service && \
    # powos-display-manager.conf pins display-manager.service to plasmalogin and
    # re-creates it with 'L+' on EVERY boot. Right on a base shipping
    # plasma-login-manager; catastrophic on one where sddm is the DM and
    # plasmalogin does not exist (bazzite-deck): every boot repointed
    # display-manager.service at a missing unit and clobbered the correct
    # symlink baked into the image, so graphical.target started nothing.
    { if [ -f /usr/lib/systemd/system/plasmalogin.service ]; then \
          echo "display-manager alias: plasmalogin (unchanged)"; \
      elif [ -f /usr/lib/systemd/system/sddm.service ]; then \
          sed -i "s|plasmalogin.service|sddm.service|" /etc/tmpfiles.d/powos-display-manager.conf; \
          echo "display-manager alias: retargeted to sddm"; \
      else \
          rm -f /etc/tmpfiles.d/powos-display-manager.conf; \
          echo "display-manager alias: no known DM, rule removed"; \
      fi; } && \
    # Enable whichever display manager this base actually ships. Enabling both
    # would put two DMs in graphical.target's Wants.
    { [ -f /usr/lib/systemd/system/plasmalogin.service ] \
        || systemctl enable sddm.service; } && \
    systemctl mask setroubleshootd.service 2>/dev/null || true && \
    # systemd-udev-settle is deprecated upstream ("should not be used") and is
    # ordered Before=sysinit.target, so ONE unit wanting it makes the whole
    # boot wait for the udev queue to drain: +4.637s on the critical chain to
    # graphical.target, measured on a Steam Deck, and the reason
    # `systemd-analyze blame` is topped by dev-ttyS0.device and dev-tpm0.device
    # at ~10s each — symptoms, not costs.
    #
    # Only Bazzite's cardwired.service wants it. A drop-in resetting that
    # unit's Wants= is the polite fix and it did NOT work: verified on a live
    # medium built with the drop-in in place, udev-settle still ran after
    # switch-root and cardwired started only once it finished. Masking is
    # decisive — a Wants= on a masked unit is simply ignored — and cardwired
    # keeps its own Restart=on-failure if it genuinely needs devices later.
    systemctl mask systemd-udev-settle.service 2>/dev/null || true && \
    # ublue-os-media-automount crashes on every PowOS boot. It runs
    # `findmnt -s --json ...`, which reads /etc/fstab and exits non-zero when
    # there is nothing to list — and a bootc install leaves /etc/fstab EMPTY,
    # because mounts come from kernel args and ostree rather than fstab. Its
    # Python does not handle that exit status, so the unit dies with a
    # CalledProcessError and sits red in `systemctl --failed` forever. The
    # precondition never holds on our images, and anything a user does put in
    # fstab is mounted by systemd's own fstab generator regardless.
    systemctl mask ublue-os-media-automount.service 2>/dev/null || true && \
    # Two units that cost seconds of CPU on a 4-core APU during boot and do
    # nothing a handheld needs. Neither is on the critical path, so this does
    # not move the headline number — it stops them competing with the units
    # that ARE on it.
    #   mandb-update  rebuilds the man-page database. On a games console.
    #   avahi-daemon  mDNS/zeroconf discovery; nothing here consumes it, and
    #                 it can be started later if something ever does.
    systemctl disable fedora-atomic-desktop-mandb-update.service 2>/dev/null || true && \
    systemctl disable avahi-daemon.service avahi-daemon.socket 2>/dev/null || true && \
    systemctl mask plasma-setup.service 2>/dev/null || true && \
    # DECK ONLY: install the dracut trim and REGENERATE the initramfs.
    #
    # The config alone changes nothing — the initramfs is already built in the
    # base image, so it has to be rebuilt for the omissions to take effect.
    # Guarded on the variant because main and nvidia-open need exactly the
    # drivers this omits. Failure is fatal on purpose: silently shipping the
    # old 241MB initramfs while claiming it was trimmed is worse than a failed
    # build.
    { . /etc/os-release 2>/dev/null || true; \
      case "${VARIANT_ID:-}${IMAGE_ID:-}${POWOS_VARIANT:-}" in \
        *deck*) \
          if [ -f /usr/lib/dracut/dracut.conf.d/95-powos-deck-slim.conf ]; then \
            echo "initramfs: already trimmed in an earlier stage, leaving it"; \
          else \
            install -Dm644 /usr/share/powos/dracut-deck-slim.conf \
                    /usr/lib/dracut/dracut.conf.d/95-powos-deck-slim.conf; \
            KVER=$(ls /usr/lib/modules | head -1); \
            BEFORE=$(stat -c %s "/usr/lib/modules/$KVER/initramfs.img"); \
            dracut --force --no-hostonly --kver "$KVER" \
                   "/usr/lib/modules/$KVER/initramfs.img"; \
            AFTER=$(stat -c %s "/usr/lib/modules/$KVER/initramfs.img"); \
            echo "initramfs: $((BEFORE/1048576))MB -> $((AFTER/1048576))MB (deck trim)"; \
            [ "$AFTER" -lt "$BEFORE" ] || { echo "BUILD ERROR: initramfs did not shrink"; exit 1; }; \
            lsinitrd "/usr/lib/modules/$KVER/initramfs.img" 2>/dev/null \
              | grep -q ostree-prepare-root \
              || { echo "BUILD ERROR: regenerated initramfs has no ostree-prepare-root — it cannot switch root"; exit 1; }; \
            echo "initramfs: ostree support verified present"; \
            for _need in plymouthd amdgpu; do \
              lsinitrd "/usr/lib/modules/$KVER/initramfs.img" 2>/dev/null \
                | grep -q "$_need" \
                || { echo "BUILD ERROR: regenerated initramfs is missing $_need"; exit 1; }; \
            done; \
            echo "initramfs: plymouth and amdgpu verified present"; \
          fi; \
          ;; \
        *) echo "initramfs: left generic (not the deck variant)" ;; \
      esac; } && \
    printf '%s\n' "${POWOS_SRC_COMMIT:-unknown}" > /usr/lib/powos/.powos-src-commit && \
    # Threaded relabel where policycoreutils supports it. A full -R over /usr is
    # the single most expensive thing left in the per-commit layers; -T 0 means
    # one thread per core. The fallback is NOT decorative — the trailing `|| true`
    # that has always been here makes a rejected flag look exactly like a box with
    # no SELinux, so without the second attempt an unsupported -T would silently
    # skip the relabel entirely and ship an image whose /usr is unlabelled.
    { restorecon -RF -T 0 /usr /etc 2>/dev/null \
      || restorecon -RF /usr /etc 2>/dev/null \
      || true; }

# Container dev/test entrypoint: `docker compose up` / `docker run` launches the
# desktop boot sequence + VNC/noVNC. IGNORED by the installed OS (it boots via
# systemd), this only affects running the image as a container.
CMD ["/usr/bin/powos-desktop-entrypoint"]
