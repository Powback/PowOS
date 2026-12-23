#!/bin/bash
# test-ship-window-wake.sh: the ship's device window check (tools/phone/verify/window-render.sh --hidden) on a dozing
# phone (11-02: the ship service waited all night for an awake phone). Inside the verify queue's idle window
# (window-lock.sh wl_may_wake: the user idle >= QUEUE_IDLE_S (120) s, no game; 12-02: a 600 s rule of its own held
# APK ships 68-78 min) -> the check wakes the screen (as ship-guard.sh's boot check does), JUDGES, and puts it back to sleep; the user
# active (idle 60 s) -> never woken, NOT JUDGED (exit 2). A fake adb.sh/idle.sh (WR_TOOLS) stands in for the phone. The
# user opening/closing a window during the check: NOT JUDGED too (11-03).
set -u
src=$(cd "$(dirname "$0")/../.." && pwd)
T=$(mktemp -d "${TMPDIR:-/tmp}/ship-wake-test.XXXXXX")
trap 'rm -rf "$T"' EXIT
fails=0
ok()  { echo "PASS $1"; }
bad() { echo "FAIL $1"; fails=$((fails + 1)); [ -n "${2:-}" ] && echo "$2" | sed 's/^/       /'; }

mkdir -p "$T/tools"
# The phone: its power state in $T/wake, every adb call logged to $T/adb.log. PowOS "not installed" (empty pm path):
# a judged FAIL right after the start check - what tells a judged run (exit 1) from NOT JUDGED (exit 2).
# \$T/pin: a PIN lock (dumpsys lock_settings); \$T/unread: the power/keyguard state answers once, then nothing (a flaky
# link - 12-09 03a2f1c65). \$T/hang: \`pm path\` hangs 12 s (\$T/doze_on_hang: the phone dozes off meanwhile).
cat > "$T/tools/adb.sh" <<EOF2
#!/bin/bash
echo "\$*" >> "$T/adb.log"
case "\$*" in *mWakefulness=*|*isKeyguardShowing*) [ -e "$T/unread" ] && [ -e "$T/read1" ] && exit 0 ;; esac
case "\$*" in *"pm path"*) [ -e "$T/hang" ] && { [ -e "$T/doze_on_hang" ] && echo Dozing > "$T/wake"; sleep 12; } ;; esac
case "\$*" in *lock_settings*) [ -e "$T/pin" ] && echo "CredentialType: PIN"; exit 0 ;; esac
# \$T/locked: the keyguard (+ PowOS's lock face) up even once Awake - only the unlock WAIT (window-lock.sh WL_UNLOCK_SH:
# dismiss + isKeyguardShowing polled) clears it; a lone dismiss right after the wake key doesn't (12-04 19:07-19:22).
case "\$*" in *dismiss-keyguard*isKeyguardShowing*|*isKeyguardShowing*dismiss-keyguard*)
  case "\$*" in *KEYCODE_WAKEUP*) echo Awake > "$T/wake" ;; esac; rm -f "$T/locked"; echo unlocked; exit 0 ;; esac
case "\$*" in
  get-state*) echo device ;;
  *KEYCODE_WAKEUP*) echo Awake > "$T/wake" ;;
  *KEYCODE_SLEEP*) echo Dozing > "$T/wake" ;;
  *mWakefulness=*) touch "$T/read1"; echo "mWakefulness=\$(cat "$T/wake")" ;;
  *SteamLaunch*) [ -e "$T/game" ] && echo 4711 ;;
  *isKeyguardShowing*) [ "\$(cat "$T/wake")" = Awake ] && [ ! -e "$T/locked" ] && echo isKeyguardShowing=false || echo isKeyguardShowing=true ;;
  */proc/interrupts*) echo 4242 ;;
esac
exit 0
EOF2
cat > "$T/tools/idle.sh" <<EOF2
#!/bin/bash
echo "idle=\$(cat "$T/idle") screen=\$(cat "$T/wake") act=0"
EOF2
printf '#!/bin/bash\necho null\n' > "$T/tools/cdp.sh"
chmod +x "$T/tools/"*.sh

run() {   # run IDLE_S: a dozing phone, the user idle IDLE_S s -> rc in $rc, the check's output in $out
  echo "${2:-Dozing}" > "$T/wake"; echo "$1" > "$T/idle"; : > "$T/adb.log"; rm -f "$T/read1"
  # To a file, not $(...): the check's watchdog sleeps (WR_TIMEOUT_S, WR_CLEAN_S 90 s) outlive it holding a $(...) pipe
  # open - each run took ~90 s and four of them hit run-all's 300 s limit.
  WL_WOKE=$T/queue-woke WR_TOOLS=$T/tools WR_OUT=$T/out WR_TIMEOUT_S=${WRT:-30} bash "$src/tools/phone/verify/window-render.sh" --hidden > "$T/run.out" 2>&1; rc=$?
  out=$(cat "$T/run.out")
}

# Phone checks paused (12-23: a test window opened on the user's phone every minute through a pause): not one adb call.
export QUEUE_DIR=$T/vq; mkdir -p "$QUEUE_DIR"; : > "$QUEUE_DIR/paused"
run 900
if [ $rc = 2 ] && [ ! -s "$T/adb.log" ] && grep -q 'NOT JUDGED (phone checks are paused)' <<<"$out"; then ok "checks paused: NOT JUDGED, the phone never called"
else bad "checks paused: NOT JUDGED, the phone never called" "rc=$rc"$'\n'"$out$(cat "$T/adb.log")"; fi
rm -f "$QUEUE_DIR/paused"; unset QUEUE_DIR

run 900
if [ $rc = 1 ] && grep -q 'woke the Dozing screen' <<<"$out" && grep -q "PowOS isn't installed" <<<"$out"; then
  ok "dozing + user idle 900 s: woken and judged (rc 1 on the fixture's missing PowOS, not NOT JUDGED)"
else bad "dozing + user idle 900 s: woken and judged" "rc=$rc"$'\n'"$out"; fi
grep -q KEYCODE_WAKEUP "$T/adb.log" && grep -q KEYCODE_SLEEP "$T/adb.log" && [ "$(cat "$T/wake")" = Dozing ] \
  && ok "the screen it woke goes back to sleep" || bad "the screen it woke goes back to sleep" "$(cat "$T/adb.log")"
grep -qiE 'settings put|svc power|stayon' "$T/adb.log" && bad "no setting changed" "$(cat "$T/adb.log")" || ok "no setting changed"

# 12-04 19:07-19:22 (APK 0e95c8c1): the keyguard + lock face still up right after the wake key - the check waits for
# the unlock (one adb call: wake, then dismiss until isKeyguardShowing=false) and is judged on its first try.
touch "$T/locked"; run 900
if [ $rc = 1 ] && grep -q 'woke the Dozing screen.*: unlocked' <<<"$out" && grep -q "PowOS isn't installed" <<<"$out"; then
  ok "dozing + keyguard lingering after the wake: unlocked by the wait, judged first try"
else bad "dozing + keyguard lingering after the wake: judged first try" "rc=$rc"$'\n'"$out"$'\n'"$(cat "$T/adb.log")"; fi
# Awake on its swipe lock (the queue's woken window), the user idle: unlocked, judged - not "not woken: the screen is on".
touch "$T/locked"; run 900 Awake
if [ $rc = 1 ] && grep -q 'locked, the user idle 900 s - unlocking it for the check: unlocked' <<<"$out" && grep -q "PowOS isn't installed" <<<"$out"; then
  ok "awake + locked + user idle 900 s: unlocked and judged"
else bad "awake + locked + idle: unlocked and judged" "rc=$rc"$'\n'"$out"; fi
# The same, the user touched it 30 s ago: their phone - left locked, NOT JUDGED.
touch "$T/locked"; run 30 Awake; rm -f "$T/locked"
if [ $rc = 2 ] && grep -q 'not unlocked' <<<"$out" && ! grep -q dismiss-keyguard "$T/adb.log"; then
  ok "awake + locked + user idle 30 s: not unlocked, NOT JUDGED"
else bad "awake + locked + idle 30 s: not unlocked" "rc=$rc"$'\n'"$out"; fi
# The verify queue's window holds the phone awake (its save file): the check doesn't put it back to sleep.
echo b=1 > "$T/queue-woke"; run 900; rm -f "$T/queue-woke"
if [ $rc = 1 ] && ! grep -q KEYCODE_SLEEP "$T/adb.log" && grep -q "verify queue's window holds it" <<<"$out"; then
  ok "the queue's woken window: the check leaves the screen on"
else bad "the queue's woken window: screen left on" "rc=$rc"$'\n'"$out"; fi

# 12-02: the user idle 150 s (the queue's QUEUE_IDLE_S window, under the old 600 s rule): judged at once, not held.
run 150
if [ $rc = 1 ] && grep -q 'woke the Dozing screen' <<<"$out" && grep -q "PowOS isn't installed" <<<"$out"; then
  ok "dozing + user idle 150 s (queue idle window): woken and judged at once"
else bad "dozing + user idle 150 s: woken and judged at once" "rc=$rc"$'\n'"$out"; fi
# A game running (screen off): the queue's predicate says not free - never woken, NOT JUDGED (ship.sh waits as before).
touch "$T/game"; run 900; rm -f "$T/game"
if [ $rc = 2 ] && grep -q 'a game is running' <<<"$out" && ! grep -q KEYCODE_WAKEUP "$T/adb.log"; then
  ok "dozing + a game running: not woken, NOT JUDGED (waits)"
else bad "dozing + a game running: not woken, NOT JUDGED" "rc=$rc"$'\n'"$out"; fi

run 60
if [ $rc = 2 ] && grep -q 'NOT JUDGED (the phone is Dozing)' <<<"$out" && ! grep -q KEYCODE_WAKEUP "$T/adb.log"; then
  ok "dozing + user idle 60 s: not woken, NOT JUDGED (waits)"
else bad "dozing + user idle 60 s: not woken, NOT JUDGED" "rc=$rc"$'\n'"$out"$'\n'"$(cat "$T/adb.log")"; fi

# 12-09 19:44 (03a2f1c65, false WINDOWS BROKEN): Dozing + PIN lock, idle 1493 s -> "not woken: phone locked with PIN";
# a re-read of the state then came back empty (read as awake) and the hidden check ran, timed out, FAIL. Now the start
# is NOT JUDGED on what wake_if_idle saw - no re-read, no hidden check - and nothing is woken or unlocked.
touch "$T/pin" "$T/unread"; run 1493; rm -f "$T/pin" "$T/unread"
if [ $rc = 2 ] && grep -q 'not woken: .*PIN' <<<"$out" && grep -q '^window-render: NOT JUDGED (the phone is Dozing)' <<<"$out" \
   && ! grep -q 'hidden check:' <<<"$out" && ! grep -qE 'KEYCODE_WAKEUP|dismiss-keyguard|pm path' "$T/adb.log"; then
  ok "dozing + PIN-locked (state re-read unreadable): NOT JUDGED at the start, not woken/unlocked, no hidden check"
else bad "dozing + PIN-locked: NOT JUDGED at the start" "rc=$rc"$'\n'"$out"$'\n'"$(cat "$T/adb.log")"; fi
# A judged step whose failure comes with an unreadable phone state: NOT JUDGED, never FAIL.
touch "$T/unread"; run 30 Awake; rm -f "$T/unread"
if [ $rc = 2 ] && grep -q 'NOT JUDGED (the phone is unreadable' <<<"$out"; then ok "awake at the start, then the state unreadable: NOT JUDGED"
else bad "unreadable phone state: NOT JUDGED" "rc=$rc"$'\n'"$out"; fi
# The hidden check timing out (WR_TIMEOUT_S) while the phone dozed off: NOT JUDGED; on an awake phone: a real FAIL.
touch "$T/hang" "$T/doze_on_hang"; WRT=8 run 30 Awake; rm -f "$T/doze_on_hang"
if [ $rc = 2 ] && grep -q '^window-render: NOT JUDGED (the phone is Dozing; timed out' <<<"$out" && ! grep -q 'FAIL' <<<"$out"; then
  ok "timeout while the phone dozed: NOT JUDGED (not WINDOWS BROKEN)"
else bad "timeout while dozing: NOT JUDGED" "rc=$rc"$'\n'"$out"; fi
WRT=8 run 30 Awake; rm -f "$T/hang"
if [ $rc = 1 ] && grep -q '^window-render: FAIL (hidden: timeout)' <<<"$out" && ! grep -q 'NOT JUDGED' <<<"$out"; then
  ok "timeout on an awake, unlocked phone: FAIL"
else bad "timeout on an awake phone: FAIL" "rc=$rc"$'\n'"$out"; fi

# ship.sh window_gate killed at its deadline: the check's last verdict decides (wr_killed_nj).
eval "$(sed -n '/^  wr_killed_nj() {/,/^    case /p' "$src/tools/phone/ship.sh")"
kn() { printf '%s\n' "$@" > "$T/wl"; wr_killed_nj "$T/wl"; }
kn "start: the phone is Dozing, idle 1493 s - not woken: phone locked with PIN" "hidden check: x" && ok "killed, no verdict, the start left a dozing phone: NOT JUDGED" || bad "killed after a not-woken start: NOT JUDGED"
kn "hidden check: x" "window-render: NOT JUDGED (the phone is Dozing; timed out after 210 s) - x" && ok "killed after its NOT JUDGED verdict: NOT JUDGED" || bad "killed after NOT JUDGED: NOT JUDGED"
kn "start: awake and idle 900 s - kept awake through the check" "hidden check: x" && bad "killed on an awake phone, no verdict: FAIL" || ok "killed on an awake phone, no verdict: FAIL"
kn "hidden check: x" "FAIL: timeout (210 s)" "window-render: FAIL (hidden: timeout) - x" && bad "killed after its FAIL verdict: FAIL" || ok "killed after its FAIL verdict: FAIL"
grep -q 'wr_killed_nj "\$wl"; then echo "window-render: NOT JUDGED (killed' "$src/tools/phone/ship.sh" && ok "window_gate uses wr_killed_nj on a kill" || bad "window_gate uses wr_killed_nj on a kill"

# ship.sh unjudge: a false WINDOWS BROKEN taken back through the runner - cleared, the check owed with every window file.
(
  export HOME="$T/home3" GIT_CONFIG_GLOBAL="$T/gitconfig" GIT_CONFIG_NOSYSTEM=1 SHIP_DIR="$T/q3"
  mkdir -p "$HOME" "$SHIP_DIR" "$T/repo3"; cd "$T/repo3" || exit 1
  git init -q; git config user.email t@t; git config user.name t; echo a > f; git add .; git commit -qm A; A=$(git rev-parse HEAD)
  expect() { "$@" || { echo "expect failed: $*" >&2; exit 1; }; }
  echo "$A apk WebWindows.kt home.tsx" > "$SHIP_DIR/window-failed"; echo "$A" > "$SHIP_DIR/failed-apk"; echo "$A" > "$SHIP_DIR/window-unjudged"
  bash "$src/tools/phone/ship.sh" unjudge "${A:0:9}" >/dev/null 2>&1; expect test $? = 2   # --why required
  bash "$src/tools/phone/ship.sh" unjudge 123456789 --why x >/dev/null 2>&1; expect test $? = 3; expect test -s "$SHIP_DIR/window-failed"
  bash "$src/tools/phone/ship.sh" unjudge "${A:0:9}" --why "phone dozing + PIN-locked" > "$T/uj.out" 2>&1; expect test $? = 0
  expect test ! -e "$SHIP_DIR/window-failed"; expect test ! -e "$SHIP_DIR/failed-apk"
  expect test "$(cat "$SHIP_DIR/window-unjudged")" = none
  expect grep -q "^$A apk [0-9]* verdict taken back" "$SHIP_DIR/window-owed"
  expect grep -q "${A:0:9} apk window verdict NOT JUDGED (taken back" "$SHIP_DIR/shipped.log"
  bash "$src/tools/phone/ship.sh" status > "$T/st.out" 2>&1
  expect grep -q "WINDOW CHECK OWED: ${A:0:9} (apk) since .*verdict taken back" "$T/st.out"; if grep -q '^WINDOWS BROKEN' "$T/st.out"; then exit 1; fi
  # A SHELL BEHIND on the same tip keeps the APK failed.
  echo "$A apk WebWindows.kt" > "$SHIP_DIR/window-failed"; echo "$A" > "$SHIP_DIR/failed-apk"
  echo "2026-12-09 19:49:14 ${A:0:9} apk SHELL BEHIND - the phone serves x" >> "$SHIP_DIR/shipped.log"
  bash "$src/tools/phone/ship.sh" unjudge "$A" --why x >/dev/null 2>&1; expect test $? = 0
  expect test ! -e "$SHIP_DIR/window-failed"; expect test "$(cat "$SHIP_DIR/failed-apk")" = "$A"
) && ok "ship.sh unjudge: WINDOWS BROKEN cleared, the window check owed (every window file), status says why" ||
  bad "ship.sh unjudge"

# The user's page's window list changed during the check (11-03 241478a42: they closed a window, '2:-2,2' -> '1:2'):
# the user's action - NOT JUDGED (exit 2, ship.sh window_gate waits and retries), never a FAIL. Unchanged: goes on.
awk '/^windows_same\(\) \{/,/^\}/' "$src/tools/phone/verify/window-render.sh" > "$T/wsame.sh"
wsame() {   # wsame WL0 WL1: window-render.sh's own windows_same, with log/hclean stubbed -> rc in $rc, output in $out
  out=$(OUT=$T/out bash -c 'log() { echo "$*"; }; hclean() { echo hclean; }; . "$1" || exit 9
    type windows_same >/dev/null || exit 9; windows_same "$2" "$3"; echo "went on"' _ "$T/wsame.sh" "$1" "$2" 2>&1); rc=$?
}
wsame '2:-2,2' '1:2'
if [ $rc = 2 ] && grep -q '^window-render: NOT JUDGED (the user changed their windows)' <<<"$out" && grep -q hclean <<<"$out" \
   && ! grep -q 'went on\|FAIL' <<<"$out"; then ok "the user closed a window during the check: NOT JUDGED (waits), not FAIL"
else bad "the user closed a window during the check: NOT JUDGED" "rc=$rc"$'\n'"$out"; fi
wsame '1:2' '1:2'
[ $rc = 0 ] && grep -q 'went on' <<<"$out" && ok "the window list unchanged: the check goes on" || bad "the window list unchanged: goes on" "rc=$rc"$'\n'"$out"
grep -q '^  windows_same "\$wl0" "\$wl1"$' "$src/tools/phone/verify/window-render.sh" \
  && ok "the hidden check compares the user's windows through windows_same" || bad "the hidden check calls windows_same"
# ship.sh window_gate: rc 2 waits (requests kept, no window-failed), only another rc marks WINDOWS BROKEN.
awk '/^  window_gate\(\) \{/,/^  \}/' "$src/tools/phone/ship.sh" | grep -A4 'if \[ \$wrc = 2 \]' | grep -q 'return 2' \
  && ok "ship.sh: a NOT JUDGED check (rc 2) waits, not WINDOWS BROKEN" || bad "ship.sh: rc 2 waits"

# Exercise the real reap/check functions with an isolated Git history; no runner/device operations.
(
  export HOME="$T/home" GIT_CONFIG_GLOBAL="$T/gitconfig" GIT_CONFIG_NOSYSTEM=1
  mkdir -p "$HOME/.cache" "$T/repo"; cd "$T/repo" || exit 1
  git init -q; git config user.email t@t; git config user.name t
  mkdir -p shell/ui shell/dev shell/test targets/android/app/assets/widgets
  echo original > shell/ui/home.tsx; git add .; git commit -qm A; A=$(git rev-parse HEAD)
  echo widget > targets/android/app/assets/widgets/example.owl; git add .; git commit -qm B; B=$(git rev-parse HEAD)
  echo dev > shell/dev/check; echo test > shell/test/check; echo generated > shell/shell-build.txt
  echo tooling > shell/push.sh; git add .; git commit -qm nonpayload; Bmeta=$(git rev-parse HEAD)
  echo changed > shell/ui/home.tsx; git add .; git commit -qm C; C=$(git rev-parse HEAD)
  Q="$T/reap"; mkdir -p "$Q/apk" "$Q/done"
  # Source only production function definitions (not the runner's dispatch).
  . "$src/tools/phone/apk-inputs.sh"
  eval "$(sed -n '/^  shell_check() {/,/^  own_apk() /p' "$src/tools/phone/ship.sh")"
  eval "$(sed -n '/^  apk_shell_after() {/,/^  }/p' "$src/tools/phone/ship.sh")"
  eval "$(sed -n '/^  reap_apk_installed() {/,/^  }/p' "$src/tools/phone/ship.sh")"
  eval "$(sed -n '/^  done_req() {/,/^  owed_window() {/p' "$src/tools/phone/ship.sh" | sed '$d')"
  served_shell() { echo "$A"; }
  mail() { echo "$*" >> "$Q/mail"; }
  units_publish() { :; }; render_watch() { :; }; e2e_round() { :; }
  done_req() { mv "$1" "$Q/done/"; }
  window_gate() { return "$verdict"; }
  expect() { "$@" || exit 1; }
  shell_contains "$Bmeta" "$A" || exit 1
  expect test -z "$(delta "$A" "$Bmeta")"
  if shell_contains "$C" "$A"; then exit 1; fi
  # Legacy inflated live B also converges without a false reapply. Two unjudged retries then PASS.
  # origin's tip = the APK's (no newer tip to supersede the NOT JUDGED wait - the 11-26 test below covers that).
  git checkout -q "$A"; inst=$A
  echo "$B" > "$Q/live"; echo "$A" > "$Q/apk/shell-tip"
  printf 'sha=%s\n' "$A" > "$Q/a.req"; printf 'sha=%s\n' "$B" > "$Q/widget.req"
  for verdict in 2 2; do
    reap_apk_installed "$A"; rc=$?
    expect test "$rc" = 2; expect test -f "$Q/a.req"; expect test -f "$Q/widget.req"
    expect test ! -f "$Q/failed-apk"; expect test ! -f "$Q/mail"
  done
  verdict=0; reap_apk_installed "$A" || exit 1
  expect test "$(cat "$Q/live")" = "$A"
  expect test -f "$Q/done/a.req"; expect test -f "$Q/widget.req"
  expect test ! -f "$Q/failed-apk"; expect test ! -f "$Q/mail"
  inst=$A; pending_apk "$B" || exit 1
  # A real newer shell still fails/reapplies, and is NOT labelled a window failure.
  rm -f "$Q/apk/shell-want"
  echo "$C" > "$Q/live"; printf 'sha=%s\n' "$A" > "$Q/a.req"
  verdict=2; reap_apk_installed "$A"; expect test "$?" = 2
  verdict=0; reap_apk_installed "$A" > "$Q/failure.log"
  expect test "$(cat "$Q/failed-apk")" = "$A"; expect test -f "$Q/a.req"
  expect grep -q 'APK installed but SHELL BEHIND' "$Q/failure.log"
  if grep -q 'WINDOWS BROKEN' "$Q/failure.log"; then exit 1; fi
  expect grep -q 're-applying' "$Q/mail"
  # A real window failure remains a failure independently of payload equivalence.
  rm -f "$Q/apk/shell-want"
  echo "$A" > "$Q/live"; verdict=1; reap_apk_installed "$A" > "$Q/window.log"
  expect grep -q 'APK installed but WINDOWS BROKEN' "$Q/window.log"
  expect test -f "$Q/a.req"
) && ok "APK-only A->B: retries then PASS, payload equivalence, widget pending; real shell/window failures retained" ||
  bad "APK reap stamp/payload regression"

# 11-26 (90 min stall): an APK's NOT JUDGED wait is superseded by a newer origin tip that needs an APK too (its
# requests ride along, its base kept for the next check), and bounded by WINDOW_WAIT_MAX_S (installed = shipped
# unchecked, the check owed). Real reap_apk_installed/window_owe/shipped_as/window_wait, isolated Git, no device.
(
  export HOME="$T/home2" GIT_CONFIG_GLOBAL="$T/gitconfig" GIT_CONFIG_NOSYSTEM=1
  mkdir -p "$HOME/.cache/powos-ship-snapshot" "$T/repo2"; cd "$T/repo2" || exit 1
  git init -q; git config user.email t@t; git config user.name t
  mkdir -p shell/ui targets/android/app
  echo a > shell/ui/home.tsx; echo k > targets/android/app/K.kt; git add .; git commit -qm A0; A0=$(git rev-parse HEAD)
  echo b > targets/android/app/WebWindows.kt; echo b > shell/ui/home.tsx; git add .; git commit -qm A; A=$(git rev-parse HEAD)
  echo "$A0" > "$HOME/.cache/powos-ship-snapshot/commit"
  Q="$T/reap2"; mkdir -p "$Q/apk" "$Q/done"
  . "$src/tools/phone/apk-inputs.sh"
  eval "$(sed -n '/^  shell_check() {/,/^  own_apk() /p' "$src/tools/phone/ship.sh")"
  eval "$(sed -n '/^  apk_shell_after() {/,/^  }/p' "$src/tools/phone/ship.sh")"
  eval "$(sed -n '/^  reap_apk_installed() {/,/^  }/p' "$src/tools/phone/ship.sh")"
  eval "$(sed -n '/^  done_req() {/,/^  owed_window() {/p' "$src/tools/phone/ship.sh" | sed '$d')"
  eval "$(sed -n '/^  window_wait() {/,/^  }/p' "$src/tools/phone/ship.sh")"
  served_shell() { echo "$A"; }
  mail() { echo "$*" >> "$Q/mail"; }
  units_publish() { :; }; render_watch() { :; }; e2e_round() { :; }
  window_gate() { echo "$1" >> "$Q/gate-bases"; return "$verdict"; }
  expect() { "$@" || { echo "expect failed: $*" >&2; exit 1; }; }
  inst=$A; echo "$A" > "$Q/live"; echo "$A" > "$Q/apk/shell-tip"
  printf 'sha=%s\n' "$A" > "$Q/a.req"
  # 1. Not yet bounded, HEAD = A: waits.
  verdict=2; reap_apk_installed "$A"; expect test "$?" = 2; expect test -f "$Q/a.req"
  expect test "$(head -1 "$Q/gate-bases")" = "$A0"
  # 2. A newer tip on top that needs an APK: superseded - rc 0, the request NOT done (rides along), base kept.
  echo c > targets/android/app/WebWindowLaunch.kt; git add .; git commit -qm N; N=$(git rev-parse HEAD)
  printf 'sha=%s\n' "$N" > "$Q/n.req"
  reap_apk_installed "$A" > "$Q/sup.log"; expect test "$?" = 0
  expect test -f "$Q/a.req"; expect test -f "$Q/n.req"
  expect test "$(cat "$Q/window-unjudged")" = "$A0"; expect test -s "$Q/window-wait-since"
  expect grep -q 'superseded by' "$Q/sup.log"; expect test ! -f "$Q/apk/window-wait"; expect test ! -f "$Q/window-owed"
  # 3. The new tip's APK reap: NOT JUDGED, its check runs on the kept base; the carried clock is past the bound ->
  #    installed counts as shipped (unchecked), both requests done, the check owed, logged + mailed.
  rm -rf "$Q/apk"; mkdir -p "$Q/apk"; echo "$N" > "$Q/apk/shell-tip"; inst=$N; echo "$N" > "$Q/live"
  echo $(( $(date +%s) - 4000 )) > "$Q/window-wait-since"
  : > "$Q/gate-bases"; reap_apk_installed "$N" > "$Q/own.log"; expect test "$?" = 0
  expect test ! -f "$Q/a.req"; expect test ! -f "$Q/n.req"
  expect grep -q "^result=shipped-unchecked:${N:0:9}:apk" "$Q/done/a.req"
  expect test -s "$Q/window-owed"; expect test "$(cat "$Q/window-unjudged")" = "$A0"
  expect grep -q 'SHIPPED UNCHECKED' "$Q/shipped.log"; expect grep -q 'SHIPPED UNCHECKED' "$Q/mail"
  expect test ! -f "$Q/failed-apk"
  # 4. Under the bound with a fresh clock: still waits (the don't-wake rule is window-render's; nothing forced).
  rm -f "$Q/window-wait-since" "$Q/window-owed" "$Q/window-unjudged"; rm -rf "$Q/apk"; mkdir -p "$Q/apk"; echo "$N" > "$Q/apk/shell-tip"
  printf 'sha=%s\n' "$N" > "$Q/n2.req"
  reap_apk_installed "$N"; expect test "$?" = 2; expect test -f "$Q/n2.req"
  # 5. The shell wait (window_wait): an APK-needing newer tip supersedes it now (it was shell-only before).
  rm -rf "$Q/apk"; rm -f "$Q/window-unjudged" "$Q/window-wait-since"; inst=$N
  printf 'ww_at=%s\nww_since=%s\nww_base=%s\nww_tip=%s\nwho_s=t\nsn=x\n' "$(date +%s)" "$(date +%s)" "$A" "$N" > "$Q/window-wait"
  echo d > targets/android/app/FreeformTasks.kt; git add .; git commit -qm M
  window_wait > "$Q/ww.log"; expect test "$?" = 1; expect test ! -f "$Q/window-wait"
  expect test "$(cat "$Q/window-unjudged")" = "$A"
  # 6. The shell wait past the bound: shipped (shell_done), its requests shipped-unchecked, owed.
  git reset -q --hard "$N"; rm -f "$Q/window-unjudged" "$Q/window-wait-since" "$Q/window-owed"
  printf 'sha=%s\n' "$N" > "$Q/s.req"
  { printf 'ww_at=0\nww_since=%s\nww_base=%s\nww_tip=%s\nwho_s=t\nsn=x\n' "$(( $(date +%s) - 4000 ))" "$A" "$N"
    sreqs=("$Q/s.req"); nreqs=(); declare -p sreqs nreqs; } > "$Q/window-wait"
  sync_hacks() { :; }
  eval "$(sed -n '/^  shell_done() {/,/^  }/p' "$src/tools/phone/ship.sh")"
  window_wait > "$Q/ww2.log"; expect test "$?" = 1
  expect grep -q "^result=shipped-unchecked:${N:0:9}:shell" "$Q/done/s.req"; expect test -s "$Q/window-owed"
  # 7. Phone checks paused (12-23): a fresh wait is owed at once, nothing waits out the bound.
  rm -f "$Q/window-unjudged" "$Q/window-owed"; mkdir -p "$HOME/.cache/powos-verify-queue"; : > "$HOME/.cache/powos-verify-queue/paused"
  printf 'sha=%s\n' "$N" > "$Q/p.req"
  { printf 'ww_at=0\nww_since=%s\nww_base=%s\nww_tip=%s\nwho_s=t\nsn=x\n' "$(date +%s)" "$A" "$N"
    sreqs=("$Q/p.req"); nreqs=(); declare -p sreqs nreqs; } > "$Q/window-wait"
  window_wait > "$Q/ww3.log"; expect test "$?" = 1; expect test -s "$Q/window-owed"
  expect grep -q 'checks are paused' "$Q/ww3.log"; expect test -f "$Q/done/p.req"
) && ok "window wait: an APK tip supersedes it (requests ride along), WINDOW_WAIT_MAX_S ships unchecked + owes the check" ||
  bad "window wait supersede/bound regression"

[ $fails = 0 ] && echo "all passed" || echo "$fails failed"
exit $(( fails > 0 ))
