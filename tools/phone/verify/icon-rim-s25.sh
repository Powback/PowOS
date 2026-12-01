#!/bin/bash
# lanes: phone
# icon-rim-s25.sh [HOST:PORT] - read-only: the S25 (non-root) draws its app icons with no border (the user, 12-01: "On
# the s25 it still has like a border around all icons"; 11-23's fix 63e4bdad only unwrapped tiles at most 94% of One
# UI's plate). Fixed 12-01: IconFrame unwraps tiles up to all but a pixel; ui/iconshape.ts trims any plain band round a
# fill icon so the face's clip cuts it (gate IR1 icon-rim-*).
#  1. the S25 over wireless adb (HOST:PORT, else the first `adb mdns` _adb-tls-connect service whose model is SM-S938B);
#  2. CDP on home (the Mac's adb, CDP_MAC_ADB): every drawn fill icon face in the dock/launcher/home - its img reaches
#     past the face by its measured band, no border/outline/shadow on icon, face or img; the measure store is "shape2";
#  3. a screencap, and each face's edge ring (1-2 device px inside the face's straight sides) compared with the pixels
#     2-6 px further in: a ring plainly unlike them on all four sides on most icons is a border. Crops kept in $OUT.
# No touch, no input, no writes on the phone. Exit 0 pass, 1 fail, 5 can't run (the S25 not reachable).
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
ADB=${NONROOT_ADB:-$HOME/Library/Android/sdk/platform-tools/adb}
OUT=${OUT:-$HOME/.cache/powos-verify-shots/icon-rim-s25-$(date +%m%d-%H%M%S)}
mkdir -p "$OUT"
fail() { echo "FAIL icon-rim-s25: $1"; exit 1; }

addr=${1:-}
if [ -z "$addr" ]; then
  for a in $("$ADB" mdns services 2>/dev/null | awk -F'\t' '$2 ~ /_adb-tls-connect/ {print $3}'); do
    "$ADB" connect "$a" >/dev/null 2>&1
    [ "$("$ADB" -s "$a" shell getprop ro.product.model 2>/dev/null | tr -d '\r')" = SM-S938B ] && { addr=$a; break; }
  done
fi
[ -n "$addr" ] && "$ADB" -s "$addr" get-state >/dev/null 2>&1 || {
  echo "SKIP icon-rim-s25: the S25 isn't reachable over adb (wireless debugging off)"
  exit 5
}
ver=$("$ADB" -s "$addr" shell dumpsys package com.powos.app 2>/dev/null | grep -m1 -o 'versionCode=[0-9]*')
echo "  s25: $addr com.powos.app $ver"

probe='(() => {
  const out = { store: !!localStorage.getItem("powos.icons.shape2"), faces: [], css: [] };
  const dpr = devicePixelRatio;
  for (const face of document.querySelectorAll(".app-icon-face")) {
    const f = face.getBoundingClientRect();
    if (f.width < 8 || f.bottom < 0 || f.top > innerHeight || getComputedStyle(face).visibility === "hidden") continue;
    const img = face.querySelector("img");
    const r = img ? img.getBoundingClientRect() : f;
    out.faces.push({ key: face.closest(".app")?.dataset.key, plate: face.classList.contains("plate"), placed: face.classList.contains("placed"),
      x: f.left * dpr, y: f.top * dpr, w: f.width * dpr, over: Math.min(f.left - r.left, r.right - f.right, f.top - r.top, r.bottom - f.bottom) * dpr });
    for (const el of [face.closest(".app-icon"), face, img].filter(Boolean)) {
      const c = getComputedStyle(el);
      if (parseFloat(c.borderTopWidth) > 0 || (c.outlineStyle !== "none" && parseFloat(c.outlineWidth) > 0) || c.boxShadow !== "none") out.css.push(el.className || el.tagName);
    }
  }
  return JSON.stringify(out);
})()'
json=$(CDP_MAC_ADB="$ADB" PHONE_SERIAL="$addr" "$here/../cdp.sh" eval home "$probe" 2>&1 | tail -1)
echo "$json" > "$OUT/faces.json"
case $json in "{"*) ;; *) fail "CDP on home didn't answer: $json" ;; esac
"$ADB" -s "$addr" exec-out screencap -p > "$OUT/screen.png" || fail "screencap failed"

uv run -q --with pillow python3 - "$OUT" <<'PY'
import json, sys
from PIL import Image
out = sys.argv[1]
d = json.load(open(f"{out}/faces.json"))
im = Image.open(f"{out}/screen.png").convert("RGB")
fails, ringed, n = [], 0, 0
if not d["store"]: fails.append("the page has no powos.icons.shape2 measures: the S25 runs a shell from before the rim fix")
if d["css"]: fails.append(f"icon elements with a border/outline/shadow: {sorted(set(d['css']))}")
for i, f in enumerate(d["faces"]):
    if f["plate"]: continue
    n += 1
    x, y, w = int(f["x"]), int(f["y"]), int(f["w"])
    im.crop((x - 4, y - 4, x + w + 4, y + w + 4)).resize((w * 3, w * 3), Image.NEAREST).save(f"{out}/icon-{i:02d}.png")
    def px(dx, dy): return im.getpixel((min(im.width - 1, max(0, x + dx)), min(im.height - 1, max(0, y + dy))))
    def diff(a, b): return max(abs(a[k] - b[k]) for k in range(3))
    sides = 0
    for t in range(4):
        hits = 0
        span = range(w // 4, w - w // 4)
        for s in span:
            pos = [(s, 1), (s, w - 2), (1, s), (w - 2, s)][t]
            inn = [(s, 6), (s, w - 7), (6, s), (w - 7, s)][t]
            edge2 = [(s, 2), (s, w - 3), (2, s), (w - 3, s)][t]
            if diff(px(*pos), px(*inn)) > 40 and diff(px(*pos), px(*edge2)) < 24: hits += 1
        sides += hits > 0.8 * len(span)
    if sides == 4:
        ringed += 1
        print(f"  ring: {f['key']} (icon-{i:02d}.png), img overflow {f['over']:.1f} px")
print(f"  {n} fill icons looked at, {ringed} with a ring on all four sides; crops in {out}")
if n and ringed > max(1, n // 5): fails.append(f"{ringed} of {n} icons wear a plain ring at their edge (a border)")
if not n: fails.append("no fill icons on screen to look at (home not up?)")
for f in fails: print("FAIL icon-rim-s25:", f)
sys.exit(1 if fails else 0)
PY
rc=$?
[ $rc = 0 ] && echo "PASS icon-rim-s25: no border on the S25's icons ($ver; crops in $OUT)"
exit $rc
