#!/bin/bash
# test-windows-first.sh - windows get the CPU before background jobs (systemd/user/jobs.slice), and the image has it.
set -u
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
U="$ROOT/systemd/user"
fail=0
check() { if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; fail=1; fi; }
weight() { sed -n 's/^CPUWeight=//p' "$1"; }

jobs=$(weight "$U/jobs.slice")
apps=$(weight "$U/app.slice.d/60-powos-windows-first.conf")
desk=$(weight "$U/session.slice.d/99-z-powos-windows-first.conf")
check "desktop ($desk) > windows ($apps) > 10x jobs ($jobs)" '[ "$desk" -gt "$apps" ] && [ "$apps" -ge $((jobs * 10)) ]'
check "the desktop's file sorts after uresourced's" \
  '[ "$(printf "%s\n" 99-uresourced.conf 99-z-powos-windows-first.conf | LC_ALL=C sort | tail -1)" = 99-z-powos-windows-first.conf ]'
for kind in scope service; do
  check "systemd-run $kind goes to jobs.slice" 'grep -qx Slice=jobs.slice "$U/run-.$kind.d/60-powos-jobs.conf"'
done
for path in jobs.slice app.slice.d session.slice.d run-.scope.d run-.service.d; do
  check "the image gets $path" 'grep -qE "^COPY systemd/user/$path/? +/usr/lib/systemd/user/$path/?$" "$ROOT/Containerfile"'
done
exit $fail
