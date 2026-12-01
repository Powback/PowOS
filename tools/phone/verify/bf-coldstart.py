#!/usr/bin/env python3
"""bf-coldstart.py [app:<appid>] [win:<window title>] [setup tokens] [cold|steam|frozen|pulse|fexcache|resume]... - the
body of bf-coldstart.sh (Mac side; queue it: queue.sh add <board-task> bf-coldstart.sh), on lib/powcheck.py.
Where a Steam game's launch time goes (default Broforce 274190; any installed game with app:<id>, e.g. app:1167630
Teardown; its window title defaults to its Steam name): per variant, tap (the drawer's path) -> Steam's launch ->
pressure-vessel -> wineserver -> the game's exe -> its window -> its Android task (+ a screenshot) -> its first new
frame, Steam's state at the tap and the shader/FEX cache sizes (bf-coldstart-phone.sh does the measuring). Default:
cold steam fexcache fexcache (~15 min). Closes Steam + the game after.
  resume    the instant path for a game the user already played: bf-return.sh after the other variants (alone:
            `bf-coldstart.sh resume`), same APP. "TIMES resume N ms" + RESULT bf-return.
Migrated 12-01 (35 days: 94 % of its FAILs read as the check's - quality.py): the "check" class was stderr noise, not
the check dying (a /proc/<pid>/cmdline read of a process that had just exited, a grep of Steam's stdout file after its
temp dir went: both made quality.py say "the check's own code died: No such file"; the FAILs under them were real
frame-* results); the "flaky" ones were bf-return on 11-05 12:02-13:12 measuring the thawed-window activation bug
while it was being fixed (passed at 13:31 with the fix). What the migration adds: a game already running at the start
(the user's, or one left over) is never closed - waited for a short while (a closing one), then not judged, saying if
the user is playing; the phone side runs inside the budget (over it: the phone side stopped, its own trap closes what
it started, not judged); the verdict is one decided line, last.
Exit 0 PASS, 1 FAIL, 2 bad arguments, 3 not judged (touch, game already running, over budget, Steam not ready), 5 ENV."""
import base64
import os
import re
import subprocess
import sys
import threading
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "lib"))
from powcheck import Check, su_cmd  # noqa: E402

REPO = os.path.normpath(os.path.join(HERE, "../../.."))
# Pushed to /data/local/tmp/powos-<name>, copied to the session's /var/tmp (bf-lib.sh's xframes/hang_stack bodies are
# bf-xframes.py/bf-stack-syms.py - always alongside bf-lib.sh).
PHONE_FILES = ["bf-coldstart-phone.sh", "bf-lib.sh", "bf-xframes.py", "bf-stack-syms.py", "bf-lprof.py", "bf-stop.sh"]
DEFAULT_APP = "274190"


# --- the decisions (pure: test/tier1/test-bf-coldstart.py runs them without a phone) --------------------------------
class BadArgs(Exception):
    pass


def parse_args(argv):
    """-> {envs: [K=V..], args: [phone tokens], resume: bool, app: str}. One argument with several words is refused
    (zsh doesn't split $var when queueing: every run was wasted, f46)."""
    envs, args, resume, app = [], [], False, ""
    for a in argv:
        if not a.startswith("win:") and re.search(r"\s", a):
            raise BadArgs(f"INVALID setup: one argument holds several words: '{a}' - pass each token separately")
        if re.match(r"app:\d", a):
            app = a[4:]
            envs.append(f"APP={app}")
        elif a == "resume":
            resume = True
        elif a.startswith("win:"):  # base64: a title with spaces through su -c and powos-run.sh's quoting
            envs.append("WIN_B64=" + base64.b64encode(a[4:].encode()).decode())
        else:
            args.append(a)
    return {"envs": envs, "args": args, "resume": resume, "app": app}


def game_pids(ps_out, app):
    """`ps -A -o PID,ARGS` -> pids of this game's launch chain (Steam's `reaper SteamLaunch AppId=<app>`)."""
    out = []
    for ln in ps_out.splitlines():
        m = re.match(r"\s*(\d+)\s+(.*)", ln)
        if m and re.search(rf"\bAppId={re.escape(app)}\b", m.group(2)) and "SteamLaunch" in m.group(2):
            out.append(int(m.group(1)))
    return out


def running_verdict(pids, idle_s, app):
    """A game already running at the start: never closed by this check, not judged; says whether the user plays it."""
    who = "the user is playing it (touched %d s ago)" % idle_s if idle_s is not None and idle_s < 300 else \
        "the user's or left over from an earlier run"
    return f"STOP: {app} already running (reaper pid {pids[0]}, {who}) - not closed, not judged"


def verdict(lines):
    """The phone side's output -> (kind, line): its last RESULT line decides; no RESULT = a touch / stop / Steam not
    ready (not judged) or the run ended early (FAIL run)."""
    res = [x for x in lines if x.startswith("RESULT")]
    if not res:
        if any(re.match(r"(user input|stopped from outside|not ready)", x) for x in lines):
            why = next(x for x in lines if re.match(r"(user input|stopped from outside|not ready)", x))
            return "notnow", f"STOP: {why.strip()} - not judged"
        return "fail", "FAIL run: no RESULT line"
    r = res[-1]
    return ("fail" if re.match(r"RESULT\b.*\bFAIL", r) else "pass"), r


def boost_summary(text, path):
    def first(pfx):
        return next((x for x in text.splitlines() if x.startswith(pfx)), "")
    engaged = any(re.match(r"holder .*(boost|vendor game class on)", x) for x in text.splitlines())
    cats = {}
    for c in re.findall(r"configItemName=[a-z_0-9]*", text):
        cats[c] = cats.get(c, 0) + 1
    hook = sum("appType 4" in x for x in text.splitlines())
    return (f"BOOST holder: {'engaged' if engaged else 'no holder line'}; {first('hook ')}; {first('battery_started')}; "
            f"category: {' '.join(f'{n} {c}' for c, n in sorted(cats.items()))} - hook: {hook} appType-4 answers; "
            f"{first('clamp_after')} - {path}")


# --- the run -------------------------------------------------------------------------------------------------------
def main(argv):
    try:
        a = parse_args(argv)
    except BadArgs as e:
        print(e)
        return 2
    app = a["app"] or DEFAULT_APP
    if a["resume"] and not a["args"]:  # resume alone: only bf-return (no coldstart default variants first)
        env = dict(os.environ, **({"APP": a["app"]} if a["app"] else {}))
        os.execve(os.path.join(HERE, "bf-return.sh"), [os.path.join(HERE, "bf-return.sh")], env)
    out = os.environ.get("OUT") or os.path.expanduser(f"~/.cache/powos-verify/bf-coldstart-{time.strftime('%F_%H%M')}")
    qb = float(os.environ.get("QUEUE_BUDGET_S") or 0)
    c = Check("bf-coldstart", out=out, budget_s=(qb - 20) if qb > 60 else None)
    p = c.phone

    c.step("the game not already running")
    def pids():
        return game_pids(p.root("ps -A -o PID,ARGS").out, app)
    if pids() and not p.wait(lambda: not pids(), 20, 2):  # one closing right now (an earlier check's) gets 20 s
        c._end("notnow", running_verdict(pids(), p.idle()[0], app))

    c.step("push")
    pushes = [(os.path.join(REPO, "targets/android/session/powos-open-task"), "powos-open-task"),
              (os.path.join(REPO, "targets/android/pkgs/steam/powos-steam-compat"), "powos-steam-compat")]
    pushes += [(os.path.join(HERE, f), f"powos-{f}") for f in PHONE_FILES]
    for src, name in pushes:
        if p._run([p.adb, "push", src, f"/data/local/tmp/{name}"], 60).rc != 0:
            c._end("fail", f"FAIL setup: can't push {src}")
    tmp = " ".join(f"/data/local/tmp/{n}" for _, n in pushes)
    var = " ".join(f"/data/powos/root/var/tmp/{n}" for _, n in pushes[1:])
    c.cleanup(lambda: p.root(f"rm -f {tmp} {var}", timeout=20) and None, "phone files")

    c.step("phone side")
    since = int(time.time()) - 5
    run = (f"install -m 755 /data/local/tmp/powos-open-task /data/powos/root/usr/local/bin/powos-open-task && "
           f"cp {' '.join(f'/data/local/tmp/{n}' for _, n in pushes[1:])} /data/powos/root/var/tmp/ && "
           f"chmod 644 /data/powos/root/var/tmp/powos-bf-* /data/powos/root/var/tmp/powos-steam-compat && "
           f"sh /data/powos/powos-run.sh \"env {' '.join(a['envs'])} bash /var/tmp/powos-bf-coldstart-phone.sh "
           f"{' '.join(a['args'])}\"")
    # A budget end / TERM stops the phone side too (its own TERM trap closes what it started; 10-23 04:31 it ran on).
    c.cleanup(lambda: p.root("pkill -TERM -f powos-bf-coldstart-phone.sh", timeout=15) and None, "phone side")
    proc = subprocess.Popen([p.adb, "shell", su_cmd(run)], stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                            text=True, errors="replace", start_new_session=True)
    c.cleanup(lambda: proc.kill() if proc.poll() is None else None, "adb")
    lines, shots = [], []
    with open(os.path.join(out, "run.txt"), "w") as f:
        for ln in proc.stdout:
            ln = ln.rstrip("\r\n")
            lines.append(ln)
            f.write(ln + "\n")
            f.flush()
            print(ln, flush=True)
            if ln.startswith("SHOT "):  # the game's window just became a task: what the user would see
                name = re.sub(r"[^A-Za-z0-9#:_-]", "", ln.split(" ", 2)[1]) if len(ln.split()) > 1 else "shot"
                t = threading.Thread(target=lambda n=name: shots.append(
                    f"screenshot {n}: {p.shot(os.path.join(out, n + '.png')) or 'none (shot.sh failed)'}"), daemon=True)
                t.start()
    proc.wait()
    for t in threading.enumerate():
        if t is not threading.current_thread() and t.daemon:
            t.join(timeout=max(0, min(60, p.left() or 60)))

    c.step("after")
    # A Steam dialog the phone side grabbed (no launch chain: what Steam asked).
    tar = subprocess.Popen([p.adb, "exec-out", su_cmd("tar -C /data/powos/root/tmp -cz bf-cold-dialog 2>/dev/null; "
                                                       "rm -rf /data/powos/root/tmp/bf-cold-dialog")],
                           stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    subprocess.run(["tar", "-C", out, "-xzf", "-"], stdin=tar.stdout, stderr=subprocess.DEVNULL, timeout=60)
    tar.wait(timeout=10)
    if os.path.isdir(os.path.join(out, "bf-cold-dialog")):
        c.log(f"steam dialog: {out}/bf-cold-dialog/")
    probe = os.path.join(HERE, "bf-boost-probe.sh")
    bt = os.path.join(out, "boost.txt")
    if p._run([p.adb, "push", probe, "/data/local/tmp/powos-bf-boost-probe.sh"], 30).rc == 0:
        txt = p.root(f"sh /data/local/tmp/powos-bf-boost-probe.sh {since}; rm -f /data/local/tmp/powos-bf-boost-probe.sh").out
        open(bt, "w").write(txt + "\n")
        c.log(boost_summary(txt, bt))
    c.log(f"artefacts: {out}/run.txt")
    for s in shots:
        c.log(s)

    kind, line = verdict(lines)
    if a["resume"] and kind != "notnow":
        c.step("resume (bf-return)")
        env = dict(os.environ, **({"APP": a["app"]} if a["app"] else {}))
        r = subprocess.run([os.path.join(HERE, "bf-return.sh")], env=env).returncode
        if r == 3:
            c._end("notnow", f"STOP: bf-return not judged (rc 3); {line}")
        if r != 0:
            kind, line = "fail", f"FAIL: bf-return rc {r}; {line}"
    c._end(kind, line)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
