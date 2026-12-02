#!/usr/bin/env python3
"""tools/agents/context: the context pack for a brief.

1. Shape (fixed rev, synthetic brief): every pack has the rules block, files the brief names by path, basename or
   bare script name, the where hits, the tests/verify scripts covering them, and stays under its token budget;
   `--budget` is honoured; a second run is served from the cache (same bytes).
2. Recall (real briefs, test/tier1/fixtures/context/cases.json): each case is a past agent's brief replayed as of
   origin/main when that agent started (`--rev`: tree, history and `where --before`), so the agent's own fix never
   leaks in. Expected = the files that agent edited which existed then. Fails below MIN_RECALL mean recall or over
   MAX_TOK pack size. Made with `tools/agents/context-audit.py --replay` (12-01).
Needs the repo's git history: skips in a checkout without it (the tier-1 job image copies the working tree only).
"""
import json, os, subprocess, sys

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
CTX = os.path.join(ROOT, "tools", "agents", "context")
FIX = os.path.join(ROOT, "test", "tier1", "fixtures", "context")
MIN_RECALL = 0.95  # 12-01 context-v2: 19/19 on the 5 cases (was 0.8)
MAX_TOK = 15000
SHAPE_REV = "6b1b4248"  # "Find my device: Ring + Locate on every PowOS phone"
HOP_REV = "2f272910"  # context-v2: one-hop + perf sections exist
K = "targets/android/app/app/src/main/kotlin/dev/omalauncher/"


def run(*args, inp=None):
    r = subprocess.run([sys.executable, CTX, *args], input=inp, capture_output=True, text=True, cwd=ROOT, timeout=300)
    return r.returncode, r.stdout, r.stderr


def main():
    os.chdir(ROOT)
    if subprocess.run(["git", "cat-file", "-e", SHAPE_REV + "^{commit}"], capture_output=True).returncode != 0:
        print("  SKIP test-context: no git history here (tier-1 image copies the tree only)")
        print("== Results: 0 passed, 0 failed ==")
        return 0
    passed = failed = 0

    def check(name, ok, detail=""):
        nonlocal passed, failed
        print("  %s %s%s" % ("PASS" if ok else "FAIL", name, (": " + detail) if detail and not ok else ""))
        passed += ok
        failed += not ok

    brief = ("PowOS agent. Repo ~/Projects/PowOS. `tools/agents/worktree.sh new x`. Never `git stash`.\n\n"
             "USER ASK: the Devices app should ring and locate a lost phone. Start in FindMy.kt and "
             "apps/devices/ui/lib/live.ts; the check is find-my, run it with the queue.")
    rc, pack, err = run("--rev", SHAPE_REV, "--no-cache", "-", inp=brief)
    check("exit 0", rc == 0, err[-300:])
    check("rules block", "## Rules" in pack and "land.sh" in pack)
    check("basename ref (FindMy.kt)", K + "devices/FindMy.kt" in pack)
    check("path ref (live.ts)", "apps/devices/ui/lib/live.ts" in pack)
    check("bare script name (find-my)", "tools/phone/verify/find-my.sh" in pack)
    check("boilerplate refs dropped (worktree.sh not a file hit)", "- tools/agents/worktree.sh (" not in pack)
    check("under budget", len(pack) // 4 <= MAX_TOK, "%d tok" % (len(pack) // 4))
    rc, small, _ = run("--rev", SHAPE_REV, "--no-cache", "--budget", "2000", "-", inp=brief)
    check("--budget 2000 honoured", len(small) // 4 <= 2100 and "## Rules" in small, "%d tok" % (len(small) // 4))
    run("--rev", SHAPE_REV, "-", inp=brief)
    rc, again, _ = run("--rev", SHAPE_REV, "-", inp=brief)
    rc2, again2, _ = run("--rev", SHAPE_REV, "-", inp=brief)
    check("cache: same pack twice", again == again2 and again.startswith("# Context pack"))
    rc, both, _ = run("--rev", SHAPE_REV, "--brief", "--no-cache", "-", inp=brief)
    check("--brief: brief then pack", both.startswith("PowOS agent.") and "# Context pack" in both)

    hop = ("PowOS agent. `tools/agents/worktree.sh new x`.\n\n"
           "USER ASK: make tools/agents/context faster, measure where the time goes.")
    rc, pack, err = run("--rev", HOP_REV, "--no-cache", "-", inp=hop)
    check("extension-less path (tools/agents/context)", "- tools/agents/context (" in pack, err[-300:])
    check("one hop: script it runs (tools/agents/where)", "tools/agents/where  (names context" in pack)
    check("one hop: bin/powos dispatch (powos-agents-cli)", "lib/ai/agents/powos-agents-cli" in pack)
    check("perf brief -> perf tools", "## perf" in pack and "tools/phone/cdp.sh idle" in pack)
    check("co-change counts (--full-diff)", "## together" in pack)
    quoted = ("PowOS agent. `tools/agents/worktree.sh new x`.\n\nUSER ASK: the control center's fps tile shows 60 fps; "
              "pack was 3.5-7 s. Settings > style > glass gets a frosted option.")
    rc, pack, err = run("--rev", HOP_REV, "--no-cache", "-", inp=quoted)
    check("numbers quoted, no ask to measure -> no perf section", "## perf" not in pack, err[-300:])
    check("UI words -> their code (control center)", "- shell/ui/control.tsx" in pack and "UI 'control center'" in pack)
    check("UI words -> their code (style glass)", "UI 'style glass'" in pack)
    check("no check in the brief -> no queue recipe", "## queue a check" not in pack)
    # 12-02: 'queue help/verify' was 17 pre-edit calls / 20k tok over 10 check-fixing agents - a check brief gets the
    # recipe (phone lane, --try-emu, --close, the result) and its script's header (the # lanes: line).
    chk = ("PowOS agent. `tools/agents/worktree.sh new x`.\n\nUSER ASK: window-max.sh calc fails on the emulator; "
           "fix the check and queue it again.")
    rc, pack, err = run("--rev", HOP_REV, "--no-cache", "-", inp=chk)
    rec = pack.split("## queue a check", 1)[-1].split("\n## ", 1)[0] if "## queue a check" in pack else ""
    check("check brief -> queue recipe", "--try-emu" in rec and "--close" in rec and "queue.sh wait" in rec, err[-300:])
    check("check brief -> its script's # lanes: header", "window-max.sh header:" in rec and "# lanes:" in rec)
    check("queue recipe <= 8 lines before the headers", len(rec.split(" header:")[0].strip().split("\n")) <= 9)

    cases = json.load(open(os.path.join(FIX, "cases.json")))
    recalls = []
    for c in cases:
        b = open(os.path.join(FIX, c["brief"])).read()
        rc, pack, err = run("--rev", c["rev"], "-", inp=b)
        got = [f for f in c["expect"] if f in pack]
        r = len(got) / len(c["expect"])
        recalls.append(r)
        tok = len(pack) // 4
        print("  %-14s recall %d/%d  %5d tok  missing: %s" % (c["name"], len(got), len(c["expect"]), tok,
                                                            ", ".join(f for f in c["expect"] if f not in got) or "-"))
        check("%s under %d tok" % (c["name"], MAX_TOK), rc == 0 and tok <= MAX_TOK, "%d tok rc %d" % (tok, rc))
    mean = sum(recalls) / max(1, len(recalls))
    check("mean recall >= %.0f%%" % (MIN_RECALL * 100), mean >= MIN_RECALL, "%.0f%%" % (mean * 100))
    print("== Results: %d passed, %d failed ==" % (passed, failed))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
