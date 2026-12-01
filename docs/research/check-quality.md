# On-device check quality (measured 2026-12-01)

User 12-01: "the on device tests really suck" -> "debug and fix the testing properly". This measures how often a
phone check's verdict was about the check rather than the product, so fixes go where the lies are.

Recompute any time (the monitoring round tracks it):

```sh
tools/phone/verify/quality.py                 # last 14 days, worst 10 checks
tools/phone/verify/quality.py --days 35 --md  # full markdown table
tools/phone/verify/quality.py --fails         # every FAIL with its class and the commit that decided it
```

## Method

- A **run** = one finished job in `~/.cache/powos-verify-queue/done/` (log mtime in the window); its verdict is the
  runner's last `PASS|FAIL ...|SKIP ...|INVALID ...:` line. **not judged** = rc-3 tries (`.log.tries`: user touch,
  folded, dozing, a game up, camera in use). **p50** = median judged-try time from `runner.log`.
- Each FAIL is classed from the log and the git log of the 48 h after it (cut at the script's next PASS):
  **env** (queue `ENV:` line, adb offline/unauthorized, screen off, CDP dead, test app absent), **check** (the
  check's own code died - the verdict is `FAIL rc=126|127`, or a bash `<file>: line N: ... unbound variable|syntax
  error|command not found` / a Python traceback or SyntaxError whose frame is in the check's OWN files (its script,
  `tools/phone/verify/*`, their `/var/tmp/powos-*` phone copies, inline `python3 -c`) - or a follow-up commit changed
  only the check / named it from the shared check code), **product** (a product commit named the script or task, or
  changed product + check together under a product subject, or - with no commit deciding it - a structured
  `RESULT <check>: FAIL <step>` verdict), **flaky** (passed again in 48 h, nothing naming it changed), **open**
  (still failing / not re-run). A verdict naming a product step (`RESULT x: FAIL <step>`, `FAIL step:`) is never
  "the check died", whatever noise sits beside it. False-fail rate = (check + env + flaky) / FAILs.
- Heuristic limits: commit-to-FAIL attribution is by time window + names, so a FAIL followed by both a check fix and
  a product fix counts as whichever landed first. The queue was mostly idle 11-19..11-23, so 14 days holds only
  145 runs; the 35-day view (1058 runs) is the steadier number. Spot-checked against the 11-28 triage in the brief:
  automations x2, aod, standby, focus-modes 07:00 + 08:57 classed check; focus-modes 04:42/05:02 and live-text
  classed product (their next commits were product fixes that also changed the check).

## Headline

| window | runs | PASS | FAIL | SKIP/INVALID | not-judged tries | check | env | flaky | product | open | false-fail |
|---|---|---|---|---|---|---|---|---|---|---|---|
| 14 days | 151 | 56 | 75 (5 timeout) | 20 | 55 | 38 | 1 | 6 | 26 | 4 | **60%** |
| 35 days | 1064 | 535 | 446 (72 timeout) | 83 | 506 | 179 | 7 | 73 | 168 | 19 | **58%** |

(Re-measured 12-01 after the classifier correction below.) Close to six in ten FAILs said nothing about the product;
~38% were a product bug. Counting every queue slot (1064 runs + 506 rc-3 tries = 1570), 535 PASS + 168 product
FAILs = 45% gave a trustworthy answer about the product.

### Correction (12-01, quality-fix)

The first version classed a FAIL as "the check's own code died" on ANY `No such file or directory` / `command not
found` / `syntax error` / traceback text anywhere in the log. That read stderr noise as a crash: bf-lib's
`/proc/<pid>/cmdline` read of a process that had exited, a `grep` of a temp file already removed, `adb: cannot stat`
of a missing package, an `awk` error - and turned 8 bf-coldstart `RESULT bf-coldstart: FAIL frame-*` FAILs (the game
never drew a frame; e44de58f) into "check". Now only rc 126/127, or a bash/Python error located in the check's own
files, count, and never when the verdict names a product step; a `RESULT <check>: FAIL <step>` with no check fix
after it is product, not flaky (an intermittent product fault, not a check that lied). Same data, before -> after:

| window | check | env | flaky | product | open | false-fail |
|---|---|---|---|---|---|---|
| 35 days | 189 -> 179 | 7 -> 7 | 81 -> 73 | 150 -> 168 | 19 -> 19 | 62% -> **58%** |
| 14 days | 38 -> 38 | 1 -> 1 | 6 -> 6 | 26 -> 26 | 4 -> 4 | 60% -> 60% |

Per script (35 days): bf-coldstart 8 check + 9 flaky + 0 product (100% false) -> 0 + 1 + 16 (6%); bf-launchpaths
100% -> 33%; kwin-install 100% -> 50%; bf-pacing 100% -> 86% (its bf-frames.py tracebacks stay check). Of the 35
FAILs the old text rule hit, 22 still are own-code crashes (8 unbound variable, 5 rc 126/127, 6 Python errors in
check code, 1 bash syntax error, 1 command not found, ...); the rest now go by the commits. The 14-day window had no
noise-only cases, so it is unchanged. Test: `test/tier1/test-quality-classify.py` (fixture logs in
`test/tier1/fixtures/check-quality/`).

## Top 10 worst checks (35 days, by false FAILs)

| script | runs | pass | fails | timeout | skip | notjudged | check | env | flaky | product | open | false% | skip% | p50 s |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| e2e-desktop.sh | 132 | 76 | 50 | 13 | 6 | 27 | 17 | 2 | 23 | 8 | 0 | 84% | 5% | 174 |
| ww-resize.sh | 37 | 3 | 34 | 6 | 0 | 81 | 18 | 0 | 0 | 15 | 1 | 53% | 0% | 169 |
| window-bench.sh | 26 | 4 | 21 | 8 | 1 | 33 | 9 | 0 | 8 | 4 | 0 | 81% | 4% | 222 |
| game-resize.sh | 34 | 4 | 30 | 2 | 0 | 2 | 7 | 0 | 3 | 19 | 1 | 33% | 0% | 303 |
| board-look-windows.sh | 32 | 14 | 18 | 0 | 0 | 11 | 6 | 0 | 4 | 6 | 2 | 56% | 0% | 81 |
| perf-scenarios.sh | 20 | 5 | 12 | 5 | 3 | 69 | 2 | 0 | 5 | 5 | 0 | 58% | 15% | 162 |
| direct-scanout-on.sh | 17 | 8 | 7 | 0 | 2 | 1 | 0 | 0 | 7 | 0 | 0 | 100% | 12% | 149 |
| steam-launch-placeholder.sh | 13 | 1 | 9 | 0 | 3 | 2 | 5 | 0 | 1 | 3 | 0 | 67% | 23% | 65 |
| plasma-modes.sh | 11 | 1 | 9 | 2 | 1 | 6 | 6 | 0 | 0 | 1 | 2 | 67% | 9% | 112 |
| bf-pacing.sh | 47 | 31 | 7 | 2 | 9 | 24 | 6 | 0 | 0 | 1 | 0 | 86% | 19% | 180 |

e2e-desktop (23 flaky, 17 check), ww-resize (18 check, 81 not-judged tries), window-bench (9 check + 8 flaky,
8 timeouts) are where a fix buys most. direct-scanout-on: 7/7 FAILs flaky. bf-coldstart left the list with the
12-01 correction (16 of its 17 FAILs were real frame-* product FAILs, not check crashes).

## Recurring bug classes (from the deciding commits + logs, 35 days)

1. **The script never ran its logic** - rc 127/126 (5 after the 12-01 correction; the earlier "15 No such file"
   counted stderr noise such as `/proc/<pid>/cmdline` races): not found or `Permission denied`,
   queued before the script reached origin, or without the exec bit. Fix: `queue.sh add` refuses a script that
   origin lacks or that is not executable (it already knows origin runs the copy).
2. **Shell/Python pitfalls in the check** - unbound variable (8), Python tracebacks / SyntaxError in inline `python3
   -c` (9), bash syntax errors (2), plus the brief's grep -q SIGPIPE x3, su -c quoting x2, brace expansion, bare
   `[ ] &&` as the last line (rc 1 on an all-pass round). `tools/agents/shell-pitfalls.py` catches some; add
   `bash -n` + `py_compile` of every heredoc/`-c` body and `set -u` coverage to its tier-1 sweep.
3. **Wrong model of the screen** - tapping/swiping at spots that are not what the check thinks: home not in front
   (home-front.sh, 6), AI page not reached, swipes starting on a floating window, display-space vs window-space
   sides, an invisible Open Canvas counted, the gesture strip. Checks need one shared "be on page X, verified" step
   in base.sh (TOOLKIT agent's lib) instead of per-check navigation.
4. **Wrong fixture / subject** - notification posted as root (dropped), the user's Calculator or the Plasma entry
   used as the test app, a wrong dream command name, JSON args shape to the bridge, "no app free to type in",
   missing test peers (drops/handoff). Fixtures belong in the lib, made by the check, never borrowed from the user.
5. **Budget overruns** - 72 `FAIL timeout` in 35 days (window-bench 8, e2e-desktop 13, perf-scenarios 5): steps
   with no own deadline. Each check needs per-step caps that end in a verdict inside its budget.
6. **Races (flaky)** - 80 FAILs passed again with no change naming the check: settle waits by time instead of by
   state (e2e-desktop, direct-scanout-on, window-bench).
7. **Not judged / SKIP churn** - top rc-3 reasons: user touched (32), camera in use (31+13), folded (25), screen
   dozing (22), a game up (24), full-screen window up (10). A 12 h pause with no `until` (brief) adds to it.

## Last 14 days, every script

| script | runs | pass | fails | timeout | skip | notjudged | check | env | flaky | product | open | false% | skip% | p50 s |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| game-resize.sh | 16 | 3 | 13 | 0 | 0 | 1 | 3 | 0 | 2 | 8 | 0 | 38% | 0% | 283 |
| switcher-canvas-dock.sh | 8 | 0 | 8 | 0 | 0 | 0 | 5 | 0 | 0 | 3 | 0 | 62% | 0% | 102 |
| board-look-windows.sh | 5 | 0 | 5 | 0 | 0 | 3 | 4 | 0 | 0 | 1 | 0 | 80% | 0% | 122 |
| ai-tab-head.sh | 5 | 1 | 4 | 0 | 0 | 0 | 3 | 0 | 0 | 0 | 1 | 75% | 0% | 57 |
| az-scrub.sh | 5 | 1 | 3 | 0 | 1 | 1 | 1 | 0 | 2 | 0 | 0 | 100% | 20% | 58 |
| focus-modes.sh | 5 | 1 | 4 | 0 | 0 | 0 | 2 | 0 | 0 | 2 | 0 | 50% | 0% | 31 |
| home-stack.sh | 3 | 0 | 3 | 0 | 0 | 2 | 2 | 0 | 0 | 1 | 0 | 67% | 0% | 88 |
| scroll-own.sh | 3 | 0 | 3 | 1 | 0 | 0 | 2 | 0 | 0 | 1 | 0 | 67% | 0% | 289 |
| automations.sh | 4 | 2 | 2 | 0 | 0 | 0 | 2 | 0 | 0 | 0 | 0 | 100% | 0% | 72 |
| perf-scenarios.sh | 4 | 2 | 2 | 1 | 0 | 4 | 2 | 0 | 0 | 0 | 0 | 100% | 0% | 176 |
| inner-rotation-back.sh | 6 | 2 | 4 | 0 | 0 | 11 | 1 | 0 | 0 | 3 | 0 | 25% | 0% | 113 |
| ai-stop.sh | 3 | 1 | 2 | 0 | 0 | 1 | 1 | 0 | 0 | 1 | 0 | 50% | 0% | 69 |
| waypipe-window.sh | 3 | 1 | 2 | 1 | 0 | 3 | 1 | 0 | 0 | 1 | 0 | 50% | 0% | 151 |
| ww-shadow.sh | 3 | 1 | 2 | 0 | 0 | 0 | 1 | 0 | 0 | 1 | 0 | 50% | 0% | 92 |
| ww-keyboard.sh | 5 | 0 | 1 | 0 | 4 | 5 | 1 | 0 | 0 | 0 | 0 | 100% | 80% | - |
| aod.sh | 3 | 1 | 1 | 0 | 1 | 0 | 1 | 0 | 0 | 0 | 0 | 100% | 33% | 30 |
| standby.sh | 3 | 1 | 1 | 0 | 1 | 0 | 1 | 0 | 0 | 0 | 0 | 100% | 33% | 30 |
| auto-app-permissions.sh | 2 | 1 | 1 | 0 | 0 | 0 | 1 | 0 | 0 | 0 | 0 | 100% | 0% | 78 |
| bf-pacing.sh | 3 | 2 | 1 | 0 | 0 | 0 | 1 | 0 | 0 | 0 | 0 | 100% | 0% | 273 |
| fold-layout-sync.sh | 1 | 0 | 1 | 0 | 0 | 0 | 1 | 0 | 0 | 0 | 0 | 100% | 0% | 108 |
| folder-clip.sh | 1 | 0 | 1 | 0 | 0 | 3 | 0 | 1 | 0 | 0 | 0 | 100% | 0% | 104 |
| glass-cost.sh | 9 | 8 | 1 | 1 | 0 | 15 | 0 | 0 | 1 | 0 | 0 | 100% | 0% | 103 |
| shade-panel.sh | 1 | 0 | 1 | 0 | 0 | 0 | 1 | 0 | 0 | 0 | 0 | 100% | 0% | - |
| side-dock-layout.sh | 2 | 1 | 1 | 0 | 0 | 0 | 1 | 0 | 0 | 0 | 0 | 100% | 0% | 188 |
| speech-test.sh | 2 | 1 | 1 | 0 | 0 | 0 | 0 | 0 | 1 | 0 | 0 | 100% | 0% | 48 |
| ww-kb-button.sh | 2 | 0 | 2 | 0 | 0 | 1 | 0 | 0 | 0 | 0 | 2 | 0% | 0% | 96 |
| live-text.sh | 3 | 1 | 1 | 0 | 1 | 0 | 0 | 0 | 0 | 1 | 0 | 0% | 33% | 72 |
| account-sync.sh | 1 | 0 | 1 | 1 | 0 | 0 | 0 | 0 | 0 | 0 | 1 | 0% | 0% | 924 |
| bf-resize.sh | 2 | 1 | 1 | 0 | 0 | 4 | 0 | 0 | 0 | 1 | 0 | 0% | 0% | 324 |
| run.sh | 1 | 0 | 1 | 0 | 0 | 0 | 0 | 0 | 0 | 1 | 0 | 0% | 0% | 282 |
| system-tools.sh | 1 | 0 | 1 | 0 | 0 | 0 | 0 | 0 | 0 | 1 | 0 | 0% | 0% | - |
| drops.sh | 2 | 0 | 0 | 0 | 2 | 0 | 0 | 0 | 0 | 0 | 0 | - | 100% | - |
| searchbar.sh | 2 | 0 | 0 | 0 | 2 | 0 | 0 | 0 | 0 | 0 | 0 | - | 100% | - |
| handoff.sh | 1 | 0 | 0 | 0 | 1 | 0 | 0 | 0 | 0 | 0 | 0 | - | 100% | - |
| live-island.sh | 1 | 0 | 0 | 0 | 1 | 0 | 0 | 0 | 0 | 0 | 0 | - | 100% | - |
| lock-charge.sh | 1 | 0 | 0 | 0 | 1 | 0 | 0 | 0 | 0 | 0 | 0 | - | 100% | - |
| lock-fingerprint.sh | 1 | 0 | 0 | 0 | 1 | 0 | 0 | 0 | 0 | 0 | 0 | - | 100% | - |
| lock-media.sh | 1 | 0 | 0 | 0 | 1 | 0 | 0 | 0 | 0 | 0 | 0 | - | 100% | - |
| pow-folder.sh | 1 | 0 | 0 | 0 | 1 | 0 | 0 | 0 | 0 | 0 | 0 | - | 100% | - |
| bf-coldstart.sh | 3 | 1 | 0 | 0 | 2 | 0 | 0 | 0 | 0 | 0 | 0 | - | 67% | 230 |
| camera-ring.sh | 1 | 1 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | - | 0% | 81 |
| e2e-desktop.sh | 1 | 1 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | - | 0% | 95 |
| find-my.sh | 1 | 1 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | - | 0% | 7 |
| glass-method.sh | 2 | 2 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | - | 0% | - |
| keyboard-ai-reply.sh | 1 | 1 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | - | 0% | 43 |
| kwin-activate.sh | 1 | 1 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | - | 0% | 29 |
| kwin-install.sh | 1 | 1 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | - | 0% | 30 |
| lib-install.sh | 1 | 1 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | - | 0% | 20 |
| lock-custom.sh | 1 | 1 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | - | 0% | 5 |
| lock-notif-expand.sh | 2 | 2 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | - | 0% | 22 |
| pkg-install.sh | 1 | 1 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | - | 0% | 16 |
| pow-apps-reachable.sh | 1 | 1 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | - | 0% | 6 |
| probe.sh | 1 | 1 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | - | 0% | 8 |
| side-dock-align.sh | 1 | 1 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | - | 0% | 250 |
| side-dock-width.sh | 1 | 1 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | - | 0% | 222 |
| statusbar-icons.sh | 1 | 1 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | - | 0% | 22 |
| swipe-trace.sh | 4 | 4 | 0 | 0 | 0 | 1 | 0 | 0 | 0 | 0 | 0 | - | 0% | 93 |
| window-render.sh | 1 | 1 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | - | 0% | 54 |
