# Glass cost: what home's blur costs, and cheaper glass

User ask (11-29): "experiment with better methods for blurring etc, it's quite expensive with blur, how does liquid
glass work? uv remapping on color bands".

Status: harness landed, first device run queued (step 1). The table below is filled only from that run's
numbers. Nothing in it is estimated. Steps 2-4 (new methods, ship) follow in a second brief, see "Next".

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
| still picture (fallback) | `glass.ts` (`__glass.live.native(false)`, Style `glass.live-blur` off) | the page paints a pre-blurred copy of the wallpaper, no compositor blur |

## Measurement harness

`tools/phone/verify/glass-cost.sh` (queue job, phone only, no touch: the bridge and CDP only):

- modes: `live` (compositor regions), `css` (page picture, shade window blur 0), `liquid` (live + AGSL rims);
  `lens` is reserved for the cached-backdrop lens once a host has it.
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

Pending the first queued run. Columns: GPU busy % mean (p95), GPU MHz, power mW, SF missed / frames, SF GPU-composed
frames, RenderEngine p50/p95 ms, app frame p50/p95 ms, janky.

| mode | scenario | GPU % | MHz | mW | SF missed/frames | GPU-composed | RE p50/p95 | app p50/p95 | janky |
|---|---|---|---|---|---|---|---|---|---|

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

## Next

1. Read the queued run, fill the table.
2. Build `lens` mode (a)/(c) as a page-selectable host mode (`b.lens`), measured in the same harness, screenshots to
   `docs/research/glass-cost/`.
3. Ship whichever is clearly cheaper and looks equal or better as the default, behind Style `glass.live-blur` with
   the old path as explicit fallback. Note the liquid rims are off by the user's 10-21 call, so a lens default needs
   the screenshots reviewed first.
