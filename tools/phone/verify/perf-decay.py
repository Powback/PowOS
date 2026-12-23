#!/usr/bin/env python3
"""perf-decay.py <perf-*.json> [phone|emu]: does a 2 min fps-meter recording get slower as it runs? (perf-screen-off.sh
--stay-on). PASS: it ran its full length, the median frame of its last 30 s is under 1.5x that of its first 30 s, and
(phone only: the emulator's GPU is the Mac's, shared) no 10 s stretch has a median under 30 fps. Medians: one stall
isn't a decay. The user's 12-09 recording (17 -> 757 ms) is the FAIL it is made for."""
import json, statistics as st, sys


def judge(d, emu=False):
    s = d.get("summary") or {}
    dur = s.get("durationMs", 0)
    # The bar's own loop: a frame every vsync all through a recording. Not d["main"]: an idle home draws nothing (3 frames
    # in 2 min on the emulator, 12-23), so its frames can't say whether the screen got slower.
    t, dt = d.get("frameTimes") or [], d.get("frameDeltas") or []
    by = {}
    for a, x in zip(t, dt):
        by.setdefault(int(a // 10000) * 10, []).append(x)
    first = [x for a, x in zip(t, dt) if a < 30000]
    last = [x for a, x in zip(t, dt) if a >= dur - 30000]
    why = []
    if s.get("ended") or dur < 115000:
        why.append(f"not a full recording ({s.get('ended') or 'stopped early'})")
    if not first or not last:
        why.append("no frames in its first or last 30 s")
        a = b = 0
    else:
        a, b = st.median(first), st.median(last)
        if b > 1.5 * a:
            why.append(f"it gets slower: {b / a:.1f}x")
    slow = [k for k, v in sorted(by.items()) if st.median(v) > 1000 / 30]
    if slow and not emu:
        why.append(f"under 30 fps at {', '.join(f'{k} s' for k in slow)}")
    line = " ".join(f"{k}s:{st.median(v):.0f}ms/{len(v)}" for k, v in sorted(by.items()))
    return not why, (f"duration {dur / 1000:.1f} s, {len(dt)} frames, median frame first 30 s {a:.1f} ms, last 30 s {b:.1f} ms; "
                     f"by 10 s (median/frames): {line}" + (f" - {'; '.join(why)}" if why else ""))


if __name__ == "__main__":
    ok, text = judge(json.load(open(sys.argv[1])), sys.argv[2:] == ["emu"])
    print("PASS" if ok else "FAIL", text)
    sys.exit(0 if ok else 1)
