#!/usr/bin/env python3
"""powos progress item seed (lib/apps/powos-progress-cli): the repo's checklist seed (apps/powos-progress/checklist.json)
is valid for the module's item_put, adds only the items the app lacks (the manager's edits stand), and off the phone
sends the rows themselves (the phone has no repo) through the dev channel."""
import importlib.machinery
import importlib.util
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.normpath(os.path.join(HERE, "../.."))
loader = importlib.machinery.SourceFileLoader("pc", os.path.join(REPO, "lib/apps/powos-progress-cli"))
spec = importlib.util.spec_from_loader("pc", loader)
pc = importlib.util.module_from_spec(spec)
loader.exec_module(pc)

fails = 0


def ok(name, cond):
    global fails
    print(f"  {'ok  ' if cond else 'FAIL'} - {name}")
    fails += not cond


rows = pc.seed_rows(os.path.join(REPO, pc.SEED))
ok("the seed has items", len(rows) >= 10)
ok("ids unique", len({r["id"] for r in rows}) == len(rows))
ok("ids are slugs (the module's rule)", all(re.fullmatch(r"[A-Za-z0-9_-]{1,200}", r["id"]) for r in rows))
ok("texts within the module's 200", all(len(r[k]) <= 200 for r in rows for k in ("area", "capability", "tasks", "note")))
ok("states valid", all(r["state"] in pc.STATES for r in rows))

puts = []
pc.call = lambda reducer, arg: puts.append((reducer, json.loads(arg)["id"]))
keep = rows[0]["id"]
pc.items = lambda: {keep: {"id": keep, "state": "broken"}}
pc.seed({})
ok("only missing items are put", [p[1] for p in puts] == [r["id"] for r in rows[1:]])
ok("an existing item is never rewritten", keep not in [p[1] for p in puts])


def down():
    raise pc.Down("no stdb here")


sent = []
pc.items = down
pc.remote_or_die = lambda argv: (sent.append(argv), sys.exit(0))
try:
    pc.seed({})
except SystemExit:
    pass
ok("off the phone: the rows go over the dev channel", sent and sent[0][:3] == ["item", "seed", "--data-z"])
puts.clear()
pc.items = lambda: {}
pc.seed({"data_z": sent[0][3]})
ok("the phone's half puts them all", len(puts) == len(rows))
print(f"Results: {fails} failed")
sys.exit(1 if fails else 0)
