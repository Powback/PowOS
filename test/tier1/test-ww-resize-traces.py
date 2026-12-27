#!/usr/bin/env python3
"""ww-resize.py keeps the raw traces of its last runs only (12-27: 313 runs' traces, 19 GB), and touches nothing else."""
import importlib.util
import os
import sys
import tempfile
import unittest
from pathlib import Path

V = Path(__file__).resolve().parents[2] / "tools/phone/verify"
sys.path[:0] = [str(V), str(V / "lib")]
spec = importlib.util.spec_from_file_location("ww_resize", V / "ww-resize.py")
W = importlib.util.module_from_spec(spec)
spec.loader.exec_module(W)


class Traces(unittest.TestCase):
    def test_only_old_traces_go(self):
        with tempfile.TemporaryDirectory() as root:
            n = W.KEEP_TRACES + 3
            for i in range(n):
                for d in (f"ww-resize-{i:02}", f"other-{i:02}"):
                    Path(root, d).mkdir()
                    for f in ("a.pftrace", "summary.txt"):
                        Path(root, d, f).write_text("x")
                        os.utime(Path(root, d, f), (1000 + i, 1000 + i))
            W.drop_old_traces(root)
            left = sorted(p.parent.name for p in Path(root).glob("ww-resize-*/*.pftrace"))
            self.assertEqual(left, [f"ww-resize-{i:02}" for i in range(3, n)])
            self.assertEqual(len(list(Path(root).glob("ww-resize-*/summary.txt"))), n)
            self.assertEqual(len(list(Path(root).glob("other-*/a.pftrace"))), n)


if __name__ == "__main__":
    unittest.main()
