#!/usr/bin/env python3
"""focus-modes.py end to end on the fake phone.
Run all of them through test/tier1/test-powcheck.py (the one runner); this file alone: python3 test/tier1/powcheck/test_focus_modes.py"""
import os  # noqa: F401
import sys  # noqa: F401
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import CheckRun  # noqa: E402,F401


class FocusModes(CheckRun):
    # focus-modes.py: the shade as the fake page shows it, and how it reacts to the check's own taps/post ("on" rules).
    TILE = {'[data-key="powos.focus"] button': [{"rect": [100, 200, 40, 40]}]}  # centre 120 220
    CARDS = ".notif-items .notif:not(.notif-digest)"

    def focus_rules(digest=True):
        on = {"when": "input tap 120 220", "set": {"dnd": True, "local": {"shade": {"powos.focus.on": '{"id":"dnd","since":1}'}}}}
        held = {"when": "cmd notification post", "set": {"dom": {"shade": {".notif-digest": [{"text": "1 held"}]}}}}
        off = {"when": "input tap 120 220", "set": {"dnd": False, "local": {"shade": {"powos.focus.on": None}}, "dom": {"shade": {
            ".notif-digest": [{"text": "1 while Do not disturb was on"}] if digest else [],
            ".notif-digest button": [{"text": "Show", "rect": [300, 400, 80, 40]}] if digest else []}}}}
        show = {"when": "input tap 340 420", "set": {"dom": {"shade": {
            FocusModes.CARDS: [{"text": "focus check held while the focus is on"}], ".notif-digest": [], ".notif-digest button": []}}}}
        return [on, held, off, show] if digest else [on, off]

    def test_focus_modes_pass_and_put_back(self):
        self.f.set(dom={"shade": {**self.TILE, self.CARDS: []}}, on=FocusModes.focus_rules(),
                   local={"shade": {"powos.focus.digest": "[old]"}})
        r = self.check("focus-modes.py")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("PASS: the focus tile turns a focus + Do not disturb on/off", r.stdout)
        s = self.f.state()
        self.assertEqual(s["on"], [])  # every reaction happened: both tile taps, the post, Show
        self.assertEqual((s["notifs"], s["dnd"]), ([], False))  # its notification dismissed, Do not disturb as it was
        self.assertEqual(s["local"]["shade"], {"powos.focus.digest": "[old]"})  # the stored digest back, no focus on
        self.assertNotIn("SyntaxError", r.stdout)

    def test_focus_modes_no_digest_fails_and_cleans_up(self):
        self.f.set(dom={"shade": {**self.TILE, self.CARDS: []}}, on=FocusModes.focus_rules(digest=False))
        r = self.check("focus-modes.py")
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn("FAIL: no digest card counting it", r.stdout)
        self.assertIn("FAIL: no Show on the digest card", r.stdout)
        self.assertEqual((self.f.state()["notifs"], self.f.state()["dnd"]), ([], False))

    def test_focus_modes_users_focus_is_env(self):
        self.f.set(dom={"shade": self.TILE}, local={"shade": {"powos.focus.on": '{"id":"work","since":5}'}})
        r = self.check("focus-modes.py")
        self.assertEqual(r.returncode, 5, r.stdout + r.stderr)
        self.assertIn("ENV: a focus is on already", r.stdout)
        self.assertEqual(self.f.state()["local"]["shade"]["powos.focus.on"], '{"id":"work","since":5}')


if __name__ == "__main__":
    unittest.main(verbosity=1)
