# Window bench (11-07)

The user, 11-07 00:2x: "we really need to benchmark and fix all the window handling", "it feels very bugged
sometimes", "focus on performance atm", "no windows not loading etc"; and later: "it means rapidly opening and
closing apps seeing how responsive everything is measuring framedrops etc".

## The bench

- `tools/phone/verify/window-bench.sh` (verify queue, idle window). First the storm: STRESS_N (20) open/switch/close
  cycles at user speed over Kate, Dolphin, Konsole, Calculator and Settings, with per-cycle tap->frame, tap->live, switch
  and close->gone times, home's dropped and janky frames plus p95/p99 (rAF, marked per cycle), gfxinfo, leaks (page/host
  windows, ww layers, tasks, PSS) and slowdown (last third / first third). Then each app on its own: open
  (frame/live/drawn), the not-loading detector (live but flat for > 3 s, or never live in 20 s), drag and resize
  fps/p95, resize settle, switch, maximise/restore, rotate, fold/unfold settle, five at once and close. Each one has a
  budget. Output goes to `bench.tsv` and `storm.tsv` in the run's OUT, with window, KWin and logcat logs.
- Gate `ww-bench-unfolded` (WB1-WB4, shell/dev/gate.mjs) covers the page side: placeholder frame, live, maximise/restore
  settle and close, each frame-timed. It PASSes.

## Before: window log on the phone, 11-01..11-07 (9574 lines, read-only)

| what | n | p50 | p90 / max |
|---|---|---|---|
| Android open -> shown, display helper cold-started by that open | 36 | 1055 ms | 2774 ms p90 |
| Android open -> shown, helper already running | 85 | 367 ms | 710 ms p90 |
| Linux "as a web window" -> live (Dolphin) | 29 | 258 ms | 449 ms max |
| Linux -> live (Kate) | 17 | 256 ms | 3920 ms max |
| close, 1/4 -> 4/4 layers | 325 | 1 ms | 6 ms max |
| opens logged "slow, over 1000 ms" | 32 of 355 | | |
| RENDER STALL rebinds | 11 | | (home-perf-swipe fde3e890 owns this) |

Linux "live" was consumer up + 250 ms, so it was never a frame (see below). That is why the Linux live times are a flat
~255 ms.

## Fixed (agent/window-bench)

1. **Windows not loading / live but blank** (Dolphin 11-06 16:46). The window log shows `consumer up` and then `live`
   270 ms later, with no frame logged. Live was declared on a timer, so the page dropped the placeholder over a content
   layer that had no buffer yet, which shows as an empty hole. Now live = the consumer's first present (`FirstFrame`,
   `WebWindowSource.presented` -> `nativeWindowPresents`). If no frame comes within 1.5 s, KWin is asked to lay the
   window out again (HACK, registry row). If none comes at 25 s the wait ends and the page's LINUX_START says "never
   drew" with a close button. The log now has "first frame N ms after its consumer came up, M ms after open".
2. **Slowest open step**: the display helper's app_process start (~0.7-2 s) landed on the first Android window after
   every app start (30% of opens). It is now started 3 s after home's page starts unfolded, and whenever the page asks
   `webwindows.enabled` (`WebWindows.warmHelper`).

## After

Owed: the phone run (queued 00:26, job 20261107-002605-58023) and a second run after the APK ships.

## 11-08 storm: "NOT LOADING storm 6 kate / 7 dolphin / 9 calc" (agent/storm-popups)

Not the launch path. Every failing app was one whose close in an earlier cycle had missed: logcat has no `close window
21/22/24` for Kate/Dolphin/Calculator at their storm closes, and cycle 5's close tap on Calculator closed Settings (25)
instead. With the old window still up, the next launch only raised it (one app, one window), so the bench saw no new
window and waited 20 s. Two causes:

1. **Product (RZ7)**: cascaded windows sit 32 dp apart, exactly a resize zone's depth, so the newer window's invisible
   top zone covered the whole visible strip of the window under it - its bar and its close button. A tap there grabbed
   the newer window. Now a press on an outer zone that lands on another window's frame is that window's: a button there
   is pressed, else that window comes on top (`zonePassedOn`, ui/webwindows.tsx). Gate: desktops `grabCascade` (fails
   without the fix: "left it open", "left 907 on top").
2. **Bench**: the storm passed bare ids to `barpt`, which took its uiautomator path, so every switch was "-" and the
   lower window was never raised before its close; the close readout was taken once at 0.25 s ("null"). Now `w<id>`, the
   readouts poll up to 2.5 s, and a launch that only raised a window from before fails at 1.5 s saying so.

## 11-08 ww-popups: "no click on Steam's menu bar opened a menu"

ww-popups clicked with xdotool. Its XTEST goes through Xwayland's EIS, and KWin answers that with a "Remote Control"
prompt (`org.kde.kwin.eisprompter` in KWin's log, the same as broforce-fps.md 11-08) that shows in a web window nobody
answers, so no click arrived. The check now taps the way a finger does (`input tap` at the X point times the window's
scale, the user's path for "steam menus") and dismisses menus with a tap on an empty spot of the page, so it uses no X
input at all.

## 11-10 budget: four parts, each with its own clock (agent/windows-epic)

Every queued run since 11-07 ended `FAIL timeout` (300 s) without a verdict: the full bench (storm + per-app gestures +
rotate + fold + five) needs ~2x the budget, and each never-live launch in the storm waited the full 20 s. The bench
now runs as `--round R --part K --of 4` (1 storm | 2 open gestures switch close | 3 open rotate fold close | 4 five;
`--phases "..."` picks any set), same round folder. Each part keeps its own clock (`BENCH_BUDGET_S`, 255 s): a phase
that would start past it FAILs naming it, the storm stops starting cycles at it (FAIL "k of N cycles"), and three
never-live launches in a row end the storm (FAIL). Every part ends with a verdict, PASS or a named FAIL.

## 11-10 close-host and the part 1/2 timeouts (agent/close-host)

- **close-host 1.5-3 s was the check, not the close.** p1 part 3 (05:38-05:39): calc's touch reached the app at
  05:38:51.556 (PowosShade), the host closed window 10 at .566 and task 3246 was removed at .594: 38 ms touch to task
  gone; settings 05:39:02.235 -> .275, 40 ms; Linux windows: KWin quit and "4/4" in 1 ms. The bench started its clock
  on the Mac before `tap` (offpill's `dumpsys window windows` + `input tap`'s start) and polled `webwindows.list` from
  the Mac, each poll a CDP hop of 2-8 s at Mac load 35. Now timed in the page: pointerdown -> the host's list (the
  bridge, ~10 ms a call) no longer has it (`arm_js`/`hostgone`).
- **Storm close "-" every cycle:** the page's 2 s limit ran from the arming, and offpill + `input tap` took > 2 s.
  The limit now runs from the pointerdown (tier1 `test-window-bench-arm.sh`, control included).
- **Part 1 timeout:** a storm cycle took 58 s (switch/close each polled up to 10 times, a CDP hop each) and the fixed
  25 s left for the after step was 70+ s short. Reads are one waiting page call; the room kept is 2x the measured
  leak count + 15 s, and a cycle starts only when the last cycle's length fits.
- **Part 2 timeout:** five gesture rounds of 35-50 s each; `phase` checked only the phase's start. `room` now checks
  each open/gestures/close item against the last one's length and FAILs "out of budget" instead of a 300 s kill.
- **p2 part 2 (47ddb09c, 06:28-06:33) still killed:** the guards worked (gestures settings and close FAILed "out of
  budget"), but the work ended 257 s in and the end (restore, end shot, layout check, publish) took > 43 s. Now: soft
  budget 210 s, a watchdog at 275 s that kills the running call tree and ends the part with a FAIL (tier1 checks it
  stops a 30 s call), and six parts (`--of 6`, gestures split over two). Its 17 FAILs: open-drawn x3 and resize-settle
  x2 are Mac-clock screencap polls (8.7-10.9 s); drag/resize fps 30-44 and p95 50-100 ms x8 ran beside Broforce
  (p1 without a game: 58-95 fps), so not judged; switch "-" x2 (the reason is now logged); out of budget x2.
- **open-drawn and resize-settle on the phone clock (agent/close-host, round 3):** `wb-drawn.sh` runs on the phone,
  started before the action; the page logs `wb-go <tag> <epoch ms> <rect>` (open: at live; resize: two frames after the
  pointerup) and the watcher screenshots that rect (screencap + `window-render.py drawn` in the chroot, ~0.3 s a round,
  first live try 105 ms) until it is a picture; the bench reads one line. Mac load no longer enters either number.
- **A game up is noticed by every check:** `game-lib.sh` (`game_up`: Steam's `reaper SteamLaunch AppId=`, the queue's
  test) replaces `steam_app_` (missed Broforce, p2) and the per-script `SteamLaunch AppId=` counts.
- **p3 part 1 "leaks" were the storm's own missed taps:** baseline 0 0 0 0, then switch/close "not within 2000 ms of
  the tap" in cycles 3, 6, 10, 12 left windows 8 and 11 open (host 2, layers 5, tasks 1). The bar's left quarter and the
  close button's centre lay under the window opened a moment before. Taps now go to an uncovered spot (`vispt`,
  elementFromPoint); a close that still misses is the close metric's "-" and the host closes it (logged), so the leak
  counts measure real leaks. Windows up before the bench are named in a NOTE and left alone (the queue closes a killed
  job's own: `ww_close_new`).
- **p3 rotate 23-30 s / unfold 33 s were the check's clock, not the product:** logcat 09:15:13.370 "screen 2440x2268"
  -> home laid out at .534 (164 ms), no window errors after; the next rotation came 32 s later because `settle_all`
  polled per window a host call, a page call and a Mac screenshot (2-8 s each). Not wb-drawn (rotate never used it).
  Now `rot_arm`: the page waits for the new size, every bench window live and still for 3 frames, and logs their rects;
  `wb-drawn.sh` (started in the same phone call as the rotation / unfold, its start the clock) waits until every rect is
  drawn (`window-render.py drawnall`). KWin 3.78's rotation sizing is untested by this run (the APK was c669f861).
- **Storm close "-" in all 20 cycles (p3 09:24):** `vispt`'s elementFromPoint found no spot even with nothing covering
  the window; it now tests geometry (no window at or above its z-index covers the spot).
- **leak-ww-layers 2 with 0 windows left:** read again for up to 10 s and named in `leak-layers.txt` (a late release
  vs a real leak; the names say whose).
- **p5 (phone clock):** part 1 "ended early, 0 failed" was the bench itself: `storm_leaks` re-set its positional args and
  died "$2: unbound variable" (fixed). The late layer was `Display 79 name="powos-ww-37"`: the last storm window's virtual
  display, still in SurfaceFlinger 13 s after the host's "3/4 display 79 released" (10:08:27.262), gone later - the
  helper now logs its release stages (touch device / display / reader ms).
  Settings open (window 42): launch 10:10:05.608 -> window 05.614 -> display ready 06.023 (409 ms in the helper:
  VirtualDisplay + placeholder touch device, now timed per stage) -> app started 06.063 -> first frame (live) 06.649 ->
  drawn 08.227 (1.58 s of Settings' own blank first frames). Ours: the 409 ms display; building a pre-made display (pool
  of one, with its touch device) would take it off every Android open.
  Unfold: fold 10:10:18.420; screen back 22.722; home's layout for the inner screen 23.283 (560 ms, a ResizeObserver
  loop error on the way); every window live and still 23.758; drawn at t0 + 4870 ms - the go-to-drawn part and the
  command's own latency are now in the watcher's line (go / rounds / last flat), next run.
- **Display pool (product, after p5):** the helper keeps one spare virtual display + its placeholder touch device
  (`SparePool`, `pool <w> <h> <dpi>` / `pool off`), made with no surface (composes nothing, no buffers) at the screen's
  size, resized in place on a fold/rotate (the default display's change), refilled on its own thread after each take,
  dropped when web windows are off or the helper exits. A take resizes it to the window and gives it its reader: the log
  says "pool hit, N ms" or "cold create: display N ms, touch device N ms". JVM: `SparePoolTest`. Phone numbers: owed (p6).
- Environment, not fixed here: one CDP eval is 2-8 s at Mac load ~35, setup (unfold, lock, home) took 2 min of
  part 1, and `drawn`/resize-settle are Mac-clock screencap polls (inflated the same way).

## 11-10 baseline (WINDOWS_FIX_PLAN.md 0.5, 0.6): every window check's last verdict

Read from the verify queue (`~/.cache/powos-verify-queue/runner.log` and `done/*.log`), 11-07..11-10. No window check
has a PASS on the phone in that span. Kind (0.6): **real** = the bug the check exists for, **check** = the check
itself, **env** = the phone/session at the time.

| check | board task | last result | kind | why |
|---|---|---|---|---|
| `ww-clamp.sh` | a-window-can-land-out-of-bounds | 11-10 02:20 FAIL timeout | check | open judged ok; then home's page answered nothing for the screen size ("no bar point (544 448) or screen size") and the cleanup ran past 300 s |
| `ww-stop.sh` | linux-web-window-stop-takes-2-1-s | 11-10 02:05 FAIL timeout | check | it runs all of `window-render --hidden`; the Android step (Calculator on a hidden display, "never mirrored") timed out at 210 s before the Linux step, so the Linux stop was never measured. The hidden-mirror hang may be a real bug of its own |
| `switcher-launch.sh` | launch-closes-overview | 11-10 02:13 FAIL timeout | check/env | no output after the build header for 300 s: home's page calls hang inside `wwc_start` |
| `plasma-modes.sh` | plasma-down | 11-10 01:3x FAIL timeout | check/env | home's `apps.launch` answered empty (kwin 3.74 running), then a touch-IRQ read hung |
| `window-task-ime.sh` | linux-apps-opened-as-their-own-task | 11-10 02:31 SKIP | env | the running KWin has no window-ime cap (0043 not in the session) |
| `kwin-hung-client.sh` | a-hung-game-crashes-kwin | 11-09 SKIP (ENV) | env | no `kwin_wayland` running at check time |
| `ww-popups.sh` | native-windows | 11-08 FAIL precondition, then SKIP folded | check/env | setup failed three times with the phone idle; then the phone was folded |
| `ww-resize.sh` | native-windows | 11-07 FAIL rc=1, then rc 3 (early) x5 | check | 11-07: `wwpt: command not found`; per-app jobs (kate, dolphin, calc, with resize-trace.py) queued 11-10 01:09, no verdict yet |
| `window-bench.sh` | window-handling-benchmark | 11-08 FAIL timeout (x9) | check | the full bench needed ~2x the budget; split into 4 parts 11-10 (above), parts queued 11-10 02:50 |
| `ww-opens.sh`, `ww-close-min.sh`, `ww-popup-x11.sh` | (three tasks) | queued 11-09 17:2x, rc 3 (touched/early) | - | no verdict yet: the user's phone was in use in every window |
| `ww-glue.sh` | native-windows | none since 11-08 | - | queued 11-10 02:5x |

Common cause of the check/env rows on 11-10's build 73df319d: **home's page stops answering CDP calls in the runner's
window** (an empty reply or a hang): ww-clamp, switcher-launch and plasma-modes all stop there. This is the first thing
to fix for phase 0's "done when" (a verdict within the budget), before any window bug can be judged.

Numbers (`pf=`, `lag=`, missed vsyncs per resize, the perfetto verdict from `resize-trace.py`): none yet - they come
from the queued `ww-resize` per-app jobs and window-bench parts 2-3; this section gets them when they land.

The emulator lane (plan 0.2) ran no job since 10-28: nobody queued one (`queue.sh add --dev emu` starts its runner;
two jobs of 10-28 still wait). Its lock also held "1 dead-holder", left in the real `~/.cache/powos-emu.lock` by
`test/tier1/test-emu-lock.sh`; on the Mac pid 1 fails `kill -0` (EPERM) so it was reclaimed, but as root it would block.
Hardened on agent/windows-p0 (pid 1 / junk is never a holder; the test uses a private cache dir).

## 12-25: resize still drops frames, four causes tested

`ww-resize.sh` with `WWR_APPS=kate` on the OnePlus (inner screen, 120 Hz, glass paused, slow VPN so `POWCHECK_BUDGET_S=1440`).
Missed shell vsyncs, in + out:

| run | edge | corner |
|---|---|---|
| 09:00 app started before its speed compile | 83 | 96 |
| 09:50 app speed-compiled and restarted | 94 | 68 |
| 10:00 memory compacted right before (`vm/compact_memory`) | 103 | 60 |
| 10:11 GPU floor 401 MHz (`devfreq/min_freq`) | 81 | - |
| 10:16 the same | 93 | - |

**These counts are too high, so don't compare setups with them.** The check read its frames up to 36 s after the drag
and counted what home drew after the finger lifted, while part of the drag itself had already left the 128-frame list.
Recounted from the saved traces, only while the finger moved (about 80 frames per drag, and only the part still in the list):

| run | edge in | edge out | corner in | corner out |
|---|---|---|---|---|
| 09:00 | 17 | 31 | - | 24 |
| 09:50 | 10 | 23 | 15 | 2 (57 ms seen) |
| 10:00 | 12 | - | 14 | 15 |

So the stutter is real, but it is 10-31 missed frames per drag, mostly single ones plus an occasional 50-80 ms pause.
`ww-resize.py` now reads the list on the phone right after the drag and counts only the frames under the finger.

By the old counts, none of the setups moves the edge beyond the runs' own spread (81-103); the corner ran only three times, once per setup, too
few to compare. The corner was not measured with the GPU floor, and at 10:16 the floor was already back at 124.8 MHz
when the run ended, so 401 MHz is unlikely to help rather than disproved.

What the traces show:
- SurfaceFlinger composites 96-100 % of the frames on the GPU, with the blur paused.
- The GPU sat at 220 MHz of 680 for nearly every sample of the 10:00 run.
- `WebViewFunctor::drawGl` sleeps for about 3/4 of its time (09:50, corner-in); the trace doesn't name what wakes it.
- `kcompactd0`/`kswapd0` were busy in the first drag of 09:50 only; the other drags missed frames without them.

Next: a control with the same swipe and the same count but no window (a page swipe), to split what the window costs from
what home and the measurement cost; then sched_waking in the trace config, to name what `drawGl` waits for.

## 12-25 night: why home's ready frame is shown late ("held") in a resize

Read from the 12 traced drags of 23:36-23:49 (`~/.cache/powos-verify/ww-resize-1225-{2336,2341,2345}`), per display frame:
SurfaceFlinger's start, its RenderEngine's CPU time, the GPU's time, and the end against the frame's deadline.

SurfaceFlinger composites every drag frame on the GPU (home's glass is blur, the window has rounded corners), at rest as
well as in a drag. It has ~10 ms from its wake-up. Of the vsyncs the display skipped, 131 had SurfaceFlinger's frame done
after its deadline, 44 had it in time but started late (home's next frame wasn't there yet) and 9 neither.

| SurfaceFlinger's RenderEngine ran on | frames | RenderEngine ms | GPU ms | start to done ms | against the deadline ms | vsyncs lost |
|---|---|---|---|---|---|---|
| a little core (dolphin, calc) | 236 | 5.3 | 4.6 | 15.4 | +5.7 | 70 |
| a big core (dolphin, calc) | 485 | 1.7 | 4.7 | 10.7 | +1.2 | 36 |
| a big core (kate) | 384 | 1.7 | 4.7 | 9.4 | -0.6 | 27 |

- Medians. The core: in kate's run SurfaceFlinger's main and RenderEngine threads were allowed on cores 3-7 only, in
  dolphin's and calc's on all (the affinity is in the trace's sched priority field, vendor-encoded). In earlier traces the
  narrow mask comes and goes in ~300 ms pieces, right after the vendor's resource daemon (urcc) ran.
- The GPU: 4.7 ms at its default 220 MHz of 680. With a 401 MHz floor (the 10:16 trace, kate edge in) 3.1-3.5 ms, and the
  frame done 2.5 ms before its deadline.
- Fix: `display-boost.sh` / `shell/DisplayBoost.kt` - both held for the drag only, rooted phones only. Not measured on the
  phone yet.

## 12-27: Android windows' live resize, and the page's own spikes in a drag

What `ww-resize.sh` counts: display frames missed while the finger moves, drag in / out (at most 5 each).

- **Every resize of a virtual display is a WindowManager display change**: a queued ~170 ms transition plus a reconfigure
  of the input reader. A 0.7 s drag asked for ~15 of them, so the app was still catching up 1.1-1.4 s after the finger
  left. Now the app's *task* is resized inside a display that keeps its size (`LiveSize.kt`), one size at a time, the next
  only once the app has drawn the last; the display gets its final size once, at the end. 5-8 sizes a drag, settled
  0.17-0.34 s after the release.
- **The task's last size and the display's must be set in that order, on one thread.** Set from two, the task joined the
  display's transition and its layer kept the old crop: a strip at the right or bottom edge showed what was behind the
  window (2 of ~7 tries). `ww-resize.py` fails on it now (`cut`: the app shows less than it drew).
- **`cdp.sh long [secs]`** lists each task of 12 ms or more on the page's main thread and what it did. In Dolphin's and
  Kate's edge drags (95 such tasks in 13 s) two things stood out beyond the frame's normal work:
  - home's full scroller walk, 2.5-10 ms, several times a drag: the drag adds and removes the window's shadow slices, and
    the watcher took them for a change of home. It leaves the windows' layer out now.
  - the press: two hit tests, the second after the press had changed styles (5-13 ms). It reads once, first.

| build | calc edge | calc corner | dolphin edge | dolphin corner | kate edge | kate corner |
|---|---|---|---|---|---|---|
| b704f1d43 (12:48) | 8/1 | 6/9 | 7/6 | 3/3 | pass | pass |
| 3d279eee5 (13:52) | 3/1 | 0/2 | 3/2 | 10/3 | 11/8 | 2/3 |
| 0b294eece (14:16) | 3/9 | 0/4 | 1/6 | 0/4 | 1/7 | 1/4 |

- **What was left of the outward edge was the check's.** The bench's window opens 378 px wide, half the screen is 374, and
  a side within 16 px of a half snaps to it: each drag back out ended with ~100 ms of a window standing still on purpose.
  Eight drags recorded frame by frame (finger, width, display) had one pause each, the snap's, and one real stall (67 ms,
  at the first move). `ww-resize.py` (`holds`) no longer counts vsyncs where moves reached the page and the size stayed.
- **What the remaining misses are not** (12-27 afternoon, 20 traced and 40 counted drags): not the GPU's clock. It runs at
  550-680 MHz in a drag already; a 550 MHz floor in place of 401 gave means of 5.0 / 5.4 missed (in / out) against
  6.6 / 4.1, one starved pair left out. `cdp.sh spend` gives the page's own work: ~7 ms a frame.
- **ColorOS caps the big cores as the case warms**: at 36 C, in balanced mode, 1.79 of 2.80 GHz and 1.6-2.2 of 3.19 on the
  prime core (`/sys/kernel/msm_performance/parameters/cpu_max_freq`). The one starved pair of drags (41 and 31 missed)
  was at the lowest cap. It is the vendor's heat policy; PowOS leaves it alone and must fit under it.
- **The verify pill's clock laid out the top-most window every second, in every measured drag.** It shows whole minutes now.

## 12-27 evening: a finger isn't where the page's hit test says

- **The phone's WebView moves a touch to the nearest element that answers a click**, some 20 px around. An element with
  pointer handlers only doesn't count. `elementFromPoint` said a window's edge zone, the pointerdown's target was home's
  bar 7 px below, and the launcher opened. A click listener on the zone (and on the app's body) settles it; tried on the
  phone with and without, one run each. Neither the page gate nor `elementFromPoint` shows it: log the event's target.
- **The bench runs in six parts** (`--round R --part K --of 6`); whole, it can't fit its clock.
