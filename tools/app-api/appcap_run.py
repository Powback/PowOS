#!/usr/bin/env python3
"""appcap_run.py - the app-api RUNTIME: one shared call path every consumer uses.

    resolve action -> check app+action allowlist -> enforce safety class ->
    inject auth by handle -> rate-limit -> dry-run / send -> append audit line

Runs LOCALLY on PowOS (phone Linux + desktop), offline/LAN. Stdlib + the local
encrypted store (appcap_store.py); no Mac, no cloud at runtime.

The safety rules live HERE, once, so no consumer can bypass them:
  - read               : may send.
  - reversible-write    : may send only with --send; the undo action is recorded.
  - spend               : may send only with --send AND --confirm "<text>"; the
                          confirm_template (what + how much) is shown first; a
                          widget consumer can never reach it.
  - widget consumer     : may only call `read` actions (refused otherwise).
  - captured + non-read : refused unless the action is promoted.
  - DEFAULT IS DRY-RUN  : without --send nothing leaves the machine; the exact
                          request is previewed (auth shown only as its handle).
  - --draft             : a draft (appcap_add.py, <state>/drafts/) under review:
                          a dry run past the allowlist and the promotion check
                          (nothing is sent: --send is refused with it).

Every call appends one line to <state>/audit/<app>.jsonl with secret-pattern
args redacted; a token value is never logged or printed.

Placeholders ({bridge_ip}) are filled from the args, then --state, then the app's
linked state <state>/state/<app>.json (non-secret values the user's link step
wrote, e.g. {"bridge_ip": "192.168.1.2", "tls_pin_sha256": "ab12..."}). A send
with one still unfilled is refused ("needs bridge_ip") - it never goes to a
literal "{bridge_ip}". base.tls "pinned" sends only with a tls_pin_sha256 that
matches the device's certificate. A read's JSON answer comes back parsed in
--json output as "response" (up to 512 KB), so a widget gets whole rows.

Usage:
  appcap_run.py SPEC ACTION [--arg k=v]... [--state k=v]... \
      [--consumer ai|cli|sdk|widget|app|automation|voice] [--send] [--confirm TEXT] [--draft] [--json]
Default (no --send) = dry-run preview. Exit 0 ok, 3 = refused by safety/allowlist.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time
import urllib.request

import appcap_store
import appcap_validate

STATE = appcap_store.STATE
SECRET_ARG = re.compile(r"(token|secret|session|auth|cookie|password|key|signature)", re.I)
REFUSED = 3
HOLE = re.compile(r"\{([A-Za-z_][A-Za-z0-9_]*)\}")
READ_MAX = 512 << 10


def _audit(app: str, rec: dict):
    d = os.path.join(STATE, "audit")
    os.makedirs(d, mode=0o700, exist_ok=True)
    rec = {"ts": time.strftime("%Y-%m-%dT%H:%M:%S"), **rec}
    with open(os.path.join(d, f"{app}.jsonl"), "a", encoding="utf-8") as f:
        f.write(json.dumps(rec) + "\n")


def _redact(args: dict) -> dict:
    return {k: ("<redacted>" if SECRET_ARG.search(k) else v) for k, v in args.items()}


def _rate_ok(app: str, action: str, limit: dict) -> bool:
    per_min = (limit or {}).get("per_minute")
    if not per_min:
        return True
    os.makedirs(STATE, mode=0o700, exist_ok=True)
    path = os.path.join(STATE, "ratelimit.json")
    try:
        data = json.load(open(path))
    except Exception:
        data = {}
    now = time.time()
    key = f"{app}:{action}"
    hits = [t for t in data.get(key, []) if now - t < 60]
    if len(hits) >= per_min:
        return False
    hits.append(now)
    data[key] = hits
    json.dump(data, open(path, "w"))
    return True


def _fill(obj, args: dict):
    if isinstance(obj, str):
        for k, v in args.items():
            obj = obj.replace("{" + k + "}", str(v))
        return obj
    if isinstance(obj, dict):
        return {k: _fill(v, args) for k, v in obj.items()}
    if isinstance(obj, list):
        return [_fill(v, args) for v in obj]
    return obj


def linked(app: str) -> dict:
    """The app's linked, non-secret state (<state>/state/<app>.json); {} when it was never linked."""
    try:
        with open(os.path.join(STATE, "state", f"{os.path.basename(app)}.json"), encoding="utf-8") as f:
            v = json.load(f)
        return {k: str(x) for k, x in v.items()} if isinstance(v, dict) else {}
    except (OSError, ValueError):
        return {}


def holes(*parts) -> list:
    return sorted({h for p in parts for h in HOLE.findall(json.dumps(p) if not isinstance(p, str) else p)})


def pinned_open(req, pin: str, limit: int):
    """An HTTPS request to a LAN device with a self-signed certificate: sent only when the certificate's sha256 is
    [pin] (what the link step saw first), never on a CA's word or none."""
    import hashlib
    import http.client
    import ssl
    from urllib.parse import urlsplit

    u = urlsplit(req.full_url)
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE  # no CA vouches for a LAN device: the pin below is the check
    c = http.client.HTTPSConnection(u.hostname, u.port or 443, timeout=20, context=ctx)
    c.connect()
    got = hashlib.sha256(c.sock.getpeercert(binary_form=True)).hexdigest()
    if got.lower() != pin.lower().replace(":", ""):
        c.close()
        raise PermissionError("the device's certificate isn't the pinned one")
    c.request(req.get_method(), u.path + (("?" + u.query) if u.query else ""), body=req.data,
              headers=dict(req.header_items()))
    r = c.getresponse()
    return r.status, r.read(limit).decode("utf-8", "replace")


def main() -> int:
    ap = argparse.ArgumentParser(description="app-api runtime call path")
    ap.add_argument("spec")
    ap.add_argument("action")
    ap.add_argument("--arg", action="append", default=[], metavar="k=v")
    ap.add_argument("--state", action="append", default=[], metavar="k=v",
                    help="placeholder values from PowOS app state (e.g. bridge_ip=...)")
    ap.add_argument("--consumer", default="cli", choices=["ai", "cli", "sdk", "widget", "app", "automation", "voice"])
    ap.add_argument("--send", action="store_true", help="actually perform (default: dry-run)")
    ap.add_argument("--confirm", help="the user's typed confirmation for a spend action")
    ap.add_argument("--draft", action="store_true", help="preview a draft under review: dry run only, allowlist skipped")
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args()

    # refuse an invalid/unsafe spec before doing anything
    errs = [e for e in appcap_validate.validate(a.spec, show_list=False) if "WARN" not in e]
    if errs:
        for e in errs:
            print("ERROR " + e, file=sys.stderr)
        return REFUSED
    spec = json.load(open(a.spec, encoding="utf-8"))
    args = dict(p.split("=", 1) for p in a.arg)
    app = spec["app"]
    state = {**linked(app), **dict(p.split("=", 1) for p in a.state)}
    act = spec["actions"].get(a.action)

    def refuse(why: str) -> int:
        _audit(app, {"consumer": a.consumer, "action": a.action,
                     "safety": (act or {}).get("safety"), "sent": False,
                     "refused": why, "args": _redact(args)})
        print(f"REFUSED: {why}", file=sys.stderr)
        return REFUSED

    if not act:
        print(f"no such action '{a.action}'", file=sys.stderr)
        return REFUSED
    safety = act["safety"]

    # ---- a draft: only ever previewed ----
    if a.draft and a.send:
        return refuse("a draft is only previewed - add it to your apps first")

    # ---- allowlist (a draft's dry run looks past it: nothing is sent) ----
    if not a.draft and not spec.get("enabled", False):
        return refuse(f"app '{app}' is not enabled")
    if not a.draft and act.get("enabled", True) is False:
        return refuse(f"action '{a.action}' is not in the allowlist")

    # ---- safety class ----
    if not a.draft and act["origin"] in appcap_validate.UNREVIEWED and safety != "read" and not act.get("promoted"):
        return refuse(f"{act['origin']} action is read-only until promoted")
    if a.consumer == "widget" and safety != "read":
        return refuse("a widget may only call read actions")

    sending = a.send
    if safety == "reversible-write" and sending:
        pass  # allowed; undo recorded below
    if safety == "spend":
        if sending and not a.confirm:
            return refuse("spend action needs --confirm with the user's yes")
        if sending:
            tmpl = _fill(act.get("confirm_template", "(no template)"), {**state, **args})
            print(f"confirmation shown: {tmpl}", file=sys.stderr)

    # ---- rate limit ----
    limit = act.get("rate_limit") or (spec.get("defaults") or {}).get("rate_limit")
    if sending and not _rate_ok(app, a.action, limit):
        return refuse(f"rate limit exceeded ({limit})")

    # ---- build the request (auth by handle; value only resolved if sending) ----
    ep = act["endpoint"]
    ph = {**state, **args}
    preview = {"consumer": a.consumer, "app": app, "action": a.action, "safety": safety,
               "dry_run": not sending, **({"draft": True} if a.draft else {})}
    headers = {}
    tok_handle = None
    auth = ep.get("auth")
    if auth:
        t = (spec.get("auth") or {}).get("tokens", {}).get(auth, {})
        tok_handle = t.get("store")
        hdr = t.get("header") or ("Cookie" if t.get("type") == "cookie" else None)
        preview["auth"] = f"{hdr or t.get('query','?')} <- {tok_handle} (value never shown)"

    if ep.get("ui"):
        ui = _fill(ep["ui"], ph)
        target = ui.get("deep_link") or ui.get("route") or f"{len(ui.get('steps', []))} step(s)"
        preview["ui"] = target
        result = {"preview": preview}
        if sending:
            # On real PowOS this invokes the opener/deep-link; here we record intent.
            result["opened"] = target
        print(json.dumps(result, indent=2) if a.json else f"UI -> {target}" + ("" if sending else "  (dry-run)"))
        _audit(app, {**preview, "sent": sending, "args": _redact(args)})
        return 0

    base = (spec.get("base") or {}).get("url", "")
    if ep.get("argv"):  # native CLI / D-Bus surface
        argv = _fill(ep["argv"], ph)
        preview["argv"] = argv
    else:
        preview["request"] = f"{ep.get('method','GET')} {_fill(base + ep.get('path',''), ph)}"
        if ep.get("body"):
            preview["body"] = _fill(ep["body"], ph)

    missing = holes(preview.get("request", ""), preview.get("argv", []), preview.get("body", {}))
    tls = (spec.get("base") or {}).get("tls")
    pin = state.get("tls_pin_sha256", "")
    if sending and missing:
        return refuse(f"needs {', '.join(missing)} - link {spec.get('name', app)} in App API first")
    if sending and tls == "pinned" and not ep.get("argv") and not pin:
        return refuse(f"no pinned certificate for {spec.get('name', app)} yet - link it in App API first")
    limit = READ_MAX if safety == "read" else 4000
    status, body = None, None
    if sending:
        t0 = time.time()
        if ep.get("argv"):
            import subprocess
            p = subprocess.run(preview["argv"], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
            status, body = p.returncode, p.stdout[:limit]
        else:
            method = ep.get("method", "GET")
            url = _fill(base + ep.get("path", ""), ph)
            data = None
            if ep.get("body"):
                b = _fill(ep["body"], ph)  # a string body (an SQL read) goes as text, an object as JSON
                data = (b if isinstance(b, str) else json.dumps(b)).encode()
                headers["content-type"] = "text/plain" if isinstance(b, str) else "application/json"
            if auth and tok_handle:                      # resolve in-process, never print
                try:
                    val = appcap_store.get_secret(tok_handle).decode()
                except KeyError:
                    # No session/key stored yet (an imported OpenAPI with global security, never signed in): a plain
                    # refusal, not a traceback - the caller (AI, widget, CLI) says what is missing.
                    print(f"REFUSED: no {auth} credential for '{spec.get('app')}' yet ({tok_handle}): sign in or add "
                          "its key in App API first", file=sys.stderr)
                    return 3
                t = (spec.get("auth") or {}).get("tokens", {}).get(auth, {})
                headers[t.get("header", "authorization")] = (
                    val if t.get("type") != "bearer" or val.lower().startswith("bearer") else "Bearer " + val)
            req = urllib.request.Request(url, data=data, headers=headers, method=method)
            try:
                if tls == "pinned":
                    status, body = pinned_open(req, pin, limit)
                else:
                    with urllib.request.urlopen(req, timeout=20) as r:
                        status, body = r.status, r.read(limit).decode("utf-8", "replace")
            except Exception as e:
                status, body = "error", str(e)[:200]
        preview["sent"] = True
        preview["status"] = status
        preview["duration_ms"] = int((time.time() - t0) * 1000)
    if safety == "reversible-write" and act.get("undo"):
        preview["undo"] = act["undo"]

    _audit(app, {**preview, "sent": sending, "args": _redact(args)})
    out = {"preview": preview}
    if sending and body is not None:
        out["response_sample"] = body[:4000]
        if safety == "read" and isinstance(status, int) and status < 400 and not ep.get("argv"):
            try:
                out["response"] = json.loads(body)
            except ValueError:
                pass
    print(json.dumps(out, indent=2) if a.json else json.dumps(preview, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
