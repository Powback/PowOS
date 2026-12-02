#!/usr/bin/env python3
"""notif-snooze.py end to end on the fake phone.
Run all of them through test/tier1/test-powcheck.py (the one runner); this file alone: python3 test/tier1/powcheck/test_notif_snooze.py"""
import os  # noqa: F401
import sys  # noqa: F401
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import CheckRun  # noqa: E402,F401


class NotifSnooze(CheckRun):
    # notif-snooze.py: the card shows once posted, a long press opens the choices, "15 min" snoozes it.
    SNOOZE_KEY = "0|com.android.shell|1|powos-check-snooze|2000"
    CARD = ".notif-panel.shown .notif.tile"

    def snooze_rules(menu=True):
        card = lambda kids: {"text": "Snooze check snooze check powos-check-snooze", "rect": [0, 500, 1000, 200],  # noqa: E731
                             "children": {".notif-snooze button[role=menuitem]": kids}}
        buttons = [{"text": t, "rect": [100 + 120 * i, 600, 100, 40]} for i, t in enumerate(["15 min", "1 h", "2 h", "Tomorrow"])]
        post = {"when": "cmd notification post", "set": {"dom": {"shade": {NotifSnooze.CARD: [card([])]}}}}
        press = {"when": "input swipe 60 530 60 530 750", "set": {"dom": {"shade": {NotifSnooze.CARD: [card(buttons)]}}}}
        snooze = {"when": "input tap 150 620", "set": {"dom": {"shade": {NotifSnooze.CARD: []}}, "notifs": [], "snoozed": [
            {"key": NotifSnooze.SNOOZE_KEY, "pkg": "com.android.shell", "title": "Snooze check", "text": "x", "tag": "powos-check-snooze"}]}}
        return [post, press, snooze] if menu else [post]

    def test_notif_snooze_pass_and_cleaned(self):
        self.f.set(on=NotifSnooze.snooze_rules())
        r = self.check("notif-snooze.py")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("PASS: long press on the card -> 15 min / 1 h / 2 h / Tomorrow", r.stdout)
        s = self.f.state()
        self.assertEqual((s["on"], s["notifs"], s["snoozed"]), ([], [], []))  # unsnoozed, then dismissed
        self.assertNotIn("SyntaxError", r.stdout)

    def test_notif_snooze_no_menu_fails(self):
        self.f.set(on=NotifSnooze.snooze_rules(menu=False))
        r = self.check("notif-snooze.py")
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn("didn't open the four Snooze choices", r.stdout)
        self.assertEqual(self.f.state()["notifs"], [])

    def test_notif_snooze_old_host_skips(self):
        self.f.set(snooze=False)
        r = self.check("notif-snooze.py")
        self.assertEqual(r.returncode, 5, r.stdout + r.stderr)
        self.assertIn("SKIP: this APK's notifications.list has no snooze", r.stdout)
        self.assertEqual(self.f.state()["notifs"], [])


if __name__ == "__main__":
    unittest.main(verbosity=1)
