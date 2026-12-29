#!/usr/bin/env python3
"""Tier-1 tests for the PowOS inter-agent comms mailbox (lib/ai/comms).

Hermetic: every test runs against a throwaway COMMS_ROOT tmpdir and drives the
server either in-process (imported) or over its real stdio JSON-RPC transport
and CLI. No network, no daemon, no real /var.
"""

import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(os.path.dirname(HERE))
SERVER = os.path.join(REPO, "lib", "ai", "comms", "comms-mcp.py")


def load_server(root, agent_id="", parent="user", can_notify="1"):
    """Import comms-mcp.py as a fresh module bound to a given identity/root."""
    import importlib.util
    os.environ["COMMS_ROOT"] = root
    os.environ["COMMS_AGENT_ID"] = agent_id
    os.environ["COMMS_PARENT_ID"] = parent
    os.environ["COMMS_CAN_NOTIFY"] = can_notify
    spec = importlib.util.spec_from_file_location(f"comms_{agent_id}_{id(root)}", SERVER)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class StoreTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.root = os.path.join(self.tmp, "comms")

    def tearDown(self):
        import shutil
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_deliver_and_read_roundtrip(self):
        coder = load_server(self.root, "coder")
        coder.tool_send_message({"to": "devops", "message": "hi", "priority": "high"})
        devops = load_server(self.root, "devops")
        out = devops.tool_read_inbox({})
        self.assertIn("hi", out)
        self.assertIn("from coder", out)
        self.assertIn("high", out)

    def test_read_drains_by_default(self):
        load_server(self.root, "coder").tool_send_message({"to": "devops", "message": "x"})
        devops = load_server(self.root, "devops")
        devops.tool_read_inbox({})              # drains
        again = devops.tool_read_inbox({})       # now empty
        self.assertIn("0 message", again)

    def test_peek_does_not_drain(self):
        load_server(self.root, "coder").tool_send_message({"to": "devops", "message": "x"})
        devops = load_server(self.root, "devops")
        peeked = devops.tool_read_inbox({"peek": True})
        self.assertIn("Peeked", peeked)
        # still there after a peek
        self.assertIn("1 message", devops.tool_read_inbox({"peek": True}))

    def test_fifo_order(self):
        c = load_server(self.root, "coder")
        for i in range(3):
            c.tool_send_message({"to": "devops", "message": f"m{i}"})
            time.sleep(0.002)  # keep timestamp prefixes distinct
        out = load_server(self.root, "devops").tool_read_inbox({})
        self.assertLess(out.index("m0"), out.index("m1"))
        self.assertLess(out.index("m1"), out.index("m2"))

    def test_escalate_routes_to_parent(self):
        worker = load_server(self.root, "worker", parent="devops")
        worker.tool_escalate({"message": "done", "result": "fixed bug"})
        out = load_server(self.root, "devops").tool_read_inbox({})
        self.assertIn("done", out)
        self.assertIn("fixed bug", out)

    def test_notify_forbidden_agent_forwards_to_parent(self):
        # A restricted agent's notify_user must NOT reach 'user'; it escalates.
        w = load_server(self.root, "worker", parent="devops", can_notify="0")
        msg = w.tool_notify_user({"message": "ping"})
        self.assertIn("forwarded", msg.lower())
        self.assertEqual(len(w._read_pending("user", drain=False)), 0)
        self.assertEqual(len(w._read_pending("devops", drain=False)), 1)

    def test_list_agents_reports_depth(self):
        c = load_server(self.root, "coder")
        c.tool_send_message({"to": "devops", "message": "a"})
        c.tool_send_message({"to": "devops", "message": "b"})
        out = load_server(self.root, "coder").tool_list_agents({})
        self.assertIn("devops", out)
        self.assertIn("2 pending", out)

    def test_unsafe_agent_name_rejected(self):
        c = load_server(self.root, "coder")
        with self.assertRaises(ValueError):
            c.tool_send_message({"to": "../../etc/passwd", "message": "x"})

    def test_read_inbox_without_identity_refuses(self):
        anon = load_server(self.root, "")  # no COMMS_AGENT_ID
        with self.assertRaises(ValueError):
            anon.tool_read_inbox({})

    def test_wait_returns_immediately_when_mail_present(self):
        load_server(self.root, "coder").tool_send_message({"to": "devops", "message": "x"})
        devops = load_server(self.root, "devops")
        t0 = time.time()
        out = devops.tool_wait_for_message({"timeout_seconds": 5})
        self.assertIn("x", out)
        self.assertLess(time.time() - t0, 1.0)

    def test_wait_wakes_on_late_delivery(self):
        devops = load_server(self.root, "devops")
        sender = load_server(self.root, "coder")

        def deliver_soon():
            time.sleep(0.4)
            sender.tool_send_message({"to": "devops", "message": "late"})

        threading.Thread(target=deliver_soon, daemon=True).start()
        t0 = time.time()
        out = devops.tool_wait_for_message({"timeout_seconds": 5})
        elapsed = time.time() - t0
        self.assertIn("late", out)
        self.assertGreater(elapsed, 0.3)   # it really waited
        self.assertLess(elapsed, 3.0)      # and woke well before timeout

    def test_wait_times_out_cleanly(self):
        devops = load_server(self.root, "devops")
        out = devops.tool_wait_for_message({"timeout_seconds": 1})
        self.assertIn("No message arrived", out)


class PresentTests(unittest.TestCase):
    """present / present_choices: the manager's only (its stream is what a chat renders)."""

    def setUp(self):
        self.root = os.path.join(tempfile.mkdtemp(), "comms")

    def test_only_the_manager_has_them(self):
        self.assertIn("present_choices", load_server(self.root, "manager").TOOLS)
        self.assertIn("present", load_server(self.root, "manager").TOOLS)
        self.assertNotIn("present", load_server(self.root, "devops").TOOLS)

    def test_choices_need_two_options(self):
        mgr = load_server(self.root, "manager")
        with self.assertRaises(ValueError):
            mgr.tool_present_choices({"question": "q", "options": ["only"]})
        self.assertIn("end your turn", mgr.tool_present_choices({"question": "q", "options": ["a", "b"]}))


class StdioProtocolTests(unittest.TestCase):
    """Exercise the real newline-delimited JSON-RPC transport."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.root = os.path.join(self.tmp, "comms")

    def tearDown(self):
        import shutil
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _drive(self, agent_id, requests):
        env = dict(os.environ, COMMS_ROOT=self.root, COMMS_AGENT_ID=agent_id)
        payload = "".join(json.dumps(r) + "\n" for r in requests)
        p = subprocess.run([sys.executable, SERVER], input=payload,
                           capture_output=True, text=True, env=env, timeout=30)
        out = []
        for line in p.stdout.splitlines():
            line = line.strip()
            if line:
                out.append(json.loads(line))
        return out

    def test_initialize_and_tools_list(self):
        resp = self._drive("devops", [
            {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}},
            {"jsonrpc": "2.0", "id": 2, "method": "tools/list"},
        ])
        init = next(r for r in resp if r.get("id") == 1)
        self.assertEqual(init["result"]["serverInfo"]["name"], "powos-comms")
        tools = next(r for r in resp if r.get("id") == 2)
        names = {t["name"] for t in tools["result"]["tools"]}
        self.assertEqual(names, {
            "send_message", "notify_user", "escalate",
            "read_inbox", "wait_for_message", "list_agents",
        })

    def test_notification_gets_no_response(self):
        # A JSON-RPC notification (no id) must not produce a response line.
        resp = self._drive("devops", [
            {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}},
            {"jsonrpc": "2.0", "method": "notifications/initialized"},
            {"jsonrpc": "2.0", "id": 2, "method": "ping"},
        ])
        ids = [r.get("id") for r in resp]
        self.assertIn(1, ids)
        self.assertIn(2, ids)
        self.assertNotIn(None, ids)  # the notification produced nothing

    def test_tools_call_over_stdio(self):
        # coder sends, devops reads — both over the wire.
        self._drive("coder", [
            {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}},
            {"jsonrpc": "2.0", "id": 2, "method": "tools/call",
             "params": {"name": "send_message",
                        "arguments": {"to": "devops", "message": "wire-ok"}}},
        ])
        resp = self._drive("devops", [
            {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}},
            {"jsonrpc": "2.0", "id": 2, "method": "tools/call",
             "params": {"name": "read_inbox", "arguments": {}}},
        ])
        call = next(r for r in resp if r.get("id") == 2)
        self.assertIn("wire-ok", call["result"]["content"][0]["text"])

    def test_unknown_tool_is_tool_error_not_crash(self):
        resp = self._drive("devops", [
            {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}},
            {"jsonrpc": "2.0", "id": 2, "method": "tools/call",
             "params": {"name": "nope", "arguments": {}}},
        ])
        call = next(r for r in resp if r.get("id") == 2)
        self.assertIn("error", call)  # JSON-RPC error for an unknown tool name


class CliTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.root = os.path.join(self.tmp, "comms")

    def tearDown(self):
        import shutil
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _cli(self, *args, agent="", **extra):
        env = dict(os.environ, COMMS_ROOT=self.root, COMMS_AGENT_ID=agent, POWOS_PLATFORM="desktop",
                   POWOS_OWNER_CONF=os.path.join(self.tmp, "no-owner.conf"),
                   POWOS_AI_AGENTS_DIR=os.path.join(self.tmp, "agents"))
        env.update(extra)
        env.pop("POWOS_BOARD_REMOTE", None)
        return subprocess.run([sys.executable, SERVER, *args],
                             capture_output=True, text=True, env=env, timeout=30)

    def test_send_and_inbox(self):
        self.assertEqual(self._cli("send", "devops", "hello", "world").returncode, 0)
        out = self._cli("inbox", "--agent", "devops").stdout
        self.assertIn("hello world", out)
        self.assertIn("from user", out)  # a human at the CLI acts as 'user'

    def test_send_says_who_reads_it(self):
        """Issue #1: a fresh device took `comms send coder` silently into an inbox nothing read."""
        r = self._cli("send", "coder", "fix it")
        self.assertEqual(r.returncode, 0)
        self.assertIn("no agent for this role here", r.stdout + r.stderr)
        self.assertIn("fix it", self._cli("inbox", "--agent", "coder", "--peek").stdout)  # still kept
        own = os.path.join(self.tmp, "owner.conf")
        with open(own, "w") as f:
            f.write("POWOS_BOARD_REMOTE=ssh hub '{cmd}'\n")
        r = self._cli("send", "coder", "x", POWOS_OWNER_CONF=own)
        self.assertIn("the owner's hub", r.stdout)
        self.assertNotIn("no agent", r.stdout + r.stderr)
        r = self._cli("send", "manager", "x", POWOS_PLATFORM="phone", XDG_RUNTIME_DIR=self.tmp)
        self.assertIn("the manager (woken)", r.stdout)
        self.assertTrue(os.listdir(os.path.join(self.tmp, "agent-wake")))
        r = self._cli("send", "coder", "x", POWOS_PLATFORM="phone", XDG_RUNTIME_DIR=self.tmp)
        self.assertIn("no agent for this role here", r.stdout)

    def test_send_starts_a_local_agent_once(self):
        bin_ = os.path.join(self.tmp, "bin")
        os.makedirs(bin_)
        os.makedirs(os.path.join(self.tmp, "agents", "devops"))
        with open(os.path.join(self.tmp, "agents", "devops", "agent.conf"), "w") as f:
            f.write("AGENT_NAME=devops\n")
        log = os.path.join(self.tmp, "started")
        with open(os.path.join(bin_, "powos"), "w") as f:
            f.write(f"#!/bin/sh\necho \"$*\" >> {log}\necho \"PATH=$PATH\" >&2\nsleep 5\n")
        os.chmod(os.path.join(bin_, "powos"), 0o755)
        path = bin_ + os.pathsep + "/usr/bin:/bin"  # as a system service has it
        self.assertIn("its agent (started)", self._cli("send", "devops", "a", PATH=path).stdout)
        self.assertIn("its agent (running)", self._cli("send", "devops", "b", PATH=path).stdout)
        import time
        time.sleep(0.5)
        with open(log) as f:
            self.assertEqual(f.read().split("\n")[0], "ai --agent devops check your inbox and act on it")
        # claude's installer puts it in ~/.local/bin, which a system service's PATH lacks (.58, 2026-12-29); what the
        # agent says goes to a log, not away.
        with open(os.path.join(self.root, "agents", "devops", "runner.log")) as f:
            self.assertIn(os.path.expanduser("~/.local/bin"), f.read().strip().removeprefix("PATH=").split(os.pathsep))

    def test_agents_listing(self):
        self._cli("send", "coder", "x")
        self.assertIn("coder", self._cli("agents").stdout)

    def test_from_override(self):
        self._cli("send", "devops", "msg", "--from", "health")
        self.assertIn("from health", self._cli("inbox", "--agent", "devops").stdout)

    def test_backtick_and_cmdsub_message_via_stdin_arrives_verbatim(self):
        """f18: a body with backticks/$(...) typed inline gets expanded by the CALLER's shell
        before `send` ever sees it. The safe form is `send <to> - <<'EOF' ... EOF` - a quoted
        heredoc into stdin, which passes the body through byte-for-byte with nothing evaluated."""
        msg = "log it with `whoami` and $(pwd) literally, not run"
        env = dict(os.environ, COMMS_ROOT=self.root, COMMS_AGENT_ID="")
        p = subprocess.run(
            ["bash", "-c", f"{sys.executable!r} {SERVER!r} send devops - <<'EOF'\n{msg}\nEOF"],
            capture_output=True, text=True, env=env, timeout=30,
        )
        self.assertEqual(p.returncode, 0, p.stderr)
        out = self._cli("inbox", "--agent", "devops").stdout
        self.assertIn(msg, out)


class DeployNoteTests(unittest.TestCase):
    def test_deploy_batch_is_a_headline_and_short_lines(self):
        with tempfile.TemporaryDirectory() as d:
            m = load_server(d)
            raw = "; ".join(f"area{i}: change number {i} (some detail; more detail) in ship.sh --flag" for i in range(8))
            body, _ = m._batched("deploy", raw, 120)
            lines = body.split("\n")
            self.assertEqual(lines[0], "Update installed \u00b7 8 changes")
            self.assertEqual(len([l for l in lines if l.startswith("- ")]), 5)
            self.assertEqual(lines[-1], "- and 4 more")
            self.assertNotIn("ship.sh", body)
            self.assertNotIn("detail", body)

    def _notify(self, d, note, age=None):
        """`notify --batch deploy` as deploy-note.sh runs it; [age]: the batch's last card made [age] s ago."""
        if age is not None:
            path = os.path.join(d, "batches", "deploy.json")
            with open(path) as f:
                st = json.load(f)
            st["ts"] = time.time() - age
            with open(path, "w") as f:
                json.dump(st, f)
        env = dict(os.environ, COMMS_ROOT=d, COMMS_AGENT_ID="", POWOS_PLATFORM="desktop")
        p = subprocess.run([sys.executable, SERVER, "notify", "--from", "deploy", "--priority", "low", "--batch",
                            "deploy", note], capture_output=True, text=True, env=env, timeout=30)
        self.assertEqual(p.returncode, 0, p.stderr)

    def _cards(self, d):
        env = dict(os.environ, COMMS_ROOT=d, COMMS_AGENT_ID="")
        out = subprocess.run([sys.executable, SERVER, "inbox", "--agent", "user", "--peek", "--json"],
                             capture_output=True, text=True, env=env, timeout=30).stdout
        return [json.loads(l)["body"] for l in out.splitlines() if l.strip()]

    def test_unread_deploy_card_takes_the_next_ships_minutes_later(self):
        """10-30: four ships minutes apart made four "Update installed" cards with no changes listed."""
        with tempfile.TemporaryDirectory() as d:
            self._notify(d, "Floating windows show as normal cards; Tapping one brings it back where it was")
            self._notify(d, "A full-screen app's card has Back to window", age=600)
            cards = self._cards(d)
            self.assertEqual(len(cards), 1, cards)
            self.assertEqual(cards[0], "Update installed \u00b7 3 changes\n\n"
                             "- A full-screen app's card has Back to window\n"
                             "- Floating windows show as normal cards\n"
                             "- Tapping one brings it back where it was")

    def test_read_or_old_card_starts_a_new_one(self):
        with tempfile.TemporaryDirectory() as d:
            self._notify(d, "Switcher now follows your finger")
            env = dict(os.environ, COMMS_ROOT=d, COMMS_AGENT_ID="")
            subprocess.run([sys.executable, SERVER, "inbox", "--agent", "user"], capture_output=True, env=env, timeout=30)
            self._notify(d, "Edit mode keeps the search bar", age=600)
            self.assertEqual(self._cards(d), ["Update installed\n\n- Edit mode keeps the search bar"])
            self._notify(d, "Side dock sits under the status bar", age=3 * 3600)
            self.assertEqual(len(self._cards(d)), 2)

    def test_identical_note_is_never_posted_twice(self):
        """10-30: one ship's note posted again 147 s later (past the 2-min window): two identical cards."""
        with tempfile.TemporaryDirectory() as d:
            note = "The menu's Floating window works again; Works on the AI board never errors"
            self._notify(d, note)
            first = self._cards(d)
            self.assertEqual(len(first), 1)
            self._notify(d, note, age=147)
            self.assertEqual(self._cards(d), first)
            # Read, then the same ship again an hour later: still nothing new.
            env = dict(os.environ, COMMS_ROOT=d, COMMS_AGENT_ID="")
            subprocess.run([sys.executable, SERVER, "inbox", "--agent", "user"], capture_output=True, env=env, timeout=30)
            self._notify(d, note, age=3600)
            self.assertEqual(self._cards(d), [])

    def test_repeated_change_folds_without_a_duplicate_line(self):
        with tempfile.TemporaryDirectory() as d:
            self._notify(d, "Switcher now follows your finger")
            self._notify(d, "Edit mode keeps the search bar; Switcher now follows your finger", age=200)
            self.assertEqual(self._cards(d), ["Update installed \u00b7 2 changes\n\n- Edit mode keeps the search bar\n"
                                              "- Switcher now follows your finger"])

    def test_deploys_within_two_minutes_fold_even_when_read(self):
        with tempfile.TemporaryDirectory() as d:
            self._notify(d, "Switcher now follows your finger")
            env = dict(os.environ, COMMS_ROOT=d, COMMS_AGENT_ID="")
            subprocess.run([sys.executable, SERVER, "inbox", "--agent", "user"], capture_output=True, env=env, timeout=30)
            self._notify(d, "Edit mode keeps the search bar", age=60)
            self.assertEqual(self._cards(d), ["Update installed \u00b7 2 changes\n\n- Edit mode keeps the search bar\n"
                                              "- Switcher now follows your finger"])

    def test_deploys_at_once_still_make_one_card(self):
        with tempfile.TemporaryDirectory() as d:
            env = dict(os.environ, COMMS_ROOT=d, COMMS_AGENT_ID="", POWOS_PLATFORM="desktop")
            ps = [subprocess.Popen([sys.executable, SERVER, "notify", "--from", "deploy", "--batch", "deploy",
                                    f"Change number {i} for you"], stdout=subprocess.DEVNULL, env=env)
                  for i in range(4)]
            for p in ps:
                p.wait(timeout=30)
            cards = self._cards(d)
            self.assertEqual(len(cards), 1, cards)
            self.assertTrue(cards[0].startswith("Update installed \u00b7 4 changes"), cards[0])


if __name__ == "__main__":
    unittest.main(verbosity=2)
