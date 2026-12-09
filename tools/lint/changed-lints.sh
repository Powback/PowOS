#!/bin/bash
# tools/lint/changed-lints.sh: the lints the pre-push hook refuses a push on, over a list of changed files - one
# script for both places that run them:
#   - tools/git-hooks/pre-push (the files of the pushed range);
#   - the agent's scoped gate (shell/dev/gate.sh: the branch's changes since the merge base, committed + uncommitted),
#     so a complexity / shellcheck / hack-registry failure shows in the FIRST gate run, not at push - 11-25 agents
#     went gate pass -> push refused -> refactor commit -> gate again (whole extra rounds).
#
#   tools/lint/changed-lints.sh [--no-shell] FILE...   repo-relative paths (missing/deleted files are skipped)
#     shell/*.ts|tsx|mjs|js  shell/dev/lint-complexity.sh on them, then tsc --noEmit over shell/   (--no-shell: neither;
#                            the gate runs both over its composed tree already)
#     shell/*.css|ts|tsx     shell/dev/lint-style.sh on them + shell/dev/lint-design.sh (--no-shell: neither; the gate
#                            runs both over its composed tree) - 11-27: the remote screen and focus modes landings
#                            pushed a raw colour and off-scale radii that only the full gate caught: the push lints
#                            checked no CSS at all
#     apps/*/ui/*            shell/dev/lint-complexity.sh --apps
#     targets/android/app/**/*.kt (not tests)   targets/android/lint-complexity.sh --only (detekt, ~4 s)
#     every file             tools/lint/shellcheck-ratchet.py --check (keeps the shell scripts among them)
#     shell scripts          tools/agents/shell-pitfalls.py (sigpipe, nomatch-grep, py-c...: three silent PowOS
#                            pipeline deaths 11-25/26 were a grep's no-match or a SIGPIPE under set -e + pipefail).
#                            It and verify-scripts block only on lines the push adds/changes (tools/lint/delta-filter.py
#                            vs LINT_BASE or the merge base); findings already there print as warnings with a count
#     tools/phone/verify/*   tools/lint/verify-scripts.py (bash -n, set -u in a check, python heredocs + *.py compile)
#     *.xml                  tools/lint/xml-wellformed.py (17ec6592's `--` in a manifest comment broke the APK build)
#     always                 test/tier1/test-hack-registry.sh (~1 s: each hack marker needs its REMOTE-POWOS.md row)
# GATE_LINT=0 skips tsc and the shellcheck ratchet (as the hook always did). Exit 0 clean, 1 a lint failed (above).
set -uo pipefail
root=$(git rev-parse --show-toplevel)
noshell=""; [ "${1:-}" = --no-shell ] && { noshell=1; shift; }
files=() styled=() apps="" kt="" sh=() pit=() xml=()
for f in "$@"; do
  [ -e "$root/$f" ] || continue
  sh+=("$f")
  case "$f" in
    */fixtures/*) ;;   # lint fixtures are bad on purpose
    *.sh|*.bash) pit+=("$f") ;;
    *.xml) xml+=("$f") ;;
    *.*) ;;
    *) first=$(head -n1 "$root/$f" 2>/dev/null || true)
       case "$first" in '#!'*sh*) pit+=("$f") ;; esac ;;
  esac
  case "$f" in shell/*.css|shell/*.ts|shell/*.tsx) [ -n "$noshell" ] || styled+=("${f#shell/}") ;; esac
  case "$f" in
    shell/*.ts|shell/*.tsx|shell/*.mjs|shell/*.js) [ -n "$noshell" ] || files+=("${f#shell/}") ;;
    apps/*/ui/*) apps=--apps ;;
    targets/android/app/*/test/*) ;;
    targets/android/app/*.kt) kt+="${kt:+,}${f#targets/android/app/}" ;;
  esac
done
s=0
if [ ${#files[@]} -gt 0 ] || [ -n "$apps" ]; then
  "$root/shell/dev/lint-complexity.sh" $apps ${files[@]+"${files[@]}"} || s=$?
  [ $s = 2 ] && s=0   # skipped on purpose (GATE_LINT=0)
fi
if [ ${#files[@]} -gt 0 ] && [ "${GATE_LINT:-1}" != 0 ]; then
  tsc=$root/shell/node_modules/.bin/tsc
  if [ ! -x "$tsc" ]; then echo "FAIL tsc: no shell/node_modules - never skipped. Fix: $root/tools/agents/node-base.sh link $root"; s=1
  elif ! out=$(cd "$root/shell" && "$tsc" --noEmit -p . 2>&1); then echo "$out" | grep -v '^ ' | head -30 | sed 's/^/FAIL tsc: /'; s=1
  fi
fi
# The design language's lints (docs/DESIGN-LANGUAGE.md): the style lint on the changed files, the design lint over the
# shell (it has no per-file mode; its blocking rules sit at zero, so a failure is this change's).
if [ ${#styled[@]} -gt 0 ]; then
  out=$("$root/shell/dev/lint-style.sh" "$root/shell" "${styled[@]}" 2>&1) || { echo "$out" | grep -v '^ok '; s=1; }
  out=$("$root/shell/dev/lint-design.sh" "$root/shell" 2>&1) || { head -40 <<<"$out"; s=1; }
fi
if [ -n "$kt" ]; then
  # need_docker (f35: brew upgrade unlinks docker) fixes PATH for this shell, which lint-complexity.sh inherits.
  . "$root/tools/lib/need-docker.sh"
  need_docker
  k=0; "$root/targets/android/lint-complexity.sh" --only "$kt" || k=$?
  [ $k = 1 ] && s=1
fi
# The shellcheck ratchet (tools/lint/shellcheck-ratchet.py; CI runs it over every script): no new finding, no file worse
# than tools/lint/shellcheck-baseline.txt, no stale or raised entry. Pinned shellcheck 0.9.0 (on the Mac through docker, on .58's engine first: 1.6 s vs 10-40 s for queue.sh, 12-02).
if [ ${#sh[@]} -gt 0 ] && [ "${GATE_LINT:-1}" != 0 ]; then
  . "$root/tools/lib/need-docker.sh"; need_docker 2>/dev/null || true   # a native shellcheck 0.9.0 needs no docker
  c=0; out=$(cd "$root" && python3 tools/lint/shellcheck-ratchet.py --check "${sh[@]}" 2>&1) || c=$?
  [ $c = 0 ] || { echo "$out" | grep -v '^ok '; s=1; }
fi
# 12-02 lint-delta: the line-based lints (shell pitfalls, verify checks) block only on lines this push adds or changes
# against $base (tools/lint/delta-filter.py; a whole-file rule like `set -u` only for a new file); findings already in a
# touched file print as warnings with a count. At least six agents 12-01/02 lost 1-2 push rounds each to old findings.
# Base: LINT_BASE (pre-push: the pushed range's base), else the merge base with origin/main (the scoped gate).
base=${LINT_BASE:-$(git -C "$root" merge-base HEAD origin/main 2>/dev/null || true)}
old=0   # pre-existing findings (warned, not blocking), counted on the closing line - the gate shows only that one
delta() {
  local o r=0
  o=$(cd "$root" && python3 tools/lint/delta-filter.py --base "$base" --lint "$1") || r=$?
  echo "$o"
  old=$(( old + $(grep -c '^warn .*(pre-existing):' <<<"$o" || true) ))
  return $r
}
if [ ${#pit[@]} -gt 0 ]; then
  c=0; out=$(cd "$root" && python3 tools/agents/shell-pitfalls.py "${pit[@]}" 2>&1) || c=$?
  if [ $c != 0 ]; then
    d=0; delta "shell pitfalls" <<<"$out" || d=$?
    [ $d = 0 ] || { echo "FAIL shell pitfalls: fix, or '# lint-ok: <why>' on the line"; s=1; }
  fi
fi
if [ ${#xml[@]} -gt 0 ]; then
  (cd "$root" && python3 tools/lint/xml-wellformed.py "${xml[@]}") || s=1
fi
# 12-01 check-quality: the phone checks die here, not on the phone - bash -n, `set -u` in an executable check, every
# python heredoc compiles, *.py compiles (tools/lint/verify-scripts.py; only tools/phone/verify/* among the files).
vf=(); for f in ${sh[@]+"${sh[@]}"}; do case "$f" in tools/phone/verify/*) vf+=("$f") ;; esac; done
if [ ${#vf[@]} -gt 0 ]; then
  c=0; out=$(cd "$root" && python3 tools/lint/verify-scripts.py "${vf[@]}" 2>&1) || c=$?
  if [ $c != 0 ]; then d=0; delta "verify check" <<<"$out" || d=$?; [ $d = 0 ] || s=1; fi
fi
# 11-09: five ships in one night failed only on test-hack-registry (a new hack marker with no row in
# REMOTE-POWOS.md §4) - a ~1 s file scan.
if ! out=$(bash "$root/test/tier1/test-hack-registry.sh" 2>&1); then
  echo "$out" | grep -E "FAIL" | sed 's/^ */FAIL hack registry: /'; s=1
fi
w=""; [ "$old" = 0 ] || w=" - $old pre-existing finding(s) in touched files warned above, not blocking"
[ $s = 0 ] && echo "ok   changed-file lints (style, design, complexity, shellcheck ratchet, shell pitfalls, verify checks, xml, hack registry)$w"
exit $s
