#!/usr/bin/env python3
"""automations.py end to end on the fake phone.
Run all of them through test/tier1/test-powcheck.py (the one runner); this file alone: python3 test/tier1/powcheck/test_automations.py"""
import os  # noqa: F401
import sys  # noqa: F401
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import ROOT, CheckRun  # noqa: E402,F401


class Automations(CheckRun):
    def test_automations_pass_and_list_put_back(self):
        mine = [{"id": "users", "name": "mine", "on": True, "trigger": {"kind": "place"}, "actions": []}]
        self.f.set(automations=mine, automations_run=True)
        r = self.check("automations.py")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("PASS: a time automation saved for the next minute ran", r.stdout)
        self.assertEqual(self.f.state()["automations"], mine)  # the user's list exactly as it was

    def test_automations_not_run_is_not_judged_at_its_budget(self):
        self.f.set(automations=[], automations_run=False)
        # It would wait for the next minute + 75 s: a 6 s budget ends it with a verdict line, never a silent kill.
        r = self.f.run([sys.executable, str(ROOT / "tools/phone/verify/automations.py"), os.path.join(self.tmp, "o")],
                       env={**os.environ, **self.f.env, "POWCHECK_BUDGET_S": "6"})
        self.assertEqual(r.returncode, 3, r.stdout + r.stderr)
        self.assertIn("over its 6 s budget in step 'it runs from the app' - not judged", r.stdout)
        self.assertEqual(self.f.state()["automations"], [])  # put back even then

    def test_automations_no_bridge_is_env(self):
        self.f.set(cdp_fail=99)
        r = self.f.run([sys.executable, str(ROOT / "tools/phone/verify/automations.py"), os.path.join(self.tmp, "o")],
                       env={**os.environ, **self.f.env, "POWCHECK_BUDGET_S": "8"})
        self.assertIn(r.returncode, (3, 5), r.stdout + r.stderr)
        self.assertNotIn("FAIL", r.stdout)


if __name__ == "__main__":
    unittest.main(verbosity=1)
