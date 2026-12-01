#!/usr/bin/env python3
"""automations.py [OUT] - the body of automations.sh (its shim takes the window lock and runs this), on lib/powcheck.py.
A time-trigger automation saved through home's bridge (automations.save, as Settings > automations saves) for the
phone's next minute, its one action a harmless notification, runs from the app (Automations.kt's exact alarm - no page
involved): its last-run line says "notified" (automations.list lastRan/lastResult) and the notification is posted
(dumpsys notification names its id). No touch. The user's own list is saved back exactly as it was (cleanup).
Exit 0 PASS, 1 FAIL, 3 not judged (over budget / check error), 5 ENV.
Migrated 12-01 (its 11-28 false FAILs: bridge args without their list, su -c quoting of '$TAG' and date +'%s %S')."""
import os
import re
import sys
import time

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "lib"))
from powcheck import TEST_PREFIX, BridgeError, CdpError, Check  # noqa: E402

OUT = sys.argv[1] if len(sys.argv) > 1 else os.path.expanduser(f"~/.cache/powos-verify/automations-{time.strftime('%m%d-%H%M')}")
c = Check("automations", out=OUT, budget_s=330)
p = c.phone
ID = f"{TEST_PREFIX}-{int(time.time())}"

c.step("the user's list, kept to put back")
try:
    B0 = p.bridge("automations.list", [])
except (CdpError, BridgeError) as e:
    c.env(f"no automations bridge on home ({e}) - an APK before automations?")
if not isinstance(B0, list):
    c.env(f"automations.list answered {B0!r}")
c.cleanup(lambda: f"{len(p.bridge('automations.save', [B0]))} automations put back", "the user's list")

c.step("save one for the next minute")
s = p.now() or c.env("no phone clock")
add = 120 if s % 60 >= 40 else 60  # the next whole minute at least 20 s away
FIRE = (s + add) // 60 * 60
AT = p.shell(f"date -d @{s + add} +%H:%M").out.strip()
if not re.fullmatch(r"\d\d:\d\d", AT):
    AT = time.strftime("%H:%M", time.localtime(s + add))
c.log(f"phone time {p.shell('date +%H:%M:%S').out}, trigger at {AT} (in {FIRE - s} s)")
trig = {"kind": "time", "at": AT, "days": []}
new = {"id": ID, "name": "verify", "on": True, "trigger": trig,
       "actions": [{"kind": "notify", "title": "PowOS", "text": f"automation check {ID}"}]}
saved = p.bridge("automations.save", [B0 + [new]])
c.log(f"saved: {len(saved)} automations")
nxt = p.bridge("automations.next", [trig])
c.check(round(nxt / 1000) == FIRE, f"automations.next = {AT}", f"automations.next says {round(nxt / 1000)}, expected {FIRE}")

c.step("it runs from the app")


def ran():
    a = next((x for x in p.bridge("automations.list", []) if x.get("id") == ID), None)
    return a if a and a.get("lastRan") else None


a = p.wait(ran, timeout=FIRE + 75 - s, every=10)
c.log(f"last run: {a and (round(a['lastRan'] / 1000), a.get('lastResult'))}")
if a and "notified" in str(a.get("lastResult")):
    late = round(a["lastRan"] / 1000) - FIRE
    c.log(f"ran {late} s after {AT}")
    c.check(-2 <= late <= 70, f"ran on time ({late} s)", f"ran at the wrong time ({late} s from {AT})")
else:
    c.fail(f"the automation didn't run by {AT} + 75 s ({a})")

c.step("its notification")
open(os.path.join(OUT, "logcat.txt"), "w").write(p.root("logcat -d -s automations").out[-4000:])
n = p.root("dumpsys notification --noredact").out.count(ID)
c.log(f"notification lines: {n}")
c.check(n >= 1, "its notification is posted", f"no notification with '{ID}' posted")
c.log(f"artefacts: {OUT}")
c.result(f"a time automation saved for the next minute ran from the app at {AT} and posted its notification")
