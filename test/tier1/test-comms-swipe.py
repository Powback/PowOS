#!/usr/bin/env python3
"""The card deck (lib/ai/comms/swipe.py): who gets in, what a swipe sends and when, and that nothing goes out twice or
into a chat that's in the middle of something. Hermetic: a stub `claude`, a tmp home."""

import http.client
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest

REPO = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.join(REPO, "lib", "ai", "comms"))
import claude_sessions as cs  # noqa: E402
import swipe  # noqa: E402
import http.server  # noqa: E402

OWN = "Do what you can without me. Where there's a choice, go with what you recommend."
IDS = {n: f"{n * 8}-0000-4000-8000-000000000001" for n in "abc"}
STUB = '''#!/usr/bin/env python3
import json, os, sys
d = os.path.dirname(os.path.abspath(__file__))
f = os.path.join(d, "agents.json")
if sys.argv[1] == "agents":
    print(open(f).read())
elif sys.argv[1] == "attach":   # its window: an input box, or (a file "prompt") a question whose first answer is yes
    import glob, signal, tty
    tty.setraw(0)
    asks, got = os.path.exists(os.path.join(d, "prompt")), b""
    text = ""
    def draw(*_):
        print("\\x1b[2J\\u276f " + ("1. Yes" if asks else text.replace(" ", "\\x1b[1C")), end="", flush=True)
    signal.signal(signal.SIGWINCH, draw)
    draw()
    while not got.endswith(b"\\r"):
        got += os.read(0, 4096)
        if got.endswith(b"\\x1b[201~") and not asks:
            text = got[6:-6].decode()
    open(os.path.join(d, "calls"), "a").write(json.dumps(["yes" if asks else "typed"]) + "\\n")
    if not asks:
        t = glob.glob(os.path.join(d, "cfg/projects/*", sys.argv[2] + "-*.jsonl"))[0]
        open(t, "a").write(json.dumps({"type": "queue-operation", "content": text}) + "\\n")
    os.read(0, 1)
else:
    open(os.path.join(d, "calls"), "a").write(json.dumps(sys.argv[1:]) + "\\n")
    if sys.argv[1] == "stop":
        rows = json.load(open(f))
        for r in rows:
            if r["id"] == sys.argv[2]:
                r.pop("pid"), r.pop("status")
        json.dump(rows, open(f, "w"))
    else:
        print("backgrounded \\u00b7 " + sys.argv[3][:8])
'''


class Swipe(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.d = os.path.realpath(tmp.name)
        old = dict(os.environ)
        self.addCleanup(lambda: (os.environ.clear(), os.environ.update(old)))
        os.environ.update(CLAUDE_CONFIG_DIR=self.d + "/cfg", XDG_STATE_HOME=self.d + "/state",
                          XDG_CONFIG_HOME=self.d + "/conf", POWOS_CLAUDE_CMD=self.d + "/claude",
                          POWOS_CLAUDE_HOSTS=self.d + "/none")
        self.write("claude", STUB)
        os.chmod(self.d + "/claude", 0o755)
        live = {"pid": os.getpid(), "status": "idle"}
        self.agents([self.row("a", "blocked"), self.row("b", "blocked", **live), self.row("c", "done")])
        self.job("a", needs="Push it?", suggestedReply="yes push")
        self.job("b", needs="which drive?", inFlight={"tasks": 0, "queued": 0})
        self.job("c", detail="All done")
        for sid in IDS.values():
            self.write(f"cfg/projects/{''.join(c if c.isalnum() else '-' for c in self.d)}/{sid}.jsonl", json.dumps(
                {"type": "assistant", "message": {"content": "hello"}}) + "\n")
        self.deck = swipe.Deck(undo=0)

    def row(self, n, state, **kw):
        return dict(id=n * 8, sessionId=IDS[n], name="chat " + n, state=state, kind="background", cwd=self.d, **kw)

    def write(self, name, text):
        p = os.path.join(self.d, name)
        os.makedirs(os.path.dirname(p), exist_ok=True)
        with open(p, "w") as f:
            f.write(text)

    def agents(self, rows):
        self.write("agents.json", json.dumps(rows))

    def job(self, n, updatedAt="2026-12-24T00:00:00Z", **kw):
        self.write(f"cfg/jobs/{n * 8}/state.json", json.dumps(dict(kw, updatedAt=updatedAt)))

    def calls(self):
        try:
            with open(self.d + "/calls") as f:
                return [json.loads(x) for x in f]
        except FileNotFoundError:
            return []

    def ids(self, tab):
        return [c["id"][0] for c in self.deck.view()[tab]]

    def test_cards_and_the_reply_printed_on_them(self):
        v = self.deck.view()
        self.assertEqual(sorted(c["id"][0] for c in v["ask"]), ["a", "b"])
        self.assertEqual(self.ids("done"), ["c"])
        self.assertEqual({c["id"][0]: c["reply"] for c in v["ask"]}["a"], "yes push")

    def test_quick_reply_never_says_yes_to_an_open_question(self):
        def q(needs, state="blocked"):
            return swipe.quick_reply({"suggested": "", "needs": needs, "state": state})
        self.assertEqual(q("Want me to push?"), "Yes, go ahead.")
        self.assertEqual(q("send me the log lines"), OWN)
        self.assertIn("Carry on", q("API Error: overloaded"))

    def test_an_open_question_with_a_question_mark(self):
        for needs in ("which drive?", "What should it be called?", "Should I use A or B?"):
            self.assertEqual(swipe.quick_reply({"suggested": "", "needs": needs, "state": "blocked"}), OWN, needs)

    def test_a_finished_chat_that_ended_on_a_question_needs_the_user(self):
        folder = "".join(c if c.isalnum() else "-" for c in self.d)
        for text, reply in (("Done.\n\nDo you want me to remove the key?\n\nresult: up", "Yes, go ahead."),
                            ("Which one do you prefer?", OWN)):
            time.sleep(0.01)
            self.write(f"cfg/projects/{folder}/{IDS['c']}.jsonl",
                       json.dumps({"type": "assistant", "message": {"content": text}}) + "\n")
            c = next(c for c in self.deck.view()["ask"] if c["id"][0] == "c")
            self.assertEqual(c["reply"], reply)
            self.assertTrue(c["needs"].endswith("?"))

    def test_tells_once_about_a_newly_stuck_chat_and_not_while_looking(self):
        self.write("tell", "#!/bin/sh\nprintf '%s|%s\\n' \"$1\" \"$2\" >> \"$(dirname \"$0\")/told\"\n")
        os.chmod(self.d + "/tell", 0o755)
        looks = iter([None, lambda: self.job("a", needs="New: $(x)?"), None, None,
                      lambda: (setattr(self.deck, "seen", time.time()), self.job("a", needs="Looking?")), None, None])

        def nap(_):
            step = next(looks, SystemExit)
            if step is SystemExit:
                raise SystemExit
            if step:
                step()
        real, swipe.time.sleep = time.sleep, nap
        try:
            with self.assertRaises(SystemExit):
                self.deck.watch(self.d + "/tell")
        finally:
            swipe.time.sleep = real
        with open(self.d + "/told") as f:
            self.assertEqual(f.read(), "chat a (+1 waiting)|New: $(x)?\n")

    def test_link_knows_where_the_running_one_is(self):
        self.deck.served(["127.0.0.1", "10.9.9.9"], 7999)
        r = subprocess.run([sys.executable, os.path.join(REPO, "lib/ai/comms/comms-mcp.py"), "swipe", "--link"],
                           capture_output=True, text=True, timeout=20)
        self.assertIn("http://10.9.9.9:7999/#" + swipe.key(), r.stdout)

    def test_send_wakes_the_stopped_chat_once(self):
        self.deck.send("a" * 8, "yes push")
        self.assertNotIn("a", self.ids("ask"))
        with self.assertRaises(swipe.cs.SessionError):
            self.deck.send("a" * 8, "again")
        self.deck.deliver_due()
        self.deck.deliver_due()
        self.assertEqual(self.calls(), [["--bg", "--resume", IDS["a"], "--", "yes push"]])
        self.assertNotIn("a", self.ids("ask"))   # not back while it wakes, whatever its state file says
        self.job("a", "2026-12-24T01:00:00Z", needs="And now?")
        self.assertNotIn("a", self.ids("ask"))
        self.deck.s["hidden"]["a" * 8]["sent"] -= 60
        self.assertIn("a", self.ids("ask"))

    def ask(self, sid="b", tool="Bash", **inp):
        """A real swipe-ask.py, held open as Claude Code holds it."""
        p = subprocess.Popen([sys.executable, os.path.join(cs.__file__.rsplit("/", 1)[0], "swipe-ask.py")],
                             stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        self.addCleanup(lambda: (p.kill(), p.wait(), p.stdout.close()))
        p.stdin.write(json.dumps({"session_id": self.row(sid, "blocked")["sessionId"], "tool_name": tool,
                                  "tool_input": inp}))
        p.stdin.close()
        for _ in range(100):
            if p.poll() is not None or any(x["ask"] for x in cs.local_sessions()):
                return p
            time.sleep(0.05)
        self.fail("no request")

    def test_a_right_swipe_on_a_permission_request_allows_exactly_that_one(self):
        self.agents([self.row("b", "working", pid=os.getpid(), status="busy")])
        self.job("b", inFlight={"tasks": 2, "queued": 0})
        p = self.ask(command="rm -rf build")
        c = self.deck.view()["ask"][0]
        self.assertEqual((c["ask"]["tool"], c["ask"]["input"]), ("Bash", {"command": "rm -rf build"}))
        self.deck.answer(c["id"], c["ask"]["id"], True)
        self.deck.deliver_due()
        self.assertEqual(json.loads(p.stdout.read())["hookSpecificOutput"]["decision"], {"behavior": "allow"})
        self.assertEqual(self.calls(), [])
        q = self.ask(command="rm -rf /")   # the next one: a new card, and the old yes isn't for it
        self.assertEqual(self.deck.view()["ask"][0]["ask"]["input"], {"command": "rm -rf /"})
        self.deck.answer(c["id"], c["ask"]["id"], True)
        self.deck.deliver_due()
        self.assertIsNone(q.poll())
        self.assertIn("no longer open", self.deck.view()["ask"][0]["failed"]["why"])
        self.deck.answer(c["id"], self.deck.view()["ask"][0]["ask"]["id"], False, "use git clean")
        self.deck.deliver_due()
        self.assertEqual(json.loads(q.stdout.read())["hookSpecificOutput"]["decision"],
                         {"behavior": "deny", "message": "use git clean"})

    def test_the_hook_decides_nothing_by_itself(self):
        self.agents([self.row("b", "blocked", pid=os.getpid(), status="waiting")])
        p = self.ask(tool="AskUserQuestion")
        self.assertEqual((p.wait(5), p.stdout.read()), (0, ""))
        p = self.ask(tool="EnterWorktree", path="/x")   # the one thing that is always fine
        self.assertEqual((p.wait(5), "allow" in p.stdout.read()), (0, True))
        p = self.ask(command="x")
        p.terminate()
        self.assertEqual((p.wait(5), p.stdout.read()), (0, ""))
        self.assertIsNone(cs.local_sessions()[0]["ask"])

    def test_a_permission_prompt_from_before_the_hook_is_asked_again(self):
        ask = {"pid": os.getpid(), "status": "waiting", "waitingFor": "permission prompt"}
        self.agents([self.row("b", "blocked", **ask)])
        self.job("b", needs="approve Bash: rm -rf build?", inFlight={"tasks": 0, "queued": 0})
        c = self.deck.view()["ask"][0]
        self.assertTrue(c["permission"])
        self.assertEqual(c["reply"], "Try that step again.")
        self.deck.send(c["id"], c["reply"])
        self.deck.deliver_due()
        self.assertEqual([x[0] for x in self.calls()], ["stop", "--bg"])

    def test_stop_ends_it_even_when_busy_and_it_stays_away_until_it_runs_again(self):
        self.job("b", needs="which?", inFlight={"tasks": 2, "queued": 0})
        self.deck.stop("b" * 8)
        self.deck.deliver_due()
        self.assertEqual(self.calls(), [["stop", "b" * 8]])
        self.job("b", time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), needs="which?")   # its last words
        self.assertNotIn("b", self.ids("ask"))
        self.agents([self.row("b", "blocked", pid=os.getpid(), status="idle")])
        self.assertIn("b", self.ids("ask"))

    def test_what_has_no_card_is_listed_under_other(self):
        self.agents([self.row("a", "blocked"), dict(self.row("c", "blocked"), id="f" * 8, sessionId="f" * 8)])
        c = self.deck.view()["ask"][0]
        self.deck.hide(c["id"], c["updated"], False)   # swiped away; b and c: only on disk now; f: lost
        rest = {x["id"][0]: x for x in self.deck.view()["rest"]}
        self.assertEqual(sorted(rest), ["a", "b", "c", "f"])
        self.assertEqual([i for i in "abcf" if rest[i]["lost"]], ["f"])
        t = cs.find(cs.local_sessions(), "b" * 8)["transcript"]
        with open(t, "a") as f:
            f.write(json.dumps({"type": "user", "cwd": self.d}) + "\n")   # where it is resumed
        self.deck.send("b" * 8, rest["b"]["reply"])
        self.assertEqual(self.ids("work"), ["b"])
        self.deck.deliver_due()
        self.assertEqual(([x[0] for x in self.calls()], self.deck.s["failed"]), (["--bg"], {}))

    def test_a_lost_chat_has_no_card(self):
        self.agents([self.row("a", "blocked"), dict(self.row("a", "blocked"), id="f" * 8, sessionId="f" * 8)])
        self.assertEqual(self.ids("ask"), ["a"])

    def test_undo(self):
        self.deck.undo = 60
        mid = self.deck.send("a" * 8, "yes")
        self.deck.deliver_due()
        self.assertEqual(self.calls(), [])
        self.assertTrue(self.deck.cancel(mid))
        self.assertFalse(self.deck.cancel(mid))
        self.assertIn("a", self.ids("ask"))

    def test_an_idle_chat_gets_it_typed_in(self):
        self.deck.send("b" * 8, "the big one")
        self.deck.deliver_due()
        self.assertEqual([c[0] for c in self.calls()], ["typed"])

    def test_a_working_chat_gets_it_typed_in(self):
        for status, fly in (("busy", {"tasks": 1, "queued": 0}), ("shell", {"tasks": 3, "queued": 0}), ("idle", None)):
            self.agents([self.row("b", "working", pid=os.getpid(), status=status)])
            self.job("b", inFlight=fly)
            self.deck.send("b" * 8, "Yes, merge \u201cit\u201d.\nThen \u00e6\u00f8\u00e5")
            self.deck.deliver_due()
            self.assertEqual((self.deck.s["outbox"], self.deck.s["failed"]), ([], {}), status)
        self.assertEqual(self.calls(), [["typed"]] * 3)   # never stopped, never resumed

    def test_text_never_answers_a_prompt(self):
        self.agents([self.row("b", "working", pid=os.getpid(), status="waiting", waitingFor="permission prompt")])
        self.job("b", inFlight={"tasks": 1, "queued": 0})
        self.deck.send("b" * 8, "Carry on")
        self.deck.deliver_due()
        self.assertEqual((self.calls(), len(self.deck.s["outbox"])), ([], 1))   # known to be held: it waits
        self.agents([self.row("b", "working", pid=os.getpid(), status="busy")])
        self.write("prompt", "")   # one that came up since
        self.deck.deliver_due()
        self.assertEqual(self.calls(), [])
        self.assertIn("nothing was sent", self.deck.s["failed"]["b" * 8]["why"])

    def test_a_failed_send_brings_the_card_back_saying_so(self):
        self.deck.send("a" * 8, "yes")
        self.agents([])
        self.deck.deliver_due()
        self.agents([self.row("a", "blocked")])
        c = self.deck.view()["ask"][0]
        self.assertEqual(c["failed"]["text"], "yes")

    def test_killed_mid_send_is_not_sent_again(self):
        self.deck.send("a" * 8, "yes")
        self.deck.s["outbox"][0]["sending"] = True
        self.deck._save()
        self.deck = swipe.Deck(undo=0)
        self.deck.deliver_due()
        self.assertEqual(self.calls(), [])
        self.assertIn("may have arrived", self.deck.view()["ask"][-1]["failed"]["why"] if
                      self.deck.view()["ask"][-1]["failed"] else self.deck.view()["ask"][0]["failed"]["why"])

    def test_clear_and_later_until_the_chat_does_something_new(self):
        self.deck.hide("a" * 8, "2026-12-24T00:00:00Z", later=False)
        self.assertNotIn("a", self.ids("ask"))
        self.job("a", "2026-12-24T01:00:00Z", needs="And now?")
        self.assertIn("a", self.ids("ask"))
        self.deck.hide("a" * 8, "2026-12-24T01:00:00Z", later=True)
        self.assertNotIn("a", self.ids("ask"))
        self.deck.s["hidden"]["a" * 8]["until"] = time.time() - 1
        self.assertIn("a", self.ids("ask"))

    def http(self, open_to=None):
        cls = type("H", (swipe.Handler,), {"deck": self.deck, "key": swipe.key(), "names": {"127.0.0.1"},
                                             "open_to": open_to})
        s = http.server.ThreadingHTTPServer(("127.0.0.1", 0), cls)
        threading.Thread(target=s.serve_forever, daemon=True).start()
        self.addCleanup(s.server_close)
        self.addCleanup(s.shutdown)
        me = f"127.0.0.1:{s.server_port}"

        def ask(method, path, body=None, **headers):
            c = http.client.HTTPConnection(me, timeout=10)
            h = {"Host": me, "Origin": "http://" + me, **headers}
            c.request(method, path, json.dumps(body) if body is not None else None, h)
            r = c.getresponse()
            return r.status, r.read(), r.headers
        return ask

    def test_who_gets_in(self):
        ask = self.http()
        send = {"chat": "a" * 8, "text": "x"}
        self.assertEqual(ask("GET", "/api/deck")[0], 401)
        self.assertEqual(ask("POST", "/api/send", send)[0], 401)
        self.assertEqual(ask("GET", "/api/deck", Cookie="powos_swipe=nope")[0], 401)
        self.assertEqual(ask("POST", "/api/login", {"key": "nope"})[0], 401)
        code, _, h = ask("POST", "/api/login", {"key": swipe.key()})
        cookie = h["Set-Cookie"].split(";")[0]
        self.assertEqual(code, 200)
        self.assertIn("HttpOnly", h["Set-Cookie"])
        self.assertEqual(ask("GET", "/api/deck", Cookie=cookie)[0], 200)
        self.assertEqual(ask("GET", "/api/deck", Cookie=cookie, Host="evil.example:1")[0], 403)
        self.assertEqual(ask("POST", "/api/send", send, Cookie=cookie, Origin="http://evil.example")[0], 403)
        self.assertEqual(self.deck.s["outbox"], [])
        self.assertEqual(ask("POST", "/api/send", send, Cookie=cookie)[0], 200)
        self.assertEqual(os.stat(self.d + "/conf/powos/swipe-key").st_mode & 0o777, 0o600)
        page = ask("GET", "/")
        self.assertNotIn(swipe.key().encode(), page[1])
        self.assertNotIn(b"__NONCE__", page[1])

    def test_open_goes_by_the_visitors_address(self):
        import ipaddress
        net = ipaddress.ip_network("10.13.13.0/24")
        ask = self.http(net)
        self.assertEqual(ask("GET", "/api/deck")[0], 200)
        self.assertEqual(ask("POST", "/api/send", {"chat": "a" * 8, "text": "x"}, Origin="http://evil.example")[0], 403)
        # An agent held at a prompt runs on this very machine: its yes needs the key.
        yes = {"chat": "b" * 8, "ask": "x", "yes": True}
        self.assertEqual(ask("POST", "/api/answer", yes)[0], 403)
        self.assertEqual(ask("POST", "/api/answer", yes, Cookie="powos_swipe=" + swipe.key())[0], 200)
        h = swipe.Handler.__new__(swipe.Handler)
        h.open_to, h.key, h.headers = net, "k", {}
        for peer, ok in (("10.13.13.7", True), ("192.168.50.20", False), ("10.13.14.1", False)):
            h.client_address = (peer, 1)
            self.assertEqual(h._signed_in(), ok, peer)

    def test_never_on_every_address(self):
        r = subprocess.run([sys.executable, os.path.join(REPO, "lib/ai/comms/comms-mcp.py"), "swipe", "--bind",
                            "0.0.0.0"], capture_output=True, text=True, timeout=20)
        self.assertEqual(r.returncode, 2)


if __name__ == "__main__":
    unittest.main(verbosity=2)
