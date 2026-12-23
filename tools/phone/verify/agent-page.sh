#!/bin/bash
# lanes: phone
# agent-page.sh [inner|cover] [OUT] (board agent-page-is-useless-show-the-question-let-me-a; the user 12-09: "look at
# this page, it's bullshit"): one agent's page on the live fleet. Home, the page swipe to the AI page, its Agents tab,
# then the first row that waits on the user (else the first row) tapped open (injected); read over CDP (read only):
# a waiting one shows its question at the top (.ag-pending right under the head card) with its answer (an input, or
# allow / deny), the head card one state line (never "Idle" beside a waiting reason), no raw tag ("<ta", "<task") in
# the activity, no "started a helper" / "a helper finished" rows, the answer box naming a session ("… on <host>") or
# an inbox, the page filling the screen; screencap. NOTHING is typed or sent to any session. The headless twin:
# shell/dev/agent-page-check.js (gate agent-page-*). Screen: inner (default) or cover. Restores: back, Chat, home.
# Exit 0 pass, 1 fail, 3 a real touch / screen not awake (re-queued), 5 can't run (no agent row). Injected input only.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd); T=$here/..; ROOT=$(cd "$T/../.." && pwd)
SCREEN=inner; case "${1:-}" in cover | inner) SCREEN=$1; shift ;; esac
OUT=${1:-$HOME/.cache/powos-verify/agent-page-$SCREEN-$(date +%m%d-%H%M)}; mkdir -p "$OUT"
L=$HOME/.cache/powos-verify.lock
TASK=${BOARD_TASK:-agent-page-is-useless-show-the-question-let-me-a}
. "$here/base.sh"  # sh_ and the shared check helpers (tools/phone/verify/base.sh)
irq() { sh_ "awk '/touch-0/{s+=\$2+\$3+\$4+\$5+\$6+\$7+\$8+\$9} END{print s}' /proc/interrupts"; }
cdp() { "$T/cdp.sh" eval home "$1" 2>&1 | tr -d '\\' | tail -1 | sed 's/^"//; s/"$//'; }
restore() { sh_ "am start -a android.intent.action.MAIN -c android.intent.category.HOME >/dev/null; cmd device_state state reset"; echo "restored"; }
. "$here/window-lock.sh"; window_lock agent-page.sh 150
trap 'restore; [ "${LOCK_HELD:-0}" = 1 ] || rm -rf "$L"' EXIT
chk() { [ "$(irq)" = "$I0" ] || { echo "STOP: a real touch at $1 - restoring"; exit 3; }; }
s=$(sh_ "dumpsys power | sed -n s/.*mWakefulness=//p | head -1")
[ "$s" = Awake ] || { echo "the screen is $s - not woken (rule); nothing done"; exit 3; }
FOLD=0; [ "$SCREEN" = inner ] && FOLD=3
sh_ "echo \$(( \$(date +%s) + 8 )) > /data/local/tmp/powos-selfinput; cmd device_state state $FOLD"
# Its own fold wakes the other panel and moves the touch counters (12-23: seven runs stopped as "a real touch at fold"):
# counted from here. A touch before it is the queue's to see (wl_touched).
sleep 3; I0=$(irq)
WH=$(sh_ "wm size" | sed -nE 's/.*(Override|Physical) size: ([0-9]+)x([0-9]+).*/\2 \3/p' | tail -1)
W=${WH% *}; H=${WH#* }; echo "on: ${W}x${H} ($SCREEN)"
keyguard_off "$W" "$H" || { echo "ENV: the keyguard didn't go (a PIN?) - stopping"; exit 5; }
sh_ "dumpsys window | grep -m1 mCurrentFocus" | grep -qi PowosLock && { sh_ "input swipe $((W / 2)) $((H * 9 / 10)) $((W / 2)) $((H / 4)) 300"; sleep 1.5; }
chk lock
sh_ "am start -W -a android.intent.action.MAIN -c android.intent.category.HOME >/dev/null"; sleep 1.5; chk home
sh_ "input swipe $((W * 3 / 10)) $((H / 2)) $((W * 9 / 10)) $((H / 2)) 350"; sleep 1.5; chk ai
# An element's centre in screen pixels ("x y"), from the live page (read only).
at() { cdp 'JSON.stringify((()=>{const e='"$1"';if(!e)return "";const r=e.getBoundingClientRect();return Math.round((r.left+r.width/2)*devicePixelRatio)+" "+Math.round((r.top+r.height/2)*devicePixelRatio)})())' | tr -d '"'; }
xy=$(at '[...document.querySelectorAll(".ai-screen.shown .ai-seg")].find((e)=>e.textContent.trim().startsWith("Agents"))')
[ -n "$xy" ] || { "$T/shot.sh" "$OUT/no-tab.png" >/dev/null 2>&1; echo "on screen: $(cdp 'JSON.stringify([[...document.querySelectorAll(".ai-screen")].map((e)=>e.className),[...document.querySelectorAll(".webwindow")].map((e)=>e.textContent.slice(0,30))])')"; echo "SKIP: no Agents tab on the AI page ($OUT/no-tab.png)"; exit 5; }
sh_ "input tap $xy"; sleep 1.5; chk agents
# The first row that waits on the user (its state words), else the first row.
xy=$(at '(()=>{const rows=[...document.querySelectorAll(".ai-screen.shown .ag-row-line")];return rows.find((r)=>/need|wait|wants|permission|answer/i.test(r.textContent))??rows[0]})()')
[ -n "$xy" ] || { echo "SKIP: no agent row to open"; exit 5; }
sh_ "input tap $xy"; sleep 2; chk row
probe='JSON.stringify((()=>{const v=document.querySelector(".ag-liveview");if(!v)return {shown:false};const t=(e)=>(e?.textContent??"").replace(/\s+/g," ").trim();const card=v.querySelector(".fl-live");const p=v.querySelector(".ag-pending, section:has(> .ag-ask)");const say=v.querySelector(".ag-say input");const sc=v.closest(".ag-scroll")?.getBoundingClientRect();const ft=v.querySelector(".ag-foot")?.getBoundingClientRect();return {shown:true,head:t(card),needs:!!card?.querySelector(".fl-need"),pending:!!p,first:!!p&&card?.nextElementSibling===p,answer:!!p&&!!p.querySelector("input, button"),act:t(v.querySelector(".ag-activity")),say:say?.placeholder??"",gap:sc&&ft?Math.round(sc.bottom-ft.bottom):0}})())'
res=$(cdp "$probe")
"$T/shot.sh" "$OUT/agent-page-$SCREEN.png" >/dev/null 2>&1
sh_ "input keyevent KEYCODE_BACK"; sleep 0.8
restore; trap - EXIT; [ "${LOCK_HELD:-0}" = 1 ] || rm -rf "$L"
[ -f "$OUT/agent-page-$SCREEN.png" ] && "$T/review-image.sh" "$OUT/agent-page-$SCREEN.png" >/dev/null &&
  python3 "$ROOT/lib/ai/agents/powos-agents-cli" task set "$TASK" --image "/home/powos/design-qa/agent-page-$SCREEN.png" >/dev/null 2>&1
echo "$res"
judge=$(cat <<'PY'
import json, re, sys
raw = sys.stdin.read().strip()
try:
    p = json.loads(raw)
except Exception:
    print(f"FAIL: no page read over CDP ({raw[:160]})"); sys.exit(1)
bad = []
if not p.get("shown"):
    print("FAIL: the agent's page didn't open"); sys.exit(1)
if p["needs"] and re.search(r"\bIdle\b", p["head"]): bad.append(f"the head card says Idle beside a waiting reason: {p['head']!r}")
if p["needs"] and not p["pending"]: bad.append("it waits on the user but no question is shown")
if p["pending"] and not p["first"]: bad.append("the question isn't right under the head card")
if p["pending"] and not p["answer"]: bad.append("the question has no answer field or buttons")
if re.search(r"<ta|<task|<\w+-", p["act"]): bad.append(f"a raw tag in the activity: {p['act'][:120]!r}")
if re.search(r"started a helper|a helper finished|helper done", p["act"]): bad.append("helper start/finish rows in the activity")
if p["say"] and not re.search(r" on \S+|inbox", p["say"]): bad.append(f"the answer box names no session: {p['say']!r}")
if p["gap"] > 40: bad.append(f"the page ends {p['gap']} px above the screen's bottom")
print("FAIL: " + "; ".join(bad) if bad else f"PASS: the agent page - question first with its answer ({p['pending']}), one state line, plain activity, box {p['say']!r}")
sys.exit(1 if bad else 0)
PY
)
echo "$res" | python3 -c "$judge"
