#!/usr/bin/env python3
"""standby.py (and its .sh shim) end to end on the fake phone.
Run all of them through test/tier1/test-powcheck.py (the one runner); this file alone: python3 test/tier1/powcheck/test_standby.py"""
import os  # noqa: F401
import sys  # noqa: F401
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import ROOT, Screensaver  # noqa: E402,F401


class Standby(Screensaver):
    def test_standby_pass(self):
        self.f.set(settings=self.USER, dom=self.standby_dom())
        r = self.check("standby.py")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("PASS: the dream is up (root cmd dreams start-dreaming)", r.stdout)
        self.assertIn("PASS: a tap ended StandBy", r.stdout)
        self.assertIn("PASS: StandBy shows on the charger and a tap ends it", r.stdout)
        self.assertTrue(any(i.startswith("tap 621 558") for i in self.f.state()["input"]), self.f.state()["input"])
        self.put_back()

    def test_standby_not_charging_skips_untouched(self):
        self.f.set(settings=self.USER, charging=False)
        r = self.check("standby.py")
        self.assertEqual((r.returncode, r.stdout.strip()), (0, "SKIP: not plugged in - StandBy shows only on a charger"))
        self.put_back()

    def test_standby_tap_not_ending_fails_and_puts_back(self):
        self.f.set(settings=self.USER, dom=self.standby_dom(), tap_ends_dream=False)
        r = self.check("standby.py")
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn("FAIL: StandBy still up 5 s after a tap", r.stdout)
        self.put_back()

    def test_standby_shim(self):
        self.f.set(settings=self.USER, dom=self.standby_dom())
        r = self.f.run(["bash", str(ROOT / "tools/phone/verify/standby.sh")])
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)


if __name__ == "__main__":
    unittest.main(verbosity=1)
