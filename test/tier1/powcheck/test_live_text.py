#!/usr/bin/env python3
"""live-text.py end to end on the fake phone.
Run all of them through test/tier1/test-powcheck.py (the one runner); this file alone: python3 test/tier1/powcheck/test_live_text.py"""
import os  # noqa: F401
import sys  # noqa: F401
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import ROOT, CheckRun  # noqa: E402,F401


class LiveText(CheckRun):
    # --- live-text.py: logcat from its own marker (no logcat -c), SKIP 2 without the activity
    LT = {"engine": "device", "ok": True, "words": 20, "ms": 300,
          "text": "Live Text\nCall 22 33 44 55\npowback.com\nhello @powback.com\nStorgata 12",
          "entities": [{"kind": "PHONE", "uri": "tel:22334455"}, {"kind": "URL", "uri": "https://powback.com"},
                       {"kind": "EMAIL", "uri": "mailto:hello@powback.com"}, {"kind": "ADDRESS", "uri": "geo:"}]}

    def test_live_text_pass(self):
        old = "01-01 00:00:00.000  1  1 I LiveText: result " + '{"engine":"device","ok":false}'
        self.f.set(pm_dump="Activity dev.omalauncher.livetext.LiveTextActivity", media_id=41, logcat=[old],
                   livetext=[self.LT, {"engine": "powstation", "ok": True, "words": 19, "ms": 900}])
        r = self.check("live-text.py")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("PASS: live-text: the device read the fixture", r.stdout)
        self.assertIn("media/41", self.f.state()["media_deleted"])  # the fixture left MediaStore
        self.assertFalse(any("logcat -c" in c for c in self.f.calls()))  # never wipes the phone's log

    def test_live_text_no_activity_is_skip_2(self):
        self.f.set(pm_dump="nothing here")
        r = self.check("live-text.py")
        self.assertEqual(r.returncode, 2, r.stdout + r.stderr)
        self.assertIn("SKIP: live-text: this app build has no LiveTextActivity yet", r.stdout)

    def test_live_text_missing_email_fails(self):
        lt = {**self.LT, "entities": [e for e in self.LT["entities"] if e["kind"] != "EMAIL"]}
        self.f.set(pm_dump="dev.omalauncher.livetext.LiveTextActivity", media_id=41, livetext=[lt])
        r = self.f.run([sys.executable, str(ROOT / "tools/phone/verify/live-text.py"), os.path.join(self.tmp, "o")],
                       env={**os.environ, **self.f.env, "POWCHECK_BUDGET_S": "60"})
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn("no ['EMAIL'] found", r.stdout)


if __name__ == "__main__":
    unittest.main(verbosity=1)
