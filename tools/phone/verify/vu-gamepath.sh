#!/bin/bash
# lanes: phone
# vu-gamepath.sh (board venice-unleashed-launcher-says-not-installed; queue: queue.sh add <task>
# tools/phone/verify/vu-gamepath.sh): the drawer's Venice Unleashed launcher and `powos mods vu status` take BF3's
# gamepath from ONE resolver (lib/mods/vu.sh vu_detect_bf3). Read only, no touch, no game start: on the phone
#  1. the installed vu.sh has the resolver (the ship reached it);
#  2. status finds BF3 (the Steam install) and the path is in vu.conf;
#  3. a launcher written now (to /tmp, not the user's) carries that same path.
# Exit 0 pass, 1 fail, 5 can't run (no phone).
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd); T=$here/..
out=$("$T/user.sh" /dev/stdin <<'SH' 2>&1
set -u
L=/usr/lib/powos/mods/vu.sh
grep -q 'THE gamepath resolver' "$L" && echo "RESOLVER yes" || echo "RESOLVER no"
powos mods vu status 2>&1 | sed 's/\x1b\[[0-9;]*m//g' | grep 'BF3 gamepath' | sed 's/^/STATUS/'
echo "CONF $(sed -n 's/^gamepath=//p' "${XDG_CONFIG_HOME:-$HOME/.config}/powos/vu.conf" | head -1)"
w=$(mktemp /tmp/vu-wrapper.XXXXXX)
VU_WRAPPER=$w bash -c 'source /usr/lib/powos/mods/vu.sh >/dev/null 2>&1; vu_write_wrapper >/dev/null 2>&1'
echo "WRAPPER $(sed -n 's/^GAMEPATH="\(.*\)"$/\1/p' "$w")"
rm -f "$w"
SH
)
rc=$?
echo "$out"
[[ $rc -eq 0 && -n "$out" ]] || { echo "SKIP: no phone ($rc)"; exit 5; }
conf=$(sed -n 's/^CONF //p' <<<"$out"); wrap=$(sed -n 's/^WRAPPER //p' <<<"$out")
grep -q '^RESOLVER yes' <<<"$out" || { echo "FAIL: the phone's vu.sh predates the resolver (not shipped yet)"; exit 1; }
grep -q '^STATUS.*not found' <<<"$out" && { echo "FAIL: status finds no BF3"; exit 1; }
[[ -n "$conf" ]] || { echo "FAIL: vu.conf has no gamepath after status"; exit 1; }
[[ "$wrap" == "$conf" ]] || { echo "FAIL: launcher path '$wrap' != vu.conf '$conf'"; exit 1; }
echo "PASS: status, vu.conf and the launcher agree on $conf"
