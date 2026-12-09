#!/usr/bin/env python3
"""window-lock.sh's ONE keyguard rule on the FAKE PHONE (keyguard none | swipe | pin): a PIN keyguard is never dismissed
(`wm dismiss-keyguard` only raises the PIN pad over the lock face - the OnePlus has a PIN since 12-03), the verify
queue's window waits with "phone locked with PIN - waiting for the user to unlock" (runner log + `queue.sh status`'s
waitwhy file) and takes the window once the user unlocks; a check's keyguard_off exits 3 (not now) behind a PIN.
Run through test/tier1/test-powcheck.py; alone: python3 test/tier1/powcheck/test_pin_wait.py"""
import os
import subprocess
import sys
import threading
import time
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import ROOT, Base  # noqa: E402

WL = ROOT / "tools/phone/verify/window-lock.sh"
WHY = "phone locked with PIN - waiting for the user to unlock"


class PinWait(Base):
    def sh(self, script, timeout=30):
        """bash with window-lock.sh sourced, A = the fake phone's adb.sh, HOME = the tmp dir (the verify lock lives there)."""
        env = {**os.environ, "HOME": self.tmp, "A": self.f.p("adb.sh"), "WL_PHONE": self.tmp, "WL_WOKE": self.f.p("woke"),
               "WL_LASTWIN": self.f.p("none"), "WL_CHUNK_S": "1", "WL_PIN_POLL_S": "1"}
        return subprocess.run(["bash", "-c", f'. "{WL}"; sh_() {{ "$A" shell "$*"; }}; {script}'], text=True,
                              capture_output=True, env=env, timeout=timeout)

    def dismissed(self):
        return "wm dismiss-keyguard" in self.f.state().get("input", [])

    def test_pin_locked_reads_the_keyguard(self):
        for kg, want in (("pin", 0), ("swipe", 1), ("none", 1)):
            self.f.set(keyguard=kg)
            self.assertEqual(self.sh("pin_locked").returncode, want, kg)

    def test_keyguard_off_never_dismisses_a_pin(self):
        self.f.set(keyguard="pin")
        r = self.sh('keyguard_off 2268 2440; echo "rc=$?"')
        self.assertEqual(r.returncode, 3, r.stdout + r.stderr)
        self.assertIn(WHY, r.stdout)
        self.assertFalse(self.dismissed())
        self.assertFalse(self.f.state().get("pin_pad"))
        self.assertFalse(any("input swipe" in c for c in self.f.calls()))

    def test_keyguard_off_dismisses_a_swipe_lock(self):
        self.f.set(keyguard="swipe")
        r = self.sh('keyguard_off 2268 2440; echo "rc=$?"')
        self.assertIn("rc=0", r.stdout, r.stderr)
        self.assertEqual(self.f.state()["keyguard"], "none")
        self.f.set(keyguard="none", input=[])
        self.assertIn("rc=0", self.sh('keyguard_off; echo "rc=$?"').stdout)
        self.assertFalse(self.dismissed())  # nothing up: no dismiss at all

    def test_unlock_sh_says_pin_locked(self):
        self.f.set(keyguard="pin")
        r = self.sh('"$A" shell "$WL_UNLOCK_SH"')
        self.assertEqual(r.stdout.strip().splitlines()[-1], "pin locked")
        self.assertFalse(self.dismissed())

    def test_dismiss_sh_skips_a_pin(self):
        self.f.set(keyguard="pin")
        self.sh('"$A" shell "$WL_DISMISS_SH"')
        self.assertFalse(self.dismissed())
        self.f.set(keyguard="swipe")
        self.sh('"$A" shell "$WL_DISMISS_SH"')
        self.assertEqual(self.f.state()["keyguard"], "none")

    def test_queue_window_waits_behind_a_pin(self):
        """Screen on, nobody touching it, PIN keyguard up: no window (no lock taken, no dismiss), the reason said once
        and kept for `queue.sh status`; exit 3 when it never unlocks."""
        self.f.set(keyguard="pin", screen="Awake", idle=900)
        ww = self.f.p("waitwhy")
        r = self.sh(f'WL_WAITWHY={ww}; ( window_lock verify-queue 120 3 >/dev/null || exit 3 )')
        self.assertEqual(r.returncode, 3, r.stderr)
        self.assertEqual(r.stderr.count(WHY), 1, r.stderr)
        with open(ww) as fh:
            self.assertEqual(fh.read().strip(), WHY)
        self.assertFalse(os.path.exists(os.path.join(self.tmp, ".cache/powos-verify.lock")))
        self.assertFalse(self.dismissed())

    def test_queue_window_opens_once_unlocked(self):
        self.f.set(keyguard="pin", screen="Awake", idle=900)
        ww = self.f.p("waitwhy")
        os.makedirs(os.path.join(self.tmp, ".cache"), exist_ok=True)

        def user_unlocks():  # once the queue said it waits for the PIN
            for _ in range(200):
                try:
                    with open(ww) as fh:
                        if WHY in fh.read():
                            break
                except FileNotFoundError:
                    pass
                time.sleep(0.1)
            self.f.set(keyguard="none")
        threading.Thread(target=user_unlocks, daemon=True).start()
        t0 = time.time()
        r = self.sh(f'WL_WAITWHY={ww}; window_lock verify-queue 120 20 >/dev/null && echo GOT; '
                    '[ -d "$HOME/.cache/powos-verify.lock" ] && echo LOCKED')
        self.assertIn("GOT", r.stdout, r.stderr)
        self.assertIn("LOCKED", r.stdout)
        self.assertIn(WHY, r.stderr)
        self.assertLess(time.time() - t0, 30)
        self.assertFalse(os.path.exists(ww))  # the window taken: status no longer says it waits
        self.assertFalse(self.dismissed())


if __name__ == "__main__":
    unittest.main()
