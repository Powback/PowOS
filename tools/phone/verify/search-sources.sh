#!/bin/bash
# lanes: emu phone
# search-sources.sh [OUT] (board search-finds-contacts-files-web-and-does-quick-m; 4d155bce shell/searchsources.ts,
# searchmath.ts, host SearchSources.kt): the launcher search's own sources on the phone, read only, no touch - nothing is
# opened, typed or dialled:
#   1. quick math: mathResult("12*7") answers 84 and a unit conversion answers (searchmath's own entry, as the bar uses);
#   2. web: webResult(q) is the "Search the web for" row;
#   3. contacts: with the source on (search.state), a contact the phone really has (its first name, read from Android's
#      contacts provider over adb) is found by the launcher's contacts provider as typed (its first 3 letters);
#   4. files: with the source on, the files provider answers a list (no error) for a common term.
# A source that is off (permission not given, search.state) is a SKIP line for that source, not a FAIL.
# Exit 0 PASS, 1 FAIL, 3 no free window, 5 SKIP (no phone / an APK before the search sources).
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
OUT=${1:-$HOME/.cache/powos-verify/search-sources-$(date +%m%d-%H%M%S)}; mkdir -p "$OUT"
. "$here/base.sh"
. "$here/window-lock.sh"
window_lock search-sources.sh 30
trap wl_release EXIT
log() { echo "$*" | tee -a "$OUT/log.txt"; }
name=$(sh_ "content query --uri content://com.android.contacts/contacts --projection display_name" | sed -nE 's/^Row: [0-9]+ display_name=([A-Za-z]{3,}).*/\1/p' | head -1)
log "a contact on the phone: ${name:-none}"
q=${name:0:3}
JS='(async()=>{const S=await importShim("./searchsources.ts"),M=await importShim("./searchmath.ts"),b=await importShim("./bridge.ts"),p=b.powos,r={};
const m=S.mathResult("12*7");r.math=m?m.label:null;const c=M.answer("5 km in miles");r.conv=c?c.value:null;
const w=S.webResult("weather oslo");r.web=w?w.label:null;
if(!p.search){r.err="no search on the bridge";return JSON.stringify(r)}
r.state=await p.search.state();const ac=new AbortController(),pr=S.personalProviders(),find=id=>pr.find(x=>x.id===id);
if(r.state.contacts&&"'"$q"'"){const f=await find("contacts").search("'"$q"'",ac.signal);r.contacts=f.map(x=>x.label).slice(0,8)}
if(r.state.files){try{const f=await p.search.files("img");r.files=Array.isArray(f)?f.length:("not a list: "+typeof f)}catch(e){r.files="error: "+e}}
return JSON.stringify(r)})()'
got=$(cdp_val "$JS")
log "search sources: $got"
verdict=$(GOT="$got" NAME="$name" python3 - <<'PY'
import json, os
try: g = json.loads(os.environ["GOT"])
except Exception: print("SKIP: home didn't answer: " + os.environ["GOT"][:200]); raise SystemExit
if g.get("err"): print("SKIP: " + g["err"] + " (an APK before 4d155bce?)"); raise SystemExit
bad, ok, skip = [], [], []
(ok if g.get("math") == "84" else bad).append("math 12*7 -> %r" % g.get("math"))
(ok if g.get("conv") else bad).append("5 km in miles -> %r" % g.get("conv"))
(ok if g.get("web") and "weather oslo" in g["web"] else bad).append("web row %r" % g.get("web"))
st, name = g.get("state") or {}, os.environ["NAME"]
if not st.get("contacts"): skip.append("contacts source off (state %s)" % st)
elif not name: skip.append("no contact on the phone to find")
elif any(name.lower() in l.lower() for l in g.get("contacts") or []): ok.append("contact %s found by its first 3 letters" % name)
else: bad.append("contact %s not found by %r: %s" % (name, name[:3], g.get("contacts")))
if not st.get("files"): skip.append("files source off")
elif isinstance(g.get("files"), int): ok.append("files answered %d for 'img'" % g["files"])
else: bad.append("files: %s" % g.get("files"))
line = "; ".join(ok + ["SKIP " + s for s in skip])
print(("FAIL: " + "; ".join(bad) + " | " if bad else "PASS: ") + line)
PY
)
log "$verdict"; log "out: $OUT"
case $verdict in PASS*) exit 0 ;; SKIP*) exit 5 ;; *) exit 1 ;; esac
