#!/usr/bin/env python3
"""e2e-desktop.py + lib/e2e.py: decisions and the journey's rules.
Run all of them through test/tier1/test-powcheck.py (the one runner); this file alone: python3 test/tier1/powcheck/test_e2e_desktop.py"""
import os  # noqa: F401
import sys  # noqa: F401
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import ROOT, load_check  # noqa: E402,F401


import importlib
import shutil
import subprocess
import tempfile


class E2eDesktopDecisions(unittest.TestCase):
    """e2e-desktop.py part 2 + lib/e2e.py (12-01: 84% of e2e-desktop's FAILs in 35 days were the check): what a step
    judges, what is not judged, and the steps.txt bookkeeping carried over from e2e-lib.sh."""

    def setUp(self):
        self.m = load_check("e2e-desktop")
        sys.path.insert(0, str(ROOT / "tools/phone/verify/lib"))
        self.e = importlib.import_module("e2e")

    def test_drag_way_and_follow(self):
        # 65 px of room down to the dock for a 165 px drag (WindowFrame.moved's clamp): go up; no room right: go left.
        self.assertEqual(self.m.drag_way([100, 200, 900, 1900], 1965, 2268, 120, 60), (120, -60))
        self.assertEqual(self.m.drag_way([776, 200, 2136, 1000], 2300, 2268, 120, 60), (-120, 60))
        self.assertEqual(self.m.drag_way([100, 200, 900, 1000], None, 2268, 120, 60), (120, 60))
        self.assertTrue(self.m.moved_with_finger([100, 200, 900, 1000], [184, 170, 984, 970], 120, -60))
        self.assertFalse(self.m.moved_with_finger([100, 200, 900, 1000], [184, 230, 984, 1030], 120, -60))  # the wrong way
        self.assertFalse(self.m.moved_with_finger(None, [0, 0, 1, 1], 120, 60))

    def test_live_resize(self):
        self.assertEqual(self.m.live_resize(800, [850, 900, 950, 1000]), (4, True))
        self.assertEqual(self.m.live_resize(800, [800, 800, 900, 1000]), (2, True))
        self.assertEqual(self.m.live_resize(800, [900, 850, 950, 1000]), (4, False))  # shrank mid-drag
        self.assertEqual(self.m.live_resize(800, [900, None, 950, 1000])[1], False)  # an unread frame is no proof

    def test_swipe_room(self):
        self.assertEqual(self.m.swipe_room(1000, 793, 2268, -1), (207, 793))
        self.assertEqual(self.m.swipe_room(300, 793, 2268, -1), (20, 280))  # E2E 194: a short room, judged by its length
        self.assertEqual(self.m.swipe_room(2000, 793, 2268, 1), (2248, 248))

    def test_floating_and_parts(self):
        self.assertTrue(self.e.floating([100, 100, 1500, 1800], 2268))
        self.assertFalse(self.e.floating([0, 0, 2268, 2440], 2268))
        self.assertFalse(self.e.floating(None, 2268))
        self.assertEqual(self.e.part_range(2), (26, 50))
        a = self.e.parse_args(["--round", "301", "--part", "2", "--of", "3"])
        self.assertEqual((a["round"], a["part"], a["of"], a["android_only"]), ("301", 2, 3, False))
        with self.assertRaises(SystemExit):
            self.e.parse_args(["--round", "a;b"])

    def test_verdict(self):
        self.assertEqual(self.e.end_kind(10, 1, 0), "fail")
        self.assertEqual(self.e.end_kind(10, 0, 2), "pass")
        self.assertEqual(self.e.end_kind(2, 0, 6), "notnow")  # round 251: mostly not judged went to done/ as a PASS
        self.assertEqual(self.e.end_kind(0, 0, 0), "pass")

    def test_shots_merged(self):
        lines = ["26-start.png\tthe home\tPASS: ok", "27-dragged.png\tdragged\tFAIL: x", "28-x.png\tx\tPASS: y"]
        out = self.e.merge_shots("26-start.png 0 ok\n27-dragged.png 4 nothing-drawn\n28-x.png 3 screen-Dozing", lines)
        self.assertEqual(out[0], lines[0])
        self.assertIn("(screenshot came back blank)", out[1])
        self.assertIn("(no screenshot, rc 3: screen-Dozing)", out[2])


class _Run:
    def __init__(self, out="", rc=0):
        self.out, self.rc = out, rc


class _Phone:
    """What a Journey asks the phone, answered from a script: (substring -> output) in order; every call recorded."""

    def __init__(self, answers=()):
        self.answers, self.calls = list(answers), []

    def _ans(self, cmd):
        self.calls.append(cmd)
        for k, v in self.answers:
            if k in cmd:
                return _Run(v)
        return _Run("")

    shell = root = lambda self, cmd, timeout=None: self._ans(cmd)


class _Check:
    def __init__(self):
        self.fails, self.lines, self.ended = 0, [], None

    def log(self, m):
        self.lines.append(m)

    def notnow(self, m):
        self.ended = ("notnow", m)
        raise SystemExit(3)


class E2eJourneyRules(unittest.TestCase):
    """lib/e2e.py's rules every part keeps (12-01 parts 1/3 move): the touch check and the pill check ON the phone in
    the input's own adb call, a FAILed step's logcat copied next to its screenshot, the round's skipped.txt and mail."""

    def setUp(self):
        sys.path.insert(0, str(ROOT / "tools/phone/verify/lib"))
        self.e = importlib.import_module("e2e")
        self.m = load_check("e2e-desktop")
        self.tmp = tempfile.mkdtemp(prefix="e2e.")

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def journey(self, answers=(), emu=True, i0=None):
        j = object.__new__(self.e.Journey)
        j.p, j.c = _Phone(answers), _Check()
        j.emu, j.i0, j.phase_end, j.touch_at = emu, i0, None, 0.0
        j.cur, j.curd, j.part, j.last, j.journey = "27-dragged.png", "dragged", 2, 3, "desktop"
        j.pdir, j.logcat = "/data/powos/root/home/powos/design-qa/e2e-desktop/9", "/x/logcat-2.txt"
        j.npass = j.nfail = j.nnot = 0
        j.steps_f = os.path.join(self.tmp, "steps.txt")
        j.apid0, j.a = "", {"android_only": False}
        return j

    def test_guard_touch_and_pill_in_one_call(self):
        g = self.e.guard(10, 20, 4)
        self.assertTrue(g.startswith("read c r < /data/local/tmp/powos-e2e-touch; [ \"$c\" = \"4\" ]"))
        self.assertIn("PowOS verify status", g)  # the pill's frame read in the same call
        self.assertNotIn("read c r", self.e.guard(10, 20, None))  # no watch (the emulator): pill only
        self.assertNotIn("read c r", self.e.guard(10, 20, -1))
        self.assertEqual(self.e.guard(None, None, None), "")
        self.assertEqual(self.e.inj_said("TOUCHED 5\n"), ("touched", "5"))
        self.assertEqual(self.e.inj_said("PILL 1 2 3 4"), ("pill", "1 2 3 4"))
        self.assertEqual(self.e.inj_said(""), ("ok", ""))

    def test_touched_input_stops_the_journey(self):
        j = self.journey([("input tap", "TOUCHED 7")], emu=False, i0=6)
        with self.assertRaises(SystemExit):
            j.tap(10, 20, "a cell")
        self.assertIn('[ "$c" = "6" ]', j.p.calls[0])  # the guard rode in the tap's own call
        self.assertIn("input tap 10 20", j.p.calls[0])
        self.assertTrue(any("motionevent CANCEL" in c for c in j.p.calls))
        self.assertTrue(any("skipped.txt" in c and "aborted - the user touched the phone" in c for c in j.p.calls))
        self.assertEqual(j.c.ended[0], "notnow")
        self.assertIn("SKIP: journey e2e-desktop part 2/3: aborted", open(j.steps_f).read())

    def test_pill_refused_no_input(self):
        j = self.journey([("input tap", "PILL 900 0 1300 80")])
        self.assertFalse(j.tap(1000, 40, "a spot"))
        self.assertIn("under the verify status pill (900 0 1300 80)", open(j.steps_f).read())

    def test_fail_copies_logcat_next_to_the_shot(self):
        j = self.journey()
        j.fail("it didn't move")
        self.assertTrue(any("tail -n 400 /x/logcat-2.txt > " + j.pdir + "/27-dragged.logcat.txt" in c for c in j.p.calls))
        line = open(j.steps_f).read()
        self.assertIn("FAIL: it didn't move [logcat: " + j.pdir + "/27-dragged.logcat.txt]", line)
        self.assertEqual(j.nfail, 1)

    def test_fail_without_logcat_says_none(self):
        j = self.journey()
        j.p.root = lambda cmd, timeout=None: _Run("", 1)
        j.fail("x")
        self.assertNotIn("[logcat", open(j.steps_f).read())

    def test_mail_names_skipped_parts(self):
        steps = "a\tb\tPASS: x\nc\td\tFAIL: y\ne\tf\tSKIP: (not judged: z) w\n"
        self.assertEqual(self.e.round_counts(steps), "1 passed, 1 failed, 1 skipped (interrupted)")
        m = self.e.mail_text("301", "/home/powos/design-qa/e2e-desktop/301", "1 passed", "10:00:01 journey e2e-desktop part 1/3: aborted\n")
        self.assertIn("E2E round 301 ready: /home/powos/design-qa/e2e-desktop/301 - 1 passed", m)
        self.assertIn("skipped/aborted (re-queued, not FAILs): journey e2e-desktop part 1/3: aborted", m)
        self.assertNotIn("skipped/aborted", self.e.mail_text("301", "/d", "", ""))

    def test_touch_watch_script_is_sh(self):
        p = os.path.join(self.tmp, "tw.sh")
        open(p, "w").write(self.e.TOUCHWATCH)
        self.assertEqual(subprocess.run(["sh", "-n", p]).returncode, 0)

    # --- part 3's two drawer stages, part 1/2's Calculator launch -----------------------------------------------
    def test_drawer_stages(self):
        self.assertTrue(self.m.stage1_ok((True, "no", False)))
        self.assertFalse(self.m.stage1_ok((True, "no", None)))  # an unread keyboard is no proof
        self.assertFalse(self.m.stage1_ok((True, "yes", True)))  # stage 2 on a plain swipe
        self.assertTrue(self.m.stage2_ok(("yes", True)))
        self.assertFalse(self.m.stage2_ok(("no", True)))
        self.assertEqual(self.m.pull_path(1700, 2300, 2440), (2227, 1129))

    def calc(self, point, key="a:com.oneplus.calculator/Main", result="ok"):
        j = self.journey()
        evs = {"document.visibilityState": "visible"}
        j.ev = lambda js, page="home", timeout=20: (evs.get(js) or (key if "m.apps.value" in js else result if "m.launch" in js else None))
        j.pt = lambda js: point
        taps = []
        j.tap = lambda x, y, what: taps.append((x, y)) or True
        part = self.m.Part2(j)
        return part.calculator_open(), taps, open(j.steps_f).read() if os.path.exists(j.steps_f) else ""

    def test_calculator_pinned_uses_real_dock(self):
        ok, taps, steps = self.calc((10, 20))
        self.assertEqual((ok, taps), (True, [(10, 20)]))

    def test_calculator_unpinned_discovers_and_launches(self):
        ok, taps, steps = self.calc("none")
        self.assertEqual((ok, taps), (True, []))
        self.assertIn("without changing the dock", steps)
        self.assertNotIn("FAIL", steps)
        # Minimise and restore still go through real dock taps.
        src = (ROOT / "tools/phone/verify/e2e-desktop.py").read_text()
        body = src[src.index("    def minimise(self):"):src.index("    def pages(self")]
        self.assertEqual(body.count("self.calc_tap()"), 2)

    def test_calculator_missing_or_failed_launch_fails(self):
        for key, result in (("none", "ok"), ("a:com.oneplus.calculator/Main", "ERR failed")):
            ok, _, steps = self.calc("none", key, result)
            self.assertFalse(ok)
            self.assertIn("FAIL", steps)

    def test_chrome_not_in_dock_opens_from_registry_as_a_window(self):
        # mig15 part 3: "no dock cell for Chrome (none)" - Chrome neither pinned nor recent. The scroll step opens it
        # from home's app registry, as a window (fullScreen:false: never the drawer's full screen), the dock untouched.
        j = self.journey()
        launches = []
        key = "a:com.android.chrome/com.google.android.apps.chrome.Main"

        def ev(js, page="home", timeout=20):
            if js == "document.visibilityState":
                return "visible"
            if "m.apps.value" in js:
                return key
            if "m.launch" in js:
                launches.append(js)
                return "ok"
        j.ev, j.pt, j.tap = ev, (lambda js: "none"), (lambda x, y, what: self.fail("tapped a dock cell"))
        part = self.m.Part3(j)
        self.assertTrue(part.app_open(self.m.CHROME, "Chrome"))
        self.assertEqual(part.source, "home's app registry")
        self.assertEqual(len(launches), 1)
        self.assertIn("fullScreen:false", launches[0])
        src = (ROOT / "tools/phone/verify/e2e-desktop.py").read_text()
        body = src[src.index("    def scroll(self):"):src.index("    def home_rest(self")]
        self.assertIn('self.app_open(CHROME, "Chrome")', body)


if __name__ == "__main__":
    unittest.main(verbosity=1)
