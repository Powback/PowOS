#!/usr/bin/env python3
"""ww-resize.py's decisions.
Run all of them through test/tier1/test-powcheck.py (the one runner); this file alone: python3 test/tier1/powcheck/test_ww_resize.py"""
import os  # noqa: F401
import sys  # noqa: F401
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import load_check  # noqa: E402,F401


class WwResizeDecisions(unittest.TestCase):
    """ww-resize.py (12-01: 18 check FAILs in 35 days were its own INCONCLUSIVE/budget lines): what is a FAIL, what is
    not judged, and the frame/KWin/load arithmetic carried over from the shell version unchanged."""

    def setUp(self):
        self.m = load_check("ww-resize")

    def test_frames_missed_late_held(self):
        p = 8333333
        # presented at 0 (dropped), 1p, 3p (1 missed: its buffer GPU-done late -> late), 6p (2 missed, done early -> held), +200 ms idle.
        rows = [(0, 0, 0), (0, p, p), (0, 3 * p, 3 * p - 1), (0, 6 * p, p), (0, 6 * p + 200_000_000, 0)]
        lat = f"{p}\n" + "\n".join(" ".join(map(str, r)) for r in rows)
        n, miss, mx, late, held = self.m.frames(lat)
        self.assertEqual((n, miss, late, held), (4, 3, 1, 2))  # presented 0 = not shown, dropped
        self.assertEqual(mx, round(3 * p / 1e6, 1))  # the 200 ms idle gap is not a hitch
        self.assertEqual(self.m.frames(""), (0, 0, 0, 0, 0))
        self.assertEqual(self.m.frames(f"{p}\n0 9223372036854775807 0\n"), (0, 0, 0, 0, 0))  # pending rows dropped

    def test_a_snap_is_no_missed_frame(self):
        p, end = 8_333_333, 2_000_000_000
        up = 1000.0  # page ms of the finger's up
        zero = end - self.m.UP_NS - up * 1e6
        log = [["d", 300.0]]
        for i in range(84):  # a move every 8.33 ms; the size follows until 850 ms, then the snap holds it
            t = 305 + i * 8.33
            log.append(["m", t])
            if t < 850:
                log.append(["s", t + 1])
        log.append(["u", up])
        held = self.m.holds(log, end)
        self.assertEqual(len(held), 2)  # up to the first size, and the snap
        ns = lambda ms: int(zero + ms * 1e6)  # noqa: E731
        seen = [ns(320 + i * 8.3333) for i in range(68)]  # shown until 878 ms, the last size + ~25, one more at the end
        lat = lambda ts: f"{p}\n" + "\n".join(f"0 {t} {t}" for t in ts)  # noqa: E731
        moving = (ns(250), end)
        self.assertGreater(self.m.frames(lat([*seen, ns(990)]), moving)[1], 5)
        self.assertEqual(self.m.frames(lat([*seen, ns(990)]), moving, held)[1], 0)
        # The still frame before the finger's down to the first move's: no miss; a first move 100 ms late is one.
        self.assertEqual(self.m.frames(lat([ns(255), ns(331), *seen[2:]]), moving, held)[1], 0)
        self.assertGreater(self.m.frames(lat([ns(255), *seen[14:]]), moving, held)[1], 5)
        # A stall while the size follows is still one.
        self.assertEqual(self.m.frames(lat([*seen[:20], *seen[27:]]), moving, held)[1], 7)
        # A page that hung: no moves reached it, so nothing was held on purpose.
        hung = [e for e in log if e[0] != "m" or e[1] < 850]
        self.assertEqual(len(self.m.holds(hung, end)), 1)
        self.assertEqual(self.m.holds([], end), [])

    def test_kwin(self):
        kl = ("x window task 3 frames: last 5 s 40 commits, 40 drawn\nx window task 3 resized: 16 commits\n"
              "x window task 3 frames: last 5 s 30 commits, 27 drawn")
        self.assertEqual(self.m.kwin_frames(kl), (70, 67))
        line = "window task 26 frames: last 5 s %d commits, %d drawn (3.2 fps); commit -> drawn median 10 ms, p90 %d ms, max 20 ms\n"
        self.assertFalse(self.m.kwin_lost(line % (114, 57, 19)))  # several changes in one drawn frame: none lost
        self.assertTrue(self.m.kwin_lost(line % (12, 0, 0)))
        self.assertTrue(self.m.kwin_lost(line % (12, 11, 298)))
        self.assertFalse(self.m.kwin_lost(line % (0, 2, 0)))

    def test_resized_follows_half_the_finger(self):
        self.assertTrue(self.m.resized([0, 0, 1000, 800], [0, 0, 850, 800], -300, 0))
        self.assertFalse(self.m.resized([0, 0, 1000, 800], [0, 0, 900, 800], -300, 0))
        self.assertFalse(self.m.resized([0, 0, 1000, 800], [0, 0, 700, 750], -300, -200))
        self.assertFalse(self.m.resized(None, [0, 0, 1, 1], -300, 0))

    def test_cpu_load_names_only_others(self):
        s = ("kate edge in trace: CPU over the drag (1000 ms): com.powos.app 1400, kate 900, Broforce 800, "
             "/system/bin/surfaceflinger 900\nkate corner in trace: CPU over the drag (1000 ms): steam 700")
        self.assertEqual(self.m.cpu_load(s, "kate", "kate edge"), "Broforce 800 ms of 1000 ms")

    def test_limiter_named_for_its_own_gesture(self):
        s = "kate edge in trace: CPU over the drag (900 ms): x 1\nkate edge out trace: limiter: ColorOS held home at 60 fps for 48 frames"
        self.assertEqual(self.m.limited(s, "kate edge"), "ColorOS held home at 60 fps for 48 frames")
        self.assertEqual(self.m.limited(s, "kate corner"), "")

    def test_diagnostic_product_vs_capture(self):
        self.assertEqual(self.m.diag_class("VALID diagnostic only: window=4", 0), "valid")
        self.assertEqual(self.m.diag_class("INCONCLUSIVE diagnostic: window container lost its corner radius during the drag", 1), "fail")
        # 11-10 22:43-23:15's check FAILs: the capture's own misses are not judged.
        for why in ("invalid capture delimiters or order", "device watcher observed no confirmed resize; inspect diagnostic.stderr",
                    "capture not bracketed by page state", "missing exact window container"):
            self.assertEqual(self.m.diag_class(f"INCONCLUSIVE diagnostic: {why}", 1), "inconclusive", why)

    def test_blank_and_verdict(self):
        self.assertEqual(self.m.blank_frames("189 frames, 0 blank, 0 changed >25%, worst diff 8%"), 0)
        self.assertEqual(self.m.blank_frames("120 frames, 3 blank, 9 changed >25%, worst diff 80%"), 3)
        self.assertIsNone(self.m.blank_frames("no frames: crop 8x8+0+0 of 1080: ffmpeg gave no output"))
        content = bytes((x * 37) % 256 for x in range(64))
        self.assertEqual(self.m.blank_count([content, content, bytes(64), bytes([128]) * 64], 64)[0], 2)
        self.assertEqual(self.m.end_kind(1, ["budget"]), "fail")  # a measured miss stands
        self.assertEqual(self.m.end_kind(0, ["no safe resize zone"]), "notnow")  # was "FAIL budget/INCONCLUSIVE"
        self.assertEqual(self.m.end_kind(0, []), "pass")

    def test_cut_names_a_layer_shown_smaller_than_its_buffer(self):
        def dump(w, h):  # the phone's, 12-27: a drag's last size lost, its task still cropped to the size before
            return ("Layers:\n  Layer [7] Task=5751#7\n      geomBufferSize=[0 0 -1 -1] geomContentCrop=[0 0 -1 -1]\n"
                    f"      geomLayerBounds=[0.000000 0.000000 {w}.000000 {h}.000000]\n"
                    "  Layer [8] com.a.calc/com.a.Calc#8\n      geomBufferSize=[0 0 1091 1362] geomContentCrop=[0 0 1091 1362]\n"
                    f"      geomLayerBounds=[0.000000 0.000000 {w}.000000 {h}.000000]\n")
        self.assertEqual(self.m.cut(dump(1033, 1304), "com.a.calc/"), ("1091x1362", "1033x1304"))
        self.assertIsNone(self.m.cut(dump(1091, 1361), "com.a.calc/"))
        self.assertIsNone(self.m.cut(dump(1033, 1304), "com.other/"))


if __name__ == "__main__":
    unittest.main(verbosity=1)
