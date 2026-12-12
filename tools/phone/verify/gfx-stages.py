#!/usr/bin/env python3
"""tools/phone/verify/gfx-stages.py [WINDOW] < `dumpsys gfxinfo <pkg> framestats`: which stage made a window's frames late.

WG1 (12-12, ww-glue.sh on the OnePlus: "FAIL resize: 11.71% janky frames" and nothing else - the process-wide
"Janky frames" line names neither the window nor the stage, so the run could not be attributed). Per window ("Window:"
blocks; WINDOW, a substring, picks the judged one - default HomeShell) this prints its own janky count and, from the
framestats rows (HWUI's per-frame timestamps, the last ~120 frames), each late frame's dominant stage:

  start   IntendedVsync -> Vsync          the frame began late (the main thread was busy with something else)
  ui      Vsync -> SyncQueued             main thread: input, rAF/animation, measure/layout/draw record
  sync    SyncQueued -> IssueDrawCommandsStart   RenderThread sync (waits for the previous frame's RenderThread)
  render  IssueDrawCommandsStart -> SwapBuffers  RenderThread draw: WebView's drawGl (Viz, raster waits)
  swap    SwapBuffers -> SwapBuffersCompleted    dequeue/queue (buffer stuffing: SurfaceFlinger slow to take one)
  gpu     max(SwapBuffersCompleted, ...) -> GpuCompleted   the GPU finishing the frame after it was queued

A frame is late when FrameCompleted (or GpuCompleted) - IntendedVsync is over its deadline (FrameDeadline -
IntendedVsync; else 1.5 vsync periods). Lines:
  gfx <window>: N frames, janky J (P%) [its own stats block]; late L of R framestats rows: start a ui b ...; stage p50/p90 ms ...
  gfx-judge <window> <frames> <janky> <pct>     the judged window's numbers (ww-glue.sh reads this line)
--selftest: the parser on a built-in sample.
"""
import re
import sys

STAGES = ("start", "ui", "sync", "render", "swap", "gpu")


def parse(text):
    """{window: {"frames": n, "janky": n, "pct": f, "rows": [dict]}} plus "*" = the process-wide block before any window."""
    out, cur = {}, "*"
    out[cur] = {"frames": None, "janky": None, "pct": None, "rows": []}
    header, in_prof = None, False
    for raw in text.splitlines():
        line = raw.strip()
        m = re.match(r"^Window:\s*(.+)$", line)
        if m:
            cur = m.group(1).strip()
            out.setdefault(cur, {"frames": None, "janky": None, "pct": None, "rows": []})
            continue
        # framestats: each window's rows follow a "<window>/android.view.ViewRootImpl@<hash> (visibility=N)" line, after
        # all the "Window:" stats blocks - the rows belong to that window, not to the last block read.
        m = re.match(r"^(.+?)/android\.view\.ViewRootImpl@[0-9a-f]+ \(visibility=\d+\)$", line)
        if m:
            cur = m.group(1).strip()
            out.setdefault(cur, {"frames": None, "janky": None, "pct": None, "rows": []})
            continue
        if line == "---PROFILEDATA---":
            in_prof = not in_prof
            header = None
            continue
        if in_prof:
            cells = [c for c in line.split(",")]
            if header is None:
                header = cells
                continue
            if len(cells) >= len(header) - 1 and cells[0].isdigit():
                out[cur]["rows"].append({k: int(v) for k, v in zip(header, cells) if k and v.lstrip("-").isdigit()})
            continue
        w = out[cur]
        m = re.match(r"^Total frames rendered:\s*(\d+)", line)
        if m and w["frames"] is None:
            w["frames"] = int(m.group(1))
        m = re.match(r"^Janky frames:\s*(\d+)\s*\(([\d.]+)%\)", line)
        if m and w["janky"] is None:
            w["janky"], w["pct"] = int(m.group(1)), float(m.group(2))
    return out


def stages(r):
    """A framestats row's stage durations (ms) and whether it was late, or None for a row that isn't a whole frame."""
    g = lambda k: r.get(k, 0)
    iv = g("IntendedVsync")
    if r.get("Flags", 0) != 0 or iv <= 0 or g("SwapBuffers") <= 0:
        return None
    done = max(g("FrameCompleted"), g("GpuCompleted"), g("SwapBuffersCompleted"))
    period = g("FrameInterval") or 8_333_333
    deadline = (g("FrameDeadline") - iv) if g("FrameDeadline") > iv else int(1.5 * period)
    swapped = max(g("SwapBuffersCompleted"), g("SwapBuffers"))
    d = {
        "start": g("Vsync") - iv,
        "ui": g("SyncQueued") - g("Vsync"),
        "sync": g("IssueDrawCommandsStart") - g("SyncQueued"),
        "render": g("SwapBuffers") - g("IssueDrawCommandsStart"),
        "swap": swapped - g("SwapBuffers"),
        "gpu": (g("GpuCompleted") - swapped) if g("GpuCompleted") > swapped else 0,
    }
    return {k: max(0, v) / 1e6 for k, v in d.items()}, (done - iv) > deadline


def q(xs, p):
    xs = sorted(xs)
    return xs[min(len(xs) - 1, int(p * len(xs)))] if xs else 0.0


def report(text, want="HomeShell"):
    lines, judged = [], None
    for name, w in parse(text).items():
        rows = [s for s in (stages(r) for r in w["rows"]) if s]
        if name == "*" and not rows and w["frames"] is None:
            continue
        late = [d for d, l in rows if l]
        by = {k: 0 for k in STAGES}
        for d in late:
            by[max(STAGES, key=lambda k: d[k])] += 1
        own = f"{w['frames']} frames, janky {w['janky']} ({w['pct']}%)" if w["frames"] is not None else "no stats block"
        dist = " ".join(f"{k} {q([d[k] for d, _ in rows], 0.5):.1f}/{q([d[k] for d, _ in rows], 0.9):.1f}" for k in STAGES)
        tag = "process" if name == "*" else name
        lines.append(f"gfx {tag}: {own}; late {len(late)} of {len(rows)} framestats rows by stage: "
                     + " ".join(f"{k} {v}" for k, v in by.items() if v) + (f"; stage p50/p90 ms: {dist}" if rows else ""))
        if name != "*" and want in name and w["frames"] is not None and judged is None:
            judged = (name, w["frames"], w["janky"], w["pct"])
    if judged is None:  # no window block (older dumpsys): the process-wide numbers, as before
        p = parse(text)["*"]
        if p["frames"] is not None:
            judged = ("process", p["frames"], p["janky"], p["pct"])
    if judged:
        lines.append("gfx-judge %s %s %s %s" % (judged[0].replace(" ", "_"), judged[1], judged[2], judged[3]))
    return lines


SAMPLE = """Applications Graphics Acceleration Info:
Uptime: 1 Realtime: 1
** Graphics info for pid 1 [com.powos.app] **
Stats since: 1ns
Total frames rendered: 20
Janky frames: 4 (20.00%)
Window: com.powos.app/andro.marchy.HomeShell
Stats since: 1ns
Total frames rendered: 10
Janky frames: 1 (10.00%)
Window: PowOS verify status
Stats since: 1ns
Total frames rendered: 10
Janky frames: 3 (30.00%)
Profile data in ms:
	com.powos.app/andro.marchy.HomeShell/android.view.ViewRootImpl@5a1b2c3 (visibility=0)
---PROFILEDATA---
Flags,FrameTimelineVsyncId,IntendedVsync,Vsync,InputEventId,HandleInputStart,AnimationStart,PerformTraversalsStart,DrawStart,FrameDeadline,FrameStartTime,FrameInterval,WorkloadTarget,SyncQueued,SyncStart,IssueDrawCommandsStart,SwapBuffers,FrameCompleted,DequeueBufferDuration,QueueBufferDuration,GpuCompleted,SwapBuffersCompleted,DisplayPresentTime,CommandSubmissionCompleted,
0,1,1000000000,1000000000,0,0,0,0,0,1008333333,0,8333333,0,1002000000,1002000000,1002100000,1004000000,1005000000,0,0,1005000000,1004500000,0,0,
0,2,1008333333,1008333333,0,0,0,0,0,1016666666,0,8333333,0,1010000000,1010000000,1010100000,1022000000,1023000000,0,0,1023000000,1022500000,0,0,
---PROFILEDATA---
	PowOS verify status/android.view.ViewRootImpl@77aa (visibility=0)
---PROFILEDATA---
Flags,IntendedVsync,Vsync
---PROFILEDATA---
"""


def selftest():
    out = report(SAMPLE)
    assert out[-1] == "gfx-judge com.powos.app/andro.marchy.HomeShell 10 1 10.0", out
    home = [l for l in out if "HomeShell:" in l][0]
    assert "late 1 of 2" in home and "render 1" in home, home
    assert any(l.startswith("gfx PowOS verify status: 10 frames, janky 3") for l in out), out
    print("gfx-stages selftest ok")


if __name__ == "__main__":
    if sys.argv[1:2] == ["--selftest"]:
        selftest()
    else:
        print("\n".join(report(sys.stdin.read(), sys.argv[1] if len(sys.argv) > 1 else "HomeShell")))
