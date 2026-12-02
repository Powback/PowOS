#!/usr/bin/env python3
"""system-tools.py end to end on the fake phone.
Run all of them through test/tier1/test-powcheck.py (the one runner); this file alone: python3 test/tier1/powcheck/test_system_tools.py"""
import os  # noqa: F401
import sys  # noqa: F401
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import ROOT, CheckRun  # noqa: E402,F401


class SystemTools(CheckRun):
    # --- system-tools.py: real JSON answers (its old shell matches could never pass), the alarm/timer always removed
    def test_system_tools_pass_and_cleaned(self):
        r = self.check("system-tools.py")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("PASS: system tools: battery read", r.stdout)
        st = self.f.state()
        self.assertEqual(st.get("alarms"), [])
        self.assertEqual(st["timers"], {})

    def test_system_tools_ungated_delete_fails_and_cleans(self):
        self.f.set(alarm_no_gate=True, timer_no_notif=True)
        r = self.check("system-tools.py")
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn("FAIL: alarm_delete ran without confirm", r.stdout)
        self.assertIn("FAIL: no countdown notification for the timer", r.stdout)
        self.assertEqual(self.f.state()["timers"], {})

    def test_system_tools_mutating_calls_get_20s_and_one_try(self):
        self.check("system-tools.py")
        with open(self.f.p("cdp.log")) as f:
            sets = [ln for ln in f.read().splitlines() if "alarm_set" in ln]
        self.assertEqual(len(sets), 1)  # one try: a retried alarm_set set it twice
        self.assertRegex(sets[0], r"'no answer'\),(2\d|[3-9]\d)\d{3}\)")  # its own timeout >= 20 s


if __name__ == "__main__":
    unittest.main(verbosity=1)
