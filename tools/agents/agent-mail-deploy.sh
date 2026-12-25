#!/bin/bash
# tools/agents/agent-mail-deploy.sh [install|remove|status|run] (Mac): takes and sends agent mail between the owner's
# devices ("manager@Mac Studio", docs/DEVICES.md) as the launchd agent com.powos.agent-mail (every 30 s; its plist next to
# this; unit units/mac/agent-mail-mac.json). One `powos-account-sync mail` round each: mail only, no app tables, no port
# opened, nothing here can be controlled from another device. The Mac must be enrolled (powos devices enroll).
#   install  the plist into ~/Library/LaunchAgents (paths filled in), (re)loaded - one round at once
#   remove   unloaded and its plist deleted (mail already taken stays in ~/.local/state/powos/comms)
#   status   launchd's view of it, its last errors, mail still waiting
#   run      one round now
# powos-units: deploy host=mac
set -euo pipefail
L=com.powos.agent-mail
here=$(cd "$(dirname "$0")" && pwd -P)
# Runs from the verify-runner checkout (fast-forwarded by the runner), never a worktree that may be removed.
POWOS_RUN_ROOT=${POWOS_RUN_ROOT:-$HOME/pw}
R=$POWOS_RUN_ROOT/verify-runner
P=$HOME/Library/LaunchAgents/$L.plist
D=user/$(id -u)
case "${1:-install}" in
install)
  [ -f "$R/lib/apps/powos-account-sync" ] || { echo "agent-mail-deploy: $R has no lib/apps/powos-account-sync yet (land it; the verify runner fast-forwards its checkout)"; exit 1; }
  mkdir -p "$HOME/.cache/powos-agent-mail" "$HOME/Library/LaunchAgents"
  # powos-units: ~/Library/LaunchAgents/com.powos.agent-mail.plist
  sed -e "s#@HOME@#$HOME#g" -e "s#@R@#$R#g" "$here/$L.plist" > "$P"
  plutil -lint "$P" >/dev/null
  launchctl bootout "$D/$L" 2>/dev/null || true
  launchctl bootstrap "$D" "$P"
  echo "installed $L (every 30 s, from $R)" ;;
remove)
  launchctl bootout "$D/$L" 2>/dev/null || true
  rm -f "$P"; echo "removed $L" ;;
status)
  launchctl print "$D/$L" 2>/dev/null | grep -E "state|last exit|runs" || echo "$L not loaded"
  tail -5 "$HOME/.cache/powos-agent-mail/launchd.err" 2>/dev/null || true
  python3 "$R/lib/ai/comms/comms-mcp.py" outbox 2>/dev/null | tail -5 || true ;;
run) exec python3 "$here/../../lib/apps/powos-account-sync" mail ;;
*) sed -n 2,10p "$0"; exit 2 ;;
esac
