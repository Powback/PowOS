#!/usr/bin/env bash
# dev/offscreen.sh - a throwaway powos-shell on a virtual screen, serving ONE worktree's shell/, with DevTools on a
# port of your own. This is how desktop work is looked at on a PC: never the live shell (its pid is the user's), and
# never DevTools 9222 (the user's Chrome).
#
#   sources/powos-shell/dev/offscreen.sh 9401 ~/pw/my-worktree [role]   start; prints the pid
#   sources/powos-shell/dev/offscreen.sh stop 9401                      kill the instance on that port
#   PORT=9401 MODE=desktop python3 sources/powos-shell/dev/cdp-eval.py 'JS'   drive it (--shot out.png)
#
# role defaults to `home` (the desktop home under the windows); `panel` is the other surface. SIZE=WxH picks the
# virtual screen (default 2560x1440), DPR= its device pixel ratio (default 1).
#
# The three traps this script exists to close:
#   - server.cpp's shellRoots() serves $XDG_CONFIG_HOME/powos/shell OVER the base, and this box's
#     ~/.config/powos/shell holds files that differ from the repo - an instance started without XDG_CONFIG_HOME
#     renders those, not your tree. Here XDG_CONFIG_HOME is an empty scratch dir, and POWOS_SHELL_DIR is your
#     worktree's shell/, so the page is exactly what you edited (no copying into the override dir, nothing of yours
#     left in the user's live shell afterwards).
#   - QT_QPA_PLATFORMTHEME=kde and XDG_ICON_THEME are REQUIRED: without them ~45% of app icons come back as blank
#     placeholders and you "find" a bug that is your own capture.
#   - POWOS_DESKTOP_MODE=1 is the default here, because the desktop's own calls need it. Beware what it means on a
#     box whose KWin is the user's: in desktop mode a mode=desktop page SWITCHES THE USER'S VIRTUAL DESKTOP on load
#     (ui/desktop.tsx followDesktops sends setCurrent for home's page). POWOS_DESKTOP_MODE=0 in the environment is
#     kept now - that is the shell beside Plasma, which reads KWin's desktops and never drives them.
#   - a powos-shell from before server.cpp served .ts/.tsx as "text/javascript", and index.html takes that content
#     type to mean "already compiled": the page then ran raw TSX and EVERY module failed to parse, so home never
#     rendered and the page looked empty with no clue why (`cdp-eval.py --console` is the clue). So each .ts/.tsx is
#     compiled into the scratch override dir, which any binary then serves as compiled code. COMPILE=0 skips it (your
#     binary has the fix and you want the page to compile as the user's does); an edit after start needs a restart.
#
# Binary: $POWOS_SHELL_BIN, else the worktree's own build (dev/build.sh's ~/.cache/powos-shell-build/<name>/
# powos-shell) when it is there, else the installed /usr/bin/powos-shell (which serves /usr/share/powos/shell as
# its base - POWOS_SHELL_DIR still points it at your tree, but your C++ changes are NOT in it).
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"

port_pid() { ss -ltnp 2>/dev/null | sed -n "s/.*127\.0\.0\.1:$1 .*pid=\([0-9]*\).*/\1/p" | head -1; }

if [ "${1:-}" = stop ]; then
    PORT=${2:?usage: offscreen.sh stop PORT}
    pid=$(port_pid "$PORT")
    [ -n "$pid" ] || { echo "offscreen.sh: nothing on $PORT"; exit 0; }
    kill "$pid" 2>/dev/null || true
    for _ in $(seq 40); do kill -0 "$pid" 2>/dev/null || break; sleep 0.25; done
    kill -9 "$pid" 2>/dev/null || true
    echo "offscreen.sh: stopped $pid (port $PORT)"
    exit 0
fi

PORT=${1:?usage: offscreen.sh PORT [worktree] [role]   (and: offscreen.sh stop PORT)}
WT=$(cd "${2:-$HERE/../../..}" && pwd)
ROLE=${3:-home}
# 9222 is the user's own Chrome on this box. Taking it would attach every cdp-eval to their browser.
[ "$PORT" != 9222 ] || { echo "offscreen.sh: 9222 is the user's Chrome - use your own port" >&2; exit 1; }
[ -f "$WT/shell/index.html" ] || { echo "offscreen.sh: no shell/ in $WT" >&2; exit 1; }
[ -z "$(port_pid "$PORT")" ] || { echo "offscreen.sh: port $PORT is already taken (offscreen.sh stop $PORT)" >&2; exit 1; }

BIN=${POWOS_SHELL_BIN:-}
if [ -z "$BIN" ]; then
    built=${POWOS_SHELL_BUILD_OUT:-$HOME/.cache/powos-shell-build/$(basename "$WT")}/powos-shell
    BIN=$([ -x "$built" ] && echo "$built" || echo /usr/bin/powos-shell)
fi
[ -x "$BIN" ] || { echo "offscreen.sh: no powos-shell at $BIN (dev/build.sh builds one)" >&2; exit 1; }

SIZE=${SIZE:-2560x1440}
W=${SIZE%x*}; H=${SIZE#*x}
DPR=${DPR:-1}
T=$(mktemp -d "$HOME/.cache/powos-shell-render.XXXXXX")
mkdir -p "$T/config" "$T/state/powos"
# services.cpp Theme::get() reads kdeglobals and server.cpp desktopWallpaper() reads Plasma's appletsrc (and
# ~/.local/state/powos/desktop-wallpaper.*). With a scratch XDG_CONFIG_HOME neither is there, so every capture came
# back with theme.get null and no wallpaper - the page fell back to theme.css's kanagawa defaults over a bare page,
# and a picture taken that way says nothing about how the desktop looks. These are read-only inputs; nothing is
# written back. SEED=0 to leave them out (a capture of the first-run look).
if [ "${SEED:-1}" = 1 ]; then
    for f in kdeglobals plasma-org.kde.plasma.desktop-appletsrc; do
        if [ -f "$HOME/.config/$f" ]; then cp "$HOME/.config/$f" "$T/config/$f"; fi
    done
    for w in "$HOME"/.local/state/powos/desktop-wallpaper.*; do
        if [ -f "$w" ]; then cp "$w" "$T/state/powos/"; fi
    done
fi
printf '{"screens":[{"name":"render","x":0,"y":0,"width":%s,"height":%s,"logicalDpi":96,"logicalBaseDpi":96,"dpr":%s}]}' \
    "$W" "$H" "$DPR" > "$T/screens.json"

# The override dir ($XDG_CONFIG_HOME/powos/shell) is served OVER $POWOS_SHELL_DIR, file by file: only the modules go
# in it, so the page's html, css, fonts and icons are still read straight from the worktree.
if [ "${COMPILE:-1}" = 1 ]; then
    node="$(command -v node || echo /home/linuxbrew/.linuxbrew/bin/node)"
    [ -x "$node" ] || { echo "offscreen.sh: no node for the compile step (COMPILE=0 to skip)" >&2; exit 1; }
    mkdir -p "$T/config/powos/shell"
    "$node" --input-type=module -e '
      import fs from "node:fs"; import path from "node:path";
      const [src, out] = process.argv.slice(1);
      const { transform } = await import(path.join(src, "vendor/sucrase.js"));
      const { compileOptions } = await import(path.join(src, "compile-options.js"));
      const SKIP = new Set(["dev", "node_modules", "test", "js-built", "vendor"]);
      let n = 0;
      const walk = (d) => { for (const e of fs.readdirSync(path.join(src, d), { withFileTypes: true })) {
        const rel = path.join(d, e.name);
        if (e.isDirectory()) { if (!SKIP.has(e.name)) walk(rel); continue; }
        if (!/\.tsx?$/.test(e.name) || e.name.endsWith(".d.ts")) continue;
        const code = transform(fs.readFileSync(path.join(src, rel), "utf8"), compileOptions(rel)).code;
        fs.mkdirSync(path.join(out, path.dirname(rel)), { recursive: true });
        fs.writeFileSync(path.join(out, rel), code); n++;
      } };
      walk(".");
      console.error(`offscreen.sh: compiled ${n} modules into the override dir`);
    ' "$WT/shell" "$T/config/powos/shell" || { echo "offscreen.sh: compile step failed" >&2; exit 1; }
fi

# Start it, and fall back once: a binary from dev/build.sh is built against the container's Qt (Fedora's, newer than
# the image's), so it often refuses to start here with a "version `Qt_6.x` not found" - the compile still checked what
# it was for. The installed binary then runs the SAME shell tree; only C++ changes are missing from it, which the
# line this prints says.
start() {
    XDG_CONFIG_HOME="$T/config" XDG_DATA_HOME="$T" XDG_STATE_HOME="$T/state" \
    POWOS_SHELL_DIR="$WT/shell" POWOS_APPS_DIR="${POWOS_APPS_DIR:-$HOME/.local/share/powos/apps}" \
    POWOS_SHELL_PROFILE="powos-shell-render-$PORT" POWOS_DESKTOP_MODE="${POWOS_DESKTOP_MODE:-1}" \
    QT_QPA_PLATFORMTHEME=kde XDG_ICON_THEME="${XDG_ICON_THEME:-breeze-dark}" \
    QTWEBENGINE_CHROMIUM_FLAGS=--disable-gpu \
    QT_QPA_PLATFORM="offscreen:configfile=$T/screens.json" \
    QTWEBENGINE_REMOTE_DEBUGGING="127.0.0.1:$PORT" \
        setsid "$1" "$ROLE" >> "$T/shell.log" 2>&1 &
    # setsid forks, so $! is not the shell's pid - the pid that owns the DevTools port is.
    for _ in $(seq 120); do
        pid=$(port_pid "$PORT"); [ -n "$pid" ] && return 0
        sleep 0.5
    done
    return 1
}

pid=
note=
if ! start "$BIN"; then
    if [ "$BIN" != /usr/bin/powos-shell ] && [ -x /usr/bin/powos-shell ] && grep -q "not found (required by" "$T/shell.log"; then
        note="  (fell back: $BIN is built against another Qt and will not start here - C++ changes NOT in this page)"
        BIN=/usr/bin/powos-shell
        start "$BIN" || true
    fi
fi
[ -n "$pid" ] || { echo "offscreen.sh: $BIN never opened $PORT - log: $T/shell.log" >&2; tail -20 "$T/shell.log" >&2; exit 1; }
echo "pid $pid  port $PORT  role $ROLE  shell $WT/shell  bin $BIN  log $T/shell.log$note"
echo "  drive:  PORT=$PORT MODE=desktop python3 $HERE/cdp-eval.py 'document.title'"
echo "  stop:   $0 stop $PORT"
