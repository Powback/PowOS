#!/usr/bin/env bash
# tools/agents/land.sh "msg" -- <paths> [--task <id> --step "..."] [--ship "note" | --no-ship] [--queue <check args>]
# tools/agents/land.sh -F <file|-> -- <paths> [same options]      the message from a file, or stdin with -
#
# The message is used VERBATIM - this script adds nothing to it. A one-line "msg" therefore makes a one-line commit
# with no body and no trailers, which is where "land.sh dropped my Co-Authored-By" comes from (two agents, 12-30):
# nothing dropped it, nothing ever added it. Write the body and the trailers into the message yourself. -F is there
# because a body does not survive a shell argument comfortably - backticks in `git commit -m` run as commands, and a
# heredoc into `-F -` is the way out:
#     tools/agents/land.sh -F - -- path/one path/two <<EOF
#     subject line
#
#     body...
#     EOF
#
# ONE call that replaces the landing recipe (docs/AGENT-HANDBOOK.md used to spell out commit -> rebase ->
# push -> task set -> ship request -> queue as five+ separate calls, 122 git-sync calls + 73 commit/push in
# 4h measured by tools/agents/efficiency.py). It:
#   1. checks every path is actually changed in THIS worktree (refuses an unchanged path or one outside the
#      repo - never lands something that isn't yours by accident);
#   1d. WARNS (never blocks) when another agent's process is working in this worktree right now
#      (tools/agents/worktree.sh inuse) - a pathspec commit is only as private as the tree it reads from;
#   2. commits those paths ONLY, by pathspec (never -a, never -A: other agents' uncommitted work can be in
#      the same tree - docs/AGENT-HANDBOOK.md, Shared checkouts); then WARNS (never blocks) when origin already
#      got a commit, since this worktree's merge-base, touching the same files AND overlapping line ranges as
#      this landing's own diff - "origin already changed <file> lines X-Y in <sha> <subject>: check you're not
#      duplicating it" (friction f115: two agents fixed the same bug in parallel, found only at rebase);
#   3. fetches origin/main, refuses a package patch number or pkgrel that's a duplicate
#      of what's already there (friction f111: two agents landed pkgs/kwin/0025-*.patch and pkgrel 3.29 at the
#      same time - different filenames, no git conflict, so it merged silently), then rebases ONCE, right
#      before the push - tools/agents/pkg-claim.sh reserves a free one ahead of time so this never fires;
#   4. pushes to origin/main (never --force); on a push race (someone landed meanwhile, or a "cannot lock ref" on the
#      shared .git) it fetches + rebases + pushes again, up to LAND_PUSH_TRIES (5) times, then gives up; the pre-push
#      lints re-run on a retry only when the rebase changed one of the landed files;
#   5. sets the board task's step (python3 lib/ai/agents/powos-agents-cli task set), creating the task first when
#      it isn't on the board (tools/agents/board-task-ensure), skipped with a note if the board isn't reachable -
#      never fails the landing over that; then retires a legacy job-named task this worktree still records (merged
#      into its parent or closed citing the landed commit: tools/agents/board-job-task-close);
#   6. requests a ship automatically for critical paths (shell/, targets/android/, apps/, lib/, tools/app-api/),
#      or if --ship "note" is given; use --no-ship to suppress automatic ship requests.
#   7. queues phone/emulator checks (tools/phone/verify/queue.sh add), if asked: --queue [flags] <board-task> <cmd>
#      [args...], forwarded as separate words; the board task may be left out when --task gives it (or, with
#      neither, it's this worktree's own task - worktree.sh new records it), and a quoted command line is split
#      (checked before anything lands - see "--queue args" below). A task not on the board is created by queue.sh;
#      --queue --title TEXT names it.
# Prints ONE summary line per step it ran. Never touches the shared base worktree (powos-multiplatform; old
# path .claude/worktrees/powos-multiplatform, new $POWOS_RUN_ROOT/powos-multiplatform) directly - this is a
# per-agent worktree tool (tools/agents/worktree.sh new <name>).
#
# Usage:
#   tools/agents/land.sh "shorten the drawer's fade" -- shell/ui/drawer.tsx shell/ui/drawer.css
#   tools/agents/land.sh "fix widget preview crash" -- shell/ui/owl.tsx \
#       --task widget-preview-crash --step "shipped, queued a check" \
#       --queue widget-preview-crash tools/phone/verify/widget-check.sh --round 1
#   tools/agents/land.sh "update docs" -- docs/AGENT-HANDBOOK.md --no-ship
#
#   tools/agents/land.sh --committed [--no-ship]   # land the commits already made here (what tools/agents/land-watch runs)
#
# --committed: no message, no paths - lands this worktree's committed-but-unlanded commits as they are. It never touches
# the working tree or index: the rebase, checks and push run in a throwaway detached worktree of HEAD, so uncommitted
# edits stay exactly where they are (no stash); the paths for the checks and the ship decision are the committed
# diff. The landed HEAD is recorded in the worktree's git dir (powos-landed) so land-watch never lands it twice; a
# clean tree is then rebased onto the new origin tip in place.
# One land per worktree at a time (both modes): a lock in the worktree's git dir (powos-land.lock); a second land exits 4.
#
# Env overrides (tests): LAND_BASE (default main), LAND_AGENTS_CLI, LAND_SHIP,
# LAND_QUEUE, LAND_REMOTE (default origin), LAND_JOB_CLOSE.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd -P)
BASE=${LAND_BASE:-${POWOS_BASE:-main}}
REMOTE=${LAND_REMOTE:-origin}
RUN_ROOT=${POWOS_RUN_ROOT:-$HOME/pw}   # powos-multiplatform's new home (wt-move-rest); old path still matched below
# Resolved the same way `git rev-parse --show-toplevel` resolves $top below (symlink components, e.g. macOS's
# /var -> /private/var) - an unresolved RUN_ROOT would never match a resolved $top.
[ -d "$RUN_ROOT" ] && RUN_ROOT=$(cd "$RUN_ROOT" && pwd -P)

usage() { sed -n '2,47p' "$0" | sed 's/^# \{0,1\}//'; }
[ $# -ge 1 ] || { usage >&2; exit 2; }
case "${1:-}" in -h|--help) usage; exit 0 ;; esac
committed=0
if [ "$1" = --committed ]; then
  committed=1; msg=; shift
elif [ "$1" = -F ]; then
  # The message from a file, or stdin with -: the only way to land a real multi-line message without fighting the
  # shell over backticks and quotes.
  shift
  [ $# -ge 1 ] || { echo "land.sh: -F needs a file, or - for stdin" >&2; exit 2; }
  if [ "$1" = - ]; then msg=$(cat); else
    [ -r "$1" ] || { echo "land.sh: cannot read the message file '$1'" >&2; exit 2; }
    msg=$(cat -- "$1")
  fi
  shift
  [ -n "${msg//[[:space:]]/}" ] || { echo "land.sh: the message is empty" >&2; exit 2; }
  [ "${1:-}" = -- ] || { echo "land.sh: expected -- after -F's file, then the paths" >&2; exit 2; }
  shift
else
  msg=$1; shift
  [ "${1:-}" = -- ] || { echo "land.sh: expected -- after the message, then the paths" >&2; exit 2; }
  shift
fi

paths=()
task_id= step_text= ship_note= ship_set=0 ship_suppress=0 queue_args=() queue_task=
while [ $# -gt 0 ]; do
  case "$1" in
    --task) task_id=${2:?--task needs an id}; shift 2 ;;
    --step) step_text=${2:?--step needs text}; shift 2 ;;
    --ship) ship_note=${2-}; ship_set=1; shift 2 ;;
    --no-ship) ship_suppress=1; shift ;;
    --queue) shift; queue_args=("$@"); set -- ;;
    --) echo "land.sh: unexpected extra --" >&2; exit 2 ;;
    -*) echo "land.sh: unknown flag $1" >&2; exit 2 ;;
    *) paths+=("$1"); shift ;;
  esac
done
if [ $committed = 1 ]; then
  [ ${#paths[@]} -eq 0 ] || { echo "land.sh: --committed lands the committed HEAD - no paths" >&2; exit 2; }
else
  [ ${#paths[@]} -gt 0 ] || { echo "land.sh: no paths given after --" >&2; exit 2; }
fi
# --task alone: the step defaults to "landed <subject>" (12-03: five agents in one night were refused for --task without
# --step and spent a land round on it). --step alone still needs the task it describes.
[ -n "$step_text" ] && [ -z "$task_id" ] && { echo "land.sh: --step needs --task <id>" >&2; exit 2; }
[ -n "$task_id" ] && [ -z "$step_text" ] && step_text="landed: $(printf %s "${msg:-$(git log -1 --format=%s 2>/dev/null)}" | head -1 | cut -c1-80)"

# --queue args -> queue.sh add's own order: [flags] <board-task> <cmd> [args...]. Checked HERE, before anything
# lands, so a bad spec never leaves a landed commit with no check behind it (11-24: two agents got queue.sh's usage
# text back after the push and had to queue by hand). What agents actually write, all mapped onto that order:
#   --queue T cmd a b             as queue.sh wants it - unchanged
#   --task T ... --queue cmd a b  the board task left out (it's --task's): T is put in front of cmd
#   --queue "cmd a b" / T "cmd a b" / "T cmd a b"   one quoted string: split like a shell would (shlex), never eval'd
# The task id is told from a command by queue.sh's own id rule; a word with a / or a .sh/.py ending, `env`, or
# anything on PATH (bash, python3) is a command. No task id anywhere (no --task either) is refused here with the fix, not with queue.sh's usage line.
is_task_word() {
  case "$1" in */*|*.sh|*.py|env) return 1 ;; esac
  [ "$1" = "$task_id" ] && return 0
  command -v -- "$1" >/dev/null 2>&1 && return 1   # bash, python3, true...: a command, not a board id
  [[ $1 =~ ^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$ ]]
}
split_words() {   # split_words <string>: shell-style split, one word per NUL (python3 shlex: quotes honoured, no expansion)
  python3 -c 'import shlex,sys
for w in shlex.split(sys.argv[1]): sys.stdout.write(w + "\0")' "$1"
}
if [ ${#queue_args[@]} -gt 0 ]; then
  qflags=() qrest=() qtask=()
  set -- "${queue_args[@]}"
  # queue.sh add's own flags, before the board task or (as agents also write it) right after it. f568 (12-02):
  # --try-emu wasn't known here, so `--queue --try-emu <task> x.sh` became `<task> --try-emu <task> x.sh` and broke.
  while [ $# -gt 0 ]; do case "$1" in
    --close|--try-emu) qflags+=("$1"); shift ;;
    --name|--title|--screen|--dev|--budget) [ $# -ge 2 ] || { echo "land.sh: --queue $1 needs a value" >&2; exit 2; }; qflags+=("$1" "$2"); shift 2 ;;
    --*) echo "land.sh: --queue $1: not a queue.sh add option (--close --try-emu --dev --name --title --screen --budget)" >&2; exit 2 ;;
    *) if [ ${#qtask[@]} -eq 0 ] && [ $# -ge 2 ] && [[ $2 == --* ]] && is_task_word "$1"; then qtask=("$1"); shift; else break; fi ;;
    esac; done
  set -- ${qtask[@]+"${qtask[@]}"} "$@"
  # One remaining word with whitespace, or <task> + one such word: a quoted command line - split it.
  if [ $# -eq 1 ] && [[ $1 == *[[:space:]]* ]]; then
    qs=$1; set --; while IFS= read -r -d '' w; do set -- "$@" "$w"; done < <(split_words "$qs")
  elif [ $# -eq 2 ] && is_task_word "$1" && [[ $2 == *[[:space:]]* ]] && [ ! -e "$2" ]; then
    qt=$1 qs=$2; set -- "$qt"; while IFS= read -r -d '' w; do set -- "$@" "$w"; done < <(split_words "$qs")
  fi
  [ $# -gt 0 ] || { echo "land.sh: --queue needs a check command" >&2; exit 2; }
  if is_task_word "$1" && { [ $# -ge 2 ] || [ -z "$task_id" ]; }; then
    qrest=("$@")                                  # <task> <cmd> [args...] (or a lone id: refused just below)
  elif [ -n "$task_id" ]; then
    qrest=("$task_id" "$@")                       # board task left out: --task's
  elif wt_task=$(cat "$(git rev-parse --absolute-git-dir 2>/dev/null)/powos-task" 2>/dev/null) && [ -n "$wt_task" ]; then
    qrest=("$wt_task" "$@")                       # neither: this worktree's own task (worktree.sh new wrote it)
  else
    echo "land.sh: --queue needs the board task first: --queue <board-task> $* (or give --task <id>)" >&2; exit 2
  fi
  [ ${#qrest[@]} -ge 2 ] || { echo "land.sh: --queue ${qrest[0]}: no check command after the board task" >&2; exit 2; }
  queue_args=(${qflags[@]+"${qflags[@]}"} "${qrest[@]}"); queue_task=${qrest[0]}
  set --
fi

top=$(git rev-parse --show-toplevel 2>/dev/null) || { echo "land.sh: run it inside a PowOS git worktree" >&2; exit 2; }
case "$top" in */.claude/worktrees/powos-multiplatform|"$RUN_ROOT"/powos-multiplatform) echo "land.sh: refused - that is the shared base worktree, never land from it (tools/agents/worktree.sh new <name>)" >&2; exit 2 ;; esac
# A runner's own checkout (verify-runner, ship-runner, ship-runner-apk): marked by .powos-runner-checkout when the
# runner creates it (friction f57 - an agent launched with its cwd pointed at one of these got reset/overwritten
# under it mid-edit). Only the runner that owns it ever touches it.
[ -f "$top/.powos-runner-checkout" ] && { echo "land.sh: refused - $(cat "$top/.powos-runner-checkout") owns this checkout, never land from it (tools/agents/worktree.sh new <name>)" >&2; exit 2; }
cd "$top"

# 0. One land per worktree at a time - an agent's own land.sh and tools/agents/land-watch's --committed run share this
# lock (in the worktree's git dir, never in its tree). A holder whose pid is gone, or a lock older than 30 min, is dead.
lockd=$(git rev-parse --path-format=absolute --git-path powos-land.lock)
tmpwt=
cleanup() {
  [ -z "$tmpwt" ] || { git -C "$top" worktree remove --force "$tmpwt" >/dev/null 2>&1; rm -rf "$(dirname "$tmpwt")"; }
  rm -rf "$lockd"
}
if ! mkdir "$lockd" 2>/dev/null; then
  lpid=$(cat "$lockd/pid" 2>/dev/null)
  if { [ -n "$lpid" ] && ! kill -0 "$lpid" 2>/dev/null; } || [ -n "$(find "$lockd" -maxdepth 0 -mmin +30 2>/dev/null)" ]; then
    rm -rf "$lockd"; mkdir "$lockd" 2>/dev/null || { echo "land.sh: another land is running in this worktree" >&2; exit 4; }
  else
    echo "land.sh: another land is running in this worktree (pid ${lpid:-?}) - not starting a second" >&2; exit 4
  fi
fi
echo $$ > "$lockd/pid"
trap cleanup EXIT
trap 'exit 130' INT TERM HUP

# 0b. --committed: what is committed here and not on origin yet (patch-id: git cherry), minus what an earlier
# --committed already landed (powos-landed: its rebased copy can differ in patch-id when origin moved the context).
# Everything after this runs in a throwaway detached worktree of HEAD: this tree's uncommitted edits are never read,
# stashed or touched.
markf=$(git rev-parse --path-format=absolute --git-path powos-landed)
if [ $committed = 1 ]; then
  git fetch -q "$REMOTE" "$BASE" || { echo "land.sh: fetch failed" >&2; exit 3; }
  orig=$(git rev-parse HEAD)
  landed=$(cat "$markf" 2>/dev/null || true)
  [ -n "$landed" ] && git merge-base --is-ancestor "$landed" HEAD 2>/dev/null || landed=
  unl=()
  while read -r c; do
    [ -n "$c" ] || continue
    [ -n "$landed" ] && git merge-base --is-ancestor "$c" "$landed" && continue
    unl+=("$c")
  done < <(git cherry "$REMOTE/$BASE" HEAD 2>/dev/null | sed -n 's/^+ //p')
  [ ${#unl[@]} -gt 0 ] || { echo "land: nothing unlanded here"; exit 0; }
  while IFS= read -r p; do [ -n "$p" ] && paths+=("$p"); done < <(for c in "${unl[@]}"; do git diff-tree --no-commit-id --name-only -r "$c"; done | sort -u)
  sha=$(git rev-parse --short HEAD)
  # Under $HOME, not $TMPDIR: the pre-push lint runs in a container that only sees the home mount (/var/folders isn't).
  mkdir -p "${LAND_TMP_ROOT:-$HOME/.cache/powos-land}"
  tmpwt=$(mktemp -d "${LAND_TMP_ROOT:-$HOME/.cache/powos-land}/$(basename "$top").XXXXXX")/wt
  git worktree add -q --detach "$tmpwt" HEAD || { echo "land.sh: couldn't make the detached landing copy" >&2; exit 3; }
  # The copy is a fresh worktree, so it has no shell/node_modules - and the pre-push tsc never skips, so every
  # --committed landing of a shell change was refused with "no shell/node_modules" (12-30, land-watch's own mode).
  [ -x "$top/tools/agents/node-base.sh" ] && "$top/tools/agents/node-base.sh" link "$tmpwt" >/dev/null 2>&1
  cd "$tmpwt" || exit 3
  echo "land: --committed: ${#unl[@]} unlanded commit(s) up to $sha, ${#paths[@]} path(s) - landing from a detached copy, this tree untouched"
fi

# 1. every path is a real, relative, in-repo change - never an untouched file, never one that escapes the repo.
# --ignored=matching also catches a new file under the gitignored .claude/ (skills, hooks: AGENT-HANDBOOK.md,
# Rules) that plain --porcelain would hide and this script would then wrongly refuse as "not yours".
[ $committed = 1 ] || for p in "${paths[@]}"; do
  case "$p" in /*|../*|*/../*) echo "land.sh: refused - '$p' isn't a repo-relative path" >&2; exit 2 ;; esac
  # Several paths in ONE word: zsh doesn't word-split an unquoted $VAR, so `land.sh msg -- $FILES` arrives as one
  # path (f261, f266) - say that instead of the misleading "no uncommitted change".
  case "$p" in *" "*) [ -e "$p" ] || { echo "land.sh: refused - '$p' looks like several paths in one argument (zsh doesn't split \$VAR): pass each path as its own word, e.g. \`git diff --name-only | xargs tools/agents/land.sh \"msg\" --\`" >&2; exit 2; } ;; esac
  [ -n "$(git status --porcelain --ignored=matching -- "$p" 2>/dev/null)" ] || {
    echo "land.sh: refused - '$p' has no uncommitted change in this worktree (not yours to land)" >&2; exit 3; }
done
[ $committed = 1 ] || echo "land: ${#paths[@]} path(s) are this worktree's own changes"

# 1b. A schema change lands atomically (2026-10-30: powos-agents' work.try_line went out before the shell's bindings had
# it - home's board subscription stopped decoding): a vendored app's module (apps/<app>/module, shell/vendor/VERSIONS
# "generated") lands only with shell/vendor/<db>.js exactly as that module builds it (apps/vendor.sh --check), in
# this same commit. The ship service checks the same again before it publishes.
if [ -x apps/vendor.sh ] && [ -f shell/vendor/VERSIONS ]; then
  while read -r vdb vapp; do
    [ -n "$vapp" ] || continue
    vmod= vbind=
    for p in "${paths[@]}"; do case "$p" in apps/$vapp/module|apps/$vapp/module/*|apps/$vapp) vmod=1 ;; shell/vendor/$vdb.js|shell/vendor|shell) vbind=1 ;; esac; done
    if [ $committed = 1 ]; then vchg=$(git diff --name-only "$REMOTE/$BASE"...HEAD -- "apps/$vapp/module" 2>/dev/null | grep -v 'Cargo.lock$')
    else vchg=$(git status --porcelain -- "apps/$vapp/module" 2>/dev/null | grep -v 'Cargo.lock$'); fi
    [ -n "$vmod" ] && [ -n "$vchg" ] || continue
    if [ -z "$vbind" ] && [ -n "$(git status --porcelain -- "shell/vendor/$vdb.js")" ]; then
      echo "land.sh: refused - apps/$vapp/module and its regenerated shell/vendor/$vdb.js land together: add shell/vendor/$vdb.js to this landing" >&2; exit 3; fi
    echo "land: apps/$vapp/module changed - checking shell/vendor/$vdb.js is what it builds (apps/vendor.sh --check $vapp)"
    apps/vendor.sh --check "$vapp" >&2 || { echo "land.sh: refused - run apps/vendor.sh $vapp, then land the module and shell/vendor/$vdb.js together" >&2; exit 3; }
  done < <(sed -n 's|^\([a-z0-9-]*\)\.js  *generated  *apps/\([a-z0-9-]*\):.*|\1 \2|p' shell/vendor/VERSIONS)
fi

# 1c. HACK markers (CI's test-hack-registry): a landed file's marker count must equal its rows in docs/REMOTE-POWOS.md
# §4, else refuse and print the rows to add (11-01: four files reached master with markers and no rows). File-scoped,
# the test's own matcher (--files).
if [ -f test/tier1/test-hack-registry.sh ]; then
  hkpaths=(); for p in "${paths[@]}"; do [ -e "$p" ] || continue; hkpaths+=("$p"); done   # a deletion has no markers
  if [ ${#hkpaths[@]} -gt 0 ] && ! hk=$(perl -e 'alarm 30; exec @ARGV' bash test/tier1/test-hack-registry.sh --files "${hkpaths[@]}" 2>&1); then
    printf '%s\n' "$hk" >&2
    echo "land.sh: refused - HACK markers without registry rows: fill in the rows above in docs/REMOTE-POWOS.md §4 and add it to this landing" >&2
    exit 3
  fi
fi

# 1d. Warn (never block) when SOMEBODY ELSE is working in this worktree right now. An agent inherits its parent's
# working directory, so on 12-30 several agents ran in one tree at once: five edited sources/powos-shell/src/bridge.cpp
# together, and one landing swept a second agent's half-finished docs/DESKTOP-SHELL.md lines into its own commit
# (b13d24e6) - a pathspec commit is only as private as the tree it reads from. worktree.sh inuse answers from running
# processes alone (the caller's own process tree never counts); an orphaned background job of your own can still show
# up, which is why the line names the command and this never blocks.
# $here, not a cwd-relative path: land.sh lands from the worktree, whose root is $top, but tools/ is where THIS
# script lives - test-land.sh's fake repos have no tools/ at all and the check silently did nothing.
if [ -x "$here/worktree.sh" ]; then
  if iu=$("$here/worktree.sh" inuse "$top" 2>/dev/null); then
    echo "land: $iu - check the paths below are yours before this commits (another agent in one tree is how 12-30's b13d24e6 swept a second agent's lines in)" >&2
  fi
fi

# 2. commit by pathspec only. -f: a path under the gitignored .claude/ that's meant to be tracked (settings.json,
# hooks, skills) needs it once to enter the index; already-tracked paths are unaffected either way.
# A deletion already staged by `git rm` (gone from both disk and the index) is skipped here - `git add` would fail with
# "pathspec did not match" (12-01, many agents) - and the path-limited commit below records it all the same; a plain
# rm (still in the index) is staged as a deletion by git add.
if [ $committed = 0 ]; then
  addpaths=()
  for p in "${paths[@]}"; do
    { [ -e "$p" ] || [ -L "$p" ] || [ -n "$(git ls-files -- "$p" 2>/dev/null | head -1)" ]; } && addpaths+=("$p")
  done
  [ ${#addpaths[@]} -eq 0 ] || git add -f -- "${addpaths[@]}" || { echo "land.sh: git add failed" >&2; exit 3; }
  # Commit from a private index = HEAD + the real index's entries for these paths only. `git commit -- <paths>`
  # rebuilt those entries from disk, and under core.fileMode=false (the shared checkout) that dropped a staged
  # `git update-index --chmod=+x`: 12-14 lib/udev/powos-system-fs landed 100644 and udev could not run it.
  # Other agents' staged entries stay out, as before; a path gone from the real index is recorded as deleted.
  pidx=$(mktemp); rm -f "$pidx"
  GIT_INDEX_FILE="$pidx" git read-tree HEAD &&
    GIT_INDEX_FILE="$pidx" git rm -r -q --cached --ignore-unmatch -- "${paths[@]}" >/dev/null &&
    git ls-files -s -- "${paths[@]}" | sed 's/^\([0-7]*\) \([0-9a-f]*\) [0-3]\t/\1 \2\t/' | GIT_INDEX_FILE="$pidx" git update-index --index-info ||
    { rm -f "$pidx"; echo "land.sh: building the commit index failed" >&2; exit 3; }
  if GIT_INDEX_FILE="$pidx" git diff --cached --quiet HEAD; then
    rm -f "$pidx"; echo "land.sh: nothing to commit for those paths (already committed?)" >&2; exit 3
  fi
  GIT_INDEX_FILE="$pidx" git commit -q -m "$msg" || { rm -f "$pidx"; echo "land.sh: git commit failed" >&2; exit 3; }
  rm -f "$pidx"
  sha=$(git rev-parse --short HEAD)
  echo "land: committed $sha \"${msg%%$'\n'*}\" (${#paths[@]} path(s))"
fi
# 2.1. Report-only (11-01 f391): a vendored module this branch changed is published on the phone before its shell goes
# live (the ship service's MODULE FIRST rule) - said here so the agent knows its shell waits for that publish.
[ -x tools/phone/module-first-check.sh ] && perl -e 'alarm 30; exec @ARGV' tools/phone/module-first-check.sh HEAD 2>/dev/null | sed 's/^/land: /'

# 2.5. Warn (never block - friction f115: two agents fixed the same bug in parallel, found only at rebase) when
# origin picked up a commit, since this worktree's merge-base with it, that touches the same files AND overlapping
# line ranges as this landing's own diff. "Overlapping" is new-side (+) line ranges from `git diff -U0`, which
# catches two agents converging on the identical fix (no textual rebase conflict at all) as well as a real one.
hunk_ranges() {   # hunk_ranges REFA REFB -- PATH...: "file:start-end" per added/changed hunk, new-side line numbers
  local a=$1 b=$2; shift 2
  local f=
  git diff -U0 "$a" "$b" -- "$@" 2>/dev/null | while IFS= read -r line; do
    case "$line" in
      '+++ '*) f=${line#+++ b/} ;;
      '@@ '*)
        plus=$(printf '%s' "$line" | sed -n 's/^@@ -[0-9,]* +\([0-9][0-9]*\)\(,[0-9]*\)\{0,1\} @@.*/\1\2/p')
        [ -n "$plus" ] || continue
        start=${plus%%,*}
        if [ "$plus" = "$start" ]; then cnt=1; else cnt=${plus#*,}; fi
        [ "$cnt" -gt 0 ] || continue   # a pure deletion adds nothing on the new side
        printf '%s:%s-%s\n' "$f" "$start" "$((start + cnt - 1))"
        ;;
    esac
  done
}
range_overlap() {   # range_overlap file:s1-e1 file:s2-e2 -> 0 iff same file and the ranges overlap
  local f1=${1%%:*} r1=${1#*:} f2=${2%%:*} r2=${2#*:}
  [ "$f1" = "$f2" ] || return 1
  local s1=${r1%-*} e1=${r1#*-} s2=${r2%-*} e2=${r2#*-}
  [ "$s1" -le "$e2" ] && [ "$s2" -le "$e1" ]
}
warn_overlap() {
  git fetch -q "$REMOTE" "$BASE" >/dev/null 2>&1 || return 0
  local mb; mb=$(git merge-base HEAD "$REMOTE/$BASE" 2>/dev/null) || return 0
  [ -n "$mb" ] || return 0
  local ours; ours=$(hunk_ranges "$mb" HEAD -- "${paths[@]}")
  [ -n "$ours" ] || return 0
  local c subj theirs o r
  for c in $(git rev-list --reverse "$mb..$REMOTE/$BASE" -- "${paths[@]}" 2>/dev/null); do
    theirs=$(hunk_ranges "$c~1" "$c" -- "${paths[@]}")
    [ -n "$theirs" ] || continue
    subj=$(git log -1 --format=%s "$c" 2>/dev/null)
    while IFS= read -r o; do
      [ -n "$o" ] || continue
      while IFS= read -r r; do
        [ -n "$r" ] || continue
        range_overlap "$o" "$r" || continue
        echo "land: origin already changed ${r%%:*} lines ${r#*:} in ${c:0:9} $subj: check you're not duplicating it"
      done <<< "$theirs"
    done <<< "$ours"
  done
}
warn_overlap

# Package patch number / pkgrel collision (friction f111): a NEW patch file whose NNNN prefix origin/$BASE
# already has under a DIFFERENT name (same number, different patch - no git conflict, since they're different
# filenames), or a PKGBUILD whose pkgrel doesn't come out strictly ahead of origin's. Checked against whatever
# $REMOTE/$BASE is at the moment of the fetch inside try_land, so a late check (right before each push attempt,
# including the retry) catches a collision that landed between this worktree's last fetch and now.
check_pkg_dupes() {
  local f dir num existing newrel oldrel
  for f in "${paths[@]}"; do
    case "$f" in
    */pkgs/*/[0-9][0-9][0-9][0-9]-*.patch)
      dir=$(dirname "$f"); num=$(basename "$f" | cut -c1-4)
      existing=$(git ls-tree -r --name-only "$REMOTE/$BASE" -- "$dir" 2>/dev/null | grep -E "^${dir}/${num}-" || true)
      if [ -n "$existing" ] && [ "$existing" != "$f" ]; then
        echo "land.sh: refused - $dir already has patch $num on $REMOTE/$BASE as $(basename "$existing") (you have $(basename "$f")) - reserve a free number: tools/agents/pkg-claim.sh reserve-patch $dir" >&2
        return 1
      fi ;;
    */pkgs/*/PKGBUILD)
      [ -f "$f" ] || continue   # deleted
      dir=$(dirname "$f")
      newrel=$(sed -n 's/^pkgrel=//p' "$f" | head -1)
      oldrel=$(git show "$REMOTE/$BASE:$f" 2>/dev/null | sed -n 's/^pkgrel=//p' | head -1)
      [ -n "$newrel" ] && [ -n "$oldrel" ] || continue
      if [ "$(printf '%s\n%s\n' "$newrel" "$oldrel" | sort -V | tail -1)" != "$newrel" ] || [ "$newrel" = "$oldrel" ]; then
        echo "land.sh: refused - $f's pkgrel=$newrel doesn't clear $REMOTE/$BASE's pkgrel=$oldrel - reserve a free one: tools/agents/pkg-claim.sh reserve-pkgrel $dir" >&2
        return 1
      fi ;;
    esac
  done
  return 0
}

# 3+4. fetch, check for a package number/pkgrel collision, rebase, push - retried on a race (someone else
# landed between fetch and push).
# fetch_base: fetch $REMOTE/$BASE, retried on a lock race - every worktree shares one .git, so two agents' fetches
# (or a fetch and a push updating the tracking ref) collide on refs/remotes/$REMOTE/$BASE ("cannot lock ref", 12-09).
fetch_base() {
  local i err
  for i in 1 2 3 4; do
    err=$(git fetch -q "$REMOTE" "$BASE" 2>&1) && return 0
    case "$err" in *"cannot lock ref"*|*"unable to update local ref"*|*"Unable to create"*".lock"*) sleep $((i + RANDOM % 3)) ;; *) break ;; esac
  done
  printf '%s\n' "$err" | sed 's/^/  git: /' | tail -3 >&2
  return 1
}
try_land() {
  fetch_base || { echo "land.sh: fetch failed" >&2; return 1; }
  check_pkg_dupes || return 3
  local mb
  mb=$(git merge-base HEAD "$REMOTE/$BASE" 2>/dev/null)
  if ! git rebase -q "$REMOTE/$BASE" >/tmp/land-rebase.$$ 2>&1; then
    report_conflict "$mb"
    git rebase --abort >/dev/null 2>&1
    sed 's/^/  git: /' /tmp/land-rebase.$$ | tail -5 >&2; rm -f /tmp/land-rebase.$$
    return 2
  fi
  rm -f /tmp/land-rebase.$$
  # A union-merged shell test (.gitattributes merge=union) that no longer parses is refused, never pushed - union keeps
  # both sides of an overlapping edit, which in code can mean a broken line rather than two appended cases.
  local f bad=
  for f in $(git diff --name-only "$REMOTE/$BASE" HEAD -- 2>/dev/null); do
    case "$f" in *.sh) ;; *) continue ;; esac
    [ -f "$f" ] && [ "$(git check-attr merge -- "$f" | sed 's/.*: //')" = union ] || continue
    bash -n "$f" 2>/dev/null || { bad=1; echo "land.sh: $f was union-merged with $REMOTE/$BASE and no longer parses (bash -n) - fix: git rebase $REMOTE/$BASE, edit $f so both sides' cases are whole, commit, land again" >&2; }
  done
  [ -z "$bad" ] || return 2   # nothing pushed: the rebased commit stays local for the fix
  # The pre-push hook (tools/git-hooks/pre-push) lints this landing's files. On a retry it skips them by itself when
  # the rebase left every one of them byte-identical to what it already passed (its powos-prepush-ok record), and
  # re-runs them when an incoming commit touched one. A lint refusal is final (return 4): a retry can't fix it.
  local err
  err=$(git push -q "$REMOTE" "HEAD:$BASE" 2>&1) && { [ -z "$err" ] || printf '%s\n' "$err" >&2; return 0; }
  printf '%s\n' "$err" >&2
  case "$err" in *"pre-push: refused"*) return 4 ;; esac
  # The push may have landed and only the local tracking ref's update lost a lock race: then origin has HEAD.
  fetch_base && git merge-base --is-ancestor HEAD "$REMOTE/$BASE" 2>/dev/null && return 0
  return 1
}
# report_conflict <merge-base>: during a stopped rebase - each conflicted file, the origin commits that changed it, the
# first conflict hunk and the one-line resolution (12-01: agents had only git's raw "could not apply" to go on).
report_conflict() {
  local mb=$1 f n
  local files; files=$(git diff --name-only --diff-filter=U 2>/dev/null)
  echo "land.sh: rebase onto $REMOTE/$BASE conflicts - nothing pushed, your commit is still local ($sha)" >&2
  for f in $files; do
    echo "land.sh: conflict in $f - origin changed it in:" >&2
    git log --format='    %h %s' "${mb:+$mb..}$REMOTE/$BASE" -- "$f" 2>/dev/null | head -5 | cut -c1-160 >&2
    n=$(grep -c '^<<<<<<<' "$f" 2>/dev/null); echo "  ${n:-0} conflict hunk(s); the first:" >&2
    awk '/^<<<<<<</{on=1} on{print "    " $0; c++} /^>>>>>>>/{exit} c>=30{print "    ..."; exit}' "$f" 2>/dev/null >&2
  done
  [ -n "$files" ] || return 0
  echo "land.sh: resolve: cd $top && git fetch $REMOTE && git rebase $REMOTE/$BASE, edit $(echo $files) (keep both sides' intent), git add $(echo $files) && git rebase --continue, then tools/agents/land.sh --committed" >&2
  echo "land.sh: an append-only doc or test case list that keeps conflicting belongs in .gitattributes as merge=union" >&2
}
# A push race (main moved between the fetch and the push: "non-fast-forward", "cannot lock ref" - agents land
# concurrently) is retried: fetch, rebase onto the fresh tip, push again, up to LAND_PUSH_TRIES (5) times with a short
# growing, jittered pause so racing agents don't collide in lockstep. Never --force. A conflict (2), a duplicate
# package number (3) or a lint refusal (4) is final.
tries=${LAND_PUSH_TRIES:-5}; n=1
while :; do
  try_land; rc=$?
  [ $rc -eq 0 ] && break
  [ $rc -eq 2 ] || [ $rc -eq 3 ] && exit 3
  [ $rc -eq 4 ] && { echo "land.sh: refused by the pre-push lint (above) - fix it, commit, then tools/agents/land.sh --committed (commit is still local: $sha)" >&2; exit 3; }
  [ $n -ge "$tries" ] && { echo "land.sh: push failed $n times - not retrying again (commit is still local: $sha)" >&2; exit 3; }
  echo "land: push raced (try $n/$tries) - fetching and rebasing onto the new $REMOTE/$BASE"
  n=$((n + 1)); [ "${LAND_RETRY_PAUSE:-1}" = 0 ] || sleep $((n - 1 + RANDOM % 3))
done
if [ $n -eq 1 ]; then echo "land: rebased onto $REMOTE/$BASE and pushed to $BASE"
else echo "land: rebased onto $REMOTE/$BASE and pushed to $BASE (after $((n - 1)) retr$([ $n -eq 2 ] && echo y || echo ies))"; fi

# After the push succeeds, capture and print the final SHA (after rebase) and subject
final_sha=$(git rev-parse --short HEAD)
final_subj=$(git log -1 --format=%s)
echo "land: pushed $final_sha $final_subj"
# --committed: remember what landed (land-watch never lands it twice), leave the copy, and bring a CLEAN tree (no
# tracked changes, HEAD not moved meanwhile) onto the new tip; a dirty one keeps its branch - the next land rebases it.
if [ $committed = 1 ]; then
  echo "$orig" > "$markf"
  cd "$top" || exit 3
  if [ "$(git rev-parse HEAD)" = "$orig" ] && [ -z "$(git status --porcelain --untracked-files=no 2>/dev/null)" ]; then
    git rebase -q "$REMOTE/$BASE" >/dev/null 2>&1 && echo "land: this clean worktree rebased onto the landed tip" || git rebase --abort >/dev/null 2>&1
  else
    echo "land: uncommitted changes left as they are (the branch is rebased by your next land)"
  fi
fi

# Auto-request ship for critical paths (shell/, targets/android/, apps/, lib/, tools/app-api/)
# unless --no-ship is given or --ship was already explicitly set.
if [ "$ship_set" = 0 ] && [ "$ship_suppress" = 0 ]; then
  needs_ship=0
  for p in "${paths[@]}"; do
    case "$p" in
      shell/*|targets/android/*|apps/*|lib/*|tools/app-api/*) needs_ship=1; break ;;
    esac
  done
  if [ $needs_ship -eq 1 ]; then
    ship_note="$final_subj"
    ship_set=1
  fi
fi

# 4.5. warn about untracked files left in the worktree (excluding gitignored and symlinks)
untracked=()
[ $committed = 1 ] ||
while IFS= read -r f; do
  [ -z "$f" ] && continue
  # Skip gitignored files
  if git check-ignore -q "$f" 2>/dev/null; then continue; fi
  # Skip symlinks (e.g., shell/node_modules)
  [ -L "$f" ] && continue
  untracked+=("$f")
done < <(git status --porcelain | grep '^??' | sed 's/^?? //')
if [ ${#untracked[@]} -gt 0 ]; then
  echo "land: ${#untracked[@]} untracked file(s) left: ${untracked[*]} - commit them (tests belong in test/tier1/test-*.sh) or delete them"
fi

# 5. board task step - never fails the landing; the board can be unreachable.
if [ -n "$task_id" ]; then
  cli=${LAND_AGENTS_CLI:-"$top/lib/ai/agents/powos-agents-cli"}
  # 12-01: a --task nobody added yet is created first (tools/agents/board-task-ensure), then its step set - the
  # agent's land no longer loses its step (and --queue its check) over a task id that wasn't on the board.
  ens=${LAND_TASK_ENSURE:-"$top/tools/agents/board-task-ensure"}
  if out=$("$cli" task set "$task_id" --step "$step_text" 2>&1) ||
     { grep -qi "no task" <<<"$out" && [ -x "$ens" ] && BOARD_CLI="$cli" "$ens" "$task_id" --note "created by land.sh" >/dev/null &&
       out=$("$cli" task set "$task_id" --step "$step_text" 2>&1); }; then
    echo "land: board task $task_id step set: \"$step_text\""
  else
    echo "land: board unreachable, skipped task step (reason: $(echo "$out" | tail -1))"
  fi
fi

# 5b. a legacy job-named board task (worktree.sh new made one per agent job until 12-09; nothing closed it) is merged
# into its parent or closed citing this commit - tools/agents/board-job-task-close (the CLI's merge/done; never by
# clearing its plan). Kept when this land's --queue check is on it (that check decides). Never fails the landing.
echo "$final_sha" > "$(git -C "$top" rev-parse --path-format=absolute --git-path powos-landed-sha)" 2>/dev/null || true
jc=${LAND_JOB_CLOSE:-"$top/tools/agents/board-job-task-close"}
if [ -x "$jc" ]; then
  BOARD_CLI=${LAND_AGENTS_CLI:-"$top/lib/ai/agents/powos-agents-cli"} "$jc" "$top" "$final_sha" ${queue_task:+--keep "$queue_task"} | sed 's/^/land: /'
fi

# 6. ship request.
if [ "$ship_set" = 1 ]; then
  ship=${LAND_SHIP:-"$top/tools/phone/ship.sh"}
  if [ -n "$ship_note" ]; then shipargs=(--note "$ship_note"); else shipargs=(--silent); fi
  if out=$(bash "$ship" request "${shipargs[@]}" 2>&1); then
    echo "land: ship requested: ${ship_note:-(silent)}"
  else
    echo "land: ship request FAILED: $(echo "$out" | tail -1)" >&2
  fi
fi

# 7. queue phone/emulator checks - args forwarded as separate words.
if [ ${#queue_args[@]} -gt 0 ]; then
  queue=${LAND_QUEUE:-"$top/tools/phone/verify/queue.sh"}
  if out=$(bash "$queue" add "${queue_args[@]}" 2>&1); then
    echo "land: queued check: ${queue_args[*]}"
  else
    echo "land: queue FAILED: bash $queue add ${queue_args[*]}" >&2
    echo "$out" | tail -5 | sed 's/^/  /' >&2
  fi
fi
exit 0
