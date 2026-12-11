#!/bin/bash
# Hermetic test of the ship service (tools/phone/ship.sh) and the one-shipper guards in ship-apk.sh / shell/push.sh:
# a fake origin (bare repo), an agent's clone B, this tree's ship.sh + ship-apk.sh + push.sh, stubs for the gate,
# docker, adb (a folder as the phone's app data), user.sh (mail) and an APK ship that only records itself. Temp HOME:
# nothing reaches the real phone, docker, launchd or ~/.cache.
#   tools/phone/ship-queue-test.sh        exit 0 = all pass
set -uo pipefail
src=$(cd "$(dirname "$0")/../.." && pwd)
T=$(mktemp -d "${TMPDIR:-/tmp}/ship-queue-test.XXXXXX")
export HOME=$T/home PHONE=$T/phone LOG=$T/log GIT_CONFIG_GLOBAL=$T/gitconfig SHIP_DIR=$T/home/.cache/powos-ship-queue
export SHIP_QUIET_S=2 SHIP_QUIET_SHELL_S=2 SHIP_POLL_S=0.2
export SHIP_GATE_FIRST=1   # these tests cover the gate-then-push mode; deploy-first is the default
# The rooted deploy's inputs (ship.sh rooted_inputs): derived from the real rooted.sh/powos-deploy.sh by
# tools/phone/rooted-inputs.py, which this tree lacks (its rooted.sh is a stub) - without this the fallback counts all
# of targets/android, so an APK-only change (targets/android/app) also started a rooted deploy. Name them instead.
export SHIP_ROOTED_INPUTS="targets/android/rooted targets/android/session"
# The phone's VPN link (ship.sh phone_offline): $HOME/phone-offline = adb.sh --vpn-state's rc 69 (handshake stale).
export SHIP_PHONE_STATE=$T/bin/phone-state SHIP_OFFLINE_POLL_S=1
# The gate's job machine (.58): $HOME/gate-down = it doesn't answer - the gate stub exits 75 (NO VERDICT), and the
# service's probe (ship.sh gate_up, SHIP_GATE_PROBE) says it's still gone.
export SHIP_GATE_PROBE=$T/bin/gate-probe SHIP_GATE_PROBE_S=0
unset POWOS_SHIP_SERVICE SHIP_AGENT
Q=$SHIP_DIR
stop_runner() { local p; p=$(cat "$Q/runner.lock/pid" 2>/dev/null) && kill "$p" 2>/dev/null; pkill -f "$T/" 2>/dev/null; }
trap 'stop_runner; rm -rf "$T"' EXIT
mkdir -p "$HOME/.cache" "$PHONE/files/shell" "$PHONE/tmp" "$T/bin"
git config --global user.email t@t; git config --global user.name t; git config --global init.defaultBranch main
cat > "$T/bin/adb" <<'EOF'
#!/bin/bash
case "$1" in
  connect|-s) exit 0 ;;
  push) shift; [ "$1" = -q ] && shift; cp "$1" "${2/\/data\/local\/tmp/$PHONE/tmp}"; exit ;;
  shell|exec-out) shift; c="$*" ;;
  *) exit 0 ;;
esac
case "$c" in *powos-run.sh*) exit 0 ;; "run-as com.powos.app true") exit 0 ;; esac
c=${c//\/data\/local\/tmp/$PHONE/tmp}; c=${c/run-as com.powos.app /}
case "$c" in *"mv -f shell-staging"*) echo "PUSH" >> "$LOG" ;; *"find . -mindepth 1"*|*"rm -f files/shell/"*) echo "RESET" >> "$LOG" ;; esac
cd "$PHONE" && sh -c "$c"
EOF
cat > "$T/bin/docker" <<'EOF'
#!/bin/bash
all="$*"
vol() { local want=$1 prev=""; shift; for a in "$@"; do [ "$prev" = -v ] && [ "${a##*:}" = "$want" ] && echo "${a%:*}"; prev=$a; done; }
case "$all" in
  *SCHEMAS=*) ov=$(vol /ov "$@"); cp -R "$PHONE/files/shell" "$ov/"; cat "$PHONE/files/shell-commits.txt" > "$ov/commits.txt" 2>/dev/null; exit 0 ;;
  *POWOS_GATE_DONE=1*)
    sh=$(vol /shell "$@"); pc=""; prev=""; rest=(); seen=""
    for a in "$@"; do
      [ -n "$seen" ] && rest+=("$a")
      [ "$prev" = -e ] && case "$a" in POWOS_PUSH_COMMITS=*) pc=${a#POWOS_PUSH_COMMITS=} ;; POWOS_PUSH_LAYER=*) pl=${a#POWOS_PUSH_LAYER=} ;; esac
      [ "$a" = _ ] && seen=1; prev=$a
    done
    cd "$sh" && POWOS_GATE_DONE=1 POWOS_PUSH_COMMITS="$pc" POWOS_PUSH_LAYER="${pl:-}" exec bash push.sh "${rest[@]}" ;;
esac
exit 0
EOF
printf '#!/bin/bash\n[ ! -e "$HOME/gate-down" ]\n' > "$T/bin/gate-probe"
printf '#!/bin/bash\n[ -e "$HOME/phone-offline" ] && { echo vpn=offline handshake=1913s; exit 69; }; echo vpn=up\n' > "$T/bin/phone-state"
chmod +x "$T/bin/"*; export PATH="$T/bin:$PATH"
git init -q --bare "$T/origin.git"
git clone -q "$T/origin.git" "$T/seed" 2>/dev/null; cd "$T/seed"; git checkout -q -b main
mkdir -p tools/phone tools/lib shell/dev shell/ui targets/android/app; cp "$src/tools/lib/need-docker.sh" tools/lib/
cp "$src/tools/phone/ship.sh" "$src/tools/phone/ship-apk.sh" "$src/tools/phone/apk-inputs.sh" tools/phone/; cp "$src/shell/push.sh" shell/
mv tools/phone/ship-apk.sh tools/phone/ship-apk.real.sh
# The APK ship: records itself (tree, flags, service mark) and the installed commit, as the real one does.
# It holds the ship lock, as the real one does, and waits while $HOME/hold-apk exists (a build / an idle wait).
cat > tools/phone/ship-apk.sh <<'EOF'
#!/bin/bash
l=$HOME/.cache/powos-ship.lock; mkdir "$l" && echo "apk pid $$ x" > "$l/who"
trap 'rm -rf "$l"; [ "$(cat "$SHIP_DIR/installing" 2>/dev/null)" = $$ ] && rm -f "$SHIP_DIR/installing"' EXIT
echo "APKSTART $(git rev-parse HEAD)" >> "$LOG"
# $HOME/gate-down: its gate on HEAD got no verdict (gate.sh exit 2) - ship-apk's DEFERRED exit 75, nothing built/installed
[ -e "$HOME/gate-down" ] && { echo "gate: NO VERDICT - pow58 did not answer within 900 s"; echo "ship-apk: DEFERRED - no gate verdict: the gate's machine didn't answer" >&2; exit 75; }
# $HOME/apk-link-drop N: the phone's adb link drops before the install N more times (ship-apk's snapshot refusal, rc 3)
if [ -s "$HOME/apk-link-drop" ]; then d=$(cat "$HOME/apk-link-drop"); echo $((d-1)) > "$HOME/apk-link-drop"; [ "$d" -le 1 ] && rm -f "$HOME/apk-link-drop"
  echo "APKLINKDROP" >> "$LOG"; echo "adb.sh: phone unavailable after reconnect; not caching device state" >&2
  echo "ship-apk: REFUSED - couldn't snapshot the phone's current APK + overrides (above): not installing without a way back (APK built, kept)" >&2; exit 3; fi
# --publish-only (the phone offline): gated + built = published to PowApps, the copy kept for the install; exit 9.
case " $* " in *" --publish-only "*) [ -e "$HOME/build-fail" ] && { echo "ship-apk: REFUSED - build-app.sh failed" >&2; exit 5; }
  mkdir -p "$SHIP_DIR/published"; echo 4242 > "$SHIP_DIR/published/ver"; git rev-parse HEAD > "$SHIP_DIR/published/commit"
  echo "APKPUBLISH $(git rev-parse HEAD) $*" >> "$LOG"; exit 9 ;; esac
while [ -e "$HOME/hold-apk" ]; do sleep 0.3; done
until mkdir "$l/phone" 2>/dev/null; do sleep 0.3; done
# the installing mark + the pause flag, as the real one; APK_INSTALL_S: how long the install takes
echo $$ > "$SHIP_DIR/installing"; [ -e "$SHIP_DIR/paused" ] && exit 7
sleep "${APK_INSTALL_S:-0}"
echo "APK $(git rev-parse HEAD) svc=${POWOS_SHIP_SERVICE:-} $*" >> "$LOG"; git rev-parse HEAD > "$HOME/.cache/powos-installed-commit"
# $HOME/apk-stale-shell: its re-apply of origin's newer shell didn't land (f0b895fa, 2026-10-30) - the install reset
# the overrides newer than this build and the phone runs this APK's own copies; it tells the service so, as the real
# one does (apk/shell-tip = its own build). Otherwise it says nothing: the service then takes the APK's own commit.
if [ -e "$HOME/apk-stale-shell" ]; then
  o=$(git ls-remote origin refs/heads/main | cut -f1)
  git diff --name-only HEAD "$o" -- shell 2>/dev/null | sed 's|^shell/||' | while read -r f; do rm -f "$PHONE/files/shell/$f"; done
  echo "APKSTALE" >> "$LOG"; [ -d "$SHIP_DIR/apk" ] && git rev-parse HEAD > "$SHIP_DIR/apk/shell-tip"
fi
rm -rf "$l"
EOF
cat > shell/dev/gate.sh <<'EOF'
#!/bin/bash
echo "GATE $*" >> "$LOG"
[ -e "$HOME/gate-down" ] && { echo "gate: NO VERDICT - pow58 did not answer within 900 s, and the hub cannot pass the full gate"; exit 75; }
# $HOME/gate-broken: the gate can't run (exit 2: no docker, a bad argument) - a hard refusal, never deferred
[ -e "$HOME/gate-broken" ] && { echo "gate: no docker" >&2; exit 2; }
for f in "$@"; do case "$f" in --*) ;; *) grep -q BROKEN "$f" 2>/dev/null && { echo "FAIL home: $f broken"; exit 1; } ;; esac; done
echo "ok all pages"
EOF
# bindings-check stub: --needs reports what the fake phone's module lacks ($HOME/device-lacks: "needs x powos-x <what>"
# lines) until apps/x is installed on it ($HOME/published-x).
cat > tools/phone/bindings-check.sh <<'EOF'
#!/bin/bash
[ "${1:-}" = --remote-cmd ] && { echo true; exit 0; }
# $HOME/schemas-offline: the schemas can't be read - adb.sh found the phone off the VPN (11-06 14:39, rc 11 "(unreadable)").
case " $* " in *" --needs "*) [ -e "$HOME/schemas-offline" ] && { echo "adb.sh: phone offline: its WireGuard handshake is 494s old (> 180s) - not running adb" >&2; exit 69; } ;; esac
case " $* " in *" --needs "*) [ -f "$HOME/device-lacks" ] && [ ! -e "$HOME/published-x" ] && cat "$HOME/device-lacks" ;; esac
exit 0
EOF
# A vendored app: apps/x/module's bindings are shell/vendor/powos-x.js (VERSIONS "generated"); this tree's vendor.sh,
# its generator a copy of the committed file (VENDOR_GEN) - $HOME/vendor-bad makes it differ.
mkdir -p apps/x/module/src shell/vendor; echo 'fn a() {}' > apps/x/module/src/lib.rs; echo 'export const x = 0' > shell/vendor/powos-x.js
printf 'powos-x.js  generated  apps/x: test bindings\n' > shell/vendor/VERSIONS; cp "$src/apps/vendor.sh" apps/
printf '#!/bin/bash\n[ -e "$HOME/vendor-bad" ] && exit 1; cp shell/vendor/powos-x.js "$3"\n' > "$T/bin/vendor-gen"; chmod +x "$T/bin/vendor-gen"
export VENDOR_GEN=$T/bin/vendor-gen
printf '#!/bin/bash\necho "MAIL $(cat "$1")" >> "$LOG"\n' > tools/phone/user.sh
printf '.claude/\n' > .gitignore
echo 'export const a = 0' > shell/ui/a.tsx; echo 'export const b = 0' > shell/ui/b.tsx; echo 'export const old = 0' > shell/ui/old.tsx
echo 'class Main' > targets/android/app/Main.kt
# apps tier stubs: build/install just log (an app = apps/<name>/ with a powos-app.json)
mkdir -p apps/x; echo '{}' > apps/x/powos-app.json; echo 0 > apps/x/f.txt
printf '#!/bin/bash\necho "APPBUILD $*" >> "$LOG"\n' > apps/build.sh
# $HOME/publish-fail: the publish fails; else the fake phone has the app's module now ($HOME/published-<app>).
printf '#!/bin/bash\n[ -e "$HOME/publish-fail" ] && { echo "APPINSTALL-FAIL $*" >> "$LOG"; echo "publish: module rejected"; exit 5; }\necho "APPINSTALL $*" >> "$LOG"; touch "$HOME/published-$1"\n' > apps/install.sh
# rooted.sh deploy stub: records its tip + args (an input of it: targets/android/session/*)
mkdir -p targets/android/rooted targets/android/session; echo 0 > targets/android/session/powos-app-quit
printf '#!/bin/bash\necho "ROOTED $(git rev-parse HEAD) svc=${POWOS_SHIP_SERVICE:-} $*" >> "$LOG"\n' > targets/android/rooted/rooted.sh
# units_gate's checks (the real ones read this repo's units/): pass here - the rooted deploy itself is what's tested.
mkdir -p test/tier1; for t in test-units-registry.py test-powos-dispatch.py; do echo 'print("ok")' > "test/tier1/$t"; done
# publish-shell stub: the pull phones' shell bundle (offline_shell_publish) - records its tip.
printf '#!/bin/bash\necho "PULLSHELL $(git rev-parse HEAD)" >> "$LOG"\n' > targets/android/publish-shell.sh
chmod +x tools/phone/*.sh shell/dev/gate.sh shell/push.sh apps/*.sh targets/android/rooted/rooted.sh targets/android/publish-shell.sh
git add -A; git commit -qm base; git push -q origin main 2>/dev/null
git rev-parse HEAD > "$HOME/.cache/powos-installed-commit"   # the phone runs base's APK
git clone -q -b main "$T/origin.git" "$T/B" 2>/dev/null
cd "$T/B"
fails=0
ok() { echo "PASS $1"; }; bad() { echo "FAIL $1"; fails=$((fails+1)); }
land() { git pull -q --rebase 2>/dev/null; printf '%s\n' "$2" > "$1"; git add -A; git commit -qm "$3"; git push -q origin HEAD:main 2>/dev/null; }
req() { SHIP_REQUESTER=B bash tools/phone/ship.sh request "$@" > "$T/req.out" 2>&1; }
# drained [s]: every request served within s seconds.
drained() { for _ in $(seq "$(( ${1:-40} * 5 ))"); do ls "$Q"/*.req >/dev/null 2>&1 || return 0; sleep 0.2; done; return 1; }
tip() { git -C "$T/B" rev-parse origin/main; }

# 1. Two shell pushes 1 s apart, two requests: ONE push of both files, both notes in one notification, tip recorded.
: > "$LOG"
land shell/ui/a.tsx 'export const a = 1' "a1"; req --note "A is new"
sleep 1; land shell/ui/b.tsx 'export const b = 1' "b1"; req --note "B is new"; t1=$(tip)
grep -q "nothing else to do" "$T/req.out" && ok "request returns at once" || { bad "request"; cat "$T/req.out"; }
drained && ok "both requests served" || { bad "requests left"; cat "$Q/runner.log"; }
[ "$(grep -c '^PUSH' "$LOG")" = 1 ] && ok "one push for two requests" || { bad "pushes: $(grep -c '^PUSH' "$LOG")"; cat "$LOG" "$Q/runner.log"; }
grep -q 'a = 1' "$PHONE/files/shell/ui/a.tsx" && grep -q 'b = 1' "$PHONE/files/shell/ui/b.tsx" && ok "phone has both files" || bad "files on the phone"
grep -q '"note":"A is new; B is new"' "$PHONE/files/shell-push.json" && ok "notes combined" || { bad "note"; cat "$PHONE/files/shell-push.json"; }
[ "$(cat "$Q/live" 2>/dev/null)" = "$t1" ] && ok "live = origin's tip" || bad "live record"
grep -q '^APK' "$LOG" && bad "an APK for shell-only" || ok "no APK for shell-only"

# 2. Kotlin changed + a shell file: the shell file goes at once, then one APK ship from the tip, as the service.
: > "$LOG"
land targets/android/app/Main.kt 'class Main2' "kt"; land shell/ui/a.tsx 'export const a = 2' "a2"; req --silent; t2=$(tip)
drained && ok "APK request served" || bad "APK request left"
grep -q "^APK $t2 svc=1 --silent" "$LOG" && ok "ship-apk from the tip, by the service" || { bad "APK call"; cat "$LOG"; }
[ "$(grep -m1 -E '^(PUSH|APK )' "$LOG")" = PUSH ] && ok "shell pushed before the APK" || { bad "no shell push first"; cat "$LOG"; }
[ "$(cat "$HOME/.cache/powos-installed-commit")" = "$t2" ] && [ "$(cat "$Q/live")" = "$t2" ] && ok "installed + live recorded" || bad "installed record"

# 2b. While an APK builds / waits for idle, a later shell fix is pushed at once and its request is done; the Kotlin
#     request waits for the install.
: > "$LOG"; touch "$HOME/hold-apk"
land targets/android/app/Main.kt 'class Main3' "kt3"; req --note "K"; tk=$(tip)
for _ in $(seq 100); do grep -q '^APKSTART' "$LOG" && break; sleep 0.2; done
land shell/ui/b.tsx 'export const b = 2' "b2"; req --note "B quick"; t3=$(tip)
for _ in $(seq 75); do grep -q 'b = 2' "$PHONE/files/shell/ui/b.tsx" && break; sleep 0.2; done
grep -q 'b = 2' "$PHONE/files/shell/ui/b.tsx" && ! grep -q '^APK ' "$LOG" && ok "shell pushed beside the APK ship" || { bad "shell waited for the APK"; cat "$LOG" "$Q/runner.log"; }
grep -q '"note":"B quick"' "$PHONE/files/shell-push.json" && ok "its note alone" || { bad "note"; cat "$PHONE/files/shell-push.json"; }
[ "$(ls "$Q"/*.req 2>/dev/null | wc -l | tr -d ' ')" = 2 ] && ok "both requests wait for the install (B sits on K)" || { bad "requests left: $(ls "$Q"/*.req 2>/dev/null)"; }
rm -f "$HOME/hold-apk"
drained && grep -q "^APK $tk svc=1 --note K\$" "$LOG" && ok "APK installed with K's note only, requests done" || { bad "APK not done"; cat "$LOG" "$Q/runner.log"; }

# 2c. f252: the shell work is done (no request left) while the APK ship is still out and ends afterwards: the runner
#     stays for it, records it (shipped.log, requests done) and only then leaves.
: > "$LOG"; touch "$HOME/hold-apk"
land targets/android/app/Main.kt 'class Main4' "kt4"; req --note "K4"; t4=$(tip)
for _ in $(seq 100); do grep -q '^APKSTART' "$LOG" && break; sleep 0.2; done
mkdir -p "$Q/done"; for r in "$Q"/*.req; do [ -f "$r" ] && mv "$r" "$Q/done/c2c-$(basename "$r")"; done
sleep 2   # the runner would have left by now (idle, APK out)
[ -d "$Q/runner.lock" ] && ok "runner stays while the APK ship is out" || bad "runner left with the APK out"
rm -f "$HOME/hold-apk"
for _ in $(seq 75); do grep -q "${t4:0:9} apk" "$Q/shipped.log" 2>/dev/null && break; sleep 0.2; done
grep -q "${t4:0:9} apk" "$Q/shipped.log" && grep -q "${t4:0:9}: APK installed" "$Q/runner.log" && ok "APK ending after the shell work is recorded" || { bad "APK not recorded"; cat "$Q/runner.log"; }
for _ in $(seq 50); do [ -d "$Q/runner.lock" ] || break; sleep 0.2; done
[ ! -d "$Q/runner.lock" ] && ok "runner left after recording" || bad "runner still running"

# 3. The verify lock holds a shell ship; a deleted file is reset on the phone.
: > "$LOG"; mkdir "$HOME/.cache/powos-verify.lock"; echo "verify-queue test" > "$HOME/.cache/powos-verify.lock/who"
cp shell/ui/old.tsx "$PHONE/files/shell/ui/old.tsx"   # an override of it is live
git rm -q shell/ui/old.tsx; land shell/ui/b.tsx 'export const b = 3' "b3 + rm old"; req --note "B again"
sleep $((SHIP_QUIET_S + 1))
grep -q '^PUSH' "$LOG" && bad "pushed while the verify lock was held" || ok "waits for the verify lock"
rm -rf "$HOME/.cache/powos-verify.lock"
drained && grep -q '^PUSH' "$LOG" && ok "ships once it's free" || bad "not shipped after the lock"
[ ! -e "$PHONE/files/shell/ui/old.tsx" ] && ok "deleted file reset on the phone" || bad "old.tsx still overridden"

# 4. A request from an unpushed commit is refused.
echo 'export const a = 9' > shell/ui/a.tsx; git commit -qam local
req --note x; rc=$?
[ $rc = 3 ] && grep -q "push it first" "$T/req.out" && ok "unpushed request refused" || { bad "unpushed request rc $rc"; cat "$T/req.out"; }
git reset -q --hard origin/main

# 5. The guards: agents can't ship by hand; --direct from the tip works and is logged; --direct behind is refused.
out=$(cd shell && ./push.sh --vpn --note x ui/a.tsx 2>&1); rc=$?
[ $rc = 3 ] && grep -q "agents don't ship" <<<"$out" && ok "push.sh refused outside the service" || { bad "push.sh guard rc $rc"; echo "$out"; }
out=$(cd shell && ./push.sh --vpn --direct --note x ui/a.tsx 2>&1); rc=$?
[ $rc = 0 ] && grep -q 'push.sh --direct' "$Q/direct.log" && ok "push.sh --direct pushes, logged" || { bad "--direct rc $rc"; echo "$out"; }
out=$(cd shell && ./push.sh --errors 2>&1); rc=$?
[ $rc = 0 ] && ok "--errors needs no service" || { bad "--errors rc $rc"; echo "$out"; }
git checkout -q HEAD~1
out=$(cd shell && ./push.sh --vpn --direct --note x ui/a.tsx 2>&1); rc=$?
[ $rc = 3 ] && grep -q "isn't origin" <<<"$out" && ok "--direct behind the tip refused" || { bad "--direct behind rc $rc"; echo "$out"; }
git checkout -q main
out=$(SHIP_APK_CURRENT=1 bash tools/phone/ship-apk.real.sh --note x 2>&1); rc=$?
[ $rc = 3 ] && grep -q "agents don't ship" <<<"$out" && ok "ship-apk refused outside the service" || { bad "ship-apk guard rc $rc"; echo "$out"; }
git checkout -q HEAD~1   # behind: logged, then refused before any build
out=$(SHIP_APK_CURRENT=1 bash tools/phone/ship-apk.real.sh --direct --note x 2>&1); rc=$?
[ $rc = 3 ] && grep -q 'ship-apk --direct' "$Q/direct.log" && ok "ship-apk --direct logged (then its tip check)" || { bad "ship-apk --direct rc $rc"; echo "$out"; }
git checkout -q main

# 6. A ship that fails: mailed once, not retried on the same tip; a fix on origin ships.
: > "$LOG"
land shell/ui/a.tsx 'BROKEN' "broken"; req --note "broken"; tb=$(tip)
for _ in $(seq 150); do [ "$(cat "$Q/failed" 2>/dev/null)" = "$tb" ] && break; sleep 0.2; done
sleep 1
[ "$(cat "$Q/failed" 2>/dev/null)" = "$tb" ] && [ "$(grep -c '^MAIL.*FAILED' "$LOG")" = 1 ] && ! grep -q '^PUSH' "$LOG" && ok "failed ship: mailed once, nothing pushed" || { bad "failed ship"; cat "$LOG"; }
[ "$(grep -c '^GATE' "$LOG")" -le 3 ] && ok "not retried on the same tip" || bad "retried: $(grep -c '^GATE' "$LOG") gates"
land shell/ui/a.tsx 'export const a = 6' "fix"
drained && grep -q 'a = 6' "$PHONE/files/shell/ui/a.tsx" && ok "the fix ships, both requests done" || { bad "fix not shipped"; cat "$Q/runner.log"; }

# 7. pause / resume: a ship still building is stopped (lock freed, request kept); an install in flight finishes.
: > "$LOG"; touch "$HOME/hold-apk"
land targets/android/app/Main.kt 'class Main7' "kt7"; req --note "seven"; t7=$(tip)
for _ in $(seq 200); do grep -q '^APKSTART' "$LOG" && break; sleep 0.2; done
out=$(bash tools/phone/ship.sh pause --why "test")
grep -q "was stopped" <<<"$out" && ok "pause stops the building ship" || { bad "pause: $out"; tail -5 "$Q/runner.log"; }
for _ in $(seq 75); do [ -d "$HOME/.cache/powos-ship.lock" ] || [ -n "$(cat "$Q/runner.lock/pid" 2>/dev/null)" ] || break; sleep 0.2; done
[ ! -d "$HOME/.cache/powos-ship.lock" ] && ls "$Q"/*.req >/dev/null 2>&1 && ! grep -q "^APK $t7" "$LOG" && [ ! -s "$Q/failed-apk" ] &&
  ok "lock freed, request kept, nothing installed, not marked failed" || { bad "after pause"; cat "$LOG"; ls "$Q"; tail -5 "$Q/runner.log"; }
st=$(bash tools/phone/ship.sh status); grep -q '^PAUSED.*test' <<<"$st" && ok "status says PAUSED with reason" || { bad "status"; echo "$st"; }
rm -f "$HOME/hold-apk"; req --note "eight"; sleep $((SHIP_QUIET_S + 1))
[ "$(grep -c '^APKSTART' "$LOG")" = 1 ] && ok "no ship starts while paused" || { bad "shipped while paused"; cat "$LOG"; }
export APK_INSTALL_S=3
bash tools/phone/ship.sh resume >/dev/null
for _ in $(seq 200); do [ -s "$Q/installing" ] && break; sleep 0.2; done
out=$(bash tools/phone/ship.sh pause --why "test")
grep -q "install is in flight" <<<"$out" && ok "pause during an install lets it run" || bad "pause mid-install: $out"
drained 30 && grep -q "^APK $t7 svc=1" "$LOG" && ok "the install finished, its requests done" || { bad "install in flight"; cat "$LOG"; ls "$Q"; }
bash tools/phone/ship.sh resume >/dev/null; export APK_INSTALL_S=0

# 8. A stopped runner (launchctl bootout = TERM) takes its building APK ship with it: no ship-apk left to install.
: > "$LOG"; touch "$HOME/hold-apk"
land targets/android/app/Main.kt 'class Main8' "kt8"; req --note "nine"
for _ in $(seq 200); do grep -q '^APKSTART' "$LOG" && break; sleep 0.2; done
kill "$(cat "$Q/runner.lock/pid")"; sleep 1
! pgrep -f "$T/.*ship-apk.sh" >/dev/null && [ ! -d "$HOME/.cache/powos-ship.lock" ] && ls "$Q"/*.req >/dev/null 2>&1 &&
  ok "TERM stops the APK ship too (lock freed, request kept)" || { bad "TERM left: $(pgrep -fl "$T/.*ship-apk.sh")"; }
rm -f "$HOME/hold-apk"; bash tools/phone/ship.sh resume >/dev/null; drained 40 || bad "kt8 not shipped after the restart"

: > "$LOG"
# 9. 1d3a80ac: an apps/<app> change landed with a shell change - the shell ship goes first and must NOT hide the apps change.
land apps/x/f.txt 1 "app x"; land shell/ui/a.tsx 'export const a = 9' "a9"; req --note "apps after shell"
drained 40
for _ in $(seq 150); do grep -q '^APPINSTALL' "$LOG" && break; sleep 0.2; done
grep -q 'a = 9' "$PHONE/files/shell/ui/a.tsx" && grep -q '^APPINSTALL x install' "$LOG" && ok "apps ship after a shell ship" || { bad "apps not shipped after a shell ship"; cat "$LOG" "$Q/runner.log"; }

# 10. 2026-10-30: APK inputs + shell in the SAME commit (the web-windows redesign: the shell stopped drawing window
#     chrome the APK now draws): the shell is held until that APK installs - nothing pushed before the install; status
#     and the runner log say "shell held for its APK <sha>".
: > "$LOG"; touch "$HOME/hold-apk"
git pull -q --rebase 2>/dev/null; echo 'class Main10' > targets/android/app/Main.kt; echo 'export const a = 10' > shell/ui/a.tsx
git add -A; git commit -qm "kt10 + shell together"; git push -q origin HEAD:main 2>/dev/null
req --note "windows drawn natively"; t10=$(tip)
for _ in $(seq 100); do grep -q '^APKSTART' "$LOG" && break; sleep 0.2; done
sleep 1
! grep -q '^PUSH' "$LOG" && ! grep -q 'a = 10' "$PHONE/files/shell/ui/a.tsx" && ok "coupled shell held while its APK waits" || { bad "coupled shell pushed before its APK"; cat "$LOG"; tail -5 "$Q/runner.log"; }
st=$(bash tools/phone/ship.sh status)
grep -q "shell held for its APK ${t10:0:9}" <<<"$st" && ok "status: shell held for its APK" || { bad "status hold"; echo "$st"; }
grep -q "shell held for its APK ${t10:0:9}" "$Q/runner.log" && ok "runner log: shell held for its APK" || bad "runner log hold"
rm -f "$HOME/hold-apk"
drained && [ "$(grep -m1 -E '^(PUSH|APK )' "$LOG")" = "APK $t10 svc=1 --note windows drawn natively" ] && [ ! -e "$Q/shell-held" ] &&
  ok "APK installed first (its install brings the shell), hold cleared, request done" || { bad "after the hold"; cp "$Q/runner.log" /tmp/runner-trace.log; }
# 10b. A shell-only tip right after ships at once (no APK, no hold).
: > "$LOG"
land shell/ui/b.tsx 'export const b = 10' "b10"; req --note "shell only"
drained && grep -q '^PUSH' "$LOG" && ! grep -q '^APK' "$LOG" && grep -q 'b = 10' "$PHONE/files/shell/ui/b.tsx" && ok "shell-only tip ships at once" || { bad "shell-only after a hold"; cat "$LOG"; }

# 11. ~/.config/powos/ship-no-idle-wait present: the APK ship passes --now (installs without waiting for idle).
: > "$LOG"; mkdir -p "$HOME/.config/powos"; touch "$HOME/.config/powos/ship-no-idle-wait"
land targets/android/app/Main.kt 'class Main11' "kt11"; req --note "eleven"; t11=$(tip)
drained && grep -q "^APK $t11 svc=1 --note eleven --now\$" "$LOG" && ok "no-idle setting passes --now" || { bad "no --now"; cat "$LOG"; }
grep -q 'no idle wait' <<<"$(bash tools/phone/ship.sh status)" && ok "status shows the no-idle setting" || bad "status no-idle"
rm -f "$HOME/.config/powos/ship-no-idle-wait"

# 12. 2026-10-30 (46120ff9 powos-app-quit): APK inputs + a rooted input in one tip. The APK install finishes the
#     request; the rooted deploy must still run after it, before the runner exits (it left with the queue empty, and
#     measured rooted changes from the APK-installed tip, so the deploy never ran). status says it's pending meanwhile.
: > "$LOG"; touch "$HOME/hold-apk"
git pull -q --rebase 2>/dev/null; echo 'class Main12' > targets/android/app/Main.kt; echo 1 > targets/android/session/powos-app-quit
git add -A; git commit -qm "kt12 + rooted"; git push -q origin HEAD:main 2>/dev/null
req --note "swipe closes it"; t12=$(tip)
for _ in $(seq 100); do grep -q '^APKSTART' "$LOG" && break; sleep 0.2; done
sleep 1
st=$(bash tools/phone/ship.sh status)
grep -q "rooted deploy pending since" <<<"$st" && ok "status: rooted deploy pending" || { bad "status rooted pending"; echo "$st"; }
! grep -q '^ROOTED' "$LOG" && ok "no rooted deploy while the APK ship is out" || bad "rooted deploy beside the APK"
rm -f "$HOME/hold-apk"
# Until the runner logs the deploy done - its LAST record (rooted-live and pending are written before it); the stub's
# ROOTED line is written at the deploy's start, so checking the records on it raced the runner (CI's slower runner).
for _ in $(seq 150); do grep -q "${t12:0:9}: rooted deploy done" "$Q/runner.log" 2>/dev/null && break; sleep 0.2; done
[ "$(grep -E '^(APK |ROOTED)' "$LOG" | awk '{print $1}' | paste -sd, -)" = "APK,ROOTED" ] && ok "APK installed, then the rooted deploy" || { bad "APK then rooted"; cat "$LOG"; tail -8 "$Q/runner.log"; }
grep -q "^ROOTED $t12 svc=1 deploy --note swipe closes it\$" "$LOG" && ok "rooted deploy from the tip, with the request's note" || { bad "rooted args"; grep ROOTED "$LOG"; }
[ "$(cat "$Q/rooted-live" 2>/dev/null)" = "$t12" ] && [ ! -e "$Q/rooted-pending" ] && grep -q "${t12:0:9}: rooted deploy done" "$Q/runner.log" &&
  ok "rooted-live recorded, pending cleared" || { bad "rooted records"; tail -5 "$Q/runner.log"; }

# 13. (b) 2026-10-30 f0b895fa: an APK built from an OLDER tip than the live shell installs, and its re-apply of the
#     newer shell doesn't land (the phone runs the APK's own copy). The service must not keep the newer live record:
#     live = what ship-apk says is on the phone, then the newer shell is re-pushed by the service itself.
#     Old ship.sh: live stayed at the shell tip, nothing re-pushed - the phone kept the APK's stale file.
: > "$LOG"; touch "$HOME/hold-apk" "$HOME/apk-stale-shell"
land targets/android/app/Main.kt 'class Main13' "kt13"; req --note "K13"; tk=$(tip)
for _ in $(seq 100); do grep -q '^APKSTART' "$LOG" && break; sleep 0.2; done
land shell/ui/b.tsx 'export const b = 13' "b13"; req --note "B13"; t13=$(tip)
for _ in $(seq 75); do grep -q 'b = 13' "$PHONE/files/shell/ui/b.tsx" 2>/dev/null && [ "$(cat "$Q/live")" = "$t13" ] && break; sleep 0.2; done
grep -q 'b = 13' "$PHONE/files/shell/ui/b.tsx" && [ "$(cat "$Q/live")" = "$t13" ] && ok "b13 pushed beside the APK build, live = its tip" || { bad "b13 beside the APK"; cat "$LOG"; }
rm -f "$HOME/hold-apk"
for _ in $(seq 100); do grep -q '^APKSTALE' "$LOG" && break; sleep 0.2; done
for _ in $(seq 100); do grep -q 'b = 13' "$PHONE/files/shell/ui/b.tsx" 2>/dev/null && break; sleep 0.2; done
grep -q '^APKSTALE' "$LOG" && grep -q 'b = 13' "$PHONE/files/shell/ui/b.tsx" 2>/dev/null && ok "the install's stale shell was re-pushed by the service" || { bad "phone left on the APK's older b.tsx"; cat "$LOG"; tail -6 "$Q/runner.log"; }
grep -q "the install left the phone's shell at ${tk:0:9}, behind the live ${t13:0:9}" "$Q/runner.log" && ok "runner says why it re-applies" || { bad "re-apply log line"; tail -6 "$Q/runner.log"; }
drained && [ "$(cat "$Q/live")" = "$t13" ] && ok "live = t13 again, after the re-push (what's on the phone)" || { bad "live record: $(cat "$Q/live")"; tail -6 "$Q/runner.log"; }
rm -f "$HOME/apk-stale-shell"

# 14. MODULE FIRST (11-01 c615e0f6, f391): a tip with a vendored module change + its regenerated bindings - the module
#     is published (the apps step for it) BEFORE the shell push, once, and the apps step doesn't publish it again.
# landm FILE... : one commit of a module + bindings change (and the other files named)
landm() { git pull -q --rebase 2>/dev/null; echo "fn a$1() {}" > apps/x/module/src/lib.rs; echo "export const x = $1" > shell/vendor/powos-x.js
  shift; for f in "$@"; do echo "// $RANDOM" >> "$f"; done
  git add -A; git commit -qm "module x"; git push -q origin HEAD:main 2>/dev/null; }
appslive() { for _ in $(seq 150); do [ "$(cat "$Q/apps-live" 2>/dev/null)" = "$1" ] && return 0; sleep 0.2; done; return 1; }
first2() { grep -E '^(PUSH|APPINSTALL|APK )' "$LOG" | awk '{print $1}' | paste -sd, -; }
: > "$LOG"; rm -f "$HOME/published-x"
landm 1; req --note "x module"; t14=$(tip)
drained && appslive "$t14"
[ "$(first2)" = "APPINSTALL,PUSH" ] && ok "module published before the shell push, once" || { bad "module first: $(first2)"; cat "$LOG"; tail -8 "$Q/runner.log"; }
grep -q "${t14:0:9} apps-first (x)" "$Q/shipped.log" && grep -q "${t14:0:9}: apps live (published first: x)" "$Q/runner.log" && grep -q 'x = 1' "$PHONE/files/shell/vendor/powos-x.js" &&
  ok "apps-first recorded, apps live, bindings on the phone" || { bad "module-first records"; tail -8 "$Q/runner.log"; }

# 14b. The publish fails: the shell is held (nothing pushed), logged + mailed once; a fix on origin ships module first.
: > "$LOG"; touch "$HOME/publish-fail"
landm 2; req --note "x module 2"; t14b=$(tip)
for _ in $(seq 150); do [ "$(cat "$Q/failed" 2>/dev/null)" = "$t14b" ] && break; sleep 0.2; done; sleep 1
[ "$(cat "$Q/failed" 2>/dev/null)" = "$t14b" ] && ! grep -q '^PUSH' "$LOG" && ! grep -q 'x = 2' "$PHONE/files/shell/vendor/powos-x.js" &&
  [ "$(grep -c '^MAIL.*shell.*HELD.*modules-first.log' "$LOG")" = 1 ] && grep -q "${t14b:0:9}: shell HELD - module first (x) failed" "$Q/runner.log" &&
  ok "publish failed: shell held, mailed once" || { bad "publish failure"; cat "$LOG"; tail -6 "$Q/runner.log"; }
rm -f "$HOME/publish-fail"; landm 3; t14c=$(tip)
drained && appslive "$t14c"
[ "$(first2)" = "APPINSTALL-FAIL,APPINSTALL,PUSH" ] && grep -q 'x = 3' "$PHONE/files/shell/vendor/powos-x.js" && ok "the fix: module first, then the shell" || { bad "after the fix: $(first2)"; cat "$LOG"; }

# 14c. History says nothing (a shell-only tip), the DEVICE's module lacks a column the live bindings need: published first.
: > "$LOG"; rm -f "$HOME/published-x"; echo "needs x powos-x work: + score" > "$HOME/device-lacks"
land shell/ui/a.tsx 'export const a = 14' "a14"; req --note "a14"; t14d=$(tip)
drained
[ "$(first2)" = "APPINSTALL,PUSH" ] && ok "device schema behind: module published before the shell" || { bad "device lacks: $(first2)"; cat "$LOG"; tail -6 "$Q/runner.log"; }
rm -f "$HOME/device-lacks"

# 14d. An unchanged module: no extra publish.
: > "$LOG"
land shell/ui/b.tsx 'export const b = 14' "b14"; req --note "b14"
drained
[ "$(first2)" = "PUSH" ] && ok "unchanged module: no publish" || { bad "unchanged module: $(first2)"; cat "$LOG"; }

# 14e. The incident itself: module + bindings + Kotlin in one commit (the shell is held for its APK and goes live with
#      the install) - the module is published before the APK ships.
: > "$LOG"; rm -f "$HOME/published-x"
landm 5 targets/android/app/Main.kt; req --note "x with its APK"; t14e=$(tip)
drained && appslive "$t14e"
[ "$(first2)" = "APPINSTALL,APK" ] && ok "module published before the APK that carries its bindings" || { bad "APK path: $(first2)"; cat "$LOG"; tail -8 "$Q/runner.log"; }

# 15. 11-01 ask latency: the phone's adb link drops at the APK ship (not the tip's fault) - the same tip goes again and
#     installs, no FAILED mail, no wait for an unrelated push; a link that keeps dropping fails after the retries.
: > "$LOG"; echo 1 > "$HOME/apk-link-drop"
land targets/android/app/Main.kt 'class Main15' "kt15"; req --note "fifteen"; t15=$(tip)
drained 60
grep -q '^APKLINKDROP' "$LOG" && grep -q "^APK $t15" "$LOG" && ! grep -q '^MAIL.*FAILED' "$LOG" && [ "$(cat "$Q/failed-apk" 2>/dev/null)" != "$t15" ] &&
  grep -q "${t15:0:9}: APK ship rc 3: the phone link dropped" "$Q/runner.log" && ok "link drop: the same tip goes again and installs" || { bad "link drop retry"; cat "$LOG"; tail -8 "$Q/runner.log"; }
: > "$LOG"; echo 9 > "$HOME/apk-link-drop"
land targets/android/app/Main.kt 'class Main15b' "kt15b"; req --note "fifteen b"; t15b=$(tip)
# Until the FAILED mail - written after failed-apk (the record first, then the mail): waiting on failed-apk alone raced it.
for _ in $(seq 300); do [ "$(cat "$Q/failed-apk" 2>/dev/null)" = "$t15b" ] && grep -q '^MAIL.*FAILED' "$LOG" && break; sleep 0.2; done
[ "$(cat "$Q/failed-apk" 2>/dev/null)" = "$t15b" ] && [ "$(grep -c '^APKLINKDROP' "$LOG")" = 3 ] && [ "$(grep -c '^MAIL.*FAILED' "$LOG")" = 1 ] &&
  ok "a link that keeps dropping: FAILED after 2 retries, mailed once" || { bad "link drop cap: $(grep -c '^APKLINKDROP' "$LOG") drops"; cat "$LOG"; tail -8 "$Q/runner.log"; }
rm -f "$HOME/apk-link-drop"; land targets/android/app/Main.kt 'class Main15c' "kt15c"; drained 60 && ok "the next tip ships" || bad "after link-drop cap"

# 16. 11-06: the phone is OFFLINE at the APK's module-first check (its schemas unreadable: adb.sh "phone offline") - not
#     a hold until a new commit: the APK stays pending, nothing failed or mailed, and it ships once the phone is back
#     (14b above: a real module-first failure with the phone online still holds).
: > "$LOG"; touch "$HOME/schemas-offline"
land targets/android/app/Main.kt 'class Main16' "kt16"; req --note "sixteen"; t16=$(tip)
for _ in $(seq 100); do grep -q "${t16:0:9}: APK .*waits for the phone" "$Q/runner.log" && break; sleep 0.2; done; sleep 3
grep -q "${t16:0:9}: APK .*waits for the phone" "$Q/runner.log" && ! grep -q "^APK $t16" "$LOG" && ! grep -q '^MAIL' "$LOG" &&
  [ "$(cat "$Q/failed-apk" 2>/dev/null)" != "$t16" ] && ! grep -q "${t16:0:9}: APK HELD" "$Q/runner.log" && ls "$Q"/*.req >/dev/null 2>&1 &&
  ok "offline schemas: the APK waits (pending, not held, not mailed)" || { bad "offline schemas"; cat "$LOG"; tail -8 "$Q/runner.log"; }
rm -f "$HOME/schemas-offline"
drained 60 && grep -q "^APK $t16 svc=1 --note sixteen" "$LOG" && ok "phone back: the same tip's APK ships, no new commit" || { bad "no retry after offline"; cat "$LOG"; tail -8 "$Q/runner.log"; }
# 16b. The VPN handshake itself is stale (adb.sh --vpn-state rc 69): the OnePlus install isn't even tried, but the APK
#      is gated, built and PUBLISHED to PowApps (11-23: the S25/razr waited 2 days on the offline OnePlus) - once per
#      tip; its request is marked published and stays pending; status shows both; back online = the install ships it.
: > "$LOG"; touch "$HOME/phone-offline"
land targets/android/app/Main.kt 'class Main16b' "kt16b"; req --note "sixteen b"; t16b=$(tip)
for _ in $(seq 150); do grep -q "${t16b:0:9}: APK published to PowApps; the OnePlus install waits" "$Q/runner.log" && break; sleep 0.2; done; sleep 2
st=$(bash tools/phone/ship.sh status)
grep -q "the phone is offline (no WireGuard link)" "$Q/runner.log" && [ "$(grep -c "^APKPUBLISH $t16b .*--publish-only" "$LOG")" = 1 ] &&
  ! grep -q "^APK $t16b" "$LOG" && ! grep -q '^MAIL' "$LOG" && [ "$(cat "$Q/apk-published" 2>/dev/null)" = "$t16b" ] &&
  grep -q "^published=$t16b" "$Q"/*.req && grep -q "${t16b:0:9} apk PUBLISHED to PowApps (version code 4242), 1 req" "$Q/shipped.log" &&
  grep -q "^APK on PowApps: ${t16b:0:9} (version code 4242.*the OnePlus install waits for the phone (offline)" <<<"$st" &&
  grep -q "sixteen b  \[APK published to PowApps (${t16b:0:9}); OnePlus install pending\]" <<<"$st" &&
  ok "VPN offline: the APK is published to PowApps once, its request kept pending for the OnePlus install (status shows both)" || { bad "VPN offline publish"; echo "$st"; cat "$LOG"; tail -8 "$Q/runner.log"; }
rm -f "$HOME/phone-offline"
drained 60 && grep -q "^APK $t16b" "$LOG" && grep -q "the phone is back online" "$Q/runner.log" && [ "$(grep -c '^APKPUBLISH' "$LOG")" = 1 ] &&
  grep -q "result=shipped:${t16b:0:9}:apk" "$Q"/done/*.req && ! bash tools/phone/ship.sh status | grep -q '^APK on PowApps' &&
  ok "VPN back: the APK installs on the OnePlus, the request done" || { bad "VPN back"; cat "$LOG"; tail -8 "$Q/runner.log"; }
# 16c. Offline, and the build fails: a fault of the tip (failed + mailed once), never "waits for the phone".
: > "$LOG"; touch "$HOME/phone-offline" "$HOME/build-fail"
land targets/android/app/Main.kt 'class Main16c' "kt16c"; req --note "sixteen c"; t16c=$(tip)
for _ in $(seq 150); do [ "$(cat "$Q/failed-apk" 2>/dev/null)" = "$t16c" ] && grep -q '^MAIL.*FAILED' "$LOG" && break; sleep 0.2; done
[ "$(cat "$Q/failed-apk" 2>/dev/null)" = "$t16c" ] && [ "$(grep -c '^MAIL.*FAILED' "$LOG")" = 1 ] && [ "$(cat "$Q/apk-published")" != "$t16c" ] &&
  ok "offline publish with a failing build: FAILED + mailed, not published" || { bad "offline build fail"; cat "$LOG"; tail -8 "$Q/runner.log"; }
rm -f "$HOME/phone-offline" "$HOME/build-fail"; land targets/android/app/Main.kt 'class Main16d' "kt16d"; req --note "sixteen d"
drained 60 && ok "the next tip ships" || bad "after offline build fail"
# 16e. 12-11 (fa4be128 + 3d4bacd5): offline, the tip has a shell change since the last push AND, in a separate commit,
#      APK inputs. The shell push waits for the phone - and the APK is still published to PowApps (published=TIP); the
#      offline shell wait used to `continue` past the APK step, so nothing was published for a week.
: > "$LOG"; touch "$HOME/phone-offline"
land shell/ui/a.tsx 'export const a = 16' "a16e"; req --note "sixteen e shell"
land targets/android/app/Main.kt 'class Main16e' "kt16e"; req --note "sixteen e apk"; t16e=$(tip)
for _ in $(seq 150); do grep -q "${t16e:0:9}: APK published to PowApps; the OnePlus install waits" "$Q/runner.log" && break; sleep 0.2; done; sleep 2
grep -q "${t16e:0:9}: shell waits for the phone (offline)" "$Q/runner.log" && [ "$(grep -c "^APKPUBLISH $t16e .*--publish-only" "$LOG")" = 1 ] &&
  ! grep -q '^PUSH' "$LOG" && [ "$(cat "$Q/apk-published" 2>/dev/null)" = "$t16e" ] && [ "$(cat "$Q/published/commit" 2>/dev/null)" = "$t16e" ] &&
  [ "$(grep -l "^published=$t16e" "$Q"/*.req | wc -l | tr -d ' ')" = 1 ] && [ "$(ls "$Q"/*.req | wc -l | tr -d ' ')" = 2 ] &&
  ok "VPN offline, shell + APK inputs (separate commits): shell waits, APK published to PowApps (its request published=TIP, both kept pending)" || { bad "offline shell+APK publish"; cat "$LOG"; tail -8 "$Q/runner.log"; }
# 16f. Still offline, a pure shell tip on top: it waits for the phone, and its shell is published once - as the pull
#      phones' bundle and as an APK of the tip (12-11: eb376133's launcher fix never reached PowApps while the OnePlus
#      was offline; PowApps lists APKs, so a shell-only fix needs one too).
land shell/ui/b.tsx 'export const b = 16' "b16f"; req --note "sixteen f shell"; t16f=$(tip)
for _ in $(seq 150); do [ "$(cat "$Q/apk-published" 2>/dev/null)" = "$t16f" ] && break; sleep 0.2; done; sleep 3
grep -q "${t16f:0:9}: shell waits for the phone (offline)" "$Q/runner.log" && [ "$(grep -c "^APKPUBLISH $t16f .*--publish-only" "$LOG")" = 1 ] && ! grep -q '^PUSH' "$LOG" &&
  [ "$(cat "$Q/apk-published" 2>/dev/null)" = "$t16f" ] && ! grep -q '^MAIL' "$LOG" && [ "$(grep -c "^PULLSHELL $t16f" "$LOG")" = 1 ] &&
  ok "VPN offline, pure shell tip: the shell waits; its shell bundle and an APK of it (PowApps lists APKs) published once" || { bad "offline pure shell"; cat "$LOG"; tail -8 "$Q/runner.log"; }
rm -f "$HOME/phone-offline"
drained 60 && grep -q "^APK $t16f" "$LOG" && grep -q 'b = 16' "$PHONE/files/shell/ui/b.tsx" &&
  ok "VPN back: the APK installs and the shell goes live" || { bad "VPN back after 16e/f"; cat "$LOG"; tail -8 "$Q/runner.log"; }

# 17. 11-10: no gate verdict (gate.sh exit 75: its machine, .58, didn't answer) is DEFERRED, never a failure: no
#     FAILED/REFUSED, no mail, no failed mark, the request stays queued, `ship.sh status` says so in one line, nothing
#     goes out ungated; once the machine answers the same tip gates again and ships. Shell (gated push), then APK.
nv_ok() {   # STEP TIP: deferred and nothing else
  local st; st=$(bash tools/phone/ship.sh status)
  grep -q "${2:0:9}: $1 DEFERRED - no gate verdict" "$Q/runner.log" && ! grep -q '^MAIL' "$LOG" && ls "$Q"/*.req >/dev/null 2>&1 &&
    ! grep -q "${2:0:9}.*\(FAILED\|REFUSED\)" "$Q/runner.log" && [ "$(cat "$Q/failed" "$Q/failed-apk" 2>/dev/null | grep -c "$2")" = 0 ] &&
    [ "$(grep -c '^GATE DEFERRED' <<<"$st")" = 1 ] && grep -q "^GATE DEFERRED (no verdict.*$1 ${2:0:9} since" <<<"$st" || { echo "$st"; return 1; }; }
: > "$LOG"; touch "$HOME/gate-down"
land shell/ui/a.tsx 'export const a = 17' "a17"; req --note "seventeen"; t17=$(tip)
for _ in $(seq 100); do grep -q "${t17:0:9}: shell DEFERRED" "$Q/runner.log" && break; sleep 0.2; done; sleep 2
nv_ok shell "$t17" && ! grep -q '^PUSH' "$LOG" && [ "$(grep -c '^GATE' "$LOG")" = 1 ] &&
  ok "no gate verdict: shell deferred (queued, not failed/mailed, status line, not re-gated while down)" || { bad "shell no-verdict"; cat "$LOG"; tail -8 "$Q/runner.log"; }
rm -f "$HOME/gate-down"
drained 30 && grep -q 'a = 17' "$PHONE/files/shell/ui/a.tsx" && ! bash tools/phone/ship.sh status | grep -q '^GATE DEFERRED' &&
  ok "gate machine back: the same tip gates and ships" || { bad "no ship after the gate came back"; cat "$LOG"; tail -8 "$Q/runner.log"; }
: > "$LOG"; touch "$HOME/gate-broken"
# 17a. The gate can't run (exit 2) is NOT no-verdict: the ship FAILS (failed mark, mailed once), nothing deferred.
land shell/ui/a.tsx 'export const a = 171' "a171"; req --note "seventeen a"; t17a=$(tip)
for _ in $(seq 100); do [ "$(cat "$Q/failed" 2>/dev/null)" = "$t17a" ] && grep -q '^MAIL.*FAILED' "$LOG" && break; sleep 0.2; done
[ "$(cat "$Q/failed" 2>/dev/null)" = "$t17a" ] && [ "$(grep -c '^MAIL.*FAILED' "$LOG")" = 1 ] && ! grep -q '^PUSH' "$LOG" &&
  ! grep -q "${t17a:0:9}: shell DEFERRED" "$Q/runner.log" && ! bash tools/phone/ship.sh status | grep -q '^GATE DEFERRED' &&
  ok "gate can't run (2): shell ship FAILED and mailed, not deferred" || { bad "gate rc 2 deferred"; cat "$LOG"; tail -8 "$Q/runner.log"; }
rm -f "$HOME/gate-broken"; land shell/ui/a.tsx 'export const a = 172' "a172"; drained 30 || bad "after gate rc 2"
: > "$LOG"; touch "$HOME/gate-down"
land targets/android/app/Main.kt 'class Main17' "kt17"; req --note "seventeen apk"; t17b=$(tip)
for _ in $(seq 100); do grep -q "${t17b:0:9}: apk DEFERRED" "$Q/runner.log" && break; sleep 0.2; done; sleep 2
nv_ok apk "$t17b" && [ "$(grep -c '^APKSTART' "$LOG")" = 1 ] && ! grep -q '^APK ' "$LOG" &&
  ok "no gate verdict: APK deferred (queued, not failed/mailed, not relaunched while down)" || { bad "APK no-verdict"; cat "$LOG"; tail -8 "$Q/runner.log"; }
rm -f "$HOME/gate-down"
drained 60 && grep -q "^APK $t17b svc=1 --note seventeen apk" "$LOG" && ! bash tools/phone/ship.sh status | grep -q '^GATE DEFERRED' &&
  ok "gate machine back: the same tip's APK ships" || { bad "no APK after the gate came back"; cat "$LOG"; tail -8 "$Q/runner.log"; }
# 17b. Deploy-first (the default): the shell goes live, its post-deploy gate gets no verdict - deferred, not "went live
#      and its gate FAILED" (no mail, no postgate-failed); the runner stays up for it and gates it once the machine is back.
for _ in $(seq 100); do [ -n "$(cat "$Q/runner.lock/pid" 2>/dev/null)" ] || break; sleep 0.2; done   # a runner without SHIP_GATE_FIRST
: > "$LOG"; touch "$HOME/gate-down"
( unset SHIP_GATE_FIRST; land shell/ui/b.tsx 'export const b = 17' "b17"; req --note "seventeen b" ); t17c=$(tip)
for _ in $(seq 150); do grep -q "${t17c:0:9}: postgate DEFERRED" "$Q/runner.log" && break; sleep 0.2; done
st=$(bash tools/phone/ship.sh status)
grep -q 'b = 17' "$PHONE/files/shell/ui/b.tsx" && grep -q "${t17c:0:9}: postgate DEFERRED - no gate verdict" "$Q/runner.log" && ! grep -q '^MAIL' "$LOG" &&
  [ ! -e "$Q/postgate-failed" ] && grep -q "^GATE DEFERRED.*postgate ${t17c:0:9}" <<<"$st" &&
  ok "no gate verdict after a deploy-first push: post-gate deferred, not FAILED/mailed" || { bad "post-gate no-verdict"; echo "$st"; cat "$LOG"; tail -8 "$Q/runner.log"; }
rm -f "$HOME/gate-down"
for _ in $(seq 150); do [ -s "$Q/gate-deferred/postgate" ] || [ -s "$Q/postgate.pid" ] || break; sleep 0.2; done
[ "$(grep -c '^GATE' "$LOG")" = 2 ] && [ ! -s "$Q/gate-deferred/postgate" ] && [ ! -e "$Q/postgate-failed" ] && ! grep -q '^MAIL' "$LOG" &&
  ok "gate machine back: the post-deploy gate runs again and passes" || { bad "post-gate not retried: $(grep -c '^GATE' "$LOG") gates"; cat "$LOG"; tail -8 "$Q/runner.log"; }

# 18. 12-05 15:36-15:52 (8256b83f7, 8 pushes): a shell-only tip ships while its APK waits (hold-apk); the page's own
#     commit mark (served_shell, window.__powosShellCommit) stays at the installed APK's - the screen is off, so the
#     page reloads only when it shows - while the pushed layer's stamp (files/shell-layer.txt) is already the tip.
#     Exactly ONE shell push: the stamp on disk says what the phone serves next, re-pushing changes nothing.
for _ in $(seq 150); do [ -n "$(cat "$Q/runner.lock/pid" 2>/dev/null)" ] || break; sleep 0.2; done
: > "$LOG"; touch "$HOME/hold-apk"
# the mark: the installed APK's while the page is hidden (until the install restarts it), then what the stamps serve
printf '#!/bin/bash\nif [ -e "$HOME/hold-apk" ]; then cat "$HOME/.cache/powos-installed-commit"; else cut -d" " -f2 "$PHONE/files/shell-layer.txt"; fi\n' > "$T/bin/served-stale"
printf '#!/bin/bash\ncat "$PHONE/files/shell-layer.txt"\n' > "$T/bin/layer-read"; chmod +x "$T/bin/served-stale" "$T/bin/layer-read"
( export SHIP_SERVED_CMD=$T/bin/served-stale SHIP_LAYER_CMD=$T/bin/layer-read
  land targets/android/app/Main.kt 'class Main18' "kt18"; req --note "eighteen apk"
  for _ in $(seq 100); do grep -q '^APKSTART' "$LOG" && break; sleep 0.2; done
  land shell/ui/a.tsx 'export const a = 18' "a18"; req --note "eighteen shell" ); t18=$(tip)
for _ in $(seq 100); do grep -q 'a = 18' "$PHONE/files/shell/ui/a.tsx" && break; sleep 0.2; done; sleep 4   # ~20 loop turns
[ "$(grep -c '^PUSH' "$LOG")" = 1 ] && grep -q "$t18" "$PHONE/files/shell-layer.txt" && ! grep -q "${t18:0:9}: the phone serves" "$Q/runner.log" &&
  ok "APK pending + shell-only tip, page mark stale: exactly one shell push" || { bad "shell re-shipped: $(grep -c '^PUSH' "$LOG") pushes"; tail -12 "$Q/runner.log"; }
rm -f "$HOME/hold-apk"
drained 60 && grep -q "^APK [0-9a-f]* svc=1 --note eighteen apk" "$LOG" && ok "its APK then installs" || { bad "APK after 18"; cat "$LOG"; tail -8 "$Q/runner.log"; }

for _ in $(seq 75); do [ -n "$(cat "$Q/runner.lock/pid" 2>/dev/null)" ] || break; sleep 0.2; done
runner_left=$(cat "$Q/runner.lock/pid" 2>/dev/null)
[ -z "$runner_left" ] && ok "runner exits when nothing is requested" || bad "runner still up ($runner_left)"
[ $fails -eq 0 ] && echo "all pass" || { echo "$fails failed"; echo "--- runner.log"; cat "$Q/runner.log"; }
exit $fails
