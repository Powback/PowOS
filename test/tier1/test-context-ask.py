#!/usr/bin/env python3
"""tools/agents/context --task: the pack carries the user's ask verbatim and the report's images as local paths.

12-02: the drawer-order agent fixed the wrong thing - its pack had neither the user's words ("should be sorted like
in unfolded") nor the report's screenshot (only on the phone). A fake board (task row with an `images` column, a
user_ask linked to it whose text carries the AI overlay's screen dump and a screenshot path), a fake inbox mail, and a
fake phone (POWOS_CONTEXT_IMAGE_CMD serving a JPEG from a temp dir) check that:
  - the ask section quotes the user's words, not the screen dump;
  - the inbox mail naming the task is quoted;
  - each phone image lands in the image cache dir and the pack lists its local path; a second build reuses it
    without asking the phone again; a non-image reply (phone error text) is not cached;
  - the user's words reach the brief (they drive the file search);
  - a task without a linked ask says so.
No git, adb or phone needed: the module is loaded and board_task() called directly.
"""
import importlib.machinery, importlib.util, json, os, stat, sys, tempfile

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
CTX = os.path.join(ROOT, "tools", "agents", "context")
JPEG = b"\xff\xd8\xff\xe0\x00\x10JFIF\x00fake-screenshot"
TASK = "fake-drawer-order"
SHOT = "/run/powos-app/powos-ai-shared/screen-1700000000001.jpg"
SHOT2 = "/run/powos-app/powos-ai-shared/screen-1700000000002.jpg"
BROKEN = "/run/powos-app/powos-ai-shared/screen-broken.jpg"


def main():
    tmp = tempfile.mkdtemp(prefix="ctx-ask-")
    phone = os.path.join(tmp, "phone")  # fake phone fs: /data/powos/root/... under it
    os.makedirs(phone + "/data/powos/root/run/powos-app/powos-ai-shared")
    for p in (SHOT, SHOT2):
        open(phone + "/data/powos/root" + p, "wb").write(JPEG)
    open(phone + "/data/powos/root" + BROKEN, "wb").write(b"su: permission denied\n")
    log = os.path.join(tmp, "pulls.log")
    fetch = os.path.join(tmp, "fetch.sh")
    open(fetch, "w").write(f'#!/bin/sh\necho "$1" >> {log}\nexec cat "{phone}$1"\n')
    ask_text = ("should be sorted like in unfolded\n\n[What's on my screen right now - the app under this overlay, not "
                f"PowOS AI itself:]\n(image of the whole screen: {SHOT2} - read it to see the screen)\n"
                "[under the PowOS AI overlay: the PowOS home screen]\n        PowOS Shell\n                SCREEN-DUMP-NOISE")
    board = {
        "task": [{"id": TASK, "title": "Folded drawer: same order as unfolded", "status": "working", "owner": "",
                  "note": "reopened", "step": "", "commits": "", "images": json.dumps([SHOT, BROKEN])},
                 {"id": "no-ask-task", "title": "Self-made cleanup", "status": "todo", "images": ""}],
        "ask": [{"id": "ask-1", "at": 1, "text": ask_text, "by": "manager", "task": TASK, "none": ""},
                {"id": "ask-2", "at": 2, "text": "unrelated ask", "by": "manager", "task": "other", "none": ""}],
    }
    bfile = os.path.join(tmp, "board.json")
    json.dump(board, open(bfile, "w"))
    powos = os.path.join(tmp, "powos")
    open(powos, "w").write(f"""#!/usr/bin/env python3
import json, sys
b = json.load(open({bfile!r}))
a = sys.argv[1:]
if a[:3] == ['agents', 'task', 'list']:
    i = a.index('--id') + 1
    print(json.dumps([t for t in b['task'] if t['id'] == a[i]]))
elif a[:3] == ['agents', 'ask', 'list']:
    print(json.dumps(b['ask']))
else:
    print('[]')
""")
    inbox = os.path.join(tmp, "inbox.jsonl")
    with open(inbox, "w") as f:
        f.write(json.dumps({"from": "manager", "time": "2026-12-02T08:00:00",
                            "body": f"Please hand board task {TASK} to the drawer agent. The user: \"sorted like unfolded\""}) + "\n")
        f.write("not json\n")
        f.write(json.dumps({"from": "manager", "time": "2026-12-02T08:01:00", "body": "about something else"}) + "\n")
    for p in (fetch, powos):
        os.chmod(p, os.stat(p).st_mode | stat.S_IXUSR)
    imgdir = os.path.join(tmp, "images")
    os.environ.update(POWOS_CONTEXT_POWOS=powos, POWOS_CONTEXT_IMAGE_CMD=fetch, POWOS_CONTEXT_INBOX=inbox,
                      POWOS_CONTEXT_IMAGE_DIR=imgdir, POWOS_CONTEXT_BOARD_TTL="0")

    loader = importlib.machinery.SourceFileLoader("ctxmod", CTX)
    spec = importlib.util.spec_from_loader("ctxmod", loader)
    m = importlib.util.module_from_spec(spec)
    loader.exec_module(m)
    m.CACHE_DIR = os.path.join(tmp, "cache")

    passed = failed = 0

    def check(name, ok, detail=""):
        nonlocal passed, failed
        print("  %s %s%s" % ("PASS" if ok else "FAIL", name, (": " + detail[-400:]) if detail and not ok else ""))
        passed += ok
        failed += not ok

    ttext, tbrief, atext = m.board_task(TASK)
    local = os.path.join(imgdir, TASK, os.path.basename(SHOT))
    local2 = os.path.join(imgdir, TASK, os.path.basename(SHOT2))
    check("task row found", TASK in ttext, ttext)
    check("ask quoted verbatim", "> should be sorted like in unfolded" in atext, atext)
    check("screen dump left out", "SCREEN-DUMP-NOISE" not in atext, atext)
    check("what was under the overlay kept", "under the PowOS AI overlay: the PowOS home screen" in atext, atext)
    check("other task's ask not included", "unrelated ask" not in atext, atext)
    check("inbox mail naming the task quoted", "hand board task " + TASK in atext and "something else" not in atext, atext)
    check("task image pulled to the cache", os.path.isfile(local) and open(local, "rb").read() == JPEG)
    check("ask text's image pulled too", os.path.isfile(local2))
    check("pack lists local image paths", local in atext and local2 in atext, atext)
    check("phone error text not cached as an image", not os.path.exists(os.path.join(imgdir, TASK, "screen-broken.jpg"))
          and "not pulled" in atext, atext)
    check("user's words reach the brief", tbrief.startswith("should be sorted like in unfolded"), tbrief)
    check("nothing written on the phone side", sorted(os.listdir(phone + "/data/powos/root/run/powos-app/powos-ai-shared"))
          == sorted(os.path.basename(p) for p in (SHOT, SHOT2, BROKEN)))

    n = len(open(log).read().split())
    m._BOARD.clear()
    _, _, again = m.board_task(TASK)
    pulls = open(log).read().split()
    check("second build reuses cached images", local in again and pulls.count("/data/powos/root" + SHOT) == 1,
          "pulls: %s (first run %d)" % (pulls, n))

    _, _, none = m.board_task("no-ask-task")
    check("task without an ask says so", "no user ask is linked" in none, none)
    check("unsafe path not fetched", m.phone_image(TASK, "/run/x'; rm -rf /;'.jpg") == "")

    print("== Results: %d passed, %d failed ==" % (passed, failed))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
