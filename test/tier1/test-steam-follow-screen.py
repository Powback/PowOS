#!/usr/bin/env python3
"""
Tests for targets/android/pkgs/steam/user_settings.py follow_screen(): Proton's display mode emulation off in a game's
prefix ("EmulateModeset"="N" in user.reg's [Software\\Wine\\X11 Driver]), so Wine's monitor follows KWin's output on a
fold/rotate instead of keeping the launch size (Besiege 346010 withdrew its window off-screen, game-resize 11-18).

Covers: no section -> appended; section without the key -> key inserted after #time; the user's own value (any case)
kept; idempotent; other sections byte-identical; file mode kept; no user.reg -> nothing written; Proton's own import
(module name user_settings, STEAM_COMPAT_DATA_PATH) applies it.
"""

import importlib.util
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
PKG = REPO / "targets/android/pkgs/steam"

spec = importlib.util.spec_from_file_location("powos_us", PKG / "user_settings.py")
us = importlib.util.module_from_spec(spec)
spec.loader.exec_module(us)

HEAD = (b"WINE REGISTRY Version 2\n;; All keys relative to \\\\User\\\\S-1-5-21-0-0-0-1000\n\n#arch=win64\n\n"
        b"[Software\\\\Free Lives\\\\Broforce] 1794356019\n#time=1dd77aeb2b43aae\n\"a\"=dword:00000001\n")
X11 = b"[Software\\\\Wine\\\\X11 Driver] 1794356019\n#time=1dd77aeb2b43aae\n\"Decorated\"=\"N\"\n"
TAIL = b"\n[Software\\\\Wine\\\\X11 Driver\\\\Other] 1794356019\n#time=1\n\"EmulateModeset\"=\"Y\"\n"


class FollowScreen(unittest.TestCase):
    def setUp(self):
        self.t = Path(tempfile.mkdtemp())
        self.reg = self.t / "user.reg"

    def section(self, s):
        i = s.index(b"[Software\\\\Wine\\\\X11 Driver]")
        j = s.find(b"\n[", i + 1)
        return s[i:] if j < 0 else s[i:j]

    def test_no_section_appended(self):
        self.reg.write_bytes(HEAD)
        self.assertEqual(us.follow_screen(str(self.reg)), "set")
        s = self.reg.read_bytes()
        self.assertTrue(s.startswith(HEAD.rstrip(b"\n")))
        self.assertIn(b'"EmulateModeset"="N"', self.section(s))
        self.assertTrue(s.endswith(b"\n"))

    def test_section_without_key(self):
        self.reg.write_bytes(HEAD + b"\n" + X11 + TAIL)
        self.assertEqual(us.follow_screen(str(self.reg)), "set")
        s = self.reg.read_bytes()
        sec = self.section(s)
        self.assertEqual(sec.split(b"\n")[:4], [b"[Software\\\\Wine\\\\X11 Driver] 1794356019", b"#time=1dd77aeb2b43aae",
                                               b'"EmulateModeset"="N"', b'"Decorated"="N"'])
        self.assertTrue(s.startswith(HEAD))
        self.assertTrue(s.endswith(TAIL), "a sub-key's own value is a different section")

    def test_user_value_kept(self):
        for v in (b'"EmulateModeset"="Y"', b'"emulatemodeset"="y"'):
            orig = HEAD + b"\n" + X11.replace(b'"Decorated"', v + b'\n"Decorated"') + TAIL
            self.reg.write_bytes(orig)
            self.assertTrue(us.follow_screen(str(self.reg)).startswith("kept"))
            self.assertEqual(self.reg.read_bytes(), orig)

    def test_idempotent_and_mode(self):
        self.reg.write_bytes(HEAD + b"\n" + X11)
        os.chmod(self.reg, 0o640)
        us.follow_screen(str(self.reg))
        once = self.reg.read_bytes()
        self.assertTrue(us.follow_screen(str(self.reg)).startswith("kept"))
        self.assertEqual(self.reg.read_bytes(), once)
        self.assertEqual(once.count(b"EmulateModeset"), 1)
        self.assertEqual(os.stat(self.reg).st_mode & 0o777, 0o640)
        self.assertFalse(list(self.t.glob("*.powos-tmp")))

    def test_no_user_reg(self):
        self.assertEqual(us.follow_screen(str(self.reg)), "no user.reg")
        self.assertFalse(self.reg.exists())

    def test_protons_import_applies_it(self):
        data = self.t / "compatdata/346010"
        (data / "pfx").mkdir(parents=True)
        (data / "pfx/user.reg").write_bytes(HEAD)
        code = ("import importlib.util,sys; s=importlib.util.spec_from_file_location('user_settings', sys.argv[1]);"
                "m=importlib.util.module_from_spec(s); s.loader.exec_module(m)")
        env = dict(os.environ, STEAM_COMPAT_DATA_PATH=str(data), HOME=str(self.t))
        subprocess.run([sys.executable, "-c", code, str(PKG / "user_settings.py"), "waitforexitandrun"], env=env,
                       check=True)
        self.assertIn(b'"EmulateModeset"="N"', (data / "pfx/user.reg").read_bytes())


OPTS = b'<registry>\n\t<options>\n\t\t<display>\n\t\t\t<index value="0"/>\n\t\t\t<mode value="1"/>\n\t\t</display>\n\t\t<gfx><mode value="1"/></gfx>\n'


class WideDesktop(unittest.TestCase):
    """Teardown 1167630: a wide Wine desktop of its own and the game borderless in it, through Proton's own import."""

    def setUp(self):
        self.t = Path(tempfile.mkdtemp())
        self.data = self.t / "compatdata/1167630"
        self.reg = self.data / "pfx/user.reg"
        self.opts = self.data / "pfx" / us.WIDE_DESKTOP["1167630"][1]
        self.opts.parent.mkdir(parents=True)
        self.reg.write_bytes(HEAD + b"\n" + X11 + TAIL)
        self.opts.write_bytes(OPTS)

    def launch(self, app="1167630", window=None):
        state = self.t / "steam-compat.json"
        state.write_text('{"apps": {"%s": {"window": "%s"}}}' % (app, window) if window else "{}")
        code = ("import importlib.util,sys; s=importlib.util.spec_from_file_location('user_settings', sys.argv[1]);"
                "m=importlib.util.module_from_spec(s); s.loader.exec_module(m)")
        env = dict(os.environ, STEAM_COMPAT_DATA_PATH=str(self.data), HOME=str(self.t), SteamAppId=app,
                   POWOS_STEAM_COMPAT_STATE=str(state))
        subprocess.run([sys.executable, "-c", code, str(PKG / "user_settings.py"), "waitforexitandrun"], env=env,
                       check=True, capture_output=True)

    def test_set_once_and_borderless(self):
        self.launch()
        r = self.reg.read_bytes()
        self.assertIn(b'\n[Software\\\\Wine\\\\Explorer] ', r)
        self.assertIn(b'\n"Desktop"="PowOS"\n', r)
        self.assertIn(b'\n"PowOS"="1920x1080"\n"Default"="1920x1080"\n', r)
        self.assertIn(b'"a"=dword:00000001', r)
        o = self.opts.read_bytes()
        self.assertIn(b'<mode value="2"/>\n\t\t</display>', o)
        self.assertIn(b'<gfx><mode value="1"/></gfx>', o)  # only the display's
        self.launch()
        self.assertEqual(self.reg.read_bytes(), r)

    def test_own_takes_it_out(self):
        self.launch()
        self.launch(window="own")
        self.assertNotIn(b"Explorer", self.reg.read_bytes())
        self.assertIn(b'"a"=dword:00000001', self.reg.read_bytes())

    def test_users_desktop_and_other_games_left_alone(self):
        self.launch(app="346010")
        self.assertNotIn(b"Explorer", self.reg.read_bytes())
        mine = b'\n[Software\\\\Wine\\\\Explorer] 1\n"Desktop"="Mine"\n'
        self.reg.write_bytes(HEAD + X11 + mine)
        self.launch()
        self.assertTrue(self.reg.read_bytes().endswith(mine))


if __name__ == "__main__":
    unittest.main()
