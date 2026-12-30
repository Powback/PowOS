#!/bin/bash
# game-boost.sh's holder (the PowOS app's per-game CPU boost) on a fake cpufreq tree: lifts every big policy's max to
# its hw max and its min to the boost step, re-asserts a max someone set back, restores the originals when the lease
# goes stale - and does that with shell builtins: 11-06 live capture (Broforce, real play) had the holder at 6-13 % of
# a core, mostly a cat/grep fork per thread per 5 s and ~14 forks per second for the cpufreq limits.
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd); GB=$ROOT/targets/android/app/app/src/main/assets/game-boost.sh
pass=0 fail=0
ok() { if [ "$2" = "$3" ]; then pass=$((pass + 1)); else fail=$((fail + 1)); echo "FAIL $1: got '$2', want '$3'"; fi; }
# Polls instead of fixed sleeps: the holder ticks once a second, and on a loaded host (.58 under tier1) a tick can be
# late by seconds - fixed sleeps flaked there. waitfor <secs> <cmd...>: until the command succeeds or the deadline.
# Say so on a timeout: every call here ignores the return value, so a wait that ran out used to be silent and only
# showed up as the NEXT assertion failing with no hint that nothing had been waited for successfully (2026-12-30:
# "fight logged: got '0', want '1'" on a loaded box was really this wait timing out).
waitfor() { local n=$1 end=$((SECONDS + $1)); shift
  until "$@"; do [ $SECONDS -ge $end ] && { echo "  TIMEOUT after ${n}s waiting for: $*"; return 1; }; sleep 0.1; done; }
is() { [ "$(cat "$1" 2>/dev/null)" = "$2" ]; }
logged() { grep -q "$1" $T/state/log 2>/dev/null; }
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
# A fake `settings` (Settings.Global): the vendor game class marker the oplus-hook watches, as a file.
cat > $T/settings <<'SH'
#!/bin/sh
f=$(dirname "$0")/global_$3
case "$1" in put) echo "$4" > "$f" ;; get) cat "$f" 2>/dev/null || echo null ;; delete) rm -f "$f" ;; esac
SH
chmod +x $T/settings
P=$T/cpufreq
pol() {  # pol <name> <cpus> <hw max> <min now> <max now> <steps...>
  local d=$P/$1; mkdir -p "$d"; echo "$2" > $d/related_cpus; echo "$3" > $d/cpuinfo_max_freq; echo 300000 > $d/cpuinfo_min_freq
  echo "$4" > $d/scaling_min_freq; echo "$5" > $d/scaling_max_freq; shift 5; echo "$*" > $d/scaling_available_frequencies; }
pol policy0 "0 1 2" 2016000 300000 1459200 300000 1459200 2016000
pol policy3 "3 4 5 6" 2803200 614400 1920000 614400 1920000 2246400 2803200
pol policy7 "7" 3187200 864000 1708800 864000 1708800 2476800 3187200
mkdir -p $T/cpuctl $T/state; touch $T/lease
export GAME_BOOST_STATE=$T/state GAME_BOOST_CPUCTL=$T/cpuctl GAME_BOOST_CPUFREQ=$P GAME_BOOST_SETTINGS=$T/settings LEASE_S=2
# ColorOS (its vrr config present): ColorOS touch idle (OTI) paused while a game is held (settings_shutdown_adfr_oti).
touch $T/vrr.json; export GAME_BOOST_OTI_CONFIG=$T/vrr.json
# No such game: the holder lifts and holds until the lease (not touched) goes stale, then restores.
sh "$GB" hold steam_app_999999999 $T/lease &
h=$!; waitfor 15 is $P/policy7/scaling_min_freq 2476800
ok "policy3 max lifted" "$(cat $P/policy3/scaling_max_freq)" 2803200
ok "policy3 min = highest step <= 80 %" "$(cat $P/policy3/scaling_min_freq)" 1920000
ok "policy7 max lifted" "$(cat $P/policy7/scaling_max_freq)" 3187200
ok "policy7 min" "$(cat $P/policy7/scaling_min_freq)" 2476800
ok "little cluster untouched" "$(cat $P/policy0/scaling_max_freq)" 1459200
ok "OTI paused while held" "$(cat $T/global_settings_shutdown_adfr_oti 2>/dev/null)" 1
echo 1708800 > $P/policy7/scaling_max_freq   # someone sets it back: re-asserted on the next tick
waitfor 15 logged 'policy7: max set back to 1708800'; waitfor 5 is $P/policy7/scaling_max_freq 3187200
ok "policy7 max re-asserted" "$(cat $P/policy7/scaling_max_freq)" 3187200
wait $h
ok "policy3 restored" "$(cat $P/policy3/scaling_min_freq) $(cat $P/policy3/scaling_max_freq)" "614400 1920000"
ok "policy7 restored" "$(cat $P/policy7/scaling_min_freq) $(cat $P/policy7/scaling_max_freq)" "864000 1708800"
ok "fight logged" "$(grep -c 'policy7: max set back to 1708800 by someone else' $T/state/log)" 1
ok "stale lease logged" "$(grep -c 'restore - the app.s lease is' $T/state/log)" 1
ok "no controller: no vendor game class" "$(cat $T/global_powos_game_front 2>/dev/null || echo unset)" unset
ok "OTI back to unset after" "$(cat $T/global_settings_shutdown_adfr_oti 2>/dev/null || echo unset)" unset
ok "OTI pause/back logged" "$(grep -c 'touch idle (OTI) \(paused\|back\)' $T/state/log)" 2
# A value the user had set (0) goes back as it was; a killed holder's saved value is restored by the next restore.
echo 0 > $T/global_settings_shutdown_adfr_oti; touch $T/lease
sh "$GB" hold steam_app_999999999 $T/lease & h=$!
waitfor 15 is $T/global_settings_shutdown_adfr_oti 1; kill -9 $h; wait $h 2>/dev/null
ok "OTI kept paused by a killed holder" "$(cat $T/global_settings_shutdown_adfr_oti)" 1
sh "$GB" restore > /dev/null
ok "OTI restored to the user's 0" "$(cat $T/global_settings_shutdown_adfr_oti 2>/dev/null)" 0
rm -f $T/global_settings_shutdown_adfr_oti
# A fake thermal controller (horae): while $T/gear holds a cap, it writes that cap into policy7's (and policy3's
# gold one, from $T/gear3) scaling_max_freq whenever it differs - horae set a lifted max back within a second (11-06).
ctl() { while [ -f $T/ctl.on ]; do for g in 7 3; do c=$(cat $T/gear$g 2>/dev/null) || continue
  [ "$(cat $P/policy$g/scaling_max_freq)" = "$c" ] || echo $c > $P/policy$g/scaling_max_freq
  # The kernel clamps the effective min under the max (a plain file doesn't): what scaling_min_freq then reads.
  [ "$(cat $P/policy$g/scaling_min_freq)" -gt "$c" ] && echo $c > $P/policy$g/scaling_min_freq; done; sleep 0.2; done; }
# Under a thermal controller (horae on OxygenOS): its cap stands and only the prime policy's min goes up to it - the
# gold cluster clocks on demand (less heat, which is what moves the controller's gear).
cp $T/state/log $T/log.before; rm -f $T/state/log; touch $T/lease
echo 1920000 > $P/policy3/scaling_max_freq; echo 1708800 > $P/policy7/scaling_max_freq
echo 1708800 > $T/gear7; echo 1920000 > $T/gear3; touch $T/ctl.on; ctl & c=$!
GAME_BOOST_OWNER=horae sh "$GB" hold steam_app_999999999 $T/lease &
h=$!; waitfor 15 eval '[ "$(cat $P/policy7/scaling_min_freq) $(cat $P/policy7/scaling_max_freq)" = "1708800 1708800" ]'
# The vendor game class is on from the hold's start (the tap, for a launch): the oplus-hook's observer re-evaluates
# com.oplus.battery's thermal category on this change, so its game table (category_4) applies at once.
ok "thermal: vendor game class on while held" "$(cat $T/global_powos_game_front 2>/dev/null)" steam_app_999999999
ok "thermal: a live cap re-applied by the controller stands" "$(cat $P/policy7/scaling_min_freq) $(cat $P/policy7/scaling_max_freq)" "1708800 1708800"
ok "thermal: gold min left on demand" "$(cat $P/policy3/scaling_min_freq) $(cat $P/policy3/scaling_max_freq)" "614400 1920000"
ok "thermal: logged prime-only" "$(grep -c 'min held on policy7 only' $T/state/log)" 1
ok "thermal: lifted once only" "$(grep -c 'policy7: max 1708800 lifted to hw' $T/state/log)" 1
wait $h
ok "thermal: prime min restored" "$(cat $P/policy7/scaling_min_freq)" 864000
ok "thermal: PowOS's own class after" "$(cat $T/global_powos_game_front 2>/dev/null || echo unset)" powos-ui
ok "thermal: class on/off logged" "$(grep -c 'vendor game class o[nf]' $T/state/log)" 2
# The vendor's table switch lowers / raises its cap mid-hold: the holder follows (min up to the new cap), never past it.
rm -f $T/state/log; touch $T/lease
GAME_BOOST_OWNER=horae sh "$GB" hold steam_app_999999999 $T/lease &
h=$!; waitfor 15 eval '[ "$(cat $P/policy7/scaling_min_freq) $(cat $P/policy7/scaling_max_freq)" = "1708800 1708800" ]'
echo 3187200 > $T/gear7   # category_4 at a cool gear: horae lifts its cap
waitfor 15 is $P/policy7/scaling_min_freq 2476800
ok "thermal: min follows a lifted cap to the boost step" "$(cat $P/policy7/scaling_min_freq) $(cat $P/policy7/scaling_max_freq)" "2476800 3187200"
echo 1363200 > $T/gear7   # hot: the cap comes down (and the kernel clamps the min under it)
waitfor 5 is $P/policy7/scaling_max_freq 1363200
waitfor 15 logged 'policy7: thermal cap 1363200'
sleep 1.5
ok "thermal: a lowered cap stands (never re-lifted)" "$(cat $P/policy7/scaling_max_freq)" 1363200
ok "thermal: the lift happened once" "$(grep -c 'lifted to hw' $T/state/log | tr -d ' ')" 2
wait $h
rm -f $T/ctl.on $T/gear7 $T/gear3; wait $c
# 11-12: a stale cap the controller does NOT assert - gold/prime 1651200/1363200 with the min pinned to it (an earlier
# boost's leftovers), skin 26 C. The boost lifts it (was: "kept" through every launch), and the restore neither
# writes it back as a max nor pins the min to it again.
rm -f $T/state/log; touch $T/lease
echo 1651200 > $P/policy3/scaling_max_freq; echo 1651200 > $P/policy3/scaling_min_freq
echo 1363200 > $P/policy7/scaling_max_freq; echo 1363200 > $P/policy7/scaling_min_freq
GAME_BOOST_OWNER=horae sh "$GB" hold steam_app_999999999 $T/lease &
h=$!; waitfor 15 is $P/policy7/scaling_min_freq 2476800
ok "stale cap: prime lifted to hw, min to the boost step" "$(cat $P/policy7/scaling_min_freq) $(cat $P/policy7/scaling_max_freq)" "2476800 3187200"
ok "stale cap: gold max lifted" "$(cat $P/policy3/scaling_max_freq)" 2803200
wait $h
ok "stale cap: prime not re-capped by the restore" "$(cat $P/policy7/scaling_min_freq) $(cat $P/policy7/scaling_max_freq)" "300000 3187200"
ok "stale cap: gold not re-capped by the restore" "$(cat $P/policy3/scaling_min_freq) $(cat $P/policy3/scaling_max_freq)" "300000 2803200"
# Placement: a busy game thread is pinned to the prime core, and pinned again when its mask is reset under it (the
# kernel does that on a cpuset change; 11-06 live play had the main thread on cpu4 with Cpus_allowed 0-7). Needs a
# second cpu to tell the prime from the rest.
N=$(nproc)
if [ "$N" -ge 2 ] && command -v taskset > /dev/null; then
  Q=$T/cpufreq2; P0=$P; P=$Q
  pol policy0 "0" 2016000 300000 2016000 300000 2016000
  pol policy1 "0" 2803200 300000 2803200 300000 2803200
  pol policy2 "$((N - 1))" 3187200 300000 3187200 300000 3187200
  P=$P0; rm -f $T/state/log
  SteamAppId=999999998 sh -c 'while :; do :; done' & g=$!
  ( while kill -0 $g 2>/dev/null; do touch $T/lease; sleep 0.5; done ) & tl=$!
  GAME_BOOST_CPUFREQ=$Q sh "$GB" hold steam_app_999999998 $T/lease &
  h=$!; waitfor 30 eval '[ "$(awk "/Cpus_allowed_list/ {print \$2}" /proc/$g/status)" = "$((N - 1))" ]'
  ok "placement: busy thread on the prime core" "$(awk '/Cpus_allowed_list/ {print $2}' /proc/$g/status)" "$((N - 1))"
  taskset -p -c 0-$((N - 1)) $g > /dev/null
  waitfor 30 logged 'its mask was reset'; waitfor 5 eval '[ "$(awk "/Cpus_allowed_list/ {print \$2}" /proc/$g/status)" = "$((N - 1))" ]'
  ok "placement: re-pinned after a reset" "$(awk '/Cpus_allowed_list/ {print $2}' /proc/$g/status)" "$((N - 1))"
  ok "placement: reset logged" "$(grep -c 'its mask was reset' $T/state/log)" 1
  ok "placement: holder off the prime core" "$(awk '/Cpus_allowed_list/ {print $2}' /proc/$h/status)" 0
  kill $g; wait $g 2>/dev/null; wait $h; kill $tl 2>/dev/null
  ok "placement: restored after the game" "$(grep -c 'placement resets: 1)' $T/state/log)" 1
  ok "placement: mask restored" "$(grep -c 'threads restored: ' $T/state/log)" 1
else
  echo "skip placement (nproc $N)"
fi
# A game behind a launcher script (12-23, vu-arm64): the desktop file's StartupWMClass=steam_app_<id> names it, the
# script's own name never does; without one the Exec program's name. The scan looks at every process, so it forks nothing.
A=$T/apps/home/powos/.local/share/applications; mkdir -p "$A"
printf '[Desktop Entry]\nExec=/x/run.sh\nStartupWMClass=steam_app_999999997\n' > "$A/launched.desktop"
printf '[Desktop Entry]\nExec=/x/boostgame %%u\nStartupWMClass=other\n' > "$A/named.desktop"
SteamGameId=999999997 sleep 60 & g=$!
# A copy of bash, not of sleep: Ubuntu 26.04's sleep is one multi-call binary (uutils) that exits under another name
# (CI 12-24). It waits in a builtin, so no child of the same name shows up in the scan.
cp "$BASH" $T/boostgame; mkfifo $T/idle; $T/boostgame -c 'read -rt 60 <> "$0"; :' $T/idle & g2=$!
waitfor 10 grep -qx boostgame /proc/$g2/comm
found() {  # found <app id>: what the holder's own lookup says
  sed '/^mkdir -p "$S"/,$!d; /^case "$1" in$/,$d' "$GB" > $T/lib.sh
  S=$T/state CPUCTL=$T/cpuctl APP=$1 GAME_BOOST_APPS_ROOT=$T/apps sh -c '. "$0"; game_class; game_pids' $T/lib.sh | sort -u | tr '\n' ' '; }
ok "launcher script: the game found by its StartupWMClass" "$(found launched)" "$g "
ok "Exec program: found by name" "$(found named)" "$g2 "
kill $g $g2; wait $g $g2 2>/dev/null
ok "no cat forks in the process scan" "$(sed -n '/^game_pids()/,/^}/p' "$GB" | grep -c '\$(cat ')" 0
# The per-second path forks nothing for the limits: no $(cat ...) left in freqs_lift / ticks.
body=$(sed -n '/^freqs_lift()/,/^}/p; /^ticks()/,/^}/p' "$GB")
ok "no cat forks in the per-second path" "$(echo "$body" | grep -c '\$(cat ')" 0
echo "Results: $pass passed, $fail failed"
[ $fail = 0 ]
