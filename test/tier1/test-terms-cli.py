#!/usr/bin/env python3
"""test-terms-cli.py - `powos terms` (lib/apps/powos-terms): every linked host's tmux sessions, opened view-first.

A stand-in `tmux` and `ssh` on PATH play this host's and the linked host's tmux: list parses both, marks agents,
serves a linked host from its cache and refreshes it in the background, keeps the last list when the link is down;
attach is a read-only client unless --write, over the link for another host, a control-mode client with --control; new makes a
detached session (the first free term-N, or a given name; a name in use refused), over the link for another host; bad
names are refused; `powos help` names it.

Usage:  python3 test/tier1/test-terms-cli.py
"""
import json
import os
import subprocess
import sys
import tempfile
import time

ROOT = os.path.realpath(os.path.join(os.path.dirname(__file__), "..", ".."))
CLI = os.path.join(ROOT, "lib", "apps", "powos-terms")
PASS = FAIL = 0


def ok(msg):
    global PASS
    PASS += 1
    print(f"  ok   - {msg}")


def bad(msg):
    global FAIL
    FAIL += 1
    print(f"  FAIL - {msg}")


def check(msg, cond):
    ok(msg) if cond else bad(msg)


T = tempfile.mkdtemp()
BIN = os.path.join(T, "bin")
os.makedirs(BIN)
LOG = os.path.join(T, "calls")
LOCAL = "main\t1\t1700000000\t1\t✳ Fix the bar\t/home/powos/x\tclaude\nscratch\t2\t1700000100\t0\thost\t/home/powos\tbash\n"
REMOTE = "7\t1\t1700000200\t0\t⠂ Port it\t/Users/m/p\tclaude\n"


def stub(name, body):
    p = os.path.join(BIN, name)
    with open(p, "w") as f:
        f.write("#!/bin/sh\n" + body)
    os.chmod(p, 0o755)


# tmux: list-sessions prints LOCAL; attach is logged. ssh: logged; a remote list prints REMOTE unless SSH_DOWN.
stub("tmux", f'echo "tmux $*" >> {LOG}\ncase "$*" in *list-sessions*) printf "{LOCAL.encode("unicode_escape").decode()}";; '
     f'*capture-pane*) [ -f {T}/cap ] && exit 1; touch {T}/cap; printf "a  \\nb\\n\\n";; esac\n')
stub("ssh", f'echo "ssh $*" >> {LOG}\n[ -n "$SSH_DOWN" ] && {{ echo "connect refused" >&2; exit 255; }}\n'
     f'case "$*" in *list-sessions*) printf "{REMOTE.encode("unicode_escape").decode()}";; '
     f'*capture-pane*) [ -f {T}/rcap ] && exit 1; touch {T}/rcap; printf "x\\n";; esac\n')

ENV = dict(os.environ, PATH=BIN + ":" + os.environ["PATH"], POWOS_TERMS_HOST="phone",
           POWOS_TERMS_HOSTS="mac=me@10.0.0.9", POWOS_TERMS_CACHE=os.path.join(T, "cache"))


def run(*args, **env):
    return subprocess.run([sys.executable, CLI, *args], capture_output=True, text=True, env=dict(ENV, **env), timeout=30)


def calls():
    try:
        with open(LOG) as f:
            return f.read()
    except OSError:
        return ""


print("== list --wait ==")
r = run("list", "--json", "--wait")
d = json.loads(r.stdout)
hosts = {h["host"]: h for h in d["hosts"]}
check("this host and the linked one", list(hosts) == ["phone", "mac"])
ph = {s["name"]: s for s in hosts["phone"]["sessions"]}
check("local sessions parsed (name, windows, activity)", ph["scratch"]["windows"] == 2 and ph["main"]["activity"] == 1700000000)
check("claude marked agent, bash not", ph["main"]["agent"] and not ph["scratch"]["agent"])
mac = hosts["mac"]["sessions"]
check("mac sessions over ssh, tagged mac", len(mac) == 1 and mac[0]["host"] == "mac" and mac[0]["agent"])
check("the list is a UTF-8 client (-u: else tmux prints its tab separators as _ over ssh)", "tmux -u list-sessions" in calls())
check("ssh is BatchMode (never prompts)", "BatchMode=yes" in calls() and "me@10.0.0.9" in calls())

print("== list from cache, link down ==")
r = run("list", "--json", SSH_DOWN="1")
d = json.loads(r.stdout)
check("cached mac list served at once", len(d["hosts"][1]["sessions"]) == 1)
time.sleep(0.2)
r = run("list", "--json", "--wait", SSH_DOWN="1")
m = json.loads(r.stdout)["hosts"][1]
check("unreachable: error, last list kept", not m["ok"] and "unreachable" in m["error"] and len(m["sessions"]) == 1)

print("== attach ==")
open(LOG, "w").close()
r = run("attach", "phone", "main")
c = calls()
check("local view-only is no tmux client: a UTF-8 capture of the pane, joined lines", "tmux -u capture-pane -p -e -J" in c and "attach" not in c)
check("the view hides the cursor and draws whole frames", r.stdout.startswith("\x1b[?25l\x1b[H\x1b[2J\x1b[3J"))
check("the view ends when the session is gone", "[session ended]" in r.stdout and r.returncode == 0)
open(LOG, "w").close()
run("attach", "phone", "main", "--write")
check("--write is a read-write UTF-8 client", "tmux -u attach -t main" in calls() and "-r" not in calls())
open(LOG, "w").close()
run("attach", "mac", "7")
c = calls()
check("mac view-only over ssh: a capture, never an attach, never -t", c.startswith("ssh ") and "capture-pane" in c and "attach" not in c and " -t me@" not in c)
open(LOG, "w").close()
run("attach", "mac", "7", "--write")
check("mac --write: ssh -t, tmux -u attach", " -t " in calls() and "tmux -u attach -t 7" in calls())
open(LOG, "w").close()
run("attach", "phone", "main", "--control", "--write")
check("--control --write: tmux control mode, a full client", "tmux -u -C attach -t main" in calls())
open(LOG, "w").close()
run("attach", "phone", "main", "--control")
check("--control alone: a read-only control client that never sizes the window",
      "tmux -u -C attach -f read-only,ignore-size -t main" in calls())
open(LOG, "w").close()
run("attach", "mac", "7", "--control", "--write")
c = calls()
check("mac --control: ssh -T (no far tty: the lines pass as tmux wrote them), tmux -u -C attach",
      " -T " in c and " -t " not in c.replace(" -t 7", "") and "tmux -u -C attach -t 7" in c)
r = run("attach", "mac", "x;rm -rf /")
check("bad session name refused", r.returncode == 2 and "bad session name" in r.stderr)
r = run("attach", "nowhere", "7")
check("unknown host refused", r.returncode == 2 and "no link" in r.stderr)

print("== new ==")
open(LOG, "w").close()
r = run("new", "phone")
check("new without a name: the first free one, a detached tmux session, its name printed",
      r.returncode == 0 and r.stdout.strip() == "term" and "tmux -u new-session -d -s term" in calls())
open(LOG, "w").close()
r = run("new", "local", "work")
check("new with a name: that name", r.returncode == 0 and r.stdout.strip() == "work" and "new-session -d -s work" in calls())
open(LOG, "w").close()
r = run("new", "phone", "main")
check("new with a name in use: refused, nothing made", r.returncode == 1 and "already has" in r.stderr and "new-session" not in calls())
open(LOG, "w").close()
r = run("new", "mac")
c = calls()
check("new on mac: over ssh, tmux new-session there", r.returncode == 0 and r.stdout.strip() == "term"
      and c.count("ssh ") == 2 and "tmux -u new-session -d -s term" in c)
r = run("new", "phone", "x;y")
check("new: bad name refused", r.returncode == 2 and "bad session name" in r.stderr)
r = run("new", "nowhere")
check("new: unknown host refused", r.returncode == 2 and "no link" in r.stderr)
r = run("new", "mac", SSH_DOWN="1")
check("new: host down says so", r.returncode == 1 and "unreachable" in r.stderr)

print("== send (the agent page's answer box) ==")
open(LOG, "w").close()
r = run("send", "phone", "main", "ship it; rm -rf ~")
c = calls()
check("send: the words as literal keys, then Enter apart", r.returncode == 0 and "tmux send-keys -t =main: -l -- ship it; rm -rf ~" in c
      and c.rstrip().endswith("tmux send-keys -t =main: Enter"))
open(LOG, "w").close()
r = run("send", "mac", "7", "--key", "Escape", "use the NAS instead")
c = calls()
check("send on mac: over ssh, Escape first then the words, quoted for the far shell",
      r.returncode == 0 and "ssh " in c and "send-keys -t =7: Escape" in c and "'use the NAS instead'" in c)
open(LOG, "w").close()
r = run("send", "phone", "main", "--key", "Enter")
check("send --key alone: that key only", r.returncode == 0 and calls().strip() == "tmux send-keys -t =main: Enter")
check("send: a bad key refused", run("send", "phone", "main", "--key", "C-c").returncode == 2)
check("send: a bad session refused", run("send", "phone", "a;b", "x").returncode == 2)
check("send: nothing to send refused", run("send", "phone", "main", " ").returncode == 2)

print("== help ==")
r = subprocess.run(["bash", os.path.join(ROOT, "bin", "powos"), "help"], capture_output=True, text=True, timeout=60)
check("powos help names terms", "terms [list|attach]" in r.stdout + r.stderr)
check("powos terms help", "view-only" in run("help").stdout)

print(f"\n{PASS} passed, {FAIL} failed")
sys.exit(1 if FAIL else 0)
