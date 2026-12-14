#!/usr/bin/env bash
# image-build.sh - the Containerfile's powos-shell-builder stage: the build deps, then build.sh into OUT, for the
# final image's `COPY --from=powos-shell-builder`. Runs FROM the same base image, so powos-shell links the exact
# Qt / KF6 / libtaskmanager the image ships. A build failure fails the image build (loud on purpose, as kde's).
#
#   image-build.sh <sources/powos-shell dir> <shell/ dir> <out dir>
set -euo pipefail
SRC="${1:?usage: image-build.sh <sources/powos-shell> <shell/> <out>}"
WEB="${2:?usage: image-build.sh <sources/powos-shell> <shell/> <out>}"
OUT="${3:?usage: image-build.sh <sources/powos-shell> <shell/> <out>}"
# shellcheck source=source.conf
source "$SRC/source.conf"
# `--setopt=*.exclude=`: Bazzite excludes Fedora's mesa-* (it ships its own), which can leave a -devel package's
# GL/EGL requirement with no provider (sources/kde/image-build.sh has the story). Safe here: this stage is thrown
# away, only OUT reaches the image.
#
# Build deps at the BASE's exact versions (as sources/kde/image-build.sh's kde_builddep; this stage copies only its own
# directory): 12-14 Bazzite's base had Plasma 6.8.4-1 locked while Fedora's repos carried only other
# plasma-workspace-devel builds, each requiring a plasma-workspace-libs the lock filters out, so the install failed
# and with it every image. Every dep (and the -devel deps they pull) whose source package the base already has at
# some version is fetched from Koji at THAT version into a priority-1 repo; the rest comes from the repos.
KOJI="${KOJI_URL:-https://kojipkgs.fedoraproject.org/packages}"
declare -A base_src=()
while read -r srcrpm; do
    srcrpm="${srcrpm%.src.rpm}"; srel="${srcrpm##*-}"; srcrpm="${srcrpm%-*}"
    sver="${srcrpm##*-}"; base_src[${srcrpm%-*}]="$sver/$srel"
done < <(rpm -qa --qf '%{SOURCERPM}\n' | sort -u)
mkdir -p /tmp/shell-koji
reqs="${BUILD_DEPS// /,}"
for _ in 1 2 3 4 5 6; do
    new=()
    while read -r name arch sname; do
        [[ -n "${base_src[$sname]:-}" ]] || continue
        rpm -q "$name" >/dev/null 2>&1 && continue
        url="$KOJI/$sname/${base_src[$sname]}/$arch/$name-${base_src[$sname]/\//-}.$arch.rpm"
        [[ -f "/tmp/shell-koji/${url##*/}" ]] && continue
        if curl -fsSL -o "/tmp/shell-koji/${url##*/}" "$url"; then
            new+=("/tmp/shell-koji/${url##*/}")
        else
            echo "powos-shell-image-build: no Koji build $url, taking $name from the repos"
        fi
    done < <(dnf5 -q --setopt='*.exclude=' repoquery --whatprovides "$reqs" --arch x86_64,noarch \
                 --latest-limit 1 --qf '%{name} %{arch} %{source_name}\n' 2>/dev/null | sort -u)
    [[ ${#new[@]} -eq 0 ]] && break
    reqs="$(rpm -qpR "${new[@]}" | { grep -v "^rpmlib(" || true; } | sed 's/ .*//' | sort -u | paste -sd, -)"
done
dnf5 -y install --setopt=install_weak_deps=False createrepo_c
createrepo_c -q /tmp/shell-koji
# shellcheck disable=SC2086
dnf5 -y install --setopt=install_weak_deps=False --setopt='*.exclude=' \
    --repofrompath=shell-base-koji,/tmp/shell-koji --setopt=shell-base-koji.priority=1 \
    --setopt=shell-base-koji.gpgcheck=0 $BUILD_DEPS
mkdir -p "$OUT"
POWOS_SHELL_WEB="$WEB" POWOS_SHELL_BUILD_DIR=/tmp/powos-shell-build bash "$SRC/build.sh" "$OUT"
