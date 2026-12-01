# Glass cost: what home's blur costs, and cheaper glass

User ask (11-29): "experiment with better methods for blurring etc, it's quite expensive with blur, how does liquid
glass work? uv remapping on color bands".

Status (11-30): measured on the phone (run `e2e-glass-cost-1130-1732`), then corrected: those runs had the verify
pill's blur forcing GPU composition. With it fixed, home's live regions cost ~1/3 of SF frames in a page swipe; see
"Correction" and `docs/research/swipe-jank.md`.

## How Apple's Liquid Glass works

Liquid Glass is a lens, not a frosted pane. Apple's pipeline does four things per glass surface:

1. **Refraction from the shape.** The surface is a rounded shape with a signed distance field (SDF). Near the rim the
   SDF's gradient is the surface normal. The background lookup is moved along that normal ("uv remapping"), most at
   the edge and none in the flat middle, the way a convex lens's edge bends light inwards. The middle stays almost
   clear, so the glass reads as thick and curved rather than blurred.
2. **Chromatic dispersion ("colour bands").** R, G and B are read at slightly different offsets along the same normal
   (for example `off*(1+s)`, `off`, `off*(1-s)`), so high-contrast edges behind the rim split into thin colour
   fringes. This is the "uv remapping on colour bands" the user means.
3. **Specular and rim light.** A thin bright line along the shape, strongest where the normal faces a light direction
   (and, on iOS, the device tilt), plus a soft inner glow. This sells the material even over a flat background.
4. **Only a light blur, on a small copy.** The backdrop is sampled from a heavily downsampled texture (cheap to make,
   naturally soft), with a small blur radius. Most of the "glass" look comes from 1-3, not from a big blur.

The costly part of a classic frosted look is the large-radius live blur. A Gaussian or Kawase blur at full resolution
reads many texels per pixel, every frame something under the surface changes. A lens shader reads 3-6 texels per
pixel from a low-resolution texture.

## What PowOS has today (read 11-29)

| path | code | what runs per frame |
|---|---|---|
| live blur (default) | `GlassBlur.kt` (SurfaceFlinger `setBlurRegions`), `nativeglass.ts` | SF's RenderEngine blurs everything below home inside each region (Kawase, multi-pass) whenever SF composes with GPU: when home's regions are present, every frame the screen changes |
| liquid rims | `LiquidGlass.kt` (AGSL, OFF by default since 10-21: user "looks weird") | AGSL on a band along each surface's edge, sampling `light`/`heavy` copies of a wallpaper capture (`WallpaperBackdrop.kt`); runs **on top of** the live blur, so it adds cost |
| lens (11-29, OFF by default) | `LiquidGlass.kt` LENS shader + `WallpaperBackdrop.kt` lens copy, `GlassBlur.kt` (`b.lens`), page `__glass.live.lens(true\|"sharp"\|false)` | one AGSL pass per surface, whole surface, 3 texture reads from one cached wallpaper copy; no SF blur region for home's surfaces (those under a web window keep theirs) |
| still picture (fallback) | `glass.ts` (`__glass.live.native(false)`, Style `glass.live-blur` off) | the page paints a pre-blurred copy of the wallpaper, no compositor blur |

## Measurement harness

`tools/phone/verify/glass-cost.sh` (queue job, phone only, no touch: the bridge and CDP only):

- modes: `live` (compositor regions), `css` (page picture, shade window blur 0), `liquid` (live + AGSL rims),
  `lens` (method a), `lens-sharp` (method c). On a host without `b.lens` the lens modes measure the live blur: the
  logged state says `lens` as asked, so read the logcat line `PowosBackdrop: lens picture` to be sure it drew.
- scenarios: `idle` (8 s at rest), `pages` (home's page changed by `state.ts` 6 times, the real slide),
  `shade` (bridge `shade.open`, 1.5 s, Back; 3 times).
- per cell: kgsl `gpu_busy_percentage` + `gpuclk` and battery `current_now`/`voltage_now` every 200 ms,
  SurfaceFlinger `--timestats` (frames, missed, client-composed frames, RenderEngine and frame-duration p50/p95),
  `dumpsys gfxinfo com.powos.app` (frames, janky, p50/p95). Summaries: `glass-cost-sum.py`. One screencap per mode on
  home and over the shade.
- run: `tools/phone/verify/queue.sh add glass-cost tools/phone/verify/glass-cost.sh` (result lines on the board;
  everything in `~/.cache/powos-verify/e2e-glass-cost-<round>/glass-cost.json`).

Caveats: power is battery current x voltage, so it is only meaningful unplugged (sign shows charge direction). The
`pages` scenario changes nothing on a one-page home.

## Measured (OnePlus Open)

Run `~/.cache/powos-verify/e2e-glass-cost-1130-1732/` (queue job `glass-cost.sh --modes live,lens,lens-sharp,css`,
11-30 17:32; the lens modes drew: the page reported `lens: blur` / `lens: sharp`). Columns: GPU busy % mean (p95),
GPU MHz, SF missed / frames, SF GPU-composed frames, RenderEngine p50/p95 ms, app (gfxinfo com.powos.app) frame
p50/p95 ms, janky / frames. Power is left out: the phone was on the charger (current ~-2 mA, every cell ~7.8 mW, no
signal).

| mode | scenario | GPU % | MHz | SF missed/frames | GPU-composed | RE p50/p95 | app p50/p95 | janky |
|---|---|---|---|---|---|---|---|---|
| live | idle | 0.2 (3) | 220 | 11/24 | 24 | 4/9 | 18/29 | 9/18 (50%) |
| live | pages | 10.0 (13) | 220 | 143/295 | 295 | 6/8 | 10/19 | 68/281 (24%) |
| live | shade | 3.5 (17) | 220 | 80/196 | 196 | 5/6 | 11/26 | 51/161 (32%) |
| lens | idle | 1.0 (7) | 220 | 5/23 | 23 | 4/8 | 16/28 | 11/22 (50%) |
| lens | pages | 6.5 (9) | 220 | 120/251 | 251 | 5/7 | 12/23 | 103/264 (39%) |
| lens | shade | 3.2 (18) | 220 | 71/194 | 194 | 5/7 | 11/26 | 42/160 (26%) |
| lens-sharp | idle | 0.2 (3) | 220 | 9/22 | 22 | 5/7 | 16/57 | 10/19 (53%) |
| lens-sharp | pages | 6.3 (9) | 220 | 104/247 | 247 | 5/7 | 11/20 | 92/272 (34%) |
| lens-sharp | shade | 2.1 (17) | 220 | 75/201 | 201 | 5/7 | 12/29 | 58/166 (35%) |
| css | idle | 0.6 (3) | 220 | 13/23 | 23 | 6/29 | 16/44 | 10/18 (56%) |
| css | pages | 7.9 (12) | 220 | 92/249 | 249 | 5/7 | 12/22 | 105/270 (39%) |
| css | shade | 3.3 (15) | 220 | 79/182 | 182 | 5/7 | 11/26 | 48/162 (30%) |

The earlier run (11-29 19:36, `20261129-193642-70178-glass-cost.log`, before the lens existed) agrees: live/pages
145/286 missed, css/pages 93/244, liquid/pages 162/237.

Screenshots (same run, scaled to 1242 px): `glass-cost/home-{live,lens,lens-sharp,css}.png`,
`glass-cost/shade-{live,lens,lens-sharp,css}.png`.

### Correction (11-30 19:30): the measuring pill blurred

Every row above was measured with the verify status pill blurring over home (`VerifyRun.kt`, fixed in bf577eb7): its
blur region made SF GPU-compose every frame in every mode, css included (`GPU-composed` = frames in every row). With
the pill solid, pages: live 94/282 missed, css 36/249; meter off live 87/242, css 8/182 (`swipe-jank.md`). So home's
live blur regions DO cost ~1/3 of the SF frames in a swipe. Lens, re-measured (meter off): 13/185 missed vs live
94/240 - lens takes that cost away (`swipe-jank.md`); a lens default waits on the screenshots' review. The conclusion
below is superseded where it says glass isn't the cost.

### Conclusion (as first read, before the correction)

- **Glass is not the bottleneck.** The GPU never left its lowest clock (220 MHz) in any cell, busy 0.2-10%; SF's
  RenderEngine p95 is 6-9 ms in every mode. No method changes the frame picture: page switches miss 35-50% of SF
  frames in EVERY mode (live 143/295, lens 120/251, lens-sharp 104/247, css 92/249) and the app shows ~25-40% janky
  frames, p95 19-23 ms.
- **Lens saves about a third of GPU on swipes** (pages: live 10.0% -> lens 6.5%, lens-sharp 6.3%, css 7.9%) but
  doesn't change missed frames or jank, and the GPU was idle-clocked anyway. Not worth a look change.
- **Keep live blur the default.** Lens stays selectable (`__glass.live.lens`), liquid rims stay off.
- The jank is the WebView's per-frame work during a page switch (`state.ts` setpage): followed up in
  `docs/research/swipe-jank.md`.

## Candidate cheaper methods (to measure with the same harness)

- **(a) Blur once, cache, lens.** Wallpaper captured once (already done by `WallpaperBackdrop`), downscaled to 1/8 and
  blurred once (re-done only on wallpaper change or wallpaper scroll offset change). One AGSL shader per surface
  (whole surface, not just the rim) samples that cached texture with SDF refraction + per-channel dispersion +
  specular. Home sends no SF blur regions; hypothesis to measure: SF can then compose home on the display hardware (HWC) instead of the GPU (the `GPU-composed` column).
  Applies only where the thing behind the glass is the wallpaper (home).
- **(b) Dual Kawase at 1/4-1/8 res** for glass over genuinely live content (the shade over an app). Needs a capture of
  what's below each frame, which an app process can't get cheaply on Android; the realistic version is SF's own blur
  with a smaller radius (AOSP's RenderEngine blur is already Kawase on a downscaled buffer; OxygenOS's may differ). Measure radius vs cost instead.
- **(c) Lens only, no blur.** (a) without the blur step, sampling a 1/4-res copy: how much "glass" refraction,
  dispersion and specular alone give.

## The lens host mode (built 11-29)

Selectable only (the user turned the liquid rims off on 10-21, "looks weird"): live blur stays the default, the rims and
the still picture are untouched.

- Page: `nativeglass.ts` sends `b.lens <dpr> <0|1|2> <band> <refraction> <rim> <dispersion>` (the `--liquid-*` theme
  tokens) once the host said `b.backdrop live`; `__glass.live.lens(true)` = blurred, `("sharp")`, `(false)`.
- Backdrop: `WallpaperBackdrop` captures ONE copy (1/8 for `lens`, 1/4 for `lens-sharp`) in its existing bursts (home
  shown, wallpaper set, size change) at 4/s, fingerprints its pixels and makes the picture only when it differs: a
  still wallpaper is blurred once (3 box passes, r=6 at 1/8, ~ a Gaussian sigma 6, ~50 px at full size) per change,
  never per frame. PowOS sets no wallpaper scroll offsets, so there is no offset to follow. Display captures get the bars
  painted out (`fillBars`). A video wallpaper only updates the lens at 4/s during a burst.
- Draw: `LiquidGlass` LENS shader per surface, the whole rounded rect: SDF, normal from 4 more SDF taps, offset
  `-n * (1-depth)^2 * refraction` inside `band` from the rim, R/G/B read at `off*(1+s)`, `off`, `off*(1-s)`, specular
  line + inner glow lit from the top left; antialiased edge, the region's alpha. The page's tint draws over it.
- `GlassBlur`: while the lens has its picture, home's window gets no blur regions for its surfaces (regions under a web
  window stay on the under layer: the lens draws in home's buffer, which is above the windows). Until the first
  picture, and on any failure (no backdrop, the shader), the live regions stay. No rest glass in lens mode.
- Gate: the headless gate renders the page against the mock bridge; the lens is drawn by the Android host (AGSL), so no
  gate/shot scene can show it. Its pictures come from the device run below.
- Device run queued 11-29: `20261129-194655-89976-glass-cost` (`glass-cost.sh --modes live,lens,lens-sharp,css`,
  waits for the ship of 69543593). Screenshots go to `docs/research/glass-cost/` (home-<mode>.png, shade-<mode>.png)
  once it has run; the table above gets its numbers from the same run.

## The UV-remap lens, `uvmap` (built 12-01)

The user (11-29, again 12-01): "better methods for blurring - liquid glass - uv remapping on color bands". The lens
above still does the lens maths per pixel per frame (5 SDF evaluations, a normalize, 2 exps). `uvmap` moves all of it
to a bake, so each frame is texture lookups only.

- Bake (`UvMap.kt`, once per surface shape - size, corners, the `--liquid-*` look; cached LRU of 48, kept while the
  surface only moves, re-baked when its size changes or the look changes): for each pixel at 1/2 of the surface's px
  the background offset for R, for G and for B (the same lens as LENS: pulled in along the rim's normal by
  `refraction * (1-depth)^2`, the three channels at `1+s`, `1`, `1-s` - the colour bands), the specular line + glow
  (lit from the top left), the antialiased edge coverage. Stored as three ARGB_8888 maps, alpha 1, each channel 0..255
  around 128 (`a` = R.xy G.x, `b` = G.y B.xy, `c` = specular, coverage), offsets over +-`refraction*(1+|s|)`.
- Background: `WallpaperBackdrop` lens mode 3 - one plain copy at 1/16, made only when the wallpaper's pixels change
  (the lens's existing fingerprint). No blur kernel: the shader's bilinear read of the 1/16 copy magnified 16x is the
  frost.
- Per frame (`LiquidGlass.UVMAP`, one AGSL pass per surface): 3 map reads (`setInputBuffer`, no colour management, so
  the numbers stay numbers), decode, 3 background reads at `p + offset_{R,G,B}`, add the specular, multiply by the
  coverage. No SDF, no normals, no trig. 6 texture reads vs LENS's 3 reads + 5 SDFs + exps.
- Same plumbing as the lens: `b.lens ... 3 ...`, home sends the compositor no blur regions while it draws, the live
  regions stay until its first picture and on any failure. Settings > style > glass "uv map"; style key
  `glass.method = "uvmap"`; `__glass.live.lens("uvmap")` from CDP; `glass-cost.sh --modes ...,uvmap`.
- Measured: device run queued with the land (`glass-cost.sh --modes live,lens,lens-sharp,uvmap`, METER=off); its
  table and `glass-cost/home-uvmap.png` / `shade-uvmap.png` go here once it has run.

## Next

1. ~~Read the queued run, fill the table.~~ Done 11-30.
2. ~~Build `lens` mode (a)/(c), measure it.~~ Built 11-29, measured 11-30.
3. ~~Ship the cheaper one as default.~~ Decided 11-30: none of the methods changes frame misses or jank, the GPU idles
   at its lowest clock in all of them; live blur stays the default, lens stays selectable.
4. ~~A user-facing switch.~~ 12-01 (the user: "let me toggle blur method in the settings"): Settings > style > glass -
   live blur (default) / lens / lens (sharp) / simple. One style key, `glass.method` (Style.GLASS_METHOD, style.toml
   `[glass] method`); the host says it to every page ("b.method <m>", GlassBlur.method, again on each hello) and
   nativeglass.ts picks the existing mode (b.lens 1/2/0; simple = the host's blur off + the page's picture). Gate
   `glass-method`; device read-only check `tools/phone/verify/glass-method.sh` (stored value vs `__glass.live.state`).
