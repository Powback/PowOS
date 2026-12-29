#!/bin/bash
# The claude client lets an agent use its own mailbox without a permission question, and nothing else: an agent started
# for its mail has nobody to answer one (.58, 2026-12-29). The prompt still arrives whole, after the list flag.
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
printf '#!/bin/sh\nfor a in "$@"; do echo "$a"; done > "%s/args"\necho "{\\"result\\":\\"ok\\"}"\n' "$T" > "$T/claude"
chmod +x "$T/claude"
run() ( export CLIENT_CMD="$T/claude" HOME="$T"; _debug() { :; }
  eval "comms_enabled() { return $1; }"; comms_mcp_config_json() { echo '{}'; }
  # shellcheck disable=SC1091
  source "$ROOT/lib/ai/clients/claude.sh"; client_call "check your inbox" > /dev/null; cat "$T/args" )
fail=0
on=$(run 0); off=$(run 1)
[ "$(grep -c '^--allowedTools' <<< "$on")" = 1 ] && grep -qx -- '--allowedTools=mcp__comms' <<< "$on" ||
  { echo "FAIL: not exactly the comms tools allowed: $on"; fail=1; }
[ "$(tail -1 <<< "$on")" = "check your inbox" ] || { echo "FAIL: the prompt is not the last argument: $on"; fail=1; }
grep -q allowedTools <<< "$off" && { echo "FAIL: tools allowed without a mailbox: $off"; fail=1; }
[ $fail = 0 ] && echo "test-claude-client-mailbox: ok"; exit $fail
