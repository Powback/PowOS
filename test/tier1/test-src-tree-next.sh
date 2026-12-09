#!/bin/bash
# 12-09 friction: targets/android/pkgs/kwin/src-tree.sh printed "next free patch number: 0077" (the count of
# PKGBUILD's _patches + 1) while tools/agents/pkg-claim.sh correctly gave 0079 (0077/0078 already landed/claimed).
# src-tree.sh now asks pkg-claim.sh (reserve-patch --dry-run). Hermetic: a scratch repo holding copies of both scripts,
# a kwin pkgdir whose PKGBUILD lists 2 patches but has a gap (0001, 0003), origin with a landed 0004 this checkout
# hasn't fetched, and a claims ledger with 0005 -> both must say 0006; the dry run must reserve nothing.
set -euo pipefail
here=$(cd "$(dirname "$0")/../.." && pwd)
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
fail() { echo "FAIL: $*"; exit 1; }
g() { git -C "$1" -c user.email=t@t -c user.name=t "${@:2}"; }

git init -q --bare -b main "$T/origin.git"
R=$T/repo; git clone -q "$T/origin.git" "$R" 2>/dev/null
K=$R/targets/android/pkgs/kwin; mkdir -p "$K" "$R/tools/agents"
cp "$here/targets/android/pkgs/kwin/src-tree.sh" "$K/"; cp "$here/tools/agents/pkg-claim.sh" "$R/tools/agents/"
printf 'pkgname=kwin\npkgver=6.7.5\n_patches=(0001-a.patch 0003-b.patch)\nsha256sums=(x)\n' > "$K/PKGBUILD"
touch "$K/0001-a.patch" "$K/0003-b.patch"
g "$R" add -A; g "$R" commit -qm base; g "$R" push -q origin HEAD:main 2>/dev/null

# another agent lands 0004 on origin (not in this checkout)
O=$T/other; git clone -q "$T/origin.git" "$O" 2>/dev/null
touch "$O/targets/android/pkgs/kwin/0004-c.patch"; g "$O" add -A; g "$O" commit -qm c; g "$O" push -q origin HEAD:main 2>/dev/null

export POWOS_PKG_CLAIMS=$T/claims LAND_BASE=main; mkdir -p "$POWOS_PKG_CLAIMS"
echo "0005 other 1" > "$POWOS_PKG_CLAIMS/kwin-patch.claims"

got_claim=$("$R/tools/agents/pkg-claim.sh" reserve-patch "$K" --dry-run 2>/dev/null)
got_tree=$("$K/src-tree.sh" --next)
[ "$got_claim" = 0006 ] || fail "pkg-claim dry-run said $got_claim, want 0006"
[ "$got_tree" = "$got_claim" ] || fail "src-tree.sh --next said $got_tree, pkg-claim said $got_claim (was count+1 = 0003)"
[ "$(wc -l < "$POWOS_PKG_CLAIMS/kwin-patch.claims" | tr -d ' ')" = 1 ] || fail "src-tree.sh reserved a number (must be a dry run)"
grep -q 'reserve-patch "$here" --dry-run' "$K/src-tree.sh" || fail "src-tree.sh's printed next number doesn't come from pkg-claim"
grep -qF "printf '%04d' \$((n" "$K/src-tree.sh" && fail "src-tree.sh still computes a next number from the patch count"
echo "PASS: src-tree.sh's next patch number = pkg-claim's ($got_tree)"
