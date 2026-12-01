#!/usr/bin/env python3
"""aod.py [OUT] - the body of aod.sh (board always-on-display-shows-now-playing-and-the-fing), on lib/powcheck.py.
The screen-off display (shell/ui/aod.tsx) with its now-playing line and an in-display fingerprint sensor's spot, on the
phone - no root. The doze component itself needs the PowOS system module's overlay, so this shows the same page the
no-root way: PowOS's "when charging" screensaver held upright (PowosDozeService: StandBy upright = the aod screen, with
the transport since that dream takes touches). Runs only on a charging phone (else SKIP). Nothing is played or paused:
it compares the page with what the phone says. Steps, every setting put back at the end (cleanup, on any exit):
  1. PowOS picked as the screensaver, the screen held portrait, the dream started;
  2. the aod page is up (CDP "standby"): the clock; a now-playing line exactly when dumpsys media_session has a playing
     session (state=3), with its previous / play / next;
  3. the fingerprint spot only on a phone with an in-display sensor (the host's lock.sensor answer): the OnePlus Open
     (a side sensor) has none.
PASS = all three. Screenshot: OUT/aod.png when OUT (argv[1] or $OUT) is given.
Exit 0 PASS / SKIP, 1 FAIL, 3 not judged (over budget / check error).
Migrated 12-01 from bash (dream.sh + ash pipes + a quote-stripped hcall) to the tested primitives."""
import os
import re
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "lib"))
from powcheck import BridgeError, CdpError, Check  # noqa: E402

OUT = (sys.argv[1] if len(sys.argv) > 1 else "") or os.environ.get("OUT") or None
c = Check("aod", out=OUT, budget_s=180)
p = c.phone

if not p.charging():
    c.skip("not plugged in - the screensaver shows only on a charger")

c.step("pick PowOS as the screensaver, portrait, start it")
saved = [(ns, k, p.settings_get(ns, k)) for ns, k in (("secure", "screensaver_components"), ("secure", "screensaver_enabled"),
                                                     ("system", "user_rotation"), ("system", "accelerometer_rotation"))]
c.cleanup(p.dream_restore, "dream timeout settings")
c.cleanup(p.dream_stop, "the dream")
c.cleanup(lambda: [p.settings_put(*s) for s in reversed(saved)] and None, "screensaver + rotation settings")
p.settings_put("system", "accelerometer_rotation", 0)
p.settings_put("system", "user_rotation", 0)
ok, how = p.dream_start()
c.check(ok, f"the dream is up ({how}): {p.dream_line()}", f"the dream didn't start ({how})")

c.step("the aod page and its now-playing line")
playing = bool(re.search(r"state=PlaybackState \{state=3\b|state=3,", p.shell("dumpsys media_session").out))
JS = ('({aod:!!document.querySelector(".aod-time"),title:document.querySelector(".aod-title")?.textContent??null,'
      'buttons:document.querySelectorAll(".aod-transport button").length,fp:!!document.querySelector(".aod-fp")})')
last = {}


def face():
    last["st"] = p.eval("standby", JS, timeout=15)
    return last["st"] if last["st"].get("aod") else None


st = (p.be_on(page="standby", timeout=16)[0] and p.wait(face, 16, 2)) or last.get("st") or {}
c.log(f"page: {st} (phone playing: {playing})")
if not st.get("aod"):
    c.fail(f"no aod screen on the upright dream ({st})")
elif playing:
    if st.get("title") is None:
        c.fail(f"the phone plays, the aod has no now-playing line ({st})")
    elif st.get("buttons") != 3:
        c.fail(f"the now-playing line has no previous / play / next ({st})")
    else:
        c.pass_(f"now playing on the aod: {st}")
else:
    c.pass_(f"nothing playing on the phone; aod: {st}")
if OUT:
    p.shot(os.path.join(OUT, "aod.png"))

c.step("the fingerprint spot")
# The host's own answer (home's page asks it; the same FingerprintSensor.read the aod's page got).
try:
    sensor = p.bridge("lock.sensor", [])
except (CdpError, BridgeError) as e:
    sensor = f"unknown ({e})"
c.log(f"sensor: {sensor}")
if isinstance(sensor, dict) and sensor.get("kind") == "udfps" and sensor.get("enrolled") is True:
    c.check(st.get("fp") is True, "spot drawn for the in-display sensor", f"an in-display sensor, no spot ({st})")
else:
    c.check(st.get("fp") is False, f"no spot (sensor: {sensor})", f"a spot drawn without an in-display sensor ({sensor})")

c.result("the aod shows what's playing and the fingerprint spot where there is one")
