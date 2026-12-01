#!/usr/bin/env python3
"""quality.py's FAIL classifier on fixture logs (test/tier1/fixtures/check-quality/, excerpts of real queue logs):
'the check's own code died' only for rc 126/127 or a bash/Python error from the check's OWN files - never for
stderr noise (a /proc/<pid>/cmdline read of an exited process, a grep of a vanished temp file, a foreign tool's
error) and never when the verdict names a product step (12-01: bf-coldstart's 8 'check' FAILs were real frame-*
product FAILs). A structured 'RESULT <check>: FAIL <step>' with no check fix after it is product, not flaky."""
import importlib.util
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
FIX = ROOT / "test/tier1/fixtures/check-quality"
spec = importlib.util.spec_from_file_location("quality", ROOT / "tools/phone/verify/quality.py")
q = importlib.util.module_from_spec(spec)
spec.loader.exec_module(q)


def job(log, script, end=1000):
    text = (FIX / log).read_text()
    line = ""
    for ln in reversed(text.splitlines()):
        if q.VERDICT.match(ln):
            line = ln
            break
    return {"job": log, "script": script, "task": "broforce-launch-time", "end": end, "kind": "fail", "line": line,
            "text": text}


def classify(j, passes_at=(), cms=()):
    runs = [j] + [{"kind": "pass", "end": t} for t in passes_at]
    return q.classify(j, {j["script"]: runs}, list(cms))


class Classifier(unittest.TestCase):
    def test_noise_beside_product_verdict_is_not_a_check_crash(self):
        j = job("noise-product.log", "bf-coldstart.sh")
        self.assertEqual(q.check_died(j), "")
        cls, why = classify(j, passes_at=[2000])
        self.assertEqual(cls, "product", why)
        self.assertIn("frame-steam", why)

    def test_own_crash_beside_product_step_stays_with_the_commits(self):
        j = job("product-step-own-noise.log", "bf-return.sh")
        self.assertEqual(q.check_died(j), "")
        self.assertEqual(classify(j)[0], "product")
        # a check fix that followed still decides it
        fix = (1500, "bf-return check: wait for the resume frame\n", ["tools/phone/verify/bf-return.sh"])
        self.assertEqual(classify(j, cms=[fix])[0], "check")

    def test_real_check_crashes(self):
        for log, script, says in (("shell-crash.log", "e2e-desktop.sh", "e2e-desktop.sh: unbound variable"),
                                  ("lib-crash.log", "bf-fold.sh", "powos-bf-lib.sh: unbound variable"),
                                  ("py-crash.log", "bf-pacing.sh", "bf-frames.py: ValueError"),
                                  ("inline-py-crash.log", "ai-tab-head.sh", "<string>: SyntaxError"),
                                  ("rc127.log", "game-resize.sh", "rc 127")):
            with self.subTest(log=log):
                cls, why = classify(job(log, script), passes_at=[2000])
                self.assertEqual(cls, "check")
                self.assertIn(says, why)

    def test_foreign_errors_are_not_the_check(self):
        j = job("foreign-noise.log", "plasma-modes.sh")
        self.assertEqual(q.check_died(j), "")
        self.assertEqual(classify(j)[0], "open")
        self.assertEqual(classify(j, passes_at=[2000])[0], "flaky")

    def test_env_first(self):
        cls, why = classify(job("env.log", "aod.sh"))
        self.assertEqual(cls, "env")
        self.assertIn("phone offline", why)


if __name__ == "__main__":
    unittest.main()
