#!/usr/bin/env bash
# dev/in-container.sh - run the powos-shell binary dev/build.sh just compiled, INSIDE the dev container, on the
# user's own session bus, with DevTools on a port of your own.
#
#   sources/powos-shell/dev/in-container.sh 9413 ~/pw/my-worktree [role]
#   PORT=9413 MODE=desktop python3 sources/powos-shell/dev/cdp-eval.py 'document.title'
#   podman ps | grep powos-shell-build        # stop it: podman stop <id>
#
# Why this exists: dev/build.sh compiles against Fedora's Qt (6.12 as of 2026-12), this box's image has 6.11.2, and
# the fresh binary then refuses to start here ("version `Qt_6.12' not found"). dev/offscreen.sh falls back to the
# INSTALLED /usr/bin/powos-shell, which serves your shell/ but NOT your C++ - so a host change cannot be looked at
# at all that way. In the container the binary is at home; what it still needs from the session is the bus, which is
# bind-mounted, so the real KWin, the real MPRIS players and the real notification server are all reachable.
#
# What it does NOT give you: a Wayland surface (offscreen QPA, so no layer shell, no window list through KWin's
# protocol) and no GPU. It is for host services that talk DBus or the filesystem - media, notifications, power,
# the store - not for anything that must be composited.
#
# The three traps it closes:
#   - --userns=keep-id. The session bus checks the uid a client claims against the socket's peer credentials; a
#     container root claiming 0 while the kernel reports 1000 fails the EXTERNAL handshake, every DBus call quietly
#     answers nothing, and that looks exactly like "nothing is on the bus".
#   - --net=host, so DevTools on 127.0.0.1:PORT is the same port the host's cdp-eval.py dials.
#   - the page's .ts/.tsx are compiled into a scratch override dir first (as offscreen.sh does), because index.html
#     treats a file served as javascript as already compiled.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
PORT=${1:?usage: in-container.sh PORT [worktree] [role]}
WT=$(cd "${2:-$HERE/../../..}" && pwd)
ROLE=${3:-home}
IMAGE=${POWOS_SHELL_IMAGE:-localhost/powos-shell-build:f45}
ENGINE=${POWOS_SHELL_ENGINE:-podman}
[ "$PORT" != 9222 ] || { echo "in-container.sh: 9222 is the user's Chrome - use your own port" >&2; exit 1; }

BIN=${POWOS_SHELL_BUILD_OUT:-$HOME/.cache/powos-shell-build/$(basename "$WT")}/powos-shell
[ -x "$BIN" ] || { echo "in-container.sh: no binary at $BIN (dev/build.sh builds one)" >&2; exit 1; }
SIZE=${SIZE:-2560x1440}
W=${SIZE%x*}; H=${SIZE#*x}
RUNTIME=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}
BUS=${DBUS_SESSION_BUS_ADDRESS#unix:path=}
[ -S "$BUS" ] || { echo "in-container.sh: no session bus socket at '$BUS'" >&2; exit 1; }

T=$(mktemp -d "$HOME/.cache/powos-shell-container.XXXXXX")
mkdir -p "$T/config/powos/shell" "$T/data" "$T/state" "$T/cache"
printf '{"screens":[{"name":"render","x":0,"y":0,"width":%s,"height":%s,"logicalDpi":96,"logicalBaseDpi":96,"dpr":1}]}' "$W" "$H" > "$T/screens.json"
node="$(command -v node || echo /home/linuxbrew/.linuxbrew/bin/node)"
[ -x "$node" ] || { echo "in-container.sh: no node for the compile step" >&2; exit 1; }
"$node" --input-type=module -e '
  import fs from "node:fs"; import path from "node:path";
  const [src, out] = process.argv.slice(1);
  const { transform } = await import(path.join(src, "vendor/sucrase.js"));
  const { compileOptions } = await import(path.join(src, "compile-options.js"));
  const SKIP = new Set(["dev", "node_modules", "test", "js-built", "vendor"]);
  const walk = (d) => { for (const e of fs.readdirSync(path.join(src, d), { withFileTypes: true })) {
    const rel = path.join(d, e.name);
    if (e.isDirectory()) { if (!SKIP.has(e.name)) walk(rel); continue; }
    if (!/\.tsx?$/.test(e.name) || e.name.endsWith(".d.ts")) continue;
    fs.mkdirSync(path.join(out, path.dirname(rel)), { recursive: true });
    fs.writeFileSync(path.join(out, rel), transform(fs.readFileSync(path.join(src, rel), "utf8"), compileOptions(rel)).code);
  } };
  walk(".");
' "$WT/shell" "$T/config/powos/shell"
echo "in-container.sh: scratch $T  (the container's HOME; /scratch inside it)"

exec "$ENGINE" run --rm --security-opt label=disable --net=host --userns=keep-id \
  -v "$WT":/src:ro -v "$(dirname "$BIN")":/bin-out:ro -v "$T":/scratch -v "$BUS":"$BUS" \
  -e HOME=/scratch -e XDG_CONFIG_HOME=/scratch/config -e XDG_DATA_HOME=/scratch/data \
  -e XDG_STATE_HOME=/scratch/state -e XDG_CACHE_HOME=/scratch/cache -e XDG_RUNTIME_DIR="$RUNTIME" \
  -e DBUS_SESSION_BUS_ADDRESS="unix:path=$BUS" \
  -e POWOS_SHELL_DIR=/src/shell -e POWOS_SHELL_PROFILE="powos-shell-container-$PORT" -e POWOS_DESKTOP_MODE=1 \
  -e QTWEBENGINE_CHROMIUM_FLAGS="--disable-gpu --no-sandbox" -e QTWEBENGINE_DISABLE_SANDBOX=1 \
  -e QT_QPA_PLATFORM="offscreen:configfile=/scratch/screens.json" \
  -e QTWEBENGINE_REMOTE_DEBUGGING="127.0.0.1:$PORT" \
  "$IMAGE" /bin-out/powos-shell "$ROLE"
