#!/usr/bin/env python3
"""tools/phone/verify/lib/powcheck.py - the tested primitives every phone check uses, instead of ad-hoc shell.

WHY (12-01, the user: "the on device tests really suck"): ~10 of ~12 triaged check FAILs that day were the check, not
the product - grep -q SIGPIPE under pipefail (x3), su -c quoting (x2), the wrong dream verb, a test notification posted
as root (listed under no package), bridge args passed without their list, a brace-expanded JS object literal, a quoted
format split by su -c. Every one is a quoting/pipe/shape trap of shell glue. Here each is done once, in Python (no
shell between the check and adb except the phone's own sh, which gets exactly the string given), and unit-tested
against a fake phone (test/tier1/test-powcheck.py).

Python:   sys.path.insert(0, "<verify>/lib"); from powcheck import Phone, Check
Bash:     python3 "$here/lib/powcheck.py" <command> [args]   (one primitive per call; see `powcheck.py help`)

Device:   A = tools/phone/adb.sh, CDP = tools/phone/cdp.sh, IDLE = tools/phone/idle.sh, SHOT = tools/phone/shot.sh
          (env A / POWCHECK_CDP / POWCHECK_IDLE / POWCHECK_SHOT override - the tests' fake phone).
Primitives (Phone):
  shell(cmd)                 the shell uid (2000): cmd is the phone sh's exact string. -> Run(rc, out)
  root(cmd)                  as root, any quoting: base64 through su -c (never a ' to close). -> Run
  eval(page, js)             CDP: the expression's value as a Python value (JSON round trip, one line, no \\r);
                             raises CdpError on a transport miss (no page, adb down) - never an empty "answer".
  bridge(method, args, page) a host call as the page makes it; args MUST be the call's argument LIST (bridge.ts
                             call(method, ...args)) - a dict/str raises TypeError. Retries a transport miss (4x);
                             a host reject raises BridgeError.
  wait(fn, timeout, every)   fn() until truthy -> its value; None at the timeout.
  notif_post/keys/dismiss    a test notification as the SHELL user (com.android.shell), found and dismissed through
                             the host's list by its tag - only this check's keys.
  dream_start/on/stop/line   PowOS's screensaver (root `cmd dreams start-dreaming`, Somnambulator, timeout path).
  timer_start/cancel         PowOS's own timer (system.tool timer_start/timer_cancel).
  task_open/close/mode       an app task, and its windowing mode from `am stack list`.
  shot/region_stats/diff     a screenshot (shot.sh) and pixel stats of a rect (pure-Python PNG decode).
  log_mark/logcat_since      logcat from a marker on.
  idle() / touched()         seconds since a real touch, the screen state; touched() = a touch since the Phone began.
Check:  pass_/fail/skip/env/notnow/result: one verdict line ("PASS: ..." etc) and the queue's exit code; cleanup(fn)
        registers an undo, run LIFO on any exit (verdict, exception, SIGTERM/INT), each one guarded.
"""
import atexit
import base64
import json
import os
import re
import shlex
import signal
import struct
import subprocess
import sys
import time
import zlib

# PowOS-owned test targets (never the user's apps, notifications or timers): the window-checks test app (e2e-lib.sh
# TEST_APP, f107 - the emulator's testwin takes the same package), the test notifications' package (the shell uid's),
# and every test name carries "powos-check" so cleanup only ever touches its own.
TEST_APP = os.environ.get("TEST_APP", "com.oneplus.calculator")
TEST_PKG = "com.android.shell"
TEST_PREFIX = "powos-check"

VERIFY = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TOOLS = os.path.dirname(VERIFY)


# What a check and the verify queue say while a PIN keyguard is up (window-lock.sh WL_PIN_WHY - keep them the same).
PIN_WHY = "phone locked with PIN - waiting for the user to unlock"


class CdpError(Exception):
    """No answer from the page (no devtools endpoint, page missing, adb down): the call never ran."""


class PageNotReady(CdpError):
    """The page's bridge didn't answer its warm-up probe within the time given: not judged, never a FAIL."""


class OverBudget(Exception):
    """The check's overall budget is spent: it ends with a not-judged verdict, never a kill."""


class BridgeError(Exception):
    """The host answered with a reject: the call ran and failed."""


class Run:
    def __init__(self, rc, out):
        self.rc, self.out = rc, out

    @property
    def ok(self):
        return self.rc == 0

    def __str__(self):
        return self.out

    def __repr__(self):
        return f"Run(rc={self.rc}, out={self.out!r})"


def su_cmd(cmd):
    """The `adb shell` string that runs cmd as root: plain su -c '...' when cmd has no ', else base64 (su-quote.sh)."""
    if "'" not in cmd:
        return f"su -c '{cmd}'"
    b = base64.b64encode(cmd.encode()).decode()
    return f"su -c 'eval \"$(echo {b} | base64 -d)\"'"


# The host call as the page makes it (base.sh hcall_once): our own id, the page's resolve/reject hooked for that id only.
BRIDGE_JS = ("new Promise((ok,no)=>{const h=window.__powosHost,P=window.PowosHost;if(!h||!P||!P.postMessage)"
             "return no('no bridge');const r=h.resolve,j=h.reject,id=%d+Math.floor(Math.random()*9000);"
             "const done=f=>v=>{h.resolve=r;h.reject=j;f(v)};h.resolve=(i,v)=>i===id?done(ok)(v):r(i,v);"
             "h.reject=(i,m)=>i===id?done(no)(m):j(i,m);setTimeout(()=>done(no)('no answer'),%d);"
             "P.postMessage(JSON.stringify([id,%s,JSON.stringify(%s)]))})")
WRAP_JS = ("Promise.resolve().then(()=>(%s)).then(v=>JSON.stringify({v:v===undefined?null:v}),"
           "e=>JSON.stringify({e:String(e&&e.message||e)}))")


class Phone:
    def __init__(self, adb=None, cdp=None, idle=None, shot=None, timeout=None, log=None):
        self.adb = adb or os.environ.get("A") or os.path.join(TOOLS, "adb.sh")
        self.cdp = cdp or os.environ.get("POWCHECK_CDP") or os.path.join(TOOLS, "cdp.sh")
        self.idle_sh = idle or os.environ.get("POWCHECK_IDLE") or os.path.join(TOOLS, "idle.sh")
        self.shot_sh = shot or os.environ.get("POWCHECK_SHOT") or os.path.join(TOOLS, "shot.sh")
        self.timeout = timeout or int(os.environ.get("POWCHECK_T", "60"))
        self.log = log or (lambda m: None)
        self.t0 = time.time()
        self.warm_pages = set()
        self.deadline = None  # epoch; set by Check(budget_s=...): every call is capped at what's left of it

    # --- adb -----------------------------------------------------------------------------------------------------
    def left(self):
        return None if self.deadline is None else self.deadline - time.time()

    def _cap(self, timeout):
        t, r = timeout or self.timeout, self.left()
        if r is not None:
            if r <= 0:
                raise OverBudget("no time left")
            t = min(t, r)
        return t

    def _run(self, argv, timeout=None, stdin=None):
        timeout = self._cap(timeout)
        try:
            p = subprocess.run(argv, input=stdin, capture_output=True, timeout=timeout,
                               start_new_session=True)
        except subprocess.TimeoutExpired:
            return Run(124, "")
        return Run(p.returncode, p.stdout.decode(errors="replace").replace("\r", "").rstrip("\n"))

    def shell(self, cmd, timeout=None):
        if isinstance(cmd, (list, tuple)):
            cmd = shlex.join(str(c) for c in cmd)
        return self._run([self.adb, "shell", cmd], timeout)

    def root(self, cmd, timeout=None):
        if isinstance(cmd, (list, tuple)):
            cmd = shlex.join(str(c) for c in cmd)
        return self._run([self.adb, "shell", su_cmd(cmd)], timeout)

    def now(self):
        """The phone's clock, epoch seconds (int), or None."""
        r = self.shell("date +%s")
        return int(r.out) if r.out.strip().isdigit() else None

    def settings_get(self, ns, key):
        v = self.shell(["settings", "get", ns, key]).out.strip()
        return None if v in ("", "null") else v

    def settings_put(self, ns, key, value):
        """value None deletes it (a setting that wasn't set is never written back as the text "null")."""
        if value is None:
            return self.shell(["settings", "delete", ns, key])
        return self.shell(["settings", "put", ns, key, str(value)])

    def size(self):
        m = re.findall(r"(\d+)x(\d+)", self.shell("wm size").out)
        return (int(m[-1][0]), int(m[-1][1])) if m else (1116, 2484)

    # --- CDP and the bridge --------------------------------------------------------------------------------------
    def eval(self, page, js, timeout=None):
        # Our own timeout on cdp.sh (and CDP_TIMEOUT_S for cdp.ts inside it); never `cdp.sh list` (hangs >120 s on emu).
        t = self._cap(timeout)
        os.environ["CDP_TIMEOUT_S"] = str(max(5, int(t) - 2))
        r = self._run([self.cdp, "eval", page, WRAP_JS % js], t)
        try:
            s = json.loads(r.out)
            d = json.loads(s) if isinstance(s, str) else None
        except ValueError:
            d = None
        if not isinstance(d, dict) or not ({"v", "e"} & d.keys()):
            raise CdpError(f"{page}: rc={r.rc} {r.out[-200:]!r}")
        if "e" in d:
            raise BridgeError(d["e"])
        return d["v"]

    def warm(self, page, timeout=45):
        """A page's bridge answering at all (7afdd027: the emulator's hidden shade page gave "no answer" to its first
        calls for minutes, then answered): one cheap probe call (an unknown method - any answer, a reject too, proves
        the bridge is alive), retried with backoff inside the timeout and the budget. Not up -> PageNotReady."""
        if page in self.warm_pages:
            return
        end, gap, last = time.time() + timeout, 1.0, ""
        while True:
            try:
                self.eval(page, BRIDGE_JS % (910200, int(os.environ.get("POWCHECK_PROBE_MS", "4000")), '"powcheck.ping"', "[]"), timeout=15)
                break
            except BridgeError as e:
                if str(e) != "no answer":
                    break
                last = "no answer"
            except CdpError as e:
                last = str(e)
            r = self.left()
            if time.time() + gap > end or (r is not None and r < gap + 5):
                raise PageNotReady(f"page not ready: {page}'s bridge ({last})")
            time.sleep(gap)
            gap = min(gap * 2, 8)
        self.warm_pages.add(page)

    def bridge(self, method, args=(), page="home", fn=None, tries=4, wait_ms=20000):
        if not isinstance(args, (list, tuple)):
            raise TypeError(f"bridge({method}): args must be the call's argument LIST, got {type(args).__name__}")
        self.warm(page)
        js = BRIDGE_JS % (910300, wait_ms, json.dumps(method), json.dumps(list(args)))
        if fn:
            js = f"({js}).then({fn})"
        err = None
        for i in range(tries):
            try:
                return self.eval(page, js)
            except BridgeError as e:  # a host reject is final; only the bridge's own timeout is tried again
                if str(e) != "no answer":
                    raise
                err = e
            except CdpError as e:
                err = e
            self.log(f"bridge {method}: try {i + 1}: {err}")
            time.sleep(float(os.environ.get("POWCHECK_RETRY_S", "2")))
        raise err

    def wait(self, fn, timeout=10, every=0.5):
        """The ONE way a check waits (no fixed sleeps): fn() polled until truthy -> its value; None at the timeout
        (or at the budget's end, whichever is first). A transport miss / reject in fn counts as not yet."""
        end = time.time() + timeout
        if self.deadline is not None:
            end = min(end, self.deadline)
        while True:
            try:
                v = fn()
            except (CdpError, BridgeError):
                v = None
            if v:
                return v
            if time.time() >= end:
                return None
            time.sleep(every)

    # --- notifications (the SHELL user's: as root `cmd notification post` lists under no package, 2f7e6f20) ----------
    def notif_post(self, tag, title, text):
        """Posts as the shell user (com.android.shell), as the phone's adb shell does. The emulator's adb shell is root
        (emu.sh root_up), and a root post is refused ("Cannot fix notification ... NameNotFoundException: root"), so
        nothing is listed (12-03 focus-modes on the AVD) - there it goes through su as uid 2000."""
        cmd = shlex.join(["cmd", "notification", "post", "-t", title, tag, text])
        if self.shell("id -u").out.strip() == "0":
            return self.shell(["su", "2000", "-c", cmd])
        return self.shell(cmd)

    def notif_keys(self, tag, page="shade"):
        items = self.bridge("notifications.list", [], page=page) or {}
        out = []
        for n in items.get("items", []) if isinstance(items, dict) else []:
            p = str(n.get("key", "")).split("|")
            if len(p) > 3 and p[1] == "com.android.shell" and p[3] == tag:
                out.append(n["key"])
        return out

    def notif_dismiss(self, tag, page="shade"):
        keys = self.notif_keys(tag, page)
        for k in keys:
            self.bridge("notifications.dismiss", [k], page=page)
        return len(keys)

    # --- PowOS's screensaver (three ways, each checked on its own; was dream.sh) -----------------------------------
    DREAM = "com.powos.app/dev.omalauncher.shell.PowosDozeService"

    def dream_line(self):
        m = re.search(r"mCurrentDream=.*", self.shell("dumpsys dreams").out)
        return m.group(0) if m else ""

    def dream_on(self):
        return "PowosDozeService" in self.dream_line()

    def dream_start(self, comp=DREAM, wait_s=6, timeout_wait_s=25):
        """-> (True, how) or (False, why). The caller restores screensaver_*; dream_restore() undoes the timeout way."""
        self.settings_put("secure", "screensaver_components", comp)
        self.settings_put("secure", "screensaver_enabled", 1)
        self.shell("input keyevent KEYCODE_WAKEUP")
        why = []
        o = self.root("cmd dreams start-dreaming").out
        if self.wait(self.dream_on, wait_s):
            return True, "root cmd dreams start-dreaming"
        why.append(f"cmd dreams start-dreaming (root): {o[:80] or 'no output'}")
        o = self.shell("am start -W -n com.android.systemui/.Somnambulator").out
        if self.wait(self.dream_on, wait_s):
            return True, "SystemUI Somnambulator"
        why.append(f"Somnambulator: {o[:80] or 'no output'}")
        self._dream_saved = (self.settings_get("secure", "screensaver_activate_on_sleep"),
                             self.settings_get("system", "screen_off_timeout"))
        self.settings_put("secure", "screensaver_activate_on_sleep", 1)
        self.settings_put("system", "screen_off_timeout", 10000)
        self.shell("input keyevent KEYCODE_WAKEUP")
        if self.wait(self.dream_on, timeout_wait_s):
            return True, "screen timeout while charging"
        why.append(f"screen timeout: no dream in {timeout_wait_s} s; {self.dream_line()}")
        return False, "; ".join(why)

    def dream_restore(self):
        s = getattr(self, "_dream_saved", None)
        if s:
            self.settings_put("secure", "screensaver_activate_on_sleep", s[0])
            self.settings_put("system", "screen_off_timeout", s[1])
            self._dream_saved = None

    def dream_stop(self):
        if not self.dream_on():
            return True
        self.root("cmd dreams stop-dreaming")
        if self.wait(lambda: not self.dream_on(), 2, 0.5):
            return True
        self.shell("input keyevent KEYCODE_BACK")
        return bool(self.wait(lambda: not self.dream_on(), 3, 0.5))

    def charging(self):
        return bool(re.search(r"(AC|USB|Wireless|Dock) powered: true", self.shell("dumpsys battery").out))

    # --- PowOS's own timer ---------------------------------------------------------------------------------------
    def timer_start(self, name, seconds=60):
        return self.bridge("system.tool", ["timer_start", {"seconds": seconds, "name": name}])

    def timer_cancel(self, name):
        return self.bridge("system.tool", ["timer_cancel", {"name": name}])

    # --- app tasks -----------------------------------------------------------------------------------------------
    def task_open(self, component, mode=None):
        cmd = ["am", "start", "-W"] + (["--windowingMode", str(mode)] if mode else []) + ["-n", component]
        return self.shell(cmd)

    def task_mode(self, pkg):
        """-> (taskId, windowing mode name) of pkg's top task, or None. From `am stack list` (root: all users)."""
        for line in self.root("am stack list").out.splitlines():
            if re.search(r"taskId=\d+: " + re.escape(pkg) + r"[/ ]", line):
                tid = re.search(r"taskId=(\d+)", line).group(1)
                m = re.search(r"(?:windowingMode|mode)=(\w+)", line)
                return int(tid), (m.group(1) if m else "unknown")
        return None

    def task_close(self, pkg):
        t = self.task_mode(pkg)
        if t:
            self.root(["am", "stack", "remove", str(t[0])])
        return t is not None

    # --- where the check runs: get there AND confirm it, or say not-judged ---------------------------------------------
    def screen(self):
        """'inner' / 'cover' from wm size (queue.sh screen_now's sizes), else ''."""
        w, h = self.size()
        return {(2268, 2440): "inner", (2440, 2268): "inner", (1116, 2484): "cover", (2484, 1116): "cover"}.get((w, h), "")

    def pin_locked(self):
        """The keyguard up AND secure - a PIN/pattern/password (window-lock.sh pin_locked: the current user's
        deviceLocked=1 in `dumpsys trust`, or the policy's keyguard "showing=true" + "secure=true"). `wm dismiss-keyguard`
        then only raises the PIN pad over the lock face and leaves it up; the PIN is the user's, never entered."""
        if re.search(r"\(current\).*deviceLocked=1", self.shell("dumpsys trust").out):
            return True
        w = self.shell("dumpsys window policy").out
        return bool(re.search(r"(?m)^ *showing=true", w) and re.search(r"(?m)^ *secure=true", w))

    def front(self):
        """The resumed activity's component ("pkg/.Activity"), or ''."""
        m = re.search(r"(?:mResumedActivity|topResumedActivity)[:=].*? (\S+/\S+)", self.shell("dumpsys activity activities").out)
        return m.group(1).rstrip("}") if m else ""

    def page_visible(self, page):
        try:
            return self.eval(page, "document.visibilityState==='visible'&&!document.hidden") is True
        except (CdpError, BridgeError):
            return False

    HOME = "com.powos.app/andro.marchy.HomeShell"

    def be_on(self, page=None, app=None, screen=None, timeout=15):
        """Get the phone to a place and CONFIRM it. -> (True, where) or (False, why). screen inner|cover (forced via
        cmd device_state; the caller's cleanup gets device_state_reset), page 'home' (home in front: HOME intent) or
        any page (visible over CDP), app <pkg> (its activity resumed in front)."""
        if screen:
            if self.screen() != screen:
                # Marked as the tools' own input (powos-selfinput, window-lock.sh/idle.sh): the panels' resume moves the
                # touch IRQs with no finger, which touched() would otherwise read as the user.
                self.root("echo $(( $(date +%s) + 8 )) > /data/local/tmp/powos-selfinput; "
                          f"cmd device_state state {3 if screen == 'inner' else 0}")
                if not self.wait(lambda: self.screen() == screen, timeout):
                    return False, f"needs the {screen} screen (on '{self.screen()}' after cmd device_state)"
        if page == "home":
            if not self.front().startswith(self.HOME):
                # A PIN phone's keyguard isn't dismissed (it would leave the PIN pad up): home can't be reached.
                if self.pin_locked():
                    return False, f"{PIN_WHY} (never entered) - home can't be reached"
                self.shell("cmd statusbar collapse; wm dismiss-keyguard; am start -a android.intent.action.MAIN "
                           "-c android.intent.category.HOME -p com.powos.app")
            if not self.wait(lambda: self.front().startswith(self.HOME), timeout):
                return False, f"home isn't in front ({self.front() or 'nothing resumed'})"
        if page and not self.wait(lambda: self.page_visible(page), timeout):
            return False, f"the {page} page isn't visible"
        if app and not self.wait(lambda: self.front().startswith(app + "/"), timeout):
            return False, f"{app} isn't in front ({self.front()})"
        return True, " ".join(x for x in (screen, page, app) if x)

    def device_state_reset(self):
        return self.root("cmd device_state state reset").out

    # --- logcat --------------------------------------------------------------------------------------------------
    def log_mark(self):
        """A marker for logcat_since: the phone's time, logcat -T's own format."""
        return self.shell("date '+%m-%d %H:%M:%S.000'").out.strip()

    def logcat_since(self, mark, tags=()):
        cmd = ["logcat", "-d", "-T", mark] + (["-s"] + list(tags) if tags else [])
        return self.root(cmd).out

    def focus_taken(self, seconds):
        """Another computer's test brought up a display of its own in the last [seconds]: "" or its focus line. Android
        moves the input focus - and so the keyboard - to that display (12-23 11:51: openbc2's test, scrcpy --new-display,
        closed the keyboard of ww-kb-button mid-run). SecondaryDisplayLauncher starts only on such a display, none of ours."""
        out = self.root("logcat -d -b events -s input_focus -T \"$(date -d @$(( $(date +%s) - " + str(int(seconds)) +
                        " )) '+%m-%d %H:%M:%S.000')\"").out or ""
        return next((ln for ln in out.splitlines() if "Focus entering" in ln and "SecondaryDisplayLauncher" in ln), "")

    # --- the user ------------------------------------------------------------------------------------------------
    def idle(self):
        """-> (idle seconds or None, screen state)"""
        out = self._run([self.idle_sh], 40).out
        self.idle_unread = "unread" in out
        i = re.search(r"idle=(\d+)", out)
        s = re.search(r"screen=(\w+)", out)
        return (int(i.group(1)) if i else None), (s.group(1) if s else "")

    def touched(self):
        """A real touch since this Phone began (idle shorter than our run)."""
        # A look the link dropped reads as idle=0 (" unread"): asked again, and with no answer it is no touch (12-25
        # 11:27: a run stopped as "a real touch" on a phone nobody had touched for 1.8 h). The run's age is read first:
        # the answer takes seconds on a slow link.
        i = scr = None
        for _ in range(2):
            age = time.time() - self.t0
            i, scr = self.idle()
            if not self.idle_unread:
                break
        return bool(scr) and i is not None and i < age

    # --- screenshots ---------------------------------------------------------------------------------------------
    def shot(self, path):
        r = self._run([self.shot_sh, path], 60)
        return path if r.rc == 0 and os.path.exists(path) else None


# --- PNG (8-bit gray/RGB/RGBA, non-interlaced: what screencap writes) ----------------------------------------------
def read_png(path):
    """-> (w, h, rows) where rows[y] is a bytes of RGB triples."""
    data = open(path, "rb").read()
    if data[:8] != b"\x89PNG\r\n\x1a\n":
        raise ValueError("not a PNG")
    pos, idat, w = 8, b"", 0
    while pos < len(data):
        ln, typ = struct.unpack(">I4s", data[pos:pos + 8])
        body = data[pos + 8:pos + 8 + ln]
        if typ == b"IHDR":
            w, h, depth, ctype, _, _, inter = struct.unpack(">IIBBBBB", body)
            if depth != 8 or inter or ctype not in (0, 2, 6):
                raise ValueError(f"unsupported PNG (depth {depth}, type {ctype}, interlace {inter})")
            bpp = {0: 1, 2: 3, 6: 4}[ctype]
        elif typ == b"IDAT":
            idat += body
        pos += 12 + ln
    raw, stride, prev, rows, o = zlib.decompress(idat), w * bpp, bytearray(w * bpp), [], 0
    for _ in range(h):
        f, line = raw[o], bytearray(raw[o + 1:o + 1 + stride])
        o += 1 + stride
        for i in range(stride):
            a = line[i - bpp] if i >= bpp else 0
            b, c = prev[i], (prev[i - bpp] if i >= bpp else 0)
            if f == 1:
                line[i] = (line[i] + a) & 255
            elif f == 2:
                line[i] = (line[i] + b) & 255
            elif f == 3:
                line[i] = (line[i] + (a + b) // 2) & 255
            elif f == 4:
                p = a + b - c
                pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                line[i] = (line[i] + (a if pa <= pb and pa <= pc else b if pb <= pc else c)) & 255
        prev = line
        if bpp == 3:
            rows.append(bytes(line))
        elif bpp == 4:
            rows.append(bytes(v for j in range(0, stride, 4) for v in line[j:j + 3]))
        else:
            rows.append(bytes(v for g in line for v in (g, g, g)))
    return w, h, rows


def _px(img, rect):
    w, h, rows = img
    x, y, rw, rh = rect
    for yy in range(max(0, y), min(h, y + rh)):
        r = rows[yy]
        for xx in range(max(0, x), min(w, x + rw)):
            yield r[3 * xx:3 * xx + 3]


def region_stats(path, rect):
    """{n, dominant: share of the most common colour, edges: share of pixels differing (>24) from the right one}"""
    img = read_png(path)
    counts, n = {}, 0
    for p in _px(img, rect):
        counts[p] = counts.get(p, 0) + 1
        n += 1
    w, h, rows = img
    x, y, rw, rh = rect
    e = t = 0
    for yy in range(max(0, y), min(h, y + rh)):
        r = rows[yy]
        for xx in range(max(0, x), min(w, x + rw) - 1):
            t += 1
            if sum(abs(r[3 * xx + k] - r[3 * xx + 3 + k]) for k in range(3)) > 24:
                e += 1
    return {"n": n, "dominant": (max(counts.values()) / n) if n else 0.0, "edges": (e / t) if t else 0.0}


def region_diff(a, b, rect, thresh=24):
    """Share of the rect's pixels that differ (sum of |dRGB| > thresh) between two screenshots."""
    pa, pb = list(_px(read_png(a), rect)), list(_px(read_png(b), rect))
    n = min(len(pa), len(pb))
    d = sum(1 for i in range(n) if sum(abs(pa[i][k] - pb[i][k]) for k in range(3)) > thresh)
    return d / n if n else 0.0


# --- verdicts and cleanup ------------------------------------------------------------------------------------------
class Check:
    """One check run: verdict lines, exit codes, and the cleanup registry.
    codes: the check's own exit codes (defaults: pass 0, fail 1, skip 0, notnow 3, env 5) - migrated checks keep theirs."""

    def __init__(self, name, out=None, codes=None, phone=None, budget_s=None):
        self.name, self.out, self.fails, self.cur = name, out, 0, ""
        self.codes = {"pass": 0, "fail": 1, "skip": 0, "notnow": 3, "env": 5, **(codes or {})}
        self.phone = phone or Phone(log=self.log)
        self._undo = []
        if out:
            os.makedirs(out, exist_ok=True)
        atexit.register(self.run_cleanup)
        for s in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
            signal.signal(s, lambda n, f: sys.exit(128 + n))
        budget_s = float(os.environ.get("POWCHECK_BUDGET_S") or budget_s or 0) or None  # override: tests, a slow lane
        self.budget = budget_s
        if budget_s:
            # Every call capped at what's left (Phone._cap); a hung local step still ends here, 10 s later, as a verdict.
            self.phone.deadline = time.time() + budget_s
            signal.signal(signal.SIGALRM, lambda n, f: (_ for _ in ()).throw(OverBudget("alarm")))
            signal.alarm(int(budget_s) + 10)
        sys.excepthook = self._crash

    def _crash(self, typ, e, tb):
        if issubclass(typ, OverBudget):
            self._end("notnow", f"STOP: {self.name}: over its {self.budget:g} s budget in step '{self.cur}' - not judged")
        if issubclass(typ, CdpError):
            self._end("notnow", f"INVALID: {self.name}: {e} (step '{self.cur}') - not judged")
        if issubclass(typ, (KeyboardInterrupt, SystemExit)):
            return sys.__excepthook__(typ, e, tb)
        import traceback
        traceback.print_exception(typ, e, tb)
        # A crash of the check is the check's bug, never a product FAIL: INVALID (queue.sh: not judged, retried and
        # capped as "FAIL precondition").
        self._end("notnow", f"INVALID: {self.name}: check error in step '{self.cur}': {typ.__name__}: {e}")

    def log(self, msg):
        print(msg, flush=True)
        if self.out:
            with open(os.path.join(self.out, "log.txt"), "a") as f:
                f.write(msg + "\n")

    def cleanup(self, fn, what=""):
        """Register an undo; LIFO on any exit. Returns fn, so `c.cleanup(lambda: ...)` reads inline."""
        self._undo.append((fn, what or getattr(fn, "__name__", "cleanup")))
        return fn

    def run_cleanup(self):
        # Undo gets its own grace past the budget (an over-budget end must still put the user's things back).
        if self._undo and self.phone.deadline is not None:
            self.phone.deadline = time.time() + 30
            signal.alarm(45)
        while self._undo:
            fn, what = self._undo.pop()
            try:
                r = fn()
                if r is not None:
                    self.log(f"cleanup {what}: {r}")
            except Exception as e:  # one failed undo never stops the others
                self.log(f"cleanup {what}: failed ({e})")

    def step(self, name):
        self.cur = name
        self.log(f"== {name}")

    def be_on(self, page=None, app=None, screen=None, timeout=15):
        """Phone.be_on, and not there = a not-judged verdict ("INVALID: needs the inner screen" lets the queue's
        virtual fold run it again on the right one). A forced fold is reset at the end."""
        if screen:
            self.cleanup(self.phone.device_state_reset, "fold reset")
        ok, why = self.phone.be_on(page, app, screen, timeout)
        if not ok:
            self._end("notnow", f"INVALID: {self.name}: {why}")
        return why

    def pass_(self, msg):
        self.log(f"PASS: {msg}")

    def fail(self, msg):
        self.fails += 1
        self.log(f"FAIL: {msg}")

    def check(self, cond, ok_msg, fail_msg):
        (self.pass_ if cond else self.fail)(ok_msg if cond else fail_msg)
        return bool(cond)

    def _end(self, kind, line):
        signal.alarm(0)
        self.log(line)
        self.run_cleanup()
        sys.exit(self.codes[kind])

    def skip(self, msg):
        self._end("skip", f"SKIP: {msg}")

    def env(self, msg):
        self._end("env", f"ENV: {msg}")

    def notnow(self, msg):
        self._end("notnow", f"STOP: {msg}")

    def stop_if_touched(self, where):
        if self.phone.touched():
            self.phone.shell("input motionevent CANCEL 1 1")
            self.notnow(f"a real touch at {where} - not judged")

    def result(self, summary):
        if self.fails == 0:
            self._end("pass", f"PASS: {summary}")
        other = self.phone.focus_taken(time.time() - self.phone.t0)
        if other:
            self.notnow(f"another computer's test took the phone's focus during the run ({other[:14].strip()}) - not judged")
        self._end("fail", f"FAIL: {self.fails} step(s) failed")


# --- CLI: one primitive per call, for bash checks ------------------------------------------------------------------
USAGE = """powcheck.py <command> [args]   (prints the answer; JSON for objects; rc 0 ok, 1 no/false, 2 usage, 4 transport)
  eval <page> <js>                    the value (strings raw, others JSON)
  bridge <method> <json-args-list> [page] [js-fn]
  wait <page> <js> <timeout_s>        until the js is truthy; rc 1 at the timeout
  root <cmd> | shell <cmd>            the phone's output, its rc
  notif-post <tag> <title> <text> | notif-keys <tag> | notif-dismiss <tag>
  dream-start [comp] | dream-on | dream-stop
  timer-start <name> [s] | timer-cancel <name>
  task-open <component> [mode] | task-mode <pkg> | task-close <pkg>
  log-mark | logcat-since <mark> [tag...]
  screen                              inner|cover (wm size), rc 1 if neither
  be-on [screen=inner|cover] [page=P] [app=PKG] [timeout=S]   get there and confirm; rc 1 + why if not there
  idle | shot <out.png> | region-stats <png> x y w h | region-diff <a.png> <b.png> x y w h"""


def _print(v):
    if v is None:
        return
    print(v if isinstance(v, str) else json.dumps(v))


def main(argv):
    if not argv or argv[0] in ("help", "-h", "--help"):
        print(USAGE)
        return 0 if argv else 2
    p, c, a = Phone(log=lambda m: print(m, file=sys.stderr)), argv[0], argv[1:]
    ints = lambda xs: [int(x) for x in xs]  # noqa: E731
    try:
        if c == "eval":
            _print(p.eval(a[0], a[1]))
        elif c == "bridge":
            args = json.loads(a[1]) if len(a) > 1 else []
            _print(p.bridge(a[0], args, a[2] if len(a) > 2 else "home", a[3] if len(a) > 3 else None))
        elif c == "wait":
            v = p.wait(lambda: p.eval(a[0], a[1]), float(a[2]))
            _print(v)
            return 0 if v else 1
        elif c in ("root", "shell"):
            r = getattr(p, c)(a[0])
            _print(r.out)
            return r.rc
        elif c == "notif-post":
            _print(p.notif_post(*a[:3]).out)
        elif c == "notif-keys":
            _print("\n".join(p.notif_keys(a[0])))
        elif c == "notif-dismiss":
            _print(f"dismissed {p.notif_dismiss(a[0])}")
        elif c == "dream-start":
            ok, how = p.dream_start(*a[:1])
            _print(how)
            return 0 if ok else 1
        elif c == "dream-on":
            return 0 if p.dream_on() else 1
        elif c == "dream-stop":
            return 0 if p.dream_stop() else 1
        elif c == "timer-start":
            _print(p.timer_start(a[0], int(a[1]) if len(a) > 1 else 60))
        elif c == "timer-cancel":
            _print(p.timer_cancel(a[0]))
        elif c == "task-open":
            _print(p.task_open(*a[:2]).out)
        elif c == "task-mode":
            t = p.task_mode(a[0])
            _print(f"{t[0]} {t[1]}" if t else None)
            return 0 if t else 1
        elif c == "task-close":
            return 0 if p.task_close(a[0]) else 1
        elif c == "log-mark":
            _print(p.log_mark())
        elif c == "logcat-since":
            _print(p.logcat_since(a[0], a[1:]))
        elif c == "screen":
            v = p.screen()
            _print(v)
            return 0 if v else 1
        elif c == "be-on":
            kw = dict(x.split("=", 1) for x in a)
            ok, why = p.be_on(kw.get("page"), kw.get("app"), kw.get("screen"), float(kw.get("timeout", 15)))
            _print(why)
            return 0 if ok else 1
        elif c == "idle":
            i, s = p.idle()
            _print(f"idle={i} screen={s}")
        elif c == "shot":
            return 0 if p.shot(a[0]) else 1
        elif c == "region-stats":
            _print(region_stats(a[0], ints(a[1:5])))
        elif c == "region-diff":
            _print(f"{region_diff(a[0], a[1], ints(a[2:6])):.4f}")
        else:
            print(USAGE, file=sys.stderr)
            return 2
    except (IndexError, ValueError, TypeError) as e:
        print(f"powcheck {c}: {e}", file=sys.stderr)
        return 2
    except CdpError as e:
        print(f"ERR transport: {e}", file=sys.stderr)
        return 4
    except BridgeError as e:
        print(f"ERR {e}")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
