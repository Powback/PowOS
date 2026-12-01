#!/bin/bash
# lanes: phone
# bt-headset-route.sh (docs/VOICE.md "Wake word and headsets"): read-only. With a Bluetooth headset connected it lists
# Android's communication devices, the route a PowOS voice session takes (ui/HeadsetRoute.kt: LE Audio first, else
# SCO/HFP; "voice: route:" log lines of the last sessions), Android's communication routing now (outside a session:
# none held = the headset on A2DP), and checks that the headset button's intents (VOICE_COMMAND, VOICE_SEARCH_HANDS_FREE)
# resolve to PowOS's HeadsetVoiceActivity and that PowOS holds the assistant role. Nothing is started or changed.
# Exit 0 pass, 1 fail, 5 can't run (no headset connected: skipped).
set -uo pipefail
T=$(cd "$(dirname "$0")/.." && pwd)
A() { "$T/adb.sh" shell "$@" 2>/dev/null | tr -d '\r'; }
fails=()
policy=$(A dumpsys media.audio_policy)
[ -n "$policy" ] || { echo "bt-headset-route: no dumpsys media.audio_policy (device unreachable)"; exit 5; }
# A connected headset's mic: HFP (SCO) or LE Audio, as the audio policy lists its available inputs.
# Only the connected ("Available ... devices") sections: the module config further down names every declared type.
avail=$(awk '/Available (input|output) devices/{on=1; next} on && /^- |Hardware modules|HW Modules/{on=0} on' <<<"$policy")
hs=$(grep -oE "AUDIO_DEVICE_(IN|OUT)_(BLUETOOTH_SCO[A-Z_]*|BLE_HEADSET|BLE_SPEAKER)" <<<"$avail" | sort -u)
if [ -z "$hs" ]; then echo "bt-headset-route: no Bluetooth headset connected - skipped"; exit 5; fi
echo "== headset devices (audio policy)"; echo "$hs"
echo "== communication routing (dumpsys audio)"
A dumpsys audio | grep -iE "communication" | head -12
echo "== the route PowOS sessions took (newest last; ui/HeadsetRoute.kt)"
A logcat -d -v time -s voice:I | grep -E "route:|session \(converse\)" | tail -8
echo "== headset button"
for act in android.intent.action.VOICE_COMMAND android.speech.action.VOICE_SEARCH_HANDS_FREE; do
  r=$(A cmd package query-activities --brief -a "$act")
  echo "$act -> $(echo "$r" | grep -v "^$" | tr '\n' ' ')"
  grep -q "HeadsetVoiceActivity" <<<"$r" || fails+=("$act does not resolve to PowOS's HeadsetVoiceActivity (Settings > voice: headset button off?)")
done
role=$(A cmd role get-role-holders android.app.role.ASSISTANT)
echo "assistant role: ${role:-none}"
grep -q "com.powos.app" <<<"$role" || fails+=("PowOS is not the assistant: the headset button can't open its session")
[ ${#fails[@]} -eq 0 ] && { echo "bt-headset-route: PASS"; exit 0; }
printf 'bt-headset-route: FAIL - %s\n' "${fails[@]}"; exit 1
