#!/usr/bin/env python3
"""shade-panel.py's decisions.
Run all of them through test/tier1/test-powcheck.py (the one runner); this file alone: python3 test/tier1/powcheck/test_shade_panel.py"""
import os  # noqa: F401
import sys  # noqa: F401
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import load_check  # noqa: E402,F401


class ShadePanelDecisions(unittest.TestCase):
    """shade-panel.py's 12-01 false FAILs: over-pull judged on a panel with nowhere to go; a shut shade not 'folded'."""

    def setUp(self):
        self.m = load_check("shade-panel")

    def test_overpull_skipped_at_the_bottom_or_whole(self):
        self.assertTrue(self.m.nothing_to_overpull({"whole": True, "e": 900}, 2484))
        self.assertTrue(self.m.nothing_to_overpull({"whole": False, "e": 2484}, 2484))
        self.assertFalse(self.m.nothing_to_overpull({"whole": False, "e": 1500}, 2484))

    def test_shut_shade_is_folded(self):
        self.assertTrue(self.m.folded({"whole": True, "q": 0.01}))
        self.assertTrue(self.m.folded({"whole": False, "q": 1}))
        self.assertFalse(self.m.folded({"whole": True, "q": 1}))
        self.assertFalse(self.m.folded(None))

    def test_blur_cover(self):
        sf = ("  Layer [12] PowOS shade#1\n      blurRegions: radius=60 alpha=1.000 rect=[0, 0, 1116, 1900]\n"
              "  Layer [13] Other#2\n      radius=99 rect=[0, 0, 5000, 5000]")
        b = self.m.blur_regions(sf)[-1]
        self.assertEqual(b, (60.0, 0, 0, 1116, 1900))
        self.assertIsNone(self.m.covers({"top": 0, "e": 1899, "l": 0, "r": 1116}, b))
        self.assertIn("doesn't cover", self.m.covers({"top": 0, "e": 2400, "l": 0, "r": 1116}, b))
        self.assertIn("no blur", self.m.covers({"top": 0, "e": 10, "l": 0, "r": 1}, None))


if __name__ == "__main__":
    unittest.main(verbosity=1)
