#!/usr/bin/env python3
"""tools/phone/verify/lib/powcheck.py against a FAKE PHONE (test/tier1/fake-phone/fakephone.py): every primitive, and
each trap that false-failed a check on 12-01 (quoting, SIGPIPE, bridge arg shape, root-posted notification, the dream
verb). Then the migrated checks' tier-1 runs on the fake phone with the verdicts they must give.
  python3 test/tier1/test-powcheck.py     exit 0 = all pass"""
import importlib
import importlib.util
import os
import shutil
import struct
import subprocess
import sys
import tempfile
import unittest
import zlib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tools/phone/verify/lib"))
sys.path.insert(0, str(ROOT / "test/tier1/fake-phone"))
from fakephone import FakePhone  # noqa: E402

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
        self.p = self.pc.Phone()

    def tearDown(self):
        for k, v in self._env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        shutil.rmtree(self.tmp, ignore_errors=True)


class Shell(Base):
    def test_shell_any_quoting(self):
        for c, want in (("echo 'it'\"'\"'s'", "it's"), ("date -r 0 +'%s %S' >/dev/null; echo ok", "ok"),
                        ("printf '%s|' a 'b c'", "a|b c|"), ("echo $((1+2))", "3")):
            self.assertEqual(self.p.shell(c).out, want, c)
            self.assertEqual(self.p.root(c).out, want, "root: " + c)

    def test_root_is_root_shell_is_not(self):
        self.assertEqual(self.p.root("echo $FAKE_UID").out, "0")
        self.assertEqual(self.p.shell("echo $FAKE_UID").out, "2000")

    def test_list_form_quotes_each_arg(self):
        self.assertEqual(self.p.shell(["echo", "a b", "it's", "$HOME"]).out, "a b it's $HOME")

    def test_rc_and_no_cr(self):
        r = self.p.shell("echo x; exit 7")
        self.assertEqual((r.rc, r.out), (7, "x"))

    def test_su_cmd_plain_without_quote(self):
        self.assertEqual(self.pc.su_cmd("ls /data"), "su -c 'ls /data'")
        self.assertIn("base64 -d", self.pc.su_cmd("echo 'a'"))

    def test_long_output_no_sigpipe(self):
        # The grep -q trap: the whole output read, never cut by a reader leaving early.
        self.assertEqual(len(self.p.shell("seq 1 50000").out.splitlines()), 50000)

    def test_settings_null_roundtrip(self):
        self.assertIsNone(self.p.settings_get("secure", "x"))
        self.p.settings_put("secure", "x", "a b")
        self.assertEqual(self.p.settings_get("secure", "x"), "a b")
        self.p.settings_put("secure", "x", None)
        self.assertNotIn("x", self.f.state()["settings"]["secure"])

    def test_size(self):
        self.assertEqual(self.p.size(), (1116, 2484))


class Cdp(Base):
    def test_eval_values(self):
        self.assertEqual(self.p.eval("home", "1+1"), 2)
        self.assertEqual(self.p.eval("home", "'a\"b'"), 'a"b')
        self.assertEqual(self.p.eval("home", "({k:[1,'x']})"), {"k": [1, "x"]})
        self.assertIsNone(self.p.eval("home", "undefined"))

    def test_eval_throw_is_bridge_error(self):
        with self.assertRaises(self.pc.BridgeError):
            self.p.eval("home", "(()=>{throw new Error('boom')})()")

    def test_transport_miss_raises_never_empty(self):
        self.f.set(cdp_fail=1)
        with self.assertRaises(self.pc.CdpError):
            self.p.eval("home", "1")

    def test_object_literal_braces_survive(self):
        # 71e46670: bash brace-expanded "{k:n.key,t:n.title}" into four evals. Here the js is one argv string.
        self.assertEqual(self.p.eval("shade", "[{k:1,t:2}].map(n=>({k:n.k,t:n.t}))"), [{"k": 1, "t": 2}])


class Bridge(Base):
    def test_args_must_be_a_list(self):
        for bad in ({"a": 1}, "x", 3):
            with self.assertRaises(TypeError):
                self.p.bridge("automations.save", bad)

    def test_exact_shape_reaches_the_host(self):
        self.p.bridge("automations.save", [[{"id": "a"}]])
        self.assertEqual(self.f.state()["automations"], [{"id": "a"}])
        # 8b7a759c: the list passed bare = the host read the first item as the list.
        with self.assertRaises(self.pc.BridgeError) as e:
            self.p.bridge("automations.save", [{"id": "a"}])
        self.assertIn("JSONArray", str(e.exception))

    def test_retry_on_transport_miss(self):
        self.f.set(cdp_fail=2)
        self.assertEqual(self.p.bridge("qs.state", []), {"dnd": False})

    def test_gives_up_after_tries(self):
        self.f.set(cdp_fail=9)
        with self.assertRaises(self.pc.CdpError):
            self.p.bridge("qs.state", [], tries=3)

    def test_warm_waits_for_a_slow_page(self):
        # 7afdd027: the emu's hidden shade page: "no answer" to the first calls, then normal.
        self.f.set(no_answer=2)
        self.assertEqual(self.p.bridge("qs.state", [], page="shade"), {"dnd": False})
        self.assertEqual(self.f.state()["no_answer"], 0)

    def test_page_never_ready_is_not_judged(self):
        self.f.set(no_answer=99)
        with self.assertRaises(self.pc.PageNotReady):
            self.p.warm("shade", timeout=1)

    def test_fn_and_reject(self):
        self.assertEqual(self.p.bridge("qs.state", [], fn="s=>String(s.dnd)"), "false")
        with self.assertRaises(self.pc.BridgeError):
            self.p.bridge("no.such", [])

    def test_wait(self):
        n = {"i": 0}

        def f():
            n["i"] += 1
            return n["i"] >= 3 and "yes"
        self.assertEqual(self.p.wait(f, 5, 0.01), "yes")
        self.assertIsNone(self.p.wait(lambda: False, 0.05, 0.01))


class Notifications(Base):
    def test_post_as_shell_listed_and_dismissed(self):
        self.p.notif_post("tag-1", "it's a title", "text with 'quotes' and $x")
        self.p.notif_post("other", "t", "x")
        keys = self.p.notif_keys("tag-1")
        self.assertEqual(len(keys), 1)
        self.assertTrue(keys[0].startswith("0|com.android.shell|"))
        self.assertEqual(self.f.state()["notifs"][0]["title"], "it's a title")
        self.assertEqual(self.f.state()["notifs"][0]["text"], "text with 'quotes' and $x")
        self.assertEqual(self.p.notif_dismiss("tag-1"), 1)
        self.assertEqual([n["tag"] for n in self.f.state()["notifs"]], ["other"])  # never anything else

    def test_root_post_is_the_trap(self):
        # 2f7e6f20: why notif_post goes as the shell uid - posted as root, the host lists nothing under the shell.
        self.p.root("cmd notification post -t t tag-r x")
        self.assertEqual(self.p.notif_keys("tag-r"), [])


class Dream(Base):
    def test_root_verb(self):
        ok, how = self.p.dream_start()
        self.assertTrue(ok)
        self.assertEqual(how, "root cmd dreams start-dreaming")
        self.assertTrue(self.p.dream_on())
        self.assertTrue(self.p.dream_stop())
        self.assertFalse(self.p.dream_on())

    def test_not_charging_never_starts_and_says_why(self):
        self.f.set(charging=False)
        self.assertFalse(self.p.charging())
        ok, why = self.p.dream_start(wait_s=0.1, timeout_wait_s=0.1)
        self.assertFalse(ok)
        self.assertIn("Somnambulator", why)
        self.assertEqual(self.f.state()["settings"]["system"]["screen_off_timeout"], "10000")
        self.p.dream_restore()
        self.assertNotIn("screen_off_timeout", self.f.state()["settings"]["system"])

    def test_shell_uid_refused(self):
        self.assertIn("Security exception", self.p.shell("cmd dreams start-dreaming").out)


class Misc(Base):
    def test_timer(self):
        self.assertIs(self.p.timer_start("t 1", 60)["ok"], True)
        self.assertEqual(self.f.state()["timers"], {"t 1": 60})
        self.assertIs(self.p.timer_cancel("t 1")["ok"], True)
        self.assertEqual(self.f.state()["timers"], {})

    def test_task(self):
        self.p.task_open("com.oneplus.calculator/.Main", 5)
        self.assertEqual(self.p.task_mode("com.oneplus.calculator"), (100, "freeform"))
        self.assertIsNone(self.p.task_mode("com.other"))
        self.assertTrue(self.p.task_close("com.oneplus.calculator"))
        self.assertIsNone(self.p.task_mode("com.oneplus.calculator"))

    def test_logcat_since(self):
        self.f.set(logcat=["12-01 10:00:00.000  1  1 I LiveText: old", "12-01 10:05:00.000  1  1 I LiveText: new",
                           "12-01 10:05:01.000  1  1 I Other: x"])
        self.assertEqual(self.p.logcat_since("12-01 10:01:00.000", ["LiveText"]).splitlines(),
                         ["12-01 10:05:00.000  1  1 I LiveText: new"])

    def test_idle_and_touched(self):
        self.assertEqual(self.p.idle(), (600, "Awake"))
        self.assertFalse(self.p.touched())
        self.f.set(idle=0)
        self.p.t0 -= 5
        self.assertTrue(self.p.touched())

    def test_regions(self):
        a, b = os.path.join(self.tmp, "a.png"), os.path.join(self.tmp, "b.png")
        png(a, 20, 10, lambda x, y: (0, 0, 0))
        png(b, 20, 10, lambda x, y: (255, 255, 255) if x >= 10 else (0, 0, 0))
        self.assertEqual(self.pc.region_stats(a, (0, 0, 20, 10))["dominant"], 1.0)
        s = self.pc.region_stats(b, (0, 0, 20, 10))
        self.assertAlmostEqual(s["dominant"], 0.5)
        self.assertGreater(s["edges"], 0)
        self.assertAlmostEqual(self.pc.region_diff(a, b, (0, 0, 20, 10)), 0.5)
        self.assertEqual(self.pc.region_diff(a, b, (0, 0, 10, 10)), 0.0)
        self.f.set(shot_png=b)
        self.assertTrue(self.p.shot(os.path.join(self.tmp, "c.png")))


class Where(Base):
    def test_screen_forced_and_confirmed(self):
        self.assertEqual(self.p.screen(), "cover")
        self.assertEqual(self.p.be_on(screen="inner", timeout=2), (True, "inner"))
        self.assertEqual(self.p.screen(), "inner")
        self.p.device_state_reset()
        self.assertEqual(self.p.screen(), "cover")

    def test_home_brought_and_confirmed(self):
        self.f.set(front="com.other/.Main")
        self.assertEqual(self.p.be_on(page="home", timeout=3), (True, "home"))
        self.assertEqual(self.p.front(), "com.powos.app/andro.marchy.HomeShell")

    def test_not_there_says_why(self):
        self.f.set(front="com.other/.Main", home_comes=False)
        ok, why = self.p.be_on(page="home", timeout=0.5)
        self.assertFalse(ok)
        self.assertIn("com.other/.Main", why)

    def test_app_front(self):
        self.p.task_open("com.oneplus.calculator/.Main")
        self.assertTrue(self.p.be_on(app="com.oneplus.calculator", timeout=1)[0])


class CheckVerdicts(Base):
    def script(self, body):
        s = os.path.join(self.tmp, "c.py")
        open(s, "w").write(f"import sys; sys.path.insert(0, {str(LIB.parent)!r})\nfrom powcheck import Check\n{body}\n")
        return self.f.run([sys.executable, s])

    def test_pass_fail_skip_env(self):
        r = self.script("c=Check('x'); c.pass_('a'); c.result('all')")
        self.assertEqual((r.returncode, r.stdout), (0, "PASS: a\nPASS: all\n"))
        r = self.script("c=Check('x'); c.fail('a'); c.fail('b'); c.result('all')")
        self.assertEqual((r.returncode, r.stdout.splitlines()[-1]), (1, "FAIL: 2 step(s) failed"))
        r = self.script("c=Check('x', codes={'skip': 2}); c.skip('no device'); print('after')")
        self.assertEqual((r.returncode, r.stdout), (2, "SKIP: no device\n"))
        r = self.script("c=Check('x'); c.env('no bridge')")
        self.assertEqual((r.returncode, r.stdout), (5, "ENV: no bridge\n"))

    def test_cleanup_lifo_on_every_exit(self):
        body = "c=Check('x'); c.cleanup(lambda: print('one')); c.cleanup(lambda: 1/0, 'bad'); c.cleanup(lambda: print('two'))\n"
        for end, rc in (("c.result('ok')", 0), ("raise RuntimeError('crash')", 3), ("import os,signal; os.kill(os.getpid(), signal.SIGTERM)", 143)):
            r = self.script(body + end)
            self.assertEqual(r.returncode, rc, r.stderr)
            lines = [line for line in r.stdout.splitlines() if not line.startswith(("PASS", "INVALID"))]
            self.assertEqual(lines[:3], ["two", "cleanup bad: failed (division by zero)", "one"], end)
            self.assertEqual(r.stdout.count("one"), 1)

    def test_budget_ends_with_a_verdict(self):
        r = self.script("import time\nc=Check('x', budget_s=1); c.step('slow'); c.cleanup(lambda: print('undone'))\n"
                        "time.sleep(1.2); c.phone.shell('echo hi')")
        self.assertEqual(r.returncode, 3, r.stderr)
        self.assertIn("STOP: x: over its 1 s budget in step 'slow' - not judged", r.stdout)
        self.assertIn("undone", r.stdout)

    def test_crash_is_invalid_not_fail(self):
        r = self.script("c=Check('x'); c.step('s1'); {}['k']")
        self.assertEqual(r.returncode, 3)
        self.assertIn("INVALID: x: check error in step 's1': KeyError", r.stdout)

    def test_be_on_not_there_is_invalid(self):
        self.f.set(fold_works=False)
        r = self.script("c=Check('x'); c.be_on(screen='inner', timeout=0.5)")
        self.assertEqual(r.returncode, 3)
        self.assertIn("INVALID: x: needs the inner screen", r.stdout)

    def test_out_log(self):
        out = os.path.join(self.tmp, "out")
        self.script(f"c=Check('x', out={out!r}); c.fail('y'); c.result('z')")
        self.assertEqual(open(os.path.join(out, "log.txt")).read(), "FAIL: y\nFAIL: 1 step(s) failed\n")


class Cli(Base):
    def cli(self, *a):
        return self.f.run([sys.executable, str(LIB), *a])

    def test_cli(self):
        self.assertEqual(self.cli("eval", "home", "'x'+1").stdout, "x1\n")
        self.assertEqual(self.cli("bridge", "qs.state", "[]").stdout, '{"dnd": false}\n')
        r = self.cli("bridge", "automations.save", '{"a":1}')
        self.assertEqual(r.returncode, 2)
        self.cli("notif-post", "t1", "a b", "it's")
        self.assertEqual(self.cli("notif-keys", "t1").stdout.count("com.android.shell"), 1)
        self.assertEqual(self.cli("notif-dismiss", "t1").stdout, "dismissed 1\n")
        self.f.set(cdp_fail=9)
        self.assertEqual(self.cli("eval", "home", "1").returncode, 4)
        self.assertEqual(self.cli("nope").returncode, 2)
        self.assertEqual(self.cli("shell", "exit 3").returncode, 3)


class Migrated(Base):
    """The migrated checks, end to end on the fake phone: the verdict each must give."""

    def check(self, name, *a):
        out = os.path.join(self.tmp, "out")
        return self.f.run([sys.executable, str(ROOT / "tools/phone/verify" / name), out, *a])

    def test_automations_pass_and_list_put_back(self):
        mine = [{"id": "users", "name": "mine", "on": True, "trigger": {"kind": "place"}, "actions": []}]
        self.f.set(automations=mine, automations_run=True)
        r = self.check("automations.py")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("PASS: a time automation saved for the next minute ran", r.stdout)
        self.assertEqual(self.f.state()["automations"], mine)  # the user's list exactly as it was

    def test_automations_not_run_is_not_judged_at_its_budget(self):
        self.f.set(automations=[], automations_run=False)
        # It would wait for the next minute + 75 s: a 6 s budget ends it with a verdict line, never a silent kill.
        r = self.f.run([sys.executable, str(ROOT / "tools/phone/verify/automations.py"), os.path.join(self.tmp, "o")],
                       env={**os.environ, **self.f.env, "POWCHECK_BUDGET_S": "6"})
        self.assertEqual(r.returncode, 3, r.stdout + r.stderr)
        self.assertIn("over its 6 s budget in step 'it runs from the app' - not judged", r.stdout)
        self.assertEqual(self.f.state()["automations"], [])  # put back even then

    def test_automations_no_bridge_is_env(self):
        self.f.set(cdp_fail=99)
        r = self.f.run([sys.executable, str(ROOT / "tools/phone/verify/automations.py"), os.path.join(self.tmp, "o")],
                       env={**os.environ, **self.f.env, "POWCHECK_BUDGET_S": "8"})
        self.assertIn(r.returncode, (3, 5), r.stdout + r.stderr)
        self.assertNotIn("FAIL", r.stdout)

    # focus-modes.py: the shade as the fake page shows it, and how it reacts to the check's own taps/post ("on" rules).
    TILE = {'[data-key="powos.focus"] button': [{"rect": [100, 200, 40, 40]}]}  # centre 120 220
    CARDS = ".notif-items .notif:not(.notif-digest)"

    def focus_rules(digest=True):
        on = {"when": "input tap 120 220", "set": {"dnd": True, "local": {"shade": {"powos.focus.on": '{"id":"dnd","since":1}'}}}}
        held = {"when": "cmd notification post", "set": {"dom": {"shade": {".notif-digest": [{"text": "1 held"}]}}}}
        off = {"when": "input tap 120 220", "set": {"dnd": False, "local": {"shade": {"powos.focus.on": None}}, "dom": {"shade": {
            ".notif-digest": [{"text": "1 while Do not disturb was on"}] if digest else [],
            ".notif-digest button": [{"text": "Show", "rect": [300, 400, 80, 40]}] if digest else []}}}}
        show = {"when": "input tap 340 420", "set": {"dom": {"shade": {
            Migrated.CARDS: [{"text": "focus check held while the focus is on"}], ".notif-digest": [], ".notif-digest button": []}}}}
        return [on, held, off, show] if digest else [on, off]

    def test_focus_modes_pass_and_put_back(self):
        self.f.set(dom={"shade": {**self.TILE, self.CARDS: []}}, on=Migrated.focus_rules(),
                   local={"shade": {"powos.focus.digest": "[old]"}})
        r = self.check("focus-modes.py")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("PASS: the focus tile turns a focus + Do not disturb on/off", r.stdout)
        s = self.f.state()
        self.assertEqual(s["on"], [])  # every reaction happened: both tile taps, the post, Show
        self.assertEqual((s["notifs"], s["dnd"]), ([], False))  # its notification dismissed, Do not disturb as it was
        self.assertEqual(s["local"]["shade"], {"powos.focus.digest": "[old]"})  # the stored digest back, no focus on
        self.assertNotIn("SyntaxError", r.stdout)

    def test_focus_modes_no_digest_fails_and_cleans_up(self):
        self.f.set(dom={"shade": {**self.TILE, self.CARDS: []}}, on=Migrated.focus_rules(digest=False))
        r = self.check("focus-modes.py")
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn("FAIL: no digest card counting it", r.stdout)
        self.assertIn("FAIL: no Show on the digest card", r.stdout)
        self.assertEqual((self.f.state()["notifs"], self.f.state()["dnd"]), ([], False))

    def test_focus_modes_users_focus_is_env(self):
        self.f.set(dom={"shade": self.TILE}, local={"shade": {"powos.focus.on": '{"id":"work","since":5}'}})
        r = self.check("focus-modes.py")
        self.assertEqual(r.returncode, 5, r.stdout + r.stderr)
        self.assertIn("ENV: a focus is on already", r.stdout)
        self.assertEqual(self.f.state()["local"]["shade"]["powos.focus.on"], '{"id":"work","since":5}')

    # notif-snooze.py: the card shows once posted, a long press opens the choices, "15 min" snoozes it.
    SNOOZE_KEY = "0|com.android.shell|1|powos-check-snooze|2000"
    CARD = ".notif-panel.shown .notif.tile"

    def snooze_rules(menu=True):
        card = lambda kids: {"text": "Snooze check snooze check powos-check-snooze", "rect": [0, 500, 1000, 200],  # noqa: E731
                             "children": {".notif-snooze button[role=menuitem]": kids}}
        buttons = [{"text": t, "rect": [100 + 120 * i, 600, 100, 40]} for i, t in enumerate(["15 min", "1 h", "2 h", "Tomorrow"])]
        post = {"when": "cmd notification post", "set": {"dom": {"shade": {Migrated.CARD: [card([])]}}}}
        press = {"when": "input swipe 60 530 60 530 750", "set": {"dom": {"shade": {Migrated.CARD: [card(buttons)]}}}}
        snooze = {"when": "input tap 150 620", "set": {"dom": {"shade": {Migrated.CARD: []}}, "notifs": [], "snoozed": [
            {"key": Migrated.SNOOZE_KEY, "pkg": "com.android.shell", "title": "Snooze check", "text": "x", "tag": "powos-check-snooze"}]}}
        return [post, press, snooze] if menu else [post]

    def test_notif_snooze_pass_and_cleaned(self):
        self.f.set(on=Migrated.snooze_rules())
        r = self.check("notif-snooze.py")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("PASS: long press on the card -> 15 min / 1 h / 2 h / Tomorrow", r.stdout)
        s = self.f.state()
        self.assertEqual((s["on"], s["notifs"], s["snoozed"]), ([], [], []))  # unsnoozed, then dismissed
        self.assertNotIn("SyntaxError", r.stdout)

    def test_notif_snooze_no_menu_fails(self):
        self.f.set(on=Migrated.snooze_rules(menu=False))
        r = self.check("notif-snooze.py")
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn("didn't open the four Snooze choices", r.stdout)
        self.assertEqual(self.f.state()["notifs"], [])

    def test_notif_snooze_old_host_skips(self):
        self.f.set(snooze=False)
        r = self.check("notif-snooze.py")
        self.assertEqual(r.returncode, 5, r.stdout + r.stderr)
        self.assertIn("SKIP: this APK's notifications.list has no snooze", r.stdout)
        self.assertEqual(self.f.state()["notifs"], [])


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

    def test_standby_pass(self):
        self.f.set(settings=self.USER, dom=self.standby_dom())
        r = self.check("standby.py")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("PASS: the dream is up (root cmd dreams start-dreaming)", r.stdout)
        self.assertIn("PASS: a tap ended StandBy", r.stdout)
        self.assertIn("PASS: StandBy shows on the charger and a tap ends it", r.stdout)
        self.assertTrue(any(i.startswith("tap 621 558") for i in self.f.state()["input"]), self.f.state()["input"])
        self.put_back()

    def test_standby_not_charging_skips_untouched(self):
        self.f.set(settings=self.USER, charging=False)
        r = self.check("standby.py")
        self.assertEqual((r.returncode, r.stdout.strip()), (0, "SKIP: not plugged in - StandBy shows only on a charger"))
        self.put_back()

    def test_standby_tap_not_ending_fails_and_puts_back(self):
        self.f.set(settings=self.USER, dom=self.standby_dom(), tap_ends_dream=False)
        r = self.check("standby.py")
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn("FAIL: StandBy still up 5 s after a tap", r.stdout)
        self.put_back()

    def test_standby_shim(self):
        self.f.set(settings=self.USER, dom=self.standby_dom())
        r = self.f.run(["bash", str(ROOT / "tools/phone/verify/standby.sh")])
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)

    def aod_dom(self, title=None, buttons=0, fp=False):
        d = {".aod-time": [{"text": "12:34"}], ".aod-transport button": [{}] * buttons}
        if title:
            d[".aod-title"] = [{"text": title}]
        if fp:
            d[".aod-fp"] = [{}]
        return {"standby": d}

    def test_aod_pass_playing(self):
        self.f.set(settings=self.USER, dom=self.aod_dom("Song · Artist", 3), playing=True)
        r = self.check("aod.py")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("PASS: now playing on the aod", r.stdout)
        self.assertIn("PASS: no spot (sensor:", r.stdout)
        self.put_back()

    def test_aod_pass_nothing_playing(self):
        self.f.set(settings=self.USER, dom=self.aod_dom())
        r = self.check("aod.py")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("PASS: nothing playing on the phone", r.stdout)

    def test_aod_playing_without_line_fails(self):
        self.f.set(settings=self.USER, dom=self.aod_dom(), playing=True)
        r = self.check("aod.py")
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn("FAIL: the phone plays, the aod has no now-playing line", r.stdout)
        self.put_back()

    def test_aod_fingerprint_spot(self):
        self.f.set(dom=self.aod_dom(fp=True), sensor={"kind": "udfps", "enrolled": True})
        self.assertEqual(self.check("aod.py").returncode, 0)
        self.f.set(dom=self.aod_dom(fp=True), sensor={"kind": "side", "enrolled": True})
        r = self.check("aod.py")
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn("FAIL: a spot drawn without an in-display sensor", r.stdout)
        self.f.set(dom=self.aod_dom(), sensor={"kind": "udfps", "enrolled": True})
        self.assertIn("FAIL: an in-display sensor, no spot", self.check("aod.py").stdout)

    def test_aod_not_charging_skips(self):
        self.f.set(charging=False)
        r = self.check("aod.py")
        self.assertEqual((r.returncode, r.stdout.strip()), (0, "SKIP: not plugged in - the screensaver shows only on a charger"))
def load_check(name):
    """A migrated check's module (its decisions as functions; main() only under __main__)."""
    spec = importlib.util.spec_from_file_location(name.replace("-", "_"), ROOT / "tools/phone/verify" / f"{name}.py")
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    return m


class ShadePanelDecisions(unittest.TestCase):
    """shade-panel.py's 12-01 false FAILs: over-pull judged on a panel with nowhere to go; a shut shade not 'folded'."""

    def setUp(self):
        self.m = load_check("shade-panel")

    def test_overpull_skipped_at_the_bottom_or_whole(self):
        self.assertTrue(self.m.nothing_to_overpull({"whole": True, "e": 900}, 2484))
        self.assertTrue(self.m.nothing_to_overpull({"whole": False, "e": 2484}, 2484))
        self.assertFalse(self.m.nothing_to_overpull({"whole": False, "e": 1500}, 2484))

    def test_shut_shade_is_folded(self):
        self.assertTrue(self.m.folded({"whole": True, "q": 0.01}))
        self.assertTrue(self.m.folded({"whole": False, "q": 1}))
        self.assertFalse(self.m.folded({"whole": True, "q": 1}))
        self.assertFalse(self.m.folded(None))

    def test_blur_cover(self):
        sf = ("  Layer [12] PowOS shade#1\n      blurRegions: radius=60 alpha=1.000 rect=[0, 0, 1116, 1900]\n"
              "  Layer [13] Other#2\n      radius=99 rect=[0, 0, 5000, 5000]")
        b = self.m.blur_regions(sf)[-1]
        self.assertEqual(b, (60.0, 0, 0, 1116, 1900))
        self.assertIsNone(self.m.covers({"top": 0, "e": 1899, "l": 0, "r": 1116}, b))
        self.assertIn("doesn't cover", self.m.covers({"top": 0, "e": 2400, "l": 0, "r": 1116}, b))
        self.assertIn("no blur", self.m.covers({"top": 0, "e": 10, "l": 0, "r": 1}, None))


class WwResizeDecisions(unittest.TestCase):
    """ww-resize.py (12-01: 18 check FAILs in 35 days were its own INCONCLUSIVE/budget lines): what is a FAIL, what is
    not judged, and the frame/KWin/load arithmetic carried over from the shell version unchanged."""

    def setUp(self):
        self.m = load_check("ww-resize")

    def test_frames_missed_late_held(self):
        p = 8333333
        # presented at 0 (dropped), 1p, 3p (1 missed: its buffer GPU-done late -> late), 6p (2 missed, done early -> held), +200 ms idle.
        rows = [(0, 0, 0), (0, p, p), (0, 3 * p, 3 * p - 1), (0, 6 * p, p), (0, 6 * p + 200_000_000, 0)]
        lat = f"{p}\n" + "\n".join(" ".join(map(str, r)) for r in rows)
        n, miss, mx, late, held = self.m.frames(lat)
        self.assertEqual((n, miss, late, held), (4, 3, 1, 2))  # presented 0 = not shown, dropped
        self.assertEqual(mx, round(3 * p / 1e6, 1))  # the 200 ms idle gap is not a hitch
        self.assertEqual(self.m.frames(""), (0, 0, 0, 0, 0))
        self.assertEqual(self.m.frames(f"{p}\n0 9223372036854775807 0\n"), (0, 0, 0, 0, 0))  # pending rows dropped

    def test_kwin(self):
        kl = ("x window task 3 frames: last 5 s 40 commits, 40 drawn\nx window task 3 resized: 16 commits\n"
              "x window task 3 frames: last 5 s 30 commits, 27 drawn")
        self.assertEqual(self.m.kwin_frames(kl), (70, 67))
        self.assertFalse(self.m.kwin_lost(70, 67))  # 3 <= 70//20+1
        self.assertTrue(self.m.kwin_lost(70, 60))
        self.assertFalse(self.m.kwin_lost(0, 0))

    def test_resized_follows_half_the_finger(self):
        self.assertTrue(self.m.resized([0, 0, 1000, 800], [0, 0, 850, 800], -300, 0))
        self.assertFalse(self.m.resized([0, 0, 1000, 800], [0, 0, 900, 800], -300, 0))
        self.assertFalse(self.m.resized([0, 0, 1000, 800], [0, 0, 700, 750], -300, -200))
        self.assertFalse(self.m.resized(None, [0, 0, 1, 1], -300, 0))

    def test_cpu_load_names_only_others(self):
        s = ("kate edge in trace: CPU over the drag (1000 ms): com.powos.app 1400, kate 900, Broforce 800, "
             "/system/bin/surfaceflinger 900\nkate corner in trace: CPU over the drag (1000 ms): steam 700")
        self.assertEqual(self.m.cpu_load(s, "kate", "kate edge"), "Broforce 800 ms of 1000 ms")

    def test_diagnostic_product_vs_capture(self):
        self.assertEqual(self.m.diag_class("VALID diagnostic only: window=4", 0), "valid")
        self.assertEqual(self.m.diag_class("INCONCLUSIVE diagnostic: window container lost its corner radius during the drag", 1), "fail")
        self.assertEqual(self.m.diag_class("INCONCLUSIVE diagnostic: blur remains while pause requested", 1), "fail")
        # 11-10 22:43-23:15's check FAILs: the capture's own misses are not judged.
        for why in ("invalid capture delimiters or order", "device watcher observed no confirmed resize; inspect diagnostic.stderr",
                    "capture not bracketed by page state", "missing exact window container"):
            self.assertEqual(self.m.diag_class(f"INCONCLUSIVE diagnostic: {why}", 1), "inconclusive", why)

    def test_blank_and_verdict(self):
        self.assertEqual(self.m.blank_frames("189 frames, 0 blank, 0 changed >25%, worst diff 8%"), 0)
        self.assertEqual(self.m.blank_frames("120 frames, 3 blank, 9 changed >25%, worst diff 80%"), 3)
        self.assertIsNone(self.m.blank_frames("no frames: crop 8x8+0+0 of 1080: ffmpeg gave no output"))
        content = bytes((x * 37) % 256 for x in range(64))
        self.assertEqual(self.m.blank_count([content, content, bytes(64), bytes([128]) * 64], 64)[0], 2)
        self.assertEqual(self.m.end_kind(1, ["budget"]), "fail")  # a measured miss stands
        self.assertEqual(self.m.end_kind(0, ["no safe resize zone"]), "notnow")  # was "FAIL budget/INCONCLUSIVE"
        self.assertEqual(self.m.end_kind(0, []), "pass")


class E2eDesktopDecisions(unittest.TestCase):
    """e2e-desktop.py part 2 + lib/e2e.py (12-01: 84% of e2e-desktop's FAILs in 35 days were the check): what a step
    judges, what is not judged, and the steps.txt bookkeeping carried over from e2e-lib.sh."""

    def setUp(self):
        self.m = load_check("e2e-desktop")
        sys.path.insert(0, str(ROOT / "tools/phone/verify/lib"))
        self.e = importlib.import_module("e2e")

    def test_drag_way_and_follow(self):
        # 65 px of room down to the dock for a 165 px drag (WindowFrame.moved's clamp): go up; no room right: go left.
        self.assertEqual(self.m.drag_way([100, 200, 900, 1900], 1965, 2268, 120, 60), (120, -60))
        self.assertEqual(self.m.drag_way([776, 200, 2136, 1000], 2300, 2268, 120, 60), (-120, 60))
        self.assertEqual(self.m.drag_way([100, 200, 900, 1000], None, 2268, 120, 60), (120, 60))
        self.assertTrue(self.m.moved_with_finger([100, 200, 900, 1000], [184, 170, 984, 970], 120, -60))
        self.assertFalse(self.m.moved_with_finger([100, 200, 900, 1000], [184, 230, 984, 1030], 120, -60))  # the wrong way
        self.assertFalse(self.m.moved_with_finger(None, [0, 0, 1, 1], 120, 60))

    def test_live_resize(self):
        self.assertEqual(self.m.live_resize(800, [850, 900, 950, 1000]), (4, True))
        self.assertEqual(self.m.live_resize(800, [800, 800, 900, 1000]), (2, True))
        self.assertEqual(self.m.live_resize(800, [900, 850, 950, 1000]), (4, False))  # shrank mid-drag
        self.assertEqual(self.m.live_resize(800, [900, None, 950, 1000])[1], False)  # an unread frame is no proof

    def test_swipe_room(self):
        self.assertEqual(self.m.swipe_room(1000, 793, 2268, -1), (207, 793))
        self.assertEqual(self.m.swipe_room(300, 793, 2268, -1), (20, 280))  # E2E 194: a short room, judged by its length
        self.assertEqual(self.m.swipe_room(2000, 793, 2268, 1), (2248, 248))

    def test_floating_and_parts(self):
        self.assertTrue(self.e.floating([100, 100, 1500, 1800], 2268))
        self.assertFalse(self.e.floating([0, 0, 2268, 2440], 2268))
        self.assertFalse(self.e.floating(None, 2268))
        self.assertEqual(self.e.part_range(2), (26, 50))
        a = self.e.parse_args(["--round", "301", "--part", "2", "--of", "3"])
        self.assertEqual((a["round"], a["part"], a["of"], a["android_only"]), ("301", 2, 3, False))
        with self.assertRaises(SystemExit):
            self.e.parse_args(["--round", "a;b"])

    def test_verdict(self):
        self.assertEqual(self.e.end_kind(10, 1, 0), "fail")
        self.assertEqual(self.e.end_kind(10, 0, 2), "pass")
        self.assertEqual(self.e.end_kind(2, 0, 6), "notnow")  # round 251: mostly not judged went to done/ as a PASS
        self.assertEqual(self.e.end_kind(0, 0, 0), "pass")

    def test_shots_merged(self):
        lines = ["26-start.png\tthe home\tPASS: ok", "27-dragged.png\tdragged\tFAIL: x", "28-x.png\tx\tPASS: y"]
        out = self.e.merge_shots("26-start.png 0 ok\n27-dragged.png 4 nothing-drawn\n28-x.png 3 screen-Dozing", lines)
        self.assertEqual(out[0], lines[0])
        self.assertIn("(screenshot came back blank)", out[1])
        self.assertIn("(no screenshot, rc 3: screen-Dozing)", out[2])


class _Run:
    def __init__(self, out="", rc=0):
        self.out, self.rc = out, rc


class _Phone:
    """What a Journey asks the phone, answered from a script: (substring -> output) in order; every call recorded."""

    def __init__(self, answers=()):
        self.answers, self.calls = list(answers), []

    def _ans(self, cmd):
        self.calls.append(cmd)
        for k, v in self.answers:
            if k in cmd:
                return _Run(v)
        return _Run("")

    shell = root = lambda self, cmd, timeout=None: self._ans(cmd)


class _Check:
    def __init__(self):
        self.fails, self.lines, self.ended = 0, [], None

    def log(self, m):
        self.lines.append(m)

    def notnow(self, m):
        self.ended = ("notnow", m)
        raise SystemExit(3)


class E2eJourneyRules(unittest.TestCase):
    """lib/e2e.py's rules every part keeps (12-01 parts 1/3 move): the touch check and the pill check ON the phone in
    the input's own adb call, a FAILed step's logcat copied next to its screenshot, the round's skipped.txt and mail."""

    def setUp(self):
        sys.path.insert(0, str(ROOT / "tools/phone/verify/lib"))
        self.e = importlib.import_module("e2e")
        self.m = load_check("e2e-desktop")
        self.tmp = tempfile.mkdtemp(prefix="e2e.")

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def journey(self, answers=(), emu=True, i0=None):
        j = object.__new__(self.e.Journey)
        j.p, j.c = _Phone(answers), _Check()
        j.emu, j.i0, j.phase_end, j.touch_at = emu, i0, None, 0.0
        j.cur, j.curd, j.part, j.last, j.journey = "27-dragged.png", "dragged", 2, 3, "desktop"
        j.pdir, j.logcat = "/data/powos/root/home/powos/design-qa/e2e-desktop/9", "/x/logcat-2.txt"
        j.npass = j.nfail = j.nnot = 0
        j.steps_f = os.path.join(self.tmp, "steps.txt")
        j.apid0, j.a = "", {"android_only": False}
        return j

    def test_guard_touch_and_pill_in_one_call(self):
        g = self.e.guard(10, 20, 4)
        self.assertTrue(g.startswith("read c r < /data/local/tmp/powos-e2e-touch; [ \"$c\" = \"4\" ]"))
        self.assertIn("PowOS verify status", g)  # the pill's frame read in the same call
        self.assertNotIn("read c r", self.e.guard(10, 20, None))  # no watch (the emulator): pill only
        self.assertNotIn("read c r", self.e.guard(10, 20, -1))
        self.assertEqual(self.e.guard(None, None, None), "")
        self.assertEqual(self.e.inj_said("TOUCHED 5\n"), ("touched", "5"))
        self.assertEqual(self.e.inj_said("PILL 1 2 3 4"), ("pill", "1 2 3 4"))
        self.assertEqual(self.e.inj_said(""), ("ok", ""))

    def test_touched_input_stops_the_journey(self):
        j = self.journey([("input tap", "TOUCHED 7")], emu=False, i0=6)
        with self.assertRaises(SystemExit):
            j.tap(10, 20, "a cell")
        self.assertIn('[ "$c" = "6" ]', j.p.calls[0])  # the guard rode in the tap's own call
        self.assertIn("input tap 10 20", j.p.calls[0])
        self.assertTrue(any("motionevent CANCEL" in c for c in j.p.calls))
        self.assertTrue(any("skipped.txt" in c and "aborted - the user touched the phone" in c for c in j.p.calls))
        self.assertEqual(j.c.ended[0], "notnow")
        self.assertIn("SKIP: journey e2e-desktop part 2/3: aborted", open(j.steps_f).read())

    def test_pill_refused_no_input(self):
        j = self.journey([("input tap", "PILL 900 0 1300 80")])
        self.assertFalse(j.tap(1000, 40, "a spot"))
        self.assertIn("under the verify status pill (900 0 1300 80)", open(j.steps_f).read())

    def test_fail_copies_logcat_next_to_the_shot(self):
        j = self.journey()
        j.fail("it didn't move")
        self.assertTrue(any("tail -n 400 /x/logcat-2.txt > " + j.pdir + "/27-dragged.logcat.txt" in c for c in j.p.calls))
        line = open(j.steps_f).read()
        self.assertIn("FAIL: it didn't move [logcat: " + j.pdir + "/27-dragged.logcat.txt]", line)
        self.assertEqual(j.nfail, 1)

    def test_fail_without_logcat_says_none(self):
        j = self.journey()
        j.p.root = lambda cmd, timeout=None: _Run("", 1)
        j.fail("x")
        self.assertNotIn("[logcat", open(j.steps_f).read())

    def test_mail_names_skipped_parts(self):
        steps = "a\tb\tPASS: x\nc\td\tFAIL: y\ne\tf\tSKIP: (not judged: z) w\n"
        self.assertEqual(self.e.round_counts(steps), "1 passed, 1 failed, 1 skipped (interrupted)")
        m = self.e.mail_text("301", "/home/powos/design-qa/e2e-desktop/301", "1 passed", "10:00:01 journey e2e-desktop part 1/3: aborted\n")
        self.assertIn("E2E round 301 ready: /home/powos/design-qa/e2e-desktop/301 - 1 passed", m)
        self.assertIn("skipped/aborted (re-queued, not FAILs): journey e2e-desktop part 1/3: aborted", m)
        self.assertNotIn("skipped/aborted", self.e.mail_text("301", "/d", "", ""))

    def test_touch_watch_script_is_sh(self):
        p = os.path.join(self.tmp, "tw.sh")
        open(p, "w").write(self.e.TOUCHWATCH)
        self.assertEqual(subprocess.run(["sh", "-n", p]).returncode, 0)

    # --- part 3's two drawer stages, part 1/2's Calculator launch -----------------------------------------------
    def test_drawer_stages(self):
        self.assertTrue(self.m.stage1_ok((True, "no", False)))
        self.assertFalse(self.m.stage1_ok((True, "no", None)))  # an unread keyboard is no proof
        self.assertFalse(self.m.stage1_ok((True, "yes", True)))  # stage 2 on a plain swipe
        self.assertTrue(self.m.stage2_ok(("yes", True)))
        self.assertFalse(self.m.stage2_ok(("no", True)))
        self.assertEqual(self.m.pull_path(1700, 2300, 2440), (2227, 1129))

    def calc(self, point, key="a:com.oneplus.calculator/Main", result="ok"):
        j = self.journey()
        evs = {"document.visibilityState": "visible"}
        j.ev = lambda js, page="home", timeout=20: (evs.get(js) or (key if "m.apps.value" in js else result if "m.launch" in js else None))
        j.pt = lambda js: point
        taps = []
        j.tap = lambda x, y, what: taps.append((x, y)) or True
        part = self.m.Part2(j)
        return part.calculator_open(), taps, open(j.steps_f).read() if os.path.exists(j.steps_f) else ""

    def test_calculator_pinned_uses_real_dock(self):
        ok, taps, steps = self.calc((10, 20))
        self.assertEqual((ok, taps), (True, [(10, 20)]))

    def test_calculator_unpinned_discovers_and_launches(self):
        ok, taps, steps = self.calc("none")
        self.assertEqual((ok, taps), (True, []))
        self.assertIn("without changing the dock", steps)
        self.assertNotIn("FAIL", steps)
        # Minimise and restore still go through real dock taps.
        src = (ROOT / "tools/phone/verify/e2e-desktop.py").read_text()
        body = src[src.index("    def minimise(self):"):src.index("    def pages(self")]
        self.assertEqual(body.count("self.calc_tap()"), 2)

    def test_calculator_missing_or_failed_launch_fails(self):
        for key, result in (("none", "ok"), ("a:com.oneplus.calculator/Main", "ERR failed")):
            ok, _, steps = self.calc("none", key, result)
            self.assertFalse(ok)
            self.assertIn("FAIL", steps)


class MigratedMisc(Base):
    """live-text, system-tools, ww-kb-button end to end on the fake phone."""

    def check(self, name, *a):
        out = os.path.join(self.tmp, "out")
        return self.f.run([sys.executable, str(ROOT / "tools/phone/verify" / name), out, *a])

    # --- system-tools.py: real JSON answers (its old shell matches could never pass), the alarm/timer always removed
    def test_system_tools_pass_and_cleaned(self):
        r = self.check("system-tools.py")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("PASS: system tools: battery read", r.stdout)
        st = self.f.state()
        self.assertEqual(st.get("alarms"), [])
        self.assertEqual(st["timers"], {})

    def test_system_tools_ungated_delete_fails_and_cleans(self):
        self.f.set(alarm_no_gate=True, timer_no_notif=True)
        r = self.check("system-tools.py")
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn("FAIL: alarm_delete ran without confirm", r.stdout)
        self.assertIn("FAIL: no countdown notification for the timer", r.stdout)
        self.assertEqual(self.f.state()["timers"], {})

    def test_system_tools_mutating_calls_get_20s_and_one_try(self):
        self.check("system-tools.py")
        with open(self.f.p("cdp.log")) as f:
            sets = [ln for ln in f.read().splitlines() if "alarm_set" in ln]
        self.assertEqual(len(sets), 1)  # one try: a retried alarm_set set it twice
        self.assertRegex(sets[0], r"'no answer'\),(2\d|[3-9]\d)\d{3}\)")  # its own timeout >= 20 s

    # --- live-text.py: logcat from its own marker (no logcat -c), SKIP 2 without the activity
    LT = {"engine": "device", "ok": True, "words": 20, "ms": 300,
          "text": "Live Text\nCall 22 33 44 55\npowback.com\nhello @powback.com\nStorgata 12",
          "entities": [{"kind": "PHONE", "uri": "tel:22334455"}, {"kind": "URL", "uri": "https://powback.com"},
                       {"kind": "EMAIL", "uri": "mailto:hello@powback.com"}, {"kind": "ADDRESS", "uri": "geo:"}]}

    def test_live_text_pass(self):
        old = "01-01 00:00:00.000  1  1 I LiveText: result " + '{"engine":"device","ok":false}'
        self.f.set(pm_dump="Activity dev.omalauncher.livetext.LiveTextActivity", media_id=41, logcat=[old],
                   livetext=[self.LT, {"engine": "powstation", "ok": True, "words": 19, "ms": 900}])
        r = self.check("live-text.py")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("PASS: live-text: the device read the fixture", r.stdout)
        self.assertIn("media/41", self.f.state()["media_deleted"])  # the fixture left MediaStore
        self.assertFalse(any("logcat -c" in c for c in self.f.calls()))  # never wipes the phone's log

    def test_live_text_no_activity_is_skip_2(self):
        self.f.set(pm_dump="nothing here")
        r = self.check("live-text.py")
        self.assertEqual(r.returncode, 2, r.stdout + r.stderr)
        self.assertIn("SKIP: live-text: this app build has no LiveTextActivity yet", r.stdout)

    def test_live_text_missing_email_fails(self):
        lt = {**self.LT, "entities": [e for e in self.LT["entities"] if e["kind"] != "EMAIL"]}
        self.f.set(pm_dump="dev.omalauncher.livetext.LiveTextActivity", media_id=41, livetext=[lt])
        r = self.f.run([sys.executable, str(ROOT / "tools/phone/verify/live-text.py"), os.path.join(self.tmp, "o")],
                       env={**os.environ, **self.f.env, "POWCHECK_BUDGET_S": "60"})
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertIn("no ['EMAIL'] found", r.stdout)

    # --- ww-kb-button.py: typing through webwindows.imeText (the keyboard's commitText), the second tap judged by
    # the host's log, the keyboard always put down
    def kb(self, **state):
        user = self.f.p("user.sh")
        with open(user, "w") as f:
            f.write("#!/usr/bin/env python3\nimport json,os,sys\nS=os.environ['FAKE_STATE'];s=json.load(open(S));t=open(sys.argv[1]).read()\n"
                    "if 'setsid python3 /tmp/ww-kb-probe.py' in t: s['wins']=[{'id':7,'key':'l:ww-kb-probe'}]\n"
                    "if 'cat /tmp/wwc-kbb.out' in t and s.get('probe_out') is not None: print(s['probe_out'])\n"
                    "if 'pkill -f ww-kb-probe.py' in t: s['probe_killed']=True\njson.dump(s,open(S,'w'))\n")
        os.chmod(user, 0o755)
        dom = {'.webwindow[data-wwid="7"]': [{"rect": [100, 100, 600, 300], "children": {
            '.ww-button[aria-label="Keyboard"]': [{"rect": [500, 100, 40, 40]}]}}]}
        self.f.set(dom={"home": dom}, size0="1116x2484", **{"kb_button": True, **state})
        return self.f.run([sys.executable, str(ROOT / "tools/phone/verify/ww-kb-button.py"), os.path.join(self.tmp, "o")],
                          env={**os.environ, **self.f.env, "POWCHECK_USER": user, "POWCHECK_BUDGET_S": "60"})

    def test_ww_kb_button_pass(self):
        r = self.kb()
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("committed into w7 through the keyboard's input connection", r.stdout)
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
