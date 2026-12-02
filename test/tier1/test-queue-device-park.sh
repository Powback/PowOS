#!/bin/bash
# shellcheck disable=SC1090,SC2034  # jobs are sourced by path; their vars are read by the eval'd queue.sh functions
# test-queue-device-park.sh: a check whose DEVICE isn't on the Mac's adb (screen-record-nonroot.sh: "the razr isn't on
# the Mac's adb (adb mdns services: no adb-ZY22MQL54Q) - stays queued" + rc 3) parks: no try counted, no retries while
# the device is away (11-27..12-02: 130 tries, ~2 an hour at the 30-min backoff cap), the board step goes out once, and
# the job is re-armed the moment that device shows up on adb. Drives queue.sh's own dev_absent / dev_on_adb /
# job_wdev / job_held / select_jobs against a fake adb (QUEUE_ADB) whose `adb devices` lists the razr or not.
# Before/after: tries per hour for a device-absent job, simulated over 6 h of runner loops (one every 10 min).
set -uo pipefail
src=$(cd "$(dirname "$0")/../.." && pwd)/tools/phone/verify/queue.sh
fns=$(sed -n '/^rc3_requeue() {/,/echo "\$after"; }$/p; /^rc3_waits() {/p; /^dev_absent() {/,/echo "\$m \${d:-\$m}"; }$/p; /^dev_on_adb() {/,/2>\/dev\/null; }$/p; /^job_wdev() {/,/echo "\$p"; }$/p' "$src")
sel=$(sed -n '/^  job_held() {/,/^    return 1; }$/p; /^  select_jobs() {/,/^    done; }$/p' "$src")
for f in rc3_requeue rc3_waits dev_absent dev_on_adb job_wdev; do grep -q "^$f() {" <<<"$fns" || { echo "FAIL couldn't find $f in queue.sh"; exit 1; }; done
[ -n "$sel" ] || { echo "FAIL couldn't find job_held/select_jobs in queue.sh"; exit 1; }
eval "$fns"; eval "$sel"
shipped() { return 0; }; closes_game() { return 1; }; screen_held() { return 1; }

T=$(mktemp -d "${TMPDIR:-/tmp}/dev-park.XXXXXX"); trap 'rm -rf "$T"' EXIT
Q=$T/q; mkdir -p "$Q/done"; phone=$T/phone; mkdir -p "$phone"; printf 'razr adb-ZY22MQL54Q\n' > "$phone/devices.conf"
fails=0; ok() { echo "PASS $1"; }; bad() { echo "FAIL $1${2:+ - $2}"; fails=$((fails + 1)); }

# The fake phone's adb: the razr is listed (wireless debugging, mdns name) only while $T/razr-on exists.
cat > "$T/adb" <<EOF
#!/bin/bash
echo "List of devices attached"
echo "emulator-5554	device"
[ -f "$T/razr-on" ] && printf 'adb-ZY22MQL54Q-AbCd12._adb-tls-connect._tcp\tdevice\n'
exit 0
EOF
chmod +x "$T/adb"; export QUEUE_ADB=$T/adb QUEUE_ADB_TTL=0
# The check: screen-record-nonroot.sh's own device gate, then a PASS once the razr is there.
cat > "$T/check.sh" <<EOF
#!/bin/bash
S=\$("$T/adb" devices | awk '/^adb-ZY22MQL54Q[^ \t]*[ \t]+device\$/{print \$1; exit}')
[ -n "\$S" ] || { echo "the razr isn't on the Mac's adb (adb mdns services: no adb-ZY22MQL54Q) - stays queued"; exit 3; }
echo "PASS recorded on \$S"; exit 0
EOF
chmod +x "$T/check.sh"

steps=0
user_sh() { steps=$((steps + 1)); }
now=1000000; CLK=$now
date() { [ "${1:-}" = +%s ] && echo "$CLK" || command date "$@"; }
# One runner loop, as the runner does it: select, run, rc 3 -> park (device absent) or requeue (OLD=1: the old path).
loop() { local j n log rc wd wdm wdn
  select_jobs "" >/dev/null 2>&1
  for j in ${sel[@]+"${sel[@]}"}; do
    task=; tries=0; after=0; wdev=; wdevn=; cmd=(); . "$j"; n=$(basename "$j" .job); log=$Q/done/$n.log
    "${cmd[@]}" > "$log" 2>&1; rc=$?; runs=$((runs + 1))
    if [ $rc = 3 ]; then
      if [ "${OLD:-0}" != 1 ] && wd=$(dev_absent "$log"); then
        read -r wdm wdn <<<"$wd"; [ "$(job_wdev "$j" "$wdm" "$wdn")" = 1 ] && user_sh "step: waiting for $wdn on adb"
      else rc3_requeue "$j" "$log" "$tries" "$CLK" >/dev/null; fi
    else mv "$j" "$Q/done/$n.job"; fi
  done; }
mkjob() { printf 'task=screen-record-works-on-galaxy-and-razr\ntries=%s\nafter=%s\ncwd=.\nrel=0\nneed=\nqt=0\ncmd=(%q)\n' "$1" "$2" "$T/check.sh" > "$Q/$3.job"; }
sim() { local _; runs=0; for _ in $(seq 36); do loop; now=$((now + 600)); CLK=$now; done; }

# Before: the old rc 3 path (rc3_requeue backoff) for a job already past its 40th try, razr away 6 h.
rm -f "$T/razr-on"; mkjob 130 0 20261127-180811-33996-old
OLD=1; sim; OLD=0; before=$runs; rm -f "$Q"/*.job
# After: the same job parks at its first device-absent rc 3.
mkjob 130 0 20261127-180811-33996-screen-record; steps=0
sim; after=$runs; j=$Q/20261127-180811-33996-screen-record.job
echo "tries per hour for a device-absent job: before $(awk -v r="$before" 'BEGIN{printf "%.1f", r/6}') ($before in 6 h), after $(awk -v r="$after" 'BEGIN{printf "%.2f", r/6}') ($after in 6 h)"
[ "$before" -ge 10 ] && ok "before: the old path retried it every window ($before runs in 6 h)" || bad "old path baseline" "runs=$before"
[ "$after" = 1 ] && ok "after: one run, then parked - no retries while the razr is away" || bad "parked: one run in 6 h" "runs=$after"
grep -qx 'wdev=adb-ZY22MQL54Q' "$j" && grep -qx 'wdevn=razr' "$j" && ok "the job is parked for adb-ZY22MQL54Q, named razr (devices.conf)" || bad "wdev/wdevn" "$(cat "$j")"
grep -qx 'tries=130' "$j" && ok "parking counts no try (tries stays 130)" || bad "no try counted" "$(grep '^tries' "$j")"
[ "$steps" = 1 ] && ok "the board step 'waiting for razr on adb' went out once" || bad "board step once" "steps=$steps"
task=; after=0; wdev=; wdevn=; . "$j"; why=$(job_held "" x)
grep -q 'waiting for razr on adb' <<<"$why" && ok "job_held says why: $why" || bad "held reason" "$why"

# The razr shows up: re-armed at the next loop (no leftover backoff), runs, PASSes.
touch "$T/razr-on"; runs=0; loop
[ "$runs" = 1 ] && [ -f "$Q/done/20261127-180811-33996-screen-record.job" ] && grep -q '^PASS' "$Q/done/20261127-180811-33996-screen-record.log" \
  && ok "razr on adb: re-armed at once, ran and passed" || bad "re-arm on device" "runs=$runs $(ls "$Q")"

# Parked again after a re-arm (device went away mid-way): still one board step for that parking's device.
rm -f "$T/razr-on"; mkjob 3 0 20261202-000000-1-again; steps=0
printf 'wdev=adb-ZY22MQL54Q\nwdevn=razr\n' >> "$Q/20261202-000000-1-again.job"; touch "$T/razr-on"; runs=0
cat > "$T/check2.sh" <<'EOF'
#!/bin/bash
echo "the razr isn't on the Mac's adb (adb mdns services: no adb-ZY22MQL54Q) - stays queued"; exit 3
EOF
chmod +x "$T/check2.sh"; sed -i.b "s#^cmd=.*#cmd=($T/check2.sh)#" "$Q/20261202-000000-1-again.job"; rm -f "$Q"/*.b
loop; rm -f "$T/razr-on"; loop; loop
[ "$runs" = 1 ] && [ "$steps" = 0 ] && ok "re-parked for the same device: no second board step, no retries" || bad "re-park" "runs=$runs steps=$steps"

# Any other rc 3 is untouched (dev_absent says no).
echo "SKIP phone in use: touched" > "$T/other.log"; dev_absent "$T/other.log" >/dev/null && bad "a touch rc 3 isn't device-absent" || ok "a touch rc 3 isn't device-absent"
# The runner's rc 3 branch is wired to it.
grep -q 'wd=$(dev_absent "$log") && kind=device' "$src" && grep -q 'if \[ "$kind" = device \]' "$src" && ok "the runner's rc 3 branch parks device-absent jobs" || bad "runner wiring"

echo; [ $fails = 0 ] && { echo "All tests passed"; exit 0; }; echo "$fails tests failed"; exit 1
