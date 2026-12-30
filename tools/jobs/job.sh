#!/usr/bin/env bash
# tools/jobs/job.sh - PowOS's heavy arch-neutral jobs (tools/jobs/compose.yml: tier1, gate, apk) as Compose services,
# run on another Docker engine through a plain Docker context. Sourced by the launchers (tools/agents/tier1.sh,
# shell/dev/gate.sh, targets/android/build-app.sh); `job.sh context` prints the machine a job would run on.
#
# WHY: the Mac's Colima VM runs at load 30-60 on 14 vCPUs while .58 (Ryzen, 32 threads) idles at load 2; the gate's
# scenes and the ship's tests timed out on the Mac only. Native Docker only: a context + Compose, nothing installed
# on the far side - each job's image bakes the source (build:), so it runs on any engine that can build it.
#
# Machine: POW_JOB_CONTEXT (read here only; default pow58) - a Docker context name. It must answer within 5 s, else
# the job runs on the hub (this shell's current context) and says so. `hub` (or the hub's own context name, colima)
# forces the hub. A fleet scheduler will set it later; this file stays the one place that reads it.
# Callers read the choice from JOB_CTX / JOB_ON_HUB (1: the hub, forced or fallen back to) / JOB_FELL_BACK (1: the
# wanted machine didn't answer, after JOB_WAIT_S s of retries if the caller set it) and its size from
# job_capacity (JOB_CPUS, JOB_LOAD): the hub is ~4x slower than .58 for the gate, so a job sizes its budget from it.
#
# Images are tagged powos-jobs-<svc>:<checkout>; a rebuild removes the previous tag's image when nothing else uses it
# (its own image only - shared base layers, the build cache and every other image stay: nothing is pruned).
# Every built image carries labels powos.job=<svc>, powos.job.checkout, powos.job.run (the run's compose project) and
# powos.job.t0 (build start, epoch s); job_gc keeps the newest JOB_KEEP_IMAGES (8) per svc on the machine and removes
# the rest with the per-run steps their build made (untagged parents created after t0 that no other image builds on). Base images, the cached steps before the tree (apt, npm ci, sdkmanager) and every other
# project's image stay; rmi --no-prune, never a prune (11-26: .58 held ~900 such images of 5,035, /var at 98%).
# The guard: gate and tier1 refuse to start when the job machine's /var has under JOB_MIN_FREE_GB (50) free.
# Builds use the engine's own builder (DOCKER_BUILDKIT=0): .58's buildx builder is a docker-container one, which would
# send every finished image back through this machine to load it (GBs for the APK builder).
JOBS_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
JOBS_COMPOSE=$JOBS_DIR/compose.yml
JOB_CTX="" JOB_PROJECT="" JOB_TAG="" JOB_ON_HUB="" JOB_FELL_BACK=${JOB_FELL_BACK:-} JOB_CPUS="" JOB_LOAD=""

# job_bounded <secs> <cmd...>: run cmd, kill it after <secs> s, rc 124 (docker's ssh helper is in its own group and exits
# on its own ConnectTimeout, <=30 s later; nothing waits on it).
# `perl -e 'alarm N; exec @ARGV' docker ...` was NOT bounded: docker ignores the inherited SIGALRM and its ssh helper
# (ssh -o ConnectTimeout=30, overriding ~/.ssh/config) retries, so a "5 s" probe of an unreachable host took 92 s
# (measured 2026-11-10). No coreutils `timeout` on macOS; same approach as EasyReverse tools/er-job.sh probe().
job_bounded() {
  perl -e 'my $t = shift; my $p = fork // exit 1; unless ($p) { setpgrp(0, 0); exec @ARGV or exit 127 }
    $SIG{ALRM} = sub { kill -9, $p; kill 9, $p; exit 124 }; alarm $t; waitpid $p, 0; exit($? & 127 ? 1 : $? >> 8)' "$@"
}

# job_answers CTX: does its docker answer within 5 s? job_up CTX: is it up at all, by the scheduler's word (.58 only)?
# Both, because a saturated .58 is up but slow: at load 200+ docker took 14-42 s to connect (2026-12-25).
JOB_POW_SLOT=${POW_SLOT:-$HOME/Projects/PowStation/bin/pow-slot}
job_answers() { job_bounded 5 docker --context "$1" version --format '{{.Server.Version}}' >/dev/null 2>&1; }
job_up() { [ "$1" = pow58 ] && [ -x "$JOB_POW_SLOT" ] && job_bounded 20 "$JOB_POW_SLOT" ready >/dev/null 2>&1; }

# job_context: sets JOB_CTX (once per process tree: exported as JOB_CTX_RESOLVED) and says which machine runs.
job_context() {
  [ -z "$JOB_CTX" ] || return 0
  local want=${POW_JOB_CONTEXT:-pow58} hub
  hub=$(docker context show 2>/dev/null || echo default)
  if [ -n "${JOB_CTX_RESOLVED:-}" ]; then
    JOB_CTX=$JOB_CTX_RESOLVED; [ "$JOB_CTX" != "$hub" ] || JOB_ON_HUB=1; return 0
  fi
  [ "$want" != hub ] || want=$hub
  local waited=0 deadline=$(( SECONDS + ${JOB_WAIT_S:-0} ))
  while :; do
    # A caller that waits for its machine (JOB_WAIT_S: the gate, which cannot pass on the hub) takes a slow one. The
    # others go to the hub, which is faster then: tier1 took 21 min there, over 65 on .58 that night.
    if [ "$want" = "$hub" ] || job_answers "$want" || { [ "${JOB_WAIT_S:-0}" -gt 0 ] && job_up "$want"; }; then
      JOB_CTX=$want; break
    fi
    # JOB_WAIT_S (a caller's choice, default 0): wait that long for the wanted machine before falling back.
    if [ $SECONDS -lt $deadline ]; then
      [ $waited = 1 ] || echo "job: $want does not answer - waiting up to ${JOB_WAIT_S} s for it (checked every 15 s)" >&2
      waited=1; sleep 15; continue
    fi
    JOB_CTX=$hub JOB_FELL_BACK=1; export JOB_FELL_BACK
    # JOB_NO_FALLBACK=1: the caller won't run on the hub (the gate: it can't pass there) and reports that itself, so
    # don't announce a hub run that never happens.
    if [ -n "${JOB_NO_FALLBACK:-}" ]; then
      echo "job: $want did not answer within ${JOB_WAIT_S:-5} s" >&2
      [ "$JOB_CTX" != "$hub" ] || JOB_ON_HUB=1
      return 0
    fi
    echo "job: $want did not answer within ${JOB_WAIT_S:-5} s - running on the hub ($hub)" >&2
    break
  done
  [ "$JOB_CTX" != "$hub" ] || JOB_ON_HUB=1
  export JOB_CTX_RESOLVED=$JOB_CTX
  echo "job: runs on $JOB_CTX${JOB_ON_HUB:+ (the hub)}" >&2
}

# job_capacity: JOB_CPUS = the job machine's engine CPUs (docker info; "" if it doesn't say in 10 s), JOB_LOAD = its
# 1-min load where this shell can see it (the hub: the Mac's own loadavg, which includes the Colima VM; elsewhere "").
# Every figure here is read with `|| true`: the hub is a Mac OR a PowOS box, and on Linux there is no vm.loadavg, so
# `sysctl -n vm.loadavg | awk` ends rc 1 - which, in a caller running `set -euo pipefail` (shell/dev/gate.sh does),
# ENDED THE CALLER inside this function, before any trap of its own was armed. 12-30: every gate that fell back to the
# hub on PowOS died right after "browser runs on default" with rc 1 and not one word of why, so the shell's browser
# half had no verdict at all on this box. A missing figure is "" and the caller's own default, never an exit.
job_capacity() {
  job_context
  JOB_CPUS=$(job_bounded 10 docker --context "$JOB_CTX" info --format '{{.NCPU}}' 2>/dev/null) || JOB_CPUS=""
  JOB_LOAD=""
  [ -z "$JOB_ON_HUB" ] || JOB_LOAD=$({ sysctl -n vm.loadavg 2>/dev/null || true; } | awk '{print $2}' || true)
  [ -n "$JOB_LOAD" ] || [ -z "$JOB_ON_HUB" ] || JOB_LOAD=$(awk '{print $1}' /proc/loadavg 2>/dev/null || true)
  return 0
}

# job_init SVC: the run's compose project (unique per run, so parallel runs never share containers) and image tag.
job_init() {
  job_context
  local top; top=$(git rev-parse --show-toplevel 2>/dev/null || pwd)
  JOB_TAG=$(basename "$top" | tr 'A-Z' 'a-z' | tr -c 'a-z0-9_.\n-' _ | tr -d '\n' | cut -c1-60)
  JOB_PROJECT=pj-$1-$JOB_TAG-$$
  JOB_PROJECT=$(printf %s "$JOB_PROJECT" | tr 'A-Z.' 'a-z_')
}

# job_engine_sock: the engine's socket as a path ON the job's machine (compose.yml mounts it into the tier1 job):
# the hub's Colima VM runs dockerd; every other fleet machine rootless podman as uid 1000. POW_JOB_ENGINE_SOCK wins.
job_engine_sock() {
  if [ -n "${POW_JOB_ENGINE_SOCK:-}" ]; then echo "$POW_JOB_ENGINE_SOCK"
  elif [ "$JOB_CTX" = "$(docker context show 2>/dev/null)" ]; then echo /var/run/docker.sock
  else echo /run/user/1000/podman/podman.sock; fi
}

job_dc() {
  DOCKER_BUILDKIT=0 POW_JOB_TAG=$JOB_TAG POW_JOB_RUN=$JOB_PROJECT POW_JOB_T0=${JOB_T0:-0} POW_JOB_SRC=${JOB_SRC:-/nonexistent} POW_JOB_ENGINE_SOCK=$(job_engine_sock) \
    docker --context "$JOB_CTX" compose -f "$JOBS_COMPOSE" -p "$JOB_PROJECT" "$@"
}
job_docker() { docker --context "$JOB_CTX" "$@"; }

# job_stage DIR [PATHSPEC...] [-- EXTRA...]: DIR = this checkout's source as it is on disk - tracked, modified and
# untracked files not gitignored (the working state, not HEAD), under PATHSPECs (none: all), plus EXTRA paths
# (gitignored inputs a job needs). Never node_modules.
job_stage() {
  local dest=$1 top p specs=() extras=(); shift
  while [ $# -gt 0 ] && [ "$1" != -- ]; do specs+=("$1"); shift; done
  [ $# -eq 0 ] || { shift; extras=("$@"); }
  top=$(git rev-parse --show-toplevel) || return 2
  rm -rf "$dest" && mkdir -p "$dest"
  (cd "$top" && git ls-files -z -co --exclude-standard -- ${specs[@]+"${specs[@]}"} |
    perl -0ne 'chomp; print "$_\0" if (-e $_ || -l $_) && !m{(^|/)node_modules(/|$)} && !m{(^|/)\.DS_Store$}' |
    COPYFILE_DISABLE=1 tar --null -T - -cf -) | tar -xf - -C "$dest" || return 2
  for p in ${extras[@]+"${extras[@]}"}; do
    [ -e "$top/$p" ] || continue
    (cd "$top" && COPYFILE_DISABLE=1 tar -cf - "$p") | tar -xf - -C "$dest" || return 2
  done
}

# job_slot SVC: queue for .58 with every other project's jobs (PowStation bin/pow-slot, docs/COMPUTE.md): Nomad books the
# cpus/memory this run really uses, before its image is built, until this script ends - its .58 hard cap (nomad.slice)
# was shared but nobody queued for it. One slot per process tree: JOB_SLOT is exported (the gate's preview runs inside
# the gate's). An agent run waits up to JOB_SLOT_WAIT_S (600), then goes ahead; a ship never waits. Never fails a run.
job_slot() {
  local svc=$1 want wait=${JOB_SLOT_WAIT_S:-600} prio=50 ps=$JOB_POW_SLOT
  [ "$JOB_CTX" = pow58 ] && [ -z "${JOB_SLOT:-}" ] && [ -z "${JOB_NO_SLOT:-}" ] && [ -x "$ps" ] || return 0
  # What a run uses, not its cpus: limit: a gate ~4 threads (6 run at once, gate.sh GATE_SLOTS_JOB, 11-25).
  case $svc in gate) want="4 12g" ;; tier1) want="6 8g" ;; apk) want="8 12g" ;; *) return 0 ;; esac
  [ "${GATE_PRIORITY:-}" != ship ] || { wait=0 prio=80; }
  JOB_SLOT=$("$ps" acquire --cpus "${want% *}" --mem "${want#* }" --name "powos-$svc" --owner "pid:$$" \
    --wait "$wait" --priority "$prio" --max 2h </dev/null) || JOB_SLOT=""
  export JOB_SLOT=${JOB_SLOT:-none}
}

# job_build SVC SRCDIR: builds SVC's image from SRCDIR (its Dockerfile: tools/jobs/SVC.Dockerfile, copied in as
# .jobs/Dockerfile) on JOB_CTX. Prints the build log only when it fails.
job_build() {
  local svc=$1 old new log rc=0
  JOB_SRC=$2
  job_slot "$svc"
  mkdir -p "$JOB_SRC/.jobs" && cp "$JOBS_DIR/$svc.Dockerfile" "$JOB_SRC/.jobs/Dockerfile"
  old=$(job_docker image inspect -f '{{.Id}}' "powos-jobs-$svc:$JOB_TAG" 2>/dev/null) || old=""
  log=$(mktemp)
  JOB_T0=$(date +%s)
  job_dc build ${JOB_NO_CACHE:+--no-cache} "$svc" > "$log" 2>&1 || rc=$?
  [ $rc = 0 ] || { tail -40 "$log" >&2; rm -f "$log"; echo "job: building $svc on $JOB_CTX failed" >&2; return $rc; }
  rm -f "$log"
  new=$(job_docker image inspect -f '{{.Id}}' "powos-jobs-$svc:$JOB_TAG" 2>/dev/null) || new=""
  # The previous image of this tag with its own steps (in use by another run: kept), then the bounded LRU. In the
  # background: a run never waits on an image removal.
  [ "$old" != "$new" ] || old=""
  { [ -z "$old" ] || job_rm_image "$old"; [ -n "${JOB_NO_GC:-}" ] || job_gc "$svc" "$new"; } </dev/null >/dev/null 2>&1 &
}

# job_epoch TIME: an image's .Created as epoch seconds (Docker: RFC 3339 in the engine's zone; podman: Go's "... +0000
# UTC"); nothing when it can't be read.
job_epoch() {
  perl -MTime::Local -e '$_ = shift; /^(\d{4})-(\d\d)-(\d\d)[T ](\d\d):(\d\d):(\d\d)(?:\.\d+)?\s*(?:Z|([+-])(\d\d):?(\d\d))/ or exit;
    print timegm($6, $5, $4, $3, $2 - 1, $1) - ($7 ? ($7 eq "-" ? -1 : 1) * ($8 * 3600 + $9 * 60) : 0)' "$1"
}

# job_rm_image ID [TAGS]: removes image ID (its comma-separated TAGS when given) and the untagged parents its own build
# created (Created >= its powos.job.t0). Stops at the first parent that is older, tagged, or that another image builds
# on: Docker with the containerd image store does NOT refuse to remove such a parent, and a plain `docker rmi` cascades
# into it. That deleted cached steps under the image just built, and the broken chain left one untagged full-size
# image per rebuild on the hub (2026-12-24). An image without t0 (such a leftover: a step between two labels) goes
# alone. Returns 1 when the image is still there (in use).
job_rm_image() {
  local id=$1 tags=${2:-} t0 p tag created ntags next parents children=0
  IFS='|' read -r p t0 < <(job_docker image inspect -f '{{.Parent}}|{{index .Config.Labels "powos.job.t0"}}' "$id" 2>/dev/null) || return 1
  if [ -n "$tags" ]; then
    for tag in ${tags//,/ }; do job_docker rmi --no-prune "$tag" >/dev/null 2>&1 || true; done
  else job_docker rmi --no-prune "$id" >/dev/null 2>&1 || true; fi
  ! job_docker image inspect "$id" >/dev/null 2>&1 || return 1
  case "$t0" in ''|*[!0-9]*) return 0 ;; esac
  # Every image's parent, one per line: a step listed here has a child. Unreadable: keep the steps.
  parents=$(job_docker images -aq --no-trunc 2>/dev/null | sort -u |
    xargs docker --context "$JOB_CTX" image inspect -f '{{.Parent}}' 2>/dev/null) || [ -n "$parents" ] || return 0
  while [ -n "$p" ]; do
    IFS='|' read -r created ntags next < <(job_docker image inspect -f '{{.Created}}|{{len .RepoTags}}|{{.Parent}}' "$p" 2>/dev/null) || break
    created=$(job_epoch "$created")
    [ "${ntags:-1}" = 0 ] && [ -n "$created" ] && [ "$created" -ge "$t0" ] || break
    # The list was read after ID went: a child of its parent is another image's. Further down, the one child allowed
    # is the step removed just before.
    [ "$(grep -cxF -e "$p" <<< "$parents")" -le "$children" ] || break
    job_docker rmi --no-prune "$p" >/dev/null 2>&1 || break
    p=$next children=1
  done
  return 0
}

# job_gc SVC [KEEP_ID]: SVC's labelled images on JOB_CTX beyond the newest JOB_KEEP_IMAGES (default 8) go, each with its
# own build's steps (job_rm_image). An untagged one without t0 is a leftover step of a removed image: it goes whatever
# the count. Skipped: KEEP_ID, the gradle pool's image, anything a container uses (rmi refuses it), anything built in
# the last JOB_GC_GRACE_S (3600) - a run between its build and its container keeps its image. Prints one line per
# image removed. Bookkeeping: always returns 0, whatever docker says - it never changes a job's verdict.
job_gc() {
  local svc=$1 keep_id=${2:-} keep=${JOB_KEEP_IMAGES:-8} ids list t0 id tags created n=0
  local young=$(( $(date +%s) - ${JOB_GC_GRACE_S:-3600} ))
  ids=$(job_bounded 60 docker --context "$JOB_CTX" images -q --no-trunc --filter "label=powos.job=$svc" 2>/dev/null | sort -u) || return 0
  [ -n "$ids" ] || return 0
  # shellcheck disable=SC2086
  list=$(job_bounded 60 docker --context "$JOB_CTX" image inspect -f '{{index .Config.Labels "powos.job.t0"}}|{{.Id}}|{{join .RepoTags ","}}|{{.Created}}' $ids 2>/dev/null | sort -rn) || return 0
  # The list on fd 3, the loop's stdin /dev/null: docker's ssh connection helper would eat the list otherwise.
  while IFS='|' read -r t0 id tags created <&3; do
    [ -n "$id" ] || continue
    case "$t0" in
      ''|*[!0-9]*) [ -z "$tags" ] || continue
        t0=$(job_epoch "$created") ;;
      *) n=$((n + 1)); [ "$n" -gt "$keep" ] || continue ;;
    esac
    case "$id" in "$keep_id"|sha256:"$keep_id") continue ;; esac
    case ",$tags," in *:gradle-pool,*) continue ;; esac
    [ -n "$t0" ] && [ "$t0" -lt "$young" ] || continue
    job_rm_image "$id" "$tags" || continue
    echo "job gc: removed $svc image ${id#sha256:} (${tags:-untagged})"
  done 3<<< "$list" < /dev/null
  return 0
}

# job_disk_guard: 0 when the job machine has JOB_MIN_FREE_GB (default 50) free on /var (where its engine keeps images
# and volumes), or when that can't be measured (the hub; ssh not answering in 10 s - no false refusals). Else 1, with a
# line saying so. Read over the context's own ssh endpoint (ssh://user@host); docker info has no free-space figure.
job_disk_guard() {
  local min=${JOB_MIN_FREE_GB:-50} ep host kb gb
  [ -z "$JOB_ON_HUB" ] || return 0
  ep=$(docker context inspect "$JOB_CTX" --format '{{.Endpoints.docker.Host}}' 2>/dev/null) || return 0
  case "$ep" in ssh://*) host=${ep#ssh://}; host=${host%%/*} ;; *) return 0 ;; esac
  kb=$(job_bounded 10 ssh -o BatchMode=yes -o ConnectTimeout=5 "$host" df -Pk /var 2>/dev/null | awk 'NR==2 {print $4}') || return 0
  [ -n "$kb" ] || return 0
  gb=$((kb / 1048576))
  [ "$gb" -lt "$min" ] 2>/dev/null || return 0
  echo "job: REFUSED - $JOB_CTX ($host) has ${gb} GB free on /var, under the ${min} GB floor (JOB_MIN_FREE_GB); free space there first (podman system df; tools/jobs/job.sh gc <svc> drops old PowOS job images) - nothing ran" >&2
  return 1
}

# job_run SVC [compose-run args...] [-- CMD...]: one run of SVC's built image (--rm); its output here, its status ours.
job_run() {
  local svc=$1 opts=(); shift
  while [ $# -gt 0 ] && [ "$1" != -- ]; do opts+=("$1"); shift; done
  [ $# -eq 0 ] || shift
  # stdin from /dev/null: `compose run -T` still reads the caller's stdin, which ate the rest of gate-rerun.sh's
  # `while read ... <<< names` list (only the first failed scene was rerun, and the gate said pass with 2 FAILs).
  job_dc run --rm --no-deps -T ${opts[@]+"${opts[@]}"} "$svc" "$@" < /dev/null 2>&1 |
    grep --line-buffered -v -E '^ *(Container|Network|Volume) .*(Creat|Start|Remov|Stop)|level=warning msg="volume'
  return "${PIPESTATUS[0]}"
}

# job_cleanup: every container of this run's project goes (an interrupted run must not leave a gradle/chrome container).
job_cleanup() {
  [ -n "$JOB_PROJECT" ] && [ -n "$JOB_CTX" ] || return 0
  local ids
  ids=$(job_bounded 30 docker --context "$JOB_CTX" ps -aq --filter "label=com.docker.compose.project=$JOB_PROJECT" 2>/dev/null) || ids=""
  # shellcheck disable=SC2086
  [ -z "$ids" ] || job_bounded 60 docker --context "$JOB_CTX" rm -f $ids >/dev/null 2>&1 || true
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  case "${1:-}" in
    context) job_context; echo "$JOB_CTX" ;;
    capacity) job_capacity; echo "$JOB_CTX hub=${JOB_ON_HUB:-0} cpus=${JOB_CPUS:-?} load=${JOB_LOAD:-?}" ;;
    gc) job_context; for s in ${2:-tier1 gate apk}; do job_gc "$s"; done ;;
    disk) job_context; job_disk_guard && echo "$JOB_CTX: /var has room" ;;
    *) sed -n '2,28p' "$0"; exit 2 ;;
  esac
fi
