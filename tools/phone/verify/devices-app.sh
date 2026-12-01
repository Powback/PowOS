#!/bin/bash
# lanes: phone
# devices-app.sh missing|same (Mac side; queue it): the Devices app (apps/devices, local.devices) on the phone, read over
# read-only CDP of home's page, where PowOS apps open (window.__powosApps.openApp -> .app-screen); closed again after.
#   missing  (board devices-show-which-apps-are-missing-per-device-a, d3e7e83c): a signed-in OTHER device that misses
#            apps (the realm's sync.missing_n > 0) has an "N apps missing" toggle on its card; opened (a click on the
#            toggle), one row per missing app - a name and how it gets there - and the ids are the realm's list. The
#            Install / Sync action isn't built (no cross-device install channel, docs/DEVICES.md): only the list is
#            judged. No other device misses apps: SKIP (rc 5), nothing to show.
#   same     (board devices-app-shows-no-devices-but-the-devices-tab): the app's cards (account cards + paired ones)
#            hold the same device ids as the AI page's Devices tab (opened by code: page -1, aiScreen devices, put back
#            after), and the app never says "No devices yet" while the tab lists any. Not signed in: SKIP (rc 5).
# Touch-free (DOM reads + one toggle click in the app's page). Exit 0 PASS, 1 FAIL, 3 not now, 5 SKIP.
set -uo pipefail
CASE=${1:-}; case $CASE in missing|same) ;; *) echo "usage: devices-app.sh missing|same"; exit 2 ;; esac
here=$(cd "$(dirname "$0")" && pwd); T=$here/..; A="$T/adb.sh"
OUT=${OUT:-$HOME/.cache/powos-verify/devices-app-$CASE-$(date +%m%d-%H%M)}; mkdir -p "$OUT"
. "$here/base.sh"
. "$here/window-lock.sh"
window_lock "devices-app-$CASE" 120
export CDP_TIMEOUT_S=${CDP_TIMEOUT_S:-25}
ev() { cdp_val "$1" home; }
log() { echo "$*" | tee -a "$OUT/log.txt"; }
NF=0; bad() { log "FAIL: $*"; NF=$((NF + 1)); }
PAGE0="" SCREEN0="" OPENED=0
cleanup() {
  [ "$OPENED" = 1 ] && ev 'window.__powosApps&&window.__powosApps.closeApp(),"closed"' >/dev/null
  [ -n "$PAGE0" ] && ev "importShim('./state.ts').then(s=>{s.aiScreen.value='$SCREEN0';s.page.value=$PAGE0;return 'ok'})" >/dev/null
  [ "${LOCK_HELD:-0}" = 1 ] || rm -rf "$HOME/.cache/powos-verify.lock"
}
trap cleanup EXIT
o=$("$T/home-front.sh"); rc=$?; log "$o"; [ $rc = 0 ] || { echo "SKIP: not now - $o"; exit 3; }

# The realm's own answer (the source both views read): [{id,self,revoked,missing_n,missing}], or "ERR ...".
REALM=$(ev 'importShim("./bridge.ts").then(async b=>{const st=await b.powos.devices.realm("state");if(!st||!st.enrolled)return "NOTSIGNEDIN";const r=await b.powos.devices.realm("devices");return JSON.stringify((r.devices||[]).map(d=>({id:d.id,self:!!d.self,revoked:!!d.revoked,n:(d.sync&&d.sync.missing_n)||0,missing:(d.sync&&d.sync.missing)||[]})))}).catch(e=>"ERR "+e)')
log "realm: $(printf %s "$REALM" | cut -c1-600)"
case $REALM in NOTSIGNEDIN) echo "SKIP: this phone isn't signed in to the Pow account (devices.realm state) - no list to compare"; exit 5 ;;
  ERR*|"") bad "the realm's device list can't be read ($REALM)"; echo "FAIL: devices-app $CASE: no realm list"; exit 1 ;; esac

inst=$(ev '(()=>{const A=window.__powosApps;if(!A)return "no-api";return String(A.installedApps.value.some(a=>a.id==="local.devices"))})()')
[ "$inst" = true ] || { bad "the Devices app (local.devices) isn't installed ($inst)"; echo "FAIL: devices-app $CASE"; exit 1; }
ev 'window.__powosApps.openApp("local.devices"),"opened"' >/dev/null; OPENED=1
# The app's cards: account cards (data-account-device) and paired ones (data-device), once its list arrived (the realm
# answers within a few s; "No devices yet" is only judged after that wait).
APPJS='(()=>{const s=document.querySelector(".app-screen")||document;const a=[...s.querySelectorAll("[data-account-device]")].map(e=>e.dataset.accountDevice);const p=[...s.querySelectorAll("[data-device]")].filter(e=>!e.closest(".dv-account")).map(e=>e.dataset.device);return JSON.stringify({a,p,none:/No devices yet/.test(s.textContent||"")})})()'
APP=""; for _ in $(seq 1 15); do APP=$(ev "$APPJS"); case $APP in *'"a":["'*) break ;; esac; sleep 1; done
log "app: $APP"
"$T/shot.sh" "$OUT/app.png" >/dev/null 2>&1

if [ "$CASE" = same ]; then
  read -r PAGE0 SCREEN0 <<<"$(ev 'importShim("./state.ts").then(s=>s.page.value+" "+s.aiScreen.value)')"
  ev 'window.__powosApps.closeApp(),"closed"' >/dev/null; OPENED=0
  ev 'importShim("./state.ts").then(s=>{s.page.value=-1;s.aiScreen.value="devices";return "ok"})' >/dev/null
  TAB=""; for _ in $(seq 1 15); do
    TAB=$(ev '(()=>{const s=document.querySelector(".dv-account");if(!s)return "none";return JSON.stringify({state:s.dataset.devices,ids:[...s.querySelectorAll(".dv-row[data-device]")].map(e=>e.dataset.device)})})()')
    case $TAB in *'"state":"ok"'*) break ;; esac; sleep 1; done
  log "tab: $TAB"
  "$T/shot.sh" "$OUT/tab.png" >/dev/null 2>&1
  v=$(python3 - "$APP" "$TAB" "$REALM" <<'PY'
import json, sys
try: app, tab, realm = json.loads(sys.argv[1]), json.loads(sys.argv[2]), json.loads(sys.argv[3])
except Exception as e: print(f"FAIL unreadable answers ({e}): app {sys.argv[1][:200]} tab {sys.argv[2][:200]}"); sys.exit()
if tab.get("state") != "ok": print(f"FAIL the Devices tab never listed (state {tab.get('state')})"); sys.exit()
t, a = set(tab["ids"]), set(app["a"]) | set(app["p"])
live = {d["id"] for d in realm if not d["revoked"]}
if t != live: print(f"NOTE the tab's ids {sorted(t)} differ from the realm's signed-in {sorted(live)}")
if app["none"] and t: print(f"FAIL the app says 'No devices yet' while the tab lists {len(t)}")
if t - a: print(f"FAIL in the tab, not in the app: {sorted(t - a)} (app cards {sorted(a)})")
if set(app["a"]) - t: print(f"FAIL account cards in the app the tab doesn't list: {sorted(set(app['a']) - t)}")
print(f"OK app {sorted(a)} / tab {sorted(t)}")
PY
)
  while IFS= read -r l; do case $l in FAIL*) bad "${l#FAIL }" ;; *) log "$l" ;; esac; done <<<"$v"
  [ "$NF" = 0 ] && { echo "PASS: devices-app same: the Devices app and the AI page's Devices tab list the same devices ($(grep '^OK' <<<"$v" | cut -c4-))"; exit 0; }
  echo "FAIL: devices-app same: $NF step(s) - $OUT"; exit 1
fi

# missing: the first other device the realm says misses apps.
PEER=$(python3 -c 'import json,sys
for d in json.loads(sys.argv[1]):
    if not d["self"] and not d["revoked"] and d["n"] > 0: print(d["id"]); break' "$REALM")
[ -n "$PEER" ] || { echo "SKIP: no other signed-in device misses apps right now (realm sync.missing_n 0 everywhere) - no list to show; the install action isn't built (docs/DEVICES.md)"; exit 5; }
log "peer: $PEER"
r=$(ev "(async()=>{const s=document.querySelector('.app-screen')||document;const c=s.querySelector('[data-account-device=\"$PEER\"]');if(!c)return 'NOCARD';const t=c.querySelector('[data-missing-toggle]');if(!t)return 'NOTOGGLE '+(c.textContent||'').slice(0,160);const label=t.textContent.trim();t.scrollIntoView({block:'center'});t.click();await new Promise(r=>setTimeout(r,700));const rows=[...c.querySelectorAll('[data-missing-app]')].map(e=>({id:e.dataset.missingApp,how:e.dataset.how||'',name:(e.querySelector('[data-missing-name]')||{}).textContent||'',text:(e.textContent||'').trim()}));const box=c.querySelector('[data-missing-list]');const b=box?box.getBoundingClientRect():null;return JSON.stringify({label,open:t.getAttribute('aria-expanded'),rows,h:b?Math.round(b.height):0,more:box?(box.textContent.match(/and \\d+ more/)||[''])[0]:''})})()")
log "list: $(printf %s "$r" | cut -c1-900)"
"$T/shot.sh" "$OUT/missing.png" >/dev/null 2>&1
case $r in NOCARD) bad "the app has no card for $PEER (the realm lists it, missing apps)" ;;
  NOTOGGLE*) bad "$PEER's card has no 'apps missing' toggle: ${r#NOTOGGLE }" ;;
  *) v=$(python3 - "$r" "$REALM" "$PEER" <<'PY'
import json, sys
r, realm, peer = json.loads(sys.argv[1]), json.loads(sys.argv[2]), sys.argv[3]
d = next(x for x in realm if x["id"] == peer)
ids = [x["id"] for x in r["rows"]]
out = []
if r["open"] != "true": out.append(f"FAIL the toggle '{r['label']}' didn't open")
if str(d["n"]) not in r["label"]: out.append(f"FAIL the toggle says '{r['label']}', the realm {d['n']} missing")
if not ids: out.append("FAIL the opened list has no rows")
if r["h"] < 20: out.append(f"FAIL the opened list has no height ({r['h']} px)")
if d["missing"] and set(ids) != set(d["missing"][:64]): out.append(f"FAIL rows {ids} aren't the realm's missing {d['missing'][:64]}")
for x in r["rows"]:
    if not x["name"].strip(): out.append(f"FAIL {x['id']}: no name")
    if len(x["text"]) <= len(x["name"]) + 8: out.append(f"FAIL {x['id']}: doesn't say how it gets there ('{x['text']}')")
print("\n".join(out) or f"OK {len(ids)} rows by name ({', '.join(x['name'] for x in r['rows'][:6])}), each with how it gets there{(' ' + r['more']) if r['more'] else ''}")
PY
)
    while IFS= read -r l; do case $l in FAIL*) bad "${l#FAIL }" ;; *) log "$l" ;; esac; done <<<"$v" ;;
esac
[ "$NF" = 0 ] && { echo "PASS: devices-app missing: $PEER's 'apps missing' opens into the realm's missing apps by name, each saying how it gets there (install action not built - list only)"; exit 0; }
echo "FAIL: devices-app missing: $NF step(s) - $OUT"; exit 1
