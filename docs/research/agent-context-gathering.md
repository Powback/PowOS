# How agents gather context before their first edit (2026-12-01)

The user, 12-01: "review the tool calls all the agents used to gather context, can't we automate it properly with a
[compose-type] cli skill or something". Measured with `tools/agents/context-audit.py` (reuses `retro.py`'s
transcript loader), automated with `tools/agents/context`.

## Data

79 PowOS subagent transcripts (`~/.claude/projects/*/<session>/subagents/agent-*.jsonl`, the files the coordinator's
`/private/tmp/claude-501/.../tasks/*.output` link to), 11-26..12-01, filtered to PowOS briefs. "Pre-edit" = every
tool call before the agent's first Edit/Write (or Bash `cat >`/`tee`/`sed -i`). Tokens = tool result chars / 4.
Rerun: `tools/agents/context-audit.py --days 5` (`--agents` per agent, `--json` raw).

| measure (per agent, before the first edit) | median | p90 |
|---|---|---|
| tool calls | 18 | 34 |
| result tokens read | 19.1k | 32.4k |
| wall-clock (model + tool) | 155 s | 275 s |

Fleet total over the 79 agents: 1,560 pre-edit calls, 1.55 Mtok of results, 4.0 h.

| call kind (pre-edit) | calls | result tok | note |
|---|---|---|---|
| cat / sed -n / head (file reads) | 535 | 822k | 462 of them `sed -n a,bp` ranges; median 7 re-reads of an already-read file per agent |
| grep / rg / git grep | 482 | 281k | 13 returned nothing |
| ls / find (tree orientation) | 115 | 93k | 51/79 agents |
| `tools/agents/where` | 81 | 75k | 49/79 agents used it at least once |
| bash other (device probes, python one-offs) | 119 | 68k | |
| worktree.sh new | 57 | 23k | |
| git log / show / blame | 45 | 51k | 29/79 agents dug the area's history |
| phone probes (adb.sh, cdp.sh) | 45 | 16k | 11 agents probed the phone before editing |
| queue.sh help / verify scripts | 44 | 65k | |
| Read tool | 10 | 43k | agents use Bash for nearly all reads |
| board (`powos agents`) | 5 | 3k | |
| Skill tool | 2 | 0 | (loads nothing from ~/pw, f212) |

Most-read files (pre-edit; reads / distinct agents / result tok):

| file | reads | agents | tok |
|---|---|---|---|
| shell/bridge.ts | 78 | 25 | 34k |
| .../shell/ShellBridge.kt | 72 | 24 | 44k |
| shell/types.ts | 53 | 22 | 25k |
| shell/dev/gate.mjs | 42 | 18 | 34k |
| .../AndroidManifest.xml | 30 | 13 | 16k |
| shell/ui/webwindows.tsx | 23 | 7 | 21k |
| tools/agents/shell-pitfalls.py | 23 | 4 | 14k |
| tools/phone/ship.sh | 23 | 3 | 18k |
| shell/ui/screens.tsx | 22 | 6 | 16k |
| shell/dev/gate.sh | 15 | 9 | 19k |
| tools/phone/verify/queue.sh | 12 | 9 | 12k |
| tools/phone/verify/base.sh | 12 | 5 | 9k |
| .claude/skills/powos-shell/SKILL.md | 10 | 7 | 21k |
| tools/agents/worktree.sh | 9 | 8 | 15k |
| tools/agents/land.sh | 9 | 8 | 9k |

Wasted reads (read before the first edit, never edited and never named in the hand-back): 533 file-reads,
365k of 1.18 Mtok read (31%). Top: ShellBridge.kt (16 agents), gate.mjs (15), types.ts (15), bridge.ts (13),
AndroidManifest.xml (12), state.ts, shell.css (7), gate.sh (6), land.sh, queue.sh, WebWindows.kt, adb.sh,
PowStation.kt, worktree.sh (5), AGENT-HANDBOOK.md (4).

`where` hit quality: of the 151 code files the where-using agents went on to edit, 23 (15%) appeared in that agent's
own where output. Agents that used where still did a median 16 greps/reads before editing (23 pre-edit calls vs 13
for agents without it - where gets used on the harder tasks, and doesn't end the search: one query, top 8 files, no
line ranges, no tests or history).

## Top 10 patterns

1. **The bridge triplet, every time**: 34/79 agents read bridge.ts + ShellBridge.kt + types.ts (147 calls, 165k
   tok), in 100-line `sed -n` windows hunting for one call's definition; 13-16 of them never touched the file.
2. **Gate archaeology**: 22 agents read gate.mjs / gate.sh (49 calls, 72k) to learn how to add or run a scene;
   15 of them didn't edit it.
3. **Verify-script discovery**: 27 agents read queue.sh help, base.sh, e2e-lib.sh or an existing verify script
   (73 calls, 111k) to learn how to write or queue a check.
4. **Re-reading the process**: 25 agents read worktree.sh / land.sh / the handbook / ship.sh / shell-pitfalls.py
   (51 calls, 96k) for rules the brief already stated in one line.
5. **Area history by hand**: 29 agents ran git log/show (45 calls, 51k) to find the commit that last touched the area.
6. **Grep over where**: 482 raw greps vs 81 where calls; 51 agents spent 115 calls on ls/find orientation.
7. **Chunked re-reads**: 462 `sed -n` range reads; median 7 re-reads of a file the agent had already opened.
8. **Manifest spelunking**: 13 agents read AndroidManifest.xml (31 calls) for a receiver/permission name.
9. **Skills barely read**: only 15/79 agents opened their area SKILL.md (19 calls, 48k - each read is ~2.5k tok of a
   40-86k file); the quick recipe is what they needed.
10. **Board rarely consulted**: 3 agents looked up their board task; the brief carried the context instead, so a
    pack must take its scope from the brief text, not only from a task id.

## What was built: `tools/agents/context`

One call, one pack (default budget 15k tokens), cached per repo HEAD:

- `rules` - the standard rules block (patterns 4) - worktree, land.sh, queue rules, HACK registry, friction, hand-back
- `task` - the board task (when `--task`, or the brief's `worktree.sh new <id>` is a task id): step, note, commits,
  latest check verdicts
- `files` - files the brief names (paths, bare script names like `shell-pitfalls`, commit shas -> their files,
  identifiers it backticks -> the file that defines them) + `where` over the whole ask and over each sentence/step
  of it; each with its line anchor, the lines matching the brief, and an outline (`name:line`) - patterns 1, 6, 7
- `together` - files usually changed in the same commits (pulls in types.ts/bridge.ts/tests/docs) - pattern 1, 5
- `checks` - `where --files` for the top files (tier1 tests, gate scenes, verify scripts) + how to run/queue - 2, 3
- `bridge` - the bridge calls those files make, with their ShellBridge.kt / bridge.ts / types.ts lines - 1
- `skill` - the owning skill's Quick recipe (the skill that names the most pack files) - 9
- `history` - recent commits on those files, one line each - 5
- `hacks` - HACK registry rows for those files

Use: `tools/agents/context "<brief>"` or `--task <id>`; the coordinator uses `tools/agents/context --brief - <
brief.txt` to get the brief with the pack appended. `worktree.sh new <name>` writes the pack for a board task named
`<name>` to `<worktree>/.powos-context.md` and prints its path.

## Validation (replay)

`tools/agents/context-audit.py --replay 5`: each of the 5 most recent agents' briefs through
`context --rev <origin/main when the agent started>` (tree, history and where index as of then - no peeking at the
agent's own fix). Recall = the agent's edited files that existed at that rev and appear anywhere in the pack.

Before the hubs section (first cut, 10 agents): mean recall 66% (37/58 files). After (`hubs` + `together` 16 +
per-sentence `where` + identifier definitions + bare script names), the 10 most recent agents with edits:

| agent task | rev | recall | pack tok | missed |
|---|---|---|---|---|
| context-gathering (this task) | 3a6bad42 | 1/1 | 6.1k | - |
| fps-meter | 9278e0ac | 5/5 | 6.1k | - |
| swipe-jank | 93f551d1 | 1/5 | 6.8k | cdp.ts, homedrawn.ts, VerifyRun.kt, VerifyPillGlassTest.kt |
| glass-lens | 214bb74d | 4/6 | 5.8k | WallpaperBackdrop.kt, ShellNative.kt |
| devices-tab-ring | bf3f75e9 | 13/17 | 7.0k | account.tsx, aidevices.tsx, DropInbox.kt, Drops.kt |
| cleanup-next | b8c759bb | 1/5 | 4.7k | aiboard.tsx, apps/powos-progress/* (brief said "next cleanup item") |
| board refusal msg | 2f7e6f20 | 6/6 | 5.1k | - |
| focus-digest2 | 7a9386f6 | 6/6 | 6.0k | - |
| sh-quote | 2573605f | 1/2 | 5.8k | base.sh (`sh_` is defined in 20+ scripts) |
| focus-digest | fc471b9f | 4/4 | 5.6k | - |

**Mean recall 73% (file-weighted 42/57 = 74%), every pack 4.7-7.0k tok (budget 15k).** 6/10 at 100%. Below the 80%
target on the full 10; the misses are (a) open-ended briefs whose files are discovered by measuring (swipe-jank:
"profile a page switch") or by picking from a list (cleanup-next), and (b) files one hop away from the named ones
(WallpaperBackdrop.kt next to GlassBlur.kt). The 5 replay cases in test/tier1/fixtures/context (fps-meter,
glass-lens, sh-quote, focus-digest, auto-fire) score 83% and are the tier-1 gate (>= 80%, <= 15k tok).

Next levers (not done): one-hop expansion of the top 3 files' imports/callers; a "measure first" brief gets the
perf tools (shell/dev/perf, tools/phone/cdp.ts) by kind; use the remaining ~8k budget for second-ring files.

## Trend

| date | change | replay --replay 10 recall | max pack | s / pack | replay wall | tier-1 cases |
|---|---|---|---|---|---|---|
| 12-01 a0d0cb11 | first cut (table above) | 73% (42/57) | 7.0k | ~25 | 3-10 min | 83% |
| 12-01 context-v2, before | same tool, 10 most recent agents then | 68% (43/64) | 7.0k | 26.5 (own brief) | 4:01 | 83% |
| 12-01 context-v2, after | below | 79% (44/60) | 7.6k | 7.4 (4 at once; 3.5 alone, HEAD) | 0:32 | 100% (19/19) |

The window moved by two agents between before and after (context-v2 and auto-land in, sh-quote and focus-digest2
out), so per-agent: glass-lens 4/6 -> 6/6 (WallpaperBackdrop.kt, ShellNative.kt: co-change), swipe-jank 1/5 -> 2/5
(cdp.ts: perf section), devices 13/17 -> 14/17, this brief 3/3 (tools/agents/context, extension-less).

What changed (context-v2):
- **Hot spot**: `where`'s query matching was all-pairs (query words x every word of every commit/symbol): a 1500-char
  brief took 22 s per `where`, and the pack ran 9 of them + 8 `where --files` as subprocesses (24 of 28 s CPU). Now
  `where` is imported once (one index load), query words match through a prefix map, and ranks score only commits /
  paths sharing a word with the query (inverted indexes, built once per index). Same output (byte-compared JSON).
  `defined_in` was one ERE `git grep` per identifier over a `--rev` tree (~1.5 s each): now one `-F -w` grep.
- **Co-change was always empty**: `git log -- <file> --name-only` lists only that file; `--full-diff` fixed both
  `together` and the new ranking.
- **Extension-less executables** named by path (`tools/agents/context`, `bin/powos`) resolve; named-file order is
  the brief's order; files of a commit the brief names go after them.
- **one hop** section: TS imports/importers (relative specifiers), Kotlin classes used/using (targets/android class
  map), `source`/`.` scripts, paths a script names + sibling scripts it runs by name + the lib/ program behind each
  `powos <sub>` (bin/powos dispatch); round-robin over the top 6 files, ranked by co-change.
- **perf** section: a brief that says measure/profile/perf/fps/jank/trace gets the measuring tools with one-line usage.
- Board reads cached 10 min (`POWOS_CONTEXT_BOARD_TTL`), negatives too; replay runs 4 packs at once.

Still missed: settings briefs (shell/screens.ts, ShellScreens.kt - "Settings >" doesn't reach the screens
registry through `where`), open-ended cleanup picks, and the full-ask `where` query on long briefs returns generic
refactor commits (the per-sentence queries carry the recall).

### 12-01: after the first edit (where the 9-33 min goes)

The pack fixed the pre-edit phase; these five agents still took 9-33 min. Their post-first-edit wall time, split by
the tool behind each call (tool_use -> its tool_result; a chained command counts once, under its most expensive step:
gate > Kotlin compile > land.sh > queue.sh > board CLI > task-tool run > tier-1/own tests > git > poll; model = the
gap from a tool_result to the next tool_use). Seconds:

| agent (task) | wall | post-edit | model | shell gate | Kotlin compile | land.sh | tier-1 / own tests | task-tool runs | polls | queue.sh | board CLI | reads | edits+git |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| a513afa56e (auto-land) | 28.1 min | 1363 | 403 | - | - | 62 | 346 | 325 (land-watch, efficiency.py) | 121 (launchd) | - | - | 59 | 37 |
| a1f4071d5b (glass toggle) | 30.2 min | 1663 | 282 | **709 + 186 poll** | 118 | 266 | 18 | - | (in gate) | 80 | - | 28 | 7 |
| a880f32ba2 (context-v2) | 16.8 min | 969 | 409 | - | - | 33 | 68 | 250 (replay, profile) | - | - | - | 3 | 146 |
| ab45d5140a (context-v3) | 9.3 min | 504 | 202 | - | - | 23 | 60 | 227 (replay) | - | - | - | 1 | 0 |
| a058988814 (context pack) | 33.1 min | 1872 | 609 | - | - | 62 | 66 | 976 (replay 10, 4-10 min each) | 154 (on the replay) | - | 48 | 15 | 35 |
| **sum** | | **6371** | **1905** | **895** | 118 | 446 | 558 | 1778 | 275 | 80 | 48 | 106 | 225 |

Measured with a throwaway transcript splitter (efficiency.py's tool_use/tool_result walk + a per-segment classifier
on the executed program); per-call tool time is an overestimate where calls ran in parallel. Reading it:
- **Model time is 30%** (1905 of 6371 s); tool time is the rest, so the post-edit phase is tool-bound.
- **Task-tool runs** (1778 s) are the agents running the tool they were building: `context-audit.py --replay`
  took 4-10 min per run before context-v2 (a880) cut it to 0:32. Already fixed; not a shared cost any more.
- **The one big shared-tool cost: the unscoped `--shots`** in a1f4's gate. `GATE_ONLY='^(home|glass-method)$'
  shell/dev/gate.sh --tree --shots DIR` scoped the scenes but not the renders: shots.mjs rendered every scene,
  224 PNGs in 16 min, hit the run's cap (`shots: the render run failed`, `gate: pass in 1025 s`) and never reached
  most scenes - the same gate without `--shots` was 53 s. 786 s of a1f4's 1663 s post-edit (47%).
- land.sh: 23-62 s when clean; a1f4's 266 s is a Kotlin push (kotlin complexity lint + pre-push + ship request),
  a513's two refusals were the pre-push shellcheck container not seeing `~/pw` (fixed by that agent: the landing
  copy now lives under `~/.cache`). Board CLI 48 s was a058 timing it (the pack caches board reads since v2).
- Kotlin compile-check (jvm-offload, warm) 101 s once; verify `queue.sh add` ~40 s per add (2 in a1f4).

Fix (this commit): a scoped gate scopes its shots - 1025 s (and no complete render) -> 189 s, 5.4x. gate.sh, with `GATE_ONLY` set and `SHOTS_ONLY` unset, derives
`SHOTS_ONLY` from GATE_ONLY's words (`^(home|glass-method)$` -> `glass|home|method`: 13 of ~320 scenes, including
`webwindow-glass`, the render that agent wanted) and says so; `SHOTS_ONLY=.` still renders everything. shots.mjs
prints how many scenes it will render up front, and stops at once when SHOTS_ONLY matches none.

| run | wall | PNGs | result |
|---|---|---|---|
| before (a1f4, 12-01 00:36) `GATE_ONLY='^(home\|glass-method)$' gate.sh --tree --shots` | 1025 s | 224 of ~650, killed at the cap | render run failed |
| after (12-01, this tree), same command | **189 s** | 30 (13 scenes, incl. webwindow-glass-*) | complete, gate pass |

Next biggest after this: land.sh on a Kotlin push (266 s, not broken down: land.sh prints no step times - next lever
is per-step timings in its output) and `queue.sh add` at ~40 s.

### 12-02: powcheck-speed (the check agents' biggest shared-tool cost)

`test/tier1/test-powcheck.py` (95 tests) ran 5-6 min on the Mac - over run-all.sh's 300 s per-file timeout. Profiled
unchanged (per class: Migrated 146 s, MigratedMisc 111 s, Bridge 54 s, the rest < 10 s each): the time was the fake
phone, not the checks - polling sleeps, and one `node` start (~185 ms) per `cdp.sh` call (56 in one focus-modes run).
- **Injected clock** (`fakephone.Clock`): powcheck's `time` in the tests and in every check the fake phone runs; a
  sleep advances virtual time, so waits and budgets keep their meaning (a timeout is still a timeout - test_wait), no
  real device deadline or assertion changed. 351 -> 272 s.
- **One node per fake phone** (`cdp-page.js` over `tmp/cdp.sock`, a 45 ms Python client as `cdp.sh`): same answers,
  state.json read fresh per call; a request saves nothing once answered or abandoned. 272 -> 120 s.
- **Split per check** (`test/tier1/powcheck/test_*.py` + `common.py`; the rebase hot spot for parallel migration
  agents); `test-powcheck.py` stays the one runner (files in parallel, `--serial`, name filter). 95 tests, same
  method bodies (AST-compared).

| run (identical 95 tests) | wall |
|---|---|
| before, Mac, serial in-process | 351 s (315 s in a quieter run) |
| clock only, Mac, serial | 272 s |
| after, Mac, serial in-process | **120 s** (146 s through the runner `--serial`) |
| after, Mac, runner (parallel files) | 75-86 s (the Mac at load 9-15; process spawn is the floor) |
| after, `tools/agents/tier1.sh test-powcheck` on .58 | **4.8 s** (16 s job incl. 10 s image build) |

### 12-02: the 'queue a check' recipe in the pack (context-queue-recipe)

Measured 12-02 18:00-21:00 (`context-audit.py --days 0.1`, 10 agents fixing phone checks): `queue.sh` help/usage
and verify-script reads were **17 pre-edit calls / ~20k tokens**, `tools/phone/verify/queue.sh` read 6 times - every
agent re-learned how to queue a check. Friction f568: `land.sh --queue --try-emu <task> x.sh` broke (land.sh didn't
know --try-emu, put the task id in front of it), so agents fell back to calling queue.sh by hand.
- `tools/agents/context`: a brief that mentions a check / verify / queue / the emulator / a `tools/phone/verify/`
  script gets a `## queue a check` section: a 7-line recipe (phone lane + `# lanes:` header / `--dev auto`, `--try-emu`,
  `--close`/`--budget`/`--screen`, `land.sh --queue`, origin's copy runs, `queue.sh wait <job-id>` / `summary`) plus
  the first comment lines (the `# lanes:` line + usage) of up to 3 verify scripts the brief or pack names. ~350 tok.
- `land.sh --queue`: `--try-emu` is a flag; queue.sh's flags may also follow the task id (`--queue T --close x.sh`);
  an unknown `--flag` is refused before anything lands. Tier-1: `test-land.sh` (3 argv cases + the refusal),
  `test-context.py` (recipe + header in a check brief's pack, none in a non-check brief).

| | queue help/verify pre-edit calls (10 check agents) | tokens |
|---|---|---|
| before (12-02 18:00-21:00) | 17 | ~20k |
| expected after | ~1-3 (only a script the pack didn't name; `queue.sh wait`) | ~2k + 350 in the pack |

Re-measure on the next check-agent batch: `tools/agents/context-audit.py --days 0.2`.

## 12-02/03 trend (coordinator rounds)

| window | agents | median min | p max min | pre-edit calls (median) | pre-edit s (median) | wasted pre-edit read tokens | notes |
|---|---|---|---|---|---|---|---|
| 12-02 18:00-21:00 | 8 | 6.4 | 10.9 | 10 | 141 | 58k of 84k | first audit after 76b-style pointer briefs (`brief is in <path>.prompt`) - the audit skipped them until context-audit.py learned to follow the pointer |
| 12-02 21:00-23:00 | 5 | 14.1 | 30.9 | 14 | - | - | queue-robust 31 min: land 10.5 min (shellcheck in the loaded Colima VM, 75 s/push) -> 70350d46 runs it on .58 (75 -> 13 s) |
| 12-03 01:47-04:47 | 6 | 22.7 | 27.9 | 16 | 120 | - | emulator-lane checks: 165-515 s verify-queue wait each, the lane rebuilt the APK 59x (any newer commit) -> emu-rebuild-speed agent |
| 12-03 04:47-06:47 | 5 | 18.7 | 20.6 | 14 | 178 | - | emu rebuilds now only on APK changes (d5ce605b; all 4 builds this window were Kotlin commits); constant 181-182 s verify wait per check agent -> queue-wait-182s agent; land.sh --task no longer needs --step |
| 12-03 06:47-08:47 | 1 | 6.3 | 6.3 | - | - | - | emu lane warm (139c6a5c/b02a0427): tiny job pick->script 92 s -> 2 s, add->start 8 s; runner idles 20 min with the emulator up |

Correction (12-03 0c7c26a6): the constant 181-182 s "queue wait" in the rows above was a measurement cap - Claude Code backgrounds a foreground command after 180 s and efficiency.py stopped counting there. Real waits were longer (one agent: 439 s). From 0c7c26a6 on, waits count to the task-notification. Emu lane fixed cost after d5ce605b: ~100 s per tiny job, 92 s of it `emu start` (next sink).


Two silent misses found this round:
- **Stale coordinator checkout.** `~/Projects/PowOS` was 17 commits behind origin/main, so every brief built there missed
  2b08afb7's queue-a-check recipe (the "after" row above is not measured yet). 5d8199c8: `context` fast-forwards a
  clean main checkout first and re-runs itself.
- **Pointer briefs hid agents from the audit** (fixed in context-audit.py: it appends the `.prompt` file's text).

### 12-09: gatespeed (a scoped one-scene shell gate)

`GATE_ONLY='^home$' shell/dev/gate.sh` (no files named, one uncommitted .tsx change), Mac at load 55-73 (the swarm):
the scenes were scoped, but tsc and the style/complexity lints still covered the whole shell from scratch. The
complexity lint (eslint over every file) took 154 of the 250 s.

| stage | before (load ~55) | after, cold tsc (load ~60) | after, warm (load ~65-73) |
|---|---|---|---|
| start (compose, slot, reap) | 7 s | 20 s | 19 s |
| changed-file lints (0b) | - (clean branch) | 8 s | 9 s |
| tsc | 40 s | 121 s (writes the build info) | **15 s** (incl. 0b) |
| style + design + complexity + cycles | 179 s (complexity 154, style 17) | 23 s | 21 s |
| gate job build on .58 + browser (1 scene) | 22 s | 28 s | 27 s |
| **wall** | **250 s** | 194 s | **85 s** |

What changed (shell/dev/gate.sh, `fast`): when the scenes are scoped (GATE_ONLY given, or gate-scope.map narrowed them)
on an agent's HEAD gate, the style and complexity lints get only the branch's changed shell files (merge-base diff +
uncommitted; or the files named), and tsc runs `--incremental` from a per-worktree `.tsbuildinfo`
(`~/.cache/powos-gate/tsc/<hash of the shell dir>`, copied next to the composed tree so its relative paths hold every
run). The full gate - ship's, `--all`, `--app`, an unmapped change, `--tree/--dir/--installed` - is unchanged (whole-tree
lints, tsc from scratch); `GATE_FULL_LINTS=1` forces that on a scoped run. The pass cache keys on the mode.

Under 60 s needs normal load: at load ~65 the rest is fixed costs each ~10-20 s (start-up, the changed-file lints'
eslint/detekt starts, the complexity lint's eslint start for one file, the .58 job image build). Next levers: the
job build (bake only the changed files into a warm image), and one eslint start shared by 0b and the complexity lint.
