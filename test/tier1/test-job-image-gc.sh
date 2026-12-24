#!/bin/bash
# shellcheck disable=SC2034  # rc is read inside ok()'s eval strings
# tools/jobs/job.sh image cleanup (job_rm_image, job_gc) against a fake docker with the containerd image store's
# behaviour: removing a parent that another image builds on is NOT refused. 2026-12-24: the hub kept one untagged
# full-size image per rebuild, and rebuilds lost the cached steps under the image they had just built. No engine.
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
pass=0 failn=0
ok() { if eval "$2"; then echo "ok   $1"; pass=$((pass+1)); else echo "FAIL $1"; failn=$((failn+1)); fi; }
mkdir -p "$T/bin" "$T/img"
# One file per image: parent|tags|epoch|t0|used
cat > "$T/bin/docker" <<'EOS'
#!/usr/bin/env python3
import os, sys, time
d = os.environ['FAKE_IMG']; a = sys.argv[1:]
if a[0] == '--context': a = a[2:]
def load(i): return open(f'{d}/{i}').read().strip().split('|')
def tagged(t): return next((i for i in os.listdir(d) if t in load(i)[1].split(',')), None)
if a[0] == 'images':
    for i in os.listdir(d):
        # without -a: only images nothing builds on; the label filter: every fake image carries powos.job
        if '-aq' in a or not any(load(k)[0] == i for k in os.listdir(d)): print(i)
elif a[:2] == ['image', 'inspect']:
    f = a[a.index('-f') + 1] if '-f' in a else None; rc = 0
    for i in (a[4:] if f else a[2:]):
        if not os.path.exists(f'{d}/{i}'): rc = 1; continue
        p, tags, ep, t0, _ = load(i)
        # the engine's zone is not UTC, as on the hub
        c = time.strftime('%Y-%m-%dT%H:%M:%S.5+01:00', time.gmtime(int(ep) + 3600))
        if f: print(f.replace('{{.Parent}}', p).replace('{{.Id}}', i).replace('{{.Created}}', c)
            .replace('{{index .Config.Labels "powos.job.t0"}}', t0 or '<no value>')
            .replace('{{join .RepoTags ","}}', tags).replace('{{len .RepoTags}}', str(len([t for t in tags.split(',') if t]))))
    sys.exit(rc)
elif a[0] == 'rmi':
    assert '--no-prune' in a, 'a plain rmi cascades into shared steps'
    i = a[-1]; i = i if os.path.exists(f'{d}/{i}') else tagged(i)
    if not i or load(i)[4]: sys.exit(1)
    os.remove(f'{d}/{i}')
EOS
chmod +x "$T/bin/docker"
export FAKE_IMG=$T/img PATH=$T/bin:$PATH
. "$ROOT/tools/jobs/job.sh"
export JOB_CTX=fake
img() { echo "$2|$3|$4|$5|${6:-}" > "$T/img/$1"; }
has() { [ -e "$T/img/$1" ]; }
reset() { rm -f "$T/img/"*; }
now=$(date +%s); old=$((now - 9000))

ok "job_epoch: zone offset" '[ "$(job_epoch 2026-12-24T02:14:08.245+01:00)" = 1798074848 ]'
ok "job_epoch: podman UTC" '[ "$(job_epoch "2026-12-24 01:14:08.245 +0000 UTC")" = 1798074848 ]'
ok "job_epoch: unreadable -> nothing" '[ -z "$(job_epoch nonsense)" ]'

# A replaced image: base <- npm (cached, older) <- copy <- run <- top
reset; img base "" "" $((old-500)) ""; img npm base "" $((old-100)) ""; img copy npm "" $((old+1)) ""
img run copy "" $((old+2)) ""; img top run "" $((old+3)) $old
job_rm_image top
ok "the image and its own steps go" '! has top && ! has run && ! has copy'
ok "a cached step from before its build stays (local zone is not read as UTC)" 'has npm && has base'

# The new image was built on the replaced one's copy step
reset; img npm "" "" $((old-100)) ""; img copy npm "" $((old+1)) ""; img run copy "" $((old+2)) ""; img top run "" $((old+3)) $old
img run2 copy "" $now ""; img top2 run2 t:new $((now+1)) $now
job_rm_image top
ok "a step the new image builds on stays" 'has copy && has run2 && has top2 && ! has run && ! has top'

# In use
reset; img run "" "" $((old+2)) ""; img top run "" $((old+3)) $old used
job_rm_image top; rc=$?
ok "in use: kept with its steps, status 1" '[ $rc = 1 ] && has top && has run'

# gc: leftovers without t0 go whatever the count; the newest KEEP stay; young, kept and pool images stay
reset
img left gone "" $old ""; img leftyoung gone "" $now ""
for i in 1 2 3 4; do img "i$i" "" "t:$i" $((old+i)) $((old+i)); done
img pool "" powos-jobs-apk:gradle-pool $((old-50)) $((old-50))
JOB_KEEP_IMAGES=2 job_gc gate > "$T/out"
ok "gc: a leftover step without t0 goes" '! has left'
ok "gc: a leftover under the grace period stays" 'has leftyoung'
ok "gc: the newest 2 stay, older ones go" 'has i4 && has i3 && ! has i2 && ! has i1'
ok "gc: the gradle pool image stays" 'has pool'
ok "gc: one line per removal" '[ "$(wc -l < "$T/out" | tr -d " ")" = 3 ]'

echo "test-job-image-gc: $pass passed, $failn failed"
[ "$failn" = 0 ]
