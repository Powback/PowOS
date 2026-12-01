#!/bin/sh
# run.sh [bench.py args...]: the phone-tasks benchmark on gpu-195, inside the voice-agent container (the only place
# voice-llm-gateway is reachable). Ships bench.py + cases.py + the system spec (tools/app-api/examples/system.appcap.json) + VoiceAgent's phone_tools.py
# (the prompt under test; VOICEAGENT=~/Projects/VoiceAgent) into /tmp/voicebench there; results to $OUT (default
# /tmp/voicebench-<date>.json on the Mac). Read-only for the deployment: no restart, no file outside /tmp.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
va=${VOICEAGENT:-$HOME/Projects/VoiceAgent}
host=${GPU195:-powos@192.168.50.195}
out=${OUT:-/tmp/voicebench-$(date +%Y%m%d-%H%M).json}
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
mkdir "$stage/voicebench"
cp "$here/bench.py" "$here/cases.py" "$here/../../app-api/examples/system.appcap.json" "$va/VoiceAgentWeb/services/voice-agent/phone_tools.py" "$stage/voicebench/"
tar -C "$stage" -cf - voicebench | ssh -o BatchMode=yes "$host" \
  "podman exec -i voice-agent sh -c 'rm -rf /tmp/voicebench && tar -C /tmp -xf - && cd /tmp/voicebench && python bench.py --out /tmp/voicebench/out.json $*' && podman exec voice-agent cat /tmp/voicebench/out.json > /tmp/voicebench-out.json"
ssh -o BatchMode=yes "$host" cat /tmp/voicebench-out.json > "$out"
echo "results: $out"
