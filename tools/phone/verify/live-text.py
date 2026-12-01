#!/usr/bin/env python3
"""live-text.py [OUT] - the body of live-text.sh, on lib/powcheck.py (board: select-text-in-images-and-the-camera;
docs/research/live-text.md). Live Text reads the fixture image (targets/android/app/app/src/test/resources/livetext/
fixture.png) on the device, through the share sheet's own entry point and no touch input:
 1. the fixture goes to the phone's Pictures and into MediaStore (adb's shell uid can read and grant it);
 2. LiveTextActivity gets it as ACTION_SEND + EXTRA_STREAM ("Copy text") with the report extra: it logs each read as
    JSON under the "LiveText" tag and closes itself when done;
 3. PASS when the device read (ML Kit, offline) has the fixture's lines and finds the phone number, link and email;
    PowStation's read (PowScan / PaddleOCR-VL on gpu-195) is reported, not judged (it needs LAN/VPN and the pool).
The fixture is removed from MediaStore at the end (cleanup, any exit).
Exit 0 PASS, 1 FAIL, 2 SKIP (no device, app without Live Text yet), 3 not judged (over budget / check error).
Migrated 12-01: the read is logcat from this run's own marker (log_mark/logcat_since) - no `logcat -c`, which wiped
every other tag's log on the phone; `pm dump` read whole (its `| grep -q` SIGPIPEd under pipefail, 11-28)."""
import json
import os
import re
import sys
import time

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "lib"))
from powcheck import Check  # noqa: E402

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))
OUT = sys.argv[1] if len(sys.argv) > 1 else os.path.expanduser(f"~/.cache/powos-verify/live-text-{time.strftime('%m%d-%H%M')}")
c = Check("live-text", out=OUT, budget_s=200, codes={"skip": 2})
p = c.phone
PKG = "com.powos.app"
ACT = f"{PKG}/dev.omalauncher.livetext.LiveTextActivity"
NAME = "powos-livetext-fixture.png"
FIX = os.path.join(ROOT, "targets/android/app/app/src/test/resources/livetext/fixture.png")
MEDIA = "content://media/external/images/media"

c.step("the app has Live Text")
if not p.shell("true").ok:
    c.skip("live-text: device not reachable")
if "livetext.LiveTextActivity" not in p.shell(["pm", "dump", PKG]).out:
    c.skip("live-text: this app build has no LiveTextActivity yet")

c.step("the fixture into MediaStore")
state = {"id": None}


def remove():
    if state["id"]:
        p.shell(["content", "delete", "--uri", f"{MEDIA}/{state['id']}"])
    p.shell(["rm", "-f", f"/sdcard/Pictures/{NAME}"])


c.cleanup(remove, "the fixture removed")
if p._run([p.adb, "push", FIX, f"/sdcard/Pictures/{NAME}"]).rc != 0:
    c.fail("push of the fixture failed")
    c.result("")
p.shell(["am", "broadcast", "-a", "android.intent.action.MEDIA_SCANNER_SCAN_FILE", "-d", f"file:///sdcard/Pictures/{NAME}"])


def media_id():
    out = p.shell(["content", "query", "--uri", MEDIA, "--projection", "_id", "--where", f"_display_name='{NAME}'"]).out
    ids = re.findall(r"_id=(\d+)", out)
    return ids[-1] if ids else None


state["id"] = p.wait(media_id, timeout=10, every=0.5)
if not state["id"]:
    c.fail("MediaStore didn't index the fixture")
    c.result("")
c.log(f"MediaStore id {state['id']}")

c.step("Live Text reads it")
mark = p.log_mark()
r = p.shell(["am", "start", "-n", ACT, "-a", "android.intent.action.SEND", "-t", "image/png",
             "--eu", "android.intent.extra.STREAM", f"{MEDIA}/{state['id']}", "--grant-read-uri-permission",
             "--ez", "dev.omalauncher.livetext.REPORT", "true"])
if not r.ok or "Error" in r.out:
    c.fail(f"am start refused: {r.out[-200:]}")
    c.result("")


def reads():
    log = p.logcat_since(mark, ["LiveText"])
    got = {}
    for eng in ("device", "powstation"):
        m = re.findall(r'LiveText: result (\{"engine":"' + eng + r'".*)', log)
        if m:
            got[eng] = m[-1]
    return got


got = {}


def has(*engines):
    got.update(reads())
    return all(e in got for e in engines)


# The device read (judged) up to 90 s; PowStation's (reported only) up to 20 s more once it is in.
if p.wait(lambda: has("device"), timeout=90, every=1):
    p.wait(lambda: has("powstation"), timeout=20, every=1)
open(os.path.join(OUT, "logcat.txt"), "w").write(p.logcat_since(mark, ["LiveText"])[-8000:])
c.log(f"device:     {got.get('device', 'none')}")
c.log(f"powstation: {got.get('powstation', 'none (not reported within 20 s of the device read)')}")
if "device" not in got:
    c.fail("no device read logged within 90 s")
    c.result("")

c.step("the device read")
try:
    d = json.loads(got["device"])
except ValueError as e:
    d = {}
    c.fail(f"the device read isn't JSON ({e})")
c.check(d.get("ok"), "device OCR ran", "device OCR failed")
t = d.get("text", "")
# The raw read keeps OCR's spacing (ML Kit reads the email line as "hello @powback.com", 11-28), so the email is judged
# as the exact address the detector makes of it, the way Live Text's chip shows it.
miss = [w for w in ["Live Text", "22 33 44 55", "powback.com", "hello", "Storgata 12"] if w not in t]
c.check(not miss, "the text has the fixture's lines", f"text lacks {miss}")
ents = d.get("entities", [])
kinds = {e.get("kind") for e in ents}
lack = [k for k in ["PHONE", "URL", "EMAIL", "ADDRESS"] if k not in kinds]
c.check(not lack, f"entities {sorted(k for k in kinds if k)}", f"no {lack} found")
emails = [e.get("uri") for e in ents if e.get("kind") == "EMAIL"]
if emails:
    c.check("mailto:hello@powback.com" in emails, "the email is hello@powback.com", f"email read as {emails}, not hello@powback.com")
c.log(f"device read: {d.get('words')} words in {d.get('ms')} ms")
if "powstation" in got:
    try:
        h = json.loads(got["powstation"])
        c.log(f"powstation read: ok={h.get('ok')} {h.get('words')} words in {h.get('ms')} ms (reported, not judged)")
    except ValueError:
        c.log("powstation read: not JSON (reported, not judged)")
c.log(f"artefacts: {OUT}")
c.result("live-text: the device read the fixture and found its phone, link, email and address")
