#!/usr/bin/env python3
"""notif-snooze.py [OUT] - the body of notif-snooze.sh (its shim takes the window lock and runs this), on lib/powcheck.py.
Board snooze-a-notification (31f14cfb/93f551d1): Snooze from the shade, done as the user does it. A test notification
posted as the SHELL user (notif_post: package com.android.shell - as root it lists nothing, 2f7e6f20), the
notifications shade pulled down (a real swipe from the status bar's left half), its card long-pressed (real input) ->
the Snooze choices (15 min, 1 h, 2 h, Tomorrow); a real tap on "15 min" -> the card leaves the shade, the host's list
(notifications.list) no longer has it, and Android holds it as snoozed (dumpsys notification's snoozed section names
its tag). Cleanup on any exit: the test notification unsnoozed (`cmd notification unsnooze <key>`) and dismissed
through the host (only this check's tag), the shade put away.
Exit 0 PASS, 1 FAIL, 3 not now / a real touch / not judged, 5 SKIP (an older host without snooze).
Migrated 12-01 (its 12-01 07:00 run: "cleanup: SyntaxError" from the shell-quoted dismiss JS; the post never seen listed
by a shade page whose bridge wasn't answering yet - here bridge(page="shade") warms the page first)."""
import json
import os
import sys
import time

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "lib"))
from powcheck import TEST_PREFIX, BridgeError, CdpError, Check  # noqa: E402

OUT = sys.argv[1] if len(sys.argv) > 1 else os.path.expanduser(f"~/.cache/powos-verify/notif-snooze-{time.strftime('%m%d-%H%M')}")
c = Check("notif-snooze", out=OUT, budget_s=150, codes={"skip": 5})
p = c.phone
TAG = f"{TEST_PREFIX}-snooze"
TEXT = f"snooze check {TAG}"  # one per phone: a leftover of an earlier run is dismissed first
CHOICES = ["15 min", "1 h", "2 h", "Tomorrow"]
FIND = ('[...document.querySelectorAll(".notif-panel.shown .notif.tile")]'
        f'.find(e=>(e.textContent||"").includes({json.dumps(TEXT)}))')
# Where a long press lands on the card (its top-left, clear of its buttons), device pixels; null while it isn't there.
CARD = (f'(c=>{{if(!c)return null;c.scrollIntoView({{block:"center"}});const r=c.getBoundingClientRect(),d=devicePixelRatio;'
        'if(r.height<=0)return null;return [Math.round((r.left+Math.min(60,r.width/4))*d),Math.round((r.top+Math.min(30,r.height/3))*d)]})'
        f'({FIND})')
# The card's Snooze choices and the centre of "15 min": {labels, at} / {why}.
MENU = (f'(c=>{{if(!c)return {{why:"no card"}};const b=[...c.querySelectorAll(".notif-snooze button[role=menuitem]")];'
        'if(!b.length)return {why:"no menu"};const f=b.find(x=>x.textContent.trim()==="15 min");const d=devicePixelRatio;'
        'const r=f&&f.getBoundingClientRect();return {labels:b.map(x=>x.textContent.trim()),'
        'at:r?[Math.round((r.left+r.width/2)*d),Math.round((r.top+r.height/2)*d)]:null}})'
        f'({FIND})')


def ev(js):
    return p.eval("shade", js)


def snoozed():
    """Lines naming TAG in dumpsys notification from its snoozed section on (all of the output read: no grep -c)."""
    lines, on = [], False
    for line in p.shell("dumpsys notification").out.splitlines():
        on = on or "snoozed" in line.lower()
        if on and TAG in line:
            lines.append(line)
    return lines


def settled(js, timeout=5):
    last = [None]

    def f():
        v = ev(js)
        same = v is not None and v == last[0]
        last[0] = v
        return v if same else None
    return p.wait(f, timeout, 0.3)


c.step("home")
c.be_on(page="home")
try:
    lst = p.bridge("notifications.list", [], page="shade")
except (CdpError, BridgeError) as e:
    c.notnow(f"no shade page / notifications.list ({e}) - not judged")
if not (isinstance(lst, dict) and lst.get("snooze") is True):
    c.skip("this APK's notifications.list has no snooze (an older host) - nothing to judge")

KEY = []


def home():
    p.shell("cmd statusbar collapse; input keyevent 4; am start -a android.intent.action.MAIN "
            "-c android.intent.category.HOME >/dev/null")
    return "home"


def put_away():
    for k in KEY:
        p.shell(["cmd", "notification", "unsnooze", k])
    p.wait(lambda: p.notif_keys(TAG) if KEY else True, 3)  # an unsnoozed one is listed again before it is dismissed
    n = p.notif_dismiss(TAG)
    return f"dismissed {n}; left listed: {p.notif_keys(TAG)}, snoozed lines: {len(snoozed())}"


c.cleanup(home, "home")
c.cleanup(put_away, "test notification")
p.notif_dismiss(TAG)

c.step("post")
c.log(f"post (shell uid): {p.notif_post(TAG, 'Snooze check', TEXT).out}")
keys = p.wait(lambda: p.notif_keys(TAG), 6)
if not keys:
    c.fail("the test notification wasn't listed within 6 s of its post")
    c.result("")
KEY.append(keys[0])
c.log(f"key: {KEY[0]}")

c.step("the shade")
W, H = p.size()
p.shell("cmd statusbar collapse")
p.shell(["input", "swipe", W * 250 // 1000, 8, W * 250 // 1000, H * 600 // 1000, 350])
c.stop_if_touched("pull")
at = settled(CARD)
p.shot(os.path.join(OUT, "1-shade.png"))
if not at:
    c.fail("no card for the test notification in the open shade")
    c.result("")

c.step("long press")
c.log(f"card at {at}: long press")
p.shell(["input", "swipe", at[0], at[1], at[0], at[1], 750])
c.stop_if_touched("press")
m = p.wait(lambda: (lambda v: v if v and v.get("labels") else None)(ev(MENU)), 3) or ev(MENU)
c.log(f"menu: {m}")
p.shot(os.path.join(OUT, "2-menu.png"))
if not (m and m.get("labels") == CHOICES and m.get("at")):
    c.fail(f"a long press on the card didn't open the four Snooze choices ({m})")
    c.result("")

c.step("15 min")
c.log(f"tap 15 min at {m['at']}")
p.shell(["input", "tap", m["at"][0], m["at"][1]])
c.stop_if_touched("tap")
gone = p.wait(lambda: ev(f"!{FIND}"), 1.5)
c.check(gone, "the card left the shade at once", "the card is still in the shade right after '15 min' (not taken out at once)")
p.wait(lambda: not p.notif_keys(TAG) and snoozed(), 6)
left, sn = p.notif_keys(TAG), snoozed()
c.log(f"after: listed {left}, snoozed lines naming {TAG}: {len(sn)}")
for line in sn[:3]:
    c.log(f"snoozed: {line[:200]}")
p.shot(os.path.join(OUT, "3-after.png"))
c.check(not left, "the host no longer lists it", f"the host still lists it after the snooze ({left})")
c.check(sn, "Android holds it snoozed", f"Android holds no snoozed notification with tag {TAG} (dumpsys notification)")
if c.fails:
    c.stop_if_touched("the end")
c.log(f"artefacts: {OUT}")
c.result("long press on the card -> 15 min / 1 h / 2 h / Tomorrow; 15 min took it out of the shade and the list, "
         "Android holds it snoozed (cleaned up)")
