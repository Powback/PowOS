#!/usr/bin/env bash
# The phone's pull updates (docs/PHONE-UPDATES.md): lib/phone-update.sh's decisions with pacman stubbed, and
# tools/phone-files.sh's map of the session files powos-core packages.
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
# The unit manifests are private fleet state (Powback/powos-fleet), linked at <PowOS>/units by
# `powos units fleet sync`; a checkout without them (CI, a fresh clone) cannot run this test.
[ -d "$ROOT/units" ] || { echo "SKIP - no fleet manifests at <PowOS>/units (private repo; powos units fleet sync)"; exit 0; }
fail=0
ok() { echo "  ok: $1"; }
bad() { echo "  FAIL: $1"; fail=1; }

# 1. The session map: every file install-powos-android.sh installs from session/, shims/, play/ - and each exists.
map=$("$ROOT/targets/android/tools/phone-files.sh")
n=$(printf '%s\n' "$map" | grep -c .)
[ "$n" -ge 30 ] && ok "phone-files.sh maps $n files" || bad "phone-files.sh maps only $n files"
miss=$(printf '%s\n' "$map" | while read -r m src dest; do [ -f "$ROOT/targets/android/$src" ] || echo "$src"; case "$dest" in /*) ;; *) echo "relative $dest" ;; esac; done)
[ -z "$miss" ] && ok "every mapped source exists, every destination is absolute" || bad "map: $miss"
printf '%s\n' "$map" | grep -q '^755 session/powos-open-task /usr/local/bin/powos-open-task$' && ok "powos-open-task mapped" || bad "powos-open-task not mapped"
# The Claude endpoint shell file and its unit (repo files outside targets/android) reach installed phones via
# powos-core, not only a fresh base (11-11: the razr's base predates them and a new base is for fresh installs only).
printf '%s\n' "$map" | grep -q '^644 \.\./\.\./config/etc/profile.d/45-powos-claude-endpoint.sh /etc/profile.d/45-powos-claude-endpoint.sh$' \
  && ok "claude endpoint profile.d mapped" || bad "claude endpoint profile.d not in powos-core"
printf '%s\n' "$map" | grep -q '^644 \.\./\.\./units/phone/claude-code.json /etc/powos/units.d/claude-code.json$' \
  && ok "claude-code unit mapped" || bad "claude-code unit not in powos-core"
# Every ../../ source lies under a path build-powos-core.sh archives, or makepkg can't find it.
paths=$(sed -n '/^PATHS=(/,/)/p' "$ROOT/targets/android/build-powos-core.sh" | tr -d '()' | sed 's/^PATHS=//')
unarch=$(printf '%s\n' "$map" | awk '$2 ~ /^\.\.\/\.\.\//{print substr($2,7)}' | while read -r s; do
  hit=""; for p in $paths; do case "$s" in "$p"|"$p"/*) hit=1 ;; esac; done; [ -n "$hit" ] || echo "$s"; done)
[ -z "$unarch" ] && ok "every repo-root source is archived" || bad "not in PATHS: $unarch"

# 2. phone-update.sh with pacman, pgrep, vercmp and sudo stubbed.
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
mkdir -p "$T/bin"
cat > "$T/bin/pacman" <<'S'
#!/bin/sh
echo "pacman $*" >> "$LOG"
case "$*" in
  "-Q powos-core") [ -n "${HAVE:-}" ] && echo "powos-core $HAVE" && exit 0; exit 1 ;;
  *"-Si powos-core"*) echo "Version         : ${REPO:-}"; [ -n "${REPO:-}" ] ;;
  *) exit 0 ;;
esac
S
cat > "$T/bin/pgrep" <<'S'
#!/bin/sh
case "$*" in "-x pacman") [ -n "${PACMAN_RUNS:-}" ] ;; *) [ -n "${GAME:-}" ] ;; esac
S
cat > "$T/bin/vercmp" <<'S'
#!/bin/sh
[ "$1" = "$2" ] && { echo 0; exit; }; [ "$(printf '%s\n%s\n' "$1" "$2" | sort -V | tail -1)" = "$1" ] && echo 1 || echo -1
S
# sudo: phone-update.sh prefixes pacman with it when not root. The tier1 container is root (no sudo); CI's runner is
# not, and its real sudo resets PATH (secure_path), so pacman ran unstubbed and every decision failed (11-13). The
# stand-in runs the command as is, under the stubbed PATH.
cat > "$T/bin/sudo" <<'S'
#!/bin/sh
exec "$@"
S
chmod +x "$T/bin/"*
printf '[options]\n\n[powos]\nServer = http://x\n' > "$T/conf"
run() { : > "$T/log"; env PATH="$T/bin:$PATH" LOG="$T/log" TMPDIR="$T" POWOS_UPDATE_CONF="$T/conf" POWOS_PACMAN_LOCK="$T/db.lck" POWOS_UPDATE_FAILURES="$T/failures" "$@" sh "$ROOT/lib/phone-update.sh" ${ARGS:-}; }

: > "$T/db.lck"; out=$(run HAVE=3500.gaaa-1 REPO=3517.gbbb-1)
[ ! -e "$T/db.lck" ] && ok "a stale pacman lock is removed" || bad "stale lock left"
grep -q -- "-Syu --noconfirm --ignore powos-core" "$T/log" && ok "upgrades from [powos]" || bad "no -Syu: $(cat "$T/log")"
grep -q -- "-S --noconfirm --overwrite \* powos-core" "$T/log" && ok "a newer powos-core is installed" || bad "newer powos-core not installed: $(cat "$T/log")"
echo "$out" | grep -q '^#done ok$' && ok "#done ok" || bad "no #done ok: $out"

: > "$T/db.lck"; run PACMAN_RUNS=1 HAVE=1-1 REPO=1-1 >/dev/null
[ -e "$T/db.lck" ] && ok "a live pacman's lock stays" || bad "removed a live pacman's lock"
rm -f "$T/db.lck"
grep -q -- "--overwrite" "$T/log" && bad "reinstalled an equal powos-core" || ok "an equal powos-core stays"

run HAVE=3517.gbbb-2 REPO=3517.gbbb-1 >/dev/null
grep -q -- "--overwrite" "$T/log" && bad "downgraded powos-core" || ok "never a downgrade"

run REPO=3517.gbbb-1 >/dev/null
grep -q -- "-S --noconfirm --overwrite \* powos-core" "$T/log" && ok "a missing powos-core is installed" || bad "missing powos-core not installed"

out=$(run GAME=1 REPO=2-1)
{ echo "$out" | grep -q '^#done game$' && [ ! -s "$T/log" ]; } && ok "nothing while a game runs" || bad "updated under a game: $out / $(cat "$T/log")"
out=$(ARGS=--force run GAME=1 REPO=2-1)
grep -q -- "-Syu" "$T/log" && ok "--force updates anyway" || bad "--force didn't"

out=$(ARGS=--check run HAVE=1-1 REPO=2-1)
{ grep -q -- "--dbpath" "$T/log" && ! grep -q -- "-Syu\|--overwrite" "$T/log"; } && ok "--check uses a private database copy only" || bad "--check: $(cat "$T/log")"

ARGS=--system run HAVE=1-1 REPO=1-1 >/dev/null
grep -q -- "--config $T/powos-full-pacman.conf -Syu" "$T/log" && ok "--system: the full config" || bad "--system: $(cat "$T/log")"

# Off the LAN on the VPN (issue #2): android.pow doesn't resolve -> pacman downloads with the name pinned to the hub.
cat > "$T/bin/getent" <<'S'
#!/bin/sh
[ -n "${RESOLVES:-}" ]
S
printf '#!/bin/sh\nexit 0\n' > "$T/bin/curl"; chmod +x "$T/bin/getent" "$T/bin/curl"
printf '[options]\n\n[powos]\nServer = http://android.pow/apk/repo\n' > "$T/conf"
out=$(run REPO=1-1 HAVE=1-1)
{ grep -q -- "--config $T/powos-pinned-pacman.conf -Syu" "$T/log" && grep -q '^XferCommand = .*--resolve android.pow:80:192.168.50.100 ' "$T/powos-pinned-pacman.conf"; } &&
  ok "unresolvable store: pacman via the hub's address" || bad "no hub fallback: $out / $(cat "$T/log")"
rm -f "$T/powos-pinned-pacman.conf"; run RESOLVES=1 REPO=1-1 HAVE=1-1 >/dev/null
grep -q -- "--config $T/conf -Syu" "$T/log" && ok "a resolving store: the plain config" || bad "pinned while it resolves: $(cat "$T/log")"
printf '[options]\n\n[powos]\nServer = http://x\n' > "$T/conf"

# The base catch-up (gh#13, razr 11-10: an old base without SpacetimeDB): what phone-base-sync.py names is reinstalled -
# [powos]'s from [powos], Arch's only at the installed version, the rest left for its pack.
printf 'import sys\nprint("" if "--away" in sys.argv else "spacetimedb\\ntmux\\nghost\\nnewer")\n' > "$T/sync"   # run with python3
cat > "$T/bin/pacman" <<'S'
#!/bin/sh
echo "pacman $*" >> "$LOG"
case "$*" in
  "-Q powos-core") exit 1 ;;
  *"-Si powos-core"*) exit 1 ;;
  *"--config"*"-Si spacetimedb") exit 0 ;;
  *"--config"*"-Si "*) exit 1 ;;
  "-Si tmux") echo "Version         : 3.5-1" ;;
  "-Q tmux") echo "tmux 3.5-1" ;;
  "-Si newer") echo "Version         : 2-1" ;;
  "-Q newer") echo "newer 1-1" ;;
  "-Si "*|"-Q "*) exit 1 ;;
  *) exit 0 ;;
esac
S
chmod +x "$T/bin/pacman"
out=$(run POWOS_BASE_SYNC="$T/sync")
grep -q -- "--config $T/conf -S --noconfirm spacetimedb$" "$T/log" && ok "base: spacetimedb back from [powos]" || bad "base: $(cat "$T/log")"
grep -qx -- "pacman -S --noconfirm tmux" "$T/log" && ok "base: tmux at its installed version" || bad "base tmux: $(cat "$T/log")"
{ ! grep -q -- "-S --noconfirm.*\(ghost\|newer\)" "$T/log" && echo "$out" | grep -q "ghost isn't in this image's base" && echo "$out" | grep -q "newer isn't"; } &&
  ok "base: no upgrade, no unknown package - left for its pack" || bad "base others: $out / $(cat "$T/log")"
echo "$out" | grep -q '^#step base$' && ok "base: a progress step" || bad "no #step base"
out=$(ARGS=--check run POWOS_BASE_SYNC="$T/sync")
grep -q -- "-S --noconfirm spacetimedb" "$T/log" && bad "--check reinstalled" || ok "--check changes no base"

# Non-root package selection (11-25 S25: steam pkgrel 50 reached a phone without the gaming pack): [powos] packages
# whose pack isn't added are --ignore'd; one not from [powos] isn't named (the command line stays short).
printf 'import sys\nprint("steam\\nsocat\\nbrave" if "--away" in sys.argv else "")\n' > "$T/sync"
cat > "$T/bin/pacman" <<'S'
#!/bin/sh
echo "pacman $*" >> "$LOG"
case "$*" in
  *"-Slq powos") printf 'steam\nsocat\nkwin\npowos-core\n' ;;
  "-Q powos-core") exit 1 ;; *"-Si powos-core"*) exit 1 ;;
  *) exit 0 ;;
esac
S
out=$(run POWOS_BASE_SYNC="$T/sync")
grep -q -- "-Syu --noconfirm --ignore powos-core,steam,socat$" "$T/log" && ok "non-root: packs not added aren't upgraded" || bad "away: $(grep -- -Syu "$T/log")"
printf 'import sys\nprint("")\n' > "$T/sync"; run POWOS_BASE_SYNC="$T/sync" >/dev/null
grep -q -- "-Syu --noconfirm --ignore powos-core$" "$T/log" && ok "a full rootfs / every pack added: nothing ignored" || bad "full: $(grep -- -Syu "$T/log")"

# The base step's failures (11-25 S25 "failed to install some linux updates"): Arch Linux ARM dropped the installed
# version (404). fzf's current one needs nothing else -> taken from a private fresh db; gum's needs a newer glibc -> not
# taken, named with the reason, backed off; one package failing doesn't stop the next.
printf 'import sys\nprint("" if "--away" in sys.argv else "gum\\nfzf\\ntmux")\n' > "$T/sync"
cat > "$T/bin/pacman" <<'S'
#!/bin/sh
echo "pacman $*" >> "$LOG"
case "$*" in
  "-Q powos-core") exit 1 ;; *"-Si powos-core"*) exit 1 ;;
  *"--config"*"-Si "*) exit 1 ;;
  "-Si "*) echo "Version         : 1-1" ;;
  "-Q "*) echo "${3:-x} 1-1" ;;
  "-S --noconfirm gum"|"-S --noconfirm fzf") echo "error: failed retrieving file '$3-1-1-aarch64.pkg.tar.xz' from mirror : The requested URL returned error: 404"; exit 1 ;;
  *"--print"*"gum") printf 'glibc\ngum\n' ;;
  *"--print"*"fzf") echo fzf ;;
  *) exit 0 ;;
esac
S
printf '#!/bin/sh\necho "progress $*" >> "$LOG"\n' > "$T/bin/powos-progress"; chmod +x "$T/bin/pacman" "$T/bin/powos-progress"
rm -f "$T/failures"
out=$(run POWOS_BASE_SYNC="$T/sync" POWOS_UPDATE_NOW=1000)
grep -q -- "-S --noconfirm --dbpath .*fzf$" "$T/log" && ok "base: a dropped version -> the mirror's, when it changes nothing else" || bad "fzf: $(cat "$T/log")"
grep -q -- "-S --noconfirm --dbpath .*gum$" "$T/log" && bad "gum taken with a partial upgrade" || ok "base: never a partial upgrade (gum needs glibc)"
grep -qx -- "pacman -S --noconfirm tmux" "$T/log" && ok "base: a failure doesn't stop the next package" || bad "tmux not tried: $(cat "$T/log")"
echo "$out" | grep -q '^#fail gum .*needs other upgrades (glibc,gum)' && ok "base: #fail names the package and why" || bad "no #fail gum: $out"
echo "$out" | grep -q '^#done fail$' && ok "base: the run says it failed" || bad "no #done fail"
grep -q "progress base-sync failed" "$T/log" && bad "the app's run posted its own failure notification too" || ok "the app's run: one notification (the app's)"
awk -F'\t' '$1 == "gum" && $2 == 1 && $3 == 2800 && $4 ~ /Settings > Storage/' "$T/failures" | grep -q . && ok "failures file: gum, try 1, next in 30 min" || bad "failures: $(cat "$T/failures")"
grep -q "^fzf\|^tmux" "$T/failures" && bad "a success left a failure line" || ok "successes leave no line"
out=$(run POWOS_BASE_SYNC="$T/sync" POWOS_UPDATE_NOW=2000)
{ ! grep -q -- "-S --noconfirm gum" "$T/log" && echo "$out" | grep -q "gum failed before"; } && ok "backoff: gum waits" || bad "gum retried in its backoff: $(cat "$T/log")"
out=$(ARGS="--session --retry" run POWOS_BASE_SYNC="$T/sync" POWOS_UPDATE_NOW=2000)
grep -q -- "-S --noconfirm gum" "$T/log" && ok "--retry: tried now" || bad "--retry didn't"
grep -q "progress base-sync failed Couldn't add gum (the mirror no longer has its version" "$T/log" && ok "the session's run: a failure notification naming gum and why" || bad "session note: $(grep progress "$T/log")"
awk -F'\t' '$1 == "gum" && $2 == 2 && $3 == 5600' "$T/failures" | grep -q . && ok "backoff doubles (1 h)" || bad "backoff: $(cat "$T/failures")"
rm -f "$T/bin/powos-progress"

# 3. `powos update` on a phone goes to it.
grep -q 'phone-update.sh" --check' "$ROOT/bin/powos" && ok "powos update check -> phone-update.sh" || bad "bin/powos doesn't route the phone"
exit $fail
