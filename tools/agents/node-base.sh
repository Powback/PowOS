#!/usr/bin/env bash
# The shared shell/node_modules every checkout links to, one install per shell/package-lock.json.
#   node-base.sh link <checkout>   make sure the install for <checkout>/shell/package-lock.json exists (npm ci once,
#                                  under a lock), then point <checkout>/shell/node_modules at it. Prints its path.
#                                  Replaces a missing or stale link; never touches a real node_modules directory.
#   node-base.sh path <checkout>   the install's path for that lock (exists or not)
#   node-base.sh gc [--dry-run]    remove installs no checkout links to (worktrees under $POWOS_WT_ROOT and
#                                  $POWOS_RUN_ROOT, the repo's .claude/worktrees) and that aren't origin/main's lock;
#                                  never the key in use, never one younger than an hour, never anything outside
#                                  $POWOS_NODE_BASE. tools/agents/worktree.sh gc runs it.
# Layout: $POWOS_NODE_BASE (default $POWOS_RUN_ROOT/node-base, ~/pw/node-base)/<lockhash>/node_modules.
#
# WHY (12-09): worktree.sh new, ship.sh and the verify runner linked shell/node_modules from the powos-multiplatform
# checkout; that checkout was retired, every new worktree got no node_modules, and shell/dev/gate.sh skipped tsc
# without failing - agents' gates passed with no type-checking at all. The install is now keyed by the lock's
# content: a lock bump gets its own install beside the old one, and checkouts still on the old lock keep theirs.
set -euo pipefail
RUN_ROOT=${POWOS_RUN_ROOT:-$HOME/pw}
NB=${POWOS_NODE_BASE:-$RUN_ROOT/node-base}

key_of() {  # key_of <lockfile>
  shasum "$1" | cut -c1-16
}
lock_of() {  # lock_of <checkout>: its shell/package-lock.json, or fails loudly
  local f=$1/shell/package-lock.json
  [ -f "$f" ] || { echo "node-base.sh: no $f" >&2; return 1; }
  echo "$f"
}
alive() { [ -n "${1:-}" ] && kill -0 "$1" 2>/dev/null; }

# ensure_install <checkout> <key>: npm ci into $NB/<key>, once. A lock file created by bash's own noclobber open
# (O_EXCL; macOS has no flock) holds out a second installer, which waits and then uses the first one's result; a dead
# holder's lock is taken over. Not `mkdir`: Ubuntu 26.04's Rust coreutils mkdir isn't exclusive under a race (both of
# two racing mkdirs succeeded 47 times in 200; CI 12-10 ran npm ci twice), and the pid is in the file from the start.
ensure_install() {
  local c=$1 key=$2 dst=$NB/$2 lk=$NB/.lock-$2 waited=0
  mkdir -p "$NB"
  until (set -C; echo $$ > "$lk") 2>/dev/null; do
    [ -d "$dst/node_modules" ] && return 0
    if ! alive "$(cat "$lk" 2>/dev/null)" && [ "$waited" -ge 2 ]; then
      echo "node-base: $lk's holder ($(cat "$lk" 2>/dev/null || echo 'no pid')) is gone - taking the lock over" >&2
      rm -f "$lk"; continue
    fi
    [ "$waited" -gt 0 ] || echo "node-base: another checkout is installing $key - waiting" >&2
    [ "$waited" -lt "${POWOS_NODE_BASE_WAIT_S:-900}" ] || { echo "node-base: gave up waiting for $lk" >&2; return 1; }
    sleep 1; waited=$((waited + 1))
  done
  trap 'rm -f "$lk"' EXIT
  local rc=0
  [ -d "$dst/node_modules" ] || npm_ci "$c" "$key" || rc=$?   # skipped: installed while we waited for the lock
  rm -f "$lk"; trap - EXIT
  return $rc
}
npm_ci() {  # npm_ci <checkout> <key>
  local c=$1 key=$2 tmp=$NB/.tmp-$2-$$
  rm -rf "$tmp"; mkdir -p "$tmp"
  cp "$c/shell/package.json" "$c/shell/package-lock.json" "$tmp/"
  [ ! -f "$c/shell/.npmrc" ] || cp "$c/shell/.npmrc" "$tmp/"
  echo "node-base: npm ci for lock $key (once per lock; later checkouts link it)" >&2
  if ! (cd "$tmp" && ${POWOS_NODE_BASE_NPM:-npm} ci --no-audit --no-fund --ignore-scripts --prefer-offline > "$tmp/install.log" 2>&1) ||
     [ ! -x "$tmp/node_modules/.bin/tsc" ]; then
    echo "node-base: npm ci failed for $key - log: $tmp/install.log" >&2; tail -5 "$tmp/install.log" >&2 || true
    return 1
  fi
  mv "$tmp" "$dst"   # one rename: $dst exists only complete
}

case "${1:-}" in
path)
  c=$(cd "${2:?checkout}" && pwd); l=$(lock_of "$c"); echo "$NB/$(key_of "$l")/node_modules" ;;
link)
  c=$(cd "${2:?checkout}" && pwd); l=$(lock_of "$c"); key=$(key_of "$l")
  ensure_install "$c" "$key"
  t=$NB/$key/node_modules nm=$c/shell/node_modules
  if [ -L "$nm" ] || [ ! -e "$nm" ]; then
    [ "$(readlink "$nm" 2>/dev/null)" = "$t" ] || ln -sfn "$t" "$nm"
  else
    echo "node-base: $nm is a real directory - left as is (rm -rf it to use the shared install)" >&2
  fi
  [ -x "$nm/.bin/tsc" ] || { echo "node-base: $nm has no .bin/tsc" >&2; exit 1; }
  echo "$t" ;;
gc)
  dry=; [ "${2:-}" = --dry-run ] && dry=1
  [ -d "$NB" ] || exit 0
  nbp=$(cd "$NB" && pwd -P)
  repo=; gcd=$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null) && repo=$(dirname "$gcd")
  # Every key a checkout links to, and origin/main's (the next `new` uses it).
  used=" "
  for nm in "${POWOS_WT_ROOT:-$HOME/pw}"/*/shell/node_modules "$RUN_ROOT"/*/shell/node_modules \
            ${repo:+"$repo"/.claude/worktrees/*/shell/node_modules} ${repo:+"$repo/shell/node_modules"}; do
    [ -L "$nm" ] || continue
    t=$(readlink "$nm")
    for p in "$NB" "$nbp"; do case $t in "$p"/*) k=${t#"$p"/}; used+="${k%%/*} " ;; esac; done
  done
  if [ -n "$repo" ] && git -C "$repo" show "origin/${POWOS_BASE:-main}:shell/package-lock.json" > "${TMPDIR:-/tmp}/nb-lock.$$" 2>/dev/null; then
    used+="$(key_of "${TMPDIR:-/tmp}/nb-lock.$$") "
  fi
  rm -f "${TMPDIR:-/tmp}/nb-lock.$$"
  now=$(date +%s)
  for d in "$NB"/*/ "$NB"/.tmp-*/; do
    d=${d%/}; [ -d "$d" ] || continue; k=$(basename "$d")
    # GNU stat first: on Linux `stat -f` is --file-system and `%m` prints "?" with rc 0, so a BSD-first order
    # never fell through and the age was garbage (CI, 12-09). BSD stat (macOS) rejects -c and takes the fallback.
    age=$(( now - $(stat -c %Y "$d" 2>/dev/null || stat -f %m "$d") ))
    [ "$age" -ge 3600 ] || continue
    case $k in
      .tmp-*) pid=${k##*-}; alive "$pid" && continue ;;   # an install in progress
      *) case $used in *" $k "*) continue ;; esac
         [ ! -e "$NB/.lock-$k" ] || continue ;;
    esac
    if [ -n "$dry" ]; then echo "node-base: would remove $k"
    else rm -rf "$d" && echo "node-base: removed $k (no checkout links to it)"; fi
  done ;;
*) sed -n '2,15p' "$0"; exit 1 ;;
esac
