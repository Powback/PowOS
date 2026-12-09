#!/bin/bash
# lanes: emu phone
# needs: ship:shell
# LP1 (the user 12-01, on the cover screen's launcher: "should be sorted like in unfolded"): on the live launcher,
# read-only apart from transient UI - opened on its sections (Recent / Suggested / Quick launch, the device's own
# recent and frequent apps), the launcher sits as the inner screen's does: aligned bottom (html[data-align-launcher])
# unless that screen's alignment was picked in Settings, the sections stacked over the bar (the room above them), in the
# order Recent, Suggested, Quick launch. Screencap of the sections. Restores the launcher on exit.
set -euo pipefail
cd "$(dirname "$0")/../../.."
. tools/phone/verify/e2e-lib.sh
. tools/phone/verify/window-lock.sh
window_lock launcher-place 90
export CDP_TIMEOUT_S=30
OUT=$HOME/.cache/powos-verify/launcher-place-$(date +%m%d-%H%M%S)
mkdir -p "$OUT"
restore() {
  ev 'Promise.all([importShim("./state.ts"),importShim("./ui/drawer.tsx")]).then(([s,d])=>{s.query.value="";d.launcherLetter.value=null;s.closeDrawer(true);return "restored"})' >/dev/null || true
  [ "${LOCK_HELD:-0}" = 1 ] || rm -rf "$L"
}
trap restore EXIT
sh_ 'am start -W -a android.intent.action.MAIN -c android.intent.category.HOME >/dev/null' >/dev/null
# The launcher's own view, never a search kept from a launch < KEEP_SEARCH_MS ago (1a988bd5): cleared first.
ev 'importShim("./state.ts").then(s=>{s.closeDrawer(true);s.goHome();return "home"})' >/dev/null
label=$(ev 'innerWidth>=700?"unfolded":"folded"' | tr -d '"')
got=$(ev "(async()=>{const s=await importShim('./state.ts'),d=await importShim('./ui/drawer.tsx');d.launcherLetter.value=null;s.drawer.value=1;await new Promise(r=>setTimeout(r,900));const list=document.querySelector('.drawer-page .drawer-list');const kids=list?[...list.children].map(k=>k.getBoundingClientRect()).filter(r=>r.height>0):[];const l=list?.getBoundingClientRect();const mode=innerWidth>=700?'unfolded':'folded';return JSON.stringify({align:document.documentElement.dataset.alignLauncher,picked:localStorage.getItem('powos.align.launcher.'+mode)||'',sections:[...document.querySelectorAll('.drawer-page [data-view=sections] > [data-section], .drawer-page [data-view=sections] > section')].map(e=>e.dataset.section||'quick'),above:kids.length?Math.min(...kids.map(r=>r.top))-l.top:-1,below:kids.length?l.bottom-Math.max(...kids.map(r=>r.bottom)):-1})})()")
echo "sections ($label): $got"
tools/phone/shot.sh "$OUT/sections-$label.png" >/dev/null || true
r=$(python3 - "$got" <<'PY'
import json, sys
g = json.loads(json.loads(sys.argv[1]) if sys.argv[1].startswith('"') else sys.argv[1])
fails = []
want = g["picked"] if g["picked"] in ("top", "middle", "bottom") else "bottom"
if g["align"] != want: fails.append(f"aligned {g['align']}, want {want} (picked: {g['picked'] or 'none'})")
if want == "bottom" and g["above"] >= 0 and g["above"] < g["below"]: fails.append(f"sections hang from the top ({g['above']:.0f} px above, {g['below']:.0f} px below)")
if g["sections"] and g["sections"][0] != "recent": fails.append(f"sections {g['sections']}, Recent not first")
print("; ".join(fails))
PY
)
[ -z "$r" ] || { echo "FAIL: launcher placement ($label): $r; shots $OUT"; exit 1; }
echo "PASS: the launcher's sections sit like the inner screen's - aligned bottom over the bar, Recent first ($label); shots $OUT"
