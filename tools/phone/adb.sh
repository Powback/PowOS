#!/bin/bash
# adb to the phone over the VPN (the powos-vadb container's adb server, $PHONE_SERIAL, default 10.13.13.7:5555), from the Mac:
#   tools/phone/adb.sh shell 'dumpsys power | head'      tools/phone/adb.sh push FILE /data/local/tmp/
# Paths given to push/pull/install are on the Mac, anywhere (temp dirs too); they reach a throwaway android-builder container sharing
# powos-vadb's network, so any session or agent can use it (no per-session mounts).
set -euo pipefail
# A step that fails under set -e says so: adb.sh's own exits (69 offline, 70 transport) print their reason, but a
# failing check before adb ran (wg_age's rc 141, 11-25) ended the caller's deploy with nothing in its log.
trap 'rc=$?; echo "adb.sh: line $LINENO failed (rc $rc): $BASH_COMMAND" >&2' ERR
# The device: POWOS_DEVICE=phone (default) or emu - the emulator lane (tools/emu/emu.sh: the AVD shaped like the Open's
# inner screen), through the SDK's own adb on the Mac. Every check that goes through adb.sh (and cdp.sh, idle.sh,
# root.sh, user.sh, shot.sh) runs unchanged against it.
case "${POWOS_DEVICE:-phone}" in
  phone) ;;
  emu)
    [ "${1:-}" = --vpn-state ] && { echo "vpn=emu (the emulator, no VPN)"; exit 0; }
    exec "${ANDROID_SDK_ROOT:-$HOME/Library/Android/sdk}/platform-tools/adb" -s "emulator-${EMU_PORT:-5584}" "$@" ;;
  *) echo "adb.sh: POWOS_DEVICE=${POWOS_DEVICE} - phone or emu" >&2; exit 2 ;;
esac
# Which phone: PHONE_SERIAL (powos-vadb's adb serial, host:port), default the OnePlus over the VPN. A second device on
# the LAN (the non-root razr fold, e.g. PHONE_SERIAL=192.168.50.203:33919) goes through the same path; the WireGuard
# staleness check below only applies to a serial whose address is a VPN peer (10.13.13.0/24).
serial=${PHONE_SERIAL:-${POWOS_PHONE_ADDR:-10.13.13.7:5555}}
serial_ip=${serial%:*}
# A stopped local transport is not a busy/offline phone. Keep this check outside the device-state cache.
if [ "$(docker inspect --format '{{.State.Running}}' powos-vadb 2>/dev/null || true)" != true ]; then
  echo 'adb.sh: transport unavailable: powos-vadb is not running (start it with docker start powos-vadb)' >&2
  exit 70
fi
[ "${1:-}" = --transport-state ] && { echo transport=up; exit 0; }
# Fail fast when the phone is off the VPN. adb keeps listing the device after the tunnel died, and every call then
# HANGS (2026-10-23/24: drops at ~13:40, 16:0x, 19:5x, 02:56 held the ship service, the check queue and the board).
# Both ends send a keepalive every 25 s, so a live tunnel re-handshakes about every 2 min; a handshake older than
# PHONE_WG_STALE_S (default 180 s, WireGuard's own reject-after time) means no packet can reach the phone. Exit 69
# (EX_UNAVAILABLE) with "phone offline" on stderr, without touching adb. Unreadable (wireguard container down or not
# ours): carry on as before - the command then fails on its own.
# awk reads the whole dump (no `exit` on the match) and the function never fails: under this file's
# `set -euo pipefail` an awk that left early could SIGPIPE `docker exec` (a Go CLI dies of it on stdout), and a
# failing `age=$(wg_age)` ended adb.sh with rc 141 and no message - every caller then died silently (the rooted
# deploy's "FAILED rc 141" with only the log's header line: 11-09 9430aab0c, 11-25 cffe536e9).
wg_age() {
  { docker exec wireguard wg show wg0 dump 2>/dev/null || true; } | awk -F'\t' -v now="$(date +%s)" \
    -v ip="$serial_ip" 'NR > 1 && !f && index("," $4 ",", "," ip "/32,") { print ($5 == 0 ? "never" : now - $5); f = 1 }'
}
# Not a VPN peer (a LAN serial): no handshake to check.
[[ "$serial_ip" == 10.13.13.* ]] || wg_age() { :; }
state_file=${POWOS_ADB_STATE_FILE:-/tmp/.powos-adb-state$([ "$serial" = 10.13.13.7:5555 ] || echo ".${serial//[^0-9A-Za-z]/_}")}
# adb UNAUTHORIZED (the phone shows "Allow USB debugging?" and the user hasn't allowed it, or denied it): BACK OFF.
# Every `adb disconnect` + `adb connect` is a fresh auth request, i.e. a fresh dialog on the user's screen - 11-08 the
# verify and ship runners reconnected through here in a tight loop (~3 auth requests in 2 s) and spammed the user.
# So while the phone reports unauthorized: no connect at all on first sight (the dialog already up is enough), at most
# one reconnect per ADB_UNAUTH_BACKOFF_S (default 600 s) after that, every call exits 69 "phone offline: adb
# unauthorized" (the runners' offline path: logged once, polled without touching adb), and the user is notified ONCE
# per episode (`powos comms notify --batch adb-unauthorized`). Reading the state (`adb get-state`) never prompts, so
# the moment the user taps Allow the next call sees "device" and the backoff ends. On this Oplus phone the key in
# /data/misc/adb/adb_keys is NOT enough: the framework re-prompts unless "Always allow from this computer" was ticked
# (docs/REMOTE-POWOS.md, "adb authorization"). Marker: "$state_file.unauth" = "<last connect attempt epoch> <first seen>".
unauth_file=$state_file.unauth
adb_state() { local o; o=$(docker exec powos-vadb adb -s "$serial" get-state 2>&1 || true)
  case "$o" in device) echo device ;; *unauthorized*) echo unauthorized ;; *) echo other ;; esac; }
unauth_notify() {
  local msg="The phone is asking \"Allow USB debugging?\" for the Mac ($serial): tap Allow and tick \"Always allow from this computer\". Until then the Mac's phone checks and ships wait (no reconnect more than once per $(( ${ADB_UNAUTH_BACKOFF_S:-600} / 60 )) min)."
  local here; here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
  # Backgrounded and capped: a slow comms store never holds the caller.
  local cmd=(perl -e 'alarm 20; exec @ARGV' "$here/../../bin/powos" comms notify --from adb --priority high --batch adb-unauthorized --window 3600)
  [ -z "${POWOS_ADB_NOTIFY:-}" ] || cmd=("$POWOS_ADB_NOTIFY")   # tests: a stand-in that records the message
  ( "${cmd[@]}" "$msg" >/dev/null 2>&1 & ) || true
}
unauth_mark() {  # unauth_mark <epoch of the connect attempt>: the marker (re)written; a new episode notifies once
  local first=$1; [ -s "$unauth_file" ] && read -r _ first < "$unauth_file"
  [ -s "$unauth_file" ] || { unauth_notify; echo "adb.sh: $(date '+%F %T') phone $serial reports adb UNAUTHORIZED - backing off reconnects (${ADB_UNAUTH_BACKOFF_S:-600} s), user notified" >&2; }
  printf '%s %s\n' "$1" "${first:-$1}" > "$unauth_file.$$" && mv -f "$unauth_file.$$" "$unauth_file"; }
unauth_wait() {  # 0 while inside the backoff window (prints the seconds left)
  local at; read -r at _ 2>/dev/null < "$unauth_file" || return 1
  [ -n "$at" ] && [ $(( $(date +%s) - at )) -lt "${ADB_UNAUTH_BACKOFF_S:-600}" ] || return 1
  echo $(( ${ADB_UNAUTH_BACKOFF_S:-600} - ($(date +%s) - at) )); }
if [ "${1:-}" = --vpn-state ]; then
  # Unauthorized inside its backoff window: offline for the runners (the state read never prompts); allowed meanwhile:
  # the marker goes and the normal answer follows.
  if [ -s "$unauth_file" ] && left=$(unauth_wait); then
    if [ "$(adb_state)" = device ]; then rm -f "$unauth_file"
    else echo "vpn=offline adb=unauthorized retry-in=${left}s"; exit 69; fi
  fi
  a=$(wg_age); [ -n "$a" ] || { echo "vpn=unknown"; exit 0; }
  [ "$a" != never ] && [ "$a" -le "${PHONE_WG_STALE_S:-180}" ] && { echo "vpn=up handshake=${a}s"; exit 0; }
  echo "vpn=offline handshake=$a$([ "$a" = never ] || echo s)"; exit 69
fi
# The handshake-age check and the adb connect-state check below each cost a `docker exec` (~0.2-0.3s apiece,
# measured 2026-10-24 - the dominant cost of every adb.sh call: tools/agents/friction f78, 2.5-4.7s/call vs 0.33s
# for a raw `docker exec powos-vadb adb ...`). A live tunnel only drops its handshake every ~2 min, and the adb
# connection only goes stale after a real network change on the phone, so a GOOD result is cached for
# ADB_STATE_CACHE_S (default 30s); anything else (no cache yet, cache expired, or the last check failed) always
# re-checks live - a failure is never papered over by a stale "ok".
now=$(date +%s); cached_ok=
if read -r c_epoch c_status 2>/dev/null < "$state_file"; then
  [ "$c_status" = ok ] && [ $(( now - c_epoch )) -lt "${ADB_STATE_CACHE_S:-30}" ] && cached_ok=1
fi
if [ -z "$cached_ok" ]; then
  age=$(wg_age)
  if [ -n "$age" ] && { [ "$age" = never ] || [ "$age" -gt "${PHONE_WG_STALE_S:-180}" ]; }; then
    echo "adb.sh: phone offline: its WireGuard handshake is $([ "$age" = never ] && echo "missing" || echo "${age}s old") (> ${PHONE_WG_STALE_S:-180}s) - not running adb (docker exec wireguard wg show)" >&2
    exit 69
  fi
  # A network change on the phone (wifi <-> mobile) leaves powos-vadb's adb connection stale ("offline", "device
  # not found") although the VPN is up: every agent's next call then fails. Not "device"? Drop it and connect
  # afresh, once, before the command (a pre-check, not a retry: the command itself never runs twice).
  # Unauthorized (see unauth_file above): never a reconnect storm - no connect on first sight, then one per backoff window.
  st=$(adb_state)
  if [ "$st" = device ]; then rm -f "$unauth_file"
  else
    if [ "$st" = unauthorized ] && [ ! -s "$unauth_file" ]; then unauth_mark "$now"; fi
    if [ -s "$unauth_file" ]; then
      if left=$(unauth_wait); then
        rm -f "$state_file"
        echo "adb.sh: phone offline: adb unauthorized on the phone (Allow USB debugging pending/denied) - not reconnecting for ${left}s" >&2
        exit 69
      fi
      unauth_mark "$now"   # the window's one attempt, stamped before it runs
    fi
    docker exec powos-vadb sh -c 'adb disconnect "$1" >/dev/null 2>&1; timeout 15 adb connect "$1" >/dev/null 2>&1' _ "$serial" || true
    st=$(adb_state)
  fi
  if [ "$st" != device ]; then
    rm -f "$state_file"
    if [ "$st" = unauthorized ]; then
      unauth_mark "$now"
      echo "adb.sh: phone offline: adb unauthorized on the phone (Allow USB debugging pending/denied) - not reconnecting for ${ADB_UNAUTH_BACKOFF_S:-600}s" >&2
      exit 69
    fi
    echo 'adb.sh: phone unavailable after reconnect; not caching device state' >&2
    exit 69
  fi
  rm -f "$unauth_file"
  printf '%s ok\n' "$now" > "$state_file.$$" && mv -f "$state_file.$$" "$state_file"
fi
# Local paths: only a file command's own arguments are (push's sources, pull's destination, install's APKs) - a
# `shell cat /etc/hosts` word that happens to exist on the Mac is the phone's path and is left be.
# Under $HOME the file's directory is bind-mounted (Colima shares only the home directory into its VM). Anywhere else
# (mktemp's /var/folders/.../T, /tmp) a mount would be an empty directory in the VM and adb said "cannot stat"
# (user.sh with a /tmp script, apps/install.sh's mktemp stage, 2026-10-24), so the file is copied in with `docker cp`,
# which reads through the Docker client on the Mac, and a pull's result is copied back out the same way.
sub=; for a in "$@"; do [[ "$a" == -* ]] || { sub=$a; break; }; done
# Compared PHYSICALLY: the directories below are resolved with `pwd -P`, and on a bootc box /home is a symlink to
# /var/home, so a plain "$HOME" compare called every path under the user's own home unshared. Every push and pull
# from a PowOS machine therefore took the `docker cp` path instead of a bind mount - and that path then died on
# podman's `cp` (see below). CI, on Ubuntu with a real /home, never saw either.
HOME_P=$(cd "$HOME" 2>/dev/null && pwd -P || echo "$HOME")
shared() { [[ "$1" == "$HOME" || "$1" == "$HOME"/* || "$1" == "$HOME_P" || "$1" == "$HOME_P"/* ]]; }
args=() mounts=() cp_in=() cp_out=() i=0
for a in "$@"; do
  i=$((i + 1)); role=
  case "$sub" in
    push) [ "$i" -lt "$#" ] && [ "$a" != push ] && [[ "$a" != -* ]] && role=in ;;
    pull) [ "$i" = "$#" ] && [ "$i" -gt 2 ] && role=out ;;
    install|install-multiple|install-multi-package|sideload) [ "$a" != "$sub" ] && [[ "$a" != -* ]] && role=in ;;
  esac
  # A path with ".." in it (e.g. verify-runner/../powos-multiplatform/...) can't be walked inside the container:
  # it failed "cannot stat" (kwin 3.23 never reached the phone, 2026-10-23). Relative paths too
  # (`KWIN_PKG=targets/android/out/pkgs/...`): unmounted, the push failed silently (kwin 3.26, 21:35, 2026-10-23).
  # So every local path is resolved to its physical location first.
  if [ "$role" = in ] && [ -e "$a" ]; then
    # Cached packages are links into a sibling blobs directory. Mount the target, not an unresolvable link.
    if [ -L "$a" ]; then a=$(python3 -c 'import os,sys; print(os.path.realpath(sys.argv[1]))' "$a"); fi
    d=$(cd "$(dirname "$a")" && pwd -P); a="$d/$(basename "$a")"
    if shared "$d"; then mounts+=(-v "$d:$d")
    else cp_in+=("$a" "/stage/in/$i"); a="/stage/in/$i/$(basename "$a")"; fi
  elif [ "$role" = out ] && [ -d "$(dirname "$a")" ]; then
    # A pull's new local file (or an existing directory): its directory mounted, else the file stayed in the
    # throwaway container (window-rec's recordings never reached the Mac, 2026-10-23).
    d=$(cd "$(dirname "$a")" && pwd -P); a="$d/$(basename "$a")"
    if shared "$d"; then mounts+=(-v "$d:$d")
    elif [ -d "$a" ]; then cp_out+=("/stage/out/." "$a"); a=/stage/out/
    else cp_out+=("/stage/out/$(basename "$a")" "$a"); a="/stage/out/$(basename "$a")"; fi
  fi
  args+=("$a")
done
# Argument-only commands (shell, logcat, devices, forward, ...) touch no host path at all: skip the throwaway
# android-builder container and its `docker run` create/teardown entirely - that's the other big chunk of the
# per-call cost in friction f78 - and exec straight into powos-vadb's own, already-running, already-connected adb:
# the same one-`docker exec` path the 0.33s benchmark used.
if [ ${#mounts[@]} -eq 0 ] && [ ${#cp_in[@]} -eq 0 ] && [ ${#cp_out[@]} -eq 0 ]; then
  exec docker exec -i powos-vadb adb -s "$serial" "${args[@]}"
fi
run=(--network container:powos-vadb ${mounts[@]+"${mounts[@]}"} --entrypoint /opt/android-sdk/platform-tools/adb
  android-app-dev-android-builder:latest -s "$serial" "${args[@]}")
if [ ${#cp_in[@]} -eq 0 ] && [ ${#cp_out[@]} -eq 0 ]; then
  # A Docker client dying does NOT stop its container. Own just this transfer,
  # including when the queue cancels its host process tree. No shared build slot:
  # a file transfer must not serialize builds or unrelated service work.
  # The daemon-side timeout also bounds work if the host supervisor is SIGKILLed.
  exec python3 -c '
import os, signal, subprocess, sys, time, uuid
budget = os.environ.get("POWOS_ADB_TRANSFER_TIMEOUT_S", "120")
if not budget.isdigit() or int(budget) < 1:
    sys.exit("adb.sh: POWOS_ADB_TRANSFER_TIMEOUT_S must be a positive integer")
budget = int(budget)
name = "powos-adb-transfer-" + uuid.uuid4().hex
parent = os.getppid()
status = 0
child = None
def cancelled(sig, frame):
    global status
    if not status:
        status = 128 + sig
for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
    signal.signal(sig, cancelled)
deadline = time.monotonic() + budget
def run(argv):
    global child, status
    if status:
        return status
    child = subprocess.Popen(argv, stdout=subprocess.DEVNULL if argv[1] == "create" else None)
    while child.poll() is None:
        if os.getppid() != parent and not status:
            status = 143
        if time.monotonic() >= deadline and not status:
            print("adb.sh: transfer timed out after %ss" % budget, file=sys.stderr, flush=True)
            status = 124
        if status:
            return status
        time.sleep(0.05)
    return child.returncode if child.returncode >= 0 else 128 - child.returncode
try:
    args = sys.argv[1:]
    # Keep the existing mount/network/argv handling; wrap only the container command.
    entry = args.index("--entrypoint")
    args[entry + 1] = "/usr/bin/timeout"
    image = entry + 2
    args[image + 1:image + 1] = ["--signal=TERM", "--kill-after=5", str(budget),
                                    "/opt/android-sdk/platform-tools/adb"]
    rc = run(["docker", "create", "--name", name, "--rm", "-i"] + args)
    if not rc and not status:
        rc = run(["docker", "start", "-ai", name])
finally:
    # Do not let repeated queue signals interrupt cleanup or replace the original rc.
    for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(sig, signal.SIG_IGN)
    if child is not None and child.poll() is None:
        child.terminate()
        try:
            child.wait(timeout=2)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait()
    # rm -f synchronously kills/removes ONLY our unique container, never powos-vadb.
    try:
        # --rm may already have removed a completed container.
        subprocess.run(["docker", "rm", "-f", name], stdout=subprocess.DEVNULL,
                       stderr=subprocess.DEVNULL, timeout=5)
    except subprocess.TimeoutExpired:
        print("adb.sh: transfer cleanup timed out: " + name, file=sys.stderr)
sys.exit(status or rc)
' "${run[@]}"
fi
# docker cp: create the container, copy the files in, run it attached, copy results out, remove it.
c=$(docker create -i "${run[@]}"); sk=$(mktemp -d)
trap 'docker rm -f "$c" >/dev/null 2>&1 || true; rm -rf "$sk"' EXIT
mkdir -p "$sk/stage/out"; for ((j = 1; j < ${#cp_in[@]}; j += 2)); do mkdir -p "$sk${cp_in[j]}"; done
# No -q: `docker cp` has it, `podman cp` does not, and on a PowOS box docker IS podman (6.2.1 here), where the flag
# is an error - rc 99 on every copy, so this whole path failed on the machines PowOS runs on while CI, on real
# Docker, was green. -q only hid the progress bar; redirecting does that on both.
docker cp "$sk/stage" "$c:/stage" >/dev/null
for ((j = 0; j < ${#cp_in[@]}; j += 2)); do docker cp "${cp_in[j]}" "$c:${cp_in[j + 1]}/" >/dev/null; done
rc=0; docker start -ai "$c" || rc=$?
for ((j = 0; j < ${#cp_out[@]}; j += 2)); do docker cp "$c:${cp_out[j]}" "${cp_out[j + 1]}" >/dev/null || { [ "$rc" != 0 ] || rc=1; }; done
exit "$rc"
