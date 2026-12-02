#!/usr/bin/env python3
"""Shared by test/tier1/powcheck/test_*.py: the fake phone (test/tier1/fake-phone/fakephone.py) with an injected
clock (its polling sleeps skipped, never the assertions), the Base test case, load_check, png."""
import importlib
import importlib.util
import os
import shutil
import struct
import sys
import tempfile
import unittest
import zlib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "tools/phone/verify/lib"))
sys.path.insert(0, str(ROOT / "test/tier1/fake-phone"))
from fakephone import Clock, FakePhone  # noqa: E402

LIB = ROOT / "tools/phone/verify/lib/powcheck.py"
if not shutil.which("node"):
    print("SKIP - no node (the fake phone's page runs in node)")
    sys.exit(0)


def png(path, w, h, fn):
    raw = b"".join(b"\0" + bytes(v for x in range(w) for v in fn(x, y)) for y in range(h))
    chunk = lambda t, b: struct.pack(">I", len(b)) + t + b + struct.pack(">I", zlib.crc32(t + b))  # noqa: E731
    open(path, "wb").write(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0))
                           + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b""))


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="powcheck.")
        self.f = FakePhone(self.tmp)
        self._env = {k: os.environ.get(k) for k in self.f.env}
        os.environ.update(self.f.env)
        import powcheck
        self.pc = importlib.reload(powcheck)
        self.pc.time = Clock()
        self.addCleanup(setattr, self.pc, "time", importlib.import_module("time"))
        self.p = self.pc.Phone()

    def tearDown(self):
        for k, v in self._env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        self.f.close()
        shutil.rmtree(self.tmp, ignore_errors=True)


def load_check(name):
    """A migrated check's module (its decisions as functions; main() only under __main__)."""
    spec = importlib.util.spec_from_file_location(name.replace("-", "_"), ROOT / "tools/phone/verify" / f"{name}.py")
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    return m


class CheckRun(Base):
    """A migrated check, end to end on the fake phone."""

    def check(self, name, *a):
        out = os.path.join(self.tmp, "out")
        return self.f.run([sys.executable, str(ROOT / "tools/phone/verify" / name), out, *a])


class Screensaver(CheckRun):
    # --- standby.py / aod.py: PowOS's screensaver (dream_start/stop/restore, settings put back exactly) ------------------
    USER = {"secure": {"screensaver_components": "com.google.android.deskclock/.Screensaver"},
            "system": {"accelerometer_rotation": "1"}}

    def put_back(self):
        st = self.f.state()
        self.assertEqual(st["settings"], self.USER)  # unset ones deleted again, never written as "null"
        self.assertIsNone(st["dream"])

    def standby_dom(self):
        return {"standby": {".standby-time": [{"text": "12:34"}], ".standby-stack": [{}, {}],
                            ".standby-stack[data-stack=left] .standby-card": [{"dataset": {"kind": "clock"}}],
                            ".standby": [{"dataset": {"night": "0"}}]}}
