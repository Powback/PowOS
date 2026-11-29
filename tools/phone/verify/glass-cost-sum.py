#!/usr/bin/env python3
"""glass-cost-sum.py MODE SCENARIO SAMPLES TIMESTATS GFXINFO: one glass-cost.sh measurement as a JSON line.
SAMPLES: "busy% gpuclk current_uA voltage_uV" per 200 ms (the phone's kgsl + battery nodes). TIMESTATS: SurfaceFlinger
--timestats -dump (global part: frames, missed, client composition, histograms "Nms=count"). GFXINFO: dumpsys gfxinfo of
com.powos.app (the process's first summary). "text" is the RESULT line."""
import json, re, sys

mode, scen, fs, ft, fg = sys.argv[1:6]


def pct(xs, q):
    xs = sorted(xs)
    return xs[min(len(xs) - 1, int(q * (len(xs) - 1) + 0.5))] if xs else None


def hist_pct(h, q):
    tot = sum(h.values())
    if not tot:
        return None
    acc = 0
    for k in sorted(h):
        acc += h[k]
        if acc >= q * tot:
            return k
    return max(h)


busy, clk, cur, pw = [], [], [], []
for line in open(fs, errors="replace"):
    p = line.split()
    if len(p) < 4 or not all(re.fullmatch(r"-?\d+", x) for x in p[:4]):
        continue
    b, c, i, v = (int(x) for x in p[:4])
    busy.append(b); clk.append(c / 1e6); cur.append(i / 1000); pw.append(abs(i) * v / 1e9)

ts, hists, cur_h = {}, {}, None
for line in open(ft, errors="replace"):
    s = line.strip()
    if s.startswith("layerName"):
        break  # per-layer sections follow the global one
    m = re.match(r"(\w+) = (-?[\d.]+)", s)
    if m:
        ts[m.group(1)] = float(m.group(2)); cur_h = None; continue
    m = re.match(r"(\w+) histogram is as below:", s)
    if m:
        cur_h = hists.setdefault(m.group(1), {}); continue
    if cur_h is not None and "ms=" in s:
        for k, n in re.findall(r"(\d+)ms=(\d+)", s):
            cur_h[int(k)] = cur_h.get(int(k), 0) + int(n)

gfx = {}
txt = open(fg, errors="replace").read()
for key, pat in [("frames", r"Total frames rendered: (\d+)"), ("janky", r"Janky frames: (\d+)"),
                 ("p50", r"50th percentile: (\d+)ms"), ("p90", r"90th percentile: (\d+)ms"),
                 ("p95", r"95th percentile: (\d+)ms"), ("p99", r"99th percentile: (\d+)ms")]:
    m = re.search(pat, txt)
    gfx[key] = int(m.group(1)) if m else None

mean = lambda xs: round(sum(xs) / len(xs), 1) if xs else None
out = {
    "mode": mode, "scenario": scen, "samples": len(busy),
    "gpu_busy_mean": mean(busy), "gpu_busy_p95": pct(busy, 0.95), "gpu_mhz_mean": mean(clk),
    "current_mA_mean": mean(cur), "power_mW_mean": mean(pw),
    "sf_frames": ts.get("totalFrames"), "sf_missed": ts.get("missedFrames"),
    "sf_client_comp": ts.get("clientCompositionFrames"),
    "sf_re_p50": hist_pct(hists.get("renderEngineTiming", {}), 0.5), "sf_re_p95": hist_pct(hists.get("renderEngineTiming", {}), 0.95),
    "sf_frame_p50": hist_pct(hists.get("frameDuration", {}), 0.5), "sf_frame_p95": hist_pct(hists.get("frameDuration", {}), 0.95),
    "app_frames": gfx["frames"], "app_janky": gfx["janky"], "app_p50": gfx["p50"], "app_p95": gfx["p95"],
}
out["text"] = (f"{mode}/{scen}: GPU {out['gpu_busy_mean']}% (p95 {out['gpu_busy_p95']}) @{out['gpu_mhz_mean']} MHz, "
               f"{out['power_mW_mean']} mW; SF {out['sf_frames']:.0f} frames, {out['sf_missed']:.0f} missed, "
               f"{out['sf_client_comp']:.0f} GPU-composed, RE p50/p95 {out['sf_re_p50']}/{out['sf_re_p95']} ms, "
               f"frame p50/p95 {out['sf_frame_p50']}/{out['sf_frame_p95']} ms; app {out['app_frames']} frames, "
               f"{out['app_janky']} janky, p50/p95 {out['app_p50']}/{out['app_p95']} ms") if ts else \
              f"{mode}/{scen}: GPU {out['gpu_busy_mean']}% {out['power_mW_mean']} mW; no SF timestats"
print(json.dumps(out))
