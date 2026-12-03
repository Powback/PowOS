# shellcheck shell=bash
# tools/phone/verify/queue-emu.sh (sourced by `queue.sh run-emu`): the emulator lane's runner. Jobs queued with
# `queue.sh add --dev emu ...` ($Q/emu/*.job) run at once, one after another, against the emulator (tools/emu/emu.sh,
# POWOS_DEVICE=emu): no free phone window, no verify lock (nobody uses the emulator), no status pill. Before them the
# emulator is started from its snapshot and runs the APK of origin's tip - a job whose commit that build lacks gets the
# newer build first (the lane's ship wait). Same budget kill, same PASS / FAIL / INVALID rules and logs
# ($Q/done/<job>.log) as the phone's runner; each result goes onto the board task (the board lives on the phone: when it
# can't be reached, the result waits in $Q/emu/pending/ and is sent with the next one). One runner (its lock
# $Q/emu/runner.lock), in its own checkout ($POWOS_RUN_ROOT/emu-runner, at origin's tip), from a private copy.
# Warm lane (12-03): an emulator already running with every waiting job's commit isn't started again (warm_skip), and
# the runner stays EMU_IDLE_GRACE_S (default 20 min) after the queue drains, so back-to-back checks pay ~0 s setup.
[ -n "$REPO" ] || { echo "queue.sh run-emu: not in a PowOS checkout"; exit 2; }
mkdir -p "$E/pending" "$Q/done"
ls "$E"/*.job >/dev/null 2>&1 || exit 0
L=$E/runner.lock
if [ "$(cat "$L/pid" 2>/dev/null)" != $$ ]; then
  if ! mkdir "$L" 2>/dev/null; then
    alive_runner "$(cat "$L/pid" 2>/dev/null)" && { echo "$(date +%T) emu runner already running"; exit 0; }
    rm -rf "$L"; mkdir "$L" 2>/dev/null || exit 0
  fi
  echo $$ > "$L/pid"
fi
# Failed checkout/copy setup must not strand the lane lock either.
trap 'rm -rf "${QUEUE_COPY:-}" "$L"' EXIT
# A private copy (bash reads a script as it runs; checkouts get pulled into) from the lane's checkout at origin's tip.
if [ -z "${QUEUE_COPY:-}" ]; then
  cd "$HOME" || exit 1
  src=$here
  if [ -z "${QUEUE_NO_TREE:-}" ]; then verify_tree "$ET" || exit 1; src=$ET/tools/phone/verify; fi
  c=$(mktemp -d "${TMPDIR:-/tmp}/powos-queue-emu.XXXXXX") && cp "$src/queue.sh" "$src/queue-emu.sh" "$c/" || exit 1
  QUEUE_COPY=$c QUEUE_HERE=$src exec bash "$c/queue.sh" run-emu
fi
trap 'emu_lock_release; rm -rf "$QUEUE_COPY" "$L"' EXIT
trap 'for c in $(pgrep -P $$); do killtree $c; done; exit 143' TERM
ER=$(cd "$here/../../.." && pwd -P)   # the checkout the jobs run in (the lane's, or this one under QUEUE_NO_TREE)
emu() { "$ER/tools/emu/emu.sh" "$@" >> "$E/runner.log" 2>&1; }
# runner_note: $E/runner.log (adb/emu.sh's own output, Android's own stack traces) is the ONLY place an
# INVALID/SKIP's real cause lives - nothing in emu.sh's own usage text points to it (f128, f148). Every INVALID/SKIP
# result line now carries its path plus its last 3 error-ish lines inline, instead of an agent reading it by hand.
runner_note() { local t
  t=$(tail -c 8000 "$E/runner.log" 2>/dev/null | grep -iE 'error|exception|fatal|fail' | tail -3)
  [ -n "$t" ] || t=$(tail -3 "$E/runner.log" 2>/dev/null)
  printf '%s (%s)' "$E/runner.log" "$(printf '%s' "$t" | tr '\n' ';' | sed 's/;$//; s/^; *//')"; }
emu_commit() { POWOS_DEVICE=emu "$phone/adb.sh" shell cat /data/local/tmp/powos-emu-commit 2>/dev/null | tr -d '\r'; }
# emu_lock_acquire: hold the emulator lock for the entire job run (prevents other agents from interfering).
emu_lock_acquire() {
  local label=${1:-queue-emu.sh}
  local lock="${XDG_CACHE_HOME:-$HOME/.cache}/powos-emu.lock"
  mkdir -p "$(dirname "$lock")"
  for i in $(seq 240); do   # 4 min max
    if mkdir "$lock" 2>/dev/null; then echo $$ > "$lock/pid"; echo "$label" > "$lock/label"; return 0; fi
    # Dead holder's lock is reclaimed. pid 1 (launchd) or junk is never a holder: test-emu-lock.sh left
    # "1 dead-holder" in the real ~/.cache (found 11-10, from 11-08), and as root (a container) pid 1 passes kill -0.
    local p; p=$(cat "$lock/pid" 2>/dev/null) || p=""
    if ! [ "$p" -gt 1 ] 2>/dev/null || ! kill -0 "$p" 2>/dev/null; then rm -rf "$lock" 2>/dev/null; continue; fi
    sleep 1
  done
  return 1
}
emu_lock_release() {
  local lock="${XDG_CACHE_HOME:-$HOME/.cache}/powos-emu.lock"
  # A timeout never owned this lock: leave the live emulator owner's lock alone.
  [ "$(cat "$lock/pid" 2>/dev/null)" != "$$" ] || rm -rf "$lock" 2>/dev/null
}
export LOCK_HELD=1  # signal to emu.sh and job checks that we hold the lock
# warm_skip <ec> <need...>: 0 when the running emulator (its commit <ec>, from `emu.sh warm`) already has every waiting
# job's commit - then `emu start` is skipped: on a running emulator it still cost ~92 s (root, SELinux, the tip as a
# shell layer, grants, home's page) for a /bin/echo job (12-03 06:53, job 20261203-065307-84422). A need this checkout
# doesn't know (an unpushed commit) counts as had, as in the ship wait below; an unknown <ec> never skips.
warm_skip() { local ec=$1 n; shift
  if [ -z "$ec" ] || ! git -C "$ER" cat-file -e "$ec^{commit}" 2>/dev/null; then return 1; fi
  for n in "$@"; do
    if [ -z "$n" ] || ! git -C "$ER" cat-file -e "$n^{commit}" 2>/dev/null; then continue; fi
    git -C "$ER" merge-base --is-ancestor "$n" "$ec" 2>/dev/null || return 1
  done
}
# job_needs: every waiting job's need= (one per line).
job_needs() { local j
  for j in "$E"/*.job; do [ -f "$j" ] || continue; sed -n 's/^need=//p' "$j" | head -1; done
}
# idle_wait: after the queue drains the runner stays for EMU_IDLE_GRACE_S (default 1200 = 20 min) with the emulator up,
# polling for a new job every 2 s, so back-to-back agent checks skip the runner's setup and the emulator's start. The
# emulator lock is released meanwhile (emu.sh reset/install/update by hand aren't blocked). 0 = a job came, 1 = idle.
idle_wait() { local t0; t0=$(date +%s)
  while [ $(( $(date +%s) - t0 )) -lt "${EMU_IDLE_GRACE_S:-1200}" ]; do
    ls "$E"/*.job >/dev/null 2>&1 && return 0; sleep 2; done
  ls "$E"/*.job >/dev/null 2>&1
}
# flush: the results the board hasn't taken yet, oldest first (the phone may be off the VPN).
flush() { local f
  for f in "$E"/pending/*.sh; do [ -f "$f" ] || continue
    perl -e 'alarm shift; exec @ARGV' 30 "$phone/user.sh" "$f" >/dev/null 2>&1 && rm -f "$f" || { echo "$(date +%T) board not reachable - $(ls "$E"/pending/*.sh | wc -l | tr -d ' ') results wait"; return 0; }
  done; }
# result <job> <n> <r> <line> <shipped>: the result for the board (pending until it's taken).
result() { local s st=${3%% *}
  s=$(printf 'powos agents check set %q %q %q --name %q --line %q --need %q --shipped %s >/dev/null 2>&1 || true\n' \
      "$task" "$2" "$st" "emu:${name:-$task}" "$(printf %s "$4" | cut -c1-280)" "$need" "$5"
    if [ "$st" = SKIP ] || [ "$st" = INVALID ]; then
      printf 'powos friction add --area verify --kind flaky-check %q --repro %q --evidence %q --by verify-queue >/dev/null 2>&1 || true\n' \
        "emulator check ${name:-$task} was $st: $(printf %s "$4" | cut -c1-100)" "tools/phone/verify/queue.sh add --dev emu $task $(printf %s "${cmd[*]}" | cut -c1-200)" "~/.cache/powos-verify-queue/done/$2.log"; fi
    printf 'powos agents task set %q --step %q >/dev/null 2>&1 || true\n' "$task" "emulator $3: $(printf %s "$4" | cut -c1-160) (log ~/.cache/powos-verify-queue/done/$2.log)"
    [ "$st" = PASS ] && [ "$close" = 1 ] && printf 'powos agents task done %q >/dev/null 2>&1 || true\n' "$task")
  printf '%s\n' "$s" > "$E/pending/$2.sh"; }
flush
# Acquire the emulator lock once for the entire job run (prevents install/reset/remove/stop interference).
if ! emu_lock_acquire "queue-emu.sh"; then
  echo "$(date +%T) could not acquire emulator lock - aborting"; exit 1
fi
# Keep the combined EXIT cleanup above: both locks and the private copy belong to this runner.
while :; do
while ls "$E"/*.job >/dev/null 2>&1; do
  verify_tree "$ET" >/dev/null 2>&1 || true
  # Warm: running, booted, Android answering, and every waiting job's commit in its build - no start at all.
  wc_=$("$ER/tools/emu/emu.sh" warm 2>>"$E/runner.log")
  # shellcheck disable=SC2046  # job_needs: one commit hash per line
  if warm_skip "$wc_" $(job_needs); then echo "$(date +%T) emulator warm at ${wc_:0:9} - no start"; up=0
  else echo "$(date +%T) emulator up (origin's tip)"; up=1; fi
  if [ $up = 1 ] && ! emu start; then
    echo "$(date +%T) the emulator didn't come up - every job INVALID ($E/runner.log)"
    for j in "$E"/*.job; do [ -f "$j" ] || continue
      task=; close=0; name=; need=; cmd=(); . "$j"; n=$(basename "$j" .job)
      echo "INVALID: the emulator didn't start (tools/emu/emu.sh start; $E/runner.log)" > "$Q/done/$n.log"
      mv "$j" "$Q/done/$n.job"; result "$j" "$n" "INVALID" "the emulator didn't start - $(runner_note)" 0; done
    flush; break
  fi
  ec=$(emu_commit)
  for j in "$E"/*.job; do
    [ -f "$j" ] || continue
    task=; close=0; cwd=$ER; rel=0; from=; name=; budget=300; need=; cmd=(); . "$j"
    [ "$rel" = 1 ] && cwd=$ER/$cwd
    n=$(basename "$j" .job); log=$Q/done/$n.log
    # Nobody is watching the emulator between jobs (unlike the phone, where sleeping is the user's choice): keep its
    # screen on right before every job, not just at boot - the phone's "never wake the screen" rule in e2e-lib.sh
    # must never apply here (f72, 2026-10-24).
    emu wake
    # A check that needs a task-free device (`# needs: clean-recents` in its first 20 lines, e.g. switcher-empty.sh):
    # the emulator's leftover tasks from earlier jobs removed first (clean-recents.sh refuses anything not an emulator).
    for a in "${cmd[@]}"; do f=$a; [ "${f#/}" = "$f" ] && f=$cwd/$a; [ -f "$f" ] || continue
      LC_ALL=C sed -n '1,20s/^# needs:[[:space:]]*//p' "$f" 2>/dev/null | grep -qw clean-recents && { emu clean-recents || echo "$(date +%T) $(basename "$j" .job): clean-recents failed"; }
      break; done
    # The ship wait: a job from a commit the emulator's build lacks (pushed after it) gets origin's newer tip first - as a
    # shell layer on the APK it has when no APK input changed (apk-inputs.sh, the ship runner's predicate), else a build.
    if [ -n "$need" ] && git -C "$ER" cat-file -e "$need^{commit}" 2>/dev/null && ! git -C "$ER" merge-base --is-ancestor "$need" "$ec" 2>/dev/null; then
      verify_tree "$ET" >/dev/null 2>&1 || true; echo "$(date +%T) $n: needs ${need:0:9} - origin's tip onto the emulator (emu.sh update: a build only if APK inputs changed)"; emu update; ec=$(emu_commit)
    fi
    sh=1; [ -n "$need" ] && git -C "$ER" cat-file -e "$need^{commit}" 2>/dev/null && ! git -C "$ER" merge-base --is-ancestor "$need" "$ec" 2>/dev/null && sh=0
    echo "$(date +%T) run $n on the emulator: ${cmd[*]}"
    ( cd "$cwd" && export POWOS_DEVICE=emu LOCK_HELD=1 && exec "${cmd[@]}" ) > "$log" 2>&1 & jp=$!
    t0=$(date +%s); why=
    while kill -0 $jp 2>/dev/null; do sleep 1; [ $(( $(date +%s) - t0 )) -ge "$budget" ] && { why=timeout; endjob $jp; break; }; done
    wait $jp; rc=$?
    [ "$why" = timeout ] && { rc=124; echo "FAIL timeout: still running after its ${budget}s budget - killed" >> "$log"; }
    [ $rc = 0 ] && grep -q '^FAIL' "$log" && rc=1
    # rc 5 = SKIP as on the phone's runner (shell-check.sh's and every check's "SKIP: <why>" exit) - it read "FAIL rc=5".
    if [ $rc = 0 ]; then r=PASS; elif [ $rc = 3 ] || [ $rc = 5 ]; then r="SKIP rc=$rc"; elif grep -q '^INVALID' "$log"; then r="INVALID rc=$rc"
    elif [ "$why" = timeout ]; then r="FAIL timeout"; else r="FAIL rc=$rc"; fi
    echo "$r: $(tail -1 "$log")" >> "$log"
    mv "$j" "$Q/done/$n.job"
    line=$(grep '^FAIL' "$log" | head -1); [ $rc != 0 ] && [ -n "$line" ] || line=$(tail -2 "$log" | head -1)
    case $r in INVALID*|SKIP*) line="$line - $(runner_note)" ;; esac
    result "$j" "$n" "$r" "$line" "$sh"; flush
    echo "$(date +%T) $n: $r"
  done
done
  emu_lock_release
  idle_wait || { echo "$(date +%T) idle ${EMU_IDLE_GRACE_S:-1200} s - runner exits (the emulator stays up)"; break; }
  # A new job: when origin's runner changed meanwhile, the newer runner takes over (a long-lived runner never runs
  # stale code); else the lock again and on.
  if [ -z "${QUEUE_NO_TREE:-}" ] && verify_tree "$ET" >/dev/null 2>&1 \
     && ! { cmp -s "$ET/tools/phone/verify/queue.sh" "$QUEUE_COPY/queue.sh" && cmp -s "$ET/tools/phone/verify/queue-emu.sh" "$QUEUE_COPY/queue-emu.sh"; }; then
    echo "$(date +%T) the runner changed on origin - the new one takes over"
    trap - EXIT; rm -rf "$QUEUE_COPY" "$L"; unset QUEUE_COPY QUEUE_HERE; exec bash "$ET/tools/phone/verify/queue.sh" run-emu
  fi
  emu_lock_acquire "queue-emu.sh" || { echo "$(date +%T) could not acquire emulator lock - aborting"; exit 1; }
done
