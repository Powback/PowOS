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


def split(data):
    return [data[i:i + mod.EVENT.size] for i in range(0, len(data), mod.EVENT.size)]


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

    def test_one_pad_steams_when_it_has_one(self):
        """A second pad of ours came after Steam's silent one, and a game that reads only controller 1 got nothing."""
        with tempfile.TemporaryDirectory() as d:
            for n, (name, vendor, product) in enumerate([("Microsoft X-Box 360 pad", "045e", "028e"),
                                                         ("Microsoft X-Box 360 pad 1", "28de", "11ff"),
                                                         ("Microsoft X-Box 360 pad 0", "28de", "11ff")]):
                dev = pathlib.Path(d, f"event{n}", "device")
                (dev / "id").mkdir(parents=True)
                (dev / "name").write_text(name + "\n")
                (dev / "id/vendor").write_text(vendor + "\n")
                (dev / "id/product").write_text(product + "\n")
            self.assertEqual(mod.steam_pads(d), ["/dev/input/event2", "/dev/input/event1"])
        with tempfile.NamedTemporaryFile() as node:
            pad = mod.SteamPad(node.name)
            pad.apply((1, 0, -32768, 0, 0, 0, 255))
            events = [mod.EVENT.unpack(e)[2:] for e in split(node.read())]
            pad.close()
        self.assertIn((mod.EV_KEY, 0x130, 1), events)
        self.assertIn((mod.EV_ABS, mod.ABS_Y, -32768), events)
        self.assertIn((mod.EV_ABS, mod.ABS_RZ, 255), events)
        self.assertEqual(events[-1], (mod.EV_SYN, 0, 0))

    def test_steam_quitting_mid_game_gets_the_game_another_pad(self):
        class Gone(Pad):
            def apply(self, s):
                raise OSError(19, "No such device")
        made = [Gone(), Pad()]
        first, second = made
        pads = mod.GamePads(Pad(), lambda: True, lambda: made.pop(0))
        pads.tick()
        pads.apply("a")
        self.assertTrue(first.closed)
        pads.tick()
        pads.apply("b")
        self.assertEqual(second.got, ["b"])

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
