#!/usr/bin/env python3
"""`powos comms swipe`: the user's Claude chats as a deck of cards on their phone (swipe.html), over
claude_sessions.py.

A send is held UNDO seconds, then delivered; to a chat that's still busy, once it's free (the outbox is on disk, so a
restart loses nothing). Clearing and "later" are remembered here per chat and end when that chat does something new.

Whoever can open this can instruct agents that run commands, so: this machine only unless --bind says otherwise (plain
HTTP: bind a WireGuard address, not the LAN), a key (~/.config/powos/swipe-key, 0600) exchanged once for a cookie, and
only same-origin requests to the names it is served under. --open NETWORK: this machine and that network need no key.
It goes by the visitor's address, not only by --bind: a LAN device can route to a WireGuard address through this one.
"""

import argparse
import hmac
import http.cookies
import http.server
import ipaddress
import json
import os
import re
import secrets
import shlex
import subprocess
import sys
import threading
import time
import urllib.parse

import claude_sessions as cs

PORT = 7830
UNDO = 6.0
LATER = 4 * 3600
WATCH = 30    # seconds between looks for a newly stuck chat (--notify)
WAKING = 20   # seconds a woken chat may still show its old state
MAX_BODY = 64 * 1024
HERE = os.path.dirname(os.path.abspath(__file__))
SID = "powos_swipe"
YES_NO = re.compile(r"(ok(ay)?|want|do you want|would you like|shall|should|may|can) (me|i|we|it|to)\b", re.I)
SAY_OK = re.compile(r"\bsay (ok|okay|yes|go)\b|\b(confirm|approve) (that|the|it|you want)\b", re.I)


def _path(env, default, name):
    return os.path.join(os.environ.get(env) or os.path.expanduser(default), "powos", name)


def key():
    path = _path("XDG_CONFIG_HOME", "~/.config", "swipe-key")
    try:
        with open(path) as f:
            return f.read().strip() or _new_key(path)
    except FileNotFoundError:
        return _new_key(path)


def _new_key(path):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    k = secrets.token_urlsafe(24)
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as f:
        f.write(k + "\n")
    return k


def quick_reply(row):
    """What a right swipe sends, printed on the card; "" when the question can't be answered with a yes."""
    if row["suggested"]:
        return row["suggested"]
    needs = (row["needs"] or row.get("question", "")).strip()
    if row["state"] == "done" and not needs:
        return "Carry on with the next step. If nothing is left to do, just say so."
    if re.search(r"start a new session", needs, re.I):
        return ""   # Claude Code won't continue this one as it is
    if re.search(r"API Error|rate limit|spend limit|usage limit|process gone", needs, re.I) or not needs:
        return "Carry on where you stopped."
    last = re.split(r"(?<=[.!?:])\s+", needs)[-1]
    if YES_NO.match(last) and last.endswith("?") and " or " not in last or SAY_OK.search(needs):
        return "Yes, go ahead."
    return ""


def project(cwd):
    root = re.split(r"/\.claude/worktrees/", cwd)[0].rstrip("/")
    if root in (os.path.expanduser("~"), "/var" + os.path.expanduser("~"), os.path.realpath(os.path.expanduser("~"))):
        return "home"
    return os.path.basename(root) or "home"


class Deck:
    def __init__(self, undo=UNDO):
        self.undo = undo
        self.file = _path("XDG_STATE_HOME", "~/.local/state", "swipe.json")
        self.lock = threading.RLock()
        self.wake = threading.Event()
        self.seen = 0.0   # when a page last asked for the deck
        try:
            with open(self.file, encoding="utf-8") as f:
                self.s = json.load(f)
        except (OSError, ValueError):
            self.s = {"hidden": {}, "outbox": [], "failed": {}}
        for m in [m for m in self.s["outbox"] if m.get("sending")]:   # stopped mid-send: never send twice
            self.s["outbox"].remove(m)
            self.s["failed"][m["chat"]] = {"text": m["text"], "why": "Interrupted while sending. Check the chat first: "
                                                                     "it may have arrived."}

    def _save(self):
        os.makedirs(os.path.dirname(self.file), exist_ok=True)
        with open(self.file + ".tmp", "w", encoding="utf-8") as f:
            json.dump(self.s, f, ensure_ascii=False)
        os.replace(self.file + ".tmp", self.file)

    def view(self):
        rows, errors = cs.all_sessions()
        with self.lock:
            return self._view(rows, errors)

    def served(self, binds, port, is_open=False):
        with self.lock:
            self.s["served"] = {"binds": binds, "port": port, "open": is_open}
            self._save()

    def watch(self, command):
        """Runs [command] <title> <text> when a chat starts needing the user and nobody has the deck open. What waits
        at the start isn't news, and a question must still stand at the next look: chats pass through "blocked"."""
        told = None
        before = {}
        while True:
            try:
                now = {c["id"]: c for c in self.view()["ask"] if not c["lost"]}
                asks = {i: c["needs"] or c["state"] for i, c in now.items()}
                if told is None:
                    told = dict(asks)
                new = [i for i, q in asks.items() if before.get(i) == q and told.get(i) != q]
                # Forgotten once answered, so the same words asked again are news again.
                told = {i: q for i, q in told.items() if i in asks} | {i: asks[i] for i in new}
                before = asks
                if new and time.time() - self.seen > WATCH:
                    c = now[new[0]]
                    more = f" (+{len(asks) - 1} waiting)" if len(asks) > 1 else ""
                    subprocess.run([*shlex.split(command), c["name"] + more, " ".join(asks[new[0]].split())[:300]],
                                   stdin=subprocess.DEVNULL, timeout=30, check=True)
            except Exception as e:   # an unreachable phone, a bad answer from claude: the next one still counts
                print(f"swipe: notify: {e}", file=sys.stderr, flush=True)
            time.sleep(WATCH)

    def _view(self, rows, errors):
        out = {"ask": [], "done": [], "work": [], "errors": errors, "undo": self.undo}
        waiting = {m["chat"]: m for m in self.s["outbox"]}
        for x in rows:
            if x["state"] == "chat":
                continue   # a plain old chat: never asked for anything
            m = waiting.get(x["id"])
            card = {k: x[k] for k in ("id", "name", "state", "running", "needs", "detail", "updated", "lost")}
            card.update(project=project(x["cwd"]), host=x["host"], reply="" if x["lost"] else quick_reply(x),
                        failed=self.s["failed"].get(x["id"]),
                        queued=m and {"id": m["id"], "text": m["text"], "due": m["at"] <= time.time()})
            card["needs"] = x["needs"] or x.get("question", "")
            asks = x["state"] in ("blocked", "failed") or bool(card["needs"])
            busy = x["running"] and not x["idle"]
            if m or (busy and not asks):
                out["work"].append(card)
            elif self._shown(x):
                out["ask" if asks or card["failed"] else "done"].append(card)
        return out

    def _shown(self, x):
        h = self.s["hidden"].get(x["id"])
        if h and time.time() - h.get("sent", 0) < WAKING:
            return False
        return not h or h["updated"] != x["updated"] or bool(h.get("until") and h["until"] < time.time())

    def hide(self, chat, updated, later):
        with self.lock:
            self.s["hidden"][chat] = {"updated": updated, "until": time.time() + LATER if later else None}
            if not later:
                self.s["failed"].pop(chat, None)
            self._save()

    def show(self, chat):
        with self.lock:
            self.s["hidden"].pop(chat, None)
            self._save()

    def send(self, chat, text):
        if not text.strip():
            raise cs.SessionError("nothing to send")
        with self.lock:
            if any(m["chat"] == chat for m in self.s["outbox"]):
                raise cs.SessionError("a reply to this chat is already on its way")
            m = {"id": secrets.token_hex(6), "chat": chat, "text": text, "at": time.time() + self.undo}
            self.s["outbox"].append(m)
            self.s["failed"].pop(chat, None)
            self._save()
        self.wake.set()
        return m["id"]

    def cancel(self, mid):
        """Taken back; False when it already went out."""
        with self.lock:
            for m in self.s["outbox"]:
                if m["id"] == mid and not m.get("sending"):
                    self.s["outbox"].remove(m)
                    self._save()
                    return True
        return False

    def deliver_due(self):
        with self.lock:
            due = [m for m in self.s["outbox"] if m["at"] <= time.time()]
        if not due:
            return
        rows = {x["id"]: x for x in cs.all_sessions()[0]}
        for m in due:
            x = rows.get(m["chat"])
            if x and x["running"] and not x["idle"]:
                continue   # busy: once it's free
            self._deliver(m, x)

    def _deliver(self, m, x):
        with self.lock:
            if m not in self.s["outbox"]:
                return   # taken back meanwhile
            m["sending"] = True
            self._save()
        why = None
        try:
            if not x:
                raise cs.SessionError("this chat isn't there right now (is its machine reachable?)")
            d = cs.tell(m["chat"], m["text"], restart=True)
            if d["copy"]:
                why = f"The chat was busy after all: a copy of it, {d['id']}, got your reply."
        except cs.SessionError as e:
            why = str(e)
        with self.lock:
            self.s["outbox"].remove(m)
            if why:
                self.s["failed"][m["chat"]] = {"text": m["text"], "why": why}
                self.s["hidden"].pop(m["chat"], None)
            else:
                # Answered: its old question must not come back while it wakes up.
                self.s["hidden"][m["chat"]] = {"updated": x["updated"], "until": None, "sent": time.time()}
            self._save()

    def run(self):
        while True:
            with self.lock:
                nexts = [m["at"] for m in self.s["outbox"]]
            self.wake.wait(max(0.2, min(nexts) - time.time()) if nexts and min(nexts) > time.time()
                           else 5 if nexts else None)
            self.wake.clear()
            try:
                self.deliver_due()
            except Exception as e:   # one bad answer from claude must not end every later send
                print(f"swipe: {e}", file=sys.stderr)


class Handler(http.server.BaseHTTPRequestHandler):
    server_version = "powos-swipe"
    sys_version = ""
    timeout = 30
    deck = None
    key = ""
    names = ()
    open_to = None

    def log_message(self, *a):
        pass

    def _reply(self, code, body, ctype="application/json", headers=()):
        data = body if isinstance(body, bytes) else json.dumps(body, ensure_ascii=False).encode()
        self.send_response(code)
        for k, v in (("Content-Type", ctype + "; charset=utf-8"), ("Content-Length", str(len(data))),
                     ("Cache-Control", "no-store"), ("X-Content-Type-Options", "nosniff"),
                     ("X-Frame-Options", "DENY"), ("Referrer-Policy", "no-referrer"), *headers):
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(data)

    def _named(self):
        host = (self.headers.get("Host") or "").rsplit(":", 1)[0]
        return host in self.names   # a rebound DNS name isn't one of ours

    def _signed_in(self):
        if self.open_to:
            peer = ipaddress.ip_address(self.client_address[0])
            if peer.is_loopback or peer in self.open_to:
                return True
        try:
            c = http.cookies.SimpleCookie(self.headers.get("Cookie") or "").get(SID)
        except http.cookies.CookieError:
            return False
        return bool(c) and hmac.compare_digest(c.value.encode(), self.key.encode())

    def do_GET(self):
        url = urllib.parse.urlsplit(self.path)
        if not self._named():
            return self._reply(403, {"error": "unknown host name"})
        if url.path == "/":
            return self._page()
        if not self._signed_in():
            return self._reply(401, {"error": "sign in"})
        try:
            if url.path == "/api/deck":
                self.deck.seen = time.time()
                return self._reply(200, self.deck.view())
            if url.path == "/api/chat":
                q = urllib.parse.parse_qs(url.query)
                return self._reply(200, {"turns": cs.read(q.get("id", [""])[0], 12)["turns"]})
        except cs.SessionError as e:
            return self._reply(409, {"error": str(e)})
        return self._reply(404, {"error": "not found"})

    def _page(self):
        nonce = secrets.token_urlsafe(12)
        with open(os.path.join(HERE, "swipe.html"), encoding="utf-8") as f:
            page = f.read().replace("__NONCE__", nonce)
        csp = (f"default-src 'none'; script-src 'nonce-{nonce}'; style-src 'nonce-{nonce}'; connect-src 'self'; "
               "img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")
        self._reply(200, page.encode(), "text/html", [("Content-Security-Policy", csp)])

    def do_POST(self):
        # A page from elsewhere can make a browser POST here, cookie included: only our own page may.
        if not self._named() or self.headers.get("Origin") != "http://" + (self.headers.get("Host") or ""):
            return self._reply(403, {"error": "wrong origin"})
        try:
            size = int(self.headers.get("Content-Length") or 0)
            body = json.loads(self.rfile.read(size)) if 0 < size <= MAX_BODY else None
        except ValueError:
            body = None
        if not isinstance(body, dict):
            return self._reply(400, {"error": "bad request"})
        if self.path == "/api/login":
            return self._login(str(body.get("key") or ""))
        if not self._signed_in():
            return self._reply(401, {"error": "sign in"})
        try:
            return self._reply(200, self._act(body))
        except cs.SessionError as e:
            return self._reply(409, {"error": str(e)})

    def _login(self, k):
        if not hmac.compare_digest(k.encode(), self.key.encode()):
            time.sleep(1)
            return self._reply(401, {"error": "That sign-in link isn't valid"})
        return self._reply(200, {"ok": True}, headers=[
            ("Set-Cookie", f"{SID}={self.key}; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000")])

    def _act(self, b):
        chat = str(b.get("chat") or "")
        if self.path == "/api/send":
            return {"id": self.deck.send(chat, str(b.get("text") or ""))}
        if self.path == "/api/undo":
            return {"ok": self.deck.cancel(str(b.get("id") or ""))}
        if self.path in ("/api/clear", "/api/later"):
            self.deck.hide(chat, str(b.get("updated") or ""), self.path == "/api/later")
            return {"ok": True}
        if self.path == "/api/show":
            self.deck.show(chat)
            return {"ok": True}
        raise cs.SessionError("no such action")


def serve(binds, port, undo=UNDO, notify="", open_to=None):
    deck = Deck(undo)
    cls = type("H", (Handler,), {"deck": deck, "key": key(), "names": {*binds, "localhost"},
                                 "open_to": open_to})
    servers = [http.server.ThreadingHTTPServer((b, port), cls) for b in binds]
    for s in servers:
        s.daemon_threads = True
        threading.Thread(target=s.serve_forever, daemon=True).start()
    print("swipe: " + ", ".join(f"http://{b}:{port}/" for b in binds), flush=True)
    deck.served(binds, port, bool(open_to))
    if notify:
        threading.Thread(target=deck.watch, args=(notify,), daemon=True).start()
    deck.run()


def cli(argv):
    p = argparse.ArgumentParser(prog="powos comms swipe")
    p.add_argument("--bind", action="append", help="Also serve on this address (repeatable; a WireGuard one).")
    p.add_argument("--port", type=int, default=PORT)
    p.add_argument("--undo", type=float, default=UNDO, help="Seconds a send can be taken back (default 6).")
    p.add_argument("--open", metavar="NETWORK", type=ipaddress.ip_network,
                   help="Devices in this network (10.13.13.0/24), and this machine, need no key.")
    p.add_argument("--notify", metavar="COMMAND", default="",
                   help="Run COMMAND <title> <text> when a chat starts needing you and the deck isn't open.")
    p.add_argument("--link", action="store_true", help="Print the sign-in link(s), which hold the key, and exit.")
    a = p.parse_args(argv)
    binds = list(dict.fromkeys(["127.0.0.1"] + (a.bind or [])))
    if "0.0.0.0" in binds or "::" in binds:
        p.error("bind a specific address, not every one: this controls your agents over plain HTTP")
    if a.link:
        on = Deck().s.get("served") or {}   # where the running one is
        binds, a.port = list(dict.fromkeys(binds + on.get("binds", []))), on.get("port", a.port)
        print("\n".join(f"http://{b}:{a.port}/" + ("" if on.get("open") else f"#{key()}") for b in binds))
        return 0
    serve(binds, a.port, a.undo, a.notify, a.open)
    return 0
