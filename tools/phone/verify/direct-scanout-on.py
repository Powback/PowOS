#!/usr/bin/env python3
"""direct-scanout-on.py <check> [args...] - the body of direct-scanout-on.sh, on lib/powcheck.py.
Runs a tools/phone/verify check with window-task direct scanout ON (docs/research/window-task-direct-scanout.md step 5):
`setprop debug.powos.direct_scanout 1` before (confirmed by reading it back), its previous value back on ANY exit (a
powcheck cleanup: verdict, crash, TERM). The app reads the property at each window-task connect, so it only counts for
a game window that connects AFTER the setprop: the check the wrapper runs must start the game itself (bf-quiet/
bf-pacing/bf-checker cold-start Broforce). A game already running at the start is not closed and not judged.
Evidence (KWin's session log from the start on, the app's logcat): the window tasks that went live, the consumer's
"direct scanout offered/refused", the sum of "direct-eligible E/F .. direct sent S" over the "draw:" lines.
The LAST line is the verdict and names the wrapped check's own result line (until 12-01 it was "debug.powos.
direct_scanout back to '0'", so 7/7 FAILs on 11-05 read as one flaky thing; they were: the APK of 17:35 never offered
(x3), the wrapped bf-quiet/bf-pacing FAILing on their own while frames DID go direct (x3), KWin sending none of the
offered task's frames (x1)).
Exit: 0 PASS, 1 FAIL, 3 not judged (the game already running / the user playing / no game task connected with the
prop on / a touch / over budget), 5 ENV; a wrapped check's FAIL stays a FAIL (its line is quoted)."""
import os
import re
import subprocess
import sys
import threading
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "lib"))
from powcheck import Check  # noqa: E402

PROP = "debug.powos.direct_scanout"
KLOG = "/data/powos/root/run/powos-app/hyprland.log"
GAME_RE = r"Broforce_beta\.exe|reaper SteamLaunch AppId="
VERDICT_RE = re.compile(r"^(PASS|FAIL|RESULT|STOP|SKIP|INVALID|ENV)\b")


# --- the decisions (pure: test/tier1/test-direct-scanout-on.py runs them without a phone) ---------------------------
def game_pids(ps_out):
    """`ps -A -o PID,ARGS` -> pids of a running Proton/Steam game launch (its exe or its reaper)."""
    out = []
    for ln in ps_out.splitlines():
        m = re.match(r"\s*(\d+)\s+(.*)", ln)
        if m and re.search(GAME_RE, m.group(2)):
            out.append(int(m.group(1)))
    return out


def kwin_evidence(klog):
    """KWin's log lines since the start -> {live: [task ids], offered: [..], refused: [..], eligible, frames, sent}."""
    ev = {"live": [], "offered": [], "refused": [], "eligible": 0, "frames": 0, "sent": 0}
    for ln in klog.splitlines():
        m = re.search(r"window task (\d+) live", ln)
        if m:
            ev["live"].append(int(m.group(1)))
        m = re.search(r"window task (\d+) direct scanout (offered|refused)", ln)
        if m:
            ev[m.group(2)].append(int(m.group(1)))
        m = re.search(r"window task \d+ draw:.*direct-eligible (\d+)/(\d+).*direct sent (\d+)", ln)
        if m:
            ev["eligible"] += int(m.group(1))
            ev["frames"] += int(m.group(2))
            ev["sent"] += int(m.group(3))
    return ev


def last_verdict(lines):
    """The wrapped check's own result line (its last PASS/FAIL/RESULT/... line), or ''."""
    for ln in reversed(lines):
        if VERDICT_RE.match(ln.strip()):
            return ln.strip()
    return ""


def decide(rc, ev, inner_line, running_before=False, app_offers=0):
    """-> (kind, line). kind: pass / fail / notnow. rc = the wrapped check's exit code."""
    d = f"direct {ev['sent']}/{ev['frames']} frames sent direct (eligible {ev['eligible']}); offered by task(s) " \
        f"{sorted(set(ev['offered'])) or '-'}, live task(s) {sorted(set(ev['live'])) or '-'}"
    inner = f"; {inner_line}" if inner_line else ""
    if running_before:
        return "notnow", f"STOP: a game was running before the prop went on (its task connected composited) - " \
                         f"not closed, not judged; {d}"
    if rc == 3:
        return "notnow", f"STOP: the wrapped check was not judged (rc 3){inner}; {d}"
    if rc == 5:
        return "env", f"ENV: the wrapped check could not run (rc 5){inner}"
    if ev["sent"] > 0:
        if rc == 0:
            return "pass", f"PASS: {d}{inner}"
        return "fail", f"FAIL: the wrapped check failed with frames going direct (rc {rc}){inner}; {d}"
    # Nothing went direct: say which link broke.
    if not ev["live"] and not ev["offered"]:
        why = f"the wrapped check failed (rc {rc}){inner}" if rc else "the wrapped check passed"
        return "notnow", f"STOP: no game window task connected with the prop on ({why}) - the A/B measured nothing; {d}"
    if not ev["offered"]:
        late = f" (the app offered {app_offers}x, but KWin never logged it)" if app_offers else ""
        return "fail", f"FAIL: a game window task connected with the prop on but the consumer never offered direct " \
                       f"scanout{late} (an APK without direct_scanout.c?){inner}; {d}"
    if ev["frames"] and ev["eligible"] == 0:
        return "fail", f"FAIL: offered, but every frame had a direct blocker (eligible 0/{ev['frames']}){inner}; {d}"
    return "fail", f"FAIL: offered and {ev['eligible']} frames eligible, but KWin sent none direct (kwin < 3.66?)" \
                   f"{inner}; {d}"


# --- the run -------------------------------------------------------------------------------------------------------
def resolve(chk):
    if chk.startswith("/"):
        return chk
    if "/" in chk:
        return os.path.normpath(os.path.join(HERE, "../../..", chk))
    return os.path.join(HERE, chk)


def main(argv):
    if not argv:
        print("usage: direct-scanout-on.sh <check> [args...]")
        return 2
    chk, args = resolve(argv[0]), argv[1:]
    if not os.access(chk, os.X_OK):
        print(f"ENV: no check {chk}")
        return 5
    qb = float(os.environ.get("QUEUE_BUDGET_S") or 0)
    c = Check("direct-scanout-on", budget_s=(qb - 20) if qb > 60 else None)
    p = c.phone
    c.step("before")
    prev = p.shell(["getprop", PROP]).out.strip()
    pids = game_pids(p.root("ps -A -o PID,ARGS").out)
    if pids:
        i, _ = p.idle()
        who = "the user is playing it" if i is not None and i < 300 else "left by the user or an earlier check"
        kind, line = decide(0, kwin_evidence(""), "", running_before=True)
        c._end(kind, f"{line} (game pid(s) {pids[:4]}, {who})")

    c.step("prop on")
    k0 = p.root(f"wc -l < {KLOG}").out.strip()
    k0 = int(k0) if k0.isdigit() else 0
    mark = p.log_mark()
    def prop_back():  # logged by the caller before the verdict: the verdict stays the last line
        p.shell(["setprop", PROP, prev or "0"])
        return p.shell(["getprop", PROP]).out.strip()
    c.cleanup(lambda: prop_back() and None, "prop back")
    p.shell(["setprop", PROP, "1"])
    if not p.wait(lambda: p.shell(["getprop", PROP]).out.strip() == "1", 10, 0.5):
        c.env(f"setprop {PROP} 1 didn't stick")
    c.log(f"direct scanout ON (was '{prev}'), running {os.path.basename(chk)} {' '.join(args)}")

    # The game's window task connecting after the setprop: watched while the check runs (state, not a sleep).
    seen = {"live": None, "offered": None}
    done = threading.Event()

    def watch():
        while not done.wait(5):
            try:
                ev = kwin_evidence(p.root(f"tail -n +{k0 + 1} {KLOG}", timeout=20).out)
            except Exception:  # the budget's end or adb gone: the verdict reads the log once more after
                return
            for k in ("live", "offered"):
                if ev[k] and seen[k] is None:
                    seen[k] = time.strftime("%H:%M:%S")
                    c.log(f"watch: window task {ev[k][0]} {k} at {seen[k]}")
    threading.Thread(target=watch, daemon=True).start()

    c.step(f"running {os.path.basename(chk)}")
    lines = []
    proc = subprocess.Popen([chk, *args], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, errors="replace")
    c.cleanup(lambda: proc.terminate() if proc.poll() is None else None, "wrapped check")
    for ln in proc.stdout:
        ln = ln.rstrip("\n")
        lines.append(ln)
        print(ln, flush=True)
    rc = proc.wait()
    done.set()

    c.step("evidence")
    c.log(f"{PROP} back to '{prop_back()}'")
    klog = p.root(f"tail -n +{k0 + 1} {KLOG}").out
    ev = kwin_evidence(klog)
    for ln in [x for x in klog.splitlines() if re.search(r"direct scanout (offered|refused)", x)][-5:]:
        c.log(f"kwin {ln}")
    app = [x for x in p.shell(["logcat", "-d", "-T", mark]).out.splitlines() if re.search(r"direct: |direct scanout", x)]
    for ln in app[-8:]:
        c.log(f"app {ln}")
    kind, line = decide(rc, ev, last_verdict(lines), app_offers=sum("offered" in x for x in app))
    c._end(kind, line)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
