#!/bin/bash
# lanes: phone
# home-workflows-apply.sh [OUT]: the user's home rearranged for their workflows (the user, 12-01: "go through my widgets
# and set up a home screen ... optimized for my own workflows"; design + usage data: docs/research/home-workflows-
# 2026-12-02.md). In a free window (window_lock: nobody touching the phone for 120 s), no touch injected:
#   1. the layout as it is saved: OUT/before.json on the Mac AND the store "home.layout.previous" on the phone
#      (shell/hosts/layoutsave.ts format) - Settings > style > home "previous layout" restores it in one tap;
#   2. the new layout through the host's own bridge (home.add / home.place / store.set, as the page's calls): page 1 =
#      daily (agents + board, performance, today, games, the apps used most), page 3 = the rest (lights, mail,
#      photos, media); the dock = the most used; the wide screen's cells side by side (host page 1 left, 3 right);
#      nothing removed;
#   3. home reloaded and shot on both screens (cmd device_state forced and always reset): OUT/after-{folded,wide}.png.
# Run once: refuses when home.layout.previous already holds a "workflow layout" (FORCE=1 to redo).
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd); T=$here/..; A="$T/adb.sh"
OUT=${1:-$HOME/.cache/powos-verify/home-workflows-$(date +%m%d-%H%M)}; mkdir -p "$OUT"
L=$HOME/.cache/powos-verify.lock
. "$here/base.sh"
q() { "$T/cdp.sh" eval home "$1" 2>/dev/null | tail -1 | tr -d '"\\\r'; }
HC='const hc=(m,a)=>new Promise((ok,no)=>{const h=window.__powosHost,id=920000+Math.floor(Math.random()*9999),r=h.resolve,j=h.reject;const done=()=>{h.resolve=r;h.reject=j};h.resolve=(i,v)=>i===id?(done(),ok(v)):r(i,v);h.reject=(i,e)=>i===id?(done(),no(e)):j(i,e);PowosHost.postMessage(JSON.stringify([id,m,JSON.stringify(a)]))});const b64=(v)=>btoa(unescape(encodeURIComponent(JSON.stringify(v))));'
FORCED=0
unforce() { [ "$FORCED" = 1 ] && { "$A" shell cmd device_state state reset >/dev/null 2>&1; FORCED=0; sleep 3; }; return 0; }
. "$here/window-lock.sh"; window_lock home-workflows 120 "${MAX_WAIT:-10800}"
trap 'unforce; [ "${LOCK_HELD:-0}" = 1 ] || rm -rf "$L"' EXIT
say() { echo "== $*" | tee -a "$OUT/log.txt"; }

s=$(sh_ "dumpsys power | sed -n s/.*mWakefulness=//p | head -1")
[ "$s" = Awake ] || { echo "the screen is $s - not woken (rule); nothing done"; exit 3; }
sh_ "am start -W -a android.intent.action.MAIN -c android.intent.category.HOME >/dev/null"; sleep 1.5
[ "$(q '!!document.querySelector(".pages")')" = true ] || { echo "FAIL: home's page isn't up"; exit 1; }

say "save the layout (Mac: $OUT/before.json, phone: store home.layout.previous)"
prev=$(q "(async()=>{$HC const p=await hc('store.get',['home.layout.previous']);return p&&p.why==='workflow layout'?'done':'no'})()")
[ "$prev" = "done" ] && [ "${FORCE:-0}" != 1 ] && { echo "already applied (home.layout.previous is the workflow layout's backup); FORCE=1 to redo"; exit 0; }
SNAP="(async()=>{$HC const st={};for(const k of ['home.wide','home.flow','home.stacks'])st[k]=await hc('store.get',[k]);const d=await hc('store.get',['dock']);return b64({v:1,at:Date.now(),why:'workflow layout',home:await hc('home.get',[]),stores:st,dock:Array.isArray(d)?d:null})})()"
b=$(q "$SNAP"); echo "$b" | base64 -d > "$OUT/before.json" 2>/dev/null
python3 -c "import json,sys;d=json.load(open('$OUT/before.json'));sys.exit(0 if d['home']['items'] else 1)" 2>/dev/null || { echo "FAIL: couldn't read the layout"; exit 1; }
r=$(q "(async()=>{$HC const s=JSON.parse(decodeURIComponent(escape(atob('$b'))));await hc('store.set',['home.layout.previous',s]);const back=await hc('store.get',['home.layout.previous']);return back&&back.at===s.at?'ok':'no'})()")
[ "$r" = ok ] || { echo "FAIL: the backup didn't reach the phone's store - nothing changed"; exit 1; }

say "apply the workflow layout"
# [key, folded cell, host page]; app entries are [the app's key] and get added when not on home yet.
APPLY='(async()=>{'"$HC"'
const C=(x,y,w,h)=>({x,y,w,h});
const P1=[["panel:agents",C(0,0,6,3)],["55-performance.owl",C(0,3,3,3)],["10-today.owl",C(3,3,3,3)],["50-games.owl",C(0,6,6,3)],
 ["a:com.discord/.main.MainDefault",C(0,13,1,1)],["l:org.kde.kate",C(1,13,1,1)],["l:org.powos.plasma",C(2,13,1,1)],
 ["a:com.termux/.app.TermuxActivity",C(3,13,1,1)],["a:com.wireguard.android/.activity.MainActivity",C(4,13,1,1)],["a:com.android.settings/.Settings",C(5,13,1,1)]];
const P3=[["panel:app:local.lights/main",C(0,0,6,3)],
 ["a:com.google.android.gm/.ConversationListActivityGmail",C(0,13,1,1)],["a:com.oneplus.gallery/com.coloros.gallery3d.app.MainActivity",C(1,13,1,1)],
 ["a:com.google.android.youtube/.app.honeycomb.Shell$HomeActivity",C(2,13,1,1)],["a:com.google.android.calendar/com.android.calendar.AllInOneActivity",C(3,13,1,1)],
 ["a:com.google.android.apps.docs/.app.NewMainProxyActivity",C(4,13,1,1)],["l:venice-unleashed",C(5,13,1,1)]];
const DOCK=["a:com.oneplus.calculator/com.android.calculator2.Calculator","a:com.android.chrome/com.google.android.apps.chrome.Main","l:org.kde.dolphin","a:com.oplus.camera/.Camera","l:steam","a:com.powterm/.MainActivity"];
const itemKey=k=>k.startsWith("a:")?"app:"+k.slice(2):k.startsWith("l:")?"linux:"+k.slice(2):k;
const h=await hc("home.get",[]);const on=new Set(h.items.map(i=>i.key));const log=[];const wide={...(await hc("store.get",["home.wide"])||{})};const keys=[];
for(const [page,list] of [[1,P1],[3,P3]])for(const [k,c] of list){let key=itemKey(k);
 if(!on.has(key)){if(!k.startsWith("a:")&&!k.startsWith("l:")){log.push("missing "+key);continue}
  try{key=await hc("home.add",[k,page,{x:c.x,y:c.y}]);log.push("added "+key)}catch(e){log.push("add failed "+k+": "+e);continue}}
 try{await hc("home.place",[key,c,page])}catch(e){log.push("place failed "+key+": "+e)}
 wide[key]={...c,x:page===3?c.x+7:c.x,hp:page};keys.push(key)}
await hc("store.set",["home.wide",wide]);
const f=await hc("store.get",["home.flow"])||{v:1,rows:{wide:13,folded:14}};
await hc("store.set",["home.flow",{...f,v:1,at:Date.now(),pins:{wide:keys,folded:keys}}]);
await hc("store.set",["dock",DOCK]);
return b64({log,placed:keys.length})})()'
r=$(q "$APPLY"); echo "$r" | base64 -d > "$OUT/apply.json" 2>/dev/null; cat "$OUT/apply.json" | tee -a "$OUT/log.txt"; echo
q 'location.reload(),1' >/dev/null; sleep 6

say "after: both screens"
screen=$(q 'innerWidth>=700?"wide":"folded"')
"$T/shot.sh" "$OUT/after-$screen.png" 2>&1 | tail -1
[ "$screen" = wide ] && to=0 || to=3
"$A" shell cmd device_state state $to >/dev/null; FORCED=1; sleep 6
other=$(q 'innerWidth>=700?"wide":"folded"')
"$T/shot.sh" "$OUT/after-$other.png" 2>&1 | tail -1
unforce
python3 -c "import json,sys;d=json.load(open('$OUT/apply.json'));bad=[l for l in d['log'] if 'failed' in l or 'missing' in l];print('placed',d['placed'],'problems',bad);sys.exit(1 if bad else 0)" | tee -a "$OUT/log.txt"
rc=${PIPESTATUS[0]}
echo "revert: Settings > style > home > previous layout > restore (or the store home.layout.previous; Mac copy $OUT/before.json)"
[ "$rc" = 0 ] && echo "PASS: workflow layout applied, backup saved, shots in $OUT" || { echo "FAIL: some items didn't go through (apply.json)"; exit 1; }
