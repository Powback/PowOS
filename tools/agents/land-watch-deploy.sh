#!/bin/bash
# tools/agents/land-watch-deploy.sh [install|remove|status|run|list] (Mac): committed agent work auto-lands - the launchd
# agent com.powos.land-watch (every 60 s; its plist next to this; unit units/mac/land-watch-mac.json) runs
# tools/agents/land-watch, which lands a worktree's committed work once its oldest unlanded commit is 8+ min old.
#   install  the plist into ~/Library/LaunchAgents (paths filled in), (re)loaded - it runs one pass at load
#   remove   unloaded and its plist deleted (~/.cache/powos-land-watch.log kept)
#   status   launchd's view of it and the last log lines
#   run      one pass now;  list  what a pass would do, touching nothing
#   tick     what launchd runs: fetch, take origin's CURRENT land-watch + land.sh (git show, like board-sweep.sh does for
#            its CLI - a fix on main reaches the next pass without any checkout moving), run one pass with them
# powos-units: deploy host=mac
set -euo pipefail
L=com.powos.land-watch
here=$(cd "$(dirname "$0")" && pwd -P)
# The repo whose agent worktrees it lands (git commands only - its own checkout is never touched); the scripts that
# run come from origin/main each tick, copied into $S - never a worktree that may be removed.
R=${POWOS_REPO:-$HOME/Projects/PowOS}
S=$HOME/.cache/powos-land-watch
BASE=${POWOS_BASE:-main}
P=$HOME/Library/LaunchAgents/$L.plist
D=user/$(id -u)
case "${1:-install}" in
install)
  git -C "$R" fetch -q origin "$BASE"
  git -C "$R" cat-file -e "origin/$BASE:tools/agents/land-watch" 2>/dev/null || { echo "land-watch-deploy: origin/$BASE has no tools/agents/land-watch yet (land it first)"; exit 1; }
  mkdir -p "$S" "$HOME/Library/LaunchAgents"
  cp "$here/land-watch-deploy.sh" "$S/land-watch-deploy.sh"   # the launchd entry point: stable, outside any checkout
  # powos-units: ~/Library/LaunchAgents/com.powos.land-watch.plist
  sed -e "s#@HOME@#$HOME#g" -e "s#@R@#$R#g" "$here/$L.plist" > "$P"
  plutil -lint "$P" >/dev/null
  launchctl bootout "$D/$L" 2>/dev/null || true
  launchctl bootstrap "$D" "$P"
  echo "installed $L (every 60 s; origin/$BASE's land-watch, worktrees of $R)" ;;
remove)
  launchctl bootout "$D/$L" 2>/dev/null || true
  rm -f "$P"; echo "removed $L" ;;
status)
  launchctl print "$D/$L" 2>/dev/null | grep -E "state|last exit|runs" || echo "$L not loaded"
  tail -5 "$HOME/.cache/powos-land-watch/launchd.err" 2>/dev/null || true
  tail -10 "$HOME/.cache/powos-land-watch.log" 2>/dev/null || true ;;
tick)
  mkdir -p "$S"
  git -C "$R" fetch -q origin "$BASE" 2>/dev/null || true
  for f in land-watch land.sh; do
    git -C "$R" show "origin/$BASE:tools/agents/$f" > "$S/$f.tmp" 2>/dev/null && [ -s "$S/$f.tmp" ] && mv "$S/$f.tmp" "$S/$f" || rm -f "$S/$f.tmp"
  done
  [ -f "$S/land-watch" ] || { echo "$(date '+%F %T') no land-watch from origin/$BASE yet" >&2; exit 0; }
  LAND_WATCH_REPO=$R exec python3 "$S/land-watch" run ;;
run) exec python3 "$here/land-watch" run ;;
list) exec python3 "$here/land-watch" list ;;
*) sed -n 2,9p "$0"; exit 2 ;;
esac
