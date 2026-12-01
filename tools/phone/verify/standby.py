#!/usr/bin/env python3
"""standby.py [OUT] - the body of standby.sh (board standby-clock-and-widgets-when-charging-in-lands), on lib/powcheck.py.
StandBy, PowOS's "when charging" screensaver (PowosDozeService in standby mode, shell/ui/standby.tsx), on the phone - no
root needed (adb shell's own settings/dream rights). Runs only on a charging phone: not plugged in = SKIP. Steps, every
setting put back as it was at the end (cleanup, on any exit):
  1. PowOS picked as the screensaver, the screen turned landscape (system accelerometer_rotation 0 + user_rotation 1),
     the dream started (Phone.dream_start: root `cmd dreams start-dreaming`, else SystemUI's Somnambulator, else the
     screen timing out while charging);
  2. the standby page is up (CDP "standby"): its clock, both stacks, the left stack's cards and the night flag;
  3. a tap in the clock ends the dream (dumpsys dreams: not dreaming within 5 s).
PASS = all three. Screenshot: OUT/standby.png when OUT (argv[1] or $OUT) is given.
Exit 0 PASS / SKIP, 1 FAIL, 3 not judged (over budget / check error).
Migrated 12-01 from bash (dream.sh + ash pipes) to the tested primitives."""
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "lib"))
from powcheck import Check  # noqa: E402

OUT = (sys.argv[1] if len(sys.argv) > 1 else "") or os.environ.get("OUT") or None
c = Check("standby", out=OUT, budget_s=180)
p = c.phone

if not p.charging():
    c.skip("not plugged in - StandBy shows only on a charger")

c.step("pick PowOS as the screensaver, landscape, start it")
saved = [(ns, k, p.settings_get(ns, k)) for ns, k in (("secure", "screensaver_components"), ("secure", "screensaver_enabled"),
                                                     ("system", "user_rotation"), ("system", "accelerometer_rotation"))]
c.cleanup(p.dream_restore, "dream timeout settings")
c.cleanup(p.dream_stop, "the dream")
c.cleanup(lambda: [p.settings_put(*s) for s in reversed(saved)] and None, "screensaver + rotation settings")
p.settings_put("system", "accelerometer_rotation", 0)
p.settings_put("system", "user_rotation", 1)
ok, how = p.dream_start()
c.check(ok, f"the dream is up ({how}): {p.dream_line()}", f"the dream didn't start ({how})")

c.step("the standby page")
JS = ('({clock:!!document.querySelector(".standby-time"),time:document.querySelector(".standby-time")?.textContent,'
      'stacks:document.querySelectorAll(".standby-stack").length,'
      'left:[...document.querySelectorAll(".standby-stack[data-stack=left] .standby-card")].map(c=>c.dataset.kind).join(),'
      'right:[...document.querySelectorAll(".standby-stack[data-stack=right] .standby-card")].map(c=>c.dataset.kind).join(),'
      'night:document.querySelector(".standby")?.dataset.night,aod:!!document.querySelector(".aod"),W:innerWidth,H:innerHeight})')
last = {}


def face():
    last["st"] = p.eval("standby", JS, timeout=15)
    return last["st"] if last["st"].get("clock") else None


st = p.be_on(page="standby", timeout=16)[0] and p.wait(face, 16, 2)
st = st or last.get("st")
c.log(f"page: {st}")
c.check(bool(st) and st.get("clock") and st.get("stacks") == 2, f"StandBy up: {st}", f"no StandBy face on the dream's page ({st})")
if OUT:
    p.shot(os.path.join(OUT, "standby.png"))

c.step("a tap ends it")
w, h = p.size()
# Landscape: the clock is on the left third of the long side, mid-height. user_rotation 1: x/y in the rotated frame.
p.shell(["input", "tap", max(w, h) // 4, min(w, h) // 2])
gone = p.wait(lambda: not p.dream_on(), 5, 1)
c.check(gone, "a tap ended StandBy", "StandBy still up 5 s after a tap")

c.result("StandBy shows on the charger and a tap ends it")
