#!/bin/bash
# lanes: emu phone
# system-tools.sh [OUT] (Mac side; docs/VOICE.md "Native tools", systemtools/SystemTools.kt): the App API "system"
# actions through home's bridge (system.tool, as voice and the page call them). Harmless and cleaned up:
#   - battery (a read) answers a percent and a spoken line;
#   - a test alarm (label "PowOS check <id>", once, at the minute before now = ~24 h away) is set in the clock app,
#     listed, refused for delete without confirm (needs_confirm), then deleted with confirm:true and gone from the list;
#   - a 1-minute timer "check <id>" starts, is listed with <= 60 s left, shows its countdown notification, then is
#     cancelled (gone from the list and the notification shade) before it can ring.
# The trap deletes the alarm and cancels the timer on any exit. No touch. dumpsys alarm's next-alarm-clock lines
# before/after are kept in OUT for review (no app can read the clock app's alarms).
# Exit 1 + "FAIL:" on a miss, 3 on no window, 5 + "ENV:" when it can't run.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
OUT=${1:-$HOME/.cache/powos-verify/system-tools-$(date +%m%d-%H%M)}; mkdir -p "$OUT"
L=$HOME/.cache/powos-verify.lock
. "$here/base.sh"
. "$here/window-lock.sh"; window_lock system-tools 60 "${MAX_WAIT:-10800}"
ID=$(date +%s); LABEL="PowOS check $ID"; TNAME="check $ID"
tool() { hcall system.tool "['$1',$2]" "${3:-v=>JSON.stringify(v)}"; }
cleanup() {
  tool alarm_delete "{label:'$LABEL',confirm:true}" 'v=>String(v.ok)' >/dev/null
  tool timer_cancel "{name:'$TNAME'}" 'v=>String(v.ok)' >/dev/null
}
trap 'cleanup; [ "${LOCK_HELD:-0}" = 1 ] || rm -rf "$L"' EXIT
log() { echo "$*" | tee -a "$OUT/log.txt"; }

b=$(tool battery '{}')
case "$b" in ERR* | "" | *"no such call"*) echo "ENV: no system.tool on home ($b) - an APK before the system tools?"; trap - EXIT; exit 5 ;; esac
log "battery: $b"
case "$b" in *'"ok":true'*'"percent":'*) ;; *) fail "battery answered $b" ;; esac

# --- alarm: the minute before now on the phone's clock, once (a leftover would ring in ~24 h, never soon)
s=$(sh_ "date +%s"); vb_int "$s" || { echo "ENV: no phone clock ('$s')"; exit 5; }
AT=$(sh_ "date -d @$((s - 60)) +%H:%M" 2>/dev/null); [ -n "$AT" ] || AT=$(date -r $((s - 60)) +%H:%M)
sh_ "dumpsys alarm | grep -A3 -i 'next alarm clock'" >"$OUT/alarm-before.txt" 2>&1
r=$(tool alarm_set "{time:'$AT',label:'$LABEL'}"); log "alarm_set: $r"
case "$r" in *'"ok":true'*) ;; *) fail "alarm_set: $r" ;; esac
n=$(tool alarm_list '{}' "v=>String(v.data.alarms.filter(a=>a.label==='$LABEL').length)"); log "listed: $n"
[ "$n" = 1 ] || fail "alarm_list shows the test alarm $n times"
r=$(tool alarm_delete "{label:'$LABEL'}" 'v=>String(!!v.needs_confirm)'); log "delete without confirm -> needs_confirm $r"
[ "$r" = true ] || fail "alarm_delete ran without confirm ($r)"
r=$(tool alarm_delete "{label:'$LABEL',confirm:true}"); log "alarm_delete: $r"
case "$r" in *'"ok":true'*) ;; *) fail "alarm_delete: $r" ;; esac
n=$(tool alarm_list '{}' "v=>String(v.data.alarms.filter(a=>a.label==='$LABEL').length)")
[ "$n" = 0 ] || fail "the test alarm is still listed after delete ($n)"
sh_ "dumpsys alarm | grep -A3 -i 'next alarm clock'" >"$OUT/alarm-after.txt" 2>&1

# --- timer: 1 minute, listed, its countdown shown, cancelled before it rings
r=$(tool timer_start "{seconds:60,name:'$TNAME'}"); log "timer_start: $r"
case "$r" in *'"ok":true'*) ;; *) fail "timer_start: $r" ;; esac
left=$(tool timer_list '{}' "v=>String((v.data.timers.find(t=>t.name==='$TNAME')||{left_s:-1}).left_s)"); log "left: $left s"
vb_int "$left" && [ "$left" -ge 1 ] && [ "$left" -le 60 ] || fail "timer_list: '$TNAME' left $left"
c=$(sh_ "dumpsys notification --noredact | grep -c 'Check $ID'"); log "countdown notification lines: $c"
[ "${c:-0}" -ge 1 ] 2>/dev/null || fail "no countdown notification for the timer"
r=$(tool timer_cancel "{name:'$TNAME'}"); log "timer_cancel: $r"
case "$r" in *'"ok":true'*'"undo":'*) ;; *) fail "timer_cancel: $r" ;; esac
n=$(tool timer_list '{}' "v=>String(v.data.timers.filter(t=>t.name==='$TNAME').length)")
[ "$n" = 0 ] || fail "the timer is still listed after cancel ($n)"
c=$(sh_ "dumpsys notification --noredact | grep -c 'Check $ID'")
[ "${c:-1}" = 0 ] || fail "the countdown notification stayed after cancel ($c)"

trap - EXIT; [ "${LOCK_HELD:-0}" = 1 ] || rm -rf "$L"
echo "artefacts: $OUT"
result "system tools: battery read, a test alarm set/listed/confirm-gated/deleted, a 1-min timer started/listed/shown/cancelled"
