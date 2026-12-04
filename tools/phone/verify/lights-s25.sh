#!/bin/bash
# lanes: phone
# lights-s25.sh [HOST:PORT] - read-only: Lights on the S25 (non-root) shows the OnePlus's lights (12-01, the user:
# "still on my s25 I open lights and im not seeing the lights i added on the oneplus even tho im signed into the pow acc").
# Cause found 12-01: ShellNet.declared() read only files/apps/<id>/current, so the APK's bundled Lights had no "net"
# scope on a phone without root and every bridge call was refused (fixed in host.net: LocalApps.manifest).
#  1. the account (the realm on this Mac, docker exec powos-enroll): the S25 enrolled, its last sync round ok and
#     recent; local.lights home_bridge + the secret "hue" there;
#  2. the S25 over wireless adb (HOST:PORT, else the first `adb mdns` _adb-tls-connect service whose model is
#     SM-S938B): no "local.lights may not reach" in its logcat since the app started, and the APK's version.
# No touch, no writes. Exit 0 pass, 1 fail, 5 can't run (the S25 not reachable: wireless debugging off).
set -uo pipefail
S25_ID=834d55c7885d3fde
ADB=${NONROOT_ADB:-$HOME/Library/Android/sdk/platform-tools/adb}
fail() { echo "FAIL lights-s25: $1"; exit 1; }

acct=$(docker exec -i powos-enroll python3 - "$S25_ID" <<'PY' 2>&1
import json, sqlite3, sys, time
d = json.load(open("/data/registry.json"))["devices"].get(sys.argv[1]) or {}
s = d.get("sync") or {}
print("ENROLLED", "yes" if d and not d.get("revoked") else "no")
print("SYNC", "ok" if s.get("ok") else "bad", int(time.time()) - int(s.get("at") or 0), s.get("why") or "")
c = sqlite3.connect("/data/account.db")
print("BRIDGE", c.execute("select count(*) from row where app='local.lights' and tbl='home_bridge' and not deleted").fetchone()[0])
print("SECRET", c.execute("select count(*) from secret where app='local.lights' and name='hue'").fetchone()[0])
PY
) || fail "the realm isn't readable: $acct"
echo "$acct" | sed 's/^/  realm: /'
grep -q '^ENROLLED yes' <<<"$acct" || fail "the S25 isn't enrolled in the account"
awk '/^SYNC/ { exit !($2 == "ok" && $3 < 600) }' <<<"$acct" || fail "the S25's last sync round isn't ok/recent"
# Since 12-04 the S25 reports a table that doesn't sync there (its "why"): Lights named = its rows never arrive.
! grep -q '^SYNC.*local\.lights|' <<<"$acct" || fail "Lights doesn't sync on the S25: $(grep '^SYNC' <<<"$acct" | cut -d' ' -f4-)"
grep -q '^BRIDGE [1-9]' <<<"$acct" || fail "the account has no Lights bridge row (pair on the OnePlus)"
grep -q '^SECRET 1' <<<"$acct" || fail "the account has no Hue key"

addr=${1:-}
if [ -z "$addr" ]; then
  for a in $("$ADB" mdns services 2>/dev/null | awk -F'\t' '$2 ~ /_adb-tls-connect/ {print $3}'); do
    "$ADB" connect "$a" >/dev/null 2>&1
    [ "$("$ADB" -s "$a" shell getprop ro.product.model 2>/dev/null | tr -d '\r')" = SM-S938B ] && { addr=$a; break; }
  done
fi
[ -n "$addr" ] && "$ADB" -s "$addr" get-state >/dev/null 2>&1 || {
  echo "SKIP lights-s25: account side ok; the S25 isn't reachable over adb (wireless debugging off) - open Lights there"
  exit 5
}
ver=$("$ADB" -s "$addr" shell dumpsys package com.powos.app 2>/dev/null | grep -m1 -o 'versionCode=[0-9]*')
echo "  s25: $addr com.powos.app $ver"
refused=$("$ADB" -s "$addr" logcat -d -s PowosNet:W 2>/dev/null | grep -c 'local.lights may not reach')
[ "$refused" = 0 ] || fail "Lights' bridge calls still refused on the S25 ($refused x 'may not reach'): APK $ver lacks the host.net fix?"
echo "PASS lights-s25: account has the bridge + key, the S25 syncs, no refused Lights call ($ver)"
