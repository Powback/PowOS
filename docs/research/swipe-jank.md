# Swipe jank: what a home page switch costs (11-30)

Follow-up to `glass-cost.md`: home's page switches miss 35-50% of SurfaceFlinger frames in every glass mode, with the
GPU at its lowest clock. This finds where the frames go.

## Tools

- `tools/phone/verify/swipe-trace.sh` (queue job, phone or emulator, no touch): the glass-cost `pages` scenario (6
  `state.ts` page switches, 1.2 s apart) three times, under `cdp.sh idle` (every page's devtools.timeline trace; now
  also `msPerSec` = the page's events' ms per second by name and `scriptsMsPerSec` = by function), `cdp.sh profile
  home` and `cdp.sh profile statusbar`. Output in `~/.cache/powos-verify/e2e-swipe-trace-<round>/`.
- `glass-cost.sh --modes live --only pages`: the before/after numbers (SF missed/frames, gfxinfo janky).
  `METER=off`: the same with the fps meter off for the run (put back after), rows named `<mode>-nometer`.

## What a page switch does (phone, run 1130-1855, build 93f551d1)

SurfaceFlinger's own jank attribution (`--timestats`, live/pages, 1130-1732): of 255 janky timeline frames, 163
`sfLongGpu` (SF's GPU composition late), 106 `appBufferStuffing`, 76 `sfPredictionError`, only 59
`appUnattributed`. Present-to-present: 153 of 282 frames at 16 ms, 29 at 8 ms - home shows ~60 fps on a 120 Hz panel.
Every frame is GPU (client) composed, in every glass mode, css included.

Home's page per second over the 12 s window (6 switches):

| page | frames/s | rAF/s | style recalcs/s | script ms/s | top ms/s |
|---|---|---|---|---|---|
| home | 16.3 | 75 | 16.3 | 48 | FunctionCall 50, Commit 34, FireAnimationFrame 27, UpdateLayoutTree 21, Layerize 6 |
| statusbar | 7.8 | 46 | 0.8 | 19 | FireAnimationFrame 21, Commit 15, Paint 6 (15.6 paints/s) |
| every other page | 0 | 0 | 0 | <0.4 | - |

Who asks for frames on home: `fpssample.ts:27` 532 rAFs (the fps meter's sampler, on on this phone), `nativeglass.ts`
`measured` 197. JS profile of home (self): `requestAnimationFrame` 8.4 ms/s, `elementFromPoint` 6.3 (homedrawn.ts's
3 s blank check, `layered()`), `getAnimations` 5.3 (nativeglass `otherMotion`, per followed frame), `postMessage` 4.2
(regions to the host). Inclusive: nativeglass `measured` 19.9 ms/s (~1.3 ms per measured frame), homedrawn 6.7.
React/Preact renders: 0.2 ms/s (Pages, BarSeat) - renders are not the cost. db203ab8 holds: during the switches the
regions are followed (`followed` 10.5 ms/s), not re-measured from the page.

The status bar: its 84 SF frames during the switches are the fps meter's (`fpsmeter.tsx:141` rAF, 463 requests; its
graph/text repaint 15.6/s) - every one a second layer for SF to compose.

## Causes, by size

1. **The verify status pill's blur (the measuring instrument).** `VerifyRun.kt`'s pill blurred over home while every
   check ran: one blur region makes SF GPU-compose (CLIENT) every layer under it, every frame. That is why css mode
   (no home regions) was 100% client-composed and why 163 of 255 janky frames were `sfLongGpu`: every on-home number
   in `glass-cost.md` before 11-30 19:23 carries it. Fixed in bf577eb7: no pill glass while a check runs (glass only
   while checks wait or are paused); unit test `VerifyPillGlassTest.noGlassWhileACheckRuns`. Third time the pill did
   this (11-05 Broforce soak, 11-10 ww-resize): measure with the pill solid.
2. **Home's live blur regions during the slide.** With the pill fixed, live/pages still misses ~1/3 of SF frames, css
   4-14%: the regions follow the slide every frame and SF re-blurs on the GPU at 220 MHz. This IS the glass cost -
   lens (no SF regions on home) is the candidate; measured below.
3. **rAF loops turn the compositor-driven slide into a main-thread frame every vsync.** The slide is a compositor
   transition; the fps meter's sampler (`fpssample.ts`, on on this phone) and nativeglass's region loop each ask a rAF,
   so each vsync runs style recalc + commit + layerize (Commit 28-34 ms/s). The meter's share: live/pages app frames
   270 -> 197 and the bar's 84 SF frames gone with the meter off; janky % about equal.
4. **homedrawn.ts blank check: ~8 ms stall every 3 s** (two `elementFromPoint` hit tests). Fixed in 7ed69e33: the
   dock's box is read first, the hit test only when the dock is off the screen (same verdict). Home's profile during
   the switches: `elementFromPoint` 6.3 ms/s -> 0, home script 48.1 -> 38.4 ms/s.
5. Still open: gfxinfo janky stays 23-41% (css highest: the page paints its glass picture). Next: HWUI framestats of
   HomeShell (UI thread vs RenderThread) and the css picture's raster.

## Numbers (phone, live/css pages, 6 switches; SF missed/frames, app janky/frames)

| build / state | live | css | live, meter off | css, meter off |
|---|---|---|---|---|
| 1130-1732, before (pill blurs) | 143/295, 68/281 | 92/249, 105/270 | - | - |
| 7ed69e33 (homedrawn), pill blurs | 167/328, 91/287 | - | 139/247, 42/196 | 102/182, 76/188 |
| bf577eb7 (pill solid while running) | **94/282**, 66/270 | **36/249**, 102/271 | **87/242**, 45/197 | **8/182**, 76/187 |

SF missed %: live 48-51% -> 33-36%, css 37-56% -> 4-14%. RenderEngine p95 10 -> 6 ms (live). Run-to-run noise on the
same build is about +-5 points (live 138/317 .. 167/328 before).

Lens vs live, pill solid, meter off (run 1130-1932, bf577eb7, pages): live 94/240 missed (39%), GPU 5.8%;
**lens 13/185 (7%)**, GPU 1.2%; lens-sharp 9/180 (5%), GPU 2.1%. App janky about equal (52/194, 58/186, 53/185):
the lens takes the SF-side jank of a swipe away; what's left is the page's own (cause 5).

## Next

- [ ] Lens as home's default (live as the explicit fallback): the numbers say yes; `glass-cost.md` asks for the
      screenshots (`glass-cost/home-lens*.png`) to be reviewed first, since the user turned the earlier liquid rims off
      for their look (10-21). Coordinator/user decision.
- [ ] The page's own jank (gfxinfo 23-41% janky in every mode): HWUI framestats of HomeShell, the css picture's raster,
      nativeglass's per-frame rAF during a lens slide (it has no SF regions to send then).
- [x] The fps meter's sampler asks a rAF every vsync while anything moves: take frame times from the host instead.
      453ee5d7: `HomeFrames.kt` (bridge `perf.frames`) reads home's window FrameMetrics (intended vsync per drawn frame)
      and sends `perf.sample` {fps, dts} at most every 500 ms, {idle} once after 1.5 s quiet; home's page only switches
      it on/off (meter on + visible; the rAF loop stays as the fallback for an older host). The bar's own rAF loop runs
      only while home isn't reporting or a recording runs; it redraws on a sample (text only when the number changes).
      Phone, meter ON, live/pages, 6 switches (before = swipe-trace 1130-1924 / glass-cost bf577eb7; after = 1130-1956 /
      1130-1958): home rAF requests 563 (fpssample) + 195 (nativeglass) -> 0 + 196, rAF/s 78 -> 22, BeginFrames/s
      171 -> 64, Commit 28.5 -> 10.0 ms/s, FireAnimationFrame 25.8 -> 8.6 ms/s, script 38.4 -> 31.5 ms/s; status bar
      rAF 512 -> 0, frames/s 8.6 -> 2, paints/s 17.2 -> 4, script 18.9 -> 4.4 ms/s. glass-cost live/pages: app
      frames/janky 270/66 -> 204/42 (meter off was 197/45), SF frames 282 -> 237 (meter off 242), SF missed 94 -> 101
      (33% -> 43%; meter off 36%, noise +-5 points): the SF misses left are the live blur regions (cause 2), not the meter.
