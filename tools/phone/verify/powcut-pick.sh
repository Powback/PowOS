#!/bin/bash
# lanes: emu
# powcut-pick.sh (Mac side, board quick-video-editor-app): PowCut's "Pick videos" through Android's own picker, end to
# end, on the EMULATOR only (it taps the picker; never on the user's phone). User 12-05 on the OnePlus: picked a video
# -> "Reading 1 video" for ever, the clip never came, and "Pick videos" no longer opened the picker.
#   1. a 3 s test mp4 (ffmpeg on the Mac) pushed to /sdcard/Movies and put in MediaStore;
#   2. PowCut installed (apps/install.sh ~/Projects/powcut when the registry hasn't got it) and opened from home;
#   3. a real tap on "Pick videos" (a file chooser needs a user gesture), the picker's entry for the test file tapped;
#   4. the page: the File it got (name, size, its first bytes read), a <video> on it (loadedmetadata or error), and
#      PowCut's own state - PASS needs a clip on the timeline (Export enabled) within 30 s;
#   5. "Add" again opens the picker again (one chooser callback pending at a time), Back cancels it, the page is fine.
#   powcut-pick.sh [small|phone]: the clip - 3 s H.264 (default), or a phone camera's shape (1080p HEVC, moov last).
# --dev phone: read-only diagnostics (the picker app answering GET_CONTENT video/*, the log), never a tap; SKIP.
# Logcat (PageFiles, chromium) and the page's file/video events are printed for the diagnosis either way.
set -uo pipefail
cd "$(dirname "$0")/../../.." || exit 1
A=tools/phone/adb.sh
# The phone: read-only, nothing tapped - which app answers the page's picker intent there, and the log's lines about it.
if [ "${POWOS_DEVICE:-phone}" != emu ]; then
  echo "phone: read-only (no taps)"
  "$A" shell cmd package query-activities --brief -a android.intent.action.GET_CONTENT -t 'video/*' -c android.intent.category.OPENABLE 2>&1 | tr -d '\r' | head -8
  "$A" shell "logcat -d -b main,system,crash 2>/dev/null | grep -iE 'PageFiles|cr_.*(file|media|blob)|chromium.*(media|file|blob|Decoder)|MediaCodec.*(err|fail)|Transcod|PhotoPicker|photopicker|oplus.gallery.*(pick|result)|FATAL' | tail -80" 2>&1 | tr -d '\r' | cut -c1-300
  echo "SKIP: phone lane is diagnostics only (the pick itself runs on the emulator)"; exit 0
fi
ev() { tools/phone/cdp.sh eval home "$1" 2>&1 | tail -1; }
unq() { local s=${1#\"}; s=${s%\"}; printf %s "$s"; }
OUT=$HOME/.cache/powos-verify/powcut-pick; mkdir -p "$OUT"
# The clip: "small" (default: 3 s H.264, moov first) or "phone" (a phone camera's shape: 1080p HEVC, 20 s, moov last).
KIND=${1:-small}
NAME=powcut-check-$KIND.mp4
clip=$OUT/$NAME
if [ ! -s "$clip" ]; then
  if [ "$KIND" = phone ]; then
    ffmpeg -loglevel error -y -f lavfi -i testsrc2=size=1920x1080:rate=30 -f lavfi -i sine=f=440 -t 20 -c:v libx265 -tag:v hvc1 \
      -pix_fmt yuv420p -b:v 12M -c:a aac -shortest "$clip"
  else
    ffmpeg -loglevel error -y -f lavfi -i testsrc=size=320x240:rate=30 -t 3 -c:v libx264 -pix_fmt yuv420p -movflags +faststart "$clip"
  fi || { echo "SKIP: no ffmpeg test clip"; exit 0; }
fi
"$A" push "$clip" "/sdcard/Movies/$NAME" >/dev/null || { echo "FAIL: push of the test clip"; exit 1; }
"$A" shell am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d "file:///sdcard/Movies/$NAME" >/dev/null 2>&1
"$A" shell content call --uri content://media --method scan_volume --arg external_primary >/dev/null 2>&1
ms=$("$A" shell content query --uri content://media/external/video/media --projection _display_name 2>/dev/null | grep -c "$NAME")
echo "mediastore: $ms"

# PowCut installed (a device with PowOS's Linux side: the registry), else the shell's half alone: a stand-in in home's
# page with PowCut's input (accept video/*, multiple), its "Pick videos"/"Add" buttons and its probe (a metadata load
# of the File's blob URL; Export enabled once it loaded) - the emulator has no Linux side to install PowCut into.
has='window.__powosApps&&window.__powosApps.installedApps.value.some(a=>a.id==="local.powcut")'
mode=powcut
linux=$("$A" shell "su 0 sh -c 'test -e /data/powos/powos-run.sh && echo yes' 2>/dev/null || su -c 'test -e /data/powos/powos-run.sh && echo yes'" 2>/dev/null | tr -d '\r')
if [ "$linux" != yes ] && [ "$(unq "$(ev "!!($has)")")" != true ]; then
  mode=probe; echo "no PowOS Linux side here: the shell's picker path with a stand-in page"
elif [ "$(unq "$(ev "!!($has)")")" != true ]; then
  ADB=$A apps/install.sh "$HOME/Projects/powcut" install --note "PowCut, for the pick check" >"$OUT/install.log" 2>&1 || mode=probe
  [ $mode = probe ] && echo "PowCut not installable here ($(tail -1 "$OUT/install.log" | cut -c1-120)): the shell's picker path with a stand-in page"
  [ $mode = powcut ] && for _ in $(seq 30); do [ "$(unq "$(ev "!!($has)")")" = true ] && break; sleep 1; done
fi
"$A" shell input keyevent KEYCODE_HOME; sleep 1.5
cleanup() { ev 'document.querySelector(".pcp-probe")?.remove();window.__powosApps&&window.__powosApps.closeApp(),1' >/dev/null; "$A" shell rm -f "/sdcard/Movies/$NAME"; }
trap cleanup EXIT
"$A" logcat -c
if [ $mode = powcut ]; then
  o=$(unq "$(ev '(()=>{const A=window.__powosApps;if(!A)return "no-api";if(!A.installedApps.value.some(a=>a.id==="local.powcut"))return "not-installed";A.openApp("local.powcut");return "opened"})()')")
else
  o=$(unq "$(ev '(()=>{document.querySelector(".pcp-probe")?.remove();const r=document.createElement("div");r.className="app-screen pcp-probe";
r.style.cssText="position:fixed;inset:30% 10%;z-index:2147483647;background:#222;display:flex;flex-direction:column;gap:20px;padding:20px";
const i=document.createElement("input");i.type="file";i.accept="video/*";i.multiple=true;i.hidden=true;
const x=document.createElement("button");x.textContent="Export";x.disabled=true;
const mk=(t)=>{const b=document.createElement("button");b.textContent=t;b.style.cssText="flex:1;font-size:30px";b.onclick=()=>i.click();return b};
i.onchange=()=>{const f=i.files&&i.files[0];i.value="";if(!f)return;const v=document.createElement("video");v.muted=true;v.preload="metadata";
v.crossOrigin="anonymous";v.onloadedmetadata=()=>{x.disabled=false;x.dataset.dur=v.duration};v.onerror=()=>{r.dataset.err="cannot be read"};v.src=URL.createObjectURL(f)};
r.append(mk("Pick videos"),mk("Add"),x,i);document.body.append(r);return "opened"})()')")
fi
[ "$o" = opened ] || { echo "FAIL: couldn't open PowCut ($o)"; exit 1; }

# The page's file and video events, from the capture phase (before PowCut's onchange clears the input).
ev '(()=>{const d=window.__pcd={ev:[]};if(window.__pcdOn)return "again";window.__pcdOn=1;
document.addEventListener("change",e=>{const t=e.target;if(!(t instanceof HTMLInputElement)||t.type!=="file")return;const D=window.__pcd;
const fs=[...(t.files||[])];D.ev.push({files:fs.map(f=>({n:f.name,s:f.size,t:f.type}))});const f=fs[0];if(!f)return;
f.slice(0,16).arrayBuffer().then(b=>D.read=b.byteLength,x=>D.read="ERR "+x);
const v=document.createElement("video");v.muted=true;v.preload="metadata";v.src=URL.createObjectURL(f);
["loadedmetadata","error","stalled","suspend","abort"].forEach(k=>v.addEventListener(k,()=>D.ev.push({v:k,dur:v.duration,err:v.error&&(v.error.code+" "+v.error.message)})));},true);
document.addEventListener("cancel",e=>{if(e.target instanceof HTMLInputElement)window.__pcd.ev.push({cancel:1})},true);return "ok"})()' >/dev/null

# A real tap on a button of the page, by its text (CSS px -> screen px).
tapb() {
  # The JS in a single-quoted variable, the label put in after: /bin/bash 3.2 misparses quotes and parens inside
  # "$(...)" (the 15:17 run evaluated a mangled script: "Unexpected token 'const'").
  local js='(async()=>{const s=document.querySelector(".app-screen");for(let i=0;i<40;i++){const b=s&&[...s.querySelectorAll("button")].find(b=>b.textContent.includes(LABEL));
if(b){const r=b.getBoundingClientRect(),k=devicePixelRatio;return Math.round((r.x+r.width/2)*k)+" "+Math.round((r.y+r.height/2)*k)}await new Promise(r=>setTimeout(r,250))}return "none"})()'
  local r; r=$(ev "${js/LABEL/\"$1\"}"); r=$(unq "$r")
  [ "$r" != none ] && [ -n "$r" ] || { echo "no button '$1' ($r)"; return 1; }
  echo "tap '$1' at [$r]"
  # shellcheck disable=SC2046
  "$A" shell input tap $(printf %s "$r" | tr -cd '0-9 ')
}
top() { "$A" shell dumpsys activity activities 2>/dev/null | grep -m1 -E 'topResumedActivity|mResumedActivity' | tr -d '\r'; }
picker_up() { for _ in $(seq 20); do top | grep -qv com.powos.app && { top; return 0; }; sleep 0.5; done; return 1; }
state() { unq "$(ev '(()=>{const s=document.querySelector(".app-screen");const x=s&&[...s.querySelectorAll("button")].find(b=>b.textContent==="Export");
return JSON.stringify({open:!!s,clip:!!x&&!x.disabled,txt:s?s.innerText.replace(/\s+/g," ").slice(0,160):null,diag:window.__pcd})})()')" | tr -d '\\'; }

fail=""
tapb "Pick videos" || fail="$fail no-pick-button"
if [ -z "$fail" ]; then
  t=$(picker_up) || fail="$fail picker-not-shown"
  echo "picker: $t"
fi
if [ -z "$fail" ]; then
  # The test file in the picker: its name (DocumentsUI) or the first video tile (the photo picker); DocumentsUI may open
  # on Recent - else its Videos root.
  pick=""
  sleep 2
  for try in 1 2 3; do
    "$A" shell "uiautomator dump /data/local/tmp/pcp-ui.xml >/dev/null 2>&1; cat /data/local/tmp/pcp-ui.xml" | tr -d '\r' > "$OUT/ui$try.xml"
    pick=$(python3 - "$OUT/ui$try.xml" "$NAME" <<'PY'
import re, sys
x = open(sys.argv[1]).read()
nodes = re.findall(r'<node [^>]*>', x)
def attr(n, a):
    m = re.search(a + r'="([^"]*)"', n); return m.group(1) if m else ""
def centre(n):
    b = list(map(int, re.findall(r'\d+', attr(n, "bounds")))); return f"{(b[0]+b[2])//2} {(b[1]+b[3])//2}"
for n in nodes:
    if sys.argv[2] in attr(n, "text") or sys.argv[2] in attr(n, "content-desc"): print(centre(n)); sys.exit()
for n in nodes:
    if re.match(r'(?i)video', attr(n, "content-desc")): print(centre(n)); sys.exit()
PY
)
    [ -n "$pick" ] && break
    echo "picker screen $try: $(grep -oE '(text|content-desc)="[^"]+"' "$OUT/ui$try.xml" | sort -u | head -30 | tr '\n' ' ')"
    # Not on it: the drawer's/roots' Videos entry, if one shows.
    v=$(python3 -c 'import re,sys
x=open(sys.argv[1]).read()
for n in re.findall(r"<node [^>]*>",x):
    if re.search(r"(text|content-desc)=\"(Videos|Movies)\"",n):
        b=list(map(int,re.findall(r"\d+",re.search(r"bounds=\"([^\"]*)\"",n).group(1))));print((b[0]+b[2])//2,(b[1]+b[3])//2);break' "$OUT/ui$try.xml")
    # shellcheck disable=SC2086
    if [ -n "$v" ]; then "$A" shell input tap $v; else "$A" shell input keyevent KEYCODE_MENU; fi
    sleep 2
  done
  if [ -n "$pick" ]; then
    # shellcheck disable=SC2086
    "$A" shell input tap $pick; sleep 1
    # A picker that needs a confirm (the photo picker's "Add" / DocumentsUI's "Select")
    "$A" shell "uiautomator dump /data/local/tmp/pcp-ui.xml >/dev/null 2>&1; cat /data/local/tmp/pcp-ui.xml" | tr -d '\r' > "$OUT/ui-confirm.xml"
    c=$(python3 -c 'import re,sys
x=open(sys.argv[1]).read()
for n in re.findall(r"<node [^>]*>",x):
    if re.search(r"text=\"(Add|Select|Done|OK)( \(\d+\))?\"",n):
        b=list(map(int,re.findall(r"\d+",re.search(r"bounds=\"([^\"]*)\"",n).group(1))));print((b[0]+b[2])//2,(b[1]+b[3])//2);break' "$OUT/ui-confirm.xml")
    # shellcheck disable=SC2086
    [ -n "$c" ] && { echo "confirm at $c"; "$A" shell input tap $c; }
  else
    fail="$fail test-file-not-in-picker"
    "$A" shell input keyevent KEYCODE_BACK
  fi
fi
s=""; got=""
for _ in $(seq 30); do
  s=$(state); case "$s" in *'"clip":true'*) got=1; break ;; esac; sleep 1
done
echo "after pick: top=$(top)"
echo "page: $s"
[ -n "$got" ] || [ -n "$fail" ] || fail="$fail no-clip-after-pick"
case "$s" in *"can't be read"*) echo "note: PowCut says the video can't be read" ;; esac

# Again: the chooser must open a second time (a lost callback leaves the page's chooser pending for ever).
if [ -n "$got" ]; then b="Add"; else b="Pick videos"; fi
if tapb "$b"; then
  if t=$(picker_up); then echo "second picker: $t"; "$A" shell input keyevent KEYCODE_BACK; sleep 1.5
  else fail="$fail picker-not-shown-again"; fi
else fail="$fail no-$b-button"; fi
echo "after cancel: top=$(top) page: $(state)"
echo "--- logcat"
"$A" logcat -d 2>/dev/null | grep -iE 'PageFiles|chromium|cr_|ShellHost|FileChooser|MediaProvider.*powcut|AndroidRuntime|avc:.*powos' | grep -vE "Choreographer|"$'\t'"at |destroyed WebView|Throwable" | tail -60
echo "---"
[ -n "$fail" ] && { echo "FAIL:$fail"; exit 1; }
echo "PASS ($mode): picked $NAME through Android's picker: a clip on the timeline, and the picker opened again (cancelled)"
