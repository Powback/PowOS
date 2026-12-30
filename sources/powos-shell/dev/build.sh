#!/usr/bin/env bash
# dev/build.sh - compile sources/powos-shell from ANY worktree, in the dev container (dev/Containerfile's `build`
# stage). /usr is read-only on this bootc box and it ships no Qt6/KF6 headers (no qmake6, pkg-config has no
# Qt6WebEngineWidgets), so the container is the only way to compile the host here.
#
#   sources/powos-shell/dev/build.sh                      this worktree (the one this script is in)
#   sources/powos-shell/dev/build.sh ~/pw/my-worktree     another one
#   sources/powos-shell/dev/build.sh --rebuild-image      rebuild the container first (new BUILD_DEPS)
#   sources/powos-shell/dev/build.sh -- -DCMAKE_BUILD_TYPE=Debug     extra cmake args
#
# Prints the binary's path. It is built against Fedora's Qt/KF6, not the image's pinned Plasma (dev/Containerfile
# says why), so treat it as a COMPILE check first; it usually also runs on the box - dev/offscreen.sh takes it when
# it is there and falls back to /usr/bin/powos-shell when it will not start.
#
# Out: $POWOS_SHELL_BUILD_OUT, default ~/.cache/powos-shell-build/<worktree name> (never inside the worktree - it
# is a git checkout and other agents share it). Env: POWOS_SHELL_ENGINE (podman), POWOS_SHELL_JOBS (ninja -j).
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
IMAGE=${POWOS_SHELL_IMAGE:-localhost/powos-shell-build:f45}
ENGINE=${POWOS_SHELL_ENGINE:-podman}

rebuild=
args=()
while [ $# -gt 0 ]; do
    case "$1" in
        --rebuild-image) rebuild=1 ;;
        --) shift; args+=("$@"); break ;;
        -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
        *) WT=$1 ;;
    esac
    shift
done
# Default worktree: the checkout this script lives in (sources/powos-shell/dev/build.sh -> three levels up).
WT=$(cd "${WT:-$HERE/../../..}" && pwd)
[ -f "$WT/sources/powos-shell/CMakeLists.txt" ] || { echo "build.sh: $WT is not a PowOS checkout" >&2; exit 1; }

command -v "$ENGINE" >/dev/null || { echo "build.sh: no $ENGINE" >&2; exit 1; }
if [ -n "$rebuild" ] || ! "$ENGINE" image exists "$IMAGE" 2>/dev/null; then
    echo "build.sh: building $IMAGE (first time: ~1 GB of Qt6/KF6 -devel, several minutes)"
    "$ENGINE" build --target build -t "$IMAGE" "$HERE"
fi

OUT=${POWOS_SHELL_BUILD_OUT:-$HOME/.cache/powos-shell-build/$(basename "$WT")}
mkdir -p "$OUT"
# --security-opt label=disable: an SELinux box refuses an unlabelled bind mount, and :z would relabel the user's
# own checkout under /var/lib/powos - never relabel a tree other agents and the session are using.
# /src read-only (the build writes nothing into the checkout), /build is the only writable mount.
t0=$SECONDS
"$ENGINE" run --rm --security-opt label=disable \
    -v "$WT":/src:ro -v "$OUT":/build \
    ${POWOS_SHELL_JOBS:+-e POWOS_SHELL_JOBS="$POWOS_SHELL_JOBS"} \
    "$IMAGE" bash -c '
set -e
cmake -S /src/sources/powos-shell -B /build -G Ninja -DCMAKE_BUILD_TYPE=RelWithDebInfo "$@"
ninja -C /build ${POWOS_SHELL_JOBS:+-j$POWOS_SHELL_JOBS}
' bash "${args[@]+"${args[@]}"}"
echo "built in $((SECONDS - t0)) s: $OUT/powos-shell"
