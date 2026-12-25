#!/bin/bash
# vu.sh - Venice Unleashed (Battlefield 3) client + dedicated server
#
# VU is a third-party BF3 client ("BF3: Reality Mod" and friends run on it) —
# a game client plus a modding framework (VEXT), not a Nexus mod. It lives
# under `powos mods` rather than `powos games` because it is a Windows app in
# a Wine prefix, exactly like the Vortex and MO2 installs next door.
# `powos games` is the DISK subsystem (POWOS-GAMES partition, Steam library
# wiring, resize) and knows nothing about prefixes.
#
# Runtime: GE-Proton in a dedicated prefix, reusing the same mechanism as MO2
# (modlist_install_ge_proton + $MODLIST_COMPAT_DIR). No Bottles, no Steam
# shortcut required.
#
# THE WEBUI RUNTIME GOTCHA — this is the whole reason this module exists:
# VU's current WebUI (Coherent Gameface: cohtml + v8 + vu-core) needs TWO
# native pieces in the prefix, and Wine's built-ins are not enough:
#   1. d3dcompiler_47   — for shader compilation. Missing → black/blank UI.
#   2. vcrun2022 (the VC++ 2015-2022 runtime: msvcp140/vcruntime140/…) — vu.com
#      and vu-core are built against MSVC; without a complete matching runtime
#      the launcher NULL-derefs inside msvcp140 the instant it starts and dies
#      with NO window at all (page fault c0000005 at msvcp140+0x15413). Wine
#      ships a partial set, which is worse than nothing: it loads, then crashes.
# Both failure modes are silent (no error dialog), so they read as "VU is broken
# on Linux". It is not — it has been fixable since 2022. `vu install` installs
# both via winetricks; `vu d3dcompiler` re-does them on its own.
#
# Ports a dedicated server needs open (from the VU hosting docs):
#   7948/udp   Monitored Harmony networking
#   25200/udp  Frostbite networking
#   47200/tcp  RCON
#
# Docs: https://docs.veniceunleashed.net/
#
# Entry point: cmd_mods_vu "$@"   (called from lib/mods/install.sh dispatcher)
#
# NOTE: sourced into bin/powos — must NOT set -e/-u/pipefail at top level.

source "${POWOS_LIB:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/..}/common.sh" 2>/dev/null || {
    RED=$'\033[0;31m'; GREEN=$'\033[0;32m'; YELLOW=$'\033[0;33m'
    CYAN=$'\033[0;36m'; BOLD=$'\033[1m'; DIM=$'\033[2m'; NC=$'\033[0m'
    plog()  { echo -e "${CYAN}[vu]${NC} $*"; }
    pok()   { echo -e "${GREEN}[vu]${NC} $*"; }
    pwarn() { echo -e "${YELLOW}[vu]${NC} $*"; }
    perr()  { echo -e "${RED}[vu]${NC} $*" >&2; }
}
POWOS_TAG=vu

# This module's own directory — vu-rcon.py (the Frostbite RCON client) ships
# right beside it, in both the installed image and a source checkout.
VU_LIB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# ── Paths ─────────────────────────────────────────────────────────────────────

VU_ROOT="${VU_ROOT:-$HOME/Games/VeniceUnleashed}"
VU_CLIENT_DIR="${VU_CLIENT_DIR:-$VU_ROOT/client}"
VU_INSTANCE_DIR="${VU_INSTANCE_DIR:-$VU_ROOT/instance}"
VU_PREFIX="${VU_PREFIX:-$VU_ROOT/prefix}"
VU_WRAPPER="${VU_WRAPPER:-$HOME/.local/bin/venice-unleashed}"
VU_DESKTOP="${VU_DESKTOP:-$HOME/.local/share/applications/venice-unleashed.desktop}"
VU_CONF="${VU_CONF:-${XDG_CONFIG_HOME:-$HOME/.config}/powos/vu.conf}"

VU_ZIP_URL="${VU_ZIP_URL:-https://veniceunleashed.net/files/vu.zip}"

# Server mods live in <instance>/Admin/Mods/<name>/ (each a folder with a
# mod.json) and are only LOADED when their folder name is listed in
# <instance>/Admin/ModList.txt — placing files is not enough. See
# https://docs.veniceunleashed.net/hosting/mods/
VU_MODS_DIR="${VU_MODS_DIR:-$VU_INSTANCE_DIR/Admin/Mods}"
VU_MODLIST="${VU_MODLIST:-$VU_INSTANCE_DIR/Admin/ModList.txt}"
# Captured server console (VeniceEXT logs, Lua errors). VU renders its console
# via wine's terminal backend, so `vu server start` records it through a PTY
# (`script`) into this file — readable/tailable by the dev loop and `powos ai`.
VU_SERVER_LOG="${VU_SERVER_LOG:-$VU_INSTANCE_DIR/logs/server.log}"
# Cached vumm-cli binary (optional path — only used for vumm:<name> sources).
VU_VUMM_BIN="${VU_VUMM_BIN:-${XDG_CACHE_HOME:-$HOME/.cache}/powos/vumm}"
VU_VUMM_VERSION="${VU_VUMM_VERSION:-v0.2.1}"

# RCON — the running dedicated server speaks the Frostbite protocol on
# 47200/tcp. vu-rcon.py does the salted-hash login and packet framing.
VU_RCON_PY="${VU_RCON_PY:-$VU_LIB_DIR/vu-rcon.py}"
VU_RCON_HOST="${VU_RCON_HOST:-127.0.0.1}"
VU_RCON_PORT="${VU_RCON_PORT:-47200}"
# The VEXT server-wide hot-reload command (reloads every extension in ModList).
VU_RELOAD_CMD="${VU_RELOAD_CMD:-modList.ReloadExtensions}"

# vuicc — VU's WebUI compiler that packs a built WebUI (dist/) into ui.vuic, the
# container VU serves. It ships only as a Windows .exe, so PowOS runs it under
# GE-Proton wine. Cached once from VU's file host.
VU_VUICC_URL="${VU_VUICC_URL:-https://veniceunleashed.net/files/vuicc.exe}"
VU_VUICC_BIN="${VU_VUICC_BIN:-${XDG_CACHE_HOME:-$HOME/.cache}/powos/vuicc.exe}"

# The phone's keyboard for VU's own text fields: tells the PowOS app when one has the focus.
VU_TEXTFIELD_PY="${VU_TEXTFIELD_PY:-$VU_LIB_DIR/vu-textfield.py}"
VU_APP_RUN="${VU_APP_RUN:-/run/powos-app}"  # there on a PowOS phone only

# WebUI remote debugging (CDP). The client with -dwebui exposes a Chrome
# DevTools endpoint; vu-cdp.py reads the console, evaluates JS, clicks, and
# screenshots the WebUI — the AI's eyes+hands on the client UI.
VU_CDP_PY="${VU_CDP_PY:-$VU_LIB_DIR/vu-cdp.py}"
VU_CDP_ADDR="${VU_CDP_ADDR:-localhost:8884}"

# ── Config (key=value, parsed without eval) ───────────────────────────────────

vu_conf_get() {
    local key="$1"
    [[ -f "$VU_CONF" ]] || return 1
    local line
    line="$(grep -m1 "^${key}=" "$VU_CONF" 2>/dev/null)" || return 1
    printf '%s' "${line#*=}"
}

vu_conf_set() {
    local key="$1" val="$2"
    mkdir -p "$(dirname "$VU_CONF")"
    touch "$VU_CONF"
    if grep -q "^${key}=" "$VU_CONF" 2>/dev/null; then
        # No sed -i on the live file with an unescaped value — rewrite instead.
        local tmp; tmp="$(mktemp)"
        grep -v "^${key}=" "$VU_CONF" > "$tmp"
        printf '%s=%s\n' "$key" "$val" >> "$tmp"
        mv "$tmp" "$VU_CONF"
    else
        printf '%s=%s\n' "$key" "$val" >> "$VU_CONF"
    fi
}

# ── Runtime resolution ────────────────────────────────────────────────────────

# Newest GE-Proton directory, or empty.
vu_proton_dir() {
    local compat="${MODLIST_COMPAT_DIR:-$HOME/.steam/root/compatibilitytools.d}"
    find "$compat" -maxdepth 1 -type d -name 'GE-Proton*' 2>/dev/null | sort -V | tail -1
}

vu_proton() {
    local d; d="$(vu_proton_dir)"
    [[ -n "$d" && -x "$d/proton" ]] && printf '%s' "$d/proton"
}

# GE-Proton bundles a wine binary — winetricks needs it to touch the prefix
# directly (protontricks only addresses Steam appids, and VU is not one).
vu_wine() {
    local d; d="$(vu_proton_dir)"
    [[ -n "$d" && -x "$d/files/bin/wine" ]] && printf '%s' "$d/files/bin/wine"
}

# The Proton that RUNS the client. On ARM that is Valve's ARM64 Proton (found by what it is: an aarch64 Wine), which
# only emulates the game itself; GE-Proton there means a whole x86 Wine under FEX. Elsewhere GE-Proton.
vu_play_proton() {
    local w
    if [[ "$(uname -m)" == aarch64 ]]; then
        for w in "${VU_STEAM_COMMON:-$HOME/.local/share/Steam/steamapps/common}"/*/files/lib/wine/aarch64-windows; do
            [[ -d "$w" && -x "${w%/files/lib/wine/aarch64-windows}/proton" ]] || continue
            printf '%s/proton' "${w%/files/lib/wine/aarch64-windows}"; return 0
        done
    fi
    vu_proton
}

vu_wineprefix() { printf '%s' "$VU_PREFIX/pfx"; }

# ── Prefix choice: VU's own prefix vs BF3's Steam prefix (vu-proton style) ─────
# Default: VU runs in its OWN GE-Proton prefix ($VU_ROOT/prefix). But BF3 owned
# on Steam activates THROUGH Steam — no separate EA sign-in — and that
# activation plus the game's DXVK state live in Steam's own Proton prefix.
# Opting to reuse it (`vu install --steam-prefix`, persisted in vu.conf; or
# VU_STEAM_PREFIX=1) repoints VU at that already-activated prefix, and
# d3dcompiler_47 then lands there — the reliable path the vu-proton project
# documents (github.com/VileEnd/vu-proton).

# BF3's Steam appid, read from the appmanifest beside the gamepath (1238820 fb).
vu_bf3_appid() {
    local bf3 steamapps mf appid
    bf3="$(vu_detect_bf3 2>/dev/null)"      || { printf '1238820'; return 0; }
    steamapps="$(cd "$bf3/../.." 2>/dev/null && pwd)" || { printf '1238820'; return 0; }
    for mf in "$steamapps"/appmanifest_*.acf; do
        [[ -f "$mf" ]] || continue
        grep -qi '"installdir"[[:space:]]*"Battlefield 3"' "$mf" || continue
        appid="$(grep -oE '"appid"[[:space:]]*"[0-9]+"' "$mf" | grep -oE '[0-9]+' | head -1)"
        [[ -n "$appid" ]] && { printf '%s' "$appid"; return 0; }
    done
    printf '1238820'
}

# Path to BF3's Steam Proton prefix (steamapps/compatdata/<appid>), or empty.
vu_steam_prefix() {
    local bf3 steamapps
    bf3="$(vu_detect_bf3 2>/dev/null)"      || return 1
    steamapps="$(cd "$bf3/../.." 2>/dev/null && pwd)" || return 1
    printf '%s/compatdata/%s' "$steamapps" "$(vu_bf3_appid)"
}

# Repoint VU_PREFIX at BF3's Steam prefix when opted in. Idempotent — call at the
# top of install/play/server before VU_PREFIX is used.
vu_apply_prefix_choice() {
    local mode="${VU_STEAM_PREFIX:-$(vu_conf_get prefix 2>/dev/null || true)}"
    case "$mode" in
        /*) VU_PREFIX="$mode" ;;          # vu.conf prefix=/path: a prefix of the user's choice
        steam|1)
            local sp; sp="$(vu_steam_prefix 2>/dev/null || true)"
            if [[ -n "$sp" ]]; then
                VU_PREFIX="$sp"
                plog "Using BF3's Steam prefix: ${DIM}$VU_PREFIX${NC}"
            else
                pwarn "--steam-prefix set but BF3's Steam prefix not found; using VU's own prefix."
            fi
            ;;
    esac
}

vu_installed() { [[ -f "$VU_CLIENT_DIR/vu.com" || -f "$VU_CLIENT_DIR/vu.exe" ]]; }

# Is the NATIVE d3dcompiler_47 in the prefix? Wine's builtin stub lives in the
# same place, so presence alone is not proof — but winetricks records what it
# installed, and that log IS authoritative.
vu_has_d3dcompiler() {
    local log; log="$(vu_wineprefix)/winetricks.log"
    [[ -f "$log" ]] && grep -qx 'd3dcompiler_47' "$log"
}

# The VC++ 2015-2022 runtime (vcrun2022). vu.com / vu-core NULL-deref inside
# msvcp140 on startup without a complete matching runtime — a hard crash with
# no window, distinct from the blank-UI d3dcompiler failure. winetricks records
# it; that log is authoritative.
vu_has_vcrun() {
    local log; log="$(vu_wineprefix)/winetricks.log"
    [[ -f "$log" ]] && grep -qx 'vcrun2022' "$log"
}

# ── BF3 discovery ─────────────────────────────────────────────────────────────

# THE gamepath resolver - status, play, the launcher (its gamepath is written from this), activate and the server all
# ask here, so they can't disagree (they did: the drawer's launcher read only vu.conf and said "no BF3 gamepath" while
# status found BF3 in Steam). vu.conf's gamepath when it is a directory, else the usual install places - and a place
# found there is saved to vu.conf, so the next caller (and the user) sees one configured path.
vu_detect_bf3() {
    local configured; configured="$(vu_conf_get gamepath 2>/dev/null || true)"
    if [[ -n "$configured" && -d "$configured" ]]; then
        printf '%s' "$configured"; return 0
    fi

    local c
    for c in \
        "$HOME/Games/Battlefield 3" \
        "$HOME/.local/share/Steam/steamapps/common/Battlefield 3" \
        "/var/mnt/games/Battlefield 3" \
        "$HOME/Games/EABattlefield3/drive_c/Program Files (x86)/Origin Games/Battlefield 3"
    do
        [[ -f "$c/bf3.exe" ]] || continue
        vu_conf_set gamepath "$c"
        printf '%s' "$c"; return 0
    done
    return 1
}

# ── Status ────────────────────────────────────────────────────────────────────

# The two pieces VU's WebUI needs in the prefix: d3dcompiler_47 (else a blank WebUI) and the VC++ runtime (msvcp140).
_vu_status_webui_runtime() {
    local mark_ok="${GREEN}●${NC}" mark_no="${RED}○${NC}" mark_warn="${YELLOW}◐${NC}"
    if [[ ! -d "$(vu_wineprefix)" ]]; then
        echo -e "  d3dcompiler:   $mark_no prefix not created yet"
        echo -e "  vcrun2022:     $mark_no prefix not created yet"
    else
        if vu_has_d3dcompiler; then
            echo -e "  d3dcompiler:   $mark_ok native d3dcompiler_47 present"
        else
            echo -e "  d3dcompiler:   $mark_warn MISSING — WebUI will render blank"
            echo -e "                 ${DIM}powos mods vu d3dcompiler${NC}"
        fi
        if vu_has_vcrun; then
            echo -e "  vcrun2022:     $mark_ok VC++ 2015-2022 runtime present"
        else
            echo -e "  vcrun2022:     $mark_warn MISSING — launcher crashes on startup (msvcp140)"
            echo -e "                 ${DIM}powos mods vu d3dcompiler${NC}"
        fi
    fi
}

vu_status_cmd() {
    echo -e "${BOLD}Venice Unleashed${NC}"
    echo    "════════════════════════════════════════"

    local mark_ok="${GREEN}●${NC}" mark_no="${RED}○${NC}" mark_warn="${YELLOW}◐${NC}"

    # Client
    if vu_installed; then
        echo -e "  Client:        $mark_ok installed  ${DIM}$VU_CLIENT_DIR${NC}"
    else
        echo -e "  Client:        $mark_no not installed  ${DIM}(powos mods vu install)${NC}"
    fi

    # BF3 - through the launcher's own resolver; a path it had to find (no vu.conf gamepath yet) is flagged
    local saved bf3; saved="$(vu_conf_get gamepath 2>/dev/null || true)"; bf3="$(vu_detect_bf3 || true)"
    if [[ -n "$bf3" && "$bf3" != "$saved" ]]; then
        echo -e "  BF3 gamepath:  $mark_warn $bf3  ${DIM}(was not in vu.conf - found and saved now)${NC}"
    elif [[ -n "$bf3" ]]; then
        echo -e "  BF3 gamepath:  $mark_ok $bf3"
    else
        echo -e "  BF3 gamepath:  $mark_no not found  ${DIM}(powos mods vu install --gamepath DIR)${NC}"
    fi

    # Runtime
    if [[ -n "$(vu_proton)" ]]; then
        echo -e "  Runtime:       $mark_ok $(basename "$(vu_proton_dir)")"
    else
        echo -e "  Runtime:       $mark_no no GE-Proton  ${DIM}(powos mods modlist proton)${NC}"
    fi

    # The gotcha — both WebUI runtime pieces
    _vu_status_webui_runtime

    # Branch
    local branch; branch="$(vu_conf_get branch 2>/dev/null || true)"
    echo -e "  Branch:        ${branch:-prod}"

    # Server instance
    if [[ -f "$VU_INSTANCE_DIR/server.key" ]]; then
        echo -e "  Server key:    $mark_ok $VU_INSTANCE_DIR/server.key"
    else
        echo -e "  Server key:    ${DIM}absent (client-only install)${NC}"
    fi
    echo
}

# ── Install ───────────────────────────────────────────────────────────────────

# What identifies the current vu.zip (its ETag); empty when offline.
vu_zip_tag() {
    curl -fsSIL --max-time 10 "$VU_ZIP_URL" 2>/dev/null | tr -d '\r' | sed -n 's/^[Ee][Tt][Aa][Gg]: *//p' | tail -1
}

vu_fetch_client() {
    # VU updates itself, but only once it starts: a client a few months old can crash before that (the August build on
    # the phone, 12-23). So an existing client is replaced when VU's zip changed since the one it came from.
    local tag have p; tag="$(vu_zip_tag)"; have="$(cat "$VU_CLIENT_DIR/.powos-zip" 2>/dev/null || true)"
    if vu_installed; then
        if [[ -z "$tag" || "$tag" == "$have" || "$(vu_conf_get branch 2>/dev/null || true)" == dev ]]; then
            pok "VU client already present at $VU_CLIENT_DIR."   # dev: the zip is prod, VU fetches dev itself
            return 0
        fi
        for p in vu.exe vu.com; do
            pgrep -x "$p" >/dev/null 2>&1 && { pwarn "A newer VU client is out; close VU and run install again."; return 0; }
        done
        plog "The VU client is older than the current release."
    fi
    command -v unzip >/dev/null || { perr "unzip is required."; return 1; }

    mkdir -p "$VU_CLIENT_DIR"
    local tmp; tmp="$(mktemp -d)"
    plog "Downloading VU client…"
    if ! curl -fL -sS "$VU_ZIP_URL" -o "$tmp/vu.zip"; then
        perr "Download failed: $VU_ZIP_URL"; rm -rf "$tmp"; return 1
    fi
    plog "Extracting to $VU_CLIENT_DIR…"
    if ! unzip -tq "$tmp/vu.zip" >/dev/null || ! unzip -q -o "$tmp/vu.zip" -d "$VU_CLIENT_DIR"; then
        perr "Extraction failed."; rm -rf "$tmp"; return 1
    fi
    [[ -n "$tag" ]] && printf '%s\n' "$tag" > "$VU_CLIENT_DIR/.powos-zip"
    rm -rf "$tmp"
    vu_installed || { perr "vu.com/vu.exe missing after extract."; return 1; }
    pok "VU client extracted."
}

# Install the native d3dcompiler_47 into VU's prefix. Separate verb because
# a VU update or a prefix reset silently loses it and the symptom (blank UI)
# does not point at the cause.
vu_d3dcompiler_cmd() {
    local wine; wine="$(vu_wine || true)"
    [[ -z "$wine" ]] && {
        perr "No GE-Proton wine binary found."
        plog "Install it first: ${BOLD}powos mods modlist proton${NC}"
        return 1
    }
    command -v winetricks >/dev/null || {
        perr "winetricks not found on PATH."
        plog "Bazzite ships it; otherwise install winetricks and re-run."
        return 1
    }

    mkdir -p "$(vu_wineprefix)"

    # The WebUI needs BOTH: d3dcompiler_47 (shaders) and the full VC++ 2015-2022
    # runtime (vcrun2022). Skip whichever is already recorded so re-runs are cheap.
    local -a want=()
    vu_has_d3dcompiler || want+=( d3dcompiler_47 )
    vu_has_vcrun       || want+=( vcrun2022 )
    if [[ ${#want[@]} -eq 0 ]]; then
        pok "WebUI runtime already present (d3dcompiler_47 + vcrun2022)."
        return 0
    fi

    plog "Installing VU WebUI runtime into the prefix: ${want[*]} (may take a minute)…"
    if ! WINEPREFIX="$(vu_wineprefix)" WINE="$wine" WINESERVER="$(dirname "$wine")/wineserver" \
            winetricks -q "${want[@]}"; then
        perr "winetricks failed installing: ${want[*]}"
        plog "Without these VU's WebUI renders blank or crashes on startup — not optional."
        return 1
    fi
    pok "VU WebUI runtime installed (d3dcompiler_47 + vcrun2022)."
}

vu_install_cmd() {
    local gamepath="" branch="" prefix_choice=""
    while [[ $# -gt 0 ]]; do
        case "$1" in
            --gamepath)     gamepath="${2:-}"; shift 2 ;;
            --branch)       branch="${2:-}";   shift 2 ;;
            --steam-prefix) prefix_choice="steam"; shift ;;
            --own-prefix)   prefix_choice="own";   shift ;;
            -h|--help)      vu_help; return 0 ;;
            *) perr "Unknown option: $1"; return 1 ;;
        esac
    done

    if [[ -n "$gamepath" ]]; then
        [[ -d "$gamepath" ]] || { perr "No such directory: $gamepath"; return 1; }
        [[ -f "$gamepath/bf3.exe" ]] \
            || pwarn "$gamepath has no bf3.exe — VU will refuse to launch if this isn't the BF3 install."
        vu_conf_set gamepath "$gamepath"
    fi
    if [[ -n "$branch" ]]; then
        case "$branch" in
            prod|dev) vu_conf_set branch "$branch" ;;
            *) perr "--branch must be 'prod' or 'dev'."; return 1 ;;
        esac
    fi
    [[ -n "$prefix_choice" ]] && vu_conf_set prefix "$prefix_choice"

    # Honour the prefix choice BEFORE touching the prefix (d3dcompiler must land
    # in whichever prefix VU will actually launch in).
    vu_apply_prefix_choice

    vu_fetch_client || return 1

    # Runtime, then the DLL that everyone trips over.
    if [[ -z "$(vu_proton)" ]]; then
        if declare -f modlist_install_ge_proton >/dev/null; then
            modlist_install_ge_proton "${MODLIST_GE_PROTON_TAG:-latest}" \
                || pwarn "GE-Proton install failed — VU can't launch until it's present."
        else
            pwarn "No GE-Proton. Run: powos mods modlist proton"
        fi
    fi
    if ! vu_has_d3dcompiler || ! vu_has_vcrun; then
        vu_d3dcompiler_cmd || \
            pwarn "Continuing, but VU's WebUI will be blank or crash until the runtime lands."
    fi

    mkdir -p "$VU_INSTANCE_DIR"
    vu_write_wrapper
    vu_write_desktop

    pok "Venice Unleashed installed."
    echo
    plog "Next:"
    local n=1
    if [[ -z "$(vu_detect_bf3 || true)" ]]; then
        plog "  $((n++)). Point VU at your BF3 files:  ${BOLD}powos mods vu install --gamepath /path/to/bf3${NC}"
    fi
    plog "  $((n++)). Activate BF3 with your EA account:  ${BOLD}powos mods vu activate${NC}"
    plog "  $((n++)). Play:  ${BOLD}powos mods vu play${NC}   ${DIM}(or the KDE menu entry)${NC}"
}

# ── Launcher ──────────────────────────────────────────────────────────────────

vu_write_wrapper() {
    mkdir -p "$(dirname "$VU_WRAPPER")"
    cat > "$VU_WRAPPER" <<EOF
#!/bin/bash
# powos: Venice Unleashed launcher — runs vu.exe under Proton (no Bottles).
set -uo pipefail
VU_CLIENT_DIR="${VU_CLIENT_DIR}"
VU_PREFIX="${VU_PREFIX}"
VU_CONF="${VU_CONF}"
GAMEPATH="$(vu_detect_bf3 || true)"
PROTON="$(vu_play_proton || true)"
TEXTFIELD="${VU_TEXTFIELD_PY}"
EOF
    cat >> "$VU_WRAPPER" <<'EOF'
if [[ ! -x "$PROTON" ]]; then
    echo "venice-unleashed: no Proton found. Run: powos mods modlist proton" >&2
    exit 1
fi

conf_get() { [[ -f "$VU_CONF" ]] && sed -n "s/^$1=//p" "$VU_CONF" | head -1; }
BRANCH="$(conf_get branch)"

if [[ -z "$GAMEPATH" || ! -d "$GAMEPATH" ]]; then
    echo "venice-unleashed: Battlefield 3 not found - install it in Steam, or: powos mods vu install --gamepath DIR" >&2
    exit 1
fi

args=( -gamepath "$GAMEPATH" )
if [[ "$BRANCH" == "dev" ]]; then
    args+=( -env dev -updateBranch dev )
fi
# Always capture the client console to a file. `proton run` sends the game's stdio to
# /dev/null (uncapturable), but VU's own -debuglog writes a timestamped log to
# %LOCALAPPDATA%/VeniceUnleashed/ — the only way to read client [VeniceEXT]/[WebUI]/
# Lua logs. Read the latest with `powos mods vu logs`.
args+=( -debuglog )

# On a PowOS phone a tap on one of VU's text fields opens the keyboard: vu-textfield.py asks VU's interface through its
# debug port. That port listens on every address, so only where powos-start.sh has locked it to PowOS (/run/powos-ports).
if [[ -d /run/powos-app ]]; then
    # Proton names the window steam_app_<id>, which is how PowOS knows a game (full screen, its controls, 120 Hz); 0: not
    # one of Steam's, so nothing of Steam's own BF3 entry applies.
    export SteamAppId="${SteamAppId:-0}" SteamGameId="${SteamGameId:-0}"
    # The on-screen controls are a Steam Deck controller, which only Steam translates for games: powos-padd makes an Xbox
    # pad while this process (Proton, after exec) runs, and VU is not shown the Deck one.
    echo "$$" > /run/powos-app/pad-xbox 2>/dev/null
    export SDL_GAMECONTROLLER_IGNORE_DEVICES="0x28de/0x12f0" SDL_JOYSTICK_HIDAPI_STEAMDECK=0
    # HACK: each run left a winedevice.exe behind (Wine's gamepad and USB threads don't notice that its server is gone,
    # and poll on at ~5 % of a core for hours; 18 of them on 12-23 took the phone's memory with them). They ignore TERM.
    # Once this run (this process, Proton after exec) and the prefix's wineserver are gone, what is left of the prefix
    # is ended. Real fix: Wine's winebus ends its threads when the server connection closes.
    vu_prefix_pids() { # <comm regex>: this user's processes of this prefix by that name
        local d
        for d in /proc/[0-9]*; do
            [[ -O "$d" && "$(cat "$d/comm" 2>/dev/null)" =~ ^($1)$ ]] || continue
            tr '\0' '\n' 2>/dev/null < "$d/environ" | grep -qE "^WINEPREFIX=$VU_PREFIX/pfx/?$" && echo "${d##*/}"
        done
    }
    (
        while kill -0 "$$" 2>/dev/null || [[ -n "$(vu_prefix_pids 'wineserver.*')" ]]; do sleep "${VU_SWEEP_S:-3}"; done
        for sig in TERM KILL; do
            # A new run has a server again: its processes are its own.
            [[ -n "$(vu_prefix_pids 'wineserver.*')" ]] && break
            for p in $(vu_prefix_pids 'winedevice\.exe|vu\.exe'); do kill -"$sig" "$p" 2>/dev/null; done
            sleep "${VU_SWEEP_S:-3}"
        done
    ) >/dev/null 2>&1 </dev/null &
fi
if [[ -d /run/powos-app && -f "$TEXTFIELD" ]] && grep -qw 8884 /run/powos-ports 2>/dev/null; then
    args+=( -dwebui )
    python3 "$TEXTFIELD" >/dev/null 2>&1 </dev/null &
fi

mkdir -p "$VU_PREFIX"
export STEAM_COMPAT_DATA_PATH="$VU_PREFIX"
export STEAM_COMPAT_CLIENT_INSTALL_PATH="${STEAM_COMPAT_CLIENT_INSTALL_PATH:-$HOME/.steam/steam}"

# The GUI build. vu.com is the console-subsystem variant; the client is meant to run as
# vu.exe. (The dedicated server still uses vu.com on purpose -- it runs headless and its
# console output is what gets captured to logs/server.log.)
exec "$PROTON" run "$VU_CLIENT_DIR/vu.exe" "${args[@]}" "$@"
EOF
    chmod +x "$VU_WRAPPER"
    case ":$PATH:" in
        *:"$(dirname "$VU_WRAPPER")":*) : ;;
        *) pwarn "  Add $(dirname "$VU_WRAPPER") to PATH to run 'venice-unleashed' directly." ;;
    esac
}

# VU ships no icon file, but vu.exe carries the VU logo as an embedded PE icon
# resource. Extract it (needs icoutils: wrestool + icotool) and install it into
# the hicolor theme as 'venice-unleashed' so the menu entry shows the logo
# instead of a generic controller. Idempotent; silently returns non-zero if the
# tools or the exe are absent, in which case the caller keeps the generic icon.
VU_ICON_NAME="${VU_ICON_NAME:-venice-unleashed}"
vu_icon_theme_dir() { printf '%s/icons/hicolor' "${XDG_DATA_HOME:-$HOME/.local/share}"; }

vu_install_icon() {
    local base; base="$(vu_icon_theme_dir)"
    [[ -f "$base/128x128/apps/$VU_ICON_NAME.png" ]] && return 0   # already done
    local exe="$VU_CLIENT_DIR/vu.exe"
    [[ -f "$exe" ]] || return 1
    command -v wrestool >/dev/null && command -v icotool >/dev/null || return 1

    local tmp; tmp="$(mktemp -d)" || return 1
    if ! wrestool -x -t 14 -o "$tmp/vu.ico" "$exe" 2>/dev/null || [[ ! -s "$tmp/vu.ico" ]]; then
        rm -rf "$tmp"; return 1
    fi
    ( cd "$tmp" && icotool -x vu.ico ) 2>/dev/null || { rm -rf "$tmp"; return 1; }

    local installed=0 png w
    for png in "$tmp"/*.png; do
        [[ -f "$png" ]] || continue
        # icotool names files <base>_<idx>_<w>x<h>x<depth>.png — derive the size.
        w="$(printf '%s' "$png" | sed -n 's/.*_\([0-9]\+\)x[0-9]\+x[0-9]\+\.png$/\1/p')"
        [[ -n "$w" ]] || continue
        mkdir -p "$base/${w}x${w}/apps"
        cp "$png" "$base/${w}x${w}/apps/$VU_ICON_NAME.png" && installed=1
    done
    rm -rf "$tmp"
    [[ $installed -eq 1 ]] || return 1

    gtk-update-icon-cache -f -t "$base" 2>/dev/null || touch "$base" 2>/dev/null
    return 0
}

# On KDE/KWin, a Proton app's window carries the GENERIC WM_CLASS "steam_proton",
# so the Task Manager can't map the running window back to this .desktop and
# draws a blank taskbar icon. A KWin rule matched on VU's window TITLE (so it
# only ever touches VU, never other Proton apps that share the class) forces the
# window to associate with the venice-unleashed desktop file — giving the running
# window the VU logo. Idempotent; KDE-only (no-op without kwriteconfig6).
vu_install_kwin_rule() {
    command -v kwriteconfig6 >/dev/null || return 1
    local rc="${XDG_CONFIG_HOME:-$HOME/.config}/kwinrulesrc"
    grep -q "^desktopfile=$VU_ICON_NAME\$" "$rc" 2>/dev/null && return 0   # already present
    local uuid
    uuid="$(cat /proc/sys/kernel/random/uuid 2>/dev/null)" || uuid="$(uuidgen 2>/dev/null)" || return 1
    local cur newlist
    cur="$(kreadconfig6 --file kwinrulesrc --group General --key rules 2>/dev/null)"
    [[ -n "$cur" ]] && newlist="$cur,$uuid" || newlist="$uuid"
    kwriteconfig6 --file kwinrulesrc --group General --key rules "$newlist"
    kwriteconfig6 --file kwinrulesrc --group "$uuid" --key Description "Venice Unleashed taskbar icon (PowOS)"
    kwriteconfig6 --file kwinrulesrc --group "$uuid" --key wmclass "steam_proton"
    kwriteconfig6 --file kwinrulesrc --group "$uuid" --key wmclassmatch 1
    kwriteconfig6 --file kwinrulesrc --group "$uuid" --key title 'Venice Unleashed|vu\.com'
    kwriteconfig6 --file kwinrulesrc --group "$uuid" --key titlematch 3
    kwriteconfig6 --file kwinrulesrc --group "$uuid" --key desktopfile "$VU_ICON_NAME"
    kwriteconfig6 --file kwinrulesrc --group "$uuid" --key desktopfilerule 2
    qdbus org.kde.KWin /KWin reconfigure 2>/dev/null \
        || dbus-send --type=method_call --dest=org.kde.KWin /KWin org.kde.KWin.reconfigure 2>/dev/null \
        || true
    return 0
}

vu_write_desktop() {
    mkdir -p "$(dirname "$VU_DESKTOP")"
    local icon="applications-games"
    vu_install_icon && icon="$VU_ICON_NAME"
    # On a PowOS phone the launcher names the window (SteamGameId=0): PowOS finds it by this and gives it its own task.
    local wmclass=""
    [[ -d "$VU_APP_RUN" ]] && wmclass=$'\nStartupWMClass=steam_app_0'
    cat > "$VU_DESKTOP" <<EOF
[Desktop Entry]
Type=Application
Name=Venice Unleashed
Comment=Battlefield 3 community client and modding framework
Exec=powos mods vu play
Icon=$icon
Terminal=false
Categories=Game;ActionGame;
Keywords=battlefield;bf3;vu;venice;${wmclass}
EOF
    update-desktop-database "$(dirname "$VU_DESKTOP")" 2>/dev/null || true
    # KDE: the running window shares the generic steam_proton class — give it the
    # VU icon via a title-matched KWin rule (only when we actually installed one).
    if [[ "$icon" == "$VU_ICON_NAME" ]]; then vu_install_kwin_rule || true; fi
}

# ── Activate / play ───────────────────────────────────────────────────────────

# Activation goes through Proton's own wine under a PTY, never `proton run`:
#   • `proton run vu.com` starts it with CREATE_NEW_CONSOLE; vu.com's
#     \Device\ConDrv\Server open fails (c00000cb) and it exits 0 having done
#     nothing (measured 12-09, GE-Proton 11-14 under FEX). `proton run vu.exe`
#     hangs with no output.
#   • Raw wine + `script` (as the dedicated server does) renders vu.com's console
#     inline, so the user sees VU's real lines ("Failed to activate game. ...").
#   • vu.com returns 0 whatever happened, so the exit status comes from its text.
# Routes (docs.veniceunleashed.net/general/args):
#   -activate -lsx -wait         the running, signed-in EA app (default; works)
#   -activate -o_mail E -o_pass P   legacy Origin login (EA answers "internal
#                                   error" since 2025, VU issue #327)
#   -activate -ea_token T        headless
VU_LSX_PORT="${VU_LSX_PORT:-3216}"              # the EA app's LSX socket (Origin's port); 0 = don't check
VU_EA_WAIT="${VU_EA_WAIT:-120}"                 # seconds to wait for the EA app to answer
VU_ACTIVATE_TIMEOUT="${VU_ACTIVATE_TIMEOUT:-300}"
VU_ACTIVATE_LOG="${VU_ACTIVATE_LOG:-$VU_ROOT/logs/activate.log}"

# Windows Z: path for a Unix path (VU wants backslashes in -gamepath here).
vu_zpath() { local p="$1"; printf 'Z:%s' "${p//\//\\}"; }

# The env block that makes GE-Proton's bare wine run in prefix $1.
_vu_wine_env() {
    local pfx="$1" pdir; pdir="$(vu_proton_dir)"
    printf 'export WINEPREFIX=%q\n' "$pfx"
    printf 'export WINELOADER=%q\n' "$pdir/files/bin/wine"
    printf 'export WINESERVER=%q\n' "$pdir/files/bin/wineserver"
    printf 'export LD_LIBRARY_PATH=%q"${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"\n' "$pdir/files/lib64:$pdir/files/lib"
    printf 'export WINEDEBUG="${WINEDEBUG:--all}"\nexport WINEFSYNC=1\n'
}

# EADesktop.exe inside prefix $1 ("EA Desktop/<ver>/EA Desktop/EADesktop.exe"), newest version.
# compatibility32/ holds an 89 KB stub of the same name that starts nothing.
vu_ea_exe() {
    find "$1/drive_c" -maxdepth 7 -type f -name EADesktop.exe -path '*EA Desktop*' \
        ! -path '*/compatibility32/*' 2>/dev/null | sort -V | tail -1
}
vu_ea_running() { pgrep -f 'EADesktop\.exe' >/dev/null 2>&1; }
vu_lsx_up() {
    [[ "$VU_LSX_PORT" == 0 ]] && return 0
    (exec 3<>"/dev/tcp/127.0.0.1/$VU_LSX_PORT") 2>/dev/null
}

# Start the EA app in prefix $1 unless it already runs, then wait for its LSX socket.
# Never touches Steam. Returns 1 (with the reason said plainly) when it can't be reached.
vu_ea_ensure() {
    local pfx="$1" exe launcher i
    if ! vu_ea_running; then
        exe="$(vu_ea_exe "$pfx")"
        [[ -n "$exe" ]] || {
            perr "The EA app is not installed in BF3's Steam prefix ($pfx)."
            plog "  Start Battlefield 3 once from Steam (it installs the EA app), sign in, then re-run."
            return 1
        }
        [[ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ]] || pwarn "No DISPLAY: the EA app needs a desktop session to show its sign-in."
        launcher="$VU_ROOT/.powos-eaapp-launch.sh"
        mkdir -p "$VU_ROOT/logs"
        { echo '#!/bin/bash'; _vu_wine_env "$pfx"; printf 'exec "$WINELOADER" %q\n' "$exe"; } > "$launcher"
        chmod +x "$launcher"
        plog "Starting the EA app in BF3's Steam prefix…"
        if command -v setsid >/dev/null; then setsid "$launcher" >"$VU_ROOT/logs/eaapp.log" 2>&1 < /dev/null &
        else nohup "$launcher" >"$VU_ROOT/logs/eaapp.log" 2>&1 < /dev/null & fi
    fi
    plog "Waiting for the EA app (LSX on 127.0.0.1:$VU_LSX_PORT, up to ${VU_EA_WAIT}s)…"
    for (( i = 0; i < VU_EA_WAIT; i += 2 )); do
        vu_lsx_up && { pok "EA app is up."; return 0; }
        sleep 2
    done
    perr "The EA app is not answering after ${VU_EA_WAIT}s - it most likely needs a sign-in."
    plog "  Open the EA app window, sign in with the account that owns BF3, then re-run: powos mods vu activate"
    return 1
}

# Run vu.com $2.. in prefix $1 under wine + a PTY; echo VU's lines live, judge the result from the text.
# Secrets come in by env (VU_ACT_PASS / VU_ACT_TOKEN) so they never sit in a file, a log or powos's argv.
vu_activate_run() {
    local pfx="$1"; shift
    local wine; wine="$(vu_wine)"
    [[ -n "$wine" ]] || { perr "No GE-Proton wine. Run: powos mods modlist proton"; return 1; }
    command -v script >/dev/null || { perr "'script' (util-linux) is required to show VU's output."; return 1; }
    local launcher rc out
    launcher="$(mktemp "${TMPDIR:-/tmp}/vu-activate.XXXXXX")" || return 1
    {
        echo '#!/bin/bash'
        _vu_wine_env "$pfx"
        echo 'unset DISPLAY WAYLAND_DISPLAY     # terminal console backend: renders into the PTY'
        echo 'stty cols 1000 2>/dev/null || true'
        printf 'args=('; printf ' %q' "$@"; echo ' )'
        echo '[[ -n "${VU_ACT_PASS:-}" ]] && args+=( -o_pass "$VU_ACT_PASS" )'
        echo '[[ -n "${VU_ACT_TOKEN:-}" ]] && args+=( -ea_token "$VU_ACT_TOKEN" )'
        echo 'unset VU_ACT_PASS VU_ACT_TOKEN'
        printf 'exec "$WINELOADER" %q "${args[@]}"\n' "$VU_CLIENT_DIR/vu.com"
    } > "$launcher"
    chmod 700 "$launcher"
    mkdir -p "$(dirname "$VU_ACTIVATE_LOG")"
    local -a to=(); command -v timeout >/dev/null && to=( timeout "$VU_ACTIVATE_TIMEOUT" )
    SHELL=/bin/bash ${to[@]+"${to[@]}"} script -qfec "$launcher" "$VU_ACTIVATE_LOG"; rc=$?
    rm -f "$launcher"
    out="$(tr -d '\r' < "$VU_ACTIVATE_LOG" 2>/dev/null | sed -e "s/"$'\033'"\[[0-9;?]*[A-Za-z]//g")"
    vu_activate_verdict "$rc" "$out"
}

# 0 = VU said it activated; 1 = it said it failed (or said nothing / timed out). Explains which.
vu_activate_verdict() {
    local rc="$1" out="$2"
    if [[ "$rc" == 124 ]]; then
        perr "VU gave no answer within ${VU_ACTIVATE_TIMEOUT}s."
        [[ "$VU_ACT_MODE" == lsx ]] && plog "  The EA app is probably waiting for a sign-in: sign in there, then re-run."
        return 1
    fi
    if grep -qiE 'fail|error|could not|unable|invalid|unavailable|denied' <<<"$out"; then
        perr "Activation failed - VU's message is above (log: $VU_ACTIVATE_LOG)."
        if [[ "$VU_ACT_MODE" == lsx ]] && grep -qiE 'lsx|origin|ea app|ea desktop|sign|log ?in|ownership' <<<"$out"; then
            plog "  Check the EA app is signed in with the account that owns BF3, then re-run."
        elif grep -qiE 'internal error|service is probably unavailable' <<<"$out"; then
            plog "  EA's legacy e-mail login is broken (VU issue #327). Use the EA app: powos mods vu activate --lsx"
        fi
        return 1
    fi
    if grep -qiE 'activated|success' <<<"$out"; then
        pok "BF3 is activated for Venice Unleashed."; return 0
    fi
    perr "VU printed no activation result (log: $VU_ACTIVATE_LOG)."
    return 1
}

_vu_activate_usage() {
    cat <<EOF
usage: powos mods vu activate [--lsx | --email E --password-stdin | --token T]
  --lsx (default)   use the EA app in BF3's Steam prefix: started if not running,
                    waited for, then vu.com -activate -lsx -wait. Sign in there first.
  --email E --password-stdin
                    legacy Origin login; the password is read from stdin, never argv.
                    (EA currently answers it with "internal error" - VU issue #327.)
  --token T         headless: -activate -ea_token T
VU's own output is shown and kept in $VU_ACTIVATE_LOG; the exit status follows it.
EOF
}

# Parses activate's options into the caller's locals (mode, email, pwstdin, VU_ACT_TOKEN). 2 = --help shown.
_vu_activate_parse() {
    while [[ $# -gt 0 ]]; do
        case "$1" in
            --lsx) mode=lsx; shift ;;
            --email) email="${2:-}"; mode=email; shift 2 || shift ;;
            --password-stdin) pwstdin=1; shift ;;
            --password|--pass) perr "Passwords are never taken as arguments. Pipe it: --password-stdin"; return 1 ;;
            --token) VU_ACT_TOKEN="${2:-}"; mode=token; shift 2 || shift ;;
            -h|--help) _vu_activate_usage; return 2 ;;
            *) perr "Unknown option: $1"; _vu_activate_usage >&2; return 1 ;;
        esac
    done
}

vu_activate_cmd() {
    local mode=lsx email="" pwstdin=0 rc
    local -x VU_ACT_PASS="" VU_ACT_TOKEN="" VU_ACT_MODE=""
    _vu_activate_parse "$@"; rc=$?
    [[ $rc -eq 2 ]] && return 0
    [[ $rc -eq 0 ]] || return 1
    VU_ACT_MODE="$mode"
    vu_installed || { perr "VU not installed. Run: powos mods vu install"; return 1; }
    local bf3; bf3="$(vu_detect_bf3 || true)"
    [[ -n "$bf3" ]] || { perr "No BF3 gamepath configured."; plog "  powos mods vu install --gamepath /path/to/bf3"; return 1; }
    local -a args=( -gamepath "$(vu_zpath "$bf3")" -activate )
    case "$mode" in
        lsx)   vu_activate_lsx "${args[@]}" ;;
        email) vu_activate_email "$email" "$pwstdin" "${args[@]}" ;;
        token) vu_activate_token "${args[@]}" ;;
    esac
}

vu_activate_token() {
    [[ -n "$VU_ACT_TOKEN" ]] || { perr "--token needs a value."; return 1; }
    vu_apply_prefix_choice
    plog "Activating BF3 with the supplied EA token…"
    vu_activate_run "$(vu_wineprefix)" "$@"
}

vu_activate_lsx() {
    local sp; sp="$(vu_conf_get prefix 2>/dev/null || true)"
    [[ "$sp" == /* ]] || sp="$(vu_steam_prefix 2>/dev/null || true)"    # the licence belongs to the prefix VU runs in
    [[ -n "$sp" && -d "$sp/pfx" ]] || {
        perr "BF3's Steam prefix was not found${sp:+ ($sp/pfx)}. Start Battlefield 3 once from Steam, then re-run."
        return 1
    }
    [[ -n "$(vu_wine)" ]] || { perr "No GE-Proton wine. Run: powos mods modlist proton"; return 1; }
    vu_ea_ensure "$sp/pfx" || return 1
    plog "Activating BF3 via the EA app (-lsx)…"
    vu_activate_run "$sp/pfx" "$@" -lsx -wait
}

vu_activate_email() {
    local email="$1" pwstdin="$2"; shift 2
    [[ -n "$email" ]] || { perr "--email needs a value."; return 1; }
    [[ "$pwstdin" == 1 ]] || { perr "--email needs --password-stdin (the password is read from stdin)."; return 1; }
    if [[ -t 0 ]]; then
        read -rs -p "EA password for $email: " VU_ACT_PASS </dev/tty; echo >&2
    else
        IFS= read -r VU_ACT_PASS || [[ -n "$VU_ACT_PASS" ]]
    fi
    [[ -n "$VU_ACT_PASS" ]] || { perr "No password on stdin."; return 1; }
    vu_apply_prefix_choice
    plog "Activating BF3 with the EA account ${email}…"
    vu_activate_run "$(vu_wineprefix)" "$@" -o_mail "$email"
}

# A missing or stale WAYLAND_DISPLAY (agent shells, ssh, a socket name from an
# older login: kwin's socket is wayland-0 one boot and wayland-1 the next) leaves
# vu.exe single-threaded at 0% CPU forever with no window and no error, which
# looks exactly like the BF3 license stall. Take the live session's values.
vu_fix_display_env() {
    export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
    [[ -n "${WAYLAND_DISPLAY:-}" && -S "$XDG_RUNTIME_DIR/$WAYLAND_DISPLAY" ]] && return 0
    local pp v
    pp="$(pgrep -x plasmashell | head -1)"
    if [[ -n "$pp" && -r "/proc/$pp/environ" ]]; then
        for v in WAYLAND_DISPLAY DISPLAY XAUTHORITY DBUS_SESSION_BUS_ADDRESS; do
            local val; val="$(tr '\0' '\n' <"/proc/$pp/environ" | sed -n "s/^$v=//p" | head -1)"
            [[ -n "$val" ]] && export "$v=$val"
        done
    fi
    if [[ -n "${WAYLAND_DISPLAY:-}" && -S "$XDG_RUNTIME_DIR/$WAYLAND_DISPLAY" ]]; then
        export XDG_SESSION_TYPE=wayland
        plog "Using the desktop session's display (WAYLAND_DISPLAY=$WAYLAND_DISPLAY)."
    else
        pwarn "No live Wayland socket found: the VU window has nowhere to open."
    fi
}

vu_play_cmd() {
    vu_installed || { perr "VU not installed. Run: powos mods vu install"; return 1; }
    vu_apply_prefix_choice
    vu_write_wrapper   # rewrite so the launcher carries the current prefix choice and resolved gamepath
    vu_fix_display_env
    if ! vu_has_d3dcompiler || ! vu_has_vcrun; then
        vu_has_d3dcompiler || pwarn "Native d3dcompiler_47 is missing — expect a blank WebUI."
        vu_has_vcrun       || pwarn "VC++ 2015-2022 runtime (vcrun2022) is missing — launcher will crash on startup."
        pwarn "Fix: ${BOLD}powos mods vu d3dcompiler${NC}"
    fi
    exec "$VU_WRAPPER" "$@"
}

vu_branch_cmd() {
    local branch="${1:-}"
    if [[ -z "$branch" ]]; then
        local cur; cur="$(vu_conf_get branch 2>/dev/null || true)"
        echo "${cur:-prod}"
        return 0
    fi
    case "$branch" in
        prod|dev) ;;
        *) perr "Branch must be 'prod' or 'dev'."; return 1 ;;
    esac
    vu_conf_set branch "$branch"
    pok "VU branch set to '$branch'."
}

# ── Dedicated server ──────────────────────────────────────────────────────────

vu_server_help() {
    cat <<EOF
${BOLD}powos mods vu server${NC} — VU dedicated server

  powos mods vu server init           Create the instance dir + scaffold config
  powos mods vu server start [args]   Run the dedicated server (headless)
  powos mods vu server status         Instance dir, key, config, port reachability

Mods for the server: ${BOLD}powos mods vu mod${NC} (install/list/enable/…).

The instance directory (${VU_INSTANCE_DIR}) holds server.key, config and mods.
Get server.key from your VU account, drop it in that directory. 'init' also
writes ${BOLD}Admin/Startup.txt${NC} (server name + RCON password) and
${BOLD}Admin/MapList.txt${NC} (map rotation) — edit those to taste; they are
never overwritten once they exist.

'start' runs with ${BOLD}-server -dedicated -headless${NC} so no window is
created (the docs' default '-dedicated' alone still opens a server GUI window).

Ports to forward:
  7948/udp   Monitored Harmony networking
  25200/udp  Frostbite networking
  47200/tcp  RCON

Useful passthrough args: -high60 | -high120 (tick rate),
-maxPlayers N, -unlisted, -listen host:port, -highResTerrain.
EOF
}

vu_server_status() {
    echo -e "${BOLD}VU dedicated server${NC}"
    echo    "════════════════════════════════════════"
    echo -e "  Instance:  $VU_INSTANCE_DIR"
    if [[ -f "$VU_INSTANCE_DIR/server.key" ]]; then
        echo -e "  server.key ${GREEN}●${NC} present"
    else
        echo -e "  server.key ${RED}○${NC} MISSING — the server will not start"
        echo -e "             ${DIM}get it from your VU account page${NC}"
    fi
    local bf3; bf3="$(vu_detect_bf3 || true)"
    echo -e "  gamepath:  ${bf3:-${RED}not configured${NC}}"
    if [[ -f "$VU_INSTANCE_DIR/Admin/Startup.txt" && -f "$VU_INSTANCE_DIR/Admin/MapList.txt" ]]; then
        local maps; maps="$(grep -cvE '^\s*$' "$VU_INSTANCE_DIR/Admin/MapList.txt" 2>/dev/null)"
        echo -e "  config:    ${GREEN}●${NC} Startup.txt + MapList.txt (${maps:-0} maps)"
    else
        echo -e "  config:    ${YELLOW}○${NC} missing — run ${BOLD}powos mods vu server init${NC}"
    fi
    echo
    echo -e "  ${DIM}Ports: 7948/udp harmony · 25200/udp frostbite · 47200/tcp rcon${NC}"
    echo
}

vu_server_init() {
    local admin="$VU_INSTANCE_DIR/Admin"
    mkdir -p "$admin/Mods" "$VU_INSTANCE_DIR/logs" || return 1
    pok "Instance directory ready: $VU_INSTANCE_DIR"

    # The server won't host a real match without its Admin config: MapList.txt
    # (map rotation), Startup.txt (server name + RCON password + vars), and an
    # (optionally empty) ModList.txt. Scaffold sane defaults, but NEVER clobber
    # files the user has already edited.
    if [[ ! -f "$admin/Startup.txt" ]]; then
        local rcon
        rcon="$(openssl rand -hex 8 2>/dev/null || tr -dc 'a-f0-9' </dev/urandom 2>/dev/null | head -c 16)"
        [[ -n "$rcon" ]] || rcon="changeme-$$"
        cat > "$admin/Startup.txt" <<EOF
vars.serverName "PowOS Venice Unleashed"
vars.maxPlayers 64
vars.friendlyFire false
vars.autoBalance true
vars.roundStartPlayerCount 1
vars.roundRestartPlayerCount 1
admin.password "$rcon"
EOF
        pok "Wrote Admin/Startup.txt  ${DIM}(RCON/admin password: $rcon)${NC}"
    fi
    if [[ ! -f "$admin/MapList.txt" ]]; then
        cat > "$admin/MapList.txt" <<'EOF'
MP_001 ConquestLarge0 2
MP_003 ConquestLarge0 2
MP_007 ConquestLarge0 2
MP_011 ConquestLarge0 2
MP_012 ConquestLarge0 2
MP_013 ConquestLarge0 2
MP_017 ConquestLarge0 2
MP_018 ConquestLarge0 2
MP_Subway ConquestLarge0 2
EOF
        pok "Wrote Admin/MapList.txt  ${DIM}(base-game Conquest Large rotation)${NC}"
    fi
    [[ -f "$admin/ModList.txt" ]] || : > "$admin/ModList.txt"

    if [[ ! -f "$VU_INSTANCE_DIR/server.key" ]]; then
        plog "Now drop your ${BOLD}server.key${NC} into $VU_INSTANCE_DIR."
        plog "  ${DIM}It comes from your Venice Unleashed account page.${NC}"
    fi
    plog "Tune ${BOLD}Admin/Startup.txt${NC} / ${BOLD}Admin/MapList.txt${NC}, then:"
    plog "  ${BOLD}powos mods vu server start${NC}   ${DIM}(runs headless — no window)${NC}"
    plog "Forward 7948/udp, 25200/udp, 47200/tcp."
}

# Generate the raw-wine server launcher. Why raw wine + a PTY instead of
# `proton run`:
#   • `proton run` force-redirects the game's stdio to /dev/null — VU's console
#     (VeniceEXT logs, Lua errors) is then uncapturable.
#   • Raw GE-Proton wine inherits our stdio. And when DISPLAY is unset, wine uses
#     its TERMINAL console backend and writes to whatever fd 1 is — but only a
#     PTY makes it render inline; a plain file/pipe makes it spawn a GUI console
#     window. So `vu_server_start` runs this under `script` (a PTY recorder).
#   • Z:/ forward-slash paths: sh arg-parsing strips backslashes, so Z:\a\b
#     arrives as Zab. Z: maps to / in the prefix, and wine accepts forward slashes.
vu_write_server_launcher() {
    local wine pdir bf3 launcher branch bargs
    pdir="$(vu_proton_dir)"; wine="$(vu_wine)"; bf3="$(vu_detect_bf3)"
    launcher="$VU_INSTANCE_DIR/.powos-server-launch.sh"
    # Honour the configured branch — dev VU (and dev-branch mods like MapEditor /
    # NoHavok) need -env dev; -updateBranch dev pulls the dev binaries on launch.
    branch="$(vu_conf_get branch 2>/dev/null || true)"
    bargs=""; [[ "$branch" == "dev" ]] && bargs=" -env dev -updateBranch dev"
    cat > "$launcher" <<EOF
#!/bin/bash
# Generated by PowOS ($(date '+%F %T')). Do not edit — regenerated each start.
export WINEPREFIX="$(vu_wineprefix)"
export WINELOADER="$wine"
export WINESERVER="$pdir/files/bin/wineserver"
export LD_LIBRARY_PATH="$pdir/files/lib64:$pdir/files/lib\${LD_LIBRARY_PATH:+:\$LD_LIBRARY_PATH}"
export WINEDEBUG="\${WINEDEBUG:--all}"
export WINEFSYNC=1
# No display → wine's terminal console backend (renders into our PTY, no window).
unset DISPLAY WAYLAND_DISPLAY
# Wide console so captured log lines don't wrap at 80 columns.
stty cols 1000 2>/dev/null || true
exec "$wine" "$VU_CLIENT_DIR/vu.com" \\
  -gamepath "Z:$bf3" \\
  -serverInstancePath "Z:$VU_INSTANCE_DIR" \\
  -server -dedicated -headless$bargs "\$@"
EOF
    chmod +x "$launcher"
    printf '%s' "$launcher"
}

vu_server_start() {
    vu_installed || { perr "VU not installed. Run: powos mods vu install"; return 1; }
    vu_apply_prefix_choice
    [[ -n "$(vu_wine)" ]] || { perr "No GE-Proton wine. Run: powos mods modlist proton"; return 1; }
    local bf3; bf3="$(vu_detect_bf3 || true)"
    [[ -z "$bf3" ]] && { perr "No BF3 gamepath. Run: powos mods vu install --gamepath DIR"; return 1; }
    [[ -f "$VU_INSTANCE_DIR/server.key" ]] || {
        perr "No server.key in $VU_INSTANCE_DIR."
        plog "Run ${BOLD}powos mods vu server init${NC} for the steps."
        return 1
    }
    command -v script >/dev/null || { perr "'script' (util-linux) is required to capture the server console."; return 1; }

    local launcher; launcher="$(vu_write_server_launcher)"
    mkdir -p "$(dirname "$VU_SERVER_LOG")"
    plog "Starting VU dedicated server ${DIM}(raw-wine · headless · console captured)${NC}…"
    plog "  instance: $VU_INSTANCE_DIR"
    plog "  log:      $VU_SERVER_LOG   ${DIM}(watch live: tail -f, or open in Konsole)${NC}"
    # `script` records the PTY session to VU_SERVER_LOG (overwriting last run).
    exec script -qefc "$launcher" "$VU_SERVER_LOG"
}

vu_server_cmd() {
    local sub="${1:-help}"; shift || true
    case "$sub" in
        init)    vu_server_init ;;
        start)   vu_server_start "$@" ;;
        status)  vu_server_status ;;
        help|-h|--help) vu_server_help ;;
        *) perr "Unknown server verb: $sub"; vu_server_help; return 1 ;;
    esac
}

# ── Server mods (Admin/Mods + ModList.txt) ────────────────────────────────────
#
# A VU mod is just a folder under <instance>/Admin/Mods/ that contains a
# mod.json. VU won't LOAD it until the folder name is listed in
# <instance>/Admin/ModList.txt. So "installing" a mod is two deterministic
# steps: place the folder, then (optionally) add its name to the list.
#
# The identification rule is exact, not heuristic: a directory is a VU mod iff
# it holds a mod.json with a Name. A repo "ships multiple mods" when several
# mod.json files sit in different subfolders — we surface ALL of them and make
# YOU choose. We never silently install every mod in a repo.

# Read the mod Name out of a mod.json (VU uses "Name"; tolerate lowercase).
vu_modjson_name() {
    python3 -c '
import json, sys
try:
    d = json.load(open(sys.argv[1]))
    print((d.get("Name") or d.get("name") or "").strip())
except Exception:
    pass' "$1" 2>/dev/null
}

# Emit "<name>\t<abs mod-folder path>" for every VU mod under a directory tree.
# maxdepth keeps us out of deep vendored trees; node_modules/.git are skipped.
vu_find_mods() {
    local root="$1" mj dir name
    [[ -d "$root" ]] || return 0
    while IFS= read -r mj; do
        dir="$(cd "$(dirname "$mj")" && pwd)"
        name="$(vu_modjson_name "$mj")"
        [[ -n "$name" ]] && printf '%s\t%s\n' "$name" "$dir"
    done < <(find "$root" -maxdepth 4 -name mod.json -type f \
                  -not -path '*/.git/*' -not -path '*/node_modules/*' 2>/dev/null | sort)
}

# ModList.txt helpers — the file is folder-names, one per line.
vu_modlist_has() {
    [[ -f "$VU_MODLIST" ]] && grep -qxF "$1" "$VU_MODLIST"
}
vu_modlist_add() {
    mkdir -p "$(dirname "$VU_MODLIST")"; touch "$VU_MODLIST"
    vu_modlist_has "$1" || printf '%s\n' "$1" >> "$VU_MODLIST"
}
vu_modlist_remove() {
    [[ -f "$VU_MODLIST" ]] || return 0
    local tmp; tmp="$(mktemp)"
    grep -vxF "$1" "$VU_MODLIST" > "$tmp" || true
    mv "$tmp" "$VU_MODLIST"
}

# Copy one mod folder into Admin/Mods/<name>, recording where it came from so
# `update` can re-fetch it. Destination name is sanitised of path separators.
vu_place_mod() {
    local src="$1" name="$2" source_spec="${3:-}"
    name="${name//\//_}"; name="${name//[[:space:]]/_}"
    local dest="$VU_MODS_DIR/$name"
    mkdir -p "$VU_MODS_DIR"
    rm -rf "$dest"
    cp -a "$src" "$dest" || { perr "copy failed: $src -> $dest"; return 1; }
    rm -rf "$dest/.git"
    [[ -n "$source_spec" ]] && printf '%s\n' "$source_spec" > "$dest/.powos-source"
    printf '%s' "$name"
}

# Fetch a GitHub repo tarball (no git needed) into a fresh dir; echo that dir.
# Accepts owner/repo[@ref]; resolves the default branch when no ref is given.
vu_gh_fetch() {
    local spec="$1" ref="" repo
    repo="${spec%@*}"; [[ "$spec" == *@* ]] && ref="${spec##*@}"
    if [[ -z "$ref" ]]; then
        ref="$(curl -fsSL "https://api.github.com/repos/$repo" 2>/dev/null \
               | python3 -c 'import json,sys; print(json.load(sys.stdin).get("default_branch","main"))' 2>/dev/null)"
        [[ -z "$ref" ]] && ref=main
    fi
    local tmp; tmp="$(mktemp -d)"
    if ! curl -fsSL "https://codeload.github.com/$repo/tar.gz/$ref" 2>/dev/null \
            | tar xz -C "$tmp" 2>/dev/null; then
        perr "could not download github.com/$repo@$ref"
        rm -rf "$tmp"; return 1
    fi
    printf '%s' "$tmp"
}

# Ensure the vumm binary is present (download once), echo its path.
vu_vumm_bin() {
    if [[ -x "$VU_VUMM_BIN" ]]; then printf '%s' "$VU_VUMM_BIN"; return 0; fi
    local arch; arch="$(uname -m)"
    local a; case "$arch" in x86_64|amd64) a=amd64 ;; i?86) a=386 ;;
        *) perr "no vumm build for $arch"; return 1 ;; esac
    plog "Fetching vumm-cli $VU_VUMM_VERSION ($a)…" >&2
    local tmp; tmp="$(mktemp -d)"
    local url="https://github.com/BF3RM/vumm-cli/releases/download/$VU_VUMM_VERSION/vumm_linux_${a}.tar.gz"
    if ! curl -fsSL "$url" 2>/dev/null | tar xz -C "$tmp" 2>/dev/null; then
        perr "vumm download failed: $url"; rm -rf "$tmp"; return 1
    fi
    mkdir -p "$(dirname "$VU_VUMM_BIN")"
    mv "$tmp/vumm" "$VU_VUMM_BIN" && chmod +x "$VU_VUMM_BIN"
    rm -rf "$tmp"
    printf '%s' "$VU_VUMM_BIN"
}

# Resolve a source token to a local directory of candidate mods + a provenance
# string. Prints "<dir>\t<source_spec>". Caller cleans up temp dirs itself.
vu_mod_resolve_source() {
    local src="$1"
    case "$src" in
        gh:*)
            local spec="${src#gh:}" dir
            dir="$(vu_gh_fetch "$spec")" || return 1
            printf '%s\t%s\n' "$dir" "gh:$spec"
            ;;
        http*://*github.com/*)
            # https://github.com/owner/repo(.git)(/tree/ref) → gh:owner/repo[@ref]
            local rest="${src#*github.com/}" owner repo ref="" spec
            owner="${rest%%/*}"; rest="${rest#*/}"; repo="${rest%%/*}"; repo="${repo%.git}"
            [[ "$rest" == */tree/* ]] && ref="${rest##*/tree/}"
            spec="$owner/$repo"; [[ -n "$ref" ]] && spec="$spec@$ref"
            local dir; dir="$(vu_gh_fetch "$spec")" || return 1
            printf '%s\t%s\n' "$dir" "gh:$spec"
            ;;
        vumm:*)
            perr "vumm mods install into the instance dir, not a folder tree."
            plog "  Run:  ${BOLD}cd '$VU_INSTANCE_DIR' && '$(vu_vumm_bin 2>/dev/null || echo vumm)' install ${src#vumm:}${NC}"
            plog "  vumm needs a bf3reality login first (even realitymod 403s anonymously):"
            plog "    ${DIM}vumm register / vumm login${NC}"
            return 3
            ;;
        *)
            # Local path: a directory, or a .zip / .tar(.gz) archive.
            if [[ -d "$src" ]]; then
                printf '%s\t%s\n' "$(cd "$src" && pwd)" "path:$(cd "$src" && pwd)"
            elif [[ -f "$src" ]]; then
                local tmp; tmp="$(mktemp -d)"
                case "$src" in
                    *.zip)        unzip -q "$src" -d "$tmp" 2>/dev/null ;;
                    *.tar.gz|*.tgz) tar xzf "$src" -C "$tmp" 2>/dev/null ;;
                    *.tar)        tar xf "$src" -C "$tmp" 2>/dev/null ;;
                    *) perr "unknown archive: $src"; rm -rf "$tmp"; return 1 ;;
                esac || { perr "extract failed: $src"; rm -rf "$tmp"; return 1; }
                printf '%s\t%s\n' "$tmp" "path:$src"
                else
                perr "not a github source, directory, or archive: $src"
                return 1
            fi
            ;;
    esac
}

vu_mod_help() {
    cat <<EOF
${BOLD}powos mods vu mod${NC} — manage VU mods

VU mods are always server-side: a server loads them, and clients auto-download
them on join. So there is no client/server split here — just 'vu mod'.

  install <source> [--only A,B | --all] [--disabled]
                          Install mod(s) into the server and enable them.
                          --only picks specific mods from a multi-mod repo;
                          --all takes every one; --disabled skips ModList.
  list                    Show installed mods and their enabled state.
  enable  <name>          Add a mod to ModList.txt (VU loads it).
  disable <name>          Remove from ModList.txt (files kept).
  remove  <name>          Delete the mod folder and delist it.
  update  [name]          Re-fetch GitHub mods (no name = all of them).
  build <name> [--dev]    Build a WebUI mod → ui.vuic via vuicc under wine.
                          --dev = proxy stub + pnpm serve HMR (live WebUI reload).
  dev [name] [--watch|--reload|--restart]
                          Dev loop: watch the mods dir, tail the server log, and
                          surface errors on save. Auto-reload is opt-in:
                          --watch (default, no reload) · --reload (fast, only for
                          reload-safe mods) · --restart (full restart, any mod).

${BOLD}Sources${NC}
  gh:owner/repo[@ref]     A GitHub repo (default branch unless @ref).
  https://github.com/…    Same, as a full URL (…/tree/<ref> honoured).
  ./path  |  file.zip|.tar.gz
                          A local folder or archive — the escape hatch for
                          mods handed out on Discord/forums: download it,
                          point PowOS at it, it finds the mod.json and places
                          it correctly.
  vumm:<name>             The BF3-Reality registry (prints the exact vumm
                          command; needs a bf3reality login — even realitymod
                          403s anonymously, so vumm is an account-gated path).

${BOLD}Choosing when a repo ships several mods${NC}
  A repo with multiple mod.json folders is NOT installed wholesale. With no
  ${BOLD}--only${NC}/${BOLD}--all${NC} (and no TTY to prompt) install LISTS the mods and stops.
  Use ${BOLD}--only ModA,ModB${NC} to pick, or ${BOLD}--all${NC} to take everything on purpose.

A mod is identified by a mod.json containing a Name — nothing is guessed.
EOF
}

# ── `vu mod install`, in four steps ──────────────────────────────────────────
#
# This was one 86-line function at CC 43 — real branching, not case width: an
# option grammar, then a four-way "which of these mods do you mean?" decision
# (--only / --all / prompt / refuse), then the install loop. Each step below
# writes into vu_mod_install_cmd's LOCALS (bash is dynamically scoped); the
# arrays `names`, `paths` and `pick` are shared state by design, and echoing
# them back would mean re-splitting mod names that legitimately contain spaces.

# Parse argv into source/want/take_all/do_enable. Deliberately one flat case —
# an option grammar's arm count is its specification, not accidental width.
# Returns 1 on a usage error (message already printed) and 3 for --help, which
# vu_mod_install_cmd turns back into exit 0.
_vu_mod_install_parse_args() {
    while [[ $# -gt 0 ]]; do
        case "$1" in
            --all)      take_all=true ;;
            --only)     IFS=', ' read -r -a _o <<< "${2:-}"; want+=("${_o[@]}"); shift ;;
            --only=*)   IFS=', ' read -r -a _o <<< "${1#*=}"; want+=("${_o[@]}") ;;
            --disabled) do_enable=false ;;
            -h|--help)  vu_mod_help; return 3 ;;
            -*)         perr "unknown flag: $1"; return 1 ;;
            *) if [[ -z "$source" ]]; then source="$1"
               else perr "unexpected argument '$1' — pick mods with ${BOLD}--only NAME[,NAME]${NC}, not positionally."; return 1; fi ;;
        esac
        shift
    done
    [[ -z "$source" ]] && { perr "usage: powos mods vu mod install <source> [--only A,B | --all] [--disabled]"; vu_mod_help; return 1; }
    # Explicit: the [[ ]] && above is the last command and its 1 (source IS set)
    # would otherwise read as a parse failure.
    return 0
}

# --only NAME[,NAME]: every name must match, case-insensitively, or nothing
# is installed. Returns 1 on the first name that matches no mod.
_vu_pick_by_name() {
    local w i found
    for w in "${want[@]}"; do
        found=false
        for i in "${!names[@]}"; do
            if [[ "${names[$i],,}" == "${w,,}" ]]; then pick+=("$i"); found=true; fi
        done
        $found || { perr "no mod named '$w' in $source"; vu_mod_install_list_available names[@]; [[ -n "$cleanup" ]] && rm -rf "$cleanup"; return 1; }
    done
    return 0
}

_vu_pick_all() {
    local i
    for i in "${!names[@]}"; do pick+=("$i"); done
}

# TTY and no selection flag: ask. "a"/"all" takes everything, otherwise the
# 1-based numbers printed by vu_mod_install_list_available.
_vu_pick_interactive() {
    local i
    echo "This source ships ${count} mods:"; vu_mod_install_list_available names[@]
    printf 'Install which? (numbers, space-separated, or "a" for all): '
    local ans; read -r ans
    if [[ "$ans" == a || "$ans" == all ]]; then
        _vu_pick_all
    else
        local tok
        for tok in $ans; do
            [[ "$tok" =~ ^[0-9]+$ ]] && (( tok>=1 && tok<=count )) && pick+=("$((tok-1))")
        done
    fi
    return 0
}

# Decide which indices to install, filling `pick`. Returns 1 for "nothing to
# do" and 2 for the non-interactive refusal — both propagated unchanged.
_vu_select_mods() {
    if [[ ${#want[@]} -gt 0 ]]; then
        _vu_pick_by_name || return 1
    elif $take_all || [[ $count -eq 1 ]]; then
        _vu_pick_all
    elif [[ -t 0 ]]; then
        _vu_pick_interactive
    else
        # Non-interactive, multiple mods, no selection → refuse; never auto-all.
        perr "$source ships ${count} mods — choose which, don't install all blindly:"
        vu_mod_install_list_available names[@]
        plog "  pick with ${BOLD}--only ModA,ModB${NC}, or ${BOLD}--all${NC} to take every one."
        [[ -n "$cleanup" ]] && rm -rf "$cleanup"
        return 2
    fi

    if [[ ${#pick[@]} -eq 0 ]]; then
        pwarn "Nothing selected."
        [[ -n "$cleanup" ]] && rm -rf "$cleanup"
        return 1
    fi
    return 0
}

# Place every picked mod. Returns 1 if ANY placement failed — the rest still
# get installed, which is the pre-existing behaviour.
_vu_install_picked() {
    local i installed rc=0
    for i in "${pick[@]}"; do
        if installed="$(vu_place_mod "${paths[$i]}" "${names[$i]}" "$spec")"; then
            if $do_enable; then vu_modlist_add "$installed"; pok "installed + enabled: $installed"
            else pok "installed (disabled): $installed  ${DIM}enable with: powos mods vu mod enable $installed${NC}"; fi
        else
            rc=1
        fi
    done
    return $rc
}

# install <source> [--only A,B | --all] [--disabled]
vu_mod_install_cmd() {
    local source="" want=() take_all=false do_enable=true _o=()
    local _rc=0
    _vu_mod_install_parse_args "$@" || _rc=$?
    case "$_rc" in
        0) ;;
        3) return 0 ;;      # --help
        *) return "$_rc" ;;
    esac
    # Pin a ref with the source itself: gh:owner/repo@ref (no separate flag).

    local resolved dir spec
    resolved="$(vu_mod_resolve_source "$source")" || return $?
    dir="${resolved%%$'\t'*}"; spec="${resolved#*$'\t'}"
    local cleanup=""; [[ "$spec" == gh:* || "$spec" == path:*.zip || "$spec" == path:*.tar* ]] && cleanup="$dir"

    local -a names=() paths=()
    local line
    while IFS=$'\t' read -r n p; do names+=("$n"); paths+=("$p"); done < <(vu_find_mods "$dir")

    local count=${#names[@]}
    if [[ $count -eq 0 ]]; then
        perr "no mod.json found under $source — not a VU mod."
        [[ -n "$cleanup" ]] && rm -rf "$cleanup"
        return 1
    fi

    # Decide which indices to install.
    local -a pick=()
    _vu_select_mods || return $?

    local rc=0
    _vu_install_picked || rc=$?
    [[ -n "$cleanup" ]] && rm -rf "$cleanup"
    return $rc
}

# helper: print a numbered "  N) name" list from a names-array passed by name.
vu_mod_install_list_available() {
    local -n _arr="$1"
    local i
    for i in "${!_arr[@]}"; do printf '  %d) %s\n' "$((i+1))" "${_arr[$i]}"; done
}

vu_mod_list_cmd() {
    echo -e "${BOLD}VU mods${NC}  ${DIM}$VU_MODS_DIR${NC}"
    echo    "════════════════════════════════════════"
    if [[ ! -d "$VU_MODS_DIR" ]] || [[ -z "$(ls -A "$VU_MODS_DIR" 2>/dev/null)" ]]; then
        echo "  (none installed)"; return 0
    fi
    local d name src
    for d in "$VU_MODS_DIR"/*/; do
        [[ -d "$d" ]] || continue
        name="$(basename "$d")"
        src=""; [[ -f "$d/.powos-source" ]] && src="$(cat "$d/.powos-source")"
        if vu_modlist_has "$name"; then
            echo -e "  ${GREEN}●${NC} $name  ${DIM}enabled${NC}${src:+   ${DIM}($src)${NC}}"
        else
            echo -e "  ${YELLOW}○${NC} $name  ${DIM}disabled${NC}${src:+   ${DIM}($src)${NC}}"
        fi
    done
}

vu_mod_enable_cmd() {
    [[ -n "${1:-}" ]] || { perr "usage: powos mods vu mod enable <name>"; return 1; }
    [[ -d "$VU_MODS_DIR/$1" ]] || { perr "no such mod folder: $1  (install it first)"; return 1; }
    vu_modlist_add "$1"; pok "enabled: $1"
}

vu_mod_disable_cmd() {
    [[ -n "${1:-}" ]] || { perr "usage: powos mods vu mod disable <name>"; return 1; }
    vu_modlist_remove "$1"; pok "disabled: $1  ${DIM}(files kept)${NC}"
}

vu_mod_remove_cmd() {
    [[ -n "${1:-}" ]] || { perr "usage: powos mods vu mod remove <name>"; return 1; }
    vu_modlist_remove "$1"
    rm -rf "${VU_MODS_DIR:?}/$1"
    pok "removed: $1"
}

# update [name] — re-fetch gh-sourced mods from their recorded provenance.
vu_mod_update_cmd() {
    local target="${1:-}"
    [[ -d "$VU_MODS_DIR" ]] || { perr "no mods installed."; return 1; }
    local d name src updated=0 skipped=0
    for d in "$VU_MODS_DIR"/*/; do
        [[ -d "$d" ]] || continue
        name="$(basename "$d")"
        [[ -n "$target" && "$target" != "--all" && "$target" != "$name" ]] && continue
        src=""; [[ -f "$d/.powos-source" ]] && src="$(cat "$d/.powos-source")"
        if [[ "$src" != gh:* ]]; then
            pwarn "skip $name — not a GitHub mod (source: ${src:-unknown})"; skipped=$((skipped+1)); continue
        fi
        plog "updating $name from ${src}…"
        local tmp; tmp="$(vu_gh_fetch "${src#gh:}")" || { skipped=$((skipped+1)); continue; }
        # Find the mod folder in the fresh tree whose Name matches this one.
        local newpath="" n p
        while IFS=$'\t' read -r n p; do
            [[ "${n//\//_}" == "$name" || "$n" == "$name" ]] && newpath="$p"
        done < <(vu_find_mods "$tmp")
        if [[ -n "$newpath" ]]; then
            vu_place_mod "$newpath" "$name" "$src" >/dev/null && { pok "updated $name"; updated=$((updated+1)); }
        else
            pwarn "could not find '$name' in the refreshed repo — left as-is"; skipped=$((skipped+1))
        fi
        rm -rf "$tmp"
    done
    plog "update done: $updated updated, $skipped skipped."
}

# ── RCON + the hot-reload dev loop ────────────────────────────────────────────
#
# The running dedicated server speaks Frostbite RCON on 47200/tcp; the password
# is the admin.password in the instance's Startup.txt. `rcon` fires one command;
# `mod dev` watches the mods dir and sends modList.ReloadExtensions on every
# save, so you edit Lua in Admin/Mods/<mod>/ and see it live without a restart.

# The RCON/admin password = admin.password from the instance Startup.txt.
vu_rcon_password() {
    local f="$VU_INSTANCE_DIR/Admin/Startup.txt"
    [[ -f "$f" ]] || return 1
    sed -n 's/^admin\.password[[:space:]]*"\(.*\)".*/\1/p' "$f" | head -1
}

# Is the server's RCON port accepting connections?
vu_rcon_up() {
    ss -ltn 2>/dev/null | grep -qE "[:.]${VU_RCON_PORT}[[:space:]]"
}

# Start the dedicated server fully detached (new session) so it outlives the
# dev loop / this shell. Output still lands in VU_SERVER_LOG via the tee inside
# vu_server_start; we re-invoke powos itself to avoid function-scope issues.
vu_server_start_detached() {
    setsid "${POWOS_BIN:-$0}" mods vu server start >/dev/null 2>&1 </dev/null &
    disown 2>/dev/null || true
}

# Preflight shared by rcon + dev: python3, the client script, and a password.
vu_rcon_preflight() {
    command -v python3 >/dev/null || { perr "python3 is required for RCON."; return 1; }
    [[ -f "$VU_RCON_PY" ]] || { perr "vu-rcon.py missing at $VU_RCON_PY"; return 1; }
    local pw; pw="$(vu_rcon_password || true)"
    [[ -n "$pw" ]] || {
        perr "No admin.password in $VU_INSTANCE_DIR/Admin/Startup.txt."
        plog "Scaffold it with: ${BOLD}powos mods vu server init${NC}"
        return 1
    }
    printf '%s' "$pw"
}

vu_rcon_cmd() {
    case "${1:-}" in
        ""|-h|--help|help)
            cat <<EOF
${BOLD}powos mods vu rcon${NC} "<command>"  — send one RCON command to the server

  powos mods vu rcon serverInfo
  powos mods vu rcon version
  powos mods vu rcon "modList.ReloadExtensions"
  powos mods vu rcon admin.say "hello" all

Password is read from Admin/Startup.txt (admin.password). Host/port default to
${VU_RCON_HOST}:${VU_RCON_PORT} (override with VU_RCON_HOST / VU_RCON_PORT).
Command reference: https://docs.veniceunleashed.net/hosting/commands
EOF
            return 0 ;;
    esac
    local pw; pw="$(vu_rcon_preflight)" || return 1
    # One quoted string → split on whitespace (rcon "version"); multiple args →
    # each is a literal word (rcon admin.say "hello there").
    local -a words
    if [[ $# -eq 1 ]]; then read -r -a words <<< "$1"; else words=( "$@" ); fi
    python3 "$VU_RCON_PY" send "$VU_RCON_HOST" "$VU_RCON_PORT" "$pw" "${words[@]}"
}

# Drive/read the client WebUI over CDP (needs the client launched with -dwebui).
vu_webui_cmd() {
    case "${1:-}" in
        ""|-h|--help|help)
            cat <<EOF
${BOLD}powos mods vu webui${NC} <verb>  — inspect/drive the client WebUI (CDP on ${VU_CDP_ADDR})

  targets              List inspectable WebUI pages
  title                Current page title + URL
  eval "<js>"          Evaluate JavaScript, print the result
  click "<css>"        Click the first element matching a CSS selector
  console [seconds]    Stream console logs + exceptions (client-side errors)
  screenshot <out.png> Screenshot the WebUI overlay

Needs the client running with ${BOLD}-dwebui${NC} (powos mods vu play … -dwebui).
Override the endpoint with VU_CDP_ADDR (default ${VU_CDP_ADDR}).
EOF
            return 0 ;;
    esac
    command -v python3 >/dev/null || { perr "python3 required for CDP."; return 1; }
    [[ -f "$VU_CDP_PY" ]] || { perr "vu-cdp.py missing at $VU_CDP_PY"; return 1; }
    VU_CDP_ADDR="$VU_CDP_ADDR" python3 "$VU_CDP_PY" --addr "$VU_CDP_ADDR" "$@"
}

vu_mod_dev_cmd() {
    local mode="watch" name=""
    while [[ $# -gt 0 ]]; do
        case "$1" in
            --reload)  mode="reload";  shift ;;
            --restart) mode="restart"; shift ;;
            --watch)   mode="watch";   shift ;;
            -h|--help|help)
                cat <<EOF
${BOLD}powos mods vu mod dev${NC} [mod-name] [--watch|--reload|--restart]

Watches ${VU_MODS_DIR}/ (or one mod), tails the server log, and surfaces errors
as you save. Auto-reload is OPT-IN — many mods (incl. MapEditor) keep hooks and
state that ${BOLD}modList.ReloadExtensions${NC} doesn't cleanly re-init, so a full restart is
often the honest choice. Ctrl-C to stop.

  ${BOLD}--watch${NC}    (default) watch + tail + surface errors; you reload manually.
  ${BOLD}--reload${NC}   send ${VU_RELOAD_CMD} on each save (fast; only for reload-safe mods).
  ${BOLD}--restart${NC}  full clean server restart on each save (safe for any mod).

  powos mods vu mod dev MapEditor --restart
EOF
                return 0 ;;
            -*) perr "Unknown option: $1"; return 1 ;;
            *)  name="$1"; shift ;;
        esac
    done

    local pw; pw="$(vu_rcon_preflight)" || return 1
    local watch="$VU_MODS_DIR"
    if [[ -n "$name" ]]; then
        watch="$VU_MODS_DIR/$name"
        [[ -d "$watch" ]] || { perr "No such mod: $name  (looked under $VU_MODS_DIR)"; return 1; }
    fi
    mkdir -p "$watch"

    # Ensure the server is running — this is a dev loop, it owns its server.
    if ! vu_rcon_up; then
        plog "Server not up — starting it (log: $VU_SERVER_LOG)…"
        vu_server_start_detached || { perr "Could not start the server."; return 1; }
        local i=0
        until vu_rcon_up; do
            sleep 1; i=$((i+1))
            [[ $i -ge 90 ]] && { perr "Server didn't open RCON within 90s — check $VU_SERVER_LOG"; return 1; }
        done
        pok "Server up (RCON ${VU_RCON_HOST}:${VU_RCON_PORT})."
    fi

    # Translate the mode into the watcher's on-change action token.
    local action
    case "$mode" in
        reload)
            action="$VU_RELOAD_CMD"
            plog "Dev loop ${BOLD}--reload${NC}: ${VU_RELOAD_CMD} on save ${DIM}(only for reload-safe mods)${NC}" ;;
        restart)
            action="-restart-"
            # SIGTERM (never SIGKILL — Proton/nvidia RAM leak), then relaunch detached.
            export VU_DEV_RESTART_CMD="pkill -TERM -f 'vu[.]com' 2>/dev/null; sleep 3; setsid '${POWOS_BIN:-$0}' mods vu server start >/dev/null 2>&1 </dev/null & disown 2>/dev/null || true"
            plog "Dev loop ${BOLD}--restart${NC}: full clean server restart on save" ;;
        *)
            action="-watch-"
            plog "Dev loop ${BOLD}--watch${NC}: tailing logs, no auto-reload ${DIM}(reload: powos mods vu rcon ${VU_RELOAD_CMD})${NC}" ;;
    esac
    plog "Editing under ${BOLD}$watch${NC}; ${DIM}[srv] = server output, '!' = looks like an error. Ctrl-C to stop.${NC}"
    exec python3 "$VU_RCON_PY" watch "$VU_RCON_HOST" "$VU_RCON_PORT" "$pw" "$watch" "$VU_SERVER_LOG" $action
}

# Ensure vuicc.exe is cached; echo its path. Downloaded once from VU's file host.
vu_vuicc_bin() {
    [[ -s "$VU_VUICC_BIN" ]] && { printf '%s' "$VU_VUICC_BIN"; return 0; }
    mkdir -p "$(dirname "$VU_VUICC_BIN")"
    plog "Fetching vuicc.exe (VU WebUI compiler)…" >&2
    if ! curl -fSL "$VU_VUICC_URL" -o "$VU_VUICC_BIN" 2>/dev/null; then
        perr "Could not download vuicc.exe from $VU_VUICC_URL"
        rm -f "$VU_VUICC_BIN"; return 1
    fi
    printf '%s' "$VU_VUICC_BIN"
}

# Build a WebUI mod: pnpm install + production build, then pack dist/ → ui.vuic
# with vuicc under wine (the .exe is Windows-only; vextpack silently skips the
# pack on Linux, so PowOS does it). Idempotent-ish; safe to re-run after edits.
# Pack a source dir into <out> (ui.vuic) with vuicc under wine. Forward-slash
# Z:/ paths; no display. Caller has already resolved wine/prefix.
vu_vuicc_pack() {
    local src="$1" out="$2" wine pdir vuicc
    wine="$(vu_wine)"; pdir="$(vu_proton_dir)"; vuicc="$(vu_vuicc_bin)" || return 1
    env -u DISPLAY -u WAYLAND_DISPLAY \
        WINEPREFIX="$(vu_wineprefix)" WINELOADER="$wine" WINESERVER="$pdir/files/bin/wineserver" \
        LD_LIBRARY_PATH="$pdir/files/lib64:$pdir/files/lib" WINEDEBUG=-all \
        "$wine" "$vuicc" "Z:$src" "Z:$out" >/dev/null 2>&1
}

vu_mod_build_cmd() {
    local dev=0 name=""
    while [[ $# -gt 0 ]]; do
        case "$1" in
            --dev)  dev=1; shift ;;
            -h|--help|help)
                cat <<EOF
${BOLD}powos mods vu mod build${NC} <name> [--dev]  — build a WebUI mod

Production (default): ${BOLD}pnpm i && pnpm build${NC}, then pack the built dist/ into
ui.vuic with vuicc under GE-Proton wine (VU ships vuicc only as a Windows .exe).

${BOLD}--dev${NC}: WebUI hot-reload. Packs vextpack's proxy stub into ui.vuic (the in-game
WebUI then loads http://localhost:8080) and runs ${BOLD}pnpm serve${NC} — edit WebUI
source and it hot-reloads live in-game. Foreground; Ctrl-C to stop the dev server.
EOF
                return 0 ;;
            -*) perr "Unknown option: $1"; return 1 ;;
            *)  name="$1"; shift ;;
        esac
    done
    [[ -n "$name" ]] || { perr "usage: powos mods vu mod build <name> [--dev]"; return 1; }
    local moddir webui; moddir="$VU_MODS_DIR/$name"; webui="$moddir/WebUI"
    [[ -d "$moddir" ]] || { perr "No such mod: $name  (looked under $VU_MODS_DIR)"; return 1; }
    [[ -f "$webui/package.json" ]] || { perr "$name has no WebUI/package.json — nothing to build."; return 1; }
    command -v pnpm >/dev/null || { perr "pnpm is required. Install it: ${BOLD}npm i -g pnpm${NC}"; return 1; }
    vu_apply_prefix_choice
    [[ -n "$(vu_wine)" ]] || { perr "No GE-Proton wine (needed to run vuicc). Run: powos mods modlist proton"; return 1; }
    vu_vuicc_bin >/dev/null || return 1
    local out="$moddir/ui.vuic"

    plog "Installing WebUI deps ${DIM}($webui)${NC}…"
    ( cd "$webui" && pnpm i ) || { perr "pnpm install failed."; return 1; }

    if [[ $dev -eq 1 ]]; then
        # Dev: the ui.vuic is just vextpack's redirect stub → localhost:8080.
        local proxy="$webui/node_modules/vextpack/proxy"
        [[ -d "$proxy" ]] || { perr "vextpack proxy not found — is this a vextpack WebUI mod?"; return 1; }
        plog "Packing dev proxy → ui.vuic ${DIM}(redirects in-game WebUI to :8080)${NC}…"
        vu_vuicc_pack "$proxy" "$out" || { perr "vuicc pack (proxy) failed."; return 1; }
        [[ -s "$out" ]] || { perr "vuicc produced no ui.vuic."; return 1; }
        pok "Dev proxy ui.vuic ready. (Re)connect the client to load the live WebUI."
        plog "Starting HMR dev server ${BOLD}pnpm serve${NC} on :8080 — keep it running, Ctrl-C to stop."
        exec bash -lc "cd '$webui' && pnpm serve"
    fi

    plog "Building $name WebUI (production)…"
    ( cd "$webui" && NODE_ENV=production pnpm build ) || { perr "WebUI build failed."; return 1; }
    [[ -d "$webui/dist" ]] || { perr "build produced no dist/ — nothing to pack."; return 1; }
    plog "Packing dist/ → ui.vuic ${DIM}(vuicc under wine)${NC}…"
    vu_vuicc_pack "$webui/dist" "$out" || { perr "vuicc pack failed."; return 1; }
    [[ -s "$out" ]] || { perr "vuicc produced no ui.vuic."; return 1; }
    pok "Built $name WebUI → ui.vuic ${DIM}($(du -h "$out" | cut -f1))${NC}. Restart the server to serve it."
}

vu_mod_cmd() {
    local sub="${1:-help}"; shift || true
    case "$sub" in
        install|add|i) vu_mod_install_cmd "$@" ;;
        list|ls)       vu_mod_list_cmd ;;
        enable)        vu_mod_enable_cmd "$@" ;;
        disable)       vu_mod_disable_cmd "$@" ;;
        remove|rm)     vu_mod_remove_cmd "$@" ;;
        update)        vu_mod_update_cmd "$@" ;;
        build)         vu_mod_build_cmd "$@" ;;
        dev|watch)     vu_mod_dev_cmd "$@" ;;
        help|-h|--help) vu_mod_help ;;
        *) perr "Unknown mod verb: $sub"; vu_mod_help; return 1 ;;
    esac
}

# ── Uninstall ─────────────────────────────────────────────────────────────────

vu_uninstall_cmd() {
    local keep_instance=true
    [[ "${1:-}" == "--purge" ]] && keep_instance=false

    rm -f "$VU_WRAPPER" "$VU_DESKTOP"
    rm -rf "$VU_CLIENT_DIR" "$VU_PREFIX"
    plog "Removed client, prefix, launcher and desktop entry."
    if $keep_instance; then
        plog "Kept $VU_INSTANCE_DIR (server.key, config, mods)."
        plog "  ${DIM}powos mods vu uninstall --purge  removes it too${NC}"
    else
        rm -rf "$VU_INSTANCE_DIR" "$VU_CONF"
        plog "Purged instance directory and config."
    fi
    pok "Venice Unleashed uninstalled."
}

# ── Help ──────────────────────────────────────────────────────────────────────

vu_help() {
    cat <<EOF
${BOLD}powos mods vu${NC} — Venice Unleashed (Battlefield 3 community client)

VU is a third-party BF3 client plus modding framework (VEXT). It runs under
GE-Proton in its own prefix — no Bottles, no Steam shortcut. You supply the
BF3 game files and an EA account that owns Battlefield 3.

Setup:
  powos mods vu install [--gamepath DIR] [--branch prod|dev]
                        [--steam-prefix | --own-prefix]
                                  Download the client (or replace an older one),
                                    install GE-Proton (ARM: the client runs on
                                    Steam's Proton ARM64 when it is there) and
                                    the native d3dcompiler_47, write launcher
                                    + KDE menu entry. Re-run with --gamepath
                                    to repoint at your BF3 files.
                                    --steam-prefix runs VU inside BF3's Steam
                                    Proton prefix (already Steam-activated — no
                                    EA sign-in); --own-prefix (default) uses a
                                    dedicated VU prefix.
  powos mods vu activate [--lsx | --email E --password-stdin | --token T]
                                  Activate BF3, showing VU's own messages.
                                    Default --lsx: the EA app in BF3's Steam
                                    prefix (started if needed; sign in there).
  powos mods vu d3dcompiler       (Re)install the WebUI runtime into the prefix
                                    (native d3dcompiler_47 + VC++ 2015-2022).
  powos mods vu branch [prod|dev] Show or set the update branch.

Play:
  powos mods vu play [args...]    Launch the client (also in the KDE menu).
                                    Extra args pass through to vu.com, e.g.
                                    vu://join/<guid>, -dwebui, -console.

Server:
  powos mods vu server init       Create the instance dir + scaffold config
  powos mods vu server start      Run the dedicated server (headless)
  powos mods vu server status     Instance, key, config and port summary
  powos mods vu server help       Server-specific detail

Mods (always server-side — clients auto-download on join):
  powos mods vu mod install <source> [--only A,B|--all] [--disabled]
                                  Install mod(s) from GitHub (gh:owner/repo),
                                    a local zip/folder, or vumm. A repo with
                                    several mods lets you pick — never all.
  powos mods vu mod list          Installed mods + enabled state
  powos mods vu mod enable|disable|remove <name>
  powos mods vu mod update [name]
                                  Re-fetch GitHub-sourced mods
  powos mods vu mod dev [name] [--watch|--reload|--restart]
                                  Dev loop — watch + tail + surface errors;
                                    auto-reload/-restart on save is opt-in
  powos mods vu mod help          Sources + selection detail

Live server control (Frostbite RCON on 47200):
  powos mods vu rcon "<command>"  Send an RCON command (serverInfo, version,
                                    admin.say …, modList.ReloadExtensions)

Client WebUI control (CDP on :8884, client launched with -dwebui):
  powos mods vu webui <verb>      targets|title|eval|click|console|screenshot —
                                    read/drive the client WebUI (MapEditor UI,
                                    soldier-select, client console errors)

Other:
  powos mods vu status            Client, gamepath, runtime, d3dcompiler
  powos mods vu uninstall [--purge]
                                  Remove client + prefix (--purge also drops
                                    the instance dir and config)

${BOLD}The WebUI runtime gotcha${NC} — VU's WebUI (Coherent Gameface) needs TWO
native pieces in the prefix on EVERY branch, not just dev:
  • d3dcompiler_47  — missing → blank/black UI (Wine's stub isn't enough).
  • vcrun2022 (VC++ 2015-2022) — missing → the launcher NULL-derefs inside
    msvcp140 and dies on startup with NO window at all.
Both symptoms are silent (no error), so they read like "VU is broken on Linux".
It is not, and has been fixable since 2022. 'vu install' installs both;
'vu status' tells you if either went missing.

Server ports: 7948/udp harmony · 25200/udp frostbite · 47200/tcp rcon
Docs: https://docs.veniceunleashed.net/
EOF
}

# ── Client logs ───────────────────────────────────────────────────────────────
# `proton run` throws the game's stdio at /dev/null, so the ONLY way to read the VU
# client console ([VeniceEXT]/[WebUI]/Lua) is VU's own -debuglog, which writes a
# timestamped vu_<ts>.log into %LOCALAPPDATA%/VeniceUnleashed. `vu play` always passes
# -debuglog now; this reads the newest one.
vu_client_logdir() {
    printf '%s/drive_c/users/steamuser/AppData/Local/VeniceUnleashed' "$(vu_wineprefix)"
}

vu_logs_cmd() {
    vu_apply_prefix_choice
    local dir log; dir="$(vu_client_logdir)"
    log="$(ls -t "$dir"/vu_*.log 2>/dev/null | head -1)"
    [[ -n "$log" ]] || {
        perr "No client log yet."
        plog "Launch the client (${BOLD}powos mods vu play${NC}) — it captures via -debuglog."
        return 1
    }
    case "${1:-}" in
        -f|--follow) plog "Following ${DIM}$log${NC} (Ctrl-C to stop)…"; exec tail -f "$log" ;;
        -p|--path)   printf '%s\n' "$log" ;;
        -h|--help)   echo "usage: powos mods vu logs [N | -f/--follow | -p/--path]  (N = last N lines, default 200)" ;;
        ''|[0-9]*)   tail -n "${1:-200}" "$log" ;;
        *)           perr "Unknown logs arg: $1"; return 1 ;;
    esac
}

# ── Dispatcher ────────────────────────────────────────────────────────────────

cmd_mods_vu() {
    local sub="${1:-help}"; shift || true
    case "$sub" in
        install)      vu_install_cmd "$@" ;;
        activate)     vu_activate_cmd "$@" ;;
        d3dcompiler)  vu_d3dcompiler_cmd "$@" ;;
        branch)       vu_branch_cmd "$@" ;;
        play|launch)  vu_play_cmd "$@" ;;
        server)       vu_server_cmd "$@" ;;
        mod|mods)     vu_mod_cmd "$@" ;;
        rcon)         vu_rcon_cmd "$@" ;;
        webui)        vu_webui_cmd "$@" ;;
        logs)         vu_logs_cmd "$@" ;;
        status)       vu_status_cmd ;;
        uninstall)    vu_uninstall_cmd "$@" ;;
        help|-h|--help) vu_help ;;
        *) perr "Unknown vu verb: $sub"; vu_help; return 1 ;;
    esac
}
