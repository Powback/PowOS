#!/usr/bin/env python3
"""bf-coldstart.py / direct-scanout-on.py (12-01 migration onto lib/powcheck.py): their decisions, without a phone -
a game already running is not judged (never closed), the phone side's RESULT decides, the direct-scanout wrapper's
verdict names the wrapped check's own line and tells 'nothing connected' (not judged) from 'never offered' / 'blocked'
/ 'KWin sent none' (FAIL), from the 11-05 logs it misread."""
import importlib.util
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
V = ROOT / "tools/phone/verify"
sys.path.insert(0, str(V / "lib"))


def load(name):
    spec = importlib.util.spec_from_file_location(name.replace("-", "_"), V / f"{name}.py")
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    return m


bc, ds = load("bf-coldstart"), load("direct-scanout-on")
PS = """  PID ARGS
 4088 S:\\steamapps\\common\\Broforce\\Broforce_beta.exe -screen-fullscreen 0
 4001 /home/powos/.local/share/Steam/steamrtarm64/reaper SteamLaunch AppId=274190 -- /x
 5001 /home/powos/.local/share/Steam/steamrtarm64/reaper SteamLaunch AppId=2741900 -- /y
 6517 /home/powos/.local/share/Steam/steam -silent
"""


class Coldstart(unittest.TestCase):
    def test_args(self):
        a = bc.parse_args(["app:1167630", "win:RimWorld by Ludeon", "cfg:arm64", "steam", "resume"])
        self.assertEqual(a["app"], "1167630")
        self.assertEqual(a["args"], ["cfg:arm64", "steam"])
        self.assertTrue(a["resume"])
        self.assertTrue(any(e.startswith("WIN_B64=") for e in a["envs"]))
        with self.assertRaises(bc.BadArgs):
            bc.parse_args(["app:557340 steam"])

    def test_game_running_found_exactly(self):
        self.assertEqual(bc.game_pids(PS, "274190"), [4001])
        self.assertEqual(bc.game_pids(PS, "1167630"), [])

    def test_running_is_not_judged_and_says_who(self):
        self.assertIn("user is playing", bc.running_verdict([4001], 12, "274190"))
        v = bc.running_verdict([4001], 4000, "274190")
        self.assertTrue(v.startswith("STOP:") and "not closed" in v and "left over" in v)

    def test_verdict(self):
        self.assertEqual(bc.verdict(["x", "RESULT bf-coldstart:  steam#1 window 6219 frame 14453;"])[0], "pass")
        self.assertEqual(bc.verdict(["RESULT bf-coldstart: FAIL frame-steam -  steam#1 window 9521 frame -;"])[0], "fail")
        self.assertEqual(bc.verdict(["user input at 12:00 - closing"])[0], "notnow")
        self.assertEqual(bc.verdict(["not ready: Steam downloading"])[0], "notnow")
        self.assertEqual(bc.verdict(["== steam #1"]), ("fail", "FAIL run: no RESULT line"))

    def test_boost_summary(self):
        t = "holder 2026-11-11 21:32 boost on\nhook versionName=1\nhooklog x appType 4 y\nclamp_after policy0=1/2 "
        s = bc.boost_summary(t, "/o/boost.txt")
        self.assertIn("holder: engaged", s)
        self.assertIn("1 appType-4 answers", s)
        self.assertIn("clamp_after policy0=1/2", s)


DRAW = "kwin_backend_anland: window task %d draw: 0.98 ms CPU; direct-eligible %d/%d; direct sent %d, held 0"


class DirectScanout(unittest.TestCase):
    def ev(self, *lines):
        return ds.kwin_evidence("\n".join(lines))

    def test_evidence_sums(self):
        e = self.ev("window task 11 live, QSize(1116, 2484) for \"Broforce\"",
                    "kwin_backend_anland: window task 11 direct scanout offered by the consumer, caps 1",
                    DRAW % (11, 200, 204, 190), DRAW % (11, 0, 10, 0))
        self.assertEqual((e["live"], e["offered"], e["eligible"], e["frames"], e["sent"]), ([11], [11], 200, 214, 190))

    def test_already_running_not_judged(self):
        k, line = ds.decide(0, self.ev(), "", running_before=True)
        self.assertEqual(k, "notnow")
        self.assertIn("not closed", line)

    def test_inner_fail_with_direct_frames_names_its_line(self):
        # 11-05 19:21 bf-quiet: 510/513 went direct, bf-quiet's own FAIL hidden under "back to '0'".
        e = self.ev("window task 11 direct scanout offered by the consumer, caps 1", DRAW % (11, 513, 513, 510))
        k, line = ds.decide(1, e, "FAIL t=0s: game CPU 19% < 25% (not running?)")
        self.assertEqual(k, "fail")
        self.assertIn("game CPU 19%", line)
        self.assertIn("510/513", line)

    def test_pass(self):
        e = self.ev("window task 8 live", "window task 8 direct scanout offered by the consumer, caps 1",
                    DRAW % (8, 6000, 6347, 1))
        self.assertEqual(ds.decide(0, e, "PASS: x")[0], "pass")

    def test_nothing_connected_is_not_judged(self):
        self.assertEqual(ds.decide(1, self.ev(), "FAIL t=0s: the game's window not in front")[0], "notnow")

    def test_never_offered_is_a_fail(self):
        # 11-05 18:50: task 5 live and drawing, eligible 200/200, no consumer offer at all (that APK).
        e = self.ev("window task 5 live", DRAW % (5, 200, 200, 0))
        k, line = ds.decide(0, e, "", app_offers=1)
        self.assertEqual(k, "fail")
        self.assertIn("never offered", line)

    def test_offered_but_none_sent(self):
        e = self.ev("window task 18 direct scanout offered by the consumer, caps 1", DRAW % (18, 3000, 3303, 0))
        self.assertIn("KWin sent none", ds.decide(0, e, "")[1])
        e = self.ev("window task 18 direct scanout offered by the consumer, caps 1", DRAW % (18, 0, 3303, 0))
        self.assertIn("direct blocker", ds.decide(0, e, "")[1])

    def test_rc3_and_env_pass_through(self):
        self.assertEqual(ds.decide(3, self.ev(), "STOP: touched")[0], "notnow")
        self.assertEqual(ds.decide(5, self.ev(), "ENV: x")[0], "env")

    def test_last_verdict(self):
        self.assertEqual(ds.last_verdict(["PASS game", "artefacts: x", "noise"]), "PASS game")
        self.assertEqual(ds.game_pids(PS), [4088, 4001, 5001])


if __name__ == "__main__":
    unittest.main()
