#!/usr/bin/env python3
"""powos-open-task: a launch with no window in WAIT_S whose process tree still runs (an x86 app under FEX, the user 12-05:
"shown as FAILED while it is still starting") is still going - the helper says "desktop" and stays, never ends it; only
the tree ending with no window is "failed: exited N" (the caller's one failure)."""
import importlib.machinery
import importlib.util
import os
import pathlib
import subprocess
import tempfile
import time
import unittest

SOURCE = pathlib.Path(__file__).resolve().parents[2] / "targets/android/session/powos-open-task"


def load(run):
    os.environ["XDG_RUNTIME_DIR"] = run
    loader = importlib.machinery.SourceFileLoader("powos_open_task", str(SOURCE))
    spec = importlib.util.spec_from_loader("powos_open_task", loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


class SlowStart(unittest.TestCase):
    @unittest.skipUnless(os.path.isdir("/proc"), "needs Linux /proc")
    def test_tree_alive_follows_the_whole_session(self):
        with tempfile.TemporaryDirectory() as run:
            mod = load(run)
            self.assertFalse(mod.tree_alive(None))
            # COMMAND exits at once but leaves a child running (a launcher script handing off to the real app).
            p = subprocess.Popen(["/bin/sh", "-c", "sleep 2 & exit 0"], start_new_session=True)
            p.wait()
            self.assertTrue(mod.tree_alive(p), "its child still runs: the launch is going on")
            deadline = time.monotonic() + 5
            while mod.tree_alive(p) and time.monotonic() < deadline:
                time.sleep(0.1)
            self.assertFalse(mod.tree_alive(p))

    def test_timeout_waits_while_the_tree_runs(self):
        src = SOURCE.read_text()
        timed_out = src[src.index("    def timed_out():"):src.index("    def slow_start():")]
        # The slow start is checked before the launch is given up ("desktop" + exit).
        self.assertLess(timed_out.index("slow_start()"), timed_out.index('finish("task" if state["shown"] else "desktop")'))
        slow = src[src.index("    def slow_start():"):src.index("    service = Service()")]
        self.assertIn('tree_alive(state["child"])', slow)
        self.assertIn('status("desktop")', slow)
        self.assertNotIn("finish(", slow)
        watch = src[src.index("    def watch_child("):src.index("    def kwin(")]
        self.assertIn('finish(f"failed: exited', watch)

    def test_a_proton_app_of_none_of_steams_waits_like_a_game(self):
        # Venice Unleashed (steam_app_0): its window after ~35 s, past WAIT_S, went to the Plasma desktop (12-23).
        with tempfile.TemporaryDirectory() as run:
            mod = load(run)
            self.assertIsNone(mod.STEAM_GAME.search(mod.PROTON_APP), "not a game of Steam's to resume or record")
            self.assertEqual(mod.STEAM_GAME.search("steam_app_10").group(2), "10")
        self.assertIn("WAIT_GAME_S if game or PROTON_APP in ids", SOURCE.read_text())


if __name__ == "__main__":
    unittest.main()
