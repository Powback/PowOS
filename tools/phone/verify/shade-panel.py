#!/usr/bin/env python3
"""shade-panel.py [OUT] - the body of shade-panel.sh (its shim takes the window lock and runs this), on lib/powcheck.py.
Board "shade over-pull moves the whole panel" (the cover screen's shade): the shade's PANEL follows the finger, not only
what's in it, and the blur covers it. A held finger (motionevents) opens the shade from the status bar, pulls further
on the control center, folds it back up and pushes the shade shut, while a screen recording runs. Held at each step,
over CDP: the panel's bottom edge (its frost, the grip) is where the gesture is - partway open it is short of the open
edge, over-pulled it moved with the notifications (no empty slab under them), partway shut it's higher again - and from
SurfaceFlinger: the shade window's blur region covers the panel (open and grown). The clip's frames go to OUT
(frame-*.png; the board task's --image when BOARD_TASK is set). Changes no setting; Back + Home + fold reset after.
Exit 0 PASS, 1 FAIL, 3 not judged (touched / not on the cover screen / over budget), 5 ENV.
Migrated 12-01 from shade-panel.sh (its FAILs: the over-pull step run on a panel already at the screen's bottom or
shown whole at open - nothing left to pull; the fold loop pushing a shade it had already shut and calling that a miss;
fixed 0.5/1.5 s settles). Every wait is on the panel's state, each with its own deadline inside the budget."""
import os
import re
import subprocess
import sys
import time

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "lib"))
from powcheck import Check, su_cmd  # noqa: E402

# The panel in device px: its edge (bottom), grip bottom, top, left, right; what's last in it; --q; v3 shown whole.
P = ('(()=>{const d=devicePixelRatio,p=document.querySelector(".notif-panel");if(!p)return null;'
     'const r=p.getBoundingClientRect(),g=p.querySelector(".notif-grip")?.getBoundingClientRect();'
     'const l=[...document.querySelectorAll(".panel-body.together .notif-items > *")].map(e=>e.getBoundingClientRect().bottom);'
     'const R=v=>Math.round(v*d);return {e:R(r.bottom),g:g?R(g.bottom):0,top:R(Math.max(0,r.top)),l:R(r.left),r:R(r.right),'
     'last:l.length?R(Math.max(...l)):0,q:parseFloat(getComputedStyle(p).getPropertyValue("--q"))||0,'
     'whole:!!document.querySelector(".cc3-list.whole"),two:!!document.querySelector(".panel-body.two")}})()')
REMAINING = ('(()=>{const l=document.elementFromPoint(innerWidth/2,innerHeight*.7)?.closest(".notif-list");'
             'return l?Math.max(0,l.scrollHeight-l.clientHeight-l.scrollTop):0})()')


# --- the decisions (pure: test/tier1/test-powcheck.py runs them without a phone) ------------------------------------
def nothing_to_overpull(po, H):
    """At open the panel already reaches the screen's bottom, or the control center is shown whole: an over-pull has
    nowhere to go (the cover screen's short display), so the step is skipped, not judged as 'the edge didn't move'."""
    return bool(po["whole"]) or po["e"] >= H * 0.97


def partway(q):
    return 0.02 < q < 0.98


def folded(pf):
    """Folded back = the rest not shown any more; a shade pushed fully shut (q < 0.05) is folded too."""
    return pf is not None and (not pf["whole"] or pf["q"] < 0.05)


def blur_regions(sf):
    """SurfaceFlinger's blur regions of the PowOS shade layer -> [(radius, l, t, r, b)], largest last."""
    out, on = [], False
    for ln in sf.splitlines():
        if ln.startswith("  Layer ["):
            on = "PowOS shade" in ln
        elif on and re.search(r"radius=.*rect=\[", ln):
            nums = re.findall(r"-?\d+(?:\.\d+)?", ln[ln.index("radius="):])
            if len(nums) >= 5:
                out.append((float(nums[0]), *(int(float(x)) for x in nums[-4:])))
    return sorted(out, key=lambda b: b[4])


def covers(panel, b):
    """-> None when the blur b = (radius, l, t, r, bottom) covers the panel's rect, else why not."""
    if not b or b[0] <= 0:
        return "no blur under the shade"
    _, bl, bt, br, bb = b
    if bt <= panel["top"] and bb >= panel["e"] - 2 and bl <= panel["l"] + 2 and br >= panel["r"] - 2:
        return None
    return f"the blur [{bl} {bt} {br} {bb}] doesn't cover the panel [{panel['l']} {panel['top']} {panel['r']} {panel['e']}]"


def main():
    OUT = sys.argv[1] if len(sys.argv) > 1 else os.path.expanduser(
        f"~/.cache/powos-verify/shade-panel-{os.environ.get('POWOS_DEVICE', 'phone')}-{time.strftime('%m%d-%H%M%S')}")
    c = Check("shade-panel", out=OUT, budget_s=240)
    p = c.phone
    emu = os.environ.get("POWOS_DEVICE", "phone") == "emu"

    def panel():
        try:
            return p.eval("shade", P, timeout=20)
        except Exception as e:  # a transport miss mid-gesture is "no reading", judged by the caller's wait
            c.log(f"panel read: {e}")
            return None

    def settled(timeout=3):
        """The panel held still: two reads in a row with the same edge and q (the gesture's frame has landed)."""
        last = [None]

        def same():
            v = panel()
            hit = v if v and last[0] and v["e"] == last[0]["e"] and abs(v["q"] - last[0]["q"]) < 0.01 else None
            last[0] = v
            return hit
        return p.wait(same, timeout, 0.25) or last[0]

    def blur():
        b = blur_regions(p.shell("dumpsys SurfaceFlinger", timeout=30).out)
        return b[-1] if b else None

    def judge_blur(what, pan, b):
        if emu:
            c.log(f"{what}: hardware blur not assessed on emulator")
            return
        why = covers(pan, b)
        c.check(why is None, f"{what}: blur {b} over the panel", f"{what}: {why} (regions: {b})")

    c.step("where it runs: awake, the cover screen, home in front")
    pw = re.search(r"mWakefulness=(\w+)", p.shell("dumpsys power").out)
    if not pw or pw.group(1) != "Awake":
        c.notnow(f"the screen is {pw and pw.group(1)} - not woken (rule); nothing done")
    c.cleanup(lambda: p.shell("pkill -INT screenrecord; input keyevent 4; am start -a android.intent.action.MAIN "
                              "-c android.intent.category.HOME >/dev/null").rc, "back + home")
    p.shell("cmd statusbar collapse")
    c.be_on(screen=None if emu else "cover", page="home")
    if p.wait(lambda: p.eval("shade", '!!document.querySelector(".cc3-list")') is True, 10) is None:
        c.notnow("control center is not ready - retry in the next window")
    m = re.search(r'DisplayDeviceInfo.*uniqueId="local:(\d+)", (\d+) x (\d+),.* state ON,', p.shell("dumpsys display").out)
    if not m:
        c.notnow("no display on")
    DID, W, H = int(m.group(1)), int(m.group(2)), int(m.group(3))
    S, X = H // 100, W * 8 // 10

    def steps(a, b, x, y0, sign):
        return "".join(f"input motionevent MOVE {x} {y0 + sign * i * S}; sleep 0.03; " for i in range(a, b + 1))

    rec = subprocess.Popen([p.adb, "shell", su_cmd(f"screenrecord --display-id {DID} --bit-rate 20000000 --time-limit 180 "
                                                   "/data/local/tmp/shade-panel.mp4")],
                           stdout=open(os.path.join(OUT, "screenrecord.txt"), "w"), stderr=subprocess.STDOUT)
    c.cleanup(lambda: rec.poll() is None and rec.kill(), "screenrecord")
    p.wait(lambda: p.root("pgrep -x screenrecord").ok, 5)

    c.step("1. open: held partway (the edge short of open), then on down")
    p.shell(f"input motionevent DOWN {X} 8; {steps(1, 3, X, 8, 1)}")
    p1 = settled()
    c.log(f"open, 3% down: {p1}")
    p.shell(steps(4, 6, X, 8, 1))
    p2 = settled()
    c.log(f"open, 6% down: {p2}")
    c.stop_if_touched("open")
    p.shell(f"{steps(7, 40, X, 8, 1)} input motionevent UP {X} {8 + 40 * S}")
    po = p.wait(lambda: (lambda v: v if v and v["q"] >= 0.98 else None)(panel()), 4) or panel()
    bo = blur()
    c.log(f"open: {po} | blur: {bo}")
    if not po or po["e"] <= 0 or po["q"] < 0.98:
        c.fail(f"the shade didn't open ({po})")
        c.result("")
    E = po["e"]
    for pp in (p1, p2):
        if not pp or not partway(pp["q"]):
            c.log(f"(partway probe at q={pp and pp['q']}: not partway, skipped)")
            continue
        c.check(pp["e"] < E - E // 5, f"partway open (q {pp['q']}) the edge is at {pp['e']} of {E}",
                f"partway open (q {pp['q']}) the panel's edge is at {pp['e']} of {E}: a static slab")
        d = pp["e"] - pp["g"]
        c.check(0 <= d <= E - po["g"] + 4, "partway open the grip is at the edge",
                f"partway open the grip ({pp['g']}) isn't at the edge ({pp['e']})")
    if p1 and p2:
        c.check(p1["e"] <= p2["e"], "opening, the edge went down with the finger",
                f"opening, the edge went up as the finger went down: {p1['e']} -> {p2['e']}")
    judge_blur("open", po, bo)

    c.step("2. over-pull on the control center")
    if nothing_to_overpull(po, H):
        c.log(f"(over-pull skipped: at open the panel already reaches {po['e']} of {H} / shown whole={po['whole']})")
        pw_ = po
    else:
        Y = H * 45 // 100  # where shade-overpull.sh starts it (the middle, 45% down): never on a slider or a toggle
        p.shell(f"input motionevent DOWN {W // 2} {Y}; {steps(1, 4, W // 2, Y, 1)}")
        ph = settled() or po
        c.log(f"over-pull held: {ph}")
        c.stop_if_touched("over-pull")
        de, gap0, gap1 = ph["e"] - E, E - po["last"], ph["e"] - ph["last"]
        c.check(de >= 2 * S, f"over-pulled, the edge moved {de} px", f"over-pulled {4 * S} px, the panel's edge moved only {de} px")
        c.check(ph["two"] or gap1 <= gap0 + 12, "over-pulled, no empty slab under the notifications",
                f"over-pulled, {gap1} px of empty panel under the notifications (open: {gap0})")
        p.shell(f"{steps(5, 14, W // 2, Y, 1)} input motionevent UP {W // 2} {Y + 14 * S}")
        pw_ = p.wait(lambda: (lambda v: v if v and v["whole"] else None)(panel()), 4) or panel()
        bw = blur()
        c.log(f"shown whole: {pw_} | blur: {bw}")
        if c.check(bool(pw_ and pw_["whole"]), "let go past the threshold, the rest is shown",
                   "let go past the threshold, the rest isn't shown"):
            judge_blur("shown whole", pw_, bw)

    c.step("3. fold it back (up at the list's end), then push the shade shut")
    pf, remaining = pw_, 0
    for _ in range(30):
        if folded(pf):
            break
        EW = pf["e"]
        YU = EW - 6 * S
        remaining = p.eval("shade", REMAINING) or 0
        n = 35 if remaining > 1 else 12
        p.shell(f"input motionevent DOWN {W // 2} {YU}; {steps(1, n, W // 2, YU, -1)} input motionevent UP {W // 2} {YU - n * S}")
        pf = p.wait(lambda: (lambda v: v if folded(v) else None)(panel()), 3) or settled() or pf
        c.stop_if_touched("fold")
    c.log(f"folded: {pf}")
    if not c.check(folded(pf), "folded back", f"the rest is still shown after scrolling and pulling up (remaining scroll: {remaining})"):
        c.result("")
    if pf["q"] < 0.05:
        c.log("(the fold push shut the shade: no partway-shut probe)")
    else:
        EF = pf["e"]
        YC = EF - 6 * S
        p.shell(f"input motionevent DOWN {W // 2} {YC}; {steps(1, 3, W // 2, YC, -1)}")
        pc = settled() or pf
        bc = blur()
        c.log(f"closing, held: {pc} | blur: {bc}")
        c.stop_if_touched("close")
        p.shell(f"{steps(4, 20, W // 2, YC, -1)} input motionevent UP {W // 2} {YC - 20 * S}")
        if partway(pc["q"]):
            c.check(pc["e"] < EF - EF // 10, "partway shut the edge went up",
                    f"partway shut (q {pc['q']}) the panel's edge stayed at {pc['e']} of {EF}")
            c.check(emu or bc is not None, "partway shut the blur is still there",
                    "partway shut the blur is already gone while the panel shows")
        else:
            c.log(f"(closing probe at q={pc['q']}: not partway)")
    pz = p.wait(lambda: (lambda v: v if v and v["q"] < 0.05 else None)(panel()), 4) or panel()
    c.log(f"closed: {pz}")
    c.check(bool(pz) and pz["q"] < 0.05, "pushed up, the shade shut", f"pushed up, the shade didn't shut ({pz})")

    c.step("the clip")
    p.root("pkill -INT screenrecord")
    try:
        rec.wait(timeout=min(20, max(1, p.left() or 20)))
    except subprocess.TimeoutExpired:
        rec.kill()
    p.root("chmod 644 /data/local/tmp/shade-panel.mp4")
    clip = os.path.join(OUT, "clip.mp4")
    p._run([p.adb, "pull", "/data/local/tmp/shade-panel.mp4", clip], 60)
    p.root("rm -f /data/local/tmp/shade-panel.mp4")
    if os.path.getsize(clip) if os.path.exists(clip) else 0:
        subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-i", clip, "-vf", "fps=12,scale=540:-2",
                        os.path.join(OUT, "frame-%03d.png")], timeout=120)
        frames = sorted(f for f in os.listdir(OUT) if f.startswith("frame-"))
        c.log(f"frames: {len(frames)} in {OUT}")
        if os.environ.get("BOARD_TASK") and frames:
            k = len(frames) // 10 + 1
            pick = frames[k - 1::k]
            cli = os.path.join(os.path.dirname(__file__), "../../../lib/ai/agents/powos-agents-cli")
            subprocess.run([cli, "task", "set", os.environ["BOARD_TASK"]] + sum((["--image", os.path.join(OUT, f)] for f in pick), []),
                           capture_output=True, timeout=60)
    else:
        c.fail("no recording pulled")
    c.log(f"artefacts: {OUT}")
    c.result("the panel's edge followed the finger opening, over-pulled and shutting; hardware blur checked on phone only")


if __name__ == "__main__":
    main()
