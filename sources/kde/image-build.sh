#!/usr/bin/env bash
# image-build.sh — bake sources/kde/patches/<app>/ into the OS image.
#
# Runs in a throwaway Containerfile stage FROM THE SAME base image, so the
# rebuilt bits match the shipped app's exact version and ABI. For each app
# with patches: clone the release tag matching the INSTALLED rpm, apply the
# patches, build, and stage artifacts into $OUT for the final image's
# `COPY --from=kde-builder`.
#
# Per-app build.conf (next to the patches) keeps CI fast by building only
# named cmake targets and shipping only named artifacts:
#   BUILD_TARGETS="org.kde.plasma.taskmanager"
#   SHIP_ARTIFACTS="bin/plasma/applets/org.kde.plasma.taskmanager.so:/usr/lib64/qt6/plugins/plasma/applets/"
# (artifact path is relative to the cmake build dir → destination dir in the
# image; multiple space-separated pairs allowed)
# Without build.conf: full build + `cmake --install` DESTDIR (slow, complete).
#
# A patch that no longer applies or builds FAILS THE IMAGE BUILD — loud on
# purpose: base updates that break a patch must be seen, not silently dropped.
set -euo pipefail

KDE_DIR="${1:?usage: image-build.sh <sources/kde dir> <out dir>}"
OUT="${2:?usage: image-build.sh <sources/kde dir> <out dir>}"
mkdir -p "$OUT"

shopt -s nullglob
appdirs=("$KDE_DIR"/patches/*/)
if [[ ${#appdirs[@]} -eq 0 ]]; then
    echo "kde-image-build: no patches under $KDE_DIR/patches — nothing to bake"
    exit 0
fi

# Category map for invent.kde.org URLs (same source of truth as `dev fork`).
# shellcheck disable=SC1091
source "$KDE_DIR/dev.conf"

dnf5 -y install --setopt=install_weak_deps=False \
    'dnf5-command(builddep)' git-core gcc-c++ cmake ninja-build

KOJI="${KOJI_URL:-https://kojipkgs.fedoraproject.org/packages}"

# Build deps at the BASE's exact versions. The base image lags or leads Fedora's repos: 12-14 the base had
# Plasma 6.8.4-1 (Qt 6.11) while Fedora's repos only carried plasma-workspace-devel 6.8.4-2 (built for Qt 6.12)
# and 6.8.3, so builddep either failed on the base's versionlock or downgraded Plasma and built against the
# wrong libraries. Every -devel whose source package the base already has at some version is taken from Koji
# at THAT version (Koji keeps every build); only the rest comes from the repos.
kde_builddep() {
    local app="$1" ver rel srpm reqs name arch srcrpm sname sver srel url
    ver="$(rpm -q --qf '%{VERSION}' "$app")"; rel="$(rpm -q --qf '%{RELEASE}' "$app")"
    srpm="/tmp/kde-srpm/$app-$ver-$rel.src.rpm"
    mkdir -p /tmp/kde-srpm /tmp/kde-koji
    curl -fsSL -o "$srpm" "$KOJI/$app/$ver/$rel/src/$app-$ver-$rel.src.rpm"
    # Source name -> installed version-release, from every installed package's SOURCERPM.
    declare -A base_src=()
    while read -r srcrpm; do
        srcrpm="${srcrpm%.src.rpm}"; srel="${srcrpm##*-}"; srcrpm="${srcrpm%-*}"
        sver="${srcrpm##*-}"; sname="${srcrpm%-*}"
        base_src[$sname]="$sver/$srel"
    done < <(rpm -qa --qf '%{SOURCERPM}\n' | sort -u)
    # Their -devel packages require further -devel packages, so close over requires until nothing new.
    local new reqfiles=("$srpm")
    for _ in 1 2 3 4 5 6; do
        reqs="$(rpm -qpR "${reqfiles[@]}" | { grep -v "^rpmlib(" || true; } | sed 's/ .*//' | sort -u | paste -sd, -)"
        new=()
        while read -r name arch sname; do
            [[ -n "${base_src[$sname]:-}" ]] || continue
            rpm -q "$name" >/dev/null 2>&1 && continue
            url="$KOJI/$sname/${base_src[$sname]}/$arch/$name-${base_src[$sname]/\//-}.$arch.rpm"
            [[ -f "/tmp/kde-koji/${url##*/}" ]] && continue
            if curl -fsSL -o "/tmp/kde-koji/${url##*/}" "$url"; then
                new+=("/tmp/kde-koji/${url##*/}")
            else
                echo "kde-image-build: no Koji build $url, taking $name from the repos"
            fi
        done < <(dnf5 -q --setopt='*.exclude=' repoquery --whatprovides "$reqs" --arch x86_64,noarch \
                     --latest-limit 1 --qf '%{name} %{arch} %{source_name}\n' 2>/dev/null | sort -u)
        [[ ${#new[@]} -eq 0 ]] && break
        reqfiles=("${new[@]}")
    done
    # A priority-1 repo of those builds, not an install: dnf then picks ONE provider per requirement (installing
    # every fetched rpm pulled libxml2_2.13-devel next to libxml2-devel), and for any name both offer, the base's
    # version wins over a newer repo build regardless of version.
    dnf5 -y install --setopt=install_weak_deps=False createrepo_c
    createrepo_c -q /tmp/kde-koji
    dnf5 -y --setopt='*.exclude=' --setopt=skip_broken=False --setopt=skip_unavailable=False \
        --repofrompath=kde-base-koji,/tmp/kde-koji --setopt=kde-base-koji.priority=1 \
        --setopt=kde-base-koji.gpgcheck=0 builddep "$srpm"
}

for appdir in "${appdirs[@]}"; do
    app="$(basename "$appdir")"
    patches=("$appdir"*.patch)
    if [[ ${#patches[@]} -eq 0 ]]; then
        echo "kde-image-build: $app has no .patch files, skipping"
        continue
    fi

    if ! ver="$(rpm -q --qf '%{VERSION}' "$app")"; then
        echo "ERROR: '$app' (from patches/$app) is not installed in the base image" >&2
        exit 1
    fi
    # Manifest the final image checks against (Containerfile, after COPY --from=kde-builder): the base
    # version this was built for, and every shipped file. A builder image reused across a base update
    # (12-14: CI keyed it on the ":stable" tag, so a libPlasma.so.7 taskmanager landed on the 6.8.4 base)
    # fails that build instead of shipping a Plasma whose task manager can't load.
    mkdir -p "$OUT/usr/share/powos"
    rpm -q --qf 'pkg %{NAME} %{VERSION}-%{RELEASE}\n' "$app" >> "$OUT/usr/share/powos/kde-builder.manifest"
    category="${KDE_APP_CATEGORIES[$app]:-system}"
    url="${KDE_INVENT_URL:-https://invent.kde.org}/$category/$app.git"

    echo "── $app $ver — ${#patches[@]} patch(es), $url ──"
    # Source repos are defined-but-disabled on Fedora; builddep usually
    # auto-enables them, fall back to explicit enable if not.
    #
    # `--setopt=*.exclude=` clears Bazzite's repo excludes for THIS transaction.
    # Bazzite excludes `mesa-*` (it ships Mesa from Terra), which also catches
    # mesa-libGLU-devel — the sole provider of pkgconfig(glu). KDE's build deps
    # pull sdl2-compat-devel, which requires it, so builddep failed with "none
    # of the providers can be installed" and took the whole image build with
    # it. That is why the published image sat 74 commits behind: not un-run,
    # BROKEN, since roughly 2026-07-13.
    #
    # Safe here: kde-builder is a throwaway stage and only /kde-out is COPY'd
    # into the final image, so a relaxed exclude cannot leak Fedora's mesa into
    # the shipped OS.
    kde_builddep "$app"

    src="/tmp/kde-build/$app"
    rm -rf "$src"
    git clone --depth 1 --branch "v$ver" "$url" "$src"
    for p in "${patches[@]}"; do
        echo "kde-image-build: applying $(basename "$p")"
        git -C "$src" apply --verbose "$p"
    done

    BUILD_TARGETS="" SHIP_ARTIFACTS=""
    if [[ -f "$appdir/build.conf" ]]; then
        # shellcheck disable=SC1090
        source "$appdir/build.conf"
    fi

    cmake -S "$src" -B "$src/build" -G Ninja \
        -DCMAKE_INSTALL_PREFIX=/usr \
        -DCMAKE_BUILD_TYPE=Release \
        -DBUILD_TESTING=OFF

    if [[ -n "$BUILD_TARGETS" && -n "$SHIP_ARTIFACTS" ]]; then
        # shellcheck disable=SC2086
        cmake --build "$src/build" --target $BUILD_TARGETS -j"$(nproc)"
        for pair in $SHIP_ARTIFACTS; do
            rel="${pair%%:*}"
            dest="$OUT${pair##*:}"
            mkdir -p "$dest"
            cp -v "$src/build/$rel" "$dest/"
        done
    else
        echo "kde-image-build: no build.conf for $app — full build + install (slow)"
        cmake --build "$src/build" -j"$(nproc)"
        DESTDIR="$OUT" cmake --install "$src/build"
    fi
    rm -rf "$src"
done

find "$OUT" -type f ! -path "$OUT/usr/share/powos/kde-builder.manifest" -printf 'file /%P\n' \
    >> "$OUT/usr/share/powos/kde-builder.manifest"
echo "kde-image-build: done — staged artifacts:"
find "$OUT" -type f
