#!/usr/bin/env python3
"""ww-kb-button.py end to end on the fake phone.
Run all of them through test/tier1/test-powcheck.py (the one runner); this file alone: python3 test/tier1/powcheck/test_ww_kb_button.py"""
import os  # noqa: F401
import sys  # noqa: F401
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import ROOT, CheckRun  # noqa: E402,F401


class WwKbButton(CheckRun):
    # --- ww-kb-button.py: typing through webwindows.imeText (the keyboard's commitText), the second tap judged by
    # the host's log, the keyboard always put down
    def kb(self, **state):
        user = self.f.p("user.sh")
        with open(user, "w") as f:
            f.write("#!/usr/bin/env python3\nimport json,os,sys\nS=os.environ['FAKE_STATE'];s=json.load(open(S));t=open(sys.argv[1]).read()\n"
                    "if 'setsid python3 /tmp/ww-kb-probe.py' in t: s['wins']=[{'id':7,'key':'l:ww-kb-probe'}]\n"
                    "if 'cat /tmp/wwc-kbb.out' in t and s.get('probe_out') is not None: print(s['probe_out']); print('<eof>')\n"
                    "if 'pkill -f ww-kb-probe.py' in t: s['probe_killed']=True\njson.dump(s,open(S,'w'))\n")
        os.chmod(user, 0o755)
        dom = {'.webwindow[data-wwid="7"]': [{"rect": [100, 100, 600, 300], "dataset": {"wwid": "7"}, "children": {
            '.ww-button[aria-label="Keyboard"]': [{"rect": [500, 100, 40, 40]}]}}]}
        self.f.set(dom={"home": dom}, size0="1116x2484", **{"kb_button": True, "kb_button_rect": [500, 100, 40, 40], **state})
        return self.f.run([sys.executable, str(ROOT / "tools/phone/verify/ww-kb-button.py"), os.path.join(self.tmp, "o")],
                          env={**os.environ, **self.f.env, "POWCHECK_USER": user, "POWCHECK_BUDGET_S": "60"})

    def test_ww_kb_button_pass(self):
        r = self.kb()
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("committed into w7 through the input connection the keyboard serves after the tap", r.stdout)
        self.assertIn("PASS: down: the second tap put the keyboard down", r.stdout)
        st = self.f.state()
        self.assertFalse(st.get("ime_shown"))
        self.assertTrue(st.get("probe_killed"))
        self.assertFalse(any(i.startswith("text") for i in st.get("input", [])))  # never `input text`

    def test_ww_kb_button_second_tap_not_down_fails_and_keyboard_closed(self):
        r = self.kb(kb_button="up-only", ime_sticks=True)
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn("FAIL: down: after the second tap mInputShown=True, host log: it read the tap as UP", r.stdout)
        self.assertFalse(self.f.state().get("ime_shown"))  # put down at exit even so

    def test_ww_kb_button_text_lost_fails(self):
        r = self.kb(ime_drops=True)
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn("the entry got '', want 'powoskb", r.stdout)

    def test_ww_kb_button_old_apk_is_env(self):
        r = self.kb(no_ime_text=True)
        self.assertEqual(r.returncode, 5, r.stdout + r.stderr)
        self.assertIn("ENV: no webwindows.imeText", r.stdout)
        self.assertFalse(self.f.state().get("ime_shown"))


if __name__ == "__main__":
    unittest.main(verbosity=1)
