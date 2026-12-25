#!/bin/bash
# lanes: phone
# tools/phone/verify/agent-cards-deck.sh: the Agent cards app (apps/agent-cards) is on the phone and reads the PC's live
# deck through the app's own network door, with every field its cards draw. Read-only: a real swipe instructs or stops a
# real agent, so none is sent (what each swipe sends is the app's own tests). Prints counts, never a card's text.
# Exit 0 PASS, 1 FAIL, 3 the PC's deck doesn't answer the phone (PC off, or no VPN).
set -uo pipefail
cd "$(dirname "$0")/../../.." || exit 1
A=tools/phone/adb.sh
PC=$(sed -nE 's/^const PC = "([^"]+)";.*/\1/p' apps/agent-cards/ui/lib/deck.ts)
[ -n "$PC" ] || { echo "FAIL: no PC address in apps/agent-cards/ui/lib/deck.ts"; exit 1; }
export CDP_TIMEOUT_S=40
js='(async()=>{const a=await importShim("./apps/pages.ts");if(!a.installedApps.value.some(x=>x.id==="local.agent-cards"))return "not installed";
const n=await importShim("./apps/net.ts");let r;try{r=await n.net.fetch("local.agent-cards","'$PC'/api/deck")}catch(e){return "net "+(e.kind||e)}
if(r.status!==200)return "status "+r.status;const d=r.json(),all=[d.ask,d.done,d.work];if(!all.every(Array.isArray))return "no lists";
const bad=all.flat().filter(c=>!c.id||!c.name||typeof c.updated==="undefined").length,ask=d.ask.filter(c=>c.ask&&!c.ask.id).length;
return ["deck",d.ask.length,d.done.length,d.work.length,"bad",bad+ask].join(" ")})()'
r=$(tools/phone/cdp.sh eval home "$js" 2>&1 | tail -1 | tr -d '\r"')
echo "read inside PowOS: $r"
case "$r" in
  "deck "*" bad 0") echo "PASS: Agent cards is installed and reads the live deck (ask, done, working: ${r#deck })" ;;
  net\ *) "$A" shell "curl -s -m 8 -o /dev/null -w '%{http_code}' $PC/api/deck" </dev/null 2>/dev/null | grep -q 200 \
      && { echo "FAIL: the phone reaches the deck but the app doesn't: $r"; exit 1; }
    echo "SKIP: the PC's deck doesn't answer the phone"; exit 3 ;;
  *) echo "FAIL: $r"; exit 1 ;;
esac
