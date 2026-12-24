#!/bin/bash
# tools/emu/emu.sh: the PowOS emulator lane - a rooted arm64 Android 16 AVD shaped like the OnePlus Open's inner
# screen (2268x2440 at 442 dpi), headless, so window and app checks don't wait for the phone (unit
# units/mac/emu-mac.json; handbook "The emulator lane").
#   emu.sh create          the system image (sdkmanager, in the android-builder image: the Mac has no Java), the AVD,
#                          a cold boot with a writable /system, PowOS as a privileged system app (priv-app + its
#                          privapp-permissions allowlist, as the phone's system module), the test window client, the
#                          settings the phone has (freeform windows), then "powos-ready" (a RAM snapshot, or under the
#                          default angle GPU mode a disk copy: gpu_mode, fresh_boot). Re-run = again.
#   emu.sh start           headless from "powos-ready" (snapshot: seconds; angle: its disk copy, a ~2 min cold boot),
#                          then the APK of origin's tip if the
#                          emulator runs another commit (install). Nothing saved on stop: every start is the same.
#   emu.sh stop            the emulator off (the snapshot stays)
#   emu.sh status          running / booted, the commit its APK is from, the disk it uses
#   emu.sh warm            read-only: the commit a running, booted, answering emulator runs (exit 1, nothing printed,
#                          otherwise) - queue-emu.sh skips `start` when every waiting job's commit is in it
#   emu.sh reset           back to the "powos-ready" snapshot now (a running emulator), APK again if needed
#   emu.sh install [REF]   build REF (default origin's tip) with the normal build system (targets/android/prep-app.sh,
#                          then targets/android/tools/warm-builder.sh, PUBLISH=0: never into android-app-dev/output,
#                          which PowApps serves to the phone) from a clean checkout of it (.claude/worktrees/emu-build)
#                          and `adb install -r` it over the system copy, as the phone's installs go; its commit goes to
#                          /data/local/tmp on the emulator
#   emu.sh update [REF]    REF (default origin's tip) on the running emulator the cheap way (up_to_date): no build when
#                          no APK input changed since the APK it has (or one built before / PowApps serves) - REF's
#                          shell goes on as a layer, as a shell ship on the phone
#   emu.sh save            the running emulator's state becomes "powos-ready" (linux.sh create)
#   emu.sh remove          stop, then delete the AVD, its snapshot and the build checkout (the system image stays)
#   emu.sh clean-recents   every recent task but PowOS's own removed (clean-recents.sh: emulator serial + qemu property
#                          or it refuses) - queue-emu.sh runs it before a check whose header says
#                          `# needs: clean-recents`
#   emu.sh wake            the screen kept on, now (queue-emu.sh runs this before each job: nobody is watching the
#                          emulator, so unlike the phone it must never be left to decide a check can't run because
#                          its screen slept)
# Checks run against it with POWOS_DEVICE=emu (tools/phone/adb.sh picks the emulator); the queue's lane:
# `queue.sh add --dev emu <task> <check> ...` runs at once (tools/phone/verify/queue.sh).
# Disk: refuses to create or start below EMU_MIN_FREE_GB (default 25) free - the Mac's watchdog mails at 15 GB, and
# the Colima VM died at 0.5 GB (2026-10-21). Uses ~13.7 GB: the image 4.3 GB + the AVD 9.4 GB (its snapshot holds the 4
# GB RAM - the emulator raises less to 4096 MB for this screen; the 6 GB data partition is written whole:
# EncryptUserData).
# powos-units: deploy host=mac
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd -P)
ROOT=$(cd "$here/../.." && pwd -P)
REPO=$(cd "$(dirname "$(git -C "$here" rev-parse --path-format=absolute --git-common-dir)")" && pwd -P)
SDK=${ANDROID_SDK_ROOT:-$HOME/Library/Android/sdk}
ADB=$SDK/platform-tools/adb
EMU=$SDK/emulator/emulator
AVD=${EMU_AVD:-powos-open}   # another name = a second emulator beside the lane's (its own EMU_PORT and state; linux.sh)
PORT=${EMU_PORT:-5584}
SERIAL=emulator-$PORT
IMG_PKG="system-images;android-36;google_apis;arm64-v8a"
IMG_DIR=system-images/android-36/google_apis/arm64-v8a
AVD_HOME=${ANDROID_AVD_HOME:-$HOME/.android/avd}
STATE=$HOME/.cache/powos-emu; [ "$AVD" = powos-open ] || STATE=$HOME/.cache/powos-emu-$AVD
BUILD_TREE=$REPO/.claude/worktrees/emu-build
IMAGE=android-app-dev-android-builder:latest
SNAP=powos-ready
# DNS: Pi-hole on PowStation, so the LAN's names (android.pow: the APK, base image, packs and [powos] repo) resolve
# in the emulator as on the phone - the emulator's default (the Mac's resolver via slirp) didn't give them.
EMU_DNS=${EMU_DNS:-192.168.50.100}
COMMIT_FILE=/data/local/tmp/powos-emu-commit   # the commit the emulator runs (APK + shell layer)
APK_FILE=/data/local/tmp/powos-emu-apk-commit  # the commit its APK was built from (shell_layer brings the rest)
# shellcheck source=tools/phone/apk-inputs.sh
. "$ROOT/tools/phone/apk-inputs.sh"   # apk_inputs / apk_base / delta: the ship runner's APK-inputs predicate
mkdir -p "$STATE"
a() { "$ADB" -s "$SERIAL" "$@"; }
say() { echo "emu: $*"; }
die() { echo "emu: $*" >&2; exit "${2:-1}"; }

# --- guards and state ---------------------------------------------------------------------------------------------
free_gb() { df -g "$HOME" | awk 'NR == 2 {print $4}'; }
space_guard() { local f; f=$(free_gb)
  [ "${f:-0}" -ge "${EMU_MIN_FREE_GB:-25}" ] || die "only ${f} GB free on the Mac (< ${EMU_MIN_FREE_GB:-25} GB): not $1 (the emulator grows; the watchdog mails at 15 GB)" 4; }
lock="${XDG_CACHE_HOME:-$HOME/.cache}/powos-emu.lock"
# emu_lock_acquire [label]: exclusive lock for install/reset/remove/stop, modeled on build-slot.sh. If LOCK_HELD=1
# (queue-emu.sh or a job running under it), does nothing - the lock is already held. Waits up to 4 min for a live holder
# (max 240 sleeps at 1s), then refuses. A dead holder's lock is reclaimed. Set a trap to release: trap
# 'emu_lock_release' EXIT.
emu_lock_acquire() { local label=${1:-emu.sh} holder_name waiting
  [ "${LOCK_HELD:-}" = 1 ] && return 0   # already held by parent (queue-emu.sh)
  mkdir -p "$(dirname "$lock")"
  waiting=0
  for i in $(seq 240); do   # 4 min max
    if mkdir "$lock" 2>/dev/null; then echo $$ > "$lock/pid"; echo "$label" > "$lock/label"; return 0; fi
    # Dead holder's lock is reclaimed. pid 1 (launchd) or junk is never a holder: test-emu-lock.sh left
    # "1 dead-holder" in the real ~/.cache (found 11-10, from 11-08), and as root (a container) pid 1 passes kill -0.
    local p; p=$(cat "$lock/pid" 2>/dev/null) || p=""
    if ! [ "$p" -gt 1 ] 2>/dev/null || ! kill -0 "$p" 2>/dev/null; then rm -rf "$lock" 2>/dev/null; continue; fi
    if [ $waiting -eq 0 ]; then
      holder_name=$(cat "$lock/label" 2>/dev/null || echo "?")
      echo "emulator busy: $holder_name (since $(date +%H:%M)), waiting" >&2; waiting=1
    fi
    sleep 1
  done
  die "emulator lock not available after 4 min - giving up" 4
}
# Only this process's own lock: under LOCK_HELD=1 acquire took nothing, and the EXIT trap's release removed the
# holder's lock (12-09: `LOCK_HELD=1 emu.sh stop` dropped a held lock and the queue runner started jobs on an emulator
# being rebuilt) - queue-emu.sh's release already checks the same.
emu_lock_release() { [ "$(cat "$lock/pid" 2>/dev/null)" != "$$" ] || rm -rf "$lock" 2>/dev/null; }
running() { [ "$(a get-state 2>/dev/null)" = device ]; }
# booted: sys.boot_completed=1 AND the package service actually answers. boot_completed can flip true before
# PackageManagerService (and friends) finish registering on a snapshot resume - a pm/am/appops call made right then
# fails ("Can't find service: package"; appops' "getCurrentUserId() on a null object reference"). `install`'s `adb
# install` hit exactly that right after a reboot-and-retry, killing the whole start ("the emulator didn't start",
# f73 2026-10-24) and every queued job with it.
booted() { [ "$(a shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" = 1 ] && a shell 'cmd package path android' >/dev/null 2>&1; }
wait_boot() { local i; for i in $(seq "${1:-300}"); do booted && return 0; sleep 1; done; die "no boot within ${1:-300} s (log: $STATE/emulator.log)"; }
emu_commit() { a shell cat "$COMMIT_FILE" 2>/dev/null | tr -d '\r'; }
tip() { git -C "$REPO" fetch -q origin main 2>/dev/null; git -C "$REPO" rev-parse origin/main; }

# --- the AVD ------------------------------------------------------------------------------------------------------
image() {
  [ -f "$SDK/$IMG_DIR/system.img" ] && return 0
  say "fetching $IMG_PKG (sdkmanager in $IMAGE)"
  docker run --rm -v "$SDK:/sdk" --entrypoint sh "$IMAGE" -c \
    "yes | /opt/android-sdk/cmdline-tools/latest/bin/sdkmanager --sdk_root=/sdk '$IMG_PKG' >/dev/null" || die "sdkmanager failed"
  [ -f "$SDK/$IMG_DIR/system.img" ] || die "no $SDK/$IMG_DIR/system.img after sdkmanager"
}
# The Open's inner screen: the display is 2268x2440 portrait (its panel is landscape under it, as on the phone), 442
# dpi. Written by hand: avdmanager needs a Java the Mac doesn't have, and the file is the whole definition anyway.
avd_files() {
  mkdir -p "$AVD_HOME/$AVD.avd"
  printf 'avd.ini.encoding=UTF-8\npath=%s\npath.rel=avd/%s.avd\ntarget=android-36\n' "$AVD_HOME/$AVD.avd" "$AVD" > "$AVD_HOME/$AVD.ini"
  cat > "$AVD_HOME/$AVD.avd/config.ini" <<EOF
AvdId=$AVD
avd.ini.displayname=PowOS Open (inner screen)
avd.ini.encoding=UTF-8
abi.type=arm64-v8a
hw.cpu.arch=arm64
hw.cpu.ncore=${EMU_CPUS:-4}
hw.ramSize=${EMU_RAM_MB:-4096}
vm.heapSize=512
hw.lcd.width=2268
hw.lcd.height=2440
hw.lcd.density=442
hw.initialOrientation=portrait
hw.keyboard=yes
hw.mainKeys=no
hw.gpu.enabled=yes
hw.gpu.mode=$(gpu_cfg)
hw.audioInput=no
hw.audioOutput=no
hw.camera.back=none
hw.camera.front=none
hw.gps=no
hw.sensors.orientation=no
image.sysdir.1=$IMG_DIR/
tag.id=google_apis
tag.display=Google APIs
PlayStore.enabled=false
disk.dataPartition.size=${EMU_DATA_GB:-6}G
fastboot.forceColdBoot=no
fastboot.forceFastBoot=yes
showDeviceFrame=no
EOF
  gpu_mode new > "$AVD_HOME/$AVD.avd/powos-gpu"
}
# gpu_mode [new]: how the emulator renders. `angle` (the default for a new AVD) = the host GPU through gfxstream's
# Vulkan (MoltenVK -> Metal on the M4 Max) with ANGLE in the guest (GLES on Vulkan, Skia on Vulkan): works headless
# (-no-window, no GUI session) and renders PowOS fully. Measured 12-09 against the old swiftshader_indirect (every
# 2268x2440 frame on the CPU: the lane's ANRs and 15-45 s late broadcasts) - numbers in the handbook's emulator
# section. Plain `-gpu host` (host GLES over macOS's deprecated OpenGL) is NOT an option: Android 16 needs GLES 3.1 and
# SurfaceFlinger aborts "EGLContext creation failed" in a loop. An AVD boots in the mode `create` recorded in its
# powos-gpu (none = an AVD from before 12-09 = swiftshader_indirect); EMU_GPU overrides it (for `create`: the mode to
# make the AVD with). Under angle the emulator refuses snapshots ("Snapshot save is skipped. Reason:
# UNSUPPORTED_VK_APP" - every GL user is a Vulkan user through ANGLE), so "powos-ready" is a disk copy there instead:
# fresh_boot below.
gpu_mode() { [ -n "${EMU_GPU:-}" ] && { echo "$EMU_GPU"; return; }
  [ "${1:-}" = new ] && { echo angle; return; }
  cat "$AVD_HOME/$AVD.avd/powos-gpu" 2>/dev/null || echo swiftshader_indirect; }
# hwui_gl: under angle, apps draw with Skia on GLES (ANGLE), not on Vulkan - the emulator boots them with
# androidboot.debug.hwui.renderer=skiavk, and with that home's RenderThread hung for good in gfxstream's
# vkQueueSubmit -> vkQueueWaitIdle (12-09: e2e-desktop part 1 froze home's page right after the drawer opened, every
# cdp call timed out; the same run on skiagl PASSed). An init .rc on /system (writable here) that runs after
# init.ranchu.rc's early-init setprop. SurfaceFlinger stays on its default (skiavkthreaded: never hung).
hwui_gl() { [ "$(gpu_mode)" = angle ] || return 0
  a shell 'printf "on post-fs\n    setprop debug.hwui.renderer skiagl\n" > /system/etc/init/powos-emu-hwui.rc && chmod 644 /system/etc/init/powos-emu-hwui.rc && chcon u:object_r:system_file:s0 /system/etc/init/powos-emu-hwui.rc' \
    || die "can't write /system/etc/init/powos-emu-hwui.rc"; }
gpu_cfg() { local m; m=$(gpu_mode new); [ "$m" = angle ] && echo host || echo "$m"; }
gpu_args() { case $(gpu_mode) in angle) echo "-gpu host -feature GuestAngle" ;; *) echo "-gpu $(gpu_mode)" ;; esac; }
# boot <extra emulator args...>: headless, in the background, logged.
boot() {
  running && return 0
  say "booting $AVD on $SERIAL"
  "$ADB" start-server >/dev/null 2>&1
  local g; read -ra g <<<"$(gpu_args)"
  nohup "$EMU" -avd "$AVD" -port "$PORT" -no-window -no-audio -no-boot-anim -writable-system \
    "${g[@]}" -camera-back none -camera-front none -dns-server "$EMU_DNS" "$@" \
    > "$STATE/emulator.log" 2>&1 &
  echo $! > "$STATE/emulator.pid"
  local i; for i in $(seq 120); do running && break; kill -0 "$(cat "$STATE/emulator.pid")" 2>/dev/null || die "the emulator exited: $(tail -5 "$STATE/emulator.log")"; sleep 1; done
  wait_boot 400
}
# halt: the emulator off, and gone (its files closed) before anything touches the AVD; 30 s, then killed.
# Gone from adb's list too: adb keeps a killed emulator as "device" for a few seconds, and a `start` right after a
# halt (create's disk copy, 12-09) took it for running, skipped the boot and died in root_up.
halt() { local i
  a emu kill >/dev/null 2>&1
  for i in $(seq 30); do pgrep -f -- "-avd $AVD( |$)" >/dev/null || break; sleep 1; done
  pgrep -f -- "-avd $AVD( |$)" >/dev/null && { pkill -9 -f -- "-avd $AVD( |$)"; sleep 1; }
  for i in $(seq 15); do running || return 0; sleep 1; done; }
# The "powos-ready" state. swiftshader: the emulator's RAM snapshot. angle (no snapshots, see gpu_mode): APFS clones
# (cp -c: no extra disk until the disks diverge) of the AVD's disks, taken by `create` with the emulator off, put back
# before every cold boot - so every start is the same here too, a cold boot (~1 min) instead of a resume.
GOLDEN=$AVD_HOME/$AVD.avd/$SNAP
DISKS="userdata-qemu.img userdata-qemu.img.qcow2 system.img.qcow2 vendor.img.qcow2 cache.img cache.img.qcow2 encryptionkey.img encryptionkey.img.qcow2"
uses_snapshot() { [ "$(gpu_mode)" != angle ]; }
ready_save() { local f
  if uses_snapshot; then
    a emu avd snapshot save "$SNAP" | tr -d '\r' | grep -v '^OK$' | grep . && die "snapshot $SNAP not saved (above)"; return 0; fi
  halt; rm -rf "$GOLDEN"; mkdir -p "$GOLDEN"
  for f in $DISKS; do [ -f "$AVD_HOME/$AVD.avd/$f" ] && { cp -c "$AVD_HOME/$AVD.avd/$f" "$GOLDEN/$f" || die "can't clone $f"; }; done
  return 0; }
# fresh_boot: the emulator up in the "powos-ready" state (it must be off).
fresh_boot() { local f
  if uses_snapshot; then boot -snapshot "$SNAP" -no-snapshot-save; return; fi
  [ -f "$GOLDEN/userdata-qemu.img.qcow2" ] || die "no $GOLDEN (an angle AVD from before the disk copy): emu.sh create" 2
  for f in "$GOLDEN"/*; do cp -c "$f" "$AVD_HOME/$AVD.avd/$(basename "$f")" || die "can't restore $(basename "$f")"; done
  boot -no-snapshot-load -no-snapshot-save; }
# wait_dev [s]: adb sees the emulator as a device (never adb's own unbounded wait-for-device: it held `start` 20 min on
# a dead emulator, 2026-10-24).
wait_dev() { local i; for i in $(seq "${1:-120}"); do running && return 0; sleep 1; done; die "the emulator isn't an adb device after ${1:-120} s"; }
root_up() { a root >/dev/null 2>&1; sleep 2; wait_dev; wait_boot 120; }

# --- PowOS as the phone has it -------------------------------------------------------------------------------------
# gradle_cause OUT: why a Gradle build failed - its "What went wrong" section and the e:/error:/CMake Error/Caused by
# lines, not the stack trace's tail (f524: the tail was 20 lines of org.gradle.internal frames, the cause lost).
gradle_cause() {
  { echo "$1" | awk '/^\* What went wrong:/{w=1} /^\* Try:/{w=0} w'
    echo "$1" | grep -E -A1 '^e: |error:|CMake Error|^warm-builder: '
  } | grep -Ev "^\s*('|#!|-- |at |See also|C\+\+ build system|from /work|--$|$)" | sed 's/^[[:space:]]*//' | awk '!seen[$0]++' | head -30
  grep -q '^\* What went wrong:' <<<"$1" || tail -20 <<<"$1"
}
# build REF: the APK of REF from the normal build system, into $STATE/apk/<commit>.apk; prints its path.
build() {
  local ref=${1:-} c out apk
  [ -n "$ref" ] && c=$(git -C "$REPO" rev-parse "$ref^{commit}" 2>/dev/null) || c=$(tip)
  [ -n "$c" ] || die "no commit for ${ref:-the origin tip}"
  [ -f "$STATE/apk/$c.apk" ] && { echo "$STATE/apk/$c.apk"; return 0; }
  # A clean checkout of exactly that commit (build-app.sh's rule: only committed code ships), under ~/Projects: the
  # builder mounts only that.
  if [ ! -e "$BUILD_TREE/.git" ]; then git -C "$REPO" worktree add -q --detach "$BUILD_TREE" "$c" >&2 || die "can't make $BUILD_TREE"
  else git -C "$BUILD_TREE" checkout -q --detach -f "$c" >&2 && git -C "$BUILD_TREE" clean -qfd -- shell targets/android/app >&2; fi
  case "$BUILD_TREE" in "$HOME"/Projects/*) ;; *) die "$BUILD_TREE isn't under ~/Projects (the builder mounts only that)" ;; esac
  # The inputs Gradle packs that aren't in git (PowStream native client, bundled apps, shell stamp), as every APK build
  # stages them: without them CMake refused and every emulator build failed (11-23, f524). The tree's own prep-app.sh
  # (its pins); ours for a commit from before it existed.
  local prep=$BUILD_TREE/targets/android/prep-app.sh; [ -x "$prep" ] || prep=$ROOT/targets/android/prep-app.sh
  # powos-units: ~/.cache/powos-emu/build.log
  say "staging $(git -C "$REPO" rev-parse --short "$c")'s non-git APK inputs (prep-app.sh)" >&2
  "$prep" "$BUILD_TREE" > "$STATE/build.log" 2>&1 || { tail -20 "$STATE/build.log" >&2; die "prep-app.sh failed (all of it: $STATE/build.log)"; }
  say "building $(git -C "$REPO" rev-parse --short "$c") (warm builder, PUBLISH=0)" >&2
  out=$(PUBLISH=0 "$ROOT/targets/android/tools/warm-builder.sh" build "/Projects${BUILD_TREE#$HOME/Projects}/targets/android/app" 2>&1) ||
    { echo "$out" >> "$STATE/build.log"; gradle_cause "$out" >&2; die "the build failed (all of it: $STATE/build.log)"; }
  apk=$(echo "$out" | sed -n 's/^warm-builder: built \(.*\.apk\) (not published.*/\1/p' | tail -1)
  [ -n "$apk" ] || { echo "$out" | tail -10 >&2; die "the builder named no APK"; }
  mkdir -p "$STATE/apk"; rm -f "$STATE"/apk/*.apk   # one kept: the newest
  docker cp "powos-gradle-warm:$apk" "$STATE/apk/$c.apk" >/dev/null || die "can't copy $apk out of the builder"
  echo "$STATE/apk/$c.apk"
}
# The phone's system module, on the emulator's /system: the APK in /system/priv-app/PowOS and the reviewed allowlist
# (targets/android/system-module/privapp-permissions.txt) as
# /system/etc/permissions/privapp-permissions-com.powos.app.xml. A privileged permission the APK asks for that the list
# doesn't name is DENIED there (deny-permission: the phone doesn't grant it either) - with enforce on, an unlisted one
# would stop the boot.
priv() {
  local apk=$1 req emupriv allow deny x=$STATE/privapp-permissions-com.powos.app.xml
  req=$(docker run --rm -v "$(dirname "$apk"):/w:ro" --entrypoint /opt/android-sdk/build-tools/35.0.0/aapt2 "$IMAGE" dump permissions "/w/$(basename "$apk")" |
    sed -n "s/^uses-permission: name='\([^']*\)'.*/\1/p" | sort -u)
  emupriv=$(a shell pm list permissions -f 2>/dev/null | tr -d '\r' | awk -F: '/^\+ permission:/{p=$2} /protectionLevel:/ && $2 ~ /privileged/ {print p}' | sort -u)
  allow=$(grep -v '^\s*\(#\|$\)' "$ROOT/targets/android/system-module/privapp-permissions.txt" | sort -u)
  deny=$(comm -23 <(comm -12 <(echo "$req") <(echo "$emupriv")) <(echo "$allow"))
  # powos-units: ~/.cache/powos-emu/privapp-permissions-com.powos.app.xml
  { echo '<?xml version="1.0" encoding="utf-8"?>'
    echo '<!-- tools/emu/emu.sh: the PowOS system module'"'"'s allowlist (privapp-permissions.txt) on the emulator. -->'
    echo '<permissions>'; echo '    <privapp-permissions package="com.powos.app">'
    # powos-units: ~/.cache/powos-emu/privapp-permissions-com.powos.app.xml
    echo "$allow" | grep . | sed 's/.*/        <permission name="&"\/>/'
    # powos-units: ~/.cache/powos-emu/privapp-permissions-com.powos.app.xml
    echo "$deny" | grep . | sed 's/.*/        <deny-permission name="&"\/>/'
    echo '    </privapp-permissions>'; echo '</permissions>'; } > "$x"
  say "priv-app: allowlisted $(echo "$allow" | grep -c .), denied (asked, not on the reviewed list) $(echo "$deny" | grep -c .)"
  grep -qi 'reboot' <<<"$(a remount 2>&1)" && { say "first remount: rebooting once"; a reboot; wait_dev; wait_boot 300; root_up; a remount >/dev/null 2>&1; }
  a shell mkdir -p /system/priv-app/PowOS || die "/system isn't writable (remount failed)"
  a push "$apk" /system/priv-app/PowOS/PowOS.apk >/dev/null 2>&1 && a push "$x" /system/etc/permissions/privapp-permissions-com.powos.app.xml >/dev/null 2>&1 || die "push to /system failed"
  a shell 'chmod 644 /system/priv-app/PowOS/PowOS.apk /system/etc/permissions/privapp-permissions-com.powos.app.xml; chcon u:object_r:system_file:s0 /system/priv-app/PowOS /system/priv-app/PowOS/PowOS.apk /system/etc/permissions/privapp-permissions-com.powos.app.xml'
}
# The recents slot (targets/android/system-module/overlays/recents, the static framework RRO naming PowOS
# config_recentsComponentName): with it PowOS holds the recents role's permissions (MANAGE_ACTIVITY_TASKS: every
# task's window, READ_FRAME_BUFFER ...) as on the phone. Compiled and signed as build-module.sh does (its overlay key).
recents_overlay() {
  local o=$STATE/overlay keys=$HOME/.local/share/powos
  [ -f "$keys/overlay.jks" ] || die "no $keys/overlay.jks (build-module.sh makes it once)"
  rm -rf "$o"; mkdir -p "$o"; cp -R "$ROOT/targets/android/system-module/overlays/recents" "$o/recents"; cp "$keys/overlay.jks" "$o/"
  docker run --rm -v "$o:/t" --entrypoint bash "$IMAGE" -c 'set -e; B=/opt/android-sdk/build-tools/35.0.0; o=/t/recents
    $B/aapt2 compile --dir $o/res -o $o/res.zip
    $B/aapt2 link -o $o/unsigned.apk -I /opt/android-sdk/platforms/android-36/android.jar --manifest $o/AndroidManifest.xml $o/res.zip
    $B/apksigner sign --ks /t/overlay.jks --ks-pass pass:powos-overlay --ks-key-alias overlay --out /t/PowOS-recents.apk $o/unsigned.apk' >/dev/null || die "the recents overlay didn't build"
  a push "$o/PowOS-recents.apk" /system/product/overlay/PowOS-recents.apk >/dev/null 2>&1 || die "can't push the recents overlay"
  a shell 'chmod 644 /system/product/overlay/PowOS-recents.apk; chcon u:object_r:system_file:s0 /system/product/overlay/PowOS-recents.apk'
}
# su as the phone has it (Magisk grants PowOS root): tools/emu/su.c, built with the NDK the warm builder has.
su_install() {
  local d=$STATE/su; mkdir -p "$d"
  if [ ! -f "$d/su" ] || [ "$here/su.c" -nt "$d/su" ]; then
    "$ROOT/targets/android/tools/warm-builder.sh" start >/dev/null 2>&1 || die "the warm builder (NDK) isn't up"
    docker cp "$here/su.c" powos-gradle-warm:/tmp/powos-emu-su.c >/dev/null
    docker exec powos-gradle-warm sh -c 'cc=$(ls -d /opt/android-sdk/ndk/*/toolchains/llvm/prebuilt/linux-*/bin/aarch64-linux-android30-clang | tail -1); "$cc" -O2 -static -o /tmp/powos-emu-su /tmp/powos-emu-su.c' || die "su.c didn't build"
    docker cp powos-gradle-warm:/tmp/powos-emu-su "$d/su" >/dev/null || die "can't copy su out"
  fi
  a push "$d/su" /system/xbin/su >/dev/null 2>&1 || die "can't push su"
  a shell 'chmod o+x /system/xbin; chown root:shell /system/xbin/su; chmod 6755 /system/xbin/su; chcon u:object_r:su_exec:s0 /system/xbin/su'
}
# su_up (every start, via grants_like_phone): the AVD's su is su.c's current build, and its root daemon runs - the app's
# su is a client of it (app seccomp forbids a setuid su: SIGSYS, exit 159; su.c's header). A snapshot or AVD made
# before 12-03 gets the new su here (remount: verity is off after the first start).
su_up() {
  local d=$STATE/su
  if [ ! -f "$d/su" ] || [ "$here/su.c" -nt "$d/su" ] || [ "$(a shell sha256sum /system/xbin/su 2>/dev/null | cut -d' ' -f1)" != "$(shasum -a 256 "$d/su" | cut -d' ' -f1)" ]; then
    a remount >/dev/null 2>&1; su_install
  fi
  a shell '/system/xbin/su --daemon' >/dev/null 2>&1 || die "the emulator's su daemon didn't start"
}
# Older snapshots have xbin at 0750: adb is root, but the app cannot even reach su.
# Repair only that directory's traversal bit; su.c still checks its caller's uid.
su_access() {
  a shell 'test -e /system/xbin/su' >/dev/null 2>&1 || return 0
  local mode; mode=$(a shell stat -c %a /system/xbin | tr -d '\r')
  [[ "$mode" =~ ^[0-7]+$ ]] || die "cannot read /system/xbin permissions"
  [ $((0$mode & 1)) -ne 0 ] && return 0
  a remount >/dev/null 2>&1 || die "cannot remount to repair su access"
  a shell chmod o+x /system/xbin || die "cannot grant the app traversal to su"
  say "repaired app access to /system/xbin/su"
}
# The phone's settings the window paths need, and SELinux permissive (the phone's Magisk policy lets PowOS's su
# children do what they do; the emulator has no Magisk).
# persist.powos.root=1: the flag rooted.sh sets on the phone (RootMode.java: home made Android's default through su,
# ...). Freeform support is read at boot: set before create's last reboot.
# settings_enable_monitor_phantom_procs false: "Disable child process restrictions" (developer options), the engine's
# documented requirement (targets/android/tools/device-test.sh push-rootfs) - without it Android's phantom process
# killer ("Trimming phantom processes", past 32 children) ends KWin and the session bus as Plasma starts, no root.
settings_like_phone() {
  a shell 'setprop persist.powos.root 1; settings put global settings_enable_monitor_phantom_procs false; settings put global enable_freeform_support 1; settings put global force_resizable_activities 1; settings put global development_settings_enabled 1;
    settings put global window_animation_scale 1; settings put system screen_off_timeout 2147483647; svc power stayon true; locksettings set-disabled true 2>/dev/null; true'
}
# HACK: SELinux permissive on the emulator: its policy has no rules for the PowOS app's su children (the phone's Magisk
# patches them in). Real fix: Magisk (su + sepolicy patches) on the AVD, then enforcing (docs/REMOTE-POWOS.md section
# 4).
selinux_permissive() { a shell setenforce 0; su_access; }
# What the phone's user granted PowOS over time: every runtime permission it asks for, drawing over apps (the window
# frames, edge handles: TYPE_APPLICATION_OVERLAY), all files, notification access (home's notification list, What
# needs me, snooze) and Do not disturb access (focus modes). And the AVD's own launcher off: no longer the recents
# app, it crash-loops ("Application Error" over home); Android System Intelligence's language-pack download page came up
# in front of the checks. show_ime_with_hard_keyboard 1: the AVD has a hardware keyboard (hw.keyboard=yes, an
# alphabetic one) and with it Android brings no soft keyboard for a tapped field (12-03 ww-keyboard: "no keyboard came
# up for the tap"); the phone has none, so its keyboard always shows. Idempotent: at every start (installs keep grants).
grants_like_phone() {
  su_up
  a shell 'for p in $(dumpsys package com.powos.app | sed -n "s/^ *\(android\.permission\.[A-Z_]*\): granted=false.*/\1/p" | sort -u); do pm grant com.powos.app $p 2>/dev/null; done
    appops set com.powos.app SYSTEM_ALERT_WINDOW allow; appops set com.powos.app MANAGE_EXTERNAL_STORAGE allow; appops set com.powos.app GET_USAGE_STATS allow
    cmd notification allow_listener com.powos.app/dev.omalauncher.widgets.runtime.MediaListener; cmd notification allow_dnd com.powos.app
    pm disable-user --user 0 com.google.android.apps.nexuslauncher >/dev/null 2>&1
    pm disable-user --user 0 com.google.android.as >/dev/null 2>&1
    settings put secure show_ime_with_hard_keyboard 1; true'
  caption_like_phone
}
# The AVD has adb root, not Magisk: a successful run-as su does not prove the app's
# own sandbox can spawn it. Apply the app's existing caption overlay from adb so
# the window tests exercise PowOS's one-title-bar setup on this image too.
caption_like_phone() {
  a shell 'apk=$(pm path com.powos.app | head -1)
    test -n "$apk" && CLASSPATH=${apk#package:} app_process /system/bin dev.omalauncher.system.OemCaption &&
    cmd overlay enable com.android.shell:PowosNoCaption' >/dev/null || die "cannot configure PowOS window captions"
}
# stay_awake: the emulator's screen on and staying on. Nobody is looking at it (unlike the phone, whose checks must
# NEVER wake the screen - a real person may be asleep next to it): the emulator lane owns the opposite rule, and
# must enforce it itself rather than trust a setting baked into the snapshot to survive every reboot/reset (f72,
# 2026-10-24: an emulator check SKIPped rc 3 - "the screen isn't awake" - because it hit the PHONE's don't-wake rule).
stay_awake() { a shell 'svc power stayon true; input keyevent KEYCODE_WAKEUP' >/dev/null 2>&1; }
testwin() {
  local apk; apk=$("$here/testwin/build.sh") || die "the test window client didn't build"
  a install -r "$apk" >/dev/null || die "the test window client didn't install"
}
install() {
  local apk c; apk=$(build "${1:-}") || exit 1; c=$(basename "$apk" .apk)
  a install -r -d "$apk" >/dev/null 2>"$STATE/install.err" || die "adb install failed: $(cat "$STATE/install.err")"
  # powos-units: ~/.android/avd/powos-open.avd/*
  a shell "echo $c > $COMMIT_FILE; echo $c > $APK_FILE"
  a shell 'pm enable com.powos.app/andro.marchy.HomeShell >/dev/null 2>&1; cmd package set-home-activity --user 0 com.powos.app/andro.marchy.HomeShell >/dev/null 2>&1; am start -W -a android.intent.action.MAIN -c android.intent.category.HOME >/dev/null'
  say "PowOS from $(git -C "$REPO" rev-parse --short "$c") installed ($(a shell dumpsys package com.powos.app | tr -d '\r' | grep -m1 -o 'versionCode=[0-9]*'))"
}
# home_ready: home's page booted (window.__powosAlive, as ship-apk waits for) - right after an install or a snapshot
# load the page takes 10-20 s on the software renderer, and a check started before read errors as home's state (the
# layout hash at its start was an error's, "home layout CHANGED", 2026-10-24). 120 s at most.
# "alive" isn't "ready": the page can answer before its OWN layout (bottom bar, dock) has actually rendered - a
# check that launches an app right then gets a task, but WindowFrames gives it no title bar yet ("no title bar to
# maximise from", home's bar unmeasurable, f71 2026-10-24: the first job right after an install/boot raced this).
# So also wait for the bar to be a real rect, unchanged across two reads 1.5 s apart (home stopped moving).
BARSEL='[...document.querySelectorAll(".home > .bar, .home > .dock, .home > .bottom-bar")].map(e=>{const r=e.getBoundingClientRect();return [Math.round(r.top),Math.round(r.height)]}).filter(r=>r[1]>0)'
bar_rect() { POWOS_DEVICE=emu CDP_TIMEOUT_S=5 "$ROOT/tools/phone/cdp.sh" eval home "JSON.stringify($BARSEL)" 2>/dev/null | tr -d '\r'; }
home_ready() { local i bar1 bar2
  for i in $(seq 60); do
    if [ "$(POWOS_DEVICE=emu CDP_TIMEOUT_S=5 "$ROOT/tools/phone/cdp.sh" eval home 'String(window.__powosAlive)' 2>/dev/null | tr -d '"\r')" = true ]; then
      bar1=$(bar_rect)
      if [ -n "$bar1" ] && [ "$bar1" != '[]' ]; then
        sleep 1.5; bar2=$(bar_rect)
        [ "$bar1" = "$bar2" ] && return 0
      fi
    fi
    sleep 2; done
  say "home's page didn't answer within 120 s"; return 1; }
# past_setup: PowOS past its first-run step ("set up PowOS - How will you use this device?", screens.tsx JoinScreen,
# opened over home while PowStation.kt's choice is "choose"), chosen the user's way: "Use PowOS on its own" tapped, then
# "done" (PowStation.act standalone writes files/devices/powstation-choice). The snapshot predates the choice, so every
# start/reset/install showed it over home - lock-media's 12-09 trial shot the setup step + an ANR dialog where the lock
# face should have been. Every emu check starts from a set-up PowOS, never per check. A device joined or already
# chosen (enrollment.json / powstation-choice): nothing to do. Up to 20 s for the step to show.
JOIN_JS='(()=>{const s=document.querySelector("[data-join-choice=standalone]");if(!s)return "none";if(!s.classList.contains("on")){s.click();return "chosen"}const d=[...document.querySelectorAll(".scr-join .scr-act")].find(b=>b.textContent.trim()==="done");if(d){d.click();return "closed"}return "chosen"})()'
past_setup() { local i r=""
  r=$(a shell 'cd /data/data/com.powos.app/files/devices 2>/dev/null && { [ -e powstation-choice ] || [ -e enrollment.json ]; } && echo set' 2>/dev/null | tr -d '\r')
  [ "$r" = set ] && return 0
  r=""
  for i in $(seq 20); do
    r=$(POWOS_DEVICE=emu CDP_TIMEOUT_S=5 "$ROOT/tools/phone/cdp.sh" eval home "$JOIN_JS" 2>/dev/null | tr -d '"\r' | tail -1)
    [ "$r" = closed ] && { say "first-run setup: 'Use PowOS on its own' chosen"; return 0; }
    sleep 1; done
  say "first-run setup not passed (last: '${r:-no answer}') - checks will see it over home"; }
# anr_check: an "isn't responding" dialog up on the emulator (a PowOS or other app's ANR) is never left for the next
# check to read as its screen. Its traces (/data/anr, gone with the next snapshot load) are kept under
# $STATE/anr-<time>/ and named, then the dialog is closed (= "Wait": the app keeps running, nothing killed) and checked
# gone. Back does NOT close it (12-09: "closed with Back" logged, the System UI ANR dialog stayed up 3 h, touch-modal over
# all of display 0: it ate ww-keyboard's taps on a web window's field and took the top focus off the app's display -
# read as "no keyboard"). ACTION_CLOSE_SYSTEM_DIALOGS from the shell uid dismisses it (BaseErrorDialog's receiver).
anr_up() { local v; v=$(a shell 'dumpsys window windows' 2>/dev/null | tr -d '\r'); grep -m1 -oE 'Application Not Responding: [^ }]*' <<<"$v" || true; }
anr_check() { local w d i
  w=$(anr_up)
  [ -n "$w" ] || return 0
  d=$STATE/anr-$(date +%Y%m%d-%H%M%S); mkdir -p "$d"   # powos-units: ~/.cache/powos-emu/anr-*
  a shell 'dumpsys activity processes' 2>/dev/null | tr -d '\r' | grep -iE 'notResponding|anr' > "$d/processes.txt"
  a pull /data/anr "$d" >/dev/null 2>&1
  a shell am broadcast -a android.intent.action.CLOSE_SYSTEM_DIALOGS >/dev/null 2>&1
  for i in 1 2 3 4 5; do [ -z "$(anr_up)" ] && { say "ANR dialog up ($w) - traces kept in $d; closed"; return 0; }; sleep 1; done
  say "ANR dialog up ($w) - traces kept in $d; NOT closed (still on screen): checks will tap into it"; }
# shell_layer BASE WANT: WANT's shell on an APK built from BASE, the way the phone gets a shell ship (shell/push.sh):
# the shell payload BASE..WANT (apk-inputs.sh delta) as overrides in the app's files/shell, between .pushing written
# and removed (HotReload reloads once), and files/shell-layer.txt "<commit time> <commit>" of WANT (ShellHost.kt
# ShellSource serves the layer only while it is at least as new as the APK's own shell). Old overrides go first: a
# snapshot load already dropped them, an `update` on a running emulator must not keep a previous layer's files.
shell_layer() { local base=$1 want=$2 add=() f uid t=$STATE/shell-layer.tar
  while read -r f; do [ "${f:0:1}" = + ] && add+=("shell/${f:1}"); done < <(cd "$REPO" && delta "$base" "$want")
  uid=$(a shell stat -c %u /data/data/com.powos.app | tr -d '\r'); [[ "$uid" =~ ^[0-9]+$ ]] || die "no PowOS data dir on the emulator"
  a shell "cd /data/data/com.powos.app/files && mkdir -p shell && echo > shell/.pushing && find shell -mindepth 1 -maxdepth 1 ! -name .pushing -exec rm -rf {} + ; rm -rf shell-push.json shell-prev shell-commits.txt shell-layer.txt shell-staging" || die "can't clear the emulator's shell overrides"
  if [ ${#add[@]} -gt 0 ]; then
    # powos-units: ~/.cache/powos-emu/shell-layer.tar
    git -C "$REPO" archive --format=tar -o "$t" "$want" -- "${add[@]}" || die "git archive of ${want:0:9}'s shell failed"
    a push -q "$t" /data/local/tmp/powos-shell-layer.tar >/dev/null || die "can't push the shell layer"
    a shell "cd /data/data/com.powos.app/files && mkdir shell-staging && tar -xf /data/local/tmp/powos-shell-layer.tar -C shell-staging && cp -R shell-staging/shell/. shell/ && rm -rf shell-staging /data/local/tmp/powos-shell-layer.tar" || die "can't unpack the shell layer"
    rm -f "$t"
  fi
  a shell "cd /data/data/com.powos.app/files && echo '$(git -C "$REPO" log -1 --format='%ct %H' "$want")' > shell-layer.txt && chown -R $uid:$uid shell shell-layer.txt && rm -f shell/.pushing" || die "can't stamp the shell layer"
  say "shell of $(git -C "$REPO" rev-parse --short "$want") on the APK of $(git -C "$REPO" rev-parse --short "$base") (${#add[@]} file(s), no APK input changed)"
}
# apk_commit: the commit the emulator's installed APK was built from (APK_FILE; an emulator from before 12-03 only has
# COMMIT_FILE, which then was the APK's).
apk_commit() { local c; c=$(a shell cat "$APK_FILE" 2>/dev/null | tr -d '\r'); [ -n "$c" ] && echo "$c" || emu_commit; }
# powapps_commit: the commit of the APK the ship runner last published (PowApps, android-app-dev/output/powos.apk:
# its assets/shell/shell-build.txt "<commit time> <commit>") - an APK built already, reused instead of built again.
POWAPPS_APK=${EMU_POWAPPS_APK:-$HOME/Projects/android-app-dev/output/powos.apk}
powapps_commit() { [ -f "$POWAPPS_APK" ] && unzip -p "$POWAPPS_APK" assets/shell/shell-build.txt 2>/dev/null | awk 'NF == 2 {print $2}'; }
# up_to_date: origin's tip (or EMU_COMMIT) on the emulator - as cheaply as it can be: nothing when it's there; else an
# APK whose commit has the same APK inputs (apk-inputs.sh apk_base: the one installed, the last one emu.sh built, the
# one PowApps serves - in that order) plus the tip's shell as a layer (shell_layer); a build only when the APK inputs
# changed. A check-script or docs commit costs seconds, not a ~6 min warm-builder build.
up_to_date() { local want=${EMU_COMMIT:-$(tip)} cur base cand=() f
  want=$(git -C "$REPO" rev-parse "$want^{commit}" 2>/dev/null) || die "no commit ${EMU_COMMIT:-for the origin tip}"
  cur=$(emu_commit); [ "$cur" = "$want" ] && return 0
  cand=("$(apk_commit)"); for f in "$STATE"/apk/*.apk; do [ -f "$f" ] && cand+=("$(basename "$f" .apk)"); done; cand+=("$(powapps_commit)")
  if base=$(cd "$REPO" && apk_base "$want" "${cand[@]}"); then
    if [ "$base" != "$(apk_commit)" ]; then
      if [ -f "$STATE/apk/$base.apk" ]; then f=$STATE/apk/$base.apk; else f=$POWAPPS_APK; fi
      a install -r -d "$f" >/dev/null 2>"$STATE/install.err" || { say "reusing the APK of ${base:0:9} failed ($(head -c 200 "$STATE/install.err")) - building"; install "$want"; return; }
      a shell "echo $base > $APK_FILE"
    fi
    shell_layer "$base" "$want"
    a shell "echo $want > $COMMIT_FILE"
    return 0
  fi
  install "$want"
}

# Tier-1 (test-emu-boot-checks.sh) sources this file to call booted() and home_ready() against a fake adb:
# define everything, dispatch nothing. The block below ends in `exit`, which ends the sourcing shell too - that
# is what left every one of those checks answering "" since the block landed (12-24).
[ -n "${EMU_NO_DISPATCH:-}" ] && return 0

{ # read whole before it runs: a file edited under a running update went on in "remove" (12-24)
case "${1:-}" in
create)
  emu_lock_acquire "create"
  trap 'emu_lock_release' EXIT
  space_guard "creating the AVD"
  image; halt
  rm -rf "$AVD_HOME/$AVD.avd"; avd_files
  boot -no-snapshot-load -no-snapshot-save
  root_up
  # The first remount on a fresh AVD turns verity off and needs a reboot.
  grep -qi reboot <<<"$(a remount 2>&1)" && { say "remount: rebooting once (verity off)"; a reboot; wait_dev; wait_boot 300; root_up; a remount >/dev/null 2>&1; }
  su_install
  apk=$(build "${2:-}") || exit 1
  priv "$apk"; recents_overlay; settings_like_phone; hwui_gl
  say "rebooting with PowOS as a system app"; a reboot; wait_dev; wait_boot 300; root_up
  # The same APK installed over the system copy, as the phone's updates go: a priv-app's native libs aren't extracted
  # (no lib/ next to /system/priv-app/PowOS/PowOS.apk), so the system copy alone dies in App.onCreate ("dlopen failed:
  # library libandromarchy_consumer.so not found", 12-09). Before, only start's install of a newer tip hid that.
  a install -r -d "$apk" >/dev/null 2>"$STATE/install.err" || die "adb install failed: $(cat "$STATE/install.err")"
  # powos-units: ~/.android/avd/powos-open.avd/*
  a shell "echo $(basename "$apk" .apk) > $COMMIT_FILE; echo $(basename "$apk" .apk) > $APK_FILE"
  selinux_permissive; grants_like_phone; testwin
  a shell 'pm enable com.powos.app/andro.marchy.HomeShell >/dev/null 2>&1; cmd package set-home-activity --user 0 com.powos.app/andro.marchy.HomeShell >/dev/null 2>&1; am start -W -a android.intent.action.MAIN -c android.intent.category.HOME >/dev/null'
  stay_awake; home_ready || die "home's page doesn't come up on the new AVD - not saving $SNAP"
  sleep 20   # home's first boot (shell unpacked, pages up) into the snapshot
  ready_save
  say "created: $SNAP ($(uses_snapshot && echo snapshot || echo "disk copy, emulator off"); AVD $(du -sh "$AVD_HOME/$AVD.avd" | cut -f1), APFS clones counted twice)"
  ;;
start)
  [ -f "$AVD_HOME/$AVD.avd/config.ini" ] || die "no AVD: emu.sh create" 2
  # A wedged emulator (system_server killed by its watchdog in a loop: its renderer stuck in
  # HardwareRenderer.setStopped, "Can't find service: package", 2026-10-24 04:29) answers adb but not as Android:
  # its package service is asked first, and a dead one is stopped and started again from the snapshot.
  if pgrep -f -- "-avd $AVD( |$)" >/dev/null && { ! running || ! a shell cmd package path com.powos.app >/dev/null 2>&1; }; then
    say "the emulator runs but Android doesn't answer (wedged or offline) - starting again from $SNAP"; halt; fi
  if ! running; then space_guard "starting"; fresh_boot; fi
  root_up; selinux_permissive
  up_to_date; grants_like_phone; stay_awake
  if ! home_ready; then say "starting again from $SNAP"; halt; fresh_boot; root_up; selinux_permissive
    up_to_date; grants_like_phone; stay_awake; home_ready || die "home's page doesn't come up on the emulator ($STATE/emulator.log)"; fi
  past_setup; anr_check
  say "up on $SERIAL (POWOS_DEVICE=emu)"
  ;;
stop)
  emu_lock_acquire "stop"
  trap 'emu_lock_release' EXIT
  if running || pgrep -f -- "-avd $AVD( |$)" >/dev/null; then halt; say "stopped"; else say "not running"; fi ;;
status)
  if running; then echo "running on $SERIAL (gpu $(gpu_mode)), booted=$(booted && echo yes || echo no), PowOS from $(emu_commit | cut -c1-9)"; else echo "not running"; fi
  echo "disk: AVD $(du -sh "$AVD_HOME/$AVD.avd" 2>/dev/null | cut -f1), image $(du -sh "$SDK/$IMG_DIR" 2>/dev/null | cut -f1), Mac free $(free_gb) GB"
  ;;
warm)
  running && booted && a shell cmd package path com.powos.app >/dev/null 2>&1 || exit 1
  c=$(emu_commit); [ -n "$c" ] || exit 1; echo "$c" ;;
reset)
  emu_lock_acquire "reset"
  trap 'emu_lock_release' EXIT
  running || exec "$0" start
  if uses_snapshot; then a emu avd snapshot load "$SNAP" | tr -d '\r' | grep -v '^OK$'; wait_dev; wait_boot 120
  else halt; fresh_boot; fi
  root_up; selinux_permissive; up_to_date; grants_like_phone; stay_awake; home_ready; past_setup; anr_check
  say "reset to $SNAP"
  ;;
install)
  emu_lock_acquire "install"
  trap 'emu_lock_release' EXIT
  running || die "not running: emu.sh start" 2; root_up; install "${2:-}"; grants_like_phone; stay_awake; home_ready; past_setup; anr_check ;;
update)
  emu_lock_acquire "update"
  trap 'emu_lock_release' EXIT
  running || die "not running: emu.sh start" 2; root_up; [ -n "${2:-}" ] && EMU_COMMIT=$2; up_to_date; grants_like_phone; stay_awake; home_ready; past_setup; anr_check ;;
wake) running || die "not running: emu.sh start" 2; stay_awake ;;
clean-recents) running || die "not running: emu.sh start" 2; ADB=$ADB SERIAL=$SERIAL "$here/clean-recents.sh" ;;
save)
  emu_lock_acquire "save"
  trap 'emu_lock_release' EXIT
  running || die "not running: emu.sh start" 2
  a shell sync; ready_save; say "saved as $SNAP$(uses_snapshot || echo " (emulator off: emu.sh start)")" ;;
remove)
  emu_lock_acquire "remove"
  trap 'emu_lock_release' EXIT
  halt
  rm -rf "$AVD_HOME/$AVD.avd" "$AVD_HOME/$AVD.ini" "$STATE"
  [ -e "$BUILD_TREE/.git" ] && git -C "$REPO" worktree remove --force "$BUILD_TREE"
  say "removed the AVD, its snapshot, $STATE and the build checkout (system image kept: $SDK/$IMG_DIR)"
  ;;
*) sed -n 2,28p "$0" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
exit
}
