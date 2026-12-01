#!/bin/bash
# tools/agents/land-watch-deploy.sh [install|remove|status|run|list] (Mac): committed agent work auto-lands - the launchd
# agent com.powos.land-watch (every 60 s; its plist next to this; unit units/mac/land-watch-mac.json) runs
# tools/agents/land-watch, which lands a worktree's committed work once its oldest unlanded commit is 8+ min old.
#   install  the plist into ~/Library/LaunchAgents (paths filled in), (re)loaded - it runs one pass at load
#   remove   unloaded and its plist deleted (~/.cache/powos-land-watch.log kept)
#   status   launchd's view of it and the last log lines
#   run      one pass now;  list  what a pass would do, touching nothing
# powos-units: deploy host=mac
set -euo pipefail
L=com.powos.land-watch
here=$(cd "$(dirname "$0")" && pwd -P)
# Runs from the verify-runner checkout (fast-forwarded by the runner, so origin's land.sh/land-watch), never a
# worktree that may be removed.
POWOS_RUN_ROOT=${POWOS_RUN_ROOT:-$HOME/pw}
R=$POWOS_RUN_ROOT/verify-runner
P=$HOME/Library/LaunchAgents/$L.plist
D=user/$(id -u)
case "${1:-install}" in
install)
  [ -f "$R/tools/agents/land-watch" ] || { echo "land-watch-deploy: $R has no tools/agents/land-watch yet (land it; the verify runner fast-forwards its checkout)"; exit 1; }
  mkdir -p "$HOME/.cache/powos-land-watch" "$HOME/Library/LaunchAgents"
  # powos-units: ~/Library/LaunchAgents/com.powos.land-watch.plist
  sed -e "s#@HOME@#$HOME#g" -e "s#@R@#$R#g" "$here/$L.plist" > "$P"
  plutil -lint "$P" >/dev/null
  launchctl bootout "$D/$L" 2>/dev/null || true
  launchctl bootstrap "$D" "$P"
  echo "installed $L (every 60 s, from $R)" ;;
remove)
  launchctl bootout "$D/$L" 2>/dev/null || true
  rm -f "$P"; echo "removed $L" ;;
status)
  launchctl print "$D/$L" 2>/dev/null | grep -E "state|last exit|runs" || echo "$L not loaded"
  tail -5 "$HOME/.cache/powos-land-watch/launchd.err" 2>/dev/null || true
  tail -10 "$HOME/.cache/powos-land-watch.log" 2>/dev/null || true ;;
run) exec python3 "$here/land-watch" run ;;
list) exec python3 "$here/land-watch" list ;;
*) sed -n 2,9p "$0"; exit 2 ;;
esac
