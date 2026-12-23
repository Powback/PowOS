#!/usr/bin/env python3
"""powos-padd: a game Steam doesn't run (Venice Unleashed) gets the on-screen controls as an Xbox pad while it runs -
only Steam turns the Deck controller into one - and the Deck controller has them back when it ends."""
import importlib.machinery
import importlib.util
import os
import pathlib
import tempfile
import unittest

SOURCE = pathlib.Path(__file__).resolve().parents[2] / "targets/android/session/powos-padd"
loader = importlib.machinery.SourceFileLoader("powos_padd", str(SOURCE))
mod = importlib.util.module_from_spec(importlib.util.spec_from_loader("powos_padd", loader))
loader.exec_module(mod)


class Pad:
    fd = 7

    def __init__(self):
        self.got, self.closed = [], False

    def apply(self, s):
        self.got.append(s)

    def tick(self):
        pass

    def interval(self):
        return None

    def close(self):
        self.closed = True


class Xbox(unittest.TestCase):
    def test_the_controls_follow_the_game(self):
        base, xbox, want = Pad(), Pad(), [False]
        pads = mod.GamePads(base, lambda: want[0], lambda: xbox)
        pads.tick()
        pads.apply("a")
        want[0], pads.next = True, 0
        pads.tick()
        pads.apply("b")
        self.assertEqual((base.got, xbox.got), (["a", mod.NEUTRAL], ["b"]))
        want[0], pads.next = False, 0
        pads.tick()
        pads.apply("c")
        self.assertTrue(xbox.closed)
        self.assertEqual((base.got, xbox.got), (["a", mod.NEUTRAL, "c"], ["b", mod.NEUTRAL]))
        self.assertLessEqual(pads.interval(), mod.XBOX_POLL_S)

    @unittest.skipUnless(os.path.isdir("/proc/self"), "needs Linux /proc")
    def test_wanted_while_the_launcher_runs(self):
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "pad-xbox")
            self.assertFalse(mod.xbox_wanted(path))
            pathlib.Path(path).write_text(f"{os.getpid()}\n")
            self.assertTrue(mod.xbox_wanted(path))
            pathlib.Path(path).write_text("4194999\n")
            self.assertFalse(mod.xbox_wanted(path))


if __name__ == "__main__":
    unittest.main()
