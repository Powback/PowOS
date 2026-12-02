#!/usr/bin/env python3
"""The one runner for the phone checks' tier-1 tests: test/tier1/powcheck/test_*.py, one file per check (test_lib.py =
tools/phone/verify/lib/powcheck.py itself) on the FAKE PHONE (test/tier1/fake-phone/fakephone.py), whose clock skips
the polling sleeps (fakephone.Clock; real device deadlines and every assertion unchanged).

Split per check (powcheck-speed, 12-02) so parallel agents migrating different checks no longer rebase on one 945-line
file; the files run side by side, each in its own process (the fake phone keeps its state in each test's tmp dir).
  python3 test/tier1/test-powcheck.py              exit 0 = all pass
  python3 test/tier1/test-powcheck.py aod standby  only the files whose name has one of these
  python3 test/tier1/test-powcheck.py --serial     one file at a time"""
import concurrent.futures
import os
import re
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent / "powcheck"


def run(path):
    t0 = time.time()
    p = subprocess.run([sys.executable, str(path)], capture_output=True, text=True, timeout=280)
    return path.name, p.returncode, p.stdout + p.stderr, time.time() - t0


def main(argv):
    serial = "--serial" in argv
    names = [a for a in argv if not a.startswith("--")]
    files = sorted(f for f in HERE.glob("test_*.py") if not names or any(n in f.name for n in names))
    if not files:
        print(f"no test file matches {names}")
        return 2
    t0, ran, bad = time.time(), 0, []
    with concurrent.futures.ThreadPoolExecutor(1 if serial else min(len(files), os.cpu_count() or 4)) as pool:
        for name, rc, out, s in pool.map(run, files):
            m = re.search(r"^Ran (\d+) test", out, re.M)
            ran += int(m.group(1)) if m else 0
            if rc:
                bad.append(name)
                print(out.rstrip())
            print(f"{'FAIL' if rc else 'ok  '} {name} ({m.group(1) if m else '?'} tests, {s:.1f} s)")
    print(f"Results: {ran} tests in {len(files)} files, {len(bad)} file(s) failed, {time.time() - t0:.1f} s"
          + (f": {' '.join(bad)}" if bad else ""))
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
