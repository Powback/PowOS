#!/usr/bin/env python3
"""quality.py: how good the on-device checks are - per check script, from the verify queue's own records + git.

  quality.py [--days N] [--queue DIR] [--repo DIR] [--top K] [--md] [--fails]

WHY (user 12-01: "the on device tests really suck" -> "debug and fix the testing properly"): ~10 of ~12 triaged
FAILs that day were the check's bug, not the product's (grep -q SIGPIPE, su -c quoting, a wrong command name, a
notification posted as root, JSON args shape, ...). Nobody could say which checks lie most often. This recomputes
it from what the queue already keeps, so the monitoring round can track it (docs/research/check-quality.md).

Sources (read only):
  <queue>/done/<job>.job     cmd=(...) names the script (its first *.sh/*.py word), task=, dev=
  <queue>/done/<job>.log     the runner's verdict is the log's last "PASS|FAIL ...|SKIP ...|INVALID ...:" line
                             (queue.sh: echo "$r: $(tail -1 "$log")"); the log's mtime = when it ended
  <queue>/done/<job>.log.tries  one "=== try N ended rc 3" per not-judged try (user touched / precondition / early)
  <queue>/runner.log         "HH:MM:SS run <job>:" .. "HH:MM:SS <job>: VERDICT" -> duration of the judged try
  git log of --repo          commits in the 48 h after a FAIL (cut at the script's next PASS) classify it

A FAIL (incl. "FAIL timeout" / "FAIL precondition") is classed, first match wins:
  env      the log says the phone could not run it: offline/unauthorized adb, asleep/locked/screen off, the user's
           touch, battery, no CDP answer, a missing test app (queue.sh's ENV: line and friends)
  check    the check's own code died (rc 126/127, or a bash/Python error from its own file - check_died), or
           a follow-up commit changed the check itself (tools/phone/verify/<script>), or changed the shared check
           code (base.sh, *-lib.sh, adb.sh, cdp.*, su-quote.sh, queue.sh, preflight.sh, shell-pitfalls) and names
           the script, and no product commit naming it came first
  product  a follow-up commit outside tools/ test/ docs/ names the script (or two of the job's task words), or
           changed the script together with product code (unless its subject is "<script> check:"/"verify <script>")
           ... or, with no commit deciding it, its verdict is a structured "RESULT <check>: FAIL <step>"
  flaky    it PASSed again within 48 h with no commit naming it in between (the check lied once, or a race)
  open     nothing changed and it never passed again in 48 h (still failing, or never re-run)
false-fail rate = (check + env) / FAILs: a FAIL that said nothing about the product.

Output: one table row per script, worst first (by false FAILs, then FAILs); --md writes markdown; --fails lists
every FAIL with its class and reason.
"""
import os
import re
import statistics
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
VERDICT = re.compile(r"^(PASS|FAIL timeout|FAIL precondition|FAIL rc=\d+|FAIL|SKIP[^:]*|INVALID[^:]*): ?(.*)$")
RUN = re.compile(r"^(\d\d):(\d\d):(\d\d) run (\S+): ")
END = re.compile(r"^(\d\d):(\d\d):(\d\d) (\S+): (PASS|FAIL|SKIP|INVALID)")
ENV = re.compile(
    r"(?m)^ENV: .*|phone offline|adb: device unauthorized|device offline|no devices/emulators|screen is (?:off|locked)"
    r"|shot: refused - the screen is \S+|cdp: no answer within \d+ s|user active \d+ s ago|touched by the user"
    r"|SKIP phone in use|ERR app absent")
# The check's own code died (12-01 tightening, was any "No such file"/"command not found"/... anywhere in the log,
# which read bf-lib's /proc/<pid>/cmdline race and a grep of a vanished temp file as 'the check died' and turned 8
# real bf-coldstart frame-* FAILs into "check"; e44de58f): only
#   - the runner could not exec it: the verdict is "FAIL rc=126|127" (not pushed to origin / no exec bit), or
#   - bash reports "<path>: line N: ... unbound variable|syntax error|command not found|bad substitution" from a
#     check file (below), or
#   - a Python error whose frames ("File X, line N") are in a check file or inline python3 -c/heredoc code,
# and never when the verdict names a product step ("RESULT <check>: FAIL <step>", "FAIL step: ...") - noise beside a
# product verdict leaves it to the commits.
SHELL_DIED = re.compile(r"^(?P<path>[^\s:]+): line \d+: (?:.*: )?(?P<what>unbound variable|syntax error.*|command not found"
                        r"|bad substitution)$", re.M)
PY_FRAME = re.compile(r'^\s*File "(?P<path>[^"]+)", line \d+', re.M)
PY_ERR = re.compile(r"^(?:\w+\.)*\w*(?:Error|Exception)\b.*$", re.M)
RESULT_STEP = re.compile(r"RESULT [\w.-]+: FAIL (?P<step>[a-z][\w-]*)")
PRODUCT_STEP = re.compile(RESULT_STEP.pattern + r"|FAIL step: ")
SHARED = re.compile(r"^tools/phone/(?:verify/(?:base|[a-z0-9-]*-lib|queue|preflight|su-quote)\.sh|adb\.sh|cdp\.(?:sh|ts)"
                    r"|su-quote\.sh|idle\.sh|shot\.sh)$|^tools/agents/shell-pitfalls\.py$")
NOT_PRODUCT = re.compile(r"^(?:tools/|test/|docs/|\.claude/|\.github/)")
WINDOW = 48 * 3600


def script_key(cmd):
    """The check a command runs: its first *.sh / *.py word's basename (queue-util.py's rule)."""
    for w in cmd.replace('"', " ").replace("'", " ").replace("(", " ").replace(")", " ").split():
        if w.endswith((".sh", ".py")):
            return w.rsplit("/", 1)[-1]
    return ""


def kv(path):
    out = {}
    try:
        for ln in open(path, encoding="utf-8", errors="replace"):
            k, _, v = ln.rstrip("\n").partition("=")
            out[k] = v
    except OSError:
        pass
    return out


def verdict_of(path):
    """(kind, line) from the log's last runner verdict; kind pass|fail|timeout|precond|skip|invalid|none."""
    try:
        lines = open(path, encoding="utf-8", errors="replace").read().splitlines()
    except OSError:
        return "none", "", ""
    for ln in reversed(lines):
        m = VERDICT.match(ln)
        if not m:
            continue
        v = m.group(1)
        kind = ("pass" if v == "PASS" else "timeout" if v == "FAIL timeout" else "precond" if v == "FAIL precondition"
                else "fail" if v.startswith("FAIL") else "skip" if v.startswith("SKIP") else "invalid")
        return kind, ln, "\n".join(lines)
    return "none", "", "\n".join(lines)


def durations(runner_log, jobs):
    """{job: seconds of its last judged try} from runner.log (clock times only: a day wrap is mod 86400)."""
    start, dur = {}, {}
    try:
        f = open(runner_log, encoding="utf-8", errors="replace")
    except OSError:
        return dur
    for ln in f:
        m = RUN.match(ln)
        if m and m.group(4) in jobs:
            start[m.group(4)] = int(m.group(1)) * 3600 + int(m.group(2)) * 60 + int(m.group(3))
            continue
        m = END.match(ln)
        if m and m.group(4) in start:
            t = int(m.group(1)) * 3600 + int(m.group(2)) * 60 + int(m.group(3))
            dur[m.group(4)] = (t - start[m.group(4)]) % 86400
    return dur


def commits(repo, since):
    """[(epoch, subject+body, [paths])] oldest first."""
    try:
        out = subprocess.run(["git", "-C", repo, "log", f"--since=@{since}", "--reverse", "--name-only",
                              "--format=%x01%ct%x02%B%x03"], capture_output=True, text=True, check=True).stdout
    except (OSError, subprocess.CalledProcessError):
        return []
    res = []
    for rec in out.split("\x01")[1:]:
        head, _, rest = rec.partition("\x02")
        body, _, files = rest.partition("\x03")
        res.append((int(head), body, [p for p in files.split("\n") if p.strip()]))
    return res


def own_code(path, script):
    """True when path is check code: the job's script, a file of tools/phone/verify/ (also as the /var/tmp/powos-<x>
    copy checks push to the phone), or inline python (<string>/<stdin>, what python3 -c and heredocs report)."""
    if path in ("<string>", "<stdin>"):
        return True
    base = path.rsplit("/", 1)[-1]
    if base == script or "tools/phone/verify/" in path:
        return True
    return path.startswith("/var/tmp/powos-") and os.path.exists(os.path.join(HERE, base[len("powos-"):]))


def check_died(job):
    """'' or what showed the check's own code died (see SHELL_DIED above)."""
    line, text, script = job["line"], job["text"], job["script"]
    if PRODUCT_STEP.search(line):
        return ""
    m = re.match(r"FAIL rc=(126|127)\b", line)
    if m:
        return f"rc {m.group(1)}: " + line[len(m.group(0)):].strip(": ")[:60]
    for m in SHELL_DIED.finditer(text):
        if own_code(m.group("path"), script):
            return f"{m.group('path').rsplit('/', 1)[-1]}: {m.group('what')}"[:80]
    frames = [m for m in PY_FRAME.finditer(text) if own_code(m.group("path"), script)]
    if frames:
        e = PY_ERR.search(text, frames[-1].end())
        if e:
            return f"{frames[-1].group('path').rsplit('/', 1)[-1]}: {e.group(0)}"[:80]
    return ""


def classify(job, runs_of, cms):
    """(class, reason) of one FAIL job."""
    m = ENV.search(job["text"])
    if m:
        return "env", m.group(0)[:80]
    died = check_died(job)
    if died:
        return "check", "the check's own code died: " + died
    s = job["script"]
    stem = s.rsplit(".", 1)[0]
    words = [w for w in re.split(r"[^a-z0-9]+", job["task"].lower()) if len(w) > 4][:4]
    nxt = min((r["end"] for r in runs_of[s] if r["kind"] == "pass" and r["end"] > job["end"]), default=None)
    stop = min(job["end"] + WINDOW, nxt + 600 if nxt else job["end"] + WINDOW)
    named = re.compile(r"(?<![a-z0-9-])" + re.escape(stem) + r"(?![a-z0-9])")
    for t, body, paths in cms:
        if t <= job["end"] or t > stop:
            continue
        own = any(p.endswith("/verify/" + s) or p == "tools/phone/" + s for p in paths)
        says = bool(named.search(body))
        prod = [p for p in paths if not NOT_PRODUCT.match(p)]
        if (own or (says and any(SHARED.match(p) for p in paths))) and not prod:
            return "check", body.split("\n", 1)[0][:90]
        subj = body.split("\n", 1)[0]
        if own and prod:
            # both changed: a subject that is about the check ("automations check: ...", "verify x: ...") is a check
            # fix with a comment/helper beside it; anything else fixed the product and adjusted its check
            if re.search(r"\b(?:check|verify|e2e)\b", subj[:60], re.I) and named.search(subj):
                return "check", subj[:90]
            return "product", subj[:90]
        if prod and (says or (words and sum(w in body.lower() for w in words) >= 2)):
            return "product", body.split("\n", 1)[0][:90]
    m = RESULT_STEP.search(job["line"])
    if m:
        # a structured "RESULT <check>: FAIL <step>" verdict is the check's claim about that product step (frame-cold:
        # the game never drew); with no check fix after it, a later PASS makes it an intermittent product fault, not
        # a check that lied (12-01: bf-coldstart's frame-* FAILs were real)
        return "product", f"verdict names product step {m.group('step')}; no check change followed"
    if nxt and nxt <= job["end"] + WINDOW:
        return "flaky", "passed again with no relevant change"
    return "open", job["line"][:90]


def main(argv):
    days, q, repo, top, md, fails = 14, os.path.expanduser("~/.cache/powos-verify-queue"), None, 10, False, False
    i = 0
    while i < len(argv):
        a = argv[i]
        if a in ("--days", "--queue", "--repo", "--top"):
            v = argv[i + 1]
            if a == "--days":
                days = float(v)
            elif a == "--queue":
                q = v
            elif a == "--repo":
                repo = v
            else:
                top = int(v)
            i += 2
            continue
        if a == "--md":
            md = True
        elif a == "--fails":
            fails = True
        else:
            print(__doc__.strip()); return 2
        i += 1
    repo = repo or os.path.abspath(os.path.join(HERE, "../../.."))
    now = time.time()
    since = now - days * 86400
    d = os.path.join(q, "done")
    jobs = []
    for n in os.listdir(d) if os.path.isdir(d) else []:
        if not n.endswith(".log"):
            continue
        p = os.path.join(d, n)
        end = os.path.getmtime(p)
        if end < since:
            continue
        name = n[:-4]
        j = kv(os.path.join(d, name + ".job"))
        s = script_key(j.get("cmd", "")) or (j.get("name", "") + ".sh" if j.get("name") else "")
        if not s:
            continue
        kind, line, text = verdict_of(p)
        try:
            tries = open(p + ".tries", encoding="utf-8", errors="replace").read().count("ended rc 3")
        except OSError:
            tries = 0
        jobs.append({"job": name, "script": s, "task": j.get("task", ""), "end": end, "kind": kind, "line": line,
                     "text": text, "tries": tries})
    dur = durations(os.path.join(q, "runner.log"), {j["job"] for j in jobs})
    runs_of = {}
    for j in jobs:
        j["dur"] = dur.get(j["job"])
        runs_of.setdefault(j["script"], []).append(j)
    cms = commits(repo, int(since))
    for j in jobs:
        if j["kind"] in ("fail", "timeout", "precond"):
            j["cls"], j["why"] = classify(j, runs_of, cms)
    rows = []
    for s, rs in runs_of.items():
        c = {k: sum(r["kind"] == k for r in rs) for k in ("pass", "fail", "timeout", "precond", "skip", "invalid", "none")}
        nf = c["fail"] + c["timeout"] + c["precond"]
        cl = {k: sum(r.get("cls") == k for r in rs) for k in ("check", "env", "product", "flaky", "open")}
        false = cl["check"] + cl["env"] + cl["flaky"]
        ds = [r["dur"] for r in rs if r["dur"] is not None and r["kind"] in ("pass", "fail", "timeout")]
        rows.append({"script": s, "runs": len(rs), **c, "fails": nf, **cl, "false": false,
                     "false_rate": false / nf if nf else 0.0, "skip_rate": (c["skip"] + c["invalid"]) / len(rs),
                     "notjudged": sum(r["tries"] for r in rs), "p50": statistics.median(ds) if ds else None})
    rows.sort(key=lambda r: (-r["false"], -r["fails"], -r["skip"], r["script"]))
    tot = {k: sum(r[k] for r in rows) for k in ("runs", "pass", "fail", "timeout", "precond", "skip", "invalid",
                                                 "none", "fails", "check", "env", "product", "flaky", "open",
                                                 "notjudged")}
    head = (f"{days:g} days, {len(rows)} scripts, {tot['runs']} judged runs: {tot['pass']} PASS, {tot['fails']} FAIL "
            f"({tot['timeout']} timeout, {tot['precond']} precondition), {tot['skip'] + tot['invalid']} SKIP/INVALID, "
            f"{tot['notjudged']} not-judged tries (rc 3), {tot['none']} no verdict. FAILs: {tot['check']} check bug, "
            f"{tot['env']} environment, {tot['flaky']} flaky (passed again, nothing changed), {tot['product']} product, "
            f"{tot['open']} open. False-fail rate {(tot['check'] + tot['env'] + tot['flaky']) / max(1, tot['fails']):.0%}.")
    cols = ("script", "runs", "pass", "fails", "timeout", "skip", "notjudged", "check", "env", "flaky", "product",
            "open", "false%", "skip%", "p50 s")

    def cells(r):
        return (r["script"], r["runs"], r["pass"], r["fails"], r["timeout"], r["skip"] + r["invalid"], r["notjudged"],
                r["check"], r["env"], r["flaky"], r["product"], r["open"],
                f"{r['false_rate']:.0%}" if r["fails"] else "-", f"{r['skip_rate']:.0%}",
                f"{r['p50']:.0f}" if r["p50"] is not None else "-")
    if md:
        print(head + "\n")
        print("| " + " | ".join(cols) + " |")
        print("|" + "---|" * len(cols))
        for r in rows:
            print("| " + " | ".join(str(x) for x in cells(r)) + " |")
    else:
        print(head)
        print("  ".join(f"{c:>7}" if k else f"{c:<28}" for k, c in enumerate(cols)))
        for r in rows[:top] if top else rows:
            print("  ".join(f"{str(x):>7}" if k else f"{str(x):<28}" for k, x in enumerate(cells(r))))
    if fails:
        print()
        for j in sorted((j for j in jobs if "cls" in j), key=lambda j: j["end"]):
            print(f"{time.strftime('%m-%d %H:%M', time.localtime(j['end']))}  {j['cls']:<7} {j['script']:<26} "
                  f"{j['why'][:70]}  | {j['line'][:80]}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
