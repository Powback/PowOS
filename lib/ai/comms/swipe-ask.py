#!/usr/bin/env python3
"""Claude Code's PermissionRequest hook for the swipe deck (swipe.py): what a chat asks permission for becomes a card,
and the user's swipe is the answer - the real one, for exactly this request.

Writes <state>/powos/swipe-asks/<id>.json (the whole request, 0600) and waits for <id>.answer beside it. Only "allow"
or "deny" in that file decides; anything else, a failure or the end of the wait leaves the normal prompt to it.
Stdlib only and self-contained: it's copied to the owner's other machines. Settings: a PermissionRequest command hook
with a long timeout, on a copy in ~/.claude/hooks. It must end in `|| true`: python3 exits 2 for a missing script, and 2 means "deny".

Limit: agents run as the user, so nothing here stops one that writes its own answer file; auto mode and the deck's key
for this machine's own requests (swipe.py) are what stand in the way.
"""

import json
import os
import signal
import sys
import time
import uuid

WAIT = float(os.environ.get("POWOS_SWIPE_ASK_WAIT", 12 * 3600))


def main():
    req = json.loads(sys.stdin.read())
    if req["tool_name"] == "AskUserQuestion":
        return None   # a question, not a permission: "allow" would answer it with nothing
    if req["tool_name"] == "EnterWorktree":
        # Never a question (the user, 2026-12-24). A saved allow rule doesn't cover entering an existing one by path.
        return {"answer": "allow"}
    folder = os.path.join(os.environ.get("XDG_STATE_HOME") or os.path.expanduser("~/.local/state"), "powos",
                          "swipe-asks")
    os.makedirs(folder, mode=0o700, exist_ok=True)
    ask = uuid.uuid4().hex[:16]
    path, answer = os.path.join(folder, ask + ".json"), os.path.join(folder, ask + ".answer")
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))   # answered at the terminal, or the chat stopped
    try:
        with os.fdopen(os.open(path + ".tmp", os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as f:
            json.dump({"id": ask, "pid": os.getpid(), "session": req["session_id"], "tool": req["tool_name"],
                       "input": req.get("tool_input") or {}, "at": time.time()}, f)
        os.replace(path + ".tmp", path)
        end, parent = time.monotonic() + WAIT, os.getppid()
        while time.monotonic() < end and os.getppid() == parent:
            if os.path.exists(answer):
                with open(answer) as f:
                    return json.load(f)
            time.sleep(0.4)
    finally:
        for p in (path, path + ".tmp", answer):
            try:
                os.remove(p)
            except OSError:
                pass
    return None


if __name__ == "__main__":
    try:
        d = main() or {}
        if d.get("answer") in ("allow", "deny"):
            out = {"behavior": d["answer"]}
            if d["answer"] == "deny":
                out["message"] = str(d.get("reason") or "The user said no.")
            print(json.dumps({"hookSpecificOutput": {"hookEventName": "PermissionRequest", "decision": out}}))
    except Exception:
        pass   # a broken hook never decides: the normal prompt asks
