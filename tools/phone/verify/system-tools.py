#!/usr/bin/env python3
"""system-tools.py [OUT] - the body of system-tools.sh (its shim takes the window lock and runs this), on lib/powcheck.py.
The App API "system" actions through home's bridge (system.tool, as voice and the page call them; docs/VOICE.md
"Native tools", systemtools/SystemTools.kt). Harmless and cleaned up:
  - battery (a read) answers a percent and a spoken line;
  - a test alarm (label "PowOS check <id>", once, at the minute before now = ~24 h away) is set in the clock app,
    listed, refused for delete without confirm (needs_confirm), then deleted with confirm:true and gone from the list;
  - a 1-minute timer "check <id>" starts, is listed with <= 60 s left, shows its countdown notification, then is
    cancelled (gone from the list and the notification shade) before it can ring.
Cleanup deletes the alarm and cancels the timer on any exit. No touch. dumpsys alarm's next-alarm-clock lines
before/after are kept in OUT for review (no app can read the clock app's alarms).
Exit 0 PASS, 1 FAIL, 3 not judged (over budget / check error), 5 ENV.
Migrated 12-01: the old shell matched `*'"ok":true'*` on base.sh hcall_once's answer, which strips the quotes - no
answer could ever pass. Here each answer is the real JSON object. Mutating calls get 30 s (the clock app's intent and
the countdown notification take seconds) and one try each: a retried alarm_set after a slow answer set it twice."""
import os
import sys
import time

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "lib"))
from powcheck import BridgeError, CdpError, Check  # noqa: E402

OUT = sys.argv[1] if len(sys.argv) > 1 else os.path.expanduser(f"~/.cache/powos-verify/system-tools-{time.strftime('%m%d-%H%M')}")
c = Check("system-tools", out=OUT, budget_s=240)
p = c.phone
ID = str(int(time.time()))
LABEL, TNAME = f"PowOS check {ID}", f"check {ID}"
MUT_MS = 30000  # mutating calls: >= 20 s for the host's answer


def tool(name, args=None, mutating=False):
    """system.tool's answer as a dict ({ok, say, data, ...}); a host reject -> {"ok": False, "error": ...}."""
    try:
        if mutating:
            r = p.bridge("system.tool", [name, args or {}], wait_ms=MUT_MS, tries=1)
        else:
            r = p.bridge("system.tool", [name, args or {}])
    except BridgeError as e:
        return {"ok": False, "error": str(e)}
    return r if isinstance(r, dict) else {"ok": False, "error": f"answer {r!r}"}


def data(r, key):
    d = r.get("data") if isinstance(r.get("data"), dict) else {}
    v = d.get(key)
    return v if isinstance(v, list) else []


def alarm_dump(name):
    out = p.shell("dumpsys alarm").out.splitlines()
    keep = [ln for i, ln in enumerate(out) if any("next alarm clock" in x.lower() for x in out[max(0, i - 3):i + 1])]
    open(os.path.join(OUT, name), "w").write("\n".join(keep) + "\n")


def countdown_lines():
    return p.shell("dumpsys notification --noredact").out.lower().count(TNAME.lower())


c.step("battery (a read)")
try:
    b = p.bridge("system.tool", ["battery", {}])
except (CdpError, BridgeError) as e:
    c.env(f"no system.tool on home ({e}) - an APK before the system tools?")
c.log(f"battery: {b}")
if not isinstance(b, dict):
    c.env(f"system.tool battery answered {b!r}")
pct = (b.get("data") or {}).get("percent") if isinstance(b.get("data"), dict) else None
c.check(b.get("ok") is True and isinstance(pct, int) and 0 <= pct <= 100 and b.get("say"),
        f"battery: {pct}% ({b.get('say')})", f"battery answered {b}")

c.cleanup(lambda: tool("alarm_delete", {"label": LABEL, "confirm": True}, True).get("ok"), "test alarm deleted")
c.cleanup(lambda: tool("timer_cancel", {"name": TNAME}, True).get("ok"), "test timer cancelled")

c.step("alarm: set, listed, confirm-gated, deleted")
s = p.now() or c.env("no phone clock")
AT = p.shell(f"date -d @{s - 60} +%H:%M").out.strip()
if len(AT) != 5:
    AT = time.strftime("%H:%M", time.localtime(s - 60))
alarm_dump("alarm-before.txt")
r = tool("alarm_set", {"time": AT, "label": LABEL}, True)
c.log(f"alarm_set {AT}: {r}")
if c.check(r.get("ok") is True, f"alarm_set {AT}", f"alarm_set: {r}"):
    n = sum(1 for a in data(tool("alarm_list"), "alarms") if a.get("label") == LABEL)
    c.check(n == 1, "alarm_list shows the test alarm once", f"alarm_list shows the test alarm {n} times")
    r = tool("alarm_delete", {"label": LABEL}, True)
    c.log(f"delete without confirm: {r}")
    c.check(r.get("needs_confirm") is True and r.get("ok") is not True, "alarm_delete without confirm asks first",
            f"alarm_delete ran without confirm ({r})")
    r = tool("alarm_delete", {"label": LABEL, "confirm": True}, True)
    c.log(f"alarm_delete: {r}")
    c.check(r.get("ok") is True, "alarm_delete with confirm", f"alarm_delete: {r}")
    n = sum(1 for a in data(tool("alarm_list"), "alarms") if a.get("label") == LABEL)
    c.check(n == 0, "the test alarm is gone from the list", f"the test alarm is still listed after delete ({n})")
alarm_dump("alarm-after.txt")

c.step("timer: started, listed, shown, cancelled")
r = tool("timer_start", {"seconds": 60, "name": TNAME}, True)
c.log(f"timer_start: {r}")
if c.check(r.get("ok") is True, "timer_start 60 s", f"timer_start: {r}"):
    t = next((x for x in data(tool("timer_list"), "timers") if x.get("name") == TNAME), None)
    left = t.get("left_s") if t else None
    c.log(f"left: {left} s")
    c.check(isinstance(left, (int, float)) and 1 <= left <= 60, f"timer_list: {left} s left",
            f"timer_list: '{TNAME}' {'left ' + str(left) if t else 'not listed'}")
    n = p.wait(countdown_lines, timeout=8, every=1) or 0
    c.log(f"countdown notification lines: {n}")
    c.check(n >= 1, "its countdown notification shows", "no countdown notification for the timer")
    r = tool("timer_cancel", {"name": TNAME}, True)
    c.log(f"timer_cancel: {r}")
    c.check(r.get("ok") is True and "undo" in r, "timer_cancel (with its undo)", f"timer_cancel: {r}")
    n = sum(1 for x in data(tool("timer_list"), "timers") if x.get("name") == TNAME)
    c.check(n == 0, "the timer is gone from the list", f"the timer is still listed after cancel ({n})")
    gone = p.wait(lambda: countdown_lines() == 0, timeout=8, every=1)
    c.check(gone, "its countdown notification went", f"the countdown notification stayed after cancel ({countdown_lines()})")

c.log(f"artefacts: {OUT}")
c.result("system tools: battery read, a test alarm set/listed/confirm-gated/deleted, a 1-min timer started/listed/shown/cancelled")
