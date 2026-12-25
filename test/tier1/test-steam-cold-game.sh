#!/bin/bash
# test-steam-cold-game.sh - a game's tap that has to start Steam first starts it out of sight (-silent); a running
# client, Steam's own tap and -shutdown keep their arguments (targets/android/pkgs/steam/steam, cold_game).
set -u
S="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/../../targets/android/pkgs/steam/steam"
eval "$(sed -n '/^cold_game() {/,/^}/p' "$S")"
declare -F cold_game >/dev/null || { echo "FAIL - cold_game not found in $S"; exit 1; }
FAIL=0
t() { cold_game "$2" "$3"; local r=$?; if [[ $r == "$1" ]]; then echo "  ok   - '$2' '$3'"; else echo "  FAIL - '$2' '$3' -> $r"; FAIL=1; fi; }
echo "== test-steam-cold-game.sh =="
arm=/home/powos/.local/share/Steam/steamrtarm64/steam
t 0 "" "steam://rungameid/274190"
t 0 /usr/bin/bash "steam://rungameid/274190"   # steam.pid's number reused by another program
t 1 $arm "steam://rungameid/274190"
t 1 /usr/bin/FEXInterpreter "steam://rungameid/274190"
t 1 "" "steam://open/main"
t 1 "" "-shutdown"
t 1 "" "-silent"
grep -q '^cold_game "$(readlink .*" "$\*" && set -- -silent "$@"$' "$S" || { echo "  FAIL - not applied to the arguments"; FAIL=1; }
exit $FAIL
