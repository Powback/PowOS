#!/usr/bin/env python3
"""ww-resize.py [OUT] - the body of ww-resize.sh (its shim takes the window lock and runs this), on lib/powcheck.py.
N4 of docs/WEB_WINDOWS.md "Native-glued windows": a web window resizes with no perf drop and no rendering issue (the
user, 11-07: "I should be able to resize it flawlessly with no perf drop and no rendering issues ever"). For Kate,
Dolphin (Linux, KWin's buffers) and Calculator (Android, its VirtualDisplay), each opened by THIS check through home's
launch path (a window the user already had is never moved or resized), then an EDGE drag (right edge, 300 px in and
back) and a CORNER drag (bottom right, 300x200 px in and back) at user speed (input swipe, 700 ms a way):
  stats pass   home's frames on the display over each way (SurfaceFlinger --latency of home's buffer layer): MISSED
               vsyncs (a gap of k periods under 100 ms = k-1 missed; at most MISS_MAX a way), each "late" (home's buffer not
               GPU-done 2 ms before it) or "held" (ready, shown later); gfxinfo jank (informative); the window's own
               content layer; KWin's "window task N frames: C commits, D drawn" (a commit KWin never drew = a lost
               frame) and "resized:" lines; the host's "resize: R relayouts" lines; per way a perfetto trace read by
               resize-trace.py (the layer that owns the misses; other processes busy over half the drag named).
  record pass  screenrecord over the same gesture: a BLANK frame in the part of the body that stays inside the window
               (budget 0).
  diagnostic   a slow replay with a device-side watcher (resize-first-match.sh) and resize-state.js/.py: the window
               keeps its corner radius through ONE confirmed resize.
  closed       each Linux window's layers are gone from SurfaceFlinger within 3 s of its close.
FAIL = more than MISS_MAX missed shell vsyncs in a way while the finger moves, a blank frame, a commit KWin never drew, a drag that didn't resize
the window, the diagnostic's radius, a closed window's layer left. Everything about the CHECK (no safe zone, an
unconfirmed diagnostic capture, the budget spent before a gesture could be measured) is not judged (exit 3), never a
FAIL. Env: WWR_APPS="kate dolphin calc" (any subset; queue one a job), WWR_GESTURES="edge corner", WWR_REC=0,
WWR_TRACE=0, WWR_DIAGNOSTIC_ONLY=1, WWR_BUDGET_S (270).
Exit 0 PASS, 1 FAIL, 3 not judged (folded / touched / a game up / over budget / inconclusive), 5 ENV.
Migrated 12-01 from ww-resize.sh (35 days: 18 check FAILs - INCONCLUSIVE diagnostics and "budget: not measured"
counted as FAILs - and 81 not-judged tries, 21 of them "SKIP folded": now be_on(screen=inner) forces the inner screen).
Every fixed sleep is a wait on state (body live and still, KWin's next frame line, screenrecord running, layers gone),
each with its own deadline inside the budget."""
import glob
import json
import os
import re
import signal
import subprocess
import sys
import time

HERE = os.environ.get("WWR_HERE") or os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "lib"))
from powcheck import CdpError, BridgeError, Check  # noqa: E402

T = os.path.dirname(HERE)
KLOG = "/run/powos-app/hyprland.log"
GESTURES = {"edge": (".ww-edge-e", -300, 0), "corner": (".ww-edge-se", -300, -200)}
# Diagnostic rejects that are the PRODUCT (resize-state.py): the rest are the capture's, not judged.
DIAG_PRODUCT = ("lost its corner radius",)
OWN = re.compile(r"com\.powos\.app|surfaceflinger|webview|system_server|app_process|logd|kwin|Xwayland|perfetto|traced|"
                 r"composer|allocator|android\.hardware", re.I)


# --- the decisions (pure: test/tier1/test-powcheck.py runs them without a phone) ------------------------------------
SWIPE_MS = 700


def finger(txt):
    """`way`'s clock line ("now at N nsecs" of /proc/timer_list, CLOCK_MONOTONIC as the frames' own; or /proc/uptime's
    seconds) read as the swipe returned -> the (first, last) ns the finger moved; None: not readable."""
    m = re.search(r"now at (\d+)", txt)
    end = int(m.group(1)) if m else None
    if end is None:
        m = re.match(r"\s*(\d+\.\d+)", txt)
        end = int(float(m.group(1)) * 1e9) if m else None
    return end and (end - (SWIPE_MS + 50) * 1000000, end)


# Of the ~75-85 vsyncs of a way. 0 until 12-25; the call was left to us then: 1-5 are not seen, 6-8 (a resize) still fail.
MISS_MAX = 5


# The page's side of a way: each size the windows took and each move of the finger, in the page's own clock (ms). A
# ResizeObserver and a push: no layout read, nothing of a frame's work.
HOLDS_JS = """(()=>{globalThis.__wwHolds?.stop();const n=[],now=()=>+performance.now().toFixed(1);
const ro=new ResizeObserver(()=>n.push(['s',now()]));document.querySelectorAll('.webwindow').forEach(e=>ro.observe(e));
const h=e=>n.push([e.type[7],e.type==='pointerup'?+e.timeStamp.toFixed(1):now()]);const T=['pointerdown','pointermove','pointerup'];
T.forEach(t=>addEventListener(t,h,{capture:true,passive:true}));
globalThis.__wwHolds={n,stop(){ro.disconnect();T.forEach(t=>removeEventListener(t,h,true))}};return 'ok'})()"""
HOLDS_READ = "(()=>{const h=globalThis.__wwHolds;if(!h)return '[]';h.stop();delete globalThis.__wwHolds;return JSON.stringify(h.n)})()"
UP_NS = 12_000_000  # the finger's up to `way`'s clock line: `input` exits (the phone's trace, 12-27: 10 ms)
HOLD_MS, HOLD_MOVES = 40, 4
START_MS = 50  # the finger's down to the first new size: a move away (10 ms) and its frame; longer is a slow start


def holds(log, end):
    """The page's log of a way (HOLDS_JS) -> [(from, to)] ns when the window kept its size on purpose: the finger moved
    on (HOLD_MOVES moves reached the page) and no size changed - the snap to a half, third or quarter of the screen
    (webwindows.tsx snapLen, 16 px each side). 12-27: the bench's window opens 378 px wide, a half is 374, so every drag
    back out ended with 100 ms of a window standing still, counted as 5-7 missed frames. A page that hangs gets no
    moves, so its gap stays a miss. The first span: before the finger's down, and up to START_MS after it, no size is due
    (the clock's 700 + 50 ms reach back before the down: home's last still frame to the first move counted as 5-12)."""
    log = [e for e in log if isinstance(e, list) and len(e) == 2]
    down = next((i for i, e in enumerate(log) if e[0] == "d"), None)
    up = next((i for i, e in enumerate(log) if e[0] == "u" and down is not None and i > down), None)
    if up is None:
        return []
    zero = end - UP_NS - log[up][1] * 1e6
    first = next((t for k, t in log[down:up] if k == "s"), log[up][1])
    out = [(zero + (log[down][1] - 100) * 1e6, zero + min(first, log[down][1] + START_MS) * 1e6)]
    at, moves = log[down][1], 0
    for kind, t in log[down + 1:up + 1]:
        if kind == "m":
            moves += 1
            continue
        if t - at >= HOLD_MS and moves >= HOLD_MOVES:
            out.append((zero + at * 1e6, zero + t * 1e6))
        at, moves = t, 0
    return out


def page_log(txt):
    """The page's log as read, or none."""
    try:
        log = json.loads(txt)
        return log if isinstance(log, list) else []
    except ValueError:
        return []


SHOWN_NS = 25_000_000  # a page frame's size to its frame on the screen


def unheld(x, y, held):
    """The part (ns) of the gap between two frames shown at x and y that no hold explains. A hold's last size is on the
    screen SHOWN_NS after the page set it, its next one by two frames past that."""
    spans = [(a + SHOWN_NS, b + SHOWN_NS + 16_700_000) for a, b in held]
    hit = [(a, b) for a, b in spans if x < b and y > a]
    if not hit:
        return y - x
    return max(0, min(a for a, _ in hit) - x) + max(0, y - max(b for _, b in hit))


def frames(lat, moving=None, held_on_purpose=()):
    """SurfaceFlinger --latency text -> (presented, missed vsyncs, longest gap in motion ms, late, held). [moving]: only
    the frames shown between these two times, every gap between them a miss (12-25: without it half the count was
    home's frames after the finger lifted, up to 36 s of them on a slow link). Without it gaps over 100 ms are idle.
    [held_on_purpose]: [holds]' spans, whose frames aren't due."""
    rows = [ln.split() for ln in lat.splitlines() if ln.strip()]
    if not rows:
        return (0, 0, 0.0, 0, 0)
    try:
        p = int(rows[0][0]) or 8333333
    except ValueError:
        p = 8333333
    a = sorted((tuple(map(int, r)) for r in rows[1:] if len(r) == 3 and all(x.isdigit() for x in r)
                and 0 < int(r[1]) < (1 << 62)), key=lambda r: r[1])
    if moving:
        a = [r for r in a if moving[0] <= r[1] <= moving[1]]
    miss = late = held = 0
    mx = 0
    for x, y in zip(a, a[1:]):
        g = unheld(x[1], y[1], held_on_purpose)
        if moving or g < 100e6:
            k = max(0, round(g / p) - 1)
            miss += k
            mx = max(mx, g)
            for j in range(1, k + 1):
                if y[2] < x[1] + j * p - 2e6:
                    held += 1
                else:
                    late += 1
    return (len(a), miss, round(mx / 1e6, 1), late, held)


def kwin_frames(lines):
    """KWin's log lines -> (commits, drawn) summed over its "frames: last 5 s C commits, D drawn" lines."""
    c = d = 0
    for m in re.finditer(r"frames: last 5 s (\d+) commits, (\d+) drawn", lines):
        c, d = c + int(m.group(1)), d + int(m.group(2))
    return c, d


DRAWN_MS = 50


def kwin_lost(lines):
    """The KWin frame lines where a window's change stayed undrawn: none drawn, or drawn over DRAWN_MS late (p90).

    Not commits > drawn: KWin counts every damage signal of a window, several fall in one drawn frame, and that frame
    shows them all (Dolphin 12-26: 114 commits in 57 frames, each drawn within 20 ms, read as half its frames lost)."""
    return [m.group(0) for m in
            re.finditer(r"frames: last 5 s (\d+) commits, (\d+) drawn[^\n]*?p90 (\d+) ms", lines)
            if int(m.group(1)) > 0 and (int(m.group(2)) == 0 or int(m.group(3)) > DRAWN_MS)]


def resized(b0, b1, dx, dy):
    """The drag resized THIS window: its body's size followed the finger at least half its way (dx, dy < 0 = in)."""
    if not b0 or not b1:
        return False
    ow = (b0[2] - b0[0]) - (b1[2] - b1[0])
    oh = (b0[3] - b0[1]) - (b1[3] - b1[1])
    return ow * 2 >= -dx and oh * 2 >= -dy


def cpu_load(summary, app, prefix):
    """Processes outside the shell's own pipeline (and the app under test) busy for over half of a way's drag, from
    resize-trace.py's "CPU over the drag (D ms): name ms, ..." lines -> "name N ms of D ms; ..." or ""."""
    own = re.compile(OWN.pattern + "|" + re.escape(app), re.I)
    out = []
    for ln in summary.splitlines():
        if not (ln.startswith(prefix + " ") and " trace: CPU over the drag" in ln):
            continue
        m = re.search(r"CPU over the drag \((\d+) ms\): (.*)", ln)
        d = int(m.group(1))
        for part in m.group(2).split(", "):
            name, _, ms = part.rpartition(" ")
            if ms.isdigit() and int(ms) * 2 > d and not own.search(name):
                out.append(f"{name} {ms} ms of {d} ms")
    return "; ".join(dict.fromkeys(out))


def cut(sf, name):
    """Layer [name]'s buffer "WxH" and the "wxh" of it SurfaceFlinger ([sf], its dump) shows, when a layer above crops it."""
    for ly in re.split(r"\n(?=  Layer \[)", sf):
        if name not in ly.split("\n", 1)[0]:
            continue
        buf = re.search(r"geomBufferSize=\[0 0 (\d+) (\d+)\]", ly)
        bnd = re.search(r"geomLayerBounds=\[\S+ \S+ ([\d.]+) ([\d.]+)\]", ly)
        if buf and bnd and any(float(b) < int(a) - 2 for a, b in zip(buf.groups(), bnd.groups())):
            return "x".join(buf.groups()), "x".join(str(round(float(b))) for b in bnd.groups())
    return None


def limited(summary, prefix):
    """resize-trace.py's "limiter: ..." of either way's drag, or "": home held at 60 fps by ColorOS, not by its own work."""
    return next((ln.partition(" trace: limiter: ")[2] for ln in summary.splitlines() if ln.startswith(prefix + " ") and " trace: limiter: " in ln), "")


def blank_frames(rec):
    """record()'s line -> the blank-frame count (None: no frames to judge - the check's, not judged)."""
    m = re.search(r"(\d+) frames, (\d+) blank", rec)
    return int(m.group(2)) if m else None


def blank_count(fr, n):
    """Gray crops (bytes, n px each), the first before the drag -> (blank, changed >25%, worst diff). BLANK: the crop
    turned uniform where it showed content, or mostly black where it wasn't."""
    def stats(px):
        m = sum(px) / n
        return m, (sum((v - m) ** 2 for v in px) / n) ** .5, sum(1 for v in px if v < 10) / n
    ref = fr[0]
    _, rsd, rblack = stats(ref)
    blank = changed = 0
    worst = 0.0
    for px in fr[1:]:
        _, sd, black = stats(px)
        diff = sum(1 for a, b in zip(px, ref) if abs(a - b) > 48) / n
        worst = max(worst, diff)
        changed += diff > 0.25
        blank += (diff > 0.5 and sd < 6 and rsd >= 6) or (black > 0.5 and rblack < 0.2)
    return blank, changed, worst


def blank_scan(mp4, sample, sw):
    """The recording's frames, cropped to sample (l t r b device px), 96 px wide gray -> record()'s line."""
    l, t, r, b = sample
    pr = json.loads(subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
                                    "stream=width,height", "-of", "json", mp4], capture_output=True, text=True).stdout or "{}")
    vw = (pr.get("streams") or [{}])[0].get("width", 0)
    if not vw:
        return "no video"
    k = vw / sw
    cl, ct, cw, ch = int(l * k), int(t * k), max(8, int((r - l) * k)), max(8, int((b - t) * k))
    W = 96
    H = max(8, int(ch * W / cw))
    raw = subprocess.run(["ffmpeg", "-v", "error", "-i", mp4, "-vf", f"crop={cw}:{ch}:{cl}:{ct},scale={W}:{H},format=gray",
                          "-fps_mode", "passthrough", "-f", "rawvideo", "-"], capture_output=True)
    n = W * H
    fr = [raw.stdout[i:i + n] for i in range(0, len(raw.stdout) - n + 1, n)]
    if not fr:
        err = raw.stderr.decode(errors="replace").strip().splitlines()
        return f"no frames: crop {cw}x{ch}+{cl}+{ct} of {vw}: " + (err[-1][:160] if err else "ffmpeg gave no output")
    blank, changed, worst = blank_count(fr, n)
    return f"{len(fr)} frames, {blank} blank, {changed} changed >25%, worst diff {worst * 100:.0f}%"


def diag_class(line, rc):
    """resize-state.py's answer -> "valid" | "fail" (the product: radius lost) |
    "inconclusive" (the capture: not judged)."""
    if rc == 0 and line.startswith("VALID"):
        return "valid"
    return "fail" if any(s in line for s in DIAG_PRODUCT) else "inconclusive"


def end_kind(fails, unjudged):
    """The run's verdict: any measured FAIL stands; else something left unmeasured -> not judged; else PASS."""
    return "fail" if fails else ("notnow" if unjudged else "pass")


def gesture_cost(rec, trace, diag_only):
    """Seconds a gesture takes with its passes (the "time:" lines: ~25 s ways + ~10 s record + diagnostic)."""
    return 20 if diag_only else 30 + 10 * rec + 5 * trace


def diag_device_cmd(here, token, x1, y1, x2, y2):
    """The one device command string (adb shell -> su -c) of the diagnostic replay: a bounded device-side watcher
    (quote-free <token>_ACTIVE marker, 11-10 22:59/23:03) already listening before the slow swipe, SF dumped with
    device wall timestamps inside one confirmed resize, then the page's state lines."""
    first = open(os.path.join(here, "resize-first-match.sh")).read().rstrip("\n")  # as $(cat) gave it
    return (f"su -c '{first}\n"
            f"    ( resize_first_match \"{token}\" &&\n"
            "    { sleep 0.15; echo WWR_BEGIN $(date +%s%3N);\n"
            "      echo WWR_SF_BEGIN; dumpsys SurfaceFlinger; echo WWR_SF_END;\n"
            "      echo WWR_END $(date +%s%3N); } || echo WWR_ERROR no-confirmed-resize ) &\n"
            f"    watcher=$!; sleep 0.2; input swipe {x1} {y1} {x2} {y2} 3000; wait ${{watcher}}; sleep 0.3\n"
            f"    logcat -d -v raw -s PowosShell:I | grep \"{token}\"\n"
            "    '")


# --- the page (home's web windows over CDP) --------------------------------------------------------------------------
def el(wid, fn):
    return (f"(()=>{{const e=document.querySelector('.webwindow[data-wwid=\"{wid}\"]');"
            f"return e?(({fn})(e)):null}})()")


RECT = "r=>{const d=devicePixelRatio;return [r.left,r.top,r.right,r.bottom].map(v=>Math.round(v*d))}"
BODY = ("e=>{const b=e.querySelector('.webwindow-body');if(!b)return null;const r=b.getBoundingClientRect();"
        "if(r.width<2||r.height<2||r.right<1||r.bottom<1||r.left>innerWidth-1||r.top>innerHeight-1)return null;"
        f"return ({RECT})(r)}}")


def zone_pt(sel):
    return (f"e=>{{const b=e.querySelector('{sel}');if(!b)return null;const r=b.getBoundingClientRect(),"
            "d=devicePixelRatio;return r.width<1?null:[Math.round((r.left+r.width/2)*d),Math.round((r.top+r.height/2)*d)]}")


def zone_hit(sel, x, y):
    """"ok" when a press at x,y (device px) is that window's zone as RZ7 decides it, else what takes the press."""
    return (f"e=>{{const d=devicePixelRatio,x={x}/d,y={y}/d,z=e.querySelector('{sel}'),l=document.elementsFromPoint(x,y);"
            "if(!z||!l.length)return 'nothing at '+x+','+y;if(!z.contains(l[0]))return 'top is '+l[0].tagName+'.'+"
            "String(l[0].className).split(' ')[0];const u=l.find(el=>!e.contains(el)),o=u&&u.closest('.webwindow[data-wwid]');"
            "return o?'window w'+o.dataset.wwid+' under it (RZ7 passes the press on)':'ok'}")


KEEP_TRACES = 12


def drop_old_traces(root):
    """This check's raw traces of all but its last KEEP_TRACES runs under [root] go, their summaries and pictures stay:
    ~40 MB each, 19 GB of them on the Mac's disk on 12-27, its verdict on each already in summary.txt."""
    runs = {}
    for f in glob.glob(os.path.join(glob.escape(root), "ww-resize-*", "*.pftrace")):
        runs.setdefault(os.path.dirname(f), []).append(f)
    for d in sorted(runs, key=lambda d: max(os.path.getmtime(f) for f in runs[d]))[:-KEEP_TRACES]:
        for f in runs[d]:
            os.remove(f)


def main():
    OUT = sys.argv[1] if len(sys.argv) > 1 else os.path.expanduser(
        f"~/.cache/powos-verify/ww-resize-{time.strftime('%m%d-%H%M')}")
    c = Check("ww-resize", out=OUT, budget_s=float(os.environ.get("WWR_BUDGET_S", "270")))
    drop_old_traces(os.path.expanduser("~/.cache/powos-verify"))
    p = c.phone
    A = p.adb
    apps = os.environ.get("WWR_APPS", "kate dolphin calc").split()
    gestures = os.environ.get("WWR_GESTURES", "edge corner").split()
    diag_only = os.environ.get("WWR_DIAGNOSTIC_ONLY") == "1"
    rec_on = os.environ.get("WWR_REC", "1") == "1" and not diag_only
    trace_on_ = os.environ.get("WWR_TRACE", "1") == "1" and not diag_only
    calc = os.environ.get("TEST_APP", "com.oneplus.calculator")
    cost = gesture_cost(rec_on, trace_on_, diag_only)
    unjudged = []
    summary = os.path.join(OUT, "summary.txt")

    def note(line):
        c.log(line)
        with open(summary, "a") as f:
            f.write(line + "\n")

    def ev(js, timeout=None):
        return p.eval("home", js, timeout)

    def sess(script, as_root=False):
        f = os.path.join(OUT, "r.sh" if as_root else "u.sh")
        open(f, "w").write(script + "\n")
        r = p._run([os.path.join(T, "root.sh" if as_root else "user.sh"), f], 40)
        return "\n".join(ln for ln in r.out.splitlines() if "file pushed" not in ln)

    def wwlist():
        return p.bridge("webwindows.list", []) or []

    def wwids(prefix=""):
        return {w["id"] for w in wwlist() if str(w.get("key", "")).startswith(prefix)}

    def body(wid):
        try:
            return ev(el(wid, BODY))
        except (CdpError, BridgeError):
            return None

    def still(wid, timeout=5):
        """Its body read the same twice 0.3 s apart (a resize/placement settled) -> the rect, None at the deadline."""
        last = [None]

        def same():
            b = body(wid)
            ok = b is not None and b == last[0]
            last[0] = b
            return b if ok else None
        return p.wait(same, timeout, 0.3)

    def zpt(wid, sel):
        try:
            return ev(el(wid, zone_pt(sel)))
        except (CdpError, BridgeError):
            return None

    def layer(rx):
        lst = p.root("dumpsys SurfaceFlinger --list").out
        m = re.findall(r"^RequestedLayerState\{(" + rx + r"[^{}]*#[0-9]+)(?: parentId.*)?\}$", lst, re.M)
        # The newest one, by its number: the list isn't in order, and home's last surface stays in it for a while (12-27
        # 22:39: #53715 was read with #54274 on screen - "0 home frames seen").
        return max(m, key=lambda n: int(n.rsplit("#", 1)[1]), default="")

    def klines():
        v = sess(f"wc -l < {KLOG}", True).strip().splitlines()
        return int(v[-1]) if v and v[-1].isdigit() else 0

    def kwin_since(n):
        return sess(f"tail -n +{n + 1} {KLOG} | grep -aE 'window task .* (frames|resized):'", True)

    def left():
        return p.left() or 1e9

    c.step("where it runs: the inner screen, home in front, nobody's game up")
    busy = subprocess.run([os.path.join(HERE, "..", "user.sh"), os.path.join(HERE, "lib", "game-busy.sh")], capture_output=True, text=True).stdout
    if "game: " in busy:
        c.notnow(f"a game is running ({busy.split('game: ')[1].strip()}) - not judged")
    _, scr = p.idle()
    if "Awake" not in scr:
        c.notnow(f"screen not on ({scr}) - not judged")
    c.be_on(screen="inner", page="home", timeout=20)
    full = p.wait(lambda: [w.get("key") for w in wwlist() if w.get("state") == "full"] or ["-"], 20)
    if full is None:
        c.notnow("home's bridge didn't answer webwindows.list - not judged")
    if full != ["-"]:
        c.notnow(f"a full-screen window is up ({' '.join(map(str, full))}: a game left running) - not touched")
    if p.bridge("pad.state", []) is True:   # the user's on-screen controller: its buttons take touches over a window
        c.cleanup(lambda: f"on-screen controller back: {p.bridge('pad.overlay', [True])}", "on-screen controller")
        p.bridge("pad.overlay", [False])

    def chk(where):
        c.stop_if_touched(where)

    c.cleanup(lambda: ev("(globalThis.__wwResizeProbe?.stop(),'resize observer stopped')", 8), "resize observer")
    open(summary, "w").close()

    # The host's logcat reader; its DEVICE pid on the first line (11-11: killing only the host's adb left 7 orphaned
    # device readers burning ~1 core). Cleanup kills both.
    lcf = open(os.path.join(OUT, "logcat.txt"), "w")
    lp = subprocess.Popen([A, "shell", "echo WWR_LOGPID $$; exec timeout 330 logcat -v time -s PowosWebWindows:I "
                           "Andromarchy:I PowosShell:I"], stdout=lcf, stderr=subprocess.DEVNULL, start_new_session=True)

    def stop_logcat():
        m = re.search(r"^WWR_LOGPID (\d+)", open(os.path.join(OUT, "logcat.txt")).read(), re.M)
        if m:
            p.root(f"pkill -P {m.group(1)}; kill {m.group(1)}", 10)
        lp.kill()
        return "logcat reader stopped"
    c.cleanup(stop_logcat, "logcat reader")

    def logcat():
        return open(os.path.join(OUT, "logcat.txt"), errors="replace").read()

    # Windows this check opened (closed at the end, or by cleanup on any exit) and apps it started.
    mine, started = [], []
    before0 = None

    def close_mine():
        ids = set(mine)
        if before0 is not None:
            ids |= {i for k in started_keys for i in (wwids(k) - before0)}
        if ids:
            ev(f"importShim('./bridge.ts').then(b=>Promise.all({json.dumps(sorted(ids))}.map(i=>b.powos.webwindows.close(i))))"
               ".then(()=>'ok',e=>'ERR '+e)", 8)
        for s in started:
            if s == "calc":
                p.root(f"am force-stop {calc}", 10)
            else:
                sess(f"pkill -x {s}")
        mine.clear()
        return f"closed {sorted(ids)}, stopped {started}"
    started_keys = []
    c.cleanup(close_mine, "its windows")

    TCFG = os.path.join(OUT, "trace.cfg")
    open(TCFG, "w").write("\n".join([
        'buffers { size_kb: 32768 fill_policy: RING_BUFFER }', 'buffers { size_kb: 4096 fill_policy: DISCARD }',
        'data_sources { config { name: "linux.ftrace" ftrace_config { ftrace_events: "sched/sched_switch" ftrace_events: '
        '"sched/sched_wakeup" ftrace_events: "sched/sched_waking" ftrace_events: "power/cpu_frequency" atrace_categories: "gfx" atrace_categories: "view" '
        'atrace_categories: "webview" atrace_categories: "input" atrace_apps: "com.powos.app" } } }',
        'data_sources { config { name: "android.surfaceflinger.frametimeline" } }',
        'data_sources { config { name: "track_event" track_event_config { enabled_categories: "cc" enabled_categories: '
        '"viz" enabled_categories: "gpu" enabled_categories: "blink" enabled_categories: "skia" enabled_categories: '
        '"benchmark" enabled_categories: "disabled-by-default-cc.debug" disabled_categories: "*" } } }',
        'data_sources { config { name: "linux.process_stats" target_buffer: 1 process_stats_config { '
        'scan_all_processes_on_start: true } } }', 'duration_ms: 10000']) + "\n")
    cfg_sent = [False]

    def trace_on():
        if not trace_on_:
            return
        if not cfg_sent[0]:
            subprocess.run([A, "shell", "su -c 'cat > /data/local/tmp/wwr-trace.cfg'"], stdin=open(TCFG, "rb"),
                           capture_output=True, timeout=30)
            cfg_sent[0] = True
        p.root("rm -f /data/misc/perfetto-traces/wwr.pftrace; perfetto --txt -c /data/local/tmp/wwr-trace.cfg "
               "-o /data/misc/perfetto-traces/wwr.pftrace --background >/dev/null")
        p.wait(lambda: p.root("pgrep -f wwr.pftrace").out.strip(), 3, 0.1)

    def trace_off(path):
        if not trace_on_:
            return
        p.root("pkill -INT -f wwr.pftrace")
        p.wait(lambda: not p.root("pgrep -f wwr.pftrace").out.strip(), 3, 0.1)
        with open(path, "wb") as f:
            z = subprocess.run([A, "exec-out", "su -c 'gzip -1 -c /data/misc/perfetto-traces/wwr.pftrace; "
                                "rm -f /data/misc/perfetto-traces/wwr.pftrace'"], capture_output=True,
                               timeout=max(5, min(240, left())))
            g = subprocess.run(["gunzip"], input=z.stdout, capture_output=True)
            f.write(g.stdout)
        if not os.path.getsize(path):
            os.remove(path)

    def way(x1, y1, x2, y2, tag, HL, CL, traced=False):
        p.root(f'dumpsys SurfaceFlinger --latency-clear "{HL}"; dumpsys SurfaceFlinger --latency-clear "{CL}"')
        ev(HOLDS_JS)
        if traced:
            trace_on()
        # The frames are read on the phone as the swipe returns: SurfaceFlinger keeps 127, and home goes on drawing.
        t = "/data/local/tmp/wwr-way"
        # The wait: Magisk logs each su in an app_process of its own (~0.4 s of a core), which ran into the drag's start
        # and cost frames that are the check's, not the window's (the phone's traces, 12-27).
        p.root(f"sleep 0.7; input swipe {x1} {y1} {x2} {y2} {SWIPE_MS}; "
               f"grep -m1 'now at' /proc/timer_list > {t}.t || cat /proc/uptime > {t}.t; "
               f'dumpsys SurfaceFlinger --latency "{HL}" > {t}.home; dumpsys SurfaceFlinger --latency "{CL}" > {t}.content')
        if traced:
            trace_off(os.path.join(OUT, f"{tag}.pftrace"))
        for which, ext in (("home", "lat"), ("content", "lat"), ("t", "txt")):
            out = p.root(f"cat {t}.{which}; rm -f {t}.{which}").out
            open(os.path.join(OUT, f"{tag}-{which}.{ext}"), "w").write(out)
        open(os.path.join(OUT, f"{tag}-page.json"), "w").write(ev(HOLDS_READ) or "[]")

    def shown(tag, which):
        """A way's frames while the finger moved."""
        rd = lambda f: open(os.path.join(OUT, f"{tag}-{f}")).read()
        moving = finger(rd("t.txt"))
        return frames(rd(f"{which}.lat"), moving, holds(page_log(rd("page.json")), moving[1]) if moving else ())

    def attrib(tag):
        tr = os.path.join(OUT, f"{tag}.pftrace")
        if not os.path.exists(tr):
            return None
        return subprocess.Popen(["uvx", "-q", "--with", "perfetto", "python3", os.path.join(HERE, "resize-trace.py"), tr,
                                 os.path.join(OUT, f"{tag}-frames.csv")], stdout=subprocess.PIPE,
                                stderr=subprocess.STDOUT, text=True, start_new_session=True)

    def record(x1, y1, x2, y2, tag, sample, sw):
        p.root("rm -f /data/local/tmp/wwr.mp4")
        rp = subprocess.Popen([A, "shell", "su -c 'screenrecord --bit-rate 8000000 --time-limit 3 /data/local/tmp/wwr.mp4'"],
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
        if not p.wait(lambda: p.root("pidof screenrecord").out.strip(), 5, 0.1):
            rp.kill()
            return "no recording (screenrecord didn't start)"
        p.root(f"input swipe {x1} {y1} {x2} {y2} 700; sleep 0.25; input swipe {x2} {y2} {x1} {y1} 700")
        try:
            rp.wait(timeout=max(1, min(15, left())))
        except subprocess.TimeoutExpired:
            rp.kill()
        mp4 = os.path.join(OUT, f"{tag}.mp4")
        with open(mp4, "wb") as f:
            f.write(subprocess.run([A, "exec-out", "su -c 'cat /data/local/tmp/wwr.mp4; rm -f /data/local/tmp/wwr.mp4'"],
                                   capture_output=True, timeout=max(5, min(60, left()))).stdout)
        if not os.path.getsize(mp4):
            return "no recording"
        return blank_scan(mp4, sample, sw)

    def diagnostic(tag, wid, zone, x1, y1, x2, y2):
        """-> "valid" | "fail" | "inconclusive" (logged)."""
        chk(f"{tag} before diagnostic")
        hit = ev(el(wid, zone_hit(zone, x1, y1)))
        if hit != "ok":
            note(f"{tag} INCONCLUSIVE: unsafe diagnostic zone: {hit}")
            return "inconclusive"
        token = f"WWR_{wid}_{int(time.time()) % 100000}_{os.getpid()}"
        js = open(os.path.join(HERE, "resize-state.js")).read().replace("TOKEN", f'"{token}"').replace("WINDOW_ID", str(wid))
        if ev(js) != "ok":
            note(f"{tag} INCONCLUSIVE: cannot install resize observer")
            return "inconclusive"
        hit = ev(el(wid, zone_hit(zone, x1, y1)))
        if hit != "ok":
            ev("(globalThis.__wwResizeProbe?.stop(),'ok')")
            note(f"{tag} INCONCLUSIVE: zone changed: {hit}")
            return "inconclusive"
        cap = os.path.join(OUT, f"{tag}-diagnostic.txt")
        with open(cap, "w") as fo, open(os.path.join(OUT, f"{tag}-diagnostic.stderr"), "w") as fe:
            try:
                subprocess.run([A, "shell", diag_device_cmd(HERE, token, x1, y1, x2, y2)], stdin=subprocess.DEVNULL,
                               stdout=fo, stderr=fe, timeout=max(5, min(40, left())))
            except subprocess.TimeoutExpired:
                fe.write("timeout\n")
        chk(f"{tag} after diagnostic")
        ev("(globalThis.__wwResizeProbe?.stop(),'ok')")
        r = subprocess.run([sys.executable, os.path.join(HERE, "resize-state.py"), cap, token, str(wid)],
                           capture_output=True, text=True)
        line = r.stdout.strip()
        note(f"{tag} {line}")
        k = diag_class(line, r.returncode)
        if k == "fail":
            c.fail(f"{tag} {line}")
        return k

    def restore(wid, zone, dx, dy):
        """The diagnostic's swipe goes in only: drag the zone back out, so the next gesture starts from this one's size
        (12-01: the edge's left Kate 300 px narrower, the corner's x then stopped at MIN_W -> "didn't resize" FAIL)."""
        q = zpt(wid, zone)
        if q:
            p.root(f"input swipe {q[0]} {q[1]} {q[0] - dx} {q[1] - dy} 700")
            still(wid, 3)

    sw = p.size()[0]
    diagnostics = 0
    for app in apps:
        if left() < 20 + cost:
            unjudged.append(f"{app} not measured: {int(left())} s of budget left (queue one app a job: WWR_APPS={app})")
            continue
        c.step(f"{app}: open it")
        if app in ("kate", "dolphin"):
            # A device with no Linux session (the emulator lane: no KWin, `# needs: kwin`; or KWin down) opens no Linux
            # window, so a launch there measures nothing - not judged, as linux-cold-open.sh's SKIP (12-03 try-emu run:
            # "kate: no web window within 30 s of its launch" was the emulator, not a slow launch).
            if not p.root("pidof kwin_wayland").out.strip():
                unjudged.append(f"{app}: needs kwin - KWin isn't running on this device (no Linux session)")
                continue
            key = f"l:org.kde.{app}"
            if sess(f"pgrep -xc {app}").strip().splitlines()[-1:] == ["0"]:
                started.append(app)
        elif app == "calc":
            key = ev(f"importShim('./state.ts').then(m=>(m.apps.value.find(a=>String(a.key).startsWith('a:{calc}'))||{{}}).key||'')")
            if not key:
                unjudged.append(f"calc: no drawer key for {calc}")
                continue
            if not p.shell(f"pidof {calc}").out.strip():
                started.append("calc")
        else:
            c.env(f"unknown app {app}")
        before = wwids()
        if before0 is None:
            before0 = before
        started_keys.append(key)
        r = ev(f"importShim('./state.ts').then(m=>m.launch('{key}')).then(()=>'ok',e=>'ERR '+e)")
        if r != "ok":
            c.fail(f"{app}: launch {key}: {r}")
            continue
        new = p.wait(lambda: sorted(wwids() - before), 30, 1)
        if not new:
            # An open window comes to the front instead of a second one opening (12-25: a Kate an earlier run left).
            if any(w in before for w in wwids(key)):
                unjudged.append(f"{app}: its window was already open - close it and run again")
                continue
            c.fail(f"{app}: no web window within 30 s of its launch")
            continue
        wid = new[-1]
        mine.append(wid)
        if not p.wait(lambda: ev(el(wid, "e=>!!e.querySelector('.webwindow-body.live')")), 15):
            c.log(f"{app}: w{wid}'s body not live after 15 s (measured anyway)")
        chk(f"{app} open")
        HL = layer(r"com\.powos\.app/andro\.marchy\.HomeShell")
        CL = layer(re.escape(calc) + "/") if app == "calc" else layer(rf"\[BBQ\] powos-ww-{wid}-linux")
        placed = ev("importShim('./ui/webwindows.tsx').then(m=>{const a=m.workArea(),W=Math.round((a.right-a.left)*0.5),"
                    f"H=Math.round((a.bottom-a.top)*0.5);m.placeWindow({wid},{{x:a.right-W-56,y:a.bottom-H-64,w:W,h:H}});"
                    "return 'ok'},e=>'ERR '+e)")
        if placed != "ok":
            unjudged.append(f"{app}: placing w{wid} clear of the others: {placed}")
            continue
        b = still(wid, 8)
        c.log(f"== {app}: window w{wid} ({key}), home layer '{HL}', content layer '{CL}', body {b}")
        for g in gestures:
            if g not in GESTURES:
                c.env(f"unknown gesture {g}")
            zone, dx, dy = GESTURES[g]
            if left() < cost:
                unjudged.append(f"{app} {g} not measured: {int(left())} s left, a gesture takes ~{cost} s")
                continue
            c.step(f"{app} {g}")
            pt = zpt(wid, zone)
            if not pt:
                unjudged.append(f"{app} {g}: no {zone} on screen")
                continue
            px, py = pt
            hit = ev(el(wid, zone_hit(zone, px, py)))
            if hit != "ok":
                unjudged.append(f"{app} {g}: no safe resize zone ({hit}); other windows untouched")
                continue
            if diag_only:
                k = diagnostic(f"{app}-{g}", wid, zone, px, py, px + dx, py + dy)
                diagnostics += k != "inconclusive"
                if k == "inconclusive":
                    unjudged.append(f"{app} {g}: diagnostic inconclusive")
                restore(wid, zone, dx, dy)
                continue
            b0 = still(wid, 3) or body(wid)
            k0, g0 = klines(), time.time()
            host0 = len(re.findall(rf"window {wid}: resize:", logcat()))
            p.root("dumpsys gfxinfo com.powos.app reset")
            way(px, py, px + dx, py + dy, f"{app}-{g}-in", HL, CL)
            b1 = still(wid, 3) or body(wid)
            q = zpt(wid, zone) or (px + dx, py + dy)  # back from where the zone IS (a snap/min size moves it)
            way(q[0], q[1], px, py, f"{app}-{g}-out", HL, CL)
            if not resized(b0, b1, dx, dy):
                c.fail(f"{app} {g}: the drag didn't resize it (body {b0} -> {b1})")
            gend = time.time()
            # KWin writes its frame line every 5 s: wait for the first one after the gesture's end (Linux), the host's
            # resize lines in logcat (Android) - each on its own deadline, not a fixed 5.2 / 1.5 s.
            if app != "calc":
                k1 = klines()
                p.wait(lambda: "frames:" in kwin_since(k1), 7, 0.5)
            else:
                p.wait(lambda: len(re.findall(rf"window {wid}: resize:", logcat())) > host0, 3, 0.3)
                shows = lambda: cut(p.root("dumpsys SurfaceFlinger").out, f"{calc}/")
                bad = None if p.wait(lambda: not shows(), 2, 0.5) else shows()  # the display's own transition may still run
                if bad:
                    c.fail(f"{app} {g}: after release the app drew {bad[0]} px but only {bad[1]} of it shows")
            chk(f"{app} {g}")
            gfx = p.root("dumpsys gfxinfo com.powos.app").out
            jm = re.search(r"Janky frames: (\d+) \(([0-9.]+)%\)", gfx)
            p90 = re.search(r"90th percentile: (\d+ms)", gfx)
            p99 = re.search(r"99th percentile: (\d+ms)", gfx)
            fi = shown(f"{app}-{g}-in", "home")
            fo = shown(f"{app}-{g}-out", "home")
            ci = shown(f"{app}-{g}-in", "content")
            co = shown(f"{app}-{g}-out", "content")
            kl = kwin_since(k0)
            kc, kd = kwin_frames(kl)
            kr = ";".join(re.findall(r"resized: .*", kl)[-2:])
            hostl = ";".join(re.sub(r".*(window \d+: )", r"\1", ln) for ln in
                             [ln for ln in logcat().splitlines() if re.search(rf"window {wid}: (resize:|body outgrew)", ln)][-2:])
            # Counted untraced, then the same drags again with the trace, only to say where the frames went: the trace itself
            # costs frames (12-25, kate, the same build: 18-22 missed a way traced, 3-10 not).
            procs = {}
            if trace_on_ and left() > cost:
                still(wid, 3)
                a = zpt(wid, zone) or (px, py)
                way(a[0], a[1], a[0] + dx, a[1] + dy, f"{app}-{g}-traced-in", HL, CL, True)
                still(wid, 3)
                q = zpt(wid, zone) or (a[0] + dx, a[1] + dy)
                way(q[0], q[1], a[0], a[1], f"{app}-{g}-traced-out", HL, CL, True)
                still(wid, 3)
                procs = {w_: attrib(f"{app}-{g}-traced-{w_}") for w_ in ("in", "out")}
            note(f"{app} {g}: shell in {fi[0]} frames {fi[1]} missed ({fi[3]} late, {fi[4]} held; longest {fi[2]} ms), "
                 f"out {fo[0]} frames {fo[1]} missed ({fo[3]} late, {fo[4]} held; longest {fo[2]} ms); gfxinfo janky "
                 f"{jm and f'{jm.group(1)} ({jm.group(2)}%)' or '?'} p90 {p90 and p90.group(1) or '?'} p99 "
                 f"{p99 and p99.group(1) or '?'} | content in {ci[0]} frames (max gap {ci[2]} ms), out {co[0]} (max gap "
                 f"{co[2]} ms) | kwin commits/drawn {kc} {kd}, {kr or 'no resize line'} | host {hostl}")
            for w_, pr in procs.items():
                if pr is None:
                    continue
                try:
                    out, _ = pr.communicate(timeout=max(1, min(60, left() - cost / 2)))
                except subprocess.TimeoutExpired:
                    os.killpg(pr.pid, signal.SIGKILL)
                    out = "verdict: attribution timed out"
                for ln in out.strip().splitlines()[-9:]:
                    note(f"{app} {g} {w_} trace: {ln}")
            if min(fi[0], fo[0]) < 20:
                unjudged.append(f"{app} {g}: only {fi[0]} and {fo[0]} home frames seen while the finger moved")
                continue
            said = open(summary).read()
            load, cap = cpu_load(said, app, f"{app} {g}"), limited(said, f"{app} {g}")
            if max(fi[1], fo[1]) > MISS_MAX:
                c.fail(f"{app} {g}: {fi[1]} in / {fo[1]} out missed shell vsyncs while the finger moved (at most {MISS_MAX} a way)"
                       + (f" - {cap}" if cap else "") + (f" - load: {load}" if load else ""))
            lost = kwin_lost(kl) if app != "calc" else []
            if lost:
                c.fail(f"{app} {g}: KWin left changes undrawn or drew them over {DRAWN_MS} ms late: {lost[0]}")
            if rec_on and left() < 30:
                unjudged.append(f"{app} {g}: record pass not run ({int(left())} s left)")
            elif rec_on:
                bb = still(wid, 3) or body(wid)
                q = zpt(wid, zone)
                if bb and q:
                    rec = record(q[0], q[1], q[0] + dx, q[1] + dy, f"{app}-{g}",
                                 (bb[0] + 24, bb[1] + 24, bb[2] + dx - 24, bb[3] + dy - 24), sw)
                    note(f"{app} {g} record: {rec}")
                    n = blank_frames(rec)
                    if n is None:
                        unjudged.append(f"{app} {g}: record pass gave no frames ({rec})")
                    elif n:
                        c.fail(f"{app} {g}: blank frames in the window ({rec})")
                    chk(f"{app} {g} record")
                else:
                    unjudged.append(f"{app} {g}: no body/zone for the record pass")
            if left() < 15:
                unjudged.append(f"{app} {g}: no diagnostic budget")
                continue
            q = zpt(wid, zone)
            if not q:
                unjudged.append(f"{app} {g}: zone gone before the diagnostic")
                continue
            k = diagnostic(f"{app}-{g}", wid, zone, q[0], q[1], q[0] + dx, q[1] + dy)
            diagnostics += k != "inconclusive"
            if k == "inconclusive":
                unjudged.append(f"{app} {g}: diagnostic inconclusive")
            chk(f"{app} {g} diagnostic")
            restore(wid, zone, dx, dy)
            c.log(f"time: {app} {g} ways {int(gend - g0)} s, gesture {int(time.time() - g0)} s")

    c.step("closed windows leave no layer behind")
    lin = [w for w in mine if str(next((x.get("key") for x in wwlist() if x["id"] == w), "")).startswith("l:")]
    for w in list(mine):
        p.bridge("webwindows.close", [w])
    mine.clear()
    for n in lin:
        rx = re.compile(rf"powos-ww-{n}-linux#")
        gone = p.wait(lambda: not rx.search(p.root("dumpsys SurfaceFlinger --list").out), 3, 0.3)
        lst = [ln for ln in p.root("dumpsys SurfaceFlinger --list").out.splitlines() if rx.search(ln)]
        c.log(f"closed Linux window w{n}: {len(lst)} of its layers left in SurfaceFlinger")
        if not gone and lst:
            c.fail(f"closed Linux window w{n}: {len(lst)} layers left ({' '.join(lst)})")
    for ln in logcat().splitlines():
        if "consumer stop still blocked" in ln:
            note(f"stop: {ln}")
    for ln in [ln for ln in logcat().splitlines() if "pacing:" in ln][-4:]:
        note(f"consumer: {ln}")
    if not diagnostics and not c.fails:
        unjudged.append("no safe diagnostic captured")
    c.log(f"summary: {summary}")
    for u in unjudged:
        c.log(f"not judged: {u}")
    kind = end_kind(c.fails, unjudged)
    if kind == "notnow":
        c.notnow(f"ww-resize: {len(unjudged)} part(s) not measured ({unjudged[0]}) - not judged")
    c.result(f"{' '.join(apps)} resized by {' and '.join(gestures)} with at most {MISS_MAX} missed shell vsyncs a way, no blank frame, "
             "every KWin commit drawn, radius kept, no layer left")


if __name__ == "__main__":
    main()
