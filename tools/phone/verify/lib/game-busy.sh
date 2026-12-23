#!/bin/bash
# game-busy.sh (on the phone: tools/phone/user.sh tools/phone/verify/lib/game-busy.sh): the name of a Windows game that
# is working now (a fifth of a core or more over 1 s), nothing when none is. A frozen or idle one doesn't count.
# Why: 12-23, another computer's Venice Unleashed runs made the window checks report Kate as never opening.
set -u
ticks() { for p in $(pgrep -f '\.exe'); do awk -v p="$p" '{sub(/^.*\) /, ""); print p, $12 + $13}' "/proc/$p/stat" 2>/dev/null; done; }
a=$(ticks); [ -n "$a" ] || exit 0
sleep 1
p=$( { echo "$a"; echo "--"; ticks; } | awk '$1 == "--" {b = 1; next} !b {t[$1] = $2; next} ($1 in t) && $2 - t[$1] >= 20 {print $1; exit}')
[ -z "$p" ] || echo "game: $(tr '\0' ' ' < "/proc/$p/cmdline" | sed -E 's/\.exe.*/.exe/; s/.*[\\/]//')"
