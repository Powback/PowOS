#!/bin/bash
# The pre-push gate: what shell/push.sh (and apps/install.sh, for a PowOS app's UI) runs before anything reaches the
# phone. A pushed shell file that doesn't load leaves its pages without JS (2026-10-20: an in-progress apps/pages.ts
# with an import cycle - home and the lock face dead, the shade's window over everything), and nobody is told: so it
# never gets there.
#
#   shell/dev/gate.sh [--tree | --head | --dir DIR | --installed DIR] [--overrides DIR] [--app APPDIR] [file...]
#
# Default (an agent's gate, no files named): git HEAD + this worktree's uncommitted shell changes (staged, unstaged,
# untracked, deletions) - what the agent is about to commit. --head: HEAD alone.
#
# The shell it checks is the one the phone will run after the push: the committed shell (git HEAD: what an APK is
# built from - build-app.sh refuses a dirty tree), the phone's current overrides over it (--overrides: push.sh pulls
# them), and the files being pushed, from the working tree, over that; the run names any other uncommitted shell file it
# leaves out. --tree: the working tree as it is instead; --dir: DIR
# as it is (nothing composed).
#   1. tsc --noEmit over that shell (the folder's own tsconfig and node_modules); the style lint (dev/lint-style.sh:
#      a raw colour, a line or a shadow outside theme.css's tokens fails, dev/style-allow.txt the exceptions); the
#      complexity lint (dev/lint-complexity.sh: a function over cyclomatic/cognitive 10, depth 3, 60 lines or 4 params
#      fails unless it's old debt in dev/complexity-baseline.json, which only shrinks);
#   2. every page of it (home, lock, shade, assist, aod, recents: each mode app.tsx renders) booted in a headless
#      Chromium against the mock bridge, served as the phone's WebView serves it (shell/dev/gate.mjs): any uncaught
#      error, failed module load, missing export or import-cycle error, or no ready (window.__powosAlive) in READY_MS
#      (default 8000) fails it. Then the idle check: settled, a page draws nothing - no requestAnimationFrame, no layer
#      paint, no endless animation for IDLE_MS (default 2000; IDLE_MS=0 skips it).
#   --app APPDIR (apps/<app>): also every page/widget entry of that app's built UI (out/ui), imported as the shell does.
#   3. the widgets (dev/preview.sh --fast): every widget at every size it allows, minSize to 4x4, on both screens'
#      cells, checked for fit - clipped text, a row cut in half, a side >12% empty, content covering <25% of the tile,
#      a tile that scrolls, a hard border; a widget's screen across the screen, its backdrop hiding what's behind.
#      A problem not in dev/preview/baseline.json fails it, with the widget and the size. Runs when the push brings
#      what draws widgets (ui/owl.tsx, island.tsx, grid.tsx, the panels, theme.css, shell.css, apps/stdb.ts,
#      dev/preview/), for --app (that app's widgets), with --widgets, or GATE_WIDGETS=1; GATE_WIDGETS=0 skips it.
#      ~1-2 min.
#   --shots DIR [--wallpaper FILE]: after the pages boot, every surface rendered at the phone's two screens into DIR
#      (dev/shots.mjs: PNGs + report.json with each text's measured contrast) - design QA's renders, never a pass/fail.
#      SHOTS_THEME / SHOTS_ONLY / SHOTS_SCALE / SHOTS_PROBE / SHOTS_STRICT pass through (STRICT=1: overlapping tiles
#      or missing glyphs fail it). All ~320 scenes don't fit the run's cap (900 s on .58 renders ~110 of them): with
#      GATE_ONLY set and SHOTS_ONLY unset, the renders are scoped to GATE_ONLY's words (GATE_ONLY='^(home|glass-method)$'
#      -> SHOTS_ONLY='glass|home|method', ~13 scenes); SHOTS_ONLY=. renders everything.
# Exit 0: pass. 1: failed (the reasons on stdout). 2: couldn't run - a usage/environment error (no docker, no such
# shell file): a hard failure, fix it. 75 (EX_TEMPFAIL): NO VERDICT - only the job machine not answering (below) or
# under 50 GB free (tools/jobs/job.sh job_disk_guard); the
# ship path defers on it (tools/phone/ship.sh gate_deferred) and never on 2. Time: ~5-10 s, the image cached.
# The browser runs (scenes, retries, --shots) are the gate job of tools/jobs/compose.yml on the Docker context
# POW_JOB_CONTEXT names (default pow58; not answering: waits GATE_JOB_WAIT_S (900), then exit 75 - the hub can't pass the
# gate; POW_JOB_CONTEXT=hub or GATE_HUB_FALLBACK=1 gate there with a load-sized deadline), the composed tree baked into its image;
# report.json and the PNGs come back to --shots DIR. The widget sweep (dev/preview.sh) runs its browser passes in the same gate job. GATE_ONLY=<regex>: only the browser runs so named (a case worked on alone); GATE_PROFILE=1: a scene that can (ww-resize-cost) also prints a trace's top costs; GATE_SCENE_MS: the per-scene cap. GATE_THROTTLE=N: every page's CPU slowed
# N times (a loaded Mac on demand: a case's waits must hold at 6). GATE_IMAGE overrides the Chromium image. Docker's
# build cache and images are never pruned here.
set -euo pipefail
SHELL_DIR=$(cd "$(dirname "$0")/.." && pwd)
IMAGE=${GATE_IMAGE:-zenika/alpine-chrome:with-puppeteer}
# The local container's platform: the docker host's own arch (the Mac's VM: arm64), never an emulated one.
case $(uname -m) in x86_64 | amd64) PLATFORM=linux/amd64 ;; *) PLATFORM=linux/arm64 ;; esac
GATE_ALL=${GATE_ALL:-}
base=head headonly="" dir="" installed="" overrides="" app="" shots="" wallpaper="" widgets=${GATE_WIDGETS:-} files=()
while [ $# -gt 0 ]; do
  case "$1" in
    --tree) base=tree; shift ;;
    # --head: git HEAD alone, the working tree's uncommitted shell changes left out (the default composes them in, below).
    --head) headonly=1; shift ;;
    --dir) base=dir; dir=$(cd "$2" && pwd); shift 2 ;;
    # The shell the installed APK ships (its assets/shell, push.sh pulls it): the base instead of git HEAD - the phone
    # runs that, not HEAD, while the APK lags behind (2026-10-21: HEAD's assist.tsx failed against the phone's
    # overrides though the phone ran the APK's). Composed like HEAD: the overrides and the files over it.
    --installed) base=installed; installed=$(cd "$2" && pwd); shift 2 ;;
    --overrides) overrides=$2; shift 2 ;;
    --app) app=$(cd "$2" && pwd); shift 2 ;;
    --shots) mkdir -p "$2"; shots=$(cd "$2" && pwd); shift 2 ;;
    --wallpaper) wallpaper=$(cd "$(dirname "$2")" && pwd)/$(basename "$2"); shift 2 ;;
    --widgets) widgets=1; shift ;;
    --all) GATE_ALL=1; shift ;;
    -h|--help) sed -n '2,42p' "$0"; exit 0 ;;
    # f305: repo-relative (shell/ui/x.tsx), absolute and ./ paths name the same shell file as ui/x.tsx.
    *) f=${1#./}; f=${f#"$SHELL_DIR"/}; f=${f#shell/}; files+=("$f"); shift ;;
  esac
done
if [ -z "${GATE_STUB_SLEEP:-}" ]; then
  . "$SHELL_DIR/../tools/lib/need-docker.sh"
  need_docker || { echo "gate: no docker" >&2; exit 2; }
  # f411: the run label, --init and the in-container cap of every container below; orphans of dead gates go first.
  . "$SHELL_DIR/dev/gate-containers.sh"
  gc_reap
fi
t0=$(date +%s) slot_wait=0
# The Mac's 1-min load, measured once up front: a fixed READY_MS can't tell a slow page from a starved one,
# and under real agent-swarm load (f30: load 25) a page that would boot fine at load 2 missed a fixed 8000 ms
# and failed the gate though nothing was wrong with the code - even after GATE_SLOTS/build-slot stop OUR OWN
# builds from piling on each other, OTHER agents' unrelated work still raises ambient load. So the ready
# budget scales with the load actually measured at this run, instead of a constant every run guesses at.
load=$(sysctl -n vm.loadavg 2>/dev/null | awk '{print int($2)}' || true); [ -n "$load" ] || load=$(awk '{print int($1)}' /proc/loadavg 2>/dev/null)
load=${load:-0}
# The same, unrounded, and the Mac's cores: gate.mjs sizes its scene concurrency from them (the docker VM's own loadavg
# misses what runs on the Mac outside it).
host_load=$(sysctl -n vm.loadavg 2>/dev/null | awk '{print $2}' || true); [ -n "$host_load" ] || host_load=$(awk '{print $1}' /proc/loadavg 2>/dev/null || true); host_cpus=$(sysctl -n hw.ncpu 2>/dev/null || nproc 2>/dev/null)
# Under $HOME, not $TMPDIR: Colima's VM mounts the home folder only (a /var/folders path is empty in the container).
mkdir -p "${XDG_CACHE_HOME:-$HOME/.cache}/powos-gate"
# The slots (2026-10-23: ~8 agents gated at once, Mac load 17 - pages timed out and retried with longer READY_MS, and
# the ship service's pre-gate of the user's APK install waited 10+ min). The browser half runs as the gate job on .58
# (below), so the Mac only carries tsc and the lints: when the job machine answers (a 5 s probe, as job.sh's), up to
# GATE_SLOTS_JOB (6: .58's job cap is 24 threads, ~4 per gate) agent gates run at once; when it doesn't, or
# POW_JOB_CONTEXT=hub, GATE_SLOTS (2) - the hub runs the browsers itself then. 11-25: gate waits were 21% of agent tool
# time with 2 slots while .58 sat mostly idle. GATE_SLOTS set explicitly wins in both cases. At most that many agent gates at once,
# the rest wait; the ship's gate (GATE_PRIORITY=ship: ship.sh, ship-apk.sh, push.sh --pre-gate) never waits - a slot
# of its own - and while it runs no new agent gate starts. A slot is a mkdir lock under slots/ with its pid; a dead
# pid's is reclaimed. Agent gates run niced, their containers at --cpu-shares 256 (the ship's at the default 1024).
slots="${XDG_CACHE_HOME:-$HOME/.cache}/powos-gate/slots" slot=""
mkdir -p "$slots"
slot_live() {   # $1 a slot dir: held by a running gate (a fresh dir whose pid isn't written yet counts as held)
  local p; p=$(cat "$1/pid" 2>/dev/null) || p=""
  if [ -z "$p" ]; then [ -n "$(find "$1" -maxdepth 0 -mmin -1 2>/dev/null)" ]; return; fi
  kill -0 "$p" 2>/dev/null
}
slot_take() { mkdir "$1" 2>/dev/null || return 1; echo $$ > "$1/pid"; slot=$1; }
reap() { local d; for d in "$slots"/*; do [ -d "$d" ] && ! slot_live "$d" && rm -rf "$d"; done; return 0; }
running() { local d n=0; for d in "$slots"/*; do [ -d "$d" ] && slot_live "$d" && n=$((n + 1)); done; echo $n; }
trap 'rm -rf ${slot:+"$slot"}' EXIT
trap 'exit 130' INT TERM HUP ALRM
# gate_slots: the agent slot count for this run (above). The probe's answer is exported as JOB_CTX_RESOLVED, so the
# gate job below doesn't probe again.
gate_slots() {
  [ -z "${GATE_SLOTS:-}" ] || { echo "$GATE_SLOTS"; return; }
  local want=${POW_JOB_CONTEXT:-pow58}
  # job.sh's own check, in its own shell (this one sources job.sh later)
  if [ "$want" != hub ] && bash -c '. "$1" && { job_answers "$2" || job_up "$2"; }' _ "$SHELL_DIR/../tools/jobs/job.sh" "$want"; then
    echo "${GATE_SLOTS_JOB:-6}"
  else echo 2; fi
}
if [ "${GATE_PRIORITY:-}" = ship ]; then
  rm -rf "$slots/ship.$$"
  slot_take "$slots/ship.$$" || { echo "gate: couldn't take the ship slot $slots/ship.$$" >&2; exit 2; }
  cpu=""
else
  said="" nslots=$(gate_slots)
  while :; do
    reap
    # The ship's gate used to stop every agent gate while it ran (GATE_SHIP_EXCLUSIVE=1 brings that back); its priority
    # is now CPU shares (1024 vs 256) and nice, so agents don't sit idle behind it.
    if [ -z "${GATE_SHIP_EXCLUSIVE:-}" ] || ! ls -d "$slots"/ship.* >/dev/null 2>&1; then
      for i in $(seq 0 $((nslots - 1))); do slot_take "$slots/agent.$i" && break; done
      [ -n "$slot" ] && break
    fi
    [ -n "$said" ] || { echo "gate: waiting for a slot ($(running) running, $nslots agent slots)"; said=1; }
    sleep "${GATE_SLOT_POLL_S:-2}"
  done
  slot_wait=$(($(date +%s) - t0))
  [ -z "$said" ] || echo "gate: got a slot after $slot_wait s"
  renice -n 10 -p $$ >/dev/null 2>&1 || true
  cpu="--cpu-shares 256"
  export GATE_CPU_SHARES=256   # dev/preview.sh's container
fi
# GATE_STUB_SLEEP=N: the slots' test (shell/dev/gate-slots-test.sh) - holds the slot N s instead of gating.
if [ -n "${GATE_STUB_SLEEP:-}" ]; then
  echo "gate: stub ${GATE_PRIORITY:-agent} $(basename "$slot") start"; sleep "$GATE_STUB_SLEEP"
  echo "gate: stub ${GATE_PRIORITY:-agent} $(basename "$slot") end"; exit 0
fi
# The composed tree is extracted with tar -m (mtime = now): PowStation/scripts/disk-watchdog.sh deletes files older than
# 3 days under ~/.cache/powos-gate every 10 min, and kept source mtimes made it delete files (ui/pet.css,
# vendor/local-pet.js) out of a running gate - gate.mjs then died on ENOENT before any scene ran.
work=$(mktemp -d "${XDG_CACHE_HOME:-$HOME/.cache}/powos-gate/run.XXXXXX")
trap 'rm -rf "$work" ${slot:+"$slot"}' EXIT
S=$work/shell
case $base in
  dir) S=$dir ;;
  tree) mkdir -p "$S" && (cd "$SHELL_DIR" && tar --exclude ./node_modules -cf - .) | tar -mxf - -C "$S" ;;
  installed)
    mkdir -p "$S" && (cd "$installed" && tar -cf - .) | tar -mxf - -C "$S"
    # The APK doesn't ship the type-checker's config: the committed one.
    [ -f "$S/tsconfig.json" ] || cp "$SHELL_DIR/tsconfig.json" "$S/tsconfig.json"
    ;;
  head)
    top=$(git -C "$SHELL_DIR" rev-parse --show-toplevel)
    rel=$(git -C "$SHELL_DIR" rev-parse --show-prefix); rel=${rel%/}   # not ${SHELL_DIR#$top/}: /var vs /private/var
    git -C "$top" archive HEAD "$rel" | tar -mxf - -C "$work"
    [ "$rel" = shell ] || mv "$work/$rel" "$S"
    # The working tree's uncommitted shell changes (staged, unstaged, untracked; deletions too) over HEAD: an agent's
    # gate tests what it is about to commit. 11-26: HEAD alone was gated, so an agent's first run tested the old code
    # and passed. Not for the ship's gate (a clean runner checkout), --head, or a push naming its files (shell/push.sh:
    # HEAD + the phone's overrides + exactly those files is what the phone will run) - there the rest is listed, never
    # silently dropped.
    unc=$({ git -C "$top" diff --name-only HEAD -- "$rel"; git -C "$top" ls-files --others --exclude-standard -- "$rel"; } |
      { grep -v "^$rel/node_modules\(/\|\$\)" || true; } | sort -u)
    # `|| true`: grep -v exits 1 on no lines, and a clean tree (the ship's runner checkout) has none - under
    # set -e + pipefail the gate then ended rc 1 with NO output (11-26: APK ship 18df6cb48 FAILED rc 1, empty log).
    if [ -n "$unc" ]; then
      if [ -z "$headonly" ] && [ "${GATE_PRIORITY:-}" != ship ] && [ ${#files[@]} -eq 0 ] && [ -z "$overrides" ]; then
        while IFS= read -r f; do
          r=${f#"$rel"/}
          if [ -f "$top/$f" ] || [ -L "$top/$f" ]; then mkdir -p "$S/$(dirname "$r")" && cp -P "$top/$f" "$S/$r"
          else rm -f "$S/$r"; fi
        done <<< "$unc"
        echo "gate: tests HEAD + $(echo "$unc" | wc -l | tr -d ' ') uncommitted shell file(s) from the working tree (--head: HEAD alone)"
      else
        echo "gate: NOTE - $(echo "$unc" | wc -l | tr -d ' ') uncommitted shell file(s) are NOT in this run ($([ -n "$headonly" ] && echo "--head" || { [ "${GATE_PRIORITY:-}" = ship ] && echo "ship gate"; } || echo "named files only")): $(echo "$unc" | head -8 | sed "s|^$rel/||" | paste -sd' ' -)"
      fi
    fi
    ;;
esac
if [ "$base" != dir ]; then
  # The phone's overrides, then the pushed files: what the phone serves after the push (ShellHost.open).
  [ -n "$overrides" ] && [ -d "$overrides" ] && (cd "$overrides" && tar -cf - .) | tar -mxf - -C "$S"
  for f in ${files[@]+"${files[@]}"}; do
    [ -f "$SHELL_DIR/$f" ] || { echo "gate: no such shell file: $f" >&2; exit 2; }
    mkdir -p "$S/$(dirname "$f")" && cp "$SHELL_DIR/$f" "$S/$f"
  done
  ln -sfn "$SHELL_DIR/node_modules" "$S/node_modules"
fi
fail=0
# 0. Scope (dev/gate-scope.map): the scenes the changed files can affect, not all ~60. Agent gates only: --all, the
# ship's gate (GATE_PRIORITY=ship: the full run, off the agent's critical path), --app, --tree/--dir/--installed
# bases and a push with no files or an unmapped file all run every scene. The page boots always run.
chg=(${files[@]+"${files[@]}"}) scope_re="" scope_note="all scenes" skip_tsc="" caller_only=${GATE_ONLY:-}
# What this branch changed in shell/ since the merge base, plus uncommitted (staged, unstaged, untracked): into chg.
branch_changes() {
  local top mb f
  top=$(git -C "$SHELL_DIR" rev-parse --show-toplevel 2>/dev/null) || top=""
  mb=$(git -C "$SHELL_DIR" merge-base HEAD origin/main 2>/dev/null) || mb=""
  if [ -n "$top" ] && [ -n "$mb" ]; then
    while IFS= read -r f; do [ -n "$f" ] && chg+=("${f#shell/}"); done < <({ git -C "$top" diff --name-only "$mb" HEAD -- shell; git -C "$top" status --porcelain --untracked-files=all -- shell | sed 's/^...//; s/.* -> //'; } | sort -u)
  fi
  return 0
}
if [ -z "$GATE_ALL" ] && [ "${GATE_PRIORITY:-}" != ship ] && [ -z "$app" ] && [ -z "${GATE_ONLY:-}" ] && [ "$base" = head ]; then
  [ ${#chg[@]} -gt 0 ] || branch_changes   # no files named
  if [ ${#chg[@]} -gt 0 ]; then
    scope_re="" all=""
    for f in "${chg[@]}"; do
      hit=""
      while IFS= read -r line; do
        case $line in ""|"#"*) continue ;; esac
        pat=${line%%[[:space:]]*}; val=${line#"$pat"}; val=${val#"${val%%[![:space:]]*}"}
        # shellcheck disable=SC2254
        case $f in $pat) hit=$val; break ;; esac
      done < "$SHELL_DIR/dev/gate-scope.map"
      case $hit in
        "") all=1 ;;                                  # unmapped: every scene
        ALL) all=1 ;;
        none) ;;
        *) scope_re="${scope_re:+$scope_re|}$hit" ;;
      esac
    done
    if [ -z "$all" ]; then
      modes_re=$({ grep -oE 'mode === "[a-z0-9-]+"' "$S/app.tsx" 2>/dev/null || true; } | sed 's/mode === "//; s/"$//' | paste -sd'|' -)
      GATE_ONLY="^(home${modes_re:+|$modes_re})\$${scope_re:+|$scope_re}"
      scope_note="scoped to ${#chg[@]} changed file(s) (--all for every scene)"
    fi
    skip_tsc=1
    for f in "${chg[@]}"; do case $f in *.css|*.md|*.txt) ;; *) skip_tsc="" ;; esac; done
  fi
fi
# GATE_SCOPE=boot (tools/phone/ship-apk.sh's pre-install gate): tsc + the page boots only - "does this shell load?" - not
# the other scenes, the style/complexity lints or the widget sweep; those run in the post-deploy full gate (ship.sh).
if [ "${GATE_SCOPE:-}" = boot ] && [ -z "${GATE_ONLY:-}" ]; then
  modes_re=$({ grep -oE 'mode === "[a-z0-9-]+"' "$S/app.tsx" 2>/dev/null || true; } | sed 's/mode === "//; s/"$//' | paste -sd'|' -)
  GATE_ONLY="^(home${modes_re:+|$modes_re})\$"
  scope_note="boot only (tsc + the page boots)"
fi
export GATE_ONLY
[ -z "${GATE_ONLY:-}" ] || [ "$scope_note" != "all scenes" ] || scope_note="GATE_ONLY=$GATE_ONLY"
# A scoped agent gate (12-09, gatespeed: a one-scene GATE_ONLY run took 250 s at load ~55 - the complexity lint over
# the whole shell 154 s, tsc 40 s, the style lint 17 s; the browser 9 s): the style and complexity lints read only the
# files this branch changed (the files named, else the merge base's diff + uncommitted), and tsc runs incrementally
# from this worktree's .tsbuildinfo. Only when the scenes are scoped (GATE_ONLY given, or the scope map narrowed them)
# of an agent's HEAD gate; the full gate (ship's, --all, --app, an unmapped change, --tree/--dir/--installed) still
# lints the whole tree and type-checks from scratch. GATE_FULL_LINTS=1 forces that here too.
fast=""
if [ "$base" = head ] && [ -z "$GATE_ALL" ] && [ "${GATE_PRIORITY:-}" != ship ] && [ -z "$app" ] && [ -z "${GATE_FULL_LINTS:-}" ] &&
   { [ -n "$caller_only" ] || [ "${scope_note#scoped}" != "$scope_note" ]; }; then
  fast=1
  [ ${#chg[@]} -gt 0 ] || branch_changes
fi
lint_files=(${files[@]+"${files[@]}"})
[ -z "$fast" ] || lint_files=(${chg[@]+"${chg[@]}"})
echo "gate: scope: $scope_note$([ -z "$fast" ] || echo "; lints on ${#lint_files[@]} changed file(s), tsc incremental")"
# dev/gate-scope-test.sh, dev/gate-tree-test.sh (GATE_COMPOSE_DUMP=DIR: a copy of the composed shell there).
if [ -n "${GATE_SCOPE_DRY:-}" ]; then
  [ -z "${GATE_COMPOSE_DUMP:-}" ] || { mkdir -p "$GATE_COMPOSE_DUMP" && (cd "$S" && tar --exclude ./node_modules -cf - .) | tar -xf - -C "$GATE_COMPOSE_DUMP"; }
  echo "gate: GATE_ONLY=${GATE_ONLY:-} skip_tsc=${skip_tsc:-0}"; exit 0
fi
# 0b. The push gate's lints on the branch's changed files (tools/lint/changed-lints.sh, what tools/git-hooks/pre-push
# runs): Kotlin complexity, the shellcheck ratchet, the hack registry, apps' UI complexity - the shell's own tsc and
# complexity run below over the composed tree. Agent gates of HEAD + the working tree only (not the ship's, --tree/--dir, a
# boot gate or GATE_LINT=0); before the pass cache, since the files it reads aren't all in the shell tree it keys on.
# 11-25: these failed only at push, after a passing gate - one refactor commit and a second gate round each time.
if [ "${GATE_PRIORITY:-}" != ship ] && [ "$base" = head ] && [ "${GATE_SCOPE:-}" != boot ] && [ "${GATE_LINT:-1}" != 0 ] &&
   [ -z "${GATE_NO_CHANGED_LINTS:-}" ] && top=$(git -C "$SHELL_DIR" rev-parse --show-toplevel 2>/dev/null) &&
   mb=$(git -C "$top" merge-base HEAD origin/main 2>/dev/null) && [ -x "$top/tools/lint/changed-lints.sh" ]; then
  changed=()
  while IFS= read -r f; do [ -n "$f" ] && changed+=("$f"); done < <({ git -C "$top" diff --name-only --diff-filter=AM "$mb" HEAD
    git -C "$top" status --porcelain --untracked-files=all | grep -v '^ D\|^D ' | sed 's/^...//; s/.* -> //'; } | sort -u)
  if [ ${#changed[@]} -gt 0 ]; then
    tl=$(date +%s)
    if out=$(cd "$top" && bash tools/lint/changed-lints.sh --no-shell "${changed[@]}" 2>&1); then echo "$out" | tail -1
    else echo "$out" | { grep -v '^ok ' || true; } | head -40; echo "FAIL lints: the push gate's lints fail on this branch's changed files (above) - fix them now, pre-push refuses the same"; fail=1; fi
    echo "     changed-file lints: ${#changed[@]} file(s) in $(( $(date +%s) - tl )) s"
  fi
fi
# No type-checking is no gate: without shell/node_modules tsc can't run, and until 12-09 the gate skipped it with one
# quiet line - the shared checkout new worktrees linked it from was retired and agents' gates passed untyped for days.
# Refuse loudly, before the cache (a pass cached then never ran tsc), with the command that fixes it.
if [ "${GATE_SHELL_PAGES:-1}" != 0 ] && [ -z "$skip_tsc" ] && [ ! -x "$SHELL_DIR/node_modules/.bin/tsc" ]; then
  root=$(cd "$SHELL_DIR/.." && pwd)
  echo "FAIL tsc: $SHELL_DIR/node_modules has no .bin/tsc - the gate never runs without type-checking. Fix: $root/tools/agents/node-base.sh link $root"
  exit 1
fi
# The pass cache: the same composed tree (+ scope + flags) that passed once passes again at once - an agent's rerun
# (a flaky tool timeout, a re-check before landing) costs nothing. Failures are never cached.
cache_dir="${XDG_CACHE_HOME:-$HOME/.cache}/powos-gate/pass"
mkdir -p "$cache_dir" && find "$cache_dir" -type f -mtime +3 -delete 2>/dev/null || true
# --app: the app's built UI and manifest too - keyed on its path alone, a rebuilt app passed from the last build's cache.
cache_key=$( { (cd "$S" && find . -path ./node_modules -prune -o -type f -print0 | sort -z | xargs -0 shasum 2>/dev/null)
  [ -n "${app:-}" ] && (cd "$app" && find out powos-app.json -type f -print0 2>/dev/null | sort -z | xargs -0 shasum 2>/dev/null)
  shasum "$SHELL_DIR/dev/gate.mjs" "$SHELL_DIR/dev/preview/sheet.tsx" "$SHELL_DIR/dev/preview/preview.mjs" 2>/dev/null
  echo "$IMAGE|${GATE_ONLY:-}|${widgets:-}|${app:-}|${GATE_SHELL_PAGES:-1}|${IDLE_MS:-}|${GATE_THROTTLE:-}|$skip_tsc|$fast|tsc-required"; } | shasum | cut -c1-24)
if [ -z "$shots" ] && [ -z "${GATE_NOCACHE:-}" ] && [ $fail = 0 ] && [ -f "$cache_dir/$cache_key" ]; then
  echo "gate: pass in 0 s (cached: this exact tree already passed, $(cat "$cache_dir/$cache_key")) (slot wait $slot_wait s)"; exit 0
fi
t_tsc=0 t_lint=0 t_browser=0 t_widgets=0
mark() { date +%s; }
# 1. Types.
ts=$(mark)
if [ "${GATE_SHELL_PAGES:-1}" = 0 ]; then
  : # an app's UI alone (apps/install.sh): the shell isn't what changed
elif [ -n "$skip_tsc" ]; then
  echo "     tsc: skipped (CSS/text-only change)"
elif [ -x "$SHELL_DIR/node_modules/.bin/tsc" ]; then
  # Incremental (fast, above): the build info sits at $work/.tsbuildinfo, beside the composed shell, so the paths it
  # records (relative to it: shell/ui/x.tsx) are the same every run; kept per worktree under the gate cache.
  tsinc=() tsbi=""
  if [ -n "$fast" ]; then
    tsbi="${XDG_CACHE_HOME:-$HOME/.cache}/powos-gate/tsc/$(printf '%s' "$SHELL_DIR" | shasum | cut -c1-16).tsbuildinfo"
    mkdir -p "$(dirname "$tsbi")"; [ ! -f "$tsbi" ] || cp "$tsbi" "$work/.tsbuildinfo"
    tsinc=(--incremental --tsBuildInfoFile "$work/.tsbuildinfo")
  fi
  if out=$(cd "$S" && "$SHELL_DIR/node_modules/.bin/tsc" --noEmit -p . ${tsinc[@]+"${tsinc[@]}"} 2>&1); then echo "ok   tsc"
  else echo "$out" | { grep -v '^ ' || true; } | head -40 | sed 's/^/FAIL tsc: /'; fail=1; fi
  # Kept after a failing run too: the build info records its errors, so a rerun re-reports them without re-checking.
  [ -z "$tsbi" ] || [ ! -f "$work/.tsbuildinfo" ] || { cp "$work/.tsbuildinfo" "$tsbi.$$" && mv -f "$tsbi.$$" "$tsbi"; } || true
fi
t_tsc=$(( $(mark) - ts )); ts=$(mark)
# 1b. The design language's style lint (docs/DESIGN-LANGUAGE.md): no raw colours, lines or shadows outside the tokens.
# A push: the files it brings (what's already on the phone isn't this push's to answer for); otherwise all of the shell.
if [ "${GATE_SCOPE:-}" = boot ]; then echo "     style lint: skipped (GATE_SCOPE=boot)"
elif [ -n "$fast" ] && [ ${#lint_files[@]} -eq 0 ]; then echo "ok   style lint (no changed shell file)"
elif out=$("$SHELL_DIR/dev/lint-style.sh" "$S" ${lint_files[@]+"${lint_files[@]}"} 2>&1); then echo "$out"; else echo "$out" | head -30; fail=1; fi
# 1b-design. The design language's static check (dev/lint-design.sh): monospace, radius, easing and status colours
# BLOCK (design wave 1); blur only reports.
if [ "${GATE_SCOPE:-}" != boot ]; then
  out=$("$SHELL_DIR/dev/lint-design.sh" "$S" 2>&1) || fail=1
  echo "$out" | head -60
fi
# 1b'. The complexity lint (dev/lint-complexity.sh: per function cyclomatic/cognitive 10, depth 3, 60 lines, 4 params;
# old debt frozen in dev/complexity-baseline.json, which only shrinks). A push: the files it brings; else all.
# Fail closed: it installs its own deps if missing; only GATE_LINT=0 skips it.
# --app: the PowOS apps' UIs too (apps/*/ui, their own baseline).
cx=0; out=""
if [ -n "$fast" ] && [ ${#lint_files[@]} -eq 0 ]; then out="ok   complexity lint (no changed shell file)"
elif [ "${GATE_SCOPE:-}" != boot ]; then out=$("$SHELL_DIR/dev/lint-complexity.sh" --dir "$S" ${app:+--apps} ${lint_files[@]+"${lint_files[@]}"} 2>&1) || cx=$?
fi
case $cx in 0|2) echo "$out" ;; *) echo "$out" | head -45; fail=1 ;; esac
# 1b''. The import-cycle lint (dev/lint-cycles.mjs): a module in a cycle can run before its dependency finished, so an
# import is still undefined at its top level. The shell's existing cycles are in dev/cycles-allow.txt; a new one fails.
if [ "${GATE_SCOPE:-}" != boot ]; then
  if out=$(node "$SHELL_DIR/dev/lint-cycles.mjs" "$SHELL_DIR" 2>&1); then echo "$out"; else echo "$out" | head -20; fail=1; fi
fi
t_lint=$(( $(mark) - ts ))
# 1c. Every local file a page names (an html's href/src) or a script links in (a "./ui/x.css" it adds) is in what the
# phone will serve: the boot check below doesn't fail a stylesheet that 404s (2026-10-21: index.html's override named
# ui/rich.css before rich.css itself was on the phone - the assist page loaded without it). Push a page with what it
# names, in one push.
missing=$(cd "$S" && {
  for h in *.html; do
    grep -oE '(href|src)="[^"#?]+"' "$h" | sed -E 's/^(href|src)="//; s/"$//' |
      grep -vE '^([a-z]+:|/)' | while IFS= read -r r; do [ -e "${r#./}" ] || echo "$h names $r"; done
  done
  grep -ohE '"\./[A-Za-z0-9_/.-]+\.css"' ui/*.ts ui/*.tsx *.ts *.tsx 2>/dev/null | tr -d '"' | sort -u |
    while IFS= read -r r; do [ -e "${r#./}" ] || echo "a script links $r"; done
} 2>/dev/null)
if [ -z "$missing" ]; then echo "ok   referenced files"
else echo "$missing" | sed 's/^/FAIL missing: /; s/$/ (not in what the phone will serve: push it with this)/'; fail=1; fi
# 2. The pages, booted.
# Load-scaled ready budget (an explicit READY_MS still wins): 1500 ms/load-point, floor 8000 - calibrated off
# f30's own history (GATE_BOOTS alone passed at load 18.8 with the hand-set READY_MS=30000 workaround:
# 1500*18.8=28200, close enough), capped at 60000 so a truly wedged page still fails instead of hanging.
# Floor 20000 since the scene slots (f30, 10-31): a page that errors says so at once (window.__powosBoot.failed ends the
# wait), so the budget only bounds a page that is merely slow - 8000 failed "not ready within ~11.6 s" at load ~8. It
# is also every in-page until()'s default; those return as soon as their state holds, so only a failure waits it out.
ready_default=$(( load * 2000 )); [ "$ready_default" -ge 20000 ] || ready_default=20000
[ "$ready_default" -le 90000 ] || ready_default=90000
docker image inspect "$IMAGE" >/dev/null 2>&1 || docker pull -q "$IMAGE" >/dev/null
# The shared transpile's cache (gate.mjs transpiled()): by source hash, so it never goes stale; pruned of week-old files.
tx="${XDG_CACHE_HOME:-$HOME/.cache}/powos-gate/tx"
mkdir -p "$tx" && find "$tx" -type f -mtime +7 -delete 2>/dev/null || true
mounts=(-v "$S:/shell:ro" -v "$SHELL_DIR/dev/gate.mjs:/usr/src/app/gate.mjs:ro" -v "$SHELL_DIR/dev/agents-fleet.mjs:/usr/src/app/agents-fleet.mjs:ro" -v "$SHELL_DIR/dev/search-check.js:/usr/src/app/search-check.js:ro" -v "$tx:/cache")
# node_modules is a link out of the composed folder: the browser half needs none of it.
if [ -n "$app" ]; then
  id=$(sed -n 's/^ *"id": *"\([^"]*\)".*/\1/p' "$app/powos-app.json" | head -1)
  [ -d "$app/out/ui" ] || { echo "FAIL app: $app/out/ui isn't built (apps/build.sh)"; exit 1; }
  mounts+=(-v "$app/powos-app.json:/apps/$id/powos-app.json:ro" -v "$app/out/ui:/apps/$id/ui:ro")
fi
# The browser half runs as the gate job (tools/jobs/compose.yml, tools/jobs/job.sh): the composed tree, gate.mjs & co.
# baked into an image on the Docker context POW_JOB_CONTEXT names (default pow58: .58, the Mac's CPU left to the
# agents; not answering within 5 s -> the hub, said so). tsc and the lints above stay here (they need node_modules).
# A job that can't build: the local container below, as before.
. "$SHELL_DIR/../tools/jobs/job.sh"
JOB_ON="" nerd=""
if [ -n "${GATE_STUB_SLEEP:-}" ]; then :; else
  nerd=$(cd "$SHELL_DIR/fonts" && cd "$(dirname "$(readlink nerd_symbols.ttf)")" 2>/dev/null && pwd -P)/nerd_symbols.ttf
  # The hub can't pass this gate (11-10, POW_JOB_CONTEXT=hub at load 13-23: 335 PASS, 18 FAIL in 28 min - frame-timing
  # and motion scenes that pass on .58; the reruns would add more). So a gate whose machine doesn't answer waits for
  # it, GATE_JOB_WAIT_S (default 900 s), and then stops with exit 75 (no verdict) instead of false FAILs on the hub.
  # POW_JOB_CONTEXT=hub still runs there on purpose (deadline sized below); GATE_HUB_FALLBACK=1 allows the fallback.
  [ "${POW_JOB_CONTEXT:-}" = hub ] || [ -n "${GATE_HUB_FALLBACK:-}" ] || export JOB_WAIT_S=${GATE_JOB_WAIT_S:-900} JOB_NO_FALLBACK=1
  job_init gate
  if [ -n "$JOB_FELL_BACK" ] && [ -z "${GATE_HUB_FALLBACK:-}" ]; then
    echo "gate: NO VERDICT - ${POW_JOB_CONTEXT:-pow58} did not answer within ${JOB_WAIT_S:-0} s, and the hub cannot pass the full gate (false timing FAILs under its load); bring it back, or GATE_HUB_FALLBACK=1 / POW_JOB_CONTEXT=hub to gate on the hub anyway"
    exit 75
  fi
  # A full job machine (11-26: .58's /var at 98% from job images) - no build there, no verdict: exit 75, the ship defers.
  job_disk_guard || { echo "gate: NO VERDICT - $JOB_CTX is short of disk (above); free space there, or POW_JOB_CONTEXT=hub"; exit 75; }
  jc=$work/job
  mkdir -p "$jc/shell" "$jc/app" "$jc/apps" "$jc/fonts" "$jc/in"
  (cd "$S" && COPYFILE_DISABLE=1 tar --exclude ./node_modules -cf - .) | tar -xf - -C "$jc/shell"
  cp "$SHELL_DIR/dev/gate.mjs" "$SHELL_DIR/dev/agents-fleet.mjs" "$SHELL_DIR/dev/search-check.js" "$SHELL_DIR/dev/shots.mjs" "$jc/app/"
  if [ -n "$app" ]; then mkdir -p "$jc/apps/$id" && cp "$app/powos-app.json" "$jc/apps/$id/" && cp -R "$app/out/ui" "$jc/apps/$id/ui"; fi
  [ -z "$shots" ] || { [ ! -f "$nerd" ] || cp "$nerd" "$jc/fonts/"; [ -z "$wallpaper" ] || cp "$wallpaper" "$jc/in/wallpaper.jpg"; }
  if job_build gate "$jc"; then JOB_ON=1; echo "gate: browser runs on $JOB_CTX (gate job, its cpus cap)"
  else echo "gate: the gate job didn't build on $JOB_CTX - browser runs locally"; fi
fi
# The run's deadline (gate.mjs GATE_RUN_MS, default 900 s) is tuned for .58 (353 scenes in ~320 s, load ~2). The hub
# (Colima: the job's fallback, or POW_JOB_CONTEXT=hub) runs them ~4x slower at its usual load 15-30: 11-10 it finished
# ~240 of 353 in 900 s at load 19.8 and called the other 110 FAILs - a healthy tree failed every ship while .58 was
# down. On the hub (gate job there, or the local container) it scales with the measured load per CPU:
# 900 s x (1 + load/cpus), at most 45 min. .58 and an explicit GATE_RUN_MS are unchanged.
if [ -z "${GATE_RUN_MS:-}" ] && { [ -z "$JOB_ON" ] || [ -n "$JOB_ON_HUB" ]; }; then
  job_capacity
  hub_cpus=${JOB_CPUS:-${host_cpus:-14}} hub_load=${JOB_LOAD:-$host_load}
  GATE_RUN_MS=$(awk -v l="${hub_load:-0}" -v c="$hub_cpus" 'BEGIN { f = 1 + l / (c > 0 ? c : 1); ms = 900000 * f; if (ms > 2700000) ms = 2700000; printf "%d", ms }')
  export GATE_RUN_MS
  gc_cap_s=$(( GATE_RUN_MS / 1000 + 60 )); gc_cap=(-s KILL "$gc_cap_s")
  echo "gate: deadline $(( GATE_RUN_MS / 1000 )) s - sized for the hub (load ${hub_load:-?} on $hub_cpus cpus; 900 s on .58)"
else
  echo "gate: deadline $(( ${GATE_RUN_MS:-900000} / 1000 )) s"
fi
# The Mac's load every 2 s for gate.mjs's scene concurrency (/cache/.hostload): it re-sizes as the load moves.
# Its own temp name: gates run side by side on one $tx, and a shared .hostload.tmp lost the mv race, which ended this
# loop (set -e) - the EXIT trap's kill then failed and turned a printed "gate: pass" into exit 1 (f381, 11-01).
( while :; do { sysctl -n vm.loadavg 2>/dev/null | awk '{print $2}' || awk '{print $1}' /proc/loadavg; } > "$tx/.hostload.$$.tmp" && mv -f "$tx/.hostload.$$.tmp" "$tx/.hostload" || true; sleep 2; done ) &
hostload_pid=$!
# Every local container this gate starts carries its run label, and the exit kills whatever still has it - whatever
# the exit (a FAIL, ^C, a timeout's kill, set -e): 11-02 a hung scene left the Chromium container up 25 min after
# its gate was stopped. dev/preview.sh's container takes the label too (GATE_RUN_LABEL).
# (dev/gate-containers.sh: the label, gc_kill, and the reap of a SIGKILLed gate's containers at the next gate's start.)
kill_containers() { gc_kill; }
# The verdict line, always: an exit that skipped the summary (a shell error) says so, with its rc.
# shellcheck disable=SC2154  # grc: assigned inside the trap string
trap 'grc=$?; [ -n "${gate_verdict:-}" ] || echo "gate: FAIL - ended before its verdict (exit $grc; a gate.sh bug, not the change: see the lines above)"
  kill $hostload_pid 2>/dev/null || true; kill_containers; job_cleanup; rm -rf "$work" ${slot:+"$slot"}' EXIT
# From here on no set -e (the retry/widget blocks used to turn it back on until 11-26): every step's rc is read by hand.
set +e
# The Mac-wide build slot (tools/agents/build-slot.sh): booting the pages competes for CPU with
# compile-check/build-pkgs/warm-builder's docker runs, and a fixed READY_MS can't tell a slow page from a
# starved one - at load 25 pages missed READY_MS and the gate failed "not ready" though nothing was wrong
# with the code (f30, reopened x3 after GATE_BOOTS alone). Queueing for the slot instead of racing for CPU
# fixes the cause instead of raising the timeout.
# One browser run; GATE_BOOTS / READY_MS / GATE_ONLY come from the caller's environment of this function.
browser_run() {
  # Not under tools/agents/build-slot.sh any more: that is ONE Mac-wide lock shared with compile-check/build-pkgs, so
  # with N agents the N-1 others queued behind the gate holding it - ~210 s of f311's waits, on top of this file's own
  # slots (GATE_SLOTS) that already cap how many gates run. GATE_BUILD_SLOT=1 brings it back.
  local envs=(-e READY_MS="$1" ${GATE_SCENES:+-e GATE_SCENES="$GATE_SCENES"} \
    ${GATE_SHELL_PAGES:+-e SHELL_PAGES="$GATE_SHELL_PAGES"} ${IDLE_MS:+-e IDLE_MS="$IDLE_MS"} ${IDLE_WAIT_MS:+-e IDLE_WAIT_MS="$IDLE_WAIT_MS"} ${GATE_SHARED_TX:+-e GATE_SHARED_TX="$GATE_SHARED_TX"} \
    ${2:+-e GATE_ONLY="$2"} ${3:+-e GATE_BOOTS="$3"} ${GATE_THROTTLE:+-e GATE_THROTTLE="$GATE_THROTTLE"} ${GATE_PROFILE:+-e GATE_PROFILE="$GATE_PROFILE"} ${GATE_SCENE_MS:+-e GATE_SCENE_MS="$GATE_SCENE_MS"} ${GATE_RUN_MS:+-e GATE_RUN_MS="$GATE_RUN_MS"})
  # The gate job: the same run in its image (its own load and cores size the scene concurrency).
  if [ -n "$JOB_ON" ]; then
    job_run gate "${envs[@]}" --entrypoint timeout -- "${gc_cap[@]}" node gate.mjs
    return
  fi
  ${GATE_BUILD_SLOT:+"$SHELL_DIR/../tools/agents/build-slot.sh" "gate $base" --} \
  docker run --rm "${gc_flags[@]}" --platform "$PLATFORM" --shm-size 512m $cpu "${mounts[@]}" "${envs[@]}" \
    ${host_load:+-e GATE_LOAD="$host_load"} ${host_cpus:+-e GATE_CPUS="$host_cpus"} \
    -w /usr/src/app --entrypoint timeout "$IMAGE" "${gc_cap[@]}" node gate.mjs
}
ready_ms=${READY_MS:-$ready_default}
ts=$(mark)
browser_log="$work/browser.log"
# In the background + wait: bash runs a signal's trap only once the foreground command ends, so a hung browser run in
# the foreground kept the gate (and its container) up through a TERM/ALRM; `wait` returns on the signal at once.
( browser_run "$ready_ms" "${GATE_ONLY:-}" "${GATE_BOOTS:-}" 2>&1; echo $? > "$work/browser.rc" ) | tee "$browser_log" &
wait $!
rc=$(cat "$work/browser.rc" 2>/dev/null || echo 2)
# One retry of the scenes that failed ONLY on the machine, never on an assertion (f30): a page not ready in time, a
# navigation or protocol timeout, an evaluate whose context or promise was lost - what a starved Mac does (load 8-21,
# 10-31: a different 1-23 scenes each run that pass alone). Those scenes run once more on their own, two pages booting
# at once and twice the budget, logged as a retry. A scene with any other failure is never retried, and a retried scene
# passes only if the retry printed its "ok" (a scene the retry's GATE_ONLY skipped is not a pass).
infra='not ready \(window\.__powosAlive\)|navigation: |Navigation timeout|protocolTimeout|callFunctionOn timed out|Promise was collected|Execution context was destroyed|Cannot find context with specified id|Target closed|Session closed|Connection closed'
# The rerun policy (dev/gate-rerun.sh, the default): every failed scene rerun alone up to GATE_RERUN (2) times; one
# that passes alone every time is FLAKY - not a FAIL, written to the flake ledger. GATE_RERUN=0: the load-only retry
# below instead.
. "$SHELL_DIR/dev/gate-rerun.sh"
gate_rerun_run() { local r; ( GATE_SCENES=6 browser_run "$ready_ms" "$1" 2 > "$2" 2>&1 ); r=$?; return $r; }
if [ $rc -ne 0 ] && [ "${GATE_RERUN:-2}" != 0 ] && grep -q '^FAIL ' "$browser_log"; then
  set +e
  GR_HEAD=$(git -C "$SHELL_DIR" rev-parse --short HEAD 2>/dev/null) GR_LOAD=$load GR_TREE=$cache_key
  export GR_HEAD GR_LOAD GR_TREE
  gate_rerun "$browser_log" "$work"
  rc=$?
elif [ $rc -ne 0 ] && grep -q '^FAIL ' "$browser_log"; then
  failing=$(grep '^FAIL ' "$browser_log" | sed 's/^FAIL \([^:]*\):.*/\1/' | sort -u)
  assert_fail="" retry_names=""
  while IFS= read -r n; do
    [ -n "$n" ] || continue
    if grep -F "FAIL $n: " "$browser_log" | grep -vqE "^FAIL [^:]*: ($infra)|^FAIL [^:]*: (evaluate|run): .*($infra)"; then assert_fail+="$n "
    else retry_names+="$n"$'\n'; fi
  done <<< "$failing"
  if [ -n "$retry_names" ]; then
    names=$(printf '%s' "$retry_names" | sed 's/[][\.*+?^${}()|]/\\&/g; s/^/^/; s/$/(-launcher)?$/' | paste -sd'|' -)
    echo "gate: retry: $(printf '%s' "$retry_names" | paste -sd' ' -) failed only on load/timeouts at load $load - running them once more alone (2 booting, READY_MS x2)"
    retry=$(( ready_ms * 2 )); [ "$retry" -le 120000 ] || retry=120000
    set +e
    ( GATE_SCENES=6 browser_run "$retry" "$names" 2 2>&1; echo $? > "$work/browser-retry.rc" ) | tee "$work/browser-retry.log" &
    wait $!
    rrc=$(cat "$work/browser-retry.rc" 2>/dev/null || echo 2)
    while IFS= read -r n; do
      [ -n "$n" ] || continue
      grep -qF "ok   $n (" "$work/browser-retry.log" || { echo "gate: retry: $n did not pass on its retry"; rrc=1; }
    done <<< "$retry_names"
    [ -n "$assert_fail" ] || rc=$rrc
    [ $rrc -ne 0 ] || echo "gate: retry: all passed on the retry"
  fi
  [ -z "$assert_fail" ] || echo "gate: assertion failures (never retried): $assert_fail"
fi
[ $rc -eq 0 ] || fail=1
t_browser=$(( $(mark) - ts ))
# 2b. The widgets' fit (dev/preview.sh): when this push brings what draws them, or asked.
if [ -z "$widgets" ] && { [ "${GATE_PRIORITY:-}" = ship ] || [ -n "$GATE_ALL" ] || [ -n "$app" ]; }; then
  for f in ${chg[@]+"${chg[@]}"}; do
    case $f in ui/owl.tsx|ui/island.tsx|ui/grid.tsx|ui/agents.tsx|ui/recentwidget.tsx|theme.css|ui/shell.css|apps/stdb.ts|dev/preview/*) widgets=1 ;; esac
  done
  [ -n "$app" ] && widgets=1
elif [ -z "$widgets" ]; then
  # The agent's gate leaves the ~1-4 min widget-fit sweep to the ship's gate (full run after landing, FAILs land on the
  # board as friction); --widgets / GATE_WIDGETS=1 / --all run it here.
  for f in ${chg[@]+"${chg[@]}"}; do
    case $f in ui/owl.tsx|ui/island.tsx|ui/grid.tsx|ui/agents.tsx|ui/recentwidget.tsx|theme.css|ui/shell.css|apps/stdb.ts|dev/preview/*)
      echo "gate: widget-fit sweep deferred to the ship's gate (it runs there after landing); --widgets runs it now"; break ;; esac
  done
fi
if [ "$widgets" = 1 ]; then
  wargs=(--dir "$S" --fast --out "$work/widgets")
  if [ -n "$app" ]; then
    wargs+=(--app "$app")
    # An app's UI alone (apps/install.sh): its widgets, not every widget there is.
    [ "${GATE_SHELL_PAGES:-1}" = 0 ] && wargs+=(--only "^$(sed -n 's/^ *"id": *"\([^"]*\)".*/\1/p' "$app/powos-app.json" | head -1 | sed 's/\./\\./g')\\.")
  fi
  set +e
  ts=$(mark)
  "$SHELL_DIR/dev/preview.sh" "${wargs[@]}" > "$work/widgets.log" 2>&1
  wrc=$?
  t_widgets=$(( $(mark) - ts ))
  # || true: a sweep that printed none of these made grep exit 1 - under the old set -e here that ended the gate
  # silently, no verdict line, rc 1 (11-26 apps ship d3e7e83c1: four ok scenes, then nothing).
  grep -E "^(FAIL|known|       |preview:|     owl)" "$work/widgets.log" | sed 's/^FAIL /FAIL widget /' | head -80 || true
  # A sweep that died before its verdict line (a shell error, docker refusing a flag) printed nothing the filter
  # above keeps, so the gate said "FAIL" with no reason (11-09 apps ships): show the log's tail then.
  if [ $wrc != 0 ] && ! grep -qE "^(FAIL |preview: )" "$work/widgets.log"; then
    echo "FAIL widgets: dev/preview.sh exited $wrc before its verdict - its last lines:"
    tail -15 "$work/widgets.log" | sed 's/^/       /'
  fi
  [ $wrc = 0 ] || fail=1
fi
# 3. Design QA's renders (not a check: they're looked at).
if [ -n "$shots" ]; then
  # A scoped gate's shots are scoped too (12-01: GATE_ONLY='^(home|glass-method)$' --shots rendered all scenes, hit
  # the cap after 224 PNGs, 16 min, and still missed the one the agent wanted). Its words (4+ letters) name scenes.
  if [ -n "${GATE_ONLY:-}" ] && [ -z "${SHOTS_ONLY+x}" ]; then
    SHOTS_ONLY=$(printf '%s' "$GATE_ONLY" | grep -oE '[a-z][a-z0-9]{3,}' | sort -u | paste -sd'|' - || true)
    [ -z "$SHOTS_ONLY" ] || echo "gate: shots scoped by GATE_ONLY: SHOTS_ONLY='$SHOTS_ONLY' (SHOTS_ONLY=. renders all scenes)"
  fi
  smounts=(-v "$S:/shell:ro" -v "$SHELL_DIR/dev/shots.mjs:/usr/src/app/shots.mjs:ro" -v "$SHELL_DIR/dev/agents-fleet.mjs:/usr/src/app/agents-fleet.mjs:ro" -v "$shots:/out")
  [ -n "$wallpaper" ] && smounts+=(-v "$wallpaper:/wallpaper.jpg:ro")
  # The icon glyphs' font: shell/fonts/nerd_symbols.ttf is a link out of shell/ (the APK's res/font), which the
  # container can't follow - without it every icon glyph renders as tofu.
  nerd=$(cd "$SHELL_DIR/fonts" && cd "$(dirname "$(readlink nerd_symbols.ttf)")" 2>/dev/null && pwd -P)/nerd_symbols.ttf
  [ -f "$nerd" ] && smounts+=(-v "$nerd:/fonts/nerd_symbols.ttf:ro")
  senvs=(${SHOTS_THEME:+-e SHOTS_THEME="$SHOTS_THEME"} ${SHOTS_ONLY:+-e SHOTS_ONLY="$SHOTS_ONLY"} ${SHOTS_SCALE:+-e SHOTS_SCALE="$SHOTS_SCALE"}
    ${SHOTS_PROBE:+-e SHOTS_PROBE="$SHOTS_PROBE"} ${SHOTS_STRICT:+-e SHOTS_STRICT="$SHOTS_STRICT"})
  # The gate job: rendered into its container's /out, copied back into DIR (report.json + the PNGs), container removed.
  shots_job() {
    local rc=0 c="$JOB_PROJECT-shots"
    job_dc run --no-deps -T --name "$c" ${senvs[@]+"${senvs[@]}"} --entrypoint timeout gate "${gc_cap[@]}" node shots.mjs < /dev/null 2>&1 |
      grep -v -E '^ *(Container|Network|Volume) '
    rc=${PIPESTATUS[0]}
    job_docker cp "$c:/out/." "$shots/" >/dev/null || { echo "     shots: copying the renders back from $JOB_CTX failed"; rc=2; }
    job_docker rm -f "$c" >/dev/null 2>&1 || true
    return $rc
  }
  if [ -n "$JOB_ON" ]; then shots_job
  else docker run --rm "${gc_flags[@]}" --platform "$PLATFORM" --shm-size 512m $cpu "${smounts[@]}" "${senvs[@]}" -w /usr/src/app --entrypoint timeout "$IMAGE" "${gc_cap[@]}" node shots.mjs
  fi ||
    { echo "     shots: the render run failed$([ "${SHOTS_STRICT:-}" = 1 ] && echo " (strict: overlapping tiles or missing glyphs, report.json)")"
      [ "${SHOTS_STRICT:-}" = 1 ] && fail=1; }
fi
[ $rc -le 1 ] || echo "FAIL gate: the browser run itself failed (exit $rc)"
# The summary: scenes PASS/FAIL, where the time went (slot wait is queueing for CPU, not work).
n_ok=$(cat "$browser_log" "$work/browser-retry.log" 2>/dev/null | grep -c '^ok   ' || true)
# A scene that passed its retry (above) is not a FAIL; it is counted once, as the retry's ok.
bad_scenes=$(grep -h '^FAIL ' "$browser_log" 2>/dev/null | sed 's/^FAIL \([^:]*\):.*/\1/' | sort -u | while IFS= read -r n; do
  grep -qF "ok   $n (" "$work/browser-retry.log" 2>/dev/null || grep -qxF "$n" "$work/flaky.txt" 2>/dev/null || echo "$n"; done | paste -sd' ' - || true)
# A FLAKY scene (dev/gate-rerun.sh: failed in the full run, passed alone every rerun) is neither a PASS nor a FAIL.
flaky=$(paste -sd' ' - 2>/dev/null < "$work/flaky.txt" || true) n_flaky=$(grep -c . "$work/flaky.txt" 2>/dev/null || true)
n_retried=$(grep -c '^ok   ' "$work/browser-retry.log" 2>/dev/null || true); [ "${n_retried:-0}" != 0 ] || n_retried=
echo "gate: summary: scenes $n_ok PASS${n_retried:+ ($n_retried on a retry)}, $(echo "$bad_scenes" | wc -w | tr -d ' ') FAIL${bad_scenes:+ ($bad_scenes)}, ${n_flaky:-0} flaky${flaky:+ ($flaky)}; slot wait ${slot_wait} s; tsc ${t_tsc} s, lints ${t_lint} s, browser ${t_browser} s, widgets ${t_widgets} s"
[ $fail = 0 ] && [ -z "$shots" ] && echo "$(date +%F\ %T) $scope_note" > "$cache_dir/$cache_key"
gate_verdict=1
echo "gate: $([ $fail = 0 ] && echo pass || echo FAIL) in $(($(date +%s) - t0)) s ($base$([ -n "$overrides" ] && echo " + phone overrides")$([ ${#files[@]} -gt 0 ] && echo " + ${#files[@]} pushed file(s)")) - exit $fail"
# A failure while the Mac is loaded (1-min load >= GATE_LOAD_FRICTION, 12) is friction: the gate may have failed for
# the load, not the code (2026-10-23: loads 17-25 timed pages out). Logged in the background, never failing the gate.
if [ $fail != 0 ]; then
  load=$(sysctl -n vm.loadavg 2>/dev/null | awk '{print int($2)}' || true); [ -n "$load" ] || load=$(awk '{print int($1)}' /proc/loadavg 2>/dev/null)
  cli=$SHELL_DIR/../lib/ai/agents/powos-agents-cli
  if [ "${load:-0}" -ge "${GATE_LOAD_FRICTION:-12}" ] && [ -f "$cli" ] && [ -z "${GATE_NO_FRICTION:-}" ]; then
    ( perl -e 'alarm 60; exec @ARGV' python3 "$cli" friction add --area gate --kind flaky-check \
        "shell gate failed while the Mac's load was high" --repro "shell/dev/gate.sh ${files[*]:-} (load $load, ${GATE_PRIORITY:-agent} gate)" \
        --details "gate FAIL at 1-min load $load after $(($(date +%s) - t0)) s; base $base" --by gate >/dev/null 2>&1 & ) 2>/dev/null
  fi
fi
exit $fail
