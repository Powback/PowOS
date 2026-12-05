#!/bin/bash
# lanes: phone
# phone-lib-current.sh [COMMIT] (board phone-lib-never-deployed; queue: queue.sh add --close phone-lib-never-deployed
# phone-lib-current.sh): the rooted deploy applied the source tree's bin/ + lib/ (lib/self-phone.sh self_phone_apply in
# powos-deploy.sh). PASS when /usr/lib/powos/.powos-src-commit on the phone is COMMIT (default: the commit that added
# this check, 12-05) or a descendant of it on origin/main, and lib/mods/vu.sh is 382260f9's (vu_detect_bf3). Read only:
# no input, no app touched. Exit 0 pass, 1 fail, 5 can't run.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
. "$here/base.sh"  # sh_ (tools/phone/verify/base.sh)
ROOT=$(cd "$here/../../.." && pwd)
WANT=${1:-$(git -C "$ROOT" log -1 --format=%H -- tools/phone/verify/phone-lib-current.sh 2>/dev/null)}
R=/data/powos/root/usr/lib/powos
live=$(sh_ "cat $R/.powos-src-commit" | tr -d '[:space:]')
[ -n "$live" ] || { echo "can't read $R/.powos-src-commit"; exit 5; }
n=$(sh_ "grep -c vu_detect_bf3 $R/mods/vu.sh" | tr -d '[:space:]')
echo "live source commit: $live; vu_detect_bf3 lines in mods/vu.sh: ${n:-?}"
git -C "$ROOT" fetch -q origin main 2>/dev/null || true
if [ -n "$WANT" ] && ! git -C "$ROOT" merge-base --is-ancestor "$WANT" "$live" 2>/dev/null; then
  echo "FAIL: the phone's bin/lib are at $live, not at/after $WANT (the rooted deploy didn't apply them)"; exit 1
fi
[ "${n:-0}" -gt 0 ] 2>/dev/null || { echo "FAIL: /usr/lib/powos/mods/vu.sh predates 382260f9"; exit 1; }
echo "PASS: bin/ + lib/ at $live"
