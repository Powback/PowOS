#!/usr/bin/env python3
"""tools/phone/verify/lib/e2e.py - the "use the phone like a user" journeys (e2e-desktop.py) on lib/powcheck.py.
Ported from e2e-lib.sh, only what a migrated part uses; the shell journeys keep e2e-lib.sh until each part moves.
Same rules (e2e-lib.sh's header): real injected touches at spots read over CDP, never a DOWN within 48 px of the verify
status pill (checked on the phone in the input's own adb call), one screenshot per step on the phone
(/home/powos/design-qa/e2e-<journey>/<round>/NN-<step>.png, shot.sh --phone --bg) and a steps.txt line each, only
what the journey opened is closed, the page / full-screen windows / layout come back.
What changed against the shell (12-01, e2e-desktop 35 days: 84% of its FAILs were the check - 23 flaky, 17 check,
13 timeouts): no fixed settle sleeps (every read after an input is Journey.until() on the exact state the next line
judges), every phase runs under its own deadline (a FAIL judged after it, or a transport miss inside it, is NOT
JUDGED, never a FAIL; the journey goes on), no unbound-variable deaths (Python), the inner screen forced by be_on.
  j = Journey("desktop", argv); j.setup(); with j.phase("drag", 40): ...; j.finish()"""
import json
import os
import re
import sys
import time
import zlib
from contextlib import contextmanager

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from powcheck import BridgeError, CdpError, Check, OverBudget, TEST_APP  # noqa: E402

E2E_UID = 10359  # the PowOS session user (review-image.sh)
E2E_APPS = re.compile(re.escape(TEST_APP) + r"|com\.android\.chrome|PowosWindowActivity")
HOME = "com.powos.app/andro.marchy.HomeShell"

# --- the page's reads (the same JS as e2e-lib.sh / ww-lib.sh) ----------------------------------------------------------
WWON = ("(e=>{const r=e.getBoundingClientRect(),p=e.closest('.page'),q=p?p.getBoundingClientRect():{left:-1e9,right:1e9};"
        "return Math.min(r.right,q.right,innerWidth)-Math.max(r.left,q.left,0)>=2&&Math.min(r.bottom,innerHeight)-Math.max(r.top,0)>=2})")
WWRECTS = ("(()=>{const d=devicePixelRatio,on=" + WWON + ";return [...document.querySelectorAll('.webwindow[data-wwid]')]"
           ".filter(on).map(e=>e.getBoundingClientRect()).map(r=>[r.left,r.top,r.right,r.bottom].map(v=>Math.round(v*d)))})()")
PT = ("(()=>{const e=(%s);if(!e)return 'none';const r=e.getBoundingClientRect(),d=devicePixelRatio;if(r.width<2||r.height<2"
      "||r.bottom<1||r.top>innerHeight-1||r.right<1||r.left>innerWidth-1)return 'off';"
      "return [Math.round((r.x+r.width/2)*d),Math.round((r.y+r.height/2)*d)]})()")
FREEPT = ("(()=>{const b=%s,ws=%s,r=devicePixelRatio,d=%d,len=%d,W=innerWidth*r;let best=null,room=-1;const x0=innerWidth*%s,xs=[];"
          "for(let x=%s;x<=.94;x+=.04)xs.push(innerWidth*x);for(const w of [b,...ws])if(w.length===4)for(const e of [(w[2]+61)/r,(w[0]-61)/r])"
          "if(e>=x0&&e<innerWidth)xs.push(e);for(let y=%s;y<=%s+1e-9;y+=.05)for(const cx of xs){const cy=innerHeight*y,px=cx*r,py=cy*r;"
          "if(b.length===4&&px>=b[0]-60&&px<=b[2]+60&&py>=b[1]-120&&py<=b[3]+60)continue;"
          "if(ws.some(w=>px>=w[0]-40&&px<=w[2]+40&&py>=w[1]-140&&py<=w[3]+40))continue;"
          "const e=document.elementFromPoint(cx,cy);if(!e||!e.closest('.page-track'))continue;"
          "if(e.closest('.webwindow,.tile,.home-tile,.app,.panel,.widget,.island,.owl,button,a,input,textarea,.bar,.dock,[data-key]'))continue;"
          "const m=d<0?px-20:d>0?W-20-px:len;const p=[Math.round(px),Math.round(py)];if(m>=len)return p;if(m>room){room=m;best=p}}"
          "return best||'none'})()")
# The verify pill's frame read ON the phone in the input's own call (inj's rule): a DOWN within 48 px is refused.
PILL_GUARD = ("set -- $(dumpsys window windows | awk '/^ *Window #/{f=(index($0,\"PowOS verify status\")>0)} f' | "
              "grep -oE ' frame=\\[-?[0-9]+,-?[0-9]+\\]\\[-?[0-9]+,-?[0-9]+\\]' | head -1 | tr -c '0-9\\n-' ' '); "
              "[ $# -ge 4 ] && [ {x} -ge $(($1 - 48)) ] && [ {x} -le $(($3 + 48)) ] && [ {y} -ge $(($2 - 48)) ] && "
              "[ {y} -le $(($4 + 48)) ] && {{ echo PILL $*; exit 0; }}; ")


def dockel(prefix):
    return f"[...document.querySelectorAll('.home .dock .app[data-key]')].find(a=>a.dataset.key.startsWith({json.dumps(prefix)}))"


def wwel(wid, fn):
    return f"(()=>{{const e=document.querySelector('.webwindow[data-wwid=\"{str(wid).lstrip('w')}\"]');return e?(({fn})(e)):'none'}})()"


# --- the decisions (pure: test/tier1/test-powcheck.py runs them without a phone) ------------------------------------
def part_range(part):
    """A part numbers its steps (K-1)*25+1 .. K*25 (the other parts' files and lines are theirs)."""
    return (part - 1) * 25 + 1, part * 25


def parse_args(argv):
    a = {"round": time.strftime("%m%d-%H%M"), "part": 1, "of": 1, "android_only": False}
    i = 0
    while i < len(argv):
        k = argv[i]
        if k in ("--round", "--part", "--of") and i + 1 < len(argv):
            a[k[2:]] = argv[i + 1] if k == "--round" else int(argv[i + 1])
            i += 2
            continue
        if k == "--android-only":
            a["android_only"] = True
        i += 1
    if not re.fullmatch(r"[A-Za-z0-9._-]+", str(a["round"])):
        raise SystemExit(f"bad --round {a['round']}")
    return a


def floating(b, W):
    """A window smaller than the screen: 200 px < width < 90% of the screen."""
    return bool(b) and len(b) == 4 and 200 < b[2] - b[0] < W * 9 // 10


def end_kind(npass, nfail, nnot):
    """The part's verdict: any FAIL fails; mostly not judged (not-judged >= passes) is no verdict (re-queued)."""
    if nfail:
        return "fail"
    if nnot and nnot >= npass:
        return "notnow"
    return "pass"


def merge_shots(shots, lines):
    """shot.sh --bg's verdicts ("<file> <rc> <why>", rc 4 blank, else failed) after each step's text in steps lines."""
    bad = {}
    for ln in shots.splitlines():
        f = ln.split(" ", 2)
        if len(f) >= 2 and f[1].isdigit() and f[1] != "0":
            bad[f[0]] = " (screenshot came back blank)" if f[1] == "4" else f" (no screenshot, rc {f[1]}: {f[2] if len(f) > 2 else ''})"
    out = []
    for ln in lines:
        c = ln.split("\t")
        if len(c) >= 3 and c[0] in bad and "screenshot" not in c[1]:
            c[1] += bad[c[0]]
        out.append("\t".join(c))
    return out


def flat(s):
    return re.sub(r"[\x00-\x1f]", " ", str(s))


class Journey:
    def __init__(self, journey, argv, budget_s=None):
        self.a = parse_args(argv)
        self.journey, self.part, self.last = journey, self.a["part"], self.a["of"]
        self.lo, self.hi = part_range(self.part)
        self.n = self.lo - 1
        self.cur, self.curd = "setup", "setup"
        self.npass = self.nfail = self.nnot = 0
        self.udir = f"/home/powos/design-qa/e2e-{journey}/{self.a['round']}"
        self.pdir = "/data/powos/root" + self.udir
        out = os.path.expanduser(f"~/.cache/powos-verify/e2e-{journey}-{self.a['round']}-py")
        self.steps_f = os.path.join(out, f"steps-{self.part}.txt")
        # The queue's budget less a reserve for the restore (e2e-lib.sh E2E_DL): no step starts past it.
        budget_s = budget_s or int(os.environ.get("QUEUE_BUDGET_S", "450")) - int(os.environ.get("E2E_RESERVE_S", "40"))
        self.c = Check(f"e2e-{journey}", out=out, budget_s=budget_s)
        self.p = self.c.phone
        self.end = self.p.deadline
        self.phase_end = None
        self.emu = os.environ.get("POWOS_DEVICE", "phone") == "emu"
        self.restored = self.started = False
        self.full0 = []
        self.apid0 = ""
        self.page0 = self.topt = None
        self.tasks0 = {}
        open(self.steps_f, "w").close()
        self.c.cleanup(self.publish, "steps.txt published")
        self.c.cleanup(self.restore, "restore")

    # --- reads ---------------------------------------------------------------------------------------------------
    def ev(self, js, page="home", timeout=20):
        return self.p.eval(page, js, timeout)

    def hcall(self, method, args=(), fn=None):
        return self.p.bridge(method, list(args), fn=fn, tries=2)

    def until(self, read, ok, timeout, every=0.3):
        """The ONE settle: read() until ok(value) or the timeout (inside the phase's deadline) -> (hit, last value).
        The caller judges the value read here, never a second read after it."""
        last = [None]

        def one():
            try:
                last[0] = read()
            except (CdpError, BridgeError) as e:
                last[0] = None
                self.c.log(f"  (read: {e})")
            return ok(last[0])
        return bool(self.p.wait(one, timeout, every)), last[0]

    def stable(self, read, timeout=4, every=0.3, ok=lambda v: True):
        """The same value twice in a row (a move / resize / animation landed) and ok(value) -> (hit, value)."""
        prev = [object()]

        def same(v):
            hit = v is not None and v == prev[0] and ok(v)
            prev[0] = v
            return hit
        return self.until(read, same, timeout, every)

    def pt(self, js_el):
        v = self.ev(PT % js_el)
        return tuple(v) if isinstance(v, list) else v  # (x, y) | 'none' | 'off'

    def dp(self, n):
        return n * self.dens // 160

    def hpage(self):
        v = self.ev('importShim("./state.ts").then(m=>m.page.value)')
        return int(v) if isinstance(v, (int, float)) else None

    def winrects(self):
        try:
            v = self.hcall("windows.list", fn="l=>l.filter(w=>!w.minimised&&!w.away&&w.bounds).map(w=>w.bounds)") or []
        except (CdpError, BridgeError):
            v = []
        return v + (self.ev(WWRECTS) or [])

    def freept(self, b=None, way=0, length=0, minx=".06", miny=".2", maxy=".75"):
        v = self.ev(FREEPT % (json.dumps(list(b or [])), json.dumps(self.winrects()), way, length, minx, minx, miny, maxy))
        return tuple(v) if isinstance(v, list) else None

    def tasks(self):
        out = self.p.shell("am stack list").out
        return {m.group(1): (m.group(2), m.group(4)) for m in re.finditer(
            r"taskId=(\d+): (\S+).*?(visible=(true|false))", out)}

    def win(self, key, field):
        """win <key: pkg or l:app> <field> (e2e-lib.sh): a web window first ("w<id>"), else the old floating window."""
        fn = ("l=>{const K=" + json.dumps(key) + ",w=l.filter(w=>w.key===K||w.key==='a:'+K||w.key.startsWith('a:'+K+'/')).pop();"
              "if(!w)return 'none';const f=" + json.dumps(field) + ",e=document.querySelector('.webwindow[data-wwid=\"'+w.id+'\"]'),"
              "r=e&&e.getBoundingClientRect(),on=!!e&&(" + WWON + ")(e),d=devicePixelRatio;if(f==='id')return 'w'+w.id;"
              "if(f==='minimised')return String(w.state==='minimised');if(f==='away')return String(w.state==='floating'&&!on);"
              "if(f==='bounds')return on?[r.left,r.top,r.right,r.bottom].map(v=>Math.round(v*d)).join(' '):'';return String(w[f])}")
        v = self.hcall("webwindows.list", fn=fn)
        if v not in (None, "none", ""):
            return v
        fn = ("l=>{const w=l.find(w=>w.pkg===" + json.dumps(key) + "||w.app===" + json.dumps(key) + ");if(!w)return 'none';"
              "return " + json.dumps(field) + "==='id'?String(w.id):String(w[" + json.dumps(field) + "])}")
        return self.hcall("windows.list", fn=fn)

    def wwhost(self, wid, field):
        fn = ("l=>{const w=l.find(w=>w.id===" + str(wid).lstrip("w") + ");return " + json.dumps(field) +
              "==='gone'?String(!w):w?String(w[" + json.dumps(field) + "]):'none'}")
        return self.hcall("webwindows.list", fn=fn)

    def tbounds(self, wid):
        """Its frame on screen [l, t, r, b] device px, or None (minimised / another page / gone)."""
        if str(wid).startswith("w"):
            v = self.ev(wwel(wid, "e=>{const r=e.getBoundingClientRect(),d=devicePixelRatio;return !(" + WWON +
                             ")(e)?'':[r.left,r.top,r.right,r.bottom].map(v=>Math.round(v*d))}"))
            return v if isinstance(v, list) else None
        m = re.search(rf"taskId={wid}:.*?bounds=\[(\d+),(\d+)\]\[(\d+),(\d+)\]", self.p.shell("am stack list").out)
        return [int(x) for x in m.groups()] if m else None

    def tvis(self, wid):
        if str(wid).startswith("w"):
            return self.tbounds(wid) is not None and self.wwhost(wid, "state") == "floating"
        t = self.tasks().get(str(wid))
        return bool(t and t[1] == "true")

    def wgone(self, wid):
        if str(wid).startswith("w"):
            return self.wwhost(wid, "gone") == "true"
        return str(wid) not in self.tasks()

    def wwpt(self, wid, sel):
        v = self.ev(wwel(wid, "e=>{const b=e.querySelector(" + json.dumps(sel) + ");if(!b)return '';const r=b.getBoundingClientRect(),"
                         "d=devicePixelRatio;return r.width<1?'':[Math.round((r.left+r.width/2)*d),Math.round((r.top+r.height/2)*d)]}"))
        return tuple(v) if isinstance(v, list) else None

    def barpt(self, wid):
        """A spot on its title bar for a drag: its left quarter, away from the buttons."""
        v = self.ev(wwel(wid, "e=>{const b=e.querySelector('.webwindow-title');if(!b)return '';const r=b.getBoundingClientRect(),"
                         "d=devicePixelRatio;return [Math.round((r.left+r.width/4)*d),Math.round((r.top+r.height/2)*d)]}"))
        return tuple(v) if isinstance(v, list) else None

    def layout(self):
        h = self.hcall("home.get", fn="h=>JSON.stringify(h)")
        w = self.hcall("store.get", ["home.wide"], fn="w=>JSON.stringify(w)")
        return zlib.crc32(f"{h}\n{w}".encode())

    def wakefulness(self):
        m = re.search(r"mWakefulness=(\w+)", self.p.shell("dumpsys power").out)
        return m.group(1) if m else "?"

    def apppid(self):
        return self.p.shell("pidof com.powos.app").out.split(" ")[0].strip()

    # --- input (guarded) ------------------------------------------------------------------------------------------
    def inj(self, cmd, x=None, y=None, what="touch-down"):
        """Injected input; with a spot, refused on the phone in the same call when it is within 48 px of the pill."""
        if self.phase_end and time.time() > self.phase_end:
            raise OverBudget("phase deadline")
        g = PILL_GUARD.format(x=int(x), y=int(y)) if x is not None else ""
        o = self.p.shell(g + cmd).out.strip()
        if o.startswith("PILL"):
            self.fail(f"not touched: {what} at {x},{y} is under the verify status pill ({o[5:]})")
            return False
        return True

    def tap(self, x, y, what):
        self.c.log(f"tap {what} at {x},{y}")
        return self.inj(f"input tap {x} {y}", x, y, what)

    def swipe(self, x0, y0, x1, y1, ms, what):
        self.c.log(f"swipe {what} {x0},{y0} -> {x1},{y1} ({ms} ms)")
        return self.inj(f"input swipe {x0} {y0} {x1} {y1} {ms}", x0, y0, what)

    def mdown(self, x, y, what):
        self.c.log(f"down {what} at {x},{y}")
        return self.inj(f"input motionevent DOWN {x} {y}", x, y, what)

    def mmove(self, x, y):
        return self.inj(f"input motionevent MOVE {x} {y}")

    def mpath(self, x0, y0, x1, y1, n, up=False, hold=0.3):
        """n MOVEs towards (x1, y1) in one adb call (a finger, not a crawl); up: held `hold` s ON the phone, then let go."""
        c = "".join(f"input motionevent MOVE {x0 + (x1 - x0) * i // n} {y0 + (y1 - y0) * i // n}; " for i in range(1, n + 1))
        if up:
            c += f"sleep {hold}; input motionevent UP {x1} {y1}"
        return self.inj(c)

    def mup(self, x, y):
        return self.inj(f"input motionevent UP {x} {y}")

    def back(self):
        self.p.shell("input keyevent 4")

    def hemit(self, name):
        self.ev(f"(window.__powosHost.emit({json.dumps(name)}, null), 'ok')")

    # --- steps and verdicts --------------------------------------------------------------------------------------
    def step(self, slug, what):
        """The screenshot of this step, now (on the phone, in the background), and its steps.txt context."""
        self.c.stop_if_touched(f"step {slug}")
        if self.n < self.hi:
            self.n += 1
        self.cur, self.curd = f"{self.n:02d}-{slug}.png", what
        self.c.log(f"-- {self.cur}: {what} [t={time.time() - self.p.t0:.0f} s]")
        r = self.p._run([self.p.shot_sh, "--phone", "--bg", f"{self.pdir}/{self.cur}"], 20)
        if r.rc != 0:
            self.curd += " (no screenshot: adb failed)"

    def _res(self, kind, msg):
        line = f"{self.cur}\t{flat(self.curd)}\t{kind}: {flat(msg)}"
        with open(self.steps_f, "a") as f:
            f.write(line + "\n")
        # Not "FAIL:"/"PASS:" at the line's start for the not-judged ones: the queue reads a leading FAIL as a FAIL.
        self.c.log(f"{kind}: [{self.cur[:-4]}] {msg}" if kind in ("PASS", "FAIL") else f"  {kind}: [{self.cur[:-4]}] {msg}")

    def pass_(self, msg):
        self.npass += 1
        self._res("PASS", msg)

    def notjudged(self, why, msg):
        self.nnot += 1
        self._res("SKIP", f"(not judged: {why}) {msg}")

    def note(self, msg):
        self._res("NOTE", msg)

    def interrupted(self):
        """Why a failing step couldn't be judged (e2e-lib.sh interrupted), or ''."""
        if self.phase_end and time.time() >= self.phase_end:
            return "the step ran past its deadline"
        if self.emu:
            return ""
        try:
            w = self.wakefulness()
            if w not in ("Awake", "?"):
                return f"the screen is {w}"
            if "isKeyguardShowing=true" in self.p.shell("dumpsys window | grep -m1 isKeyguardShowing").out:
                return "the phone is locked (keyguard up)"
            pid = self.apppid()
            if self.apid0 and pid != self.apid0:
                return f"PowOS restarted (pid {self.apid0} -> {pid or 'none'}: an install or a crash)"
        except OverBudget:
            return "the step ran past its deadline"
        return ""

    def fail(self, msg):
        why = self.interrupted()
        if why:
            return self.notjudged(why, msg)
        self.nfail += 1
        self.c.fails += 1
        self._res("FAIL", msg)

    def check(self, cond, ok_msg, fail_msg):
        (self.pass_ if cond else self.fail)(ok_msg if cond else fail_msg)
        return bool(cond)

    @contextmanager
    def phase(self, name, seconds):
        """A part of the journey under its own deadline (and the part's): past it, or a transport miss inside it, the
        rest of the phase is not judged and the journey goes on with the next one (a finger left down is cancelled)."""
        self.phase_end = min(time.time() + seconds, self.end or 1e18)
        self.p.deadline = self.phase_end
        try:
            yield
        except OverBudget:
            if self.end and time.time() >= self.end:
                raise
            self.p.deadline = self.end
            self.p.shell("input motionevent CANCEL 1 1")
            self.notjudged(f"{name} over its {seconds} s deadline", f"{name}: the rest of it")
        except (CdpError, BridgeError) as e:
            self.p.deadline = self.end
            self.p.shell("input motionevent CANCEL 1 1")
            self.notjudged(f"no answer from the page in {name}", flat(e)[:160])
        finally:
            self.phase_end = None
            self.p.deadline = self.end

    # --- the frame ------------------------------------------------------------------------------------------------
    def setup(self):
        """e2e_setup inner: the screen awake (never woken), the inner screen forced, the lock face gone, home in front
        on page 1; the start state recorded (tasks, page, layout, the user's full-screen windows)."""
        c, p = self.c, self.p
        c.log(f"{self.journey} round {self.a['round']} part {self.part} of {self.last}: steps {self.lo}-{self.hi} to {self.udir}")
        p.root(f"mkdir -p {self.pdir}; cd {self.pdir} && for f in [0-9][0-9]-*.png; do [ -e \"$f\" ] || continue; n=${{f%%-*}}; "
               f"n=${{n#0}}; [ \"$n\" -ge {self.lo} ] && [ \"$n\" -le {self.hi} ] && rm -f \"$f\"; done; "
               f"[ -f .shots ] && awk -v lo={self.lo} -v hi={self.hi} '{{n=$1; sub(/-.*/,\"\",n); n+=0}} !(n>=lo && n<=hi)' .shots > .shots.n "
               "&& mv -f .shots.n .shots; true")
        if self.wakefulness() != "Awake":
            if not self.emu:
                c.notnow("the screen isn't awake - not woken (rule); nothing done")
            p.shell("svc power stayon true; input keyevent KEYCODE_WAKEUP")
        if not self.emu and p.shell("settings get global enable_freeform_support").out.strip() != "1":
            c.env("enable_freeform_support isn't 1")
        top = p.shell("dumpsys activity activities | grep -m1 topResumedActivity").out
        m = re.search(r" t(\d+)\}", top)
        self.topt = None if not m or re.search(r"HomeShell|HomeDesktop|PowosLock", top) else m.group(1)
        self.tasks0 = self.tasks()
        self.started = True
        c.log(f"started from: {top.strip() or '?'}")
        kg = lambda: "true" in p.shell("dumpsys window policy | grep -m1 -E mIsShowing=").out  # noqa: E731
        if kg():
            p.shell("wm dismiss-keyguard")
            if not self.until(lambda: not kg(), lambda v: v, 4)[0]:
                c.env("the keyguard didn't go (a PIN?) - stopping")
        c.be_on(screen=None if self.emu else "inner", page="home", timeout=20)
        self.W, self.H = p.size()
        if not self.emu and self.W <= 2000:
            c.env(f"the inner screen didn't come on ({self.W}x{self.H})")
        self.dens = int((re.findall(r"\d+", p.shell("wm density").out) or ["420"])[-1])
        self.page0 = self.hpage() or 0
        self.lay0 = self.layout()
        self.apid0 = self.apppid()
        self.shade_shut("the start")
        self.hemit("system.home")
        self.unfull()
        c.log(f"on: {self.W}x{self.H} @{self.dens} dpi, home page {self.page0}, layout {self.lay0}")

    def shadeup(self):
        out = self.p.shell("dumpsys window windows | awk '/^ *Window #/{f=(index($0,\"PowOS shade}\")>0)} f && / fl=/"
                           "{nt=(index($0,\"NOT_TOUCHABLE\")>0)} f && /mViewVisibility=/{print ((index($0,\"mViewVisibility=0x0 \")>0 "
                           "&& !nt) ? \"up\" : \"down\"); exit}'").out.strip()
        return out == "up"

    def shade_shut(self, where):
        if not self.shadeup():
            return
        self.back()
        if not self.until(self.shadeup, lambda v: not v, 3)[0]:
            self.p.shell("input keyevent 3")
            self.until(self.shadeup, lambda v: not v, 3)
        self.c.log(f"PowOS's shade was down at {where}: put away (Back/Home)")

    def unfull(self):
        """The user's full-screen web windows back in their windows for the journey; full screen again at the restore."""
        try:
            ids = self.hcall("webwindows.list", fn="l=>l.filter(w=>w.state==='full').map(w=>w.id)") or []
        except (CdpError, BridgeError):
            return
        for i in ids:
            self.hcall("webwindows.toWindow", [i], fn="()=>'ok'")
            self.full0.append(i)
            self.c.log(f"web window w{i} was full screen (the user's): back in its window for the journey")
        if ids:
            self.until(lambda: self.hcall("webwindows.list", fn="l=>l.filter(w=>w.state==='full').length"), lambda v: v == 0, 5)
            self.p.shell("am start -W -a android.intent.action.MAIN -c android.intent.category.HOME >/dev/null")
            self.hemit("system.home")

    def restore(self):
        """Everything the journey opened closed, the start state back (also on an abort: a touch, the budget)."""
        if self.restored or not self.started:
            return None
        self.restored = True
        p = self.p
        p.shell("input motionevent CANCEL 1 1")
        for _ in range(2):
            try:
                self.hemit("system.home")
            except (CdpError, BridgeError):
                pass
        for tid, (pkg, vis) in self.tasks().items():
            if tid not in self.tasks0 and E2E_APPS.search(pkg):
                p.shell(f"am stack remove {tid}")
                self.c.log(f"closed task {tid} ({pkg}): the journey opened it")
        self.shade_left = self.shadeup()
        self.shade_shut("the restore")
        for i in self.full0:
            try:
                if self.wwhost(i, "gone") != "true":
                    self.hcall("webwindows.fullScreen", [i], fn="()=>'ok'")
            except (CdpError, BridgeError) as e:
                self.c.log(f"w{i} full screen again: {e}")
        self.full0 = []
        p.shell("am start -a android.intent.action.MAIN -c android.intent.category.HOME >/dev/null")
        p.wait(lambda: p.front().startswith(HOME), 5)
        for tid, (pkg, _) in self.tasks().items():  # once more: a minimised window under home wasn't listed before
            if tid not in self.tasks0 and E2E_APPS.search(pkg):
                p.shell(f"am stack remove {tid}")
                self.c.log(f"closed task {tid} ({pkg}): the journey opened it (second pass)")
        try:
            if self.page0 is not None:
                self.ev(f"importShim('./state.ts').then(m=>{{m.page.value={int(self.page0)};return 'ok'}})")
        except (CdpError, BridgeError) as e:
            self.c.log(f"page back: {e}")
        if self.topt and self.topt in self.tasks():
            try:
                self.hcall("tasks.open", [int(self.topt)], fn="()=>'ok'")
            except (CdpError, BridgeError) as e:
                self.c.log(f"task {self.topt} back in front: {e}")
            self.c.log(f"the app in front at the start (task {self.topt}) is back")
        return "restored"

    def publish(self):
        """steps.txt on the phone: the other parts' lines kept, this part's replaced; the folder the session user's."""
        p = self.p
        lines = open(self.steps_f).read().splitlines()
        lines = merge_shots(p.root(f"cat {self.pdir}/.shots 2>/dev/null").out, lines)
        open(self.steps_f, "w").write("".join(ln + "\n" for ln in lines))
        tmp = f"/data/local/tmp/e2e-steps-{os.getpid()}.txt"
        p._run([p.adb, "push", self.steps_f, tmp], 30)
        base = f"/data/powos/root/home/powos/design-qa"
        p.root(f"d={self.pdir}; mkdir -p $d; touch $d/steps.txt; grep -v '^#' $d/steps.txt | awk -F- -v lo={self.lo} -v hi={self.hi} "
               f"'!(($1 + 0) >= lo && ($1 + 0) <= hi)' > $d/.s; cat {tmp} >> $d/.s 2>/dev/null; rm -f {tmp}; "
               f"{{ echo '# e2e-{self.journey} round {self.a['round']}: one line per screenshot - file, what the user did / saw, "
               f"PASS / FAIL / SKIP / NOTE'; sort $d/.s; }} > $d/steps.txt; rm -f $d/.s; chown {E2E_UID}:{E2E_UID} {base}; "
               f"chown -R {E2E_UID}:{E2E_UID} {base}/e2e-{self.journey}; chmod -R a+rX {base}/e2e-{self.journey}")
        return f"{len(lines)} lines -> {self.udir}/steps.txt"

    def finish(self):
        """The end step after the restore (home as it started, nothing left, the layout the same), then the verdict."""
        self.p.deadline = self.end
        try:
            self.restore()
        except (CdpError, BridgeError) as e:  # the end step below judges what was left; never a crash
            self.c.log(f"restore: {e}")
        with self.phase("end", 40):
            if not self.topt:
                self.step("end", f"back where the journey started: home's page {self.page0}, everything it opened closed")
                left = [f"{t}:{pkg}" for t, (pkg, _) in self.tasks().items() if t not in self.tasks0 and E2E_APPS.search(pkg)]
                _, pg = self.until(self.hpage, lambda v: v == self.page0, 4)
                self.check(pg == self.page0 and not left, f"home on page {pg} as at the start, none of the journey's windows left",
                           f"at the end: page {pg} (started {self.page0}), left open: {' '.join(left) or 'none'}")
                if getattr(self, "shade_left", False):
                    self.note("the journey left PowOS's shade down - the restore put it away")
            else:
                self.step("end", f"back where the journey started: the app in front then (task {self.topt}) in front again")
                self.note(f"the journey started over an app (task {self.topt}); it is back in front")
            lay = self.layout()
            self.check(lay == self.lay0, "the home layout is unchanged (home.get + home.wide)",
                       f"the home layout CHANGED during the journey ({self.lay0} -> {lay}) - check home.wide.backup")
        s = (f"e2e-{self.journey} round {self.a['round']} part {self.part}/{self.last}: {self.npass} passed, {self.nfail} failed, "
             f"{self.nnot} not judged - {self.udir}")
        kind = end_kind(self.npass, self.nfail, self.nnot)
        if kind == "notnow":
            self.c.notnow(f"{s}: most steps not judged - re-queued")
        if kind == "pass":
            self.c.result(s)
        for ln in open(self.steps_f):
            if "\tFAIL: " in ln:
                self.c.log("  FAIL step: " + ln.rstrip("\n"))
        self.c._end("fail", f"FAIL {s}")
