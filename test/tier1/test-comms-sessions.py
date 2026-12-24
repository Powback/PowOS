#!/usr/bin/env python3
"""The user's Claude chats through comms (lib/ai/comms/claude_sessions.py): the list has the stopped ones, a stopped
one is woken in its own folder, a running one never is (Claude Code would start a second copy), hosts over ssh.

Hermetic: a tmp CLAUDE_CONFIG_DIR, a stub `claude` that records how it was called, a stub ssh that runs locally."""

import json
import os
import subprocess
import sys
import tempfile
import unittest

REPO = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
SERVER = os.path.join(REPO, "lib", "ai", "comms", "comms-mcp.py")
STOPPED, RUNNING, PLAIN = ("aaaaaaaa-0000-4000-8000-000000000001", "bbbbbbbb-0000-4000-8000-000000000002",
                           "cccccccc-0000-4000-8000-000000000003")

STUB = '''#!/usr/bin/env python3
import json, os, sys
d = os.path.dirname(os.path.abspath(__file__))
if sys.argv[1] == "agents":
    print(open(os.path.join(d, "agents.json")).read())
else:
    json.dump({"argv": sys.argv[1:], "cwd": os.getcwd(), "role": os.environ.get("COMMS_AGENT_ID")},
              open(os.path.join(d, "call.json"), "w"))
    new = os.path.join(d, "newid")
    print("backgrounded \\u00b7 " + (open(new).read() if os.path.exists(new) else sys.argv[3][:8]) + " \\u00b7 x")
'''
SSH = '''#!/bin/sh
for last; do :; done
[ "$5" = bad ] && { echo "Permission denied (publickey)." >&2; exit 255; }
exec sh -c "$last"
'''


class Sessions(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.d = os.path.realpath(tmp.name)
        self.work, self.moved = os.path.join(self.d, "work"), os.path.join(self.d, "moved")
        for p in (self.work, self.moved):
            os.makedirs(p)
        self.exe("claude", STUB)
        self.exe("ssh", SSH)
        self.write("agents.json", json.dumps([
            {"id": "bbbbbbbb", "sessionId": RUNNING, "name": "busy one", "state": "working", "status": "busy",
             "pid": os.getpid(), "cwd": self.work, "startedAt": 1798000000000},
            {"id": "aaaaaaaa", "sessionId": STOPPED, "name": "taskbar fix", "state": "blocked", "cwd": self.moved,
             "startedAt": 1700000000000}]))
        self.write("cfg/jobs/aaaaaaaa/state.json", json.dumps(
            {"needs": "push it?", "suggestedReply": "yes push", "originCwd": self.work}))
        self.transcript(STOPPED, [("user", "fix the taskbar"), ("assistant", "Done. Push it?")])
        self.transcript(RUNNING, [("user", "go")])
        self.transcript(PLAIN, [("user", "an old chat"), ("assistant", "old answer")])
        self.env = dict(os.environ, CLAUDE_CONFIG_DIR=os.path.join(self.d, "cfg"), COMMS_AGENT_ID="",
                        COMMS_ROOT=os.path.join(self.d, "comms"), POWOS_CLAUDE_CMD=os.path.join(self.d, "claude"),
                        POWOS_SSH_CMD=os.path.join(self.d, "ssh"), POWOS_CLAUDE_HOSTS=os.path.join(self.d, "hosts"))

    def write(self, name, text):
        p = os.path.join(self.d, name)
        os.makedirs(os.path.dirname(p), exist_ok=True)
        with open(p, "w") as f:
            f.write(text)
        return p

    def exe(self, name, text):
        os.chmod(self.write(name, text), 0o755)

    def transcript(self, sid, turns):
        folder = "".join(c if c.isalnum() else "-" for c in self.work)
        recs = [{"type": who, "cwd": self.work, "timestamp": "2026-12-24T00:00:00Z",
                 "message": {"content": [{"type": "text", "text": text}]}} for who, text in turns]
        recs.append({"type": "assistant", "message": {"content": [{"type": "tool_use", "name": "Bash"}]}})
        recs.append({"type": "ai-title", "aiTitle": f"title of {sid[:4]}"})
        self.write(f"cfg/projects/{folder}/{sid}.jsonl", "".join(json.dumps(r) + "\n" for r in recs) + '{"torn')

    def cli(self, *argv, role="", stdin=None):
        return subprocess.run([sys.executable, SERVER, *argv], env=dict(self.env, COMMS_AGENT_ID=role), input=stdin,
                              capture_output=True, text=True, timeout=30)

    def call(self):
        p = os.path.join(self.d, "call.json")
        if not os.path.exists(p):
            return None
        with open(p) as f:
            return json.load(f)

    def tools(self, role, *calls):
        reqs = [{"jsonrpc": "2.0", "id": 0, "method": "tools/list"}] + [
            {"jsonrpc": "2.0", "id": i, "method": "tools/call", "params": {"name": n, "arguments": a}}
            for i, (n, a) in enumerate(calls, 1)]
        r = subprocess.run([sys.executable, SERVER], env=dict(self.env, COMMS_AGENT_ID=role), capture_output=True,
                           input="".join(json.dumps(q) + "\n" for q in reqs), text=True, timeout=30)
        out = [json.loads(line)["result"] for line in r.stdout.splitlines()]
        return {t["name"] for t in out[0]["tools"]}, out[1:]

    def test_list_has_stopped_and_plain_chats_needing_the_user_first(self):
        d = json.loads(self.cli("sessions", "--json").stdout)
        self.assertEqual([(x["id"], x["running"]) for x in d["sessions"]],
                         [("aaaaaaaa", False), ("bbbbbbbb", True), ("cccccccc", False)])
        self.assertEqual(d["sessions"][0]["needs"], "push it?")
        self.assertEqual(d["sessions"][2]["name"], "title of cccc")
        self.assertIn("1 of 3", self.cli("sessions", "--needs").stdout)

    def test_read_gives_what_was_said(self):
        out = self.cli("session", "taskbar").stdout
        self.assertIn("fix the taskbar", out)
        self.assertIn("Done. Push it?", out)

    def test_wakes_a_stopped_chat_where_it_was_started(self):
        r = self.cli("tell", "aaaaaaaa", "-", stdin="-yes $(push) it\n")
        self.assertEqual(r.returncode, 0, r.stderr)
        c = self.call()
        self.assertEqual(c["argv"], ["--bg", "--resume", STOPPED, "--", "-yes $(push) it\n"])
        self.assertEqual(c["cwd"], self.work)   # its transcript's folder, not the worktree it moved to

    def test_an_agents_message_says_so_and_its_identity_stays_behind(self):
        self.cli("tell", "aaaaaaaa", "yes", role="manager")
        self.assertIn("PowOS manager agent, not typed by the user", self.call()["argv"][-1])
        self.assertIsNone(self.call()["role"])

    def test_a_running_chat_is_never_resumed(self):
        r = self.cli("tell", "bbbbbbbb", "hi")
        self.assertEqual(r.returncode, 1)
        self.assertIn("still running", r.stderr)
        self.assertIsNone(self.call())

    def test_a_running_chat_only_the_session_registry_knows(self):
        self.write("cfg/sessions/1.json", json.dumps({"sessionId": PLAIN, "pid": os.getpid()}))
        self.assertIn("still running", self.cli("tell", "cccccccc", "hi").stderr)
        self.assertIsNone(self.call())

    def test_a_copy_is_reported(self):
        self.write("newid", "dddddddd")
        self.assertIn("COPY", self.cli("tell", "aaaaaaaa", "hi").stdout)

    def test_never_guesses_and_never_sends_nothing(self):
        self.assertIn("no session", self.cli("tell", "nothere", "hi").stderr)
        self.assertIn("fits 2", self.cli("tell", "i", "hi").stderr)   # taskbar fIx, tItle of cccc
        self.assertIn("empty", self.cli("tell", "aaaaaaaa", " ").stderr)
        self.assertIsNone(self.call())

    def test_a_chat_whose_conversation_is_gone_says_so(self):
        folder = os.path.join(self.d, "cfg", "projects", os.listdir(os.path.join(self.d, "cfg", "projects"))[0])
        with open(os.path.join(folder, STOPPED + ".orphaned-1-ab.jsonl"), "w") as f:
            f.write("{}\n")
        for content in ('{"type":"mode"}\n', None):   # an empty one, then none at all
            p = os.path.join(folder, STOPPED + ".jsonl")
            if content:
                with open(p, "w") as f:
                    f.write(content)
            else:
                os.remove(p)
            out = self.cli("sessions").stdout
            self.assertIn("3 of 3", out)
            self.assertIn("LOST", out)
            self.assertNotIn("yes push", out)
            self.assertIn("no longer on disk", self.cli("tell", "aaaaaaaa", "yes").stderr)
            self.assertIn("no longer on disk", self.cli("session", "aaaaaaaa").stderr)
        self.assertIsNone(self.call())

    def test_a_vanished_folder_is_said(self):
        os.rmdir(self.work)
        os.rmdir(self.moved)
        self.assertIn("folder is gone", self.cli("tell", "aaaaaaaa", "hi").stderr)

    def test_hosts(self):
        self.write("hosts", "# mine\nbox user@box\nlost bad\n")
        d = json.loads(self.cli("sessions", "--json").stdout)
        self.assertIn("box/aaaaaaaa", [x["id"] for x in d["sessions"]])
        self.assertEqual(d["errors"], ["lost: Permission denied (publickey)."])
        self.assertIn("Push it?", self.cli("session", "box/aaaaaaaa").stdout)
        self.assertIn("box/aaaaaaaa", self.cli("tell", "box/aaaaaaaa", "it's \"fine\" $HOME").stdout)
        self.assertEqual(self.call()["argv"][-1], "it's \"fine\" $HOME")
        self.assertIn("still running", self.cli("tell", "box/bbbbbbbb", "hi").stderr)

    def test_only_the_manager_has_the_tools(self):
        mine = {"list_sessions", "read_session", "message_session"}
        self.assertFalse(mine & self.tools("coder")[0])
        names, out = self.tools("manager", ("list_sessions", {"needs_user": True}),
                                ("message_session", {"session": "bbbbbbbb", "message": "x"}),
                                ("message_session", {"session": "aaaaaaaa", "message": "yes"}))
        self.assertTrue(mine <= names)
        self.assertIn("push it?", out[0]["content"][0]["text"])
        self.assertTrue(out[1]["isError"])
        self.assertIn("Woke", out[2]["content"][0]["text"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
