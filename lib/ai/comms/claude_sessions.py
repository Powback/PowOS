#!/usr/bin/env python3
"""Every Claude Code chat of this user, running or stopped: list them, read one, and wake a stopped one with a message.

The comms mailbox (comms-mcp.py) reaches ROLES. The chats `claude agents` shows are sessions, and most of them are
stopped, waiting for an "ok": mail never reached those. This is the part that does. comms-mcp.py serves it as MCP
tools to the manager and as `powos comms sessions|session|tell`.

  * list: `claude agents --json --all`, what each job says it needs (~/.claude/jobs/<id>/state.json), and the plain
    chats that only exist as transcripts (~/.claude/projects/*/<session>.jsonl).
  * read: the last turns' text, from the transcript's tail (transcripts reach gigabytes, never read whole).
  * tell: `claude --bg --resume <session>`: the same session, with its memory and its own saved options. ONLY for a
    stopped one: resuming a running session makes Claude Code start a copy, two chats doing the same work. The user's
    own answer (restart=True) also reaches a running one: typed into it through `claude attach`. An agent uses
    Claude's own SendMessage tool.

Other hosts: one `<name> <ssh target>` per line in ~/.config/powos/claude-hosts. This file is piped to the host's
python3 over ssh (key login only), so nothing has to be installed there; stdlib only, for that reason. A session there
is addressed `<name>/<id>`. A host that can't be reached is reported, never left out silently.

job state.json, ~/.claude/sessions and the transcript format are Claude Code internals: all read defensively, and
without them the list still has what `claude agents --json` says.
"""

import argparse
import concurrent.futures
import datetime
import fcntl
import glob
import json
import os
import pty
import re
import select
import shlex
import signal
import struct
import subprocess
import sys
import termios
import time

HOSTS_FILE = "~/.config/powos/claude-hosts"
UUID = re.compile(r"^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$")
TAIL = 256 * 1024
TAIL_MAX = 8 * 1024 * 1024
# The caller's own identity and limits: a woken chat is not that agent.
CALLER_ENV = re.compile(r"^(COMMS_|CLAUDE_CODE_SESSION|CLAUDE_JOB_DIR$|CLAUDECODE$|BASH_MAX_OUTPUT_LENGTH$"
                        r"|MAX_MCP_OUTPUT_TOKENS$)")


LOST = "its conversation is no longer on disk, so it can't be read or woken; start a new chat for it"


class SessionError(Exception):
    pass


def _home():
    return os.environ.get("CLAUDE_CONFIG_DIR") or os.path.expanduser("~/.claude")


def _claude(*argv, cwd=None, timeout=60):
    cmd = (os.environ.get("POWOS_CLAUDE_CMD") or "claude").split() + list(argv)
    env = {k: v for k, v in os.environ.items() if not CALLER_ENV.match(k)}
    try:
        return subprocess.run(cmd, cwd=cwd, env=env, stdin=subprocess.DEVNULL, capture_output=True, text=True,
                              encoding="utf-8", errors="replace", timeout=timeout)
    except FileNotFoundError:
        raise SessionError("Claude Code isn't installed (or not on PATH)")
    except subprocess.TimeoutExpired:
        raise SessionError(f"claude {argv[0]} gave no answer within {timeout}s")


def _json(path):
    try:
        with open(path, encoding="utf-8") as f:
            d = json.load(f)
        return d if isinstance(d, dict) else {}
    except (OSError, ValueError):
        return {}


def _alive(pid):
    try:
        os.kill(int(pid), 0)
        return True
    except PermissionError:
        return True
    except (OSError, TypeError, ValueError):
        return False


def _iso(ms):
    try:
        return datetime.datetime.fromtimestamp(ms / 1000, datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    except (TypeError, ValueError, OSError, OverflowError):
        return ""


# ---- transcripts -----------------------------------------------------------------------------------------------------

def _transcripts():
    """{session id: path}; subagents' transcripts sit a level deeper and aren't chats, nor are the
    <id>.orphaned-*.jsonl copies Claude Code sets aside."""
    paths = glob.glob(os.path.join(_home(), "projects", "*", "*.jsonl"))
    return {os.path.basename(p)[:-6]: p for p in paths if UUID.match(os.path.basename(p)[:-6])}


def _lost(path):
    """No conversation left: Claude Code deletes old transcripts (cleanupPeriodDays), and a crash can leave an empty
    one. The job stays in the list, but there's nothing to read or to wake."""
    try:
        return not path or (os.path.getsize(path) < 4096 and not _turns(path, 1))
    except OSError:
        return True


def _records(path, size):
    """The records in the last [size] bytes, and whether that was the whole file."""
    try:
        with open(path, "rb") as f:
            f.seek(0, os.SEEK_END)
            start = max(0, f.tell() - size)
            f.seek(start)
            lines = f.read().split(b"\n")
    except OSError:
        return [], True
    out = []
    for line in lines[1 if start else 0:]:
        try:
            d = json.loads(line)
        except ValueError:
            continue
        if isinstance(d, dict):
            out.append(d)
    return out, start == 0


def _text(rec):
    """What was SAID in this record: no tool calls or results, no harness-injected turns."""
    if rec.get("type") not in ("user", "assistant") or rec.get("isMeta") or rec.get("isSidechain"):
        return ""
    msg = rec.get("message")
    content = msg.get("content") if isinstance(msg, dict) else None
    if isinstance(content, str):
        return content.strip()
    if not isinstance(content, list):
        return ""
    return "\n".join(b.get("text") or "" for b in content if isinstance(b, dict) and b.get("type") == "text").strip()


def _turns(path, count):
    size = TAIL
    while True:
        recs, whole = _records(path, size)
        turns = [{"who": "user" if r["type"] == "user" else "claude", "at": r.get("timestamp", ""), "text": _text(r)}
                 for r in recs if _text(r)]
        if whole or len(turns) >= count or size >= TAIL_MAX:
            return turns[-count:]
        size *= 4


_asked = {}   # transcript -> (its mtime, the question): a long-lived caller lists every few seconds


def _open_question(path):
    """The question a finished chat ended on: Claude Code calls it "done", but it waits for an answer all the same."""
    try:
        at = os.path.getmtime(path)
    except OSError:
        return ""
    if _asked.get(path, (0, ""))[0] != at:
        last = _turns(path, 1)
        text = last[0]["text"] if last and last[0]["who"] == "claude" else ""
        lines = [x.strip() for x in text.split("\n") if x.strip() and not re.match(r"\W*result:", x.strip())]
        _asked[path] = (at, lines[-1] if lines and lines[-1].rstrip("*_)").endswith("?") else "")
    return _asked[path][1]


def _title_cwd(path):
    recs, _ = _records(path, TAIL)
    title = cwd = prompt = ""
    for r in recs:
        title = r.get("customTitle") or r.get("agentName") or r.get("aiTitle") or title
        prompt = r.get("lastPrompt") or prompt
        cwd = r.get("cwd") or cwd
    return str(title or prompt or "(untitled)").split("\n")[0][:80], cwd


# ---- the list --------------------------------------------------------------------------------------------------------

def _live():
    """Sessions with a live process, by session id: also those `claude agents` leaves out (print mode)."""
    out = {}
    for p in glob.glob(os.path.join(_home(), "sessions", "*.json")):
        d = _json(p)
        if d.get("sessionId") and not d.get("spare") and _alive(d.get("pid")):
            out[d["sessionId"]] = d
    return out


def _asks_permission(a):
    return a.get("status") == "waiting" and "permission" in str(a.get("waitingFor"))


def _ask_dir():
    return os.path.join(os.environ.get("XDG_STATE_HOME") or os.path.expanduser("~/.local/state"), "powos", "swipe-asks")


def _asks():
    """The permission requests swipe-ask.py holds open, by session: the oldest of each."""
    out = {}
    for p in glob.glob(os.path.join(_ask_dir(), "*.json")):
        d = _json(p)
        if d.get("session") and d.get("id") and _alive(d.get("pid")) and not os.path.exists(p[:-5] + ".answer"):
            if d["session"] not in out or d.get("at", 0) < out[d["session"]].get("at", 0):
                out[d["session"]] = d
    return {s: {"id": d["id"], "tool": str(d.get("tool")), "input": d.get("input") or {}} for s, d in out.items()}


def local_answer(ref, ask, yes, reason=""):
    """Answers exactly the request [ask] of this chat, for the user: allow, or deny with a reason the chat reads."""
    row = find(local_sessions(), ref)
    if not row["ask"] or row["ask"]["id"] != ask:
        raise SessionError("that request is no longer open, nothing was answered")
    path = os.path.join(_ask_dir(), ask + ".answer")
    with os.fdopen(os.open(path + ".tmp", os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as f:
        json.dump({"answer": "allow" if yes else "deny", "reason": reason}, f)
    os.replace(path + ".tmp", path)
    for _ in range(30):   # the hook removes both files once it has read the answer
        if not os.path.exists(path):
            return {"id": row["id"]}
        time.sleep(0.1)
    os.remove(path)
    raise SessionError("the request was gone before the answer reached it")


def _idle(a, job):
    """A background chat between turns, or held at a prompt, with nothing of its own still going (shells,
    subagents, queued turns): the only running kind that can be restarted without losing work. Anything unknown counts
    as busy."""
    fly = job.get("inFlight")
    return (a.get("kind") == "background" and a.get("status") in ("idle", "waiting")
            and isinstance(fly, dict)
            and not fly.get("tasks") and not fly.get("queued"))


def _job_row(a, live, paths, asks):
    sid = a.get("sessionId") or ""
    job = _json(os.path.join(_home(), "jobs", str(a.get("id") or sid[:8]), "state.json"))
    state = a.get("state") or job.get("state") or a.get("status") or "unknown"
    out = job.get("output")
    detail = (out.get("result") if isinstance(out, dict) else None) or job.get("detail") or ""
    return {
        "id": a.get("id") or sid[:8], "session": sid, "name": a.get("name") or job.get("name") or "(untitled)",
        "state": state, "running": _alive(a.get("pid")) or sid in live, "status": a.get("status") or "",
        "needs": str(job.get("needs") or "") if state in ("blocked", "failed") else "",
        "suggested": str(job.get("suggestedReply") or ""), "detail": str(detail),
        "cwd": a.get("cwd") or "", "origin": job.get("originCwd") or "",
        "updated": job.get("updatedAt") or _iso(a.get("startedAt")), "transcript": paths.get(sid, ""),
        "lost": _lost(paths.get(sid, "")), "idle": _idle(a, job), "permission": _asks_permission(a) or sid in asks,
        "typeable": a.get("kind") == "background" and a.get("status") in ("busy", "shell", "idle") and sid not in asks,
        "ask": asks.get(sid),
        "question": _open_question(paths.get(sid, "")) if state == "done" else "",
    }


def local_sessions():
    """Every session here, the ones needing the user first, then running, then newest first."""
    r = _claude("agents", "--json", "--all")
    try:
        agents = json.loads(r.stdout)
        assert isinstance(agents, list)
    except (ValueError, AssertionError):
        raise SessionError("claude agents --json failed: " + ((r.stderr or r.stdout).strip()[:300] or "no output"))
    live, paths, asks = _live(), _transcripts(), _asks()
    rows = [_job_row(a, live, paths, asks) for a in agents if isinstance(a, dict)]
    # A job that moved to a new session keeps its id: its old transcript is the same chat, not a second one.
    known = {x["session"] for x in rows} | {x["id"] for x in rows}
    for sid, path in paths.items():
        if sid in known or sid[:8] in known:
            continue
        if _lost(path):
            continue
        title, cwd = _title_cwd(path)
        try:
            at = _iso(os.path.getmtime(path) * 1000)
        except OSError:
            continue
        rows.append({"id": sid[:8], "session": sid, "name": title, "state": "chat", "running": sid in live,
                     "status": (live.get(sid) or {}).get("status") or "", "needs": "", "suggested": "", "detail": "",
                     "cwd": cwd, "origin": "", "updated": at, "transcript": path, "lost": False,
                     "idle": False, "typeable": False, "permission": sid in asks, "ask": asks.get(sid), "question": ""})
    rows.sort(key=lambda x: x["updated"], reverse=True)
    rows.sort(key=lambda x: 0 if x["state"] in ("blocked", "failed") else 1 if x["running"] else 2)
    return rows


def find(rows, ref):
    """The one session [ref] names: its id (or a prefix), its session id, or its name. Never a guess."""
    ref = ref.strip()
    if not ref:
        raise SessionError("which session? give its id or name")
    low = ref.lower()
    for match in (lambda x: low in (x["id"].lower(), x["session"].lower()),
                  lambda x: x["name"].lower() == low,
                  lambda x: len(low) >= 4 and x["session"].lower().startswith(low),
                  lambda x: low in x["name"].lower()):
        hits = [x for x in rows if match(x)]
        if len(hits) == 1:
            return hits[0]
        if hits:
            raise SessionError(f"'{ref}' fits {len(hits)} sessions, use an id: "
                               + ", ".join(f"{x['id']} ({x['name']})" for x in hits[:8]))
    raise SessionError(f"no session '{ref}' here")


# ---- read and tell ---------------------------------------------------------------------------------------------------

def local_read(ref, turns=6):
    row = find(local_sessions(), ref)
    if row["lost"]:
        raise SessionError(f"{row['id']} ({row['name']}): {LOST}")
    return dict(row, turns=_turns(row["transcript"], max(1, min(int(turns), 50))))


def _resume_dir(row):
    """The folder to resume from: Claude Code keeps a transcript under the folder the chat was started in, which for a
    chat that moved into a worktree isn't its current one."""
    project = os.path.basename(os.path.dirname(row["transcript"]))
    dirs = [d for d in (row["cwd"], row["origin"]) if d and os.path.isdir(d)]
    for d in dirs:
        if re.sub(r"[^A-Za-z0-9]", "-", d) == project:
            return d
    if dirs:
        return dirs[0]
    raise SessionError(f"{row['id']} ({row['name']}) can't be woken: its folder is gone ({row['cwd'] or 'unknown'})")


def local_stop(ref):
    """Ends a chat's process and whatever it has going; the conversation is kept and can be woken again."""
    row = find(local_sessions(), ref)
    return _stop(row) if row["running"] else row


def _stop(row):
    _claude("stop", row["id"])
    for _ in range(40):
        now = find(local_sessions(), row["session"])
        if not now["running"]:
            return now
        time.sleep(0.25)
    raise SessionError(f"{row['id']} didn't stop")


def _screen(fd, quiet, limit):
    """What the terminal shows next, until it's [quiet] seconds still; no escapes, no whitespace."""
    out, end = b"", time.monotonic() + limit
    while time.monotonic() < end and select.select([fd], [], [], quiet)[0]:
        try:
            out += os.read(fd, 65536)
        except OSError:
            break
    text = re.sub(r"\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b\[[0-9;?<>=]*[a-zA-Z]|\x1b[()].|\x1b.", "",
                  out.decode("utf-8", "replace"))
    return re.sub(r"\s+", "", text)


def _size(fd, width):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 50, width, 0, 0))


def _arrived(path, start, text):
    try:
        with open(path, "rb") as f:
            f.seek(start)
            new = f.read().decode("utf-8", "replace")
    except OSError:
        return False
    return any(json.dumps(text, ensure_ascii=a)[1:-1] in new for a in (True, False))


def _type(row, text):
    """Into a working chat as the user would: attach, paste, Enter; Claude Code takes it in at its next step. Enter
    only once the text shows in the input box: at a prompt that came up meanwhile it would pick the first answer, a
    yes. Raises when it can't be seen in the transcript afterwards, never tries twice."""
    text = "".join(c for c in text.replace("\r\n", "\n") if c == "\n" or c.isprintable()).strip()
    if text[:1] in ("/", "!", "#", "@", "?"):
        text = "\u201c" + text + "\u201d"   # said, not a command
    head = re.sub(r"\s+", "", text.split("\n")[0])[:24]
    start = os.path.getsize(row["transcript"])
    pid, fd = pty.fork()
    if pid == 0:
        try:
            env = {k: v for k, v in os.environ.items() if not CALLER_ENV.match(k)}
            cmd = (os.environ.get("POWOS_CLAUDE_CMD") or "claude").split() + ["attach", row["id"]]
            os.execvpe(cmd[0], cmd, dict(env, TERM="xterm-256color", COLUMNS="160", LINES="50"))
        finally:
            os._exit(127)
    try:
        os.set_blocking(fd, True)
        _size(fd, 160)
        seen = ""
        for _ in range(12):
            seen += _screen(fd, 1, 2)
            if "\u276f" in seen:
                break
        else:
            raise SessionError(f"{row['id']} couldn't be opened, nothing was sent")
        os.write(fd, b"\x1b[200~" + text.encode() + b"\x1b[201~")
        for width in (159, 158, 157, 156):   # a new size: all of it is drawn again, the input box last
            _screen(fd, 0.2, 0.6)
            _size(fd, width)
            seen = _screen(fd, 0.4, 1.5)
            if seen.rpartition("\u276f")[2].startswith((head, "[Pastedtext")) and "\u276f" in seen:
                break
        else:
            raise SessionError(f"{row['id']} isn't taking text right now (a prompt or a draft is open), nothing was sent")
        os.write(fd, b"\r")
        for _ in range(20):
            _screen(fd, 0.2, 0.5)
            if _arrived(row["transcript"], start, text):
                return
        raise SessionError("typed into the chat, but it didn't confirm: look there before sending it again")
    except OSError as e:
        raise SessionError(f"{row['id']}: {e}")
    finally:
        os.close(fd)   # hangs up the viewer, not the chat
        try:
            os.kill(pid, signal.SIGHUP)
            for _ in range(20):
                if os.waitpid(pid, os.WNOHANG)[0]:
                    break
                time.sleep(0.1)
            else:
                os.kill(pid, signal.SIGKILL)
                os.waitpid(pid, 0)
        except OSError:
            pass


def local_tell(ref, message, sender="", restart=False):
    """[restart]: also a running chat. An idle one (see _idle) is stopped and woken with the message, a working one
    has it typed in. For the user's own answers; an agent
    has SendMessage, whose permission checks this would go around."""
    if not message.strip():
        raise SessionError("refusing an empty message")
    row = find(local_sessions(), ref)
    if row["running"] and row["idle"] and restart and not sender and not row["lost"]:
        row = _stop(row)
    if row["running"] and row["typeable"] and restart and not sender and not row["lost"]:
        _type(row, message)
        return {"id": row["id"], "name": row["name"], "copy": False}
    if row["running"]:
        raise SessionError(
            f"{row['id']} is still running ({row['status'] or 'live'}), nothing was sent: resuming it would start a "
            f"second copy. From an agent on that machine: SendMessage to \"{row['name']}\". By hand: claude attach "
            f"{row['id']}")
    if row["lost"]:
        raise SessionError(f"{row['id']} ({row['name']}): {LOST}")
    # It arrives as an ordinary turn, so an agent's message says it is one: the chat must not take it for the user.
    text = f"[Message from the PowOS {sender} agent, not typed by the user]\n\n{message}" if sender else message
    r = _claude("--bg", "--resume", row["session"], "--", text, cwd=_resume_dir(row), timeout=90)
    out = re.sub(r"\x1b\[[0-9;]*m", "", r.stdout + r.stderr)
    got = re.search(r"backgrounded\W+([0-9a-f]{8})\b", out)
    if r.returncode or not got:
        raise SessionError(f"claude didn't wake {row['id']}: {out.strip()[:400] or 'no output'}")
    return {"id": got.group(1), "name": row["name"], "copy": got.group(1) not in (row["id"], row["session"][:8])}


# ---- hosts -----------------------------------------------------------------------------------------------------------

def hosts():
    path = os.path.expanduser(os.environ.get("POWOS_CLAUDE_HOSTS") or HOSTS_FILE)
    out = {}
    try:
        with open(path, encoding="utf-8") as f:
            for line in f:
                parts = line.split("#")[0].split()
                if len(parts) == 2 and not parts[1].startswith("-") and "/" not in parts[0]:
                    out[parts[0]] = parts[1]
    except OSError:
        pass
    return out


def _remote(host, *argv, timeout=60):
    target = hosts().get(host)
    if not target:
        raise SessionError(f"unknown host '{host}' (known: {', '.join(hosts()) or 'none'}; add it to {HOSTS_FILE})")
    with open(os.path.abspath(__file__), encoding="utf-8") as f:
        src = f.read()
    cmd = 'PATH="$HOME/.local/bin:/opt/homebrew/bin:$PATH" python3 - ' + shlex.join(argv)
    try:
        r = subprocess.run((os.environ.get("POWOS_SSH_CMD") or "ssh").split()
                           + ["-o", "BatchMode=yes", "-o", "ConnectTimeout=6", target, cmd],
                           input=src, capture_output=True, text=True, encoding="utf-8", errors="replace",
                           timeout=timeout)
    except (OSError, subprocess.TimeoutExpired) as e:
        raise SessionError(f"{host}: {type(e).__name__}")
    try:
        d = json.loads(r.stdout.strip().split("\n")[-1])
        assert isinstance(d, dict)
    except (ValueError, AssertionError):
        raise SessionError(f"{host}: {(r.stderr or r.stdout).strip()[-300:] or 'no answer'}")
    if "error" in d:
        raise SessionError(f"{host}: {d['error']}")
    return d["ok"]


def _split(ref):
    host, slash, rest = ref.partition("/")
    return (host, rest) if slash and host in hosts() else ("", ref)


def all_sessions():
    """(sessions of this machine and every host, the errors of those that couldn't be asked)."""
    names = list(hosts())
    rows, errors = [], []
    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as ex:
        jobs = [("", ex.submit(local_sessions))] + [(h, ex.submit(_remote, h, "list")) for h in names]
        for host, job in jobs:
            try:
                rows += [dict(x, host=host, id=f"{host}/{x['id']}" if host else x["id"]) for x in job.result()]
            except SessionError as e:
                errors.append(str(e))
    return rows, errors


def read(ref, turns=6):
    host, rest = _split(ref)
    return _remote(host, "read", str(int(turns)), rest) if host else local_read(rest, turns)


def stop(ref):
    host, rest = _split(ref)
    return _remote(host, "stop", rest) if host else local_stop(rest)


def answer(ref, ask, yes, reason=""):
    host, rest = _split(ref)
    if host:
        return _remote(host, "answer", rest, ask, "allow" if yes else "deny", reason)
    return local_answer(rest, ask, yes, reason)


def tell(ref, message, sender="", restart=False):
    host, rest = _split(ref)
    if not host:
        return local_tell(rest, message, sender, restart)
    d = _remote(host, "tell", sender or "-", rest, message, "restart" if restart else "", timeout=120)
    return dict(d, id=f"{host}/{d['id']}")


# ---- as text ---------------------------------------------------------------------------------------------------------

def _line(text, n):
    text = " ".join(str(text).split())
    return text if len(text) <= n else text[:n - 1] + "…"


def fmt_list(rows, errors, query="", needs_only=False, limit=40):
    total = len(rows)
    if needs_only:
        rows = [x for x in rows if x["state"] in ("blocked", "failed")]
    if query:
        q = query.lower()
        rows = [x for x in rows if q in f"{x['id']} {x['name']} {x['cwd']} {x['needs']} {x['detail']}".lower()]
    out = [f"{len(rows)} of {total} Claude session(s):"]
    for x in rows[:limit]:
        run = f"running, {x['status'] or 'live'}" if x["running"] else "stopped"
        out.append(f"• {x['id']}  {x['name']}  [{x['state']}; {run}]  {x['updated'][:16].replace('T', ' ')}")
        if x["lost"] and not x["running"]:
            out.append(f"    LOST: {LOST}")
        if x["needs"]:
            out.append(f"    needs: {_line(x['needs'], 400)}")
        elif x["detail"]:
            out.append(f"    {_line(x['detail'], 200)}")
        if x["needs"] and x["suggested"] and not x["lost"]:
            out.append(f"    suggested reply: {_line(x['suggested'], 200)}")
    if len(rows) > limit:
        out.append(f"… {len(rows) - limit} more (filter with a query, or raise the limit)")
    return "\n".join(out + [f"! not listed - {e}" for e in errors])


def fmt_read(d, cap=4000):
    out = [f"{d['id']}  {d['name']}  [{d['state']}; {'running' if d['running'] else 'stopped'}]  {d['cwd']}"]
    for t in d["turns"]:
        text = t["text"]
        if len(text) > cap:
            text = f"[… {len(text) - cap} characters cut]\n" + text[-cap:]
        out.append(f"\n--- {t['who']} {t['at'][:16].replace('T', ' ')}\n{text}")
    return "\n".join(out)


def fmt_tell(d):
    if d["copy"]:
        return f"'{d['name']}' was running after all: Claude Code started a COPY of it, {d['id']}."
    return f"Woke '{d['name']}' ({d['id']}) with your message; it is working on it now. Read it later for the answer."


def cli(argv):
    """`powos comms sessions|session|tell`. The sender is the calling agent's role; a person's has no label."""
    p = argparse.ArgumentParser(prog="powos comms")
    sub = p.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("sessions", help="Every Claude chat, running or stopped, here and on the hosts.")
    s.add_argument("query", nargs="*")
    s.add_argument("--needs", action="store_true", help="Only those waiting for you.")
    s.add_argument("--limit", type=int, default=40)
    s.add_argument("--json", action="store_true")
    s = sub.add_parser("session", help="The last turns of one.")
    s.add_argument("ref")
    s.add_argument("-n", type=int, default=6)
    s.add_argument("--json", action="store_true")
    s = sub.add_parser("tell", help="Wake a stopped one with a message.")
    s.add_argument("ref")
    s.add_argument("message", nargs="+", help="The message; - reads it from stdin.")
    s.add_argument("--restart", action="store_true",
                   help="Also a running one: idle, it is stopped and woken with the message; working, it is typed in.")
    a = p.parse_args(argv)
    role = os.environ.get("COMMS_AGENT_ID", "").strip()
    try:
        if a.cmd == "sessions":
            rows, errors = all_sessions()
            print(json.dumps({"sessions": rows, "errors": errors}, ensure_ascii=False) if a.json
                  else fmt_list(rows, errors, " ".join(a.query), a.needs, a.limit))
        elif a.cmd == "session":
            d = read(a.ref, a.n)
            print(json.dumps(d, ensure_ascii=False) if a.json else fmt_read(d))
        else:
            text = sys.stdin.read() if a.message == ["-"] else " ".join(a.message)
            print(fmt_tell(tell(a.ref, text, "" if role == "user" else role, a.restart)))
    except SessionError as e:
        print(f"powos comms {a.cmd}: {e}", file=sys.stderr)
        return 1
    return 0


def _serve_remote(argv):
    """The far end of _remote: one JSON line."""
    try:
        if argv[0] == "list":
            ok = local_sessions()
        elif argv[0] == "read":
            ok = local_read(argv[2], int(argv[1]))
        elif argv[0] == "stop":
            ok = local_stop(argv[1])
        elif argv[0] == "answer":
            ok = local_answer(argv[1], argv[2], argv[3] == "allow", argv[4])
        else:
            ok = local_tell(argv[2], argv[3], "" if argv[1] == "-" else argv[1], argv[4:] == ["restart"])
        print(json.dumps({"ok": ok}))
    except SessionError as e:
        print(json.dumps({"error": str(e)}))


if __name__ == "__main__":
    _serve_remote(sys.argv[1:])
