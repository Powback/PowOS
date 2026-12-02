#!/usr/bin/env python3
"""aod.py end to end on the fake phone.
Run all of them through test/tier1/test-powcheck.py (the one runner); this file alone: python3 test/tier1/powcheck/test_aod.py"""
import os  # noqa: F401
import sys  # noqa: F401
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import Screensaver  # noqa: E402,F401


class Aod(Screensaver):
    def aod_dom(self, title=None, buttons=0, fp=False):
        d = {".aod-time": [{"text": "12:34"}], ".aod-transport button": [{}] * buttons}
        if title:
            d[".aod-title"] = [{"text": title}]
        if fp:
            d[".aod-fp"] = [{}]
        return {"standby": d}

    def test_aod_pass_playing(self):
        self.f.set(settings=self.USER, dom=self.aod_dom("Song · Artist", 3), playing=True)
        r = self.check("aod.py")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("PASS: now playing on the aod", r.stdout)
        self.assertIn("PASS: no spot (sensor:", r.stdout)
        self.put_back()

    def test_aod_pass_nothing_playing(self):
        self.f.set(settings=self.USER, dom=self.aod_dom())
        r = self.check("aod.py")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("PASS: nothing playing on the phone", r.stdout)

    def test_aod_playing_without_line_fails(self):
        self.f.set(settings=self.USER, dom=self.aod_dom(), playing=True)
        r = self.check("aod.py")
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn("FAIL: the phone plays, the aod has no now-playing line", r.stdout)
        self.put_back()

    def test_aod_fingerprint_spot(self):
        self.f.set(dom=self.aod_dom(fp=True), sensor={"kind": "udfps", "enrolled": True})
        self.assertEqual(self.check("aod.py").returncode, 0)
        self.f.set(dom=self.aod_dom(fp=True), sensor={"kind": "side", "enrolled": True})
        r = self.check("aod.py")
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn("FAIL: a spot drawn without an in-display sensor", r.stdout)
        self.f.set(dom=self.aod_dom(), sensor={"kind": "udfps", "enrolled": True})
        self.assertIn("FAIL: an in-display sensor, no spot", self.check("aod.py").stdout)

    def test_aod_not_charging_skips(self):
        self.f.set(charging=False)
        r = self.check("aod.py")
        self.assertEqual((r.returncode, r.stdout.strip()), (0, "SKIP: not plugged in - the screensaver shows only on a charger"))


if __name__ == "__main__":
    unittest.main(verbosity=1)
