#!/usr/bin/env bash
# One worktree per task, removed when it is pushed.
#   worktree.sh new <name> [--task T]   worktree at $POWOS_WT_ROOT/<name> (default ~/pw/<name>, OUTSIDE the repo - an agent
#                            in it never picks up ~/Projects/CLAUDE.md or any ancestor .claude/ skill catalog) on
#                            branch agent/<name>, from origin's tip, shell/node_modules linked to the shared
#                            install for its package-lock (tools/agents/node-base.sh: npm ci once per lock, under a
#                            lock - no per-worktree install), the APK's gitignored inputs staged
#                            (targets/android/prep-app.sh: PowStream natives, bundled apps - cached, seconds), and a
#                            "ready: ..." self-check line on stderr; with --task T attaches board task T (a user
#                            task; created when missing - tools/agents/board-task-ensure). Without --task: NO board
#                            task (12-09: the old default made one per agent job and ~32 stayed open after landing)
#   worktree.sh ready [name] that self-check line again (this worktree when no name)
#   worktree.sh inuse [name] whether SOMEONE ELSE is working in it right now (and why), exit 0 when they are, 1
#                            when the tree is yours alone; your own process tree never counts. land.sh warns with
#                            it before committing - two agents in one tree is how one's edits land in the other's
#                            commit (12-30). An agent inherits its parent's directory, so check before you edit.
#   worktree.sh done <name>  remove it; refuses while it has uncommitted or unpushed work; closes a legacy job-named
#                            board task it still records (tools/agents/board-job-task-close); lists the phone checks
#                            queued from it (they run in the verify checkout, so removing it is fine); looks under
#                            $POWOS_WT_ROOT first, then the old .claude/worktrees location (pre-move worktrees)
#   worktree.sh list         name, age of HEAD, commits not on origin (patch-id), dirty files; both locations
#   worktree.sh gc [--dry-run]   remove every worktree (both locations) that's clean, fully merged into
#                            origin/main (ahead=0, as `done` checks) AND untouched for
#                            30+ min (HEAD commit age AND no file/index/reflog mtime in it, f405) with no live
#                            process in it (cwd or command line, f405); logs each removal to $RMLOG: agents that
#                            finished without `worktree.sh done` (friction f3). Never touches a runner's own
#                            checkout (its .powos-runner-checkout marker, f57) or the shared base checkouts
#                            (powos-multiplatform, emu-build) even if they'd otherwise match. --dry-run: lists
#                            what it would remove, touches nothing. Run from tools/agents/board-sweep.sh each
#                            sweep (board-sweep.sh fetches and runs origin's copy, same as it does for the
#                            agents CLI, so a fix here reaches every sweep without each worktree updating by hand).
#                            Then prunes shared node_modules installs nothing links to (node-base.sh gc: never the
#                            key in use, nothing outside $POWOS_RUN_ROOT/node-base).
set -euo pipefail
BASE=${POWOS_BASE:-main}
# Resolve from CWD (git-common-dir is identical across every worktree of this repo, main or not), never from $0:
# $0 is wherever this script's BYTES happen to sit (a /tmp copy, "bash" when piped via `bash -s`, a worktree's own
# tools/agents/) - resolving the repo root from it nests a new worktree inside whichever worktree you ran this
# FROM instead of the repo's main root (friction f124). cd into any checkout of this repo before running it.
# This already covers today's bootstrap (`git show origin/...:tools/agents/worktree.sh | bash -s new NAME`, $0
# literally "bash") from anywhere inside a checkout, main or any worktree, on any branch (f150's repro: cwd on
# master, which has no tools/agents/ of its own - CWD resolution never looks at the script's own path for that).
# --git-common-dir over --show-toplevel is deliberate, not a style choice: --show-toplevel gives THIS worktree's
# own root, which varies per worktree, while $WT (.claude/worktrees) below must be the one true repo root every
# worktree agrees on - --git-common-dir is identical from any of them. --show-toplevel is only the fallback, for
# the rare git old enough to not support --path-format (it still won't nest in the wrong worktree: a bare
# checkout's toplevel IS its common dir's parent, same answer there).
gcd=$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null) &&
  REPO=$(cd "$(dirname "$gcd")" && pwd) ||
  REPO=$(git rev-parse --show-toplevel 2>/dev/null) ||
  { echo "worktree.sh: cd into a PowOS checkout (any worktree) first" >&2; exit 1; }
WT=$REPO/.claude/worktrees
# New agent worktrees live outside the repo (default ~/pw) so they have no ancestor CLAUDE.md/.claude/skills to
# load - the old $WT/<name> location put every agent worktree under the repo's own tree, which is also the parent
# of 40+ sibling worktrees' skill catalogs.
WTR=${POWOS_WT_ROOT:-$HOME/pw}
# Runner checkouts (verify-runner, emu-runner, ship-runner*) and the shared base checkout (powos-multiplatform)
# are moving out from under $WT too (wt-move-rest), to $POWOS_RUN_ROOT (default ~/pw, same default dir as
# $WTR - two separate knobs for two separate kinds of checkout). Old $WT/<name> kept as a fallback while they move.
POWOS_RUN_ROOT=${POWOS_RUN_ROOT:-$HOME/pw}
# A runner's own checkout (verify-runner, ship-runner, ship-runner-apk): marked by .powos-runner-checkout when the
# runner creates it (friction f57). An agent whose cwd landed there (this script resolves its own location, not
# $PWD) must make its own worktree instead of operating on the runner's.
here_top=$(git -C "$(dirname "$0")" rev-parse --show-toplevel 2>/dev/null) || here_top=
[ -z "$here_top" ] || [ ! -f "$here_top/.powos-runner-checkout" ] ||
  { echo "worktree.sh: refused - $(cat "$here_top/.powos-runner-checkout") owns $here_top, never run worktree.sh from it (use your own worktree)" >&2; exit 1; }

ahead() { git -C "$1" cherry "origin/$BASE" HEAD 2>/dev/null | grep -c '^+' || true; }
# The node_modules symlink shows as untracked (.gitignore's node_modules/ doesn't match a link); it is not work.
dirty() { git -C "$1" status --porcelain | grep -vc '^?? shell/node_modules$' || true; }
# live <dir>: why <dir> is in use right now, or nothing. gc removed ~/pw/tile-bar-btns mid-task (f405) because its
# only liveness signal was HEAD's commit age: an agent that landed its commit (ahead=0), was clean, and kept
# working for 30+ min without a new commit looked abandoned. Now any of these keeps a worktree:
#   - a process whose cwd is inside it (lsof), or whose command line names a path in it (ps)
#   - any file in it, or its HEAD/reflog, modified in the last 30 min (agents' edits, builds, commits, resets).
#     Not its index: dirty()'s own `git status` (this gc, `list`) refreshes it, so it'd keep everything forever.
# This process and its ancestors: the shell, its parent, the agent that ran it. live() must not count THEM as
# "somebody else is in here" - `worktree.sh inuse` and land.sh both run with their cwd inside the very worktree
# they are asking about, and without this every such call answers yes, about itself.
# It stops BELOW the first ancestor that init owns (ppid 1). That one is the supervisor every agent on this box
# hangs off: my chain ran bash -> agent -> agent-host -> supervisor(ppid 1), and another job's ran bash -> agent ->
# agent-host -> THE SAME supervisor. Walking all the way to init therefore intersected every other agent's chain at
# the supervisor (and at pid 1 itself), so `inuse` called the whole machine mine and never reported anybody. $$ is
# always emitted, even when init owns it directly, so MINE is never empty - an empty MINE reports the caller.
self_tree() {
  local pid=$$ n=0 pp
  while [ -n "$pid" ] && [ "$pid" != 0 ] && [ "$pid" != 1 ] && [ $n -lt 40 ]; do
    pp=$(ps -o ppid= -p "$pid" 2>/dev/null | tr -d ' ')
    { [ "$pp" != 1 ] || [ $n = 0 ]; } || break
    echo "$pid"
    pid=$pp
    n=$((n + 1))
  done
}
# pscmd <pid>: the first 60 chars of its command line, for the message. A bare pid tells the reader nothing; with
# the command they can see at once whether it is another agent's editor or their own background build - which
# matters because an ORPHAN cannot be attributed: a job whose launching shell has exited reparents to init and
# keeps no ancestry, so it reads as somebody else's even when it was yours.
pscmd() { ps -o args= -p "$1" 2>/dev/null | head -c 60 | tr -d '\n' || true; }
# Is pid $1 part of MY run? True when anything up its parent chain is one of my own ancestors - which covers the
# short-lived SIBLING shells an agent session spawns with their cwd in the same worktree. Checking the caller's
# ancestors alone is not enough: those siblings are not ancestors, and every call then reported itself.
mine_pid() {
  local pid=$1 n=0
  # Gone already: lsof and ps both race with short-lived shells, and a pid that no longer exists walks up to
  # nothing - which looked exactly like "somebody else's process" and made every call report a phantom.
  kill -0 "$pid" 2>/dev/null || return 0
  while [ -n "$pid" ] && [ "$pid" != 0 ] && [ $n -lt 40 ]; do
    case " $MINE " in *" $pid "*) return 0 ;; esac
    pid=$(ps -o ppid= -p "$pid" 2>/dev/null | tr -d ' ')
    n=$((n + 1))
  done
  return 1
}
# live_proc <dir> [others|any]: a RUNNING process working in it, or nothing. `others` (the default) skips the
# caller's own process tree - that is `inuse`'s question. `any` counts every process, which is gc's question: a tree
# must not be deleted while ANYBODY works in it, the caller included (f400). Filtering by owner there would have
# undone that fix - the sleeper in test-worktree-gc-owljar.sh is a child of the test itself. The process half of live() on its own,
# because "is someone else in here" and "may gc delete this" are different questions: gc also keeps a tree whose
# files were touched recently (an agent thinking between edits), and for `inuse` that signal is always YOUR OWN
# last edit, so it would answer yes forever.
live_proc() {
  local d p c mode=${2:-others}
  d=$(cd "$1" && pwd -P) || d=$1   # lsof prints resolved paths (/private/var/..., symlinked roots)
  MINE=$(self_tree | tr '\n' ' ')
  p=
  # Every cwd in it, not just the first: the first one is usually the caller's own shell.
  for c in $(lsof -a -d cwd -Fpn 2>/dev/null | awk -v d="$d" '/^p/{pid=substr($0,2)} /^n/{n=substr($0,2); if (n==d || index(n, d"/")==1) print pid}'); do
    [ "$mode" = others ] || { p=$c; break; }
    mine_pid "$c" || { p=$c; break; }
  done
  [ -z "$p" ] || { echo "process $p ($(pscmd "$p")) has its cwd in it"; return; }
  for c in $(ps -axo pid=,command= 2>/dev/null | grep -F -e "$d/" -e "$d " | grep -v -e 'worktree.sh' -e 'grep -F' | awk '{print $1}'); do
    [ "$mode" = others ] || { p=$c; break; }
    mine_pid "$c" || { p=$c; break; }
  done
  [ -z "$p" ] || { echo "process $p ($(pscmd "$p")) names it on its command line"; return; }
}
live() {
  local d gd p
  d=$(cd "$1" && pwd -P) || d=$1
  p=$(live_proc "$d" any)
  [ -z "$p" ] || { echo "$p"; return; }
  gd=$(git -C "$d" rev-parse --absolute-git-dir 2>/dev/null) || gd=
  p=$({ [ -z "$gd" ] || find "$gd/HEAD" "$gd/logs/HEAD" -mmin -30 2>/dev/null
        find "$d" \( -name .git -o -name node_modules \) -prune -o -mmin -30 -print -quit 2>/dev/null; } | head -1)
  [ -z "$p" ] || echo "modified in the last 30 min: ${p#$d/}"
}
# created <dir>: when the worktree was made (epoch). f407: gc aged a brand-new worktree from its base tip's COMMIT
# time, so `new` on a tip older than 30 min was gc-able before its first edit. `new` stamps powos-created in the
# worktree's admin dir (.git/worktrees/<name>); older worktrees fall back to that dir's commondir file, which
# `git worktree add` writes once and nothing rewrites.
mtime() { stat -c %Y "$1" 2>/dev/null || stat -f %m "$1" 2>/dev/null; }   # GNU first: GNU `stat -f %m` prints fs info
created() {
  local gd; gd=$(git -C "$1" rev-parse --absolute-git-dir 2>/dev/null) || return 0
  cat "$gd/powos-created" 2>/dev/null || mtime "$gd/commondir" || true
}
# rmlog <name> <dir> <reason>: every removal is logged with what and why (f405), outside any worktree.
RMLOG=${POWOS_WT_RMLOG:-$HOME/.cache/powos-worktree-removals.log}
rmlog() {
  mkdir -p "$(dirname "$RMLOG")"
  echo "$(date '+%F %T') removed $1 ($2) branch=$(git -C "$2" symbolic-ref --short -q HEAD || echo detached) head=$(git -C "$2" rev-parse --short HEAD 2>/dev/null) by=${3%% *} why: ${3#* }" >> "$RMLOG"
}

# find_wt <name>: echoes the existing worktree's path (new root first, then the legacy $WT location), or nothing.
# It always SUCCEEDS: every caller reads it as "path or nothing" and checks the emptiness itself, but `set -e` kills
# a `d=$(find_wt x)` whose last test failed, so an unknown name used to abort the script where it stood - `ready`
# and `done` died silently instead of printing their own "no worktree" line, and `inuse` could not be given a plain
# directory at all. Hence the closing `:`.
find_wt() { [ -e "$WTR/$1/.git" ] && { echo "$WTR/$1"; return; }; [ -e "$WT/$1/.git" ] && echo "$WT/$1"; :; }

# ready_line <dir>: one line saying whether a worktree has what the gate, tsc, jvm-offload and compile-check need.
ready_line() {
  local d=$1 bad="" rev want n want_n
  [ -x "$d/shell/node_modules/.bin/tsc" ] || bad+=" shell/node_modules(fix: tools/agents/node-base.sh link .)"
  want=$(sed -n 's/^ANDROID_CLIENT_REV="\(.*\)"/\1/p' "$d/sources/powstream/source.conf" 2>/dev/null)
  rev=$(cat "$d/targets/android/app/engine/powstream-native/include/powstream-source-revision" 2>/dev/null) || rev=""
  [ -n "$want" ] && [ "$rev" != "$want" ] && bad+=" powstream-natives"
  want_n=$(sed 's/#.*//' "$d/apps/bundled.list" 2>/dev/null | grep -c '[^[:space:]]') || want_n=0
  n=$({ find "$d/targets/android/app/app/bundled-apps/apps" -mindepth 1 -maxdepth 1 -type d 2>/dev/null || true; } | wc -l | tr -d ' ')
  [ "$n" -ge "$want_n" ] || bad+=" bundled-apps($n/$want_n)"
  [ -s "$d/targets/android/app/app/shell-build.txt" ] || bad+=" shell-build.txt"
  [ -f "$d/targets/android/app/owl/build/cli/owl.jar" ] || bad+=" owl.jar"
  if [ -z "$bad" ]; then echo "ready: node_modules, powstream ${rev:0:8}, $n bundled apps, shell stamp, owl.jar - gate/tsc/jvm-offload/compile-check can run"
  else echo "NOT ready, missing:$bad (natives/apps/stamp: bash targets/android/prep-app.sh, log .git/worktrees/<name>/powos-prep.log; owl.jar - only the widget sweep needs it: shell/dev/owl-jar.sh . --build)"; fi
}
case "${1:-}" in
new)
  n=${2:?name}; d=$WTR/$n
  # --task T: the user's board task this worktree works on. None by default - an agent job is not a board task.
  wtask=; [ "${3:-}" = --task ] && wtask=${4:?--task needs a board task id}
  { [ -e "$d" ] || [ -e "$WT/$n" ]; } && { echo "exists: $(find_wt "$n")" >&2; exit 1; }
  mkdir -p "$WTR"
  git -C "$REPO" fetch -q origin "$BASE"
  # --no-track: --track writes branch.<n>.* into the shared .git/config, and parallel agents' `new` raced on its
  # lock ("unable to write upstream branch configuration", branch made, no worktree - 12-02 kb-wine). Pushes set
  # the upstream (`git push -u origin HEAD`). A branch left by such a failure is reused, not refused.
  if git -C "$REPO" show-ref -q --verify "refs/heads/agent/$n" && [ -z "$(git -C "$REPO" worktree list --porcelain | grep -Fx "branch refs/heads/agent/$n")" ]; then
    git -C "$REPO" worktree add -q "$d" "agent/$n"
  else
    git -C "$REPO" worktree add -q --no-track -b "agent/$n" "$d" "origin/$BASE"
  fi
  date +%s > "$(git -C "$d" rev-parse --absolute-git-dir)/powos-created"   # gc's age floor (f407)
  # tools/git-hooks/pre-push is what runs tsc, the TS/Kotlin complexity lints, the shellcheck ratchet and the HACK
  # registry on a push - and core.hooksPath is per-checkout, so a worktree that never sets it pushes with NO lint at
  # all. Nothing used to set it: on 2026-12-30 not one worktree on this machine had it, nor the main checkout, while
  # docs/AGENT-HANDBOOK.md said every push ran the hook. CI does not run tsc either, so an untypechecked shell/ could
  # (and did) reach main. Set per worktree, not --global: the path is relative to this checkout.
  git -C "$d" config core.hooksPath tools/git-hooks
  # The setup steps below are independent of each other, and each is mostly waiting (cache hits, the board's ~10 s
  # answer): they run side by side, each writing its lines to its own file, printed in this order once all are done.
  # One after another they took 75-150 s on a loaded Mac (12-09: three agents reported `new` >120 s; measured fetch 5,
  # worktree add 7, build-inputs gets 4, owl-jar 5, prep-app 45-64, board task + context pack ~10-20 each).
  gd=$(git -C "$d" rev-parse --absolute-git-dir); out=$gd/powos-new; rm -rf "$out"; mkdir -p "$out"; t0=$SECONDS
  # shell/node_modules: the shared install for this worktree's shell/package-lock.json (node-base.sh: $POWOS_RUN_ROOT/
  # node-base/<lockhash>/node_modules, npm ci the first time a lock is seen, a lock file keeps two agents from
  # installing at once). It was a link into powos-multiplatform; that checkout was retired, new worktrees got none and
  # the gate skipped tsc silently (12-09). A failure is said in the ready line below, and the gate refuses to run.
  nb=$d/tools/agents/node-base.sh
  [ ! -x "$nb" ] || { "$nb" link "$d" >/dev/null || echo "worktree.sh: shared node_modules failed (above) - tsc/the gate need it: tools/agents/node-base.sh link ."; } > "$out/0-node" 2>&1 &
  # Android package build inputs git ignores (out/powos-rootfs.tar.gz, pkgs/steam/sysvipc-emu.tar.gz): a fresh
  # worktree had neither, and agents hard-linked them by hand from another worktree (friction f76, f87). The
  # shared Mac-side cache (tools/agents/build-inputs-cache.sh, content-addressed, never pruned) has them once;
  # link them in here. Best-effort: a worktree that never builds
  # Android packages, or a cache that's empty (no rootfs built yet), is fine without either.
  bic=$REPO/tools/agents/build-inputs-cache.sh
  if [ -x "$bic" ]; then
    mkdir -p "$d/targets/android/out" "$d/targets/android/pkgs/steam"
    { { "$bic" get powos-rootfs.tar.gz "$d/targets/android/out/powos-rootfs.tar.gz" &&
        "$bic" get powos-rootfs.tar.gz.sha256 "$d/targets/android/out/powos-rootfs.tar.gz.sha256"; } >/dev/null 2>&1 || true; } &
    { "$bic" get steam-sysvipc-emu.tar.gz "$d/targets/android/pkgs/steam/sysvipc-emu.tar.gz" >/dev/null 2>&1 || true; } &
    { "$bic" get steam-proton-arm64-kernelbase.dll "$d/targets/android/pkgs/steam/proton-arm64-kernelbase.dll" >/dev/null 2>&1 || true; } &
  fi
  # The OWL CLI (targets/android/app/owl/build/cli/owl.jar, gitignored): the widget sweep (shell/dev/preview.sh)
  # needs it and a fresh worktree's offline gradle can't build it (friction f402). owl-jar.sh puts in the one built
  # from these exact sources - from the shared cache, or seeded from the main checkout's ($REPO) when its sources match
  # (it was powos-multiplatform's, retired 12-09).
  [ ! -x "$d/shell/dev/owl-jar.sh" ] || { OWL_JAR_FROM=$REPO "$d/shell/dev/owl-jar.sh" "$d" >/dev/null 2>&1 || true; } &
  # The APK's gitignored inputs (targets/android/prep-app.sh: the pinned PowStream natives, the bundled apps, the shell
  # stamp), so jvm-offload.sh, compile-check.sh and the gate run at once: 11-25 four agents hand-copied the natives
  # from other worktrees first. Both come from the build-inputs cache when this source was built before (seconds); a
  # miss builds them (minutes) and fills it. POWOS_WT_PREP=0 skips it; a failure never fails `new` (log kept).
  plog=$gd/powos-prep.log
  if [ "${POWOS_WT_PREP:-1}" != 0 ] && [ -f "$d/targets/android/prep-app.sh" ]; then
    { s=$SECONDS
      bash "$d/targets/android/prep-app.sh" "$d" > "$plog" 2>&1 || echo "worktree.sh: prep-app.sh failed ($plog) - jvm-offload/compile-check need it: bash targets/android/prep-app.sh"
      echo "worktree.sh: prep-app.sh in $((SECONDS - s)) s"; } > "$out/1-prep" 2>&1 &
  fi
  # The board task: only with --task T (a user task) - attached, or created when missing (board-task-ensure: status
  # working, title from the id), and recorded in the worktree's git dir (powos-task): land.sh --queue uses it when no
  # task is named. Without --task there is none: 12-01..12-09 `new` made one named like the worktree for every agent
  # job and nothing closed it (12-09: 57 open, ~32 of them landed jobs). A legacy one is retired by land.sh /
  # `done` (tools/agents/board-job-task-close). Never fails `new`; POWOS_WT_TASK=0 skips it. Then the context pack (tools/agents/context,
  # docs/research/agent-context-gathering.md: agents spent a median 18 calls / 19k tok / 155 s before their first
  # edit): when the task is a board task, its pack is written now; else the hint. It needs the task id, so it
  # follows the task in the same job. Kept out of git status by the shared info/exclude. POWOS_WT_CONTEXT=0 skips it;
  # it never fails `new`.
  ex="$(git -C "$d" rev-parse --path-format=absolute --git-common-dir)/info/exclude"
  grep -qx '.powos-context.md' "$ex" 2>/dev/null || { mkdir -p "$(dirname "$ex")"; echo '.powos-context.md' >> "$ex"; }
  { if [ -n "$wtask" ] && [ "${POWOS_WT_TASK:-1}" != 0 ] && [ -x "$d/tools/agents/board-task-ensure" ]; then
      if tid=$("$d/tools/agents/board-task-ensure" "$wtask" --note "created by worktree.sh new $n") && [ -n "$tid" ]; then
        echo "$tid" > "$gd/powos-task"
        echo "board task: $tid (land.sh --task $tid --step ...; --queue uses it by default)"
        wtask=$tid
      else
        echo "board task: none attached (board-task-ensure above) - pass --task <id> to land.sh / queue.sh"; wtask=
      fi
    elif [ -z "$wtask" ]; then
      echo "board task: none (an agent job isn't one; give --task <user-task> to land.sh / queue.sh when the job is for one)"
    fi
    if [ -n "$wtask" ] && [ "${POWOS_WT_CONTEXT:-1}" != 0 ] && [ -x "$d/tools/agents/context" ] &&
       (cd "$d" && tools/agents/context --task "$wtask" --out "$d/.powos-context.md" >/dev/null 2>&1) && [ -s "$d/.powos-context.md" ]; then
      echo "context pack: $d/.powos-context.md ($(( $(wc -c < "$d/.powos-context.md") / 4 )) tok) - Read it first: files+lines, tests, skill recipe, history, rules"
    else
      echo "context pack: cd $d && tools/agents/context \"<your brief>\" (one call instead of ~18 reads: files+lines, tests, skill recipe, history, rules)"
    fi; } > "$out/2-task" 2>&1 &
  wait
  # The hint goes to stderr: stdout stays just the path, for callers that capture it (d=$(worktree.sh new x)).
  { cat "$out"/* 2>/dev/null || true; rm -rf "$out"
    ready_line "$d"
    echo "setup in $((SECONDS - t0)) s (side by side)"
    echo "committed work auto-lands after 8 min — commit only working steps (tools/agents/land-watch runs land.sh --committed; land.sh it yourself first)"
    echo "find code fast: cd $d && tools/agents/where \"<what>\" (top files + line + why; --files <path> = its tests), never a wide grep"; } >&2
  echo "$d" ;;
inuse)
  # worktree.sh inuse [name|dir]: is SOMEONE ELSE working in this tree right now? Prints why (a process whose cwd
  # is in it, one that names it, a file touched in the last 30 min) and exits 0; prints nothing and exits 1 when
  # the tree is yours alone. The caller's own process tree never counts (self_tree).
  #
  # Why this exists: `new` refuses a name that is taken, so nobody gets handed another agent's worktree - but an
  # agent INHERITS its parent's working directory, and on 12-30 that was a worktree already in use. Five agents
  # edited sources/powos-shell/src/bridge.cpp in one tree at once, one landed a path a second was still editing and
  # swept its half-finished lines into the commit, and a third could not compile because a fourth's in-flight edit
  # was mid-way through. land.sh calls this before it commits; an agent can call it before it starts.
  if [ -n "${2:-}" ]; then d=$(find_wt "$2"); [ -n "$d" ] || d=$2; else d=$(git rev-parse --show-toplevel); fi
  [ -d "$d" ] || { echo "no such worktree: ${2:-$d}" >&2; exit 2; }
  why=$(live_proc "$d")
  [ -n "$why" ] || exit 1
  echo "$why"; exit 0 ;;
ready)
  # worktree.sh ready [name]: the self-check line `new` prints (this worktree when no name).
  if [ -n "${2:-}" ]; then d=$(find_wt "$2"); else d=$(git rev-parse --show-toplevel); fi
  ready_line "$d" ;;
done)
  n=${2:?name}; d=$(find_wt "$n")
  [ -n "$d" ] && [ -d "$d" ] || { echo "no worktree: $n (looked in $WTR and $WT)" >&2; exit 1; }
  git -C "$d" fetch -q origin "$BASE"
  a=$(ahead "$d"); x=$(dirty "$d")
  [ "$a" = 0 ] && [ "$x" = 0 ] || { echo "refused: $n has $a unpushed commit(s), $x uncommitted file(s)" >&2; exit 1; }
  # A legacy job-named board task (worktree.sh new's pre-12-09 default) is closed citing what landed: the last land's
  # commit (powos-landed-sha, land.sh), else HEAD (ahead=0: it is on origin).
  ls=$(cat "$(git -C "$d" rev-parse --absolute-git-dir)/powos-landed-sha" 2>/dev/null) || ls=$(git -C "$d" rev-parse --short HEAD)
  [ ! -x "$d/tools/agents/board-job-task-close" ] || "$d/tools/agents/board-job-task-close" "$d" "$ls" || true
  br=$(git -C "$d" symbolic-ref --short -q HEAD || true)
  q=$(grep -lE "${d//./\\.}([/ )']|\$)" "$HOME"/.cache/powos-verify-queue/*.job 2>/dev/null || true)
  [ -z "$q" ] || echo "queued phone checks from $n (they run from the verify checkout): $(for f in $q; do basename "$f" .job; done | tr '\n' ' ')"
  [ -L "$d/shell/node_modules" ] && rm "$d/shell/node_modules"
  rmlog "$n" "$d" "done explicit worktree.sh done (pid $$ ppid $PPID), ahead=0 dirty=0"
  git -C "$REPO" worktree remove "$d"
  [ -n "$br" ] && git -C "$REPO" branch -D "$br" >/dev/null
  echo "removed $n" ;;
list)
  for d in "$WTR"/*/ "$WT"/*/; do d=${d%/}; [ -e "$d/.git" ] || continue
    printf '%-28s %-16s ahead=%-3s dirty=%s\n' "$(basename "$d")" \
      "$(git -C "$d" log -1 --format=%cr | sed 's/ ago//')" "$(ahead "$d")" "$(dirty "$d")"
  done ;;
gc)
  dry=; [ "${2:-}" = --dry-run ] && dry=1
  git -C "$REPO" fetch -q origin "$BASE"
  now=$(date +%s)
  for d in "$WTR"/*/ "$WT"/*/; do
    d=${d%/}; [ -e "$d/.git" ] || continue
    name=$(basename "$d")
    # Never a runner's own checkout (marker file, f57) or a shared base checkout - these are never agent
    # worktrees to sweep, whatever their ahead/dirty/age happen to read.
    [ -f "$d/.powos-runner-checkout" ] && continue
    case "$name" in powos-multiplatform|emu-build) continue ;; esac
    a=$(ahead "$d"); x=$(dirty "$d")
    [ "$a" = 0 ] && [ "$x" = 0 ] || continue
    last=$(git -C "$d" log -1 --format=%ct 2>/dev/null) || continue
    born=$(created "$d"); [ -n "$born" ] && [ "$born" -gt "$last" ] && last=$born   # f407: never older than itself
    age=$(( now - last ))
    [ "$age" -ge 1800 ] || continue
    why=$(live "$d")
    if [ -n "$why" ]; then echo "$(date '+%F %T') kept $name (in use: $why)"; continue; fi
    if [ -n "$dry" ]; then
      echo "would remove $name (idle $((age / 60))m, ahead=0 dirty=0)"
      continue
    fi
    br=$(git -C "$d" symbolic-ref --short -q HEAD || true)
    [ -L "$d/shell/node_modules" ] && rm "$d/shell/node_modules"
    rmlog "$name" "$d" "gc ahead=0 dirty=0, HEAD idle $((age / 60))m, no process in it, nothing modified for 30+ min"
    if git -C "$REPO" worktree remove "$d" 2>&1; then
      echo "$(date '+%F %T') removed $name (idle $((age / 60))m)"
      [ -z "$br" ] || git -C "$REPO" branch -D "$br" >/dev/null 2>&1 || true
    else
      echo "gc: couldn't remove $name (left as is)" >&2
    fi
  done
  # The shared node_modules installs (node-base.sh) no checkout links to any more - after the removals above.
  nb=$(dirname "$0")/node-base.sh; [ -x "$nb" ] || nb=$REPO/tools/agents/node-base.sh
  [ ! -x "$nb" ] || "$nb" gc ${dry:+--dry-run} || echo "gc: node-base gc failed (left as is)" >&2 ;;
*) sed -n '2,22p' "$0"; exit 1 ;;
esac
