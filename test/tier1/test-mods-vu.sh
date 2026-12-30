#!/bin/bash
# test-mods-vu.sh - Tier-1 unit tests for the Venice Unleashed module.
#
# Covers config round-trip, BF3 discovery, the d3dcompiler_47 detection that
# the whole module exists for, launcher/desktop generation, uninstall
# semantics (instance dir survives unless --purge), and the tool-registry
# wiring in install.sh. No network, no Wine, no BF3 — everything that would
# touch those is exercised through its guard clauses instead.
#
# Usage:  bash test/tier1/test-mods-vu.sh
#   Docker: docker exec powos bash /var/lib/powos/src/test/tier1/test-mods-vu.sh

# NOTE: deliberately NO `pipefail`. These harnesses assert with
# `echo "$out" | grep -q ...`, and `grep -q` exits on its first match — which
# SIGPIPEs the writer, making the pipeline return 141 under pipefail depending
# on scheduling. That produced random failures (test-windows.sh swung between 4
# and 11 "failures" on identical runs). Last-command status is the correct
# semantics for an assertion anyway.
set -u

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$SCRIPT_DIR/../.."

VU_LIB="$REPO_ROOT/lib/mods/vu.sh"
INSTALL_LIB="$REPO_ROOT/lib/mods/install.sh"
for lib in VU_LIB INSTALL_LIB; do
    [[ -f "${!lib}" ]] || eval "$lib=\"/usr/lib/powos/mods/$(basename "${!lib}")\""
done

PASS=0; FAIL=0; SKIP=0
ok()   { echo "  ok   - $1"; PASS=$((PASS+1)); }
bad()  { echo "  FAIL - $1${2:+ ($2)}"; FAIL=$((FAIL+1)); }
skip() { echo "  skip - $1"; SKIP=$((SKIP+1)); }
check(){ if eval "$2"; then ok "$1"; else bad "$1" "$2"; fi; }

echo "== test-mods-vu.sh =="

[[ -f "$VU_LIB" ]] || { echo "FATAL: vu.sh not found at $VU_LIB"; exit 1; }

# ── Sandbox ──────────────────────────────────────────────────────────────
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# Point HOME at the sandbox BEFORE sourcing. vu_detect_bf3() scans real Steam
# library paths under $HOME ($HOME/Games, $HOME/.local/share/Steam/...); left
# unsandboxed, a genuine BF3 install on the dev box is discovered and flips the
# "no install" assertions (green in CI's empty container, red on a gamer's box).
# Overriding HOME makes discovery hermetic regardless of what's installed.
export HOME="$TMP/home"
mkdir -p "$HOME"

export VU_ROOT="$TMP/vu"
export VU_CLIENT_DIR="$VU_ROOT/client"
export VU_INSTANCE_DIR="$VU_ROOT/instance"
export VU_PREFIX="$VU_ROOT/prefix"
export VU_WRAPPER="$TMP/bin/venice-unleashed"
export VU_DESKTOP="$TMP/applications/venice-unleashed.desktop"
export VU_CONF="$TMP/config/vu.conf"
export MODLIST_COMPAT_DIR="$TMP/compat"

source "$VU_LIB" >/dev/null 2>&1

# Silence the presentation helpers so test output stays readable. Must come
# AFTER sourcing — vu.sh pulls in common.sh, which defines them.
plog() { :; }; pok() { :; }; pwarn() { :; }; perr() { :; }

echo
echo "-- config round-trip --"

check "conf_get on missing file fails" '! vu_conf_get gamepath 2>/dev/null'
vu_conf_set gamepath /a/b
check "conf_set creates the file"      '[[ -f "$VU_CONF" ]]'
check "conf_get reads it back"         '[[ "$(vu_conf_get gamepath)" == "/a/b" ]]'
vu_conf_set branch dev
check "second key coexists"            '[[ "$(vu_conf_get branch)" == "dev" ]]'
check "first key survives"             '[[ "$(vu_conf_get gamepath)" == "/a/b" ]]'
vu_conf_set gamepath /c/d
check "overwrite replaces, not appends" '[[ "$(vu_conf_get gamepath)" == "/c/d" ]]'
check "overwrite leaves one line"      '[[ "$(grep -c "^gamepath=" "$VU_CONF")" -eq 1 ]]'
check "overwrite preserves other keys" '[[ "$(vu_conf_get branch)" == "dev" ]]'

echo
echo "-- BF3 discovery --"

rm -f "$VU_CONF"
check "no config, no install -> fails" '! vu_detect_bf3 2>/dev/null'

mkdir -p "$TMP/bf3"
vu_conf_set gamepath "$TMP/bf3"
check "configured path is used"        '[[ "$(vu_detect_bf3)" == "$TMP/bf3" ]]'

vu_conf_set gamepath "$TMP/does-not-exist"
check "stale configured path ignored"  '! vu_detect_bf3 2>/dev/null'

# The one resolver: BF3 in Steam with no vu.conf gamepath is found AND saved, so the launcher and status agree (board
# venice-unleashed-launcher-says-not-installed: the drawer's launcher read only vu.conf and said "no gamepath").
_STEAM_BF3="$HOME/.local/share/Steam/steamapps/common/Battlefield 3"
mkdir -p "$_STEAM_BF3"; touch "$_STEAM_BF3/bf3.exe"; rm -f "$VU_CONF"
check "Steam BF3 auto-detected"        '[[ "$(vu_detect_bf3)" == "$_STEAM_BF3" ]]'
check "auto-detected path saved"       '[[ "$(vu_conf_get gamepath)" == "$_STEAM_BF3" ]]'
vu_conf_set gamepath "$TMP/does-not-exist"
check "stale conf falls back to Steam" '[[ "$(vu_detect_bf3)" == "$_STEAM_BF3" ]]'
check "stale conf replaced"            '[[ "$(vu_conf_get gamepath)" == "$_STEAM_BF3" ]]'
rm -f "$VU_CONF"
_status="$(vu_status_cmd 2>&1)"
check "status flags the unsaved path"  'grep -q "was not in vu.conf" <<<"$_status"'
mkdir -p "$TMP/vu/client" && touch "$TMP/vu/client/vu.exe"
rm -f "$VU_CONF"; vu_write_wrapper >/dev/null 2>&1
check "launcher carries the resolved path" 'grep -qF "GAMEPATH=\"$_STEAM_BF3\"" "$VU_WRAPPER"'
rm -rf "$HOME/.local/share/Steam" "$TMP/vu/client" "$VU_WRAPPER"; rm -f "$VU_CONF"
vu_write_wrapper >/dev/null 2>&1
check "no BF3 -> launcher has no path"  'grep -qx "GAMEPATH=\"\"" "$VU_WRAPPER"'
check "...and refuses with the fix"     '! "$VU_WRAPPER" 2>/dev/null'
rm -f "$VU_WRAPPER"

echo
echo "-- prefix choice: own vs BF3's Steam prefix (vu-proton style) --"

# Fake a Steam library: gamepath under steamapps/common + appmanifest + compatdata
_SL="$TMP/SteamLib/steamapps"
mkdir -p "$_SL/common/Battlefield 3" "$_SL/compatdata/1238820/pfx"
touch "$_SL/common/Battlefield 3/bf3.exe"
printf '"AppState"{"appid"\t"1238820"\n"installdir"\t"Battlefield 3"}\n' > "$_SL/appmanifest_1238820.acf"
vu_conf_set gamepath "$_SL/common/Battlefield 3"

check "bf3_appid read from manifest"   '[[ "$(vu_bf3_appid)" == "1238820" ]]'
check "steam_prefix resolves compatdata" '[[ "$(vu_steam_prefix)" == "$_SL/compatdata/1238820" ]]'

# default = own prefix (unchanged by apply)
rm -f "$VU_CONF"; vu_conf_set gamepath "$_SL/common/Battlefield 3"
VU_PREFIX="$VU_ROOT/prefix"
vu_apply_prefix_choice
check "default keeps VU's own prefix"  '[[ "$VU_PREFIX" == "$VU_ROOT/prefix" ]]'

# --steam-prefix (persisted) repoints VU_PREFIX at BF3's Steam prefix
vu_conf_set prefix steam
VU_PREFIX="$VU_ROOT/prefix"
vu_apply_prefix_choice
check "--steam-prefix uses Steam prefix" '[[ "$VU_PREFIX" == "$_SL/compatdata/1238820" ]]'
check "wineprefix follows into Steam pfx" '[[ "$(vu_wineprefix)" == "$_SL/compatdata/1238820/pfx" ]]'

# env override works too
vu_conf_set prefix own; VU_PREFIX="$VU_ROOT/prefix"
VU_STEAM_PREFIX=1 vu_apply_prefix_choice
check "VU_STEAM_PREFIX=1 env override"  '[[ "$VU_PREFIX" == "$_SL/compatdata/1238820" ]]'

# appid fallback when no manifest matches
rm -f "$_SL"/appmanifest_*.acf
check "appid falls back to 1238820"    '[[ "$(vu_bf3_appid)" == "1238820" ]]'

# reset for later tests
rm -f "$VU_CONF"; VU_PREFIX="$VU_ROOT/prefix"

echo
echo "-- client presence --"

check "not installed initially"        '! vu_installed'
mkdir -p "$VU_CLIENT_DIR"
touch "$VU_CLIENT_DIR/vu.com"
check "vu.com counts as installed"     'vu_installed'
rm -f "$VU_CLIENT_DIR/vu.com"; touch "$VU_CLIENT_DIR/vu.exe"
check "vu.exe alone also counts"       'vu_installed'

echo
echo "-- d3dcompiler_47 detection (the whole point of the module) --"

check "absent when no prefix"          '! vu_has_d3dcompiler'
mkdir -p "$VU_PREFIX/pfx"
check "absent when no winetricks.log"  '! vu_has_d3dcompiler'
echo "vcrun2022" > "$VU_PREFIX/pfx/winetricks.log"
check "absent when log lacks the verb" '! vu_has_d3dcompiler'
echo "d3dcompiler_47" >> "$VU_PREFIX/pfx/winetricks.log"
check "present once winetricks logs it" 'vu_has_d3dcompiler'
# Guard against a substring false-positive.
echo "d3dcompiler_47_extra" > "$VU_PREFIX/pfx/winetricks.log"
check "substring does NOT false-match" '! vu_has_d3dcompiler'

echo
echo "-- runtime resolution --"

check "no GE-Proton -> vu_proton empty" '[[ -z "$(vu_proton || true)" ]]'
mkdir -p "$MODLIST_COMPAT_DIR/GE-Proton9-1/files/bin"
touch "$MODLIST_COMPAT_DIR/GE-Proton9-1/proton"
check "non-executable proton ignored"   '[[ -z "$(vu_proton || true)" ]]'
chmod +x "$MODLIST_COMPAT_DIR/GE-Proton9-1/proton"
check "executable proton resolves"      '[[ "$(vu_proton)" == "$MODLIST_COMPAT_DIR/GE-Proton9-1/proton" ]]'
mkdir -p "$MODLIST_COMPAT_DIR/GE-Proton11-3/files/bin"
touch "$MODLIST_COMPAT_DIR/GE-Proton11-3/proton"; chmod +x "$MODLIST_COMPAT_DIR/GE-Proton11-3/proton"
check "newest GE-Proton wins (version sort)" '[[ "$(vu_proton)" == *GE-Proton11-3* ]]'
check "vu_wine empty without wine binary" '[[ -z "$(vu_wine || true)" ]]'
touch "$MODLIST_COMPAT_DIR/GE-Proton11-3/files/bin/wine"
chmod +x "$MODLIST_COMPAT_DIR/GE-Proton11-3/files/bin/wine"
check "vu_wine resolves from newest"    '[[ "$(vu_wine)" == *GE-Proton11-3/files/bin/wine ]]'

echo
echo "-- launcher + desktop generation --"

vu_conf_set gamepath "$TMP/bf3"
vu_write_wrapper >/dev/null 2>&1
check "wrapper written"                '[[ -f "$VU_WRAPPER" ]]'
check "wrapper executable"             '[[ -x "$VU_WRAPPER" ]]'
check "wrapper is valid bash"          'bash -n "$VU_WRAPPER"'
check "wrapper bakes client dir"       'grep -q "$VU_CLIENT_DIR" "$VU_WRAPPER"'
check "wrapper sets STEAM_COMPAT_DATA_PATH" 'grep -q STEAM_COMPAT_DATA_PATH "$VU_WRAPPER"'
check "wrapper passes -gamepath"       'grep -q -- "-gamepath" "$VU_WRAPPER"'
check "wrapper handles dev branch"     'grep -q -- "-updateBranch dev" "$VU_WRAPPER"'

check "VU's port opens only where it is locked" 'grep -q "grep -qw 8884 /run/powos-ports" "$VU_WRAPPER" && [[ "$(grep -c -- "( -dwebui )" "$VU_WRAPPER")" -eq 1 ]]'
check "the text-field helper follows VU and ends with it" 'python3 - "$VU_TEXTFIELD_PY" <<PY
import importlib.util, sys
s = importlib.util.spec_from_file_location("t", sys.argv[1]); t = importlib.util.module_from_spec(s); s.loader.exec_module(t)
clock = [0.0]; got = []; answers = [False, True, True, False]
class Page:
    def evaluate(self, js):
        if not answers: raise OSError("VU closed")
        return answers.pop(0)
    def close(self): pass
t.watch(Page, got.append, lambda d: clock.__setitem__(0, clock[0] + d), lambda: clock[0])
assert got[:3] == [False, True, False], got
PY'
# What Wine leaves of a run is ended once its server is gone - its own prefix's only, and never while a server runs
# (a new run). Leftovers ignore TERM, as the real ones do.
_S="$TMP/sweep"; mkdir -p "$_S"
for _n in winedevice.exe wineserver; do
    printf '#!/bin/bash\n[[ "${0##*/}" == winedevice.exe ]] && trap "" TERM\nwhile :; do sleep 0.2; done\n' > "$_S/$_n"; chmod +x "$_S/$_n"
done
{ echo 'VU_PREFIX=$1'; sed -n '/^    vu_prefix_pids()/,/^    ) >/p' "$VU_WRAPPER"; } > "$_S/run"
_sweep_run() { VU_SWEEP_S=0.3 bash "$_S/run" "$TMP/pfxA"; }
WINEPREFIX="$TMP/pfxA/pfx/" "$_S/winedevice.exe" & _A=$!
WINEPREFIX="$TMP/pfxB/pfx/" "$_S/winedevice.exe" & _B=$!
WINEPREFIX="$TMP/pfxA/pfx/" "$_S/wineserver" & _W=$!
# Bounded waits, not fixed sleeps: the sweep ticks every VU_SWEEP_S (0.3 s here), and on a loaded machine a flat
# `sleep 2.5` ran out before it got a turn - "they are ended once the server is gone" then failed for lack of CPU,
# not because the sweep was wrong. Waiting up to 30 s costs nothing when it is prompt, which it normally is.
_until() { local end=$((SECONDS + 30)); until eval "$1"; do [ $SECONDS -ge $end ] && return 1; /bin/sleep 0.1; done; }
/bin/sleep 0.5; _sweep_run; /bin/sleep 2
check "a run's Wine helpers stay while its server runs" 'kill -0 $_A'
kill $_W; wait $_W 2>/dev/null; _until '! kill -0 $_A 2>/dev/null'
check "they are ended once the server is gone" '! kill -0 $_A 2>/dev/null'
check "another prefix's are left alone" 'kill -0 $_B'
kill -9 $_B 2>/dev/null; wait $_A $_B 2>/dev/null
_ARM="$TMP/common/Proton ARM"; mkdir -p "$_ARM/files/lib/wine/aarch64-windows"
printf '#!/bin/bash\n' > "$_ARM/proton"; chmod +x "$_ARM/proton"
_play() { _arch="$1"; (uname() { echo "$_arch"; }; VU_STEAM_COMMON="$TMP/common" vu_play_proton); }
check "ARM runs the client on ARM64 Proton" '[[ "$(_play aarch64)" == "$_ARM/proton" ]]'
check "x86 keeps GE-Proton"            '[[ "$(_play x86_64)" == *GE-Proton*/proton ]]'
rm -rf "$_ARM"
check "ARM without it falls back to GE" '[[ "$(_play aarch64)" == *GE-Proton*/proton ]]'
check "prefix=/path is used as is"     '[[ "$(VU_STEAM_PREFIX=/my/pfx; vu_apply_prefix_choice >/dev/null; echo "$VU_PREFIX")" == /my/pfx ]]'

# An installed client is replaced when VU's zip changed (an old one can crash before it updates itself).
_fetch() { ( VU_CLIENT_DIR="$TMP/fc"; _t="$1"; vu_zip_tag() { echo "$_t"; }
    pgrep() { [[ "${_RUN:-0}" == 1 ]]; }; command() { return 0; }
    curl() { : > "${@: -1}"; }; unzip() { [[ "$1" == -tq ]] || { echo got >> "$TMP/fc.log"; touch "$TMP/fc/vu.exe"; }; }
    vu_fetch_client >/dev/null 2>&1 ); }
rm -rf "$TMP/fc" "$TMP/fc.log"; _fetch A
check "fresh client is fetched, tag kept" '[[ "$(wc -l < "$TMP/fc.log")" -eq 1 && "$(cat "$TMP/fc/.powos-zip")" == A ]]'
_fetch A; _fetch ""
check "same zip or offline: kept"      '[[ "$(wc -l < "$TMP/fc.log")" -eq 1 ]]'
_RUN=1 _fetch B
check "a running client is not replaced" '[[ "$(wc -l < "$TMP/fc.log")" -eq 1 ]]'
_fetch B
check "a newer zip replaces the client" '[[ "$(wc -l < "$TMP/fc.log")" -eq 2 && "$(cat "$TMP/fc/.powos-zip")" == B ]]'

vu_write_desktop >/dev/null 2>&1
check "desktop entry written"          '[[ -f "$VU_DESKTOP" ]]'
check "desktop Exec resolves via play" 'grep -qx "Exec=powos mods vu play" "$VU_DESKTOP"'
VU_APP_RUN="$TMP" vu_write_desktop >/dev/null 2>&1
check "phone: desktop names VU's window" 'grep -qx "StartupWMClass=steam_app_0" "$VU_DESKTOP"'
check "desktop is a Game"              'grep -q "Categories=Game" "$VU_DESKTOP"'

echo
echo "-- branch verb --"

rm -f "$VU_CONF"
check "defaults to prod"               '[[ "$(vu_branch_cmd)" == "prod" ]]'
vu_branch_cmd dev >/dev/null 2>&1
check "set dev persists"               '[[ "$(vu_branch_cmd)" == "dev" ]]'
vu_branch_cmd prod >/dev/null 2>&1
check "set back to prod persists"      '[[ "$(vu_branch_cmd)" == "prod" ]]'
check "bogus branch rejected"          '! vu_branch_cmd nonsense >/dev/null 2>&1'

echo
echo "-- guard clauses (no Wine/BF3 required) --"

rm -f "$VU_CONF"
rm -rf "$VU_CLIENT_DIR"
check "activate refuses w/o client"    '! vu_activate_cmd >/dev/null 2>&1'
check "server start refuses w/o client" '! vu_server_start >/dev/null 2>&1'

mkdir -p "$VU_CLIENT_DIR"; touch "$VU_CLIENT_DIR/vu.com"
rm -f "$VU_CONF"
check "activate refuses w/o gamepath"  '! vu_activate_cmd >/dev/null 2>&1'

vu_conf_set gamepath "$TMP/bf3"
mkdir -p "$VU_INSTANCE_DIR"
check "server start refuses w/o key"   '! vu_server_start >/dev/null 2>&1'

echo
echo "-- activate: wine + PTY, VU's text decides the exit status (mocked wine/script) --"

# Mocks: `script -qfec CMD LOG` runs CMD and tees into LOG (the PTY recorder);
# GE-Proton's wine records its argv + WINEPREFIX and prints $MOCK_VU_OUT like
# vu.com; pgrep answers "EA app running?" from $MOCK_EA_RUNNING. Fake creds only.
MOCKBIN="$TMP/mockbin"; mkdir -p "$MOCKBIN"
cat > "$MOCKBIN/script" <<'M'
#!/bin/bash
cmd="${@: -2:1}"; log="${@: -1}"
echo "$*" > "$MOCK_DIR/script.argv"
bash -c "$cmd" 2>&1 | tee "$log"; exit "${PIPESTATUS[0]}"
M
cat > "$MOCKBIN/pgrep" <<'M'
#!/bin/bash
[[ "${MOCK_EA_RUNNING:-0}" == 1 ]]
M
_W="$MODLIST_COMPAT_DIR/GE-Proton11-3/files/bin/wine"
cat > "$_W" <<'M'
#!/bin/bash
if [[ "$1" == *EADesktop.exe ]]; then echo "$WINEPREFIX" > "$MOCK_DIR/ea.started"; exit 0; fi
printf '%s\n' "$@" > "$MOCK_DIR/wine.argv"; echo "$WINEPREFIX" > "$MOCK_DIR/wine.prefix"
printf '%b\r\n' "${MOCK_VU_OUT:-}"
M
chmod +x "$MOCKBIN/script" "$MOCKBIN/pgrep" "$_W"
export MOCK_DIR="$TMP/mock"; mkdir -p "$MOCK_DIR"
_OLDPATH="$PATH"; export PATH="$MOCKBIN:$PATH"
_OLDTMPDIR="${TMPDIR:-}"; export TMPDIR="$TMP/tmpd"; mkdir -p "$TMPDIR"
export VU_ACTIVATE_LOG="$TMP/vu/logs/activate.log" VU_EA_WAIT=40
_SPFX="$_SL/compatdata/1238820/pfx"
_EA="$_SPFX/drive_c/Program Files/Electronic Arts/EA Desktop/13.1.0/EA Desktop/EADesktop.exe"
mkdir -p "$(dirname "$_EA")"; touch "$_EA"
mkdir -p "$(dirname "$_EA")/zz/compatibility32"; touch "$(dirname "$_EA")/zz/compatibility32/EADesktop.exe"   # the stub
rm -f "$VU_CONF"; vu_conf_set gamepath "$_SL/common/Battlefield 3"
_REAL_LSX_UP="$(declare -f vu_lsx_up)"
vu_lsx_up() { command sleep 0.1; [[ -f "$MOCK_DIR/ea.started" || "${MOCK_EA_RUNNING:-0}" == 1 ]]; }
sleep() { :; }

check "zpath is a Windows Z: path"     '[[ "$(vu_zpath "/a/b c/d")" == "Z:\\a\\b c\\d" ]]'
check "EA app exe found in Steam pfx"  '[[ "$(vu_ea_exe "$_SPFX")" == "$_EA" ]]'

# lsx (default): EA app not running -> started in BF3's Steam prefix, then -activate -lsx -wait there.
rm -f "$MOCK_DIR"/*
_out="$(MOCK_EA_RUNNING=0 MOCK_VU_OUT="Game activated successfully." vu_activate_cmd 2>&1)"; _rc=$?
check "lsx: success text -> rc 0"      '[[ $_rc -eq 0 ]]'
check "lsx: VU line shown"             'grep -q "Game activated successfully" <<<"$_out"'
check "lsx: EA app started in Steam pfx" '[[ "$(cat "$MOCK_DIR/ea.started" 2>/dev/null)" == "$_SPFX" ]]'
check "lsx: vu.com runs in Steam pfx"  '[[ "$(cat "$MOCK_DIR/wine.prefix")" == "$_SPFX" ]]'
check "lsx: wine runs vu.com"          'grep -q "/vu.com$" "$MOCK_DIR/wine.argv"'
check "lsx: -activate -lsx -wait"      'grep -qx -- -activate "$MOCK_DIR/wine.argv" && grep -qx -- -lsx "$MOCK_DIR/wine.argv" && grep -qx -- -wait "$MOCK_DIR/wine.argv"'
check "lsx: Z: gamepath"               'grep -qxF "Z:${_SL//\//\\}\\common\\Battlefield 3" "$MOCK_DIR/wine.argv"'
check "lsx: through script (PTY), not proton run" 'grep -q -- "-qfec" "$MOCK_DIR/script.argv"'
check "lsx: output kept in the log"    'grep -q "activated successfully" "$VU_ACTIVATE_LOG"'

# Ownership failure: vu.com exits 0, we must not.
rm -f "$MOCK_DIR"/*
_out="$(MOCK_EA_RUNNING=1 MOCK_VU_OUT="Failed to activate game. Ownership of the game could not be verified." vu_activate_cmd 2>&1)"; _rc=$?
check "failure text -> rc 1 (vu.com said 0)" '[[ $_rc -eq 1 ]]'
check "failure: VU line shown"         'grep -q "Ownership of the game could not be verified" <<<"$_out"'
check "running EA app is not restarted" '[[ ! -f "$MOCK_DIR/ea.started" ]]'
_out="$(MOCK_EA_RUNNING=1 MOCK_VU_OUT="" vu_activate_cmd 2>&1)"
check "no result text -> rc 1"         '! MOCK_EA_RUNNING=1 MOCK_VU_OUT="" vu_activate_cmd >/dev/null 2>&1'

# EA app up but never answers -> plain "needs a sign-in", vu.com not run.
rm -f "$MOCK_DIR"/*
vu_lsx_up() { return 1; }
_out="$( (perr() { echo "$*"; }; plog() { echo "$*"; }; MOCK_EA_RUNNING=1 vu_activate_cmd) 2>&1)"; _rc=$?
check "EA app silent -> rc 1"          '[[ $_rc -eq 1 ]]'
check "EA app silent -> says sign in"  'grep -qi "sign-in" <<<"$_out"'
check "EA app silent -> vu.com not run" '[[ ! -f "$MOCK_DIR/wine.argv" ]]'
vu_lsx_up() { command sleep 0.1; [[ -f "$MOCK_DIR/ea.started" || "${MOCK_EA_RUNNING:-0}" == 1 ]]; }

# email: password from stdin reaches vu.com only through the environment.
rm -f "$MOCK_DIR"/*
_FAKEPW='fake-Pw 123'
_out="$(printf '%s\n' "$_FAKEPW" | MOCK_VU_OUT="An internal error occurred. The EA activation service is probably unavailable." vu_activate_cmd --email test@example.invalid --password-stdin 2>&1)"; _rc=$?
check "email: EA internal error -> rc 1" '[[ $_rc -eq 1 ]]'
check "email: -o_mail passed"          'grep -qx -- -o_mail "$MOCK_DIR/wine.argv" && grep -qx test@example.invalid "$MOCK_DIR/wine.argv"'
check "email: -o_pass from stdin"      'grep -qx -- -o_pass "$MOCK_DIR/wine.argv" && grep -qxF "$_FAKEPW" "$MOCK_DIR/wine.argv"'
check "email: password not in script argv" '! grep -qF "$_FAKEPW" "$MOCK_DIR/script.argv"'
check "email: password not in the log" '! grep -qF "$_FAKEPW" "$VU_ACTIVATE_LOG"'
check "email: no launcher left behind" '[[ -z "$(ls -A "$TMPDIR")" ]]'
check "email: runs in VU's prefix"     '[[ "$(cat "$MOCK_DIR/wine.prefix")" == "$VU_PREFIX/pfx" ]]'
check "email w/o --password-stdin refused" '! vu_activate_cmd --email test@example.invalid </dev/null >/dev/null 2>&1'
check "--password argv refused"        '! vu_activate_cmd --email test@example.invalid --password x >/dev/null 2>&1'

rm -f "$MOCK_DIR"/*
_out="$(MOCK_VU_OUT="Game activated successfully." vu_activate_cmd --token fake-token 2>&1)"; _rc=$?
check "token: -ea_token, rc 0"         '[[ $_rc -eq 0 ]] && grep -qx -- -ea_token "$MOCK_DIR/wine.argv" && grep -qx fake-token "$MOCK_DIR/wine.argv"'
check "activate --help documents --password-stdin" 'vu_activate_cmd --help | grep -q -- --password-stdin'

export PATH="$_OLDPATH" TMPDIR="$_OLDTMPDIR"; unset -f sleep; eval "$_REAL_LSX_UP"
rm -f "$VU_CONF"; vu_conf_set gamepath "$TMP/bf3"

echo
echo "-- status renders without crashing in every state --"

check "status runs clean (bare)"       'vu_status_cmd >/dev/null 2>&1'
check "server status runs clean"       'vu_server_status >/dev/null 2>&1'
rm -rf "$VU_CLIENT_DIR" "$VU_PREFIX"; rm -f "$VU_CONF"
check "status runs clean (nothing set)" 'vu_status_cmd >/dev/null 2>&1'
# Capture first: `cmd | grep -q` exits the pipeline 141 under pipefail because
# grep -q closes the pipe before the producer finishes writing.
STATUS_OUT="$(vu_status_cmd 2>/dev/null)"
check "status mentions d3dcompiler"    'grep -q d3dcompiler <<< "$STATUS_OUT"'

echo
echo "-- uninstall semantics --"

mkdir -p "$VU_CLIENT_DIR" "$VU_INSTANCE_DIR" "$VU_PREFIX" "$(dirname "$VU_WRAPPER")"
touch "$VU_CLIENT_DIR/vu.com" "$VU_INSTANCE_DIR/server.key" "$VU_WRAPPER"
vu_conf_set gamepath "$TMP/bf3"
vu_uninstall_cmd >/dev/null 2>&1
check "uninstall removes client"       '[[ ! -d "$VU_CLIENT_DIR" ]]'
check "uninstall removes prefix"       '[[ ! -d "$VU_PREFIX" ]]'
check "uninstall removes wrapper"      '[[ ! -f "$VU_WRAPPER" ]]'
check "uninstall KEEPS server.key"     '[[ -f "$VU_INSTANCE_DIR/server.key" ]]'
check "uninstall KEEPS config"         '[[ -f "$VU_CONF" ]]'

vu_uninstall_cmd --purge >/dev/null 2>&1
check "--purge removes instance dir"   '[[ ! -d "$VU_INSTANCE_DIR" ]]'
check "--purge removes config"         '[[ ! -f "$VU_CONF" ]]'

echo
echo "-- help is the agent's instruction manual, so it must be complete --"

HELP="$(vu_help 2>/dev/null)"
for verb in install activate d3dcompiler branch play server status uninstall; do
    check "help documents '$verb'"     'grep -q "powos mods vu $verb" <<< "$HELP"'
done
check "help states d3dcompiler is EVERY branch" 'grep -qi "every branch" <<< "$HELP"'
check "help lists the harmony port"    'grep -q "7948" <<< "$HELP"'
check "help lists the frostbite port"  'grep -q "25200" <<< "$HELP"'
check "help lists the rcon port"       'grep -q "47200" <<< "$HELP"'
check "help links the docs"            'grep -q "docs.veniceunleashed.net" <<< "$HELP"'

echo
echo "-- server mods: identification + ModList wiring (no network) --"

# Isolated mod sandbox; reassign the globals the mod functions read.
MODTEST="$TMP/modtest"
VU_MODS_DIR="$MODTEST/Admin/Mods"
VU_MODLIST="$MODTEST/Admin/ModList.txt"
_mreset() { rm -rf "$MODTEST"; mkdir -p "$VU_MODS_DIR"; }

# A repo that ships ONE mod, and one that ships TWO.
SINGLE="$TMP/src-single"; mkdir -p "$SINGLE/ext"
echo '{"Name":"SoloMod","Version":"1.0.0"}' > "$SINGLE/mod.json"
MULTI="$TMP/src-multi"; mkdir -p "$MULTI/ModA/ext" "$MULTI/ModB/ext"
echo '{"Name":"ModA","Version":"1.0.0"}' > "$MULTI/ModA/mod.json"
echo '{"name":"ModB","Version":"2.0.0"}' > "$MULTI/ModB/mod.json"   # lowercase key

# mod.json name extraction (VU uses "Name"; tolerate "name")
check "modjson_name reads Name"        '[[ "$(vu_modjson_name "$SINGLE/mod.json")" == "SoloMod" ]]'
check "modjson_name reads lowercase"   '[[ "$(vu_modjson_name "$MULTI/ModB/mod.json")" == "ModB" ]]'
check "modjson_name empty on missing"  '[[ -z "$(vu_modjson_name "$TMP/nope.json" 2>/dev/null)" ]]'

# discovery
check "find_mods: one in single repo"  '[[ "$(vu_find_mods "$SINGLE" | wc -l)" -eq 1 ]]'
check "find_mods: two in multi repo"   '[[ "$(vu_find_mods "$MULTI" | wc -l)" -eq 2 ]]'
check "find_mods: none in empty tree"  '[[ -z "$(vu_find_mods "$TMP/home")" ]]'

# single-mod install auto-selects, places files, and enables in ModList
_mreset
check "install single: rc 0"           'vu_mod_install_cmd "$SINGLE" </dev/null'
check "install single: folder placed"  '[[ -f "$VU_MODS_DIR/SoloMod/mod.json" ]]'
check "install single: provenance kept" '[[ -f "$VU_MODS_DIR/SoloMod/.powos-source" ]]'
check "install single: enabled in list" 'vu_modlist_has SoloMod'

# THE CONSTRAINT: a multi-mod repo, non-interactive, no selection → refuse,
# install NOTHING (never auto-all).
_mreset
check "multi w/o selection: refuses"   '! vu_mod_install_cmd "$MULTI" </dev/null 2>/dev/null'
check "multi w/o selection: installs nothing" '[[ -z "$(ls -A "$VU_MODS_DIR")" ]]'

# --only selection installs ONLY that mod
_mreset
vu_mod_install_cmd "$MULTI" --only ModB </dev/null >/dev/null 2>&1
check "--only ModB: placed"            '[[ -d "$VU_MODS_DIR/ModB" ]]'
check "--only ModB: ModA NOT placed"  '[[ ! -d "$VU_MODS_DIR/ModA" ]]'
check "--only ModB: only ModB enabled" 'vu_modlist_has ModB && ! vu_modlist_has ModA'

# unknown name is an error, not a silent no-op
_mreset
check "unknown --only name errors"     '! vu_mod_install_cmd "$MULTI" --only Nope </dev/null 2>/dev/null'
check "stray positional is rejected"   '! vu_mod_install_cmd "$MULTI" ModA ModB </dev/null 2>/dev/null'

# --all is the explicit opt-in to take everything
_mreset
vu_mod_install_cmd "$MULTI" --all </dev/null >/dev/null 2>&1
check "--all: both placed"             '[[ -d "$VU_MODS_DIR/ModA" && -d "$VU_MODS_DIR/ModB" ]]'

# --disabled places files but leaves ModList untouched
_mreset
vu_mod_install_cmd "$SINGLE" --disabled </dev/null >/dev/null 2>&1
check "--disabled: placed"             '[[ -d "$VU_MODS_DIR/SoloMod" ]]'
check "--disabled: NOT in ModList"     '! vu_modlist_has SoloMod'

# enable / disable / remove lifecycle
check "enable adds to ModList"         'vu_mod_enable_cmd SoloMod >/dev/null && vu_modlist_has SoloMod'
check "disable keeps folder"           'vu_mod_disable_cmd SoloMod >/dev/null && ! vu_modlist_has SoloMod && [[ -d "$VU_MODS_DIR/SoloMod" ]]'
check "remove deletes folder"          'vu_mod_remove_cmd SoloMod >/dev/null && [[ ! -d "$VU_MODS_DIR/SoloMod" ]]'

# ModList is idempotent (no duplicate lines)
_mreset; vu_modlist_add Dup; vu_modlist_add Dup
check "modlist add is idempotent"      '[[ "$(grep -c "^Dup$" "$VU_MODLIST")" -eq 1 ]]'

# not-a-mod source is rejected
_mreset; mkdir -p "$TMP/notamod"; echo hi > "$TMP/notamod/readme.txt"
check "rejects source with no mod.json" '! vu_mod_install_cmd "$TMP/notamod" </dev/null 2>/dev/null'

# mod help + parent help document the surface (help<->dispatch contract)
MHELP="$(vu_mod_help 2>/dev/null)"
for v in install list enable disable remove update; do
    check "mod help documents '$v'"    'grep -q "$v" <<< "$MHELP"'
done
check "mod help explains gh: source"   'grep -q "gh:owner/repo" <<< "$MHELP"'
check "mod help explains choose-not-all" 'grep -qi "never" <<< "$MHELP" || grep -qi "not installed wholesale" <<< "$MHELP"'
check "mod help header is 'vu mod' not 'server mod'" 'grep -q "powos mods vu mod" <<< "$MHELP" && ! grep -q "server mod" <<< "$MHELP"'
check "main help documents 'vu mod'"   'grep -q "powos mods vu mod" <<< "$(vu_help)"'
check "server help points at 'vu mod'"  'grep -q "vu mod" <<< "$(vu_server_help)"'
check "vu mod dispatches (real path)"   'vu_mod_cmd help >/dev/null 2>&1'

echo
echo "-- tool-registry wiring in install.sh --"

if [[ -f "$INSTALL_LIB" ]]; then
    # install.sh defines MODS_* paths against $HOME; sandbox them.
    ( export HOME="$TMP/home"; mkdir -p "$HOME"
      source "$INSTALL_LIB" >/dev/null 2>&1
      t=0
      known="$(mods_known_tools)"
      grep -q venice-unleashed <<< "$known" || t=1
      [[ "$(mods_normalize_name vu)" == "venice-unleashed" ]] || t=1
      [[ "$(mods_normalize_name venice)" == "venice-unleashed" ]] || t=1
      [[ "$(mods_normalize_name "venice unleashed")" == "venice-unleashed" ]] || t=1
      [[ "$(mods_binary_of venice-unleashed)" == *venice-unleashed ]] || t=1
      exit $t )
    check "install.sh registers venice-unleashed" '[[ $? -eq 0 ]]'
else
    skip "install.sh not found — registry wiring untested"
fi

echo
echo "== Results: $PASS passed, $FAIL failed, $SKIP skipped =="
if [[ $FAIL -gt 0 ]]; then echo "TESTS FAILED"; exit 1; fi
echo "ALL TESTS PASSED"
