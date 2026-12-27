#!/bin/bash
# display-boost.sh (the root holder of a window drag's display boost) on a fake cpuset, GPU and cpu tree: "1" puts
# SurfaceFlinger's cpuset on the big cores and a floor under the GPU clock, "0", a silent app and a dead app put both
# back, a killed holder's values are put back by the next one, and what someone else wrote stays theirs.
# DISPLAY_BOOST_SH: the shell to run it with (the phone's is mksh); default bash.
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd); DB=$ROOT/targets/android/app/app/src/main/assets/display-boost.sh
pass=0 fail=0
ok() { if [ "$2" = "$3" ]; then pass=$((pass + 1)); else fail=$((fail + 1)); echo "FAIL $1: got '$2', want '$3'"; fi; }
waitfor() { local end=$((SECONDS + $1)); shift; until "$@"; do [ $SECONDS -ge $end ] && return 1; sleep 0.05; done; }
T=$(mktemp -d); trap 'exec 4>&-; kill $h 2>/dev/null; rm -rf "$T"' EXIT; h=
mkdir -p $T/sf $T/gpu; mkfifo $T/pipe
printf '#!/bin/sh\necho "$*" >> %s/rt\n' "$T" > $T/chrt; chmod +x $T/chrt
for c in 0 1 2 3 4 5 6 7; do mkdir -p $T/cpu/cpu$c; echo $((c < 3 ? 280 : c < 7 ? 855 : 1024)) > $T/cpu/cpu$c/cpu_capacity; done
mkdir $T/cpu/cpufreq
echo "680000000 615000000 550000000 475000000 401000000 348000000 295000000 220000000 124800000" > $T/gpu/available_frequencies
rest() { echo 0-7 > $T/sf/cpus; echo 124800000 > $T/gpu/min_freq; echo ${1:-680000000} > $T/gpu/max_freq; }
now() { echo "$(cat $T/sf/cpus) $(cat $T/gpu/min_freq)"; }
is() { [ "$(now)" = "$1" ]; }
export DISPLAY_BOOST_CPUSET=$T/sf DISPLAY_BOOST_GPU=$T/gpu DISPLAY_BOOST_CPU=$T/cpu DISPLAY_BOOST_CHRT=$T/chrt DISPLAY_BOOST_LEASE_S=1
start() { ${DISPLAY_BOOST_SH:-bash} "$DB" $T/state < $T/pipe > $T/said & h=$!; exec 4> $T/pipe; }
ON="3,4,5,6,7 401000000" OFF="0-7 124800000"

rest; start
echo '1 0' >&4; waitfor 5 is "$ON"; ok "a drag boosts" "$(now)" "$ON"
waitfor 2 grep -q boost: $T/said; ok "it says so" "$(cat $T/said)" "holder ready (cores 3,4,5,6,7, GPU floor 401000000)
boost: cores 0-7 -> 3,4,5,6,7, GPU floor 401000000, real-time none"
ok "no thread known: none made real-time" "$(cat $T/rt 2>/dev/null)" ""
echo 0 >&4; waitfor 5 is "$OFF"; ok "its end puts back" "$(now)" "$OFF"
echo 1 >&4; waitfor 5 is "$ON"; waitfor 6 is "$OFF"; ok "a silent app: the lease puts back" "$(now)" "$OFF"
for _ in 1 2 3 4 5; do echo 1 >&4; sleep 0.4; done; ok "said again, it holds past the lease" "$(now)" "$ON"
echo 550000000 > $T/gpu/min_freq; echo 1 >&4; sleep 0.2; echo 0 >&4; waitfor 5 is "0-7 550000000"
ok "someone's higher floor stays theirs" "$(now)" "0-7 550000000"
rest 348000000; echo 1 >&4; waitfor 5 is "3,4,5,6,7 124800000"; ok "never over the GPU's max (thermal)" "$(now)" "3,4,5,6,7 124800000"
echo 0 >&4; waitfor 5 is "$OFF"; rest
echo 1 >&4; waitfor 5 is "$ON"; exec 4>&-; wait $h; ok "the app gone: put back, the holder ends" "$(now) $?" "$OFF 0"
start; echo 1 >&4; waitfor 5 is "$ON"; sleep 0.2; kill -9 $h; wait $h 2>/dev/null; ok "a killed holder leaves the boost" "$(now)" "$ON"
exec 4>&-; start; waitfor 5 is "$OFF"; ok "the next one puts the first values back" "$(now)" "$OFF"
exec 4>&-; wait $h
rm -r $T/sf $T/gpu; start; echo 1 >&4; echo 0 >&4; sleep 0.2; kill -0 $h; ok "neither there (another phone): it just waits" $? 0
for _ in 1 2 3; do echo '1 77' >&4; sleep 0.2; done; echo 0 >&4; waitfor 3 grep -q -- -o $T/rt
ok "the geometry thread: real-time once a drag, normal after" "$(cat $T/rt)" "-f -p 77 2
-o -p 77 0"
exec 4>&-; wait $h; ok "and ends with the app" $? 0
echo "== Results: $pass passed, $fail failed =="; [ $fail = 0 ]
