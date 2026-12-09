#!/bin/bash
# Hermetic test of ship-apk.sh's install order and push.sh's phone-is-newer check: a throwaway repo (this tree's
# ship-apk.sh + shell/push.sh, stubs for the gate, the build, idle, bindings, docker and adb) and a fake phone (a
# folder as the app's data dir). Nothing reaches the real phone, docker or ~/.cache.
#   tools/phone/ship-order-test.sh        exit 0 = all pass
set -uo pipefail
src=$(cd "$(dirname "$0")/../.." && pwd)
T=$(mktemp -d "${TMPDIR:-/tmp}/ship-order-test.XXXXXX"); trap '[ -n "${KEEP:-}" ] && echo "kept $T" || rm -rf "$T"' EXIT
export HOME=$T/home PHONE=$T/phone LOG=$T/log GIT_CONFIG_GLOBAL=$T/gitconfig
# The ship service runs these (tools/phone/ship.sh); its own test is tools/phone/ship-queue-test.sh.
export POWOS_SHIP_SERVICE=1
export SHIP_GATE_FIRST=1   # these tests cover the gate-then-push mode; deploy-first is the default
mkdir -p "$HOME/.cache" "$PHONE/files/shell" "$PHONE/tmp" "$PHONE/app" "$T/bin" "$HOME/Projects/android-app-dev/output"
export GUARD_WAIT_S=2 GUARD_POLL_S=1
git config --global user.email t@t; git config --global user.name t; git config --global init.defaultBranch main
ts() { perl -MTime::HiRes=time -e 'printf "%.2f", time'; }
export -f ts
# The fake APKs are zips: without zip every case fails far from the cause (11-05: a stale tier1 image).
command -v zip >/dev/null || { echo "FAIL ship-order-test.sh needs zip on PATH (fake APKs); tier1: tools/agents/tier1.sh --rebuild"; exit 2; }
# mkapk <commit> <out>: a fake APK - a zip whose assets/shell is that commit's shell
mkapk() { local d; d=$(mktemp -d); mkdir -p "$d/assets"; git archive "$1" shell | tar -x -C "$d/assets"; rm -rf "$d/assets/shell/dev" "$d/assets/shell/push.sh"; rm -f "$2"; (cd "$d" && zip -qr "$2" assets); rm -rf "$d"; }
export -f mkapk
# --- stubs on PATH: docker (install, the overrides pull, push.sh's re-exec) and adb (the fake phone) ---
cat > "$T/bin/adb" <<'EOF'
#!/bin/bash
case "$1" in
  connect|-s) exit 0 ;;
  push) shift; [ "$1" = -q ] && shift; cp "$1" "${2/\/data\/local\/tmp/$PHONE/tmp}"; exit ;;
  install) echo "REINSTALL $*" >> "$LOG"; cp "${@: -1}" "$PHONE/app/base.apk"; exit ;;
  shell|exec-out) shift; c="$*" ;;
  *) exit 0 ;;
esac
case "$c" in *powos-run.sh*) exit 0 ;; "run-as com.powos.app true") exit 0 ;; "pm path com.powos.app") echo "package:/data/app/base.apk"; exit 0 ;; esac
c=${c//\/data\/local\/tmp/$PHONE/tmp}; c=${c/run-as com.powos.app /}
c=${c//\/data\/data\/com.powos.app/$PHONE}; c=${c//\/data\/app/$PHONE/app}
case "$c" in "su -c "*) c="eval ${c#su -c }" ;; esac
case "$c" in *"mv -f shell-staging"*) echo "PUSH $(ts)" >> "$LOG" ;; *"find . -mindepth 1"*) echo "RESET $(ts)" >> "$LOG" ;; esac
cd "$PHONE" && sh -c "$c"
EOF
cat > "$T/bin/docker" <<'EOF'
#!/bin/bash
all="$*"
vol() { local want=$1 prev=""; shift; for a in "$@"; do [ "$prev" = -v ] && [ "${a##*:}" = "$want" ] && echo "${a%:*}"; prev=$a; done; }
case "$all" in
  *install-app.sh*) echo "INSTALL $(ts)" >> "$LOG"; for a in "$@"; do case "$a" in *:/powos.apk:ro) cp "${a%:/powos.apk:ro}" "$PHONE/app/base.apk" ;; esac; done; exit 0 ;;
  *SCHEMAS=*) ov=$(vol /ov "$@"); cp -R "$PHONE/files/shell" "$ov/"; cat "$PHONE/files/shell-commits.txt" > "$ov/commits.txt" 2>/dev/null; exit 0 ;;
  *POWOS_GATE_DONE=1*)
    sh=$(vol /shell "$@"); pc=""; prev=""; rest=(); seen=""
    for a in "$@"; do
      [ -n "$seen" ] && rest+=("$a")
      [ "$prev" = -e ] && case "$a" in POWOS_PUSH_COMMITS=*) pc=${a#POWOS_PUSH_COMMITS=} ;; esac
      [ "$a" = _ ] && seen=1; prev=$a
    done
    cd "$sh" && POWOS_GATE_DONE=1 POWOS_PUSH_COMMITS="$pc" exec bash push.sh "${rest[@]}" ;;
esac
exit 0
EOF
chmod +x "$T/bin/"*; export PATH="$T/bin:$PATH"
# --- the repo: origin (bare), the shipper's clone A, another agent's clone B ---
git init -q --bare "$T/origin.git"
git clone -q "$T/origin.git" "$T/seed" 2>/dev/null; cd "$T/seed"; git checkout -q -b main
mkdir -p tools/phone/verify tools/lib shell/dev shell/ui targets/android; cp "$src/tools/lib/need-docker.sh" tools/lib/
cp "$src/tools/phone/ship-apk.sh" "$src/tools/phone/ship-guard.sh" "$src/tools/phone/apk-inputs.sh" tools/phone/; cp "$src/shell/push.sh" shell/
cp "$src/tools/phone/verify/window-lock.sh" tools/phone/verify/   # ship-guard check's keyguard rule (WL_DISMISS_SH)
cat > shell/dev/gate.sh <<'EOF'
#!/bin/bash
# fake gate: logs, takes GATE_SLEEP seconds (a loaded Mac), fails on a file containing BROKEN
echo "GATE $(ts) $*" >> "$LOG"; sleep "${GATE_SLEEP:-0}"
# the gate's job machine (.58) gone: NO VERDICT, exit 75 - $HOME/gate-down for every gate, $HOME/gate-down-pre for a
# gate of named files only (push.sh --pre-gate's); $HOME/gate-broken: the gate can't run at all (exit 2, a hard error)
{ [ -e "$HOME/gate-down" ] || { [ -e "$HOME/gate-down-pre" ] && [ $# -gt 0 ]; }; } && { echo "gate: NO VERDICT - pow58 did not answer within 900 s"; exit 75; }
[ -e "$HOME/gate-broken" ] && { echo "gate: no docker" >&2; exit 2; }
for f in "$@"; do case "$f" in --*) ;; *) grep -q BROKEN "$f" 2>/dev/null && { echo "FAIL home: $f broken"; exit 1; } ;; esac; done
echo "ok all pages"
EOF
cat > targets/android/build-app.sh <<'EOF'
#!/bin/bash
# fake build: an APK (a zip with HEAD's shell as assets/shell); meanwhile another agent lands a shell commit (23:09)
echo "BUILD $(ts)" >> "$LOG"; mkapk HEAD "$HOME/Projects/android-app-dev/output/powos.apk"
[ -n "${DURING_BUILD:-}" ] && bash -c "$DURING_BUILD" >/dev/null 2>&1; echo "BUILD SUCCESSFUL"
EOF
# fake CDP: a page is alive unless the shell the phone serves (the APK's + the overrides) has a BROKEN file
cat > tools/phone/cdp.sh <<'EOF'
#!/bin/bash
{ grep -rq BROKEN "$PHONE/files/shell" 2>/dev/null || unzip -p "$PHONE/app/base.apk" 'assets/shell/ui/*' 2>/dev/null | grep -q BROKEN; } && echo false || echo true
EOF
printf '#!/bin/bash\necho "MAIL $(cat "$1")" >> "$LOG"\n' > tools/phone/user.sh
printf '#!/bin/bash\necho "screen=Asleep"\n' > tools/phone/idle.sh
printf '#!/bin/bash\n[ "${1:-}" = --remote-cmd ] && echo true; exit 0\n' > tools/phone/bindings-check.sh
printf '#!/bin/bash\ncase "$*" in *date*) echo "12-31 00:00:00" ;; *) exec adb "$@" ;; esac\n' > tools/phone/adb.sh
echo 'export const ai = "old"' > shell/ui/ai.tsx; echo 'export const x = 1' > shell/ui/other.tsx
chmod +x shell/dev/gate.sh shell/push.sh targets/android/*.sh tools/phone/*.sh
git add -A; git commit -qm base; git push -q origin main 2>/dev/null
mkapk HEAD "$PHONE/app/base.apk"   # the phone runs base's APK
git clone -q -b main "$T/origin.git" "$T/A" 2>/dev/null
git clone -q -b main "$T/origin.git" "$T/B" 2>/dev/null
landB() { (cd "$T/B" && git pull -q --rebase 2>/dev/null; echo "$1" > shell/ui/ai.tsx && git commit -qam "$2" && git push -q origin HEAD:main 2>/dev/null; git rev-parse HEAD); }
fails=0
ok() { echo "PASS $1"; }; bad() { echo "FAIL $1"; fails=$((fails+1)); }
ship() { (cd "$T/A" && git pull -q --ff-only 2>/dev/null; SHIP_APK_CURRENT=1 bash tools/phone/ship-apk.sh --silent --now) > "$T/ship.out" 2>&1; }

# 1. A commit lands during the build: gated before the install, pushed right after it without a second gate.
: > "$LOG"
export GATE_SLEEP=2 DURING_BUILD="cd $T/B && echo 'export const ai = \"new\"' > shell/ui/ai.tsx && echo 'export const x = 2' > shell/ui/other.tsx && git commit -qam newer && git push -q origin HEAD:main"
ship; rc=$?
i=$(grep -n '^INSTALL' "$LOG" | cut -d: -f1); p=$(grep -n '^PUSH' "$LOG" | tail -1 | cut -d: -f1)
pg=$(grep -n '^GATE .* ui/ai.tsx' "$LOG" | head -1 | cut -d: -f1)
[ $rc -eq 0 ] && [ -n "$i" ] && [ -n "$pg" ] && [ "$pg" -lt "$i" ] && ok "pre-gate ran before the install" || { bad "pre-gate before install (rc $rc)"; cat "$LOG" "$T/ship.out"; }
r=$(grep -n '^RESET' "$LOG" | head -1 | cut -d: -f1)
[ -n "$r" ] && [ "$r" -lt "$i" ] && [ "$(grep -c '^RESET' "$LOG")" = 1 ] && ok "overrides reset BEFORE the install, never after" || { bad "reset order"; cat "$LOG"; }
[ -z "$(sed -n "$((i+1)),\$p" "$LOG" | grep '^GATE')" ] && ok "no gate between install and re-push" || { bad "a gate ran after the install"; cat "$LOG"; }
gap=$(awk '/^INSTALL/{i=$2} /^PUSH/{p=$2} END{printf "%.1f", p-i}' "$LOG")
awk -v g="$gap" 'BEGIN{exit !(g < 2)}' && ok "old-shell window ${gap}s (gate takes ${GATE_SLEEP}s)" || bad "old-shell window ${gap}s"
grep -q '"new"' "$PHONE/files/shell/ui/ai.tsx" 2>/dev/null && ok "phone has origin's newer ai.tsx" || bad "newer ai.tsx not on the phone"
grep -q "^ui/ai.tsx $(cd "$T/B" && git rev-parse HEAD)$" "$PHONE/files/shell-commits.txt" 2>/dev/null && ok "phone records ai.tsx's commit" || { bad "commit record"; cat "$PHONE/files/shell-commits.txt"; }
[ "$(grep -c '^PUSH' "$LOG")" = 1 ] && grep -q 'x = 2' "$PHONE/files/shell/ui/other.tsx" && ok "every file the APK has differently, in ONE push" || { bad "one-set push"; cat "$LOG"; }
grep -q "every page booted" "$T/ship.out" && ok "pages checked after the install" || { bad "no boot check"; cat "$T/ship.out"; }

# 2. The newer set doesn't load: no install, and why.
: > "$LOG"; rm -f "$HOME/.cache/powos-installed-commit"; export GATE_SLEEP=0
export DURING_BUILD="cd $T/B && git pull -q --rebase && echo BROKEN > shell/ui/ai.tsx && git commit -qam broken && git push -q origin HEAD:main"
ship; rc=$?
[ $rc -eq 3 ] && ! grep -q '^INSTALL' "$LOG" && grep -q "REFUSED - not installing" "$T/ship.out" && ok "failed pre-gate refuses the install" || { bad "failed pre-gate (rc $rc)"; cat "$LOG" "$T/ship.out"; }
unset DURING_BUILD
landB 'export const ai = "fixed"' fix >/dev/null

# 2b. 11-10: the gate gives no verdict (gate.sh exit 75: its job machine didn't answer) - ship-apk exits 75 DEFERRED,
#     never "REFUSED - this commit's shell doesn't load": nothing built or installed, no boot-timeout retry. Then the
#     same for a no-verdict pre-gate of the newer shell files (built, kept, not installed).
: > "$LOG"; rm -f "$HOME/.cache/powos-installed-commit"; touch "$HOME/gate-down"
ship; rc=$?; rm -f "$HOME/gate-down"
[ $rc -eq 75 ] && ! grep -q '^BUILD\|^INSTALL' "$LOG" && [ "$(grep -c '^GATE' "$LOG")" = 1 ] && grep -q "DEFERRED - no gate verdict" "$T/ship.out" &&
  ! grep -q "REFUSED\|doesn't load" "$T/ship.out" && ok "no gate verdict on HEAD: DEFERRED (75), nothing built or installed" || { bad "no-verdict head gate (rc $rc)"; cat "$LOG" "$T/ship.out"; }
: > "$LOG"; touch "$HOME/gate-down-pre"
export DURING_BUILD="cd $T/B && git pull -q --rebase && echo 'export const ai = \"nv\"' > shell/ui/ai.tsx && git commit -qam nv && git push -q origin HEAD:main"
ship; rc=$?; rm -f "$HOME/gate-down-pre"; unset DURING_BUILD
[ $rc -eq 75 ] && grep -q '^BUILD' "$LOG" && ! grep -q '^INSTALL' "$LOG" && grep -q "DEFERRED - no gate verdict" "$T/ship.out" &&
  ! grep -q "REFUSED\|pre-gate failed" "$T/ship.out" && ok "no gate verdict on the newer shell files: DEFERRED (75), not installed" || { bad "no-verdict pre-gate (rc $rc)"; cat "$LOG" "$T/ship.out"; }
# 2c. The gate can't run (gate.sh exit 2: no docker, a bad argument) - a hard REFUSAL with the gate's own message,
#     never deferred and never "this commit's shell doesn't load".
: > "$LOG"; rm -f "$HOME/.cache/powos-installed-commit"; touch "$HOME/gate-broken"
ship; rc=$?; rm -f "$HOME/gate-broken"
[ $rc -eq 3 ] && ! grep -q '^BUILD\|^INSTALL' "$LOG" && grep -q "REFUSED - the gate couldn't run: gate: no docker" "$T/ship.out" &&
  ! grep -q "DEFERRED\|doesn't load" "$T/ship.out" && ok "gate can't run (2): REFUSED with its message, not deferred" || { bad "gate rc 2 (rc $rc)"; cat "$LOG" "$T/ship.out"; }
landB 'export const ai = "fixed"' "back to fixed" >/dev/null   # origin's ai.tsx as case 3 expects it

# 3. The phone's copy is from a commit the pusher's base lacks.
(cd "$T/A" && git pull -q --ff-only 2>/dev/null); base=$(cd "$T/A" && git rev-parse HEAD)
C=$(landB 'export const ai = "C"' C)
(cd "$T/B/shell" && ./push.sh --vpn --silent ui/ai.tsx) >/dev/null 2>&1   # B pushes C's ai.tsx
D=$(landB 'export const ai = "fixed"' "revert C")   # origin's ai.tsx is A's again: the origin check alone passes A
out=$(cd "$T/A/shell" && ./push.sh --vpn --silent ui/ai.tsx 2>&1); rc=$?
[ $rc -ne 0 ] && grep -q "ui/ai.tsx on the phone is from ${C:0:9} (newer than your base): rebase first" <<<"$out" && ok "older base refused" || { bad "older base not refused (rc $rc)"; echo "$out"; }
grep -q '"C"' "$PHONE/files/shell/ui/ai.tsx" && ok "phone kept the newer copy" || bad "phone's copy overwritten"
out=$(cd "$T/A/shell" && ./push.sh --vpn --silent --force ui/ai.tsx 2>&1); rc=$?
[ $rc -eq 0 ] && grep -q "pushing anyway (--force)" <<<"$out" && ok "--force pushes anyway" || { bad "--force (rc $rc)"; echo "$out"; }
(cd "$T/B/shell" && ./push.sh --vpn --silent ui/ai.tsx) >/dev/null 2>&1   # record: D (B's HEAD has it)
(cd "$T/A" && git pull -q --ff-only 2>/dev/null)
out=$(cd "$T/A/shell" && ./push.sh --vpn --silent ui/ai.tsx 2>&1); rc=$?
[ $rc -eq 0 ] && ok "rebased base pushes" || { bad "rebased push refused (rc $rc)"; echo "$out"; }

# 4. A stamp is only for exactly its file set and tree.
st=$(cd "$T/A/shell" && ./push.sh --pre-gate ui/ai.tsx 2>&1 | sed -n 's/^pre-gated //p')
out=$(cd "$T/A/shell" && ./push.sh --vpn --pre-gated="$st" --silent ui/ai.tsx ui/other.tsx 2>&1); rc=$?
[ $rc -ne 0 ] && grep -q "isn't a gate result for exactly these files" <<<"$out" && ok "stamp for another file set refused" || { bad "stamp mismatch (rc $rc)"; echo "$out"; }
: > "$LOG"
out=$(cd "$T/A/shell" && ./push.sh --vpn --pre-gated="$st" --silent ui/ai.tsx 2>&1); rc=$?
[ $rc -eq 0 ] && ! grep -q '^GATE' "$LOG" && ok "matching stamp pushes ungated" || { bad "matching stamp (rc $rc)"; echo "$out"; }
# 5. The new APK's home doesn't boot: the whole snapshot (previous APK + its exact overrides) comes back, the coder is told.
(cd "$T/A" && git pull -q --ff-only 2>/dev/null)
mkapk HEAD "$PHONE/app/base.apk"; git -C "$T/A" rev-parse HEAD > "$HOME/.cache/powos-installed-commit"
prev=$(cat "$HOME/.cache/powos-installed-commit"); before=$(cd "$PHONE/files" && find shell -type f | sort | xargs cat | shasum)
cp "$PHONE/app/base.apk" "$T/prev.apk"
landB 'BROKEN at runtime' "runtime-broken" >/dev/null   # the HEAD gate (no files) passes it; the phone won't boot it
: > "$LOG"; ship; rc=$?
[ $rc -eq 6 ] && grep -q "ROLLING BACK" "$T/ship.out" && ok "a page that doesn't boot rolls back (exit 6)" || { bad "rollback (rc $rc)"; cat "$T/ship.out"; }
grep -q '^REINSTALL install -r -d' "$LOG" && cmp -s "$PHONE/app/base.apk" "$T/prev.apk" && ok "previous APK reinstalled (-r -d)" || { bad "previous APK"; cat "$LOG"; }
[ "$(cd "$PHONE/files" && find shell -type f | sort | xargs cat | shasum)" = "$before" ] && ok "old overrides restored exactly" || bad "overrides differ"
[ "$(cat "$HOME/.cache/powos-installed-commit")" = "$prev" ] && ok "installed-commit record put back" || bad "installed record"
grep -q '^MAIL.*rolled.*back' "$LOG" && ok "coder told" || bad "no mail"

# 6. (b) 2026-10-30 f0b895fa: the APK is built from an OLDER commit than the shell the service already put live, and
#    its re-apply after the install can't bring that shell (here: origin unreachable, so push.sh refuses the file as
#    "not origin's version"). The install reset the overrides, so the phone runs the APK's own shell: ship-apk must go
#    on (retry, WARNING, boot check) and tell the service so (apk/shell-tip = its own build) - tools/phone/ship.sh then
#    re-applies the newer shell itself (ship-queue-test.sh case 13). Old ship-apk: the refused push ended it under
#    set -e (rc 1, no boot check) and the service went on reporting S live.
landB 'export const ai = "ok6"' "fix6" >/dev/null
(cd "$T/A" && git pull -q --ff-only 2>/dev/null); R=$(git -C "$T/A" rev-parse HEAD)
S=$(landB 'export const ai = "S6"' "shell S6")
(cd "$T/B/shell" && ./push.sh --vpn --silent ui/ai.tsx) >/dev/null 2>&1   # the service pushed S's shell: live = S
export SHIP_DIR=$T/q; mkdir -p "$SHIP_DIR/apk"; echo "$S" > "$SHIP_DIR/live"
grep -q '"S6"' "$PHONE/files/shell/ui/ai.tsx" && ok "S6 live on the phone before the APK" || bad "S6 not pushed"
git -C "$T/A" fetch -q origin "$S" 2>/dev/null; git -C "$T/A" remote set-url origin "$T/unreachable.git"   # S's objects, a stale ref
: > "$LOG"; (cd "$T/A" && SHIP_APK_CURRENT=1 bash tools/phone/ship-apk.sh --silent --now) > "$T/ship.out" 2>&1; rc=$?
[ $rc -eq 0 ] && grep -q '^INSTALL' "$LOG" && ok "APK from the older commit ${R:0:9} installed" || { bad "install (rc $rc)"; echo "--- ship.out"; cat "$T/ship.out"; echo "--- log"; cat "$LOG"; }
grep -q "every page booted" "$T/ship.out" && ! grep -q '"S6"' "$PHONE/files/shell/ui/ai.tsx" 2>/dev/null && ok "the install reset S6; ship-apk went on to the boot check" || { bad "after the install"; cat "$T/ship.out"; }
[ "$(cat "$SHIP_DIR/apk/shell-tip" 2>/dev/null)" = "$R" ] && ok "the service is told the phone runs the APK's own shell (${R:0:9}), not S" || bad "shell-tip: $(cat "$SHIP_DIR/apk/shell-tip" 2>/dev/null)"
git -C "$T/A" remote set-url origin "$T/origin.git"
# ...and with origin reachable, a shell landing during the build is re-applied from origin's CURRENT tip, and that
# tip is what the service records as the phone's shell.
(cd "$T/A" && git pull -q --ff-only 2>/dev/null); rm -f "$HOME/.cache/powos-installed-commit"
export DURING_BUILD="cd $T/B && git pull -q --rebase && echo 'export const ai = \"S7\"' > shell/ui/ai.tsx && git commit -qam S7 && git push -q origin HEAD:main"
: > "$LOG"; (cd "$T/A" && SHIP_APK_CURRENT=1 bash tools/phone/ship-apk.sh --silent --now) > "$T/ship.out" 2>&1; rc=$?; unset DURING_BUILD
S7=$(git -C "$T/B" rev-parse HEAD)
grep -q '"S7"' "$PHONE/files/shell/ui/ai.tsx" 2>/dev/null && [ "$(cat "$SHIP_DIR/apk/shell-tip" 2>/dev/null)" = "$S7" ] &&
  ok "re-applied from origin's current tip, recorded as the phone's shell" || { bad "re-apply from the tip (rc $rc)"; cat "$T/ship.out"; }
# 7. Origin advances only APK widget assets while A builds: no shell push means stamp A, not B.
(cd "$T/A" && git pull -q --ff-only 2>/dev/null); A7=$(git -C "$T/A" rev-parse HEAD)
export DURING_BUILD="cd $T/B && git pull -q --rebase && mkdir -p targets/android/app/assets/widgets && echo widget > targets/android/app/assets/widgets/example.owl && git add targets && git commit -qm widget && git push -q origin HEAD:main"
: > "$LOG"; ship; rc=$?; unset DURING_BUILD
B7=$(git -C "$T/B" rev-parse HEAD)
[ $rc = 0 ] && [ "$A7" != "$B7" ] && ! grep -q '^PUSH' "$LOG" &&
  [ "$(cat "$SHIP_DIR/apk/shell-tip")" = "$A7" ] &&
  [ "$(cat "$HOME/.cache/powos-installed-commit")" = "$A7" ] &&
  ok "APK-only origin advance: no push, actual APK shell stamp A (B still uninstalled)" ||
  { bad "APK-only origin advance stamp (rc $rc)"; cat "$T/ship.out"; }
unset SHIP_DIR

[ $fails -eq 0 ] && echo "all pass" || echo "$fails failed"
exit $fails
