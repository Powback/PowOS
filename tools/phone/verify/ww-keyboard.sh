#!/bin/bash
# lanes: emu phone
# screen: inner
# needs: home
# ww-keyboard.sh: typing in a web window, the app's content ends above the keyboard (board task
# keyboard-resizes-the-window-but-not-the-content, the user 11-23: "it doesn't resize the content so I don't see where
# I'm typing"; KB1, shell/ui/kbfit.ts). On the unfolded home a chat-shaped app is opened through home's launch path,
# pinned to the right half (webwindows tile "right", confirmed from the body rect read back), and a REAL tap on its text
# field (aimed at where the chat logged it, else body fractions; one retap) brings the keyboard up. Then:
#   - the app's content bottom - the body's top on screen + its display's height (what the app lays out in: an Android
#     app on its virtual display gets no IME insets, so the display itself must end at the keyboard) - is at or above
#     the keyboard's top (the IME window's frame, dumpsys window; home's keyboard inset if that has none);
#   - the app relayouted: its display is shorter than before the keyboard;
#   - the keyboard down (Back), the window's body is its old size again.
# Emulator and phone alike, the check brings its own typing target: the test window client's chat (tools/emu/testwin
# Chat: messages + a field pinned to the bottom; it logs where it put its field, PowosTestChat, checked against the
# keyboard's top) built as PowOS's test package dev.powos.testchat (testwin/build.sh chat), installed when the device's copy
# differs (chat_install) and uninstalled from the phone when it ends; the emulator keeps it (12-03: the AVD's com.oneplus.calculator said emu-testwin-2 but had no Chat activity - an
# older build under the same versionName - so the emulator SKIPped "no app free to type in" every run; 12-01: picking among the
# user's Contacts/Messages/Settings ended "SKIP: no app free to type in", Messages and Settings running, Contacts' search
# tap missed). Only when that can't be built or installed does it fall back to the first of Contacts, Messages, Settings
# that isn't running - never an app the user has up. KB_APP / KB_TAP override: one app key and the tap as body fractions
# "fx fy". It closes its window after and ends the app it started itself. Exit 0 PASS, 1 FAIL, 3 not now (touched),
# 5 SKIP (no app to type in).
#   queue.sh add --dev auto --close keyboard-resizes-the-window-but-not-the-content tools/phone/verify/ww-keyboard.sh
set -uo pipefail
NAME=ww-keyboard; . "$(dirname "$0")/wwc-lib.sh"
# Every shell call over ONE adb shell (ww-lib.sh sess_start, as switcher-canvas-dock.sh does), the dumps grepped on the
# device: the 12-03/12-05 emulator runs spent ~80 s in each tap's "12 s" keyboard wait (24 polls of a whole
# `dumpsys input_method` over a fresh adb each, ~3 s a poll) - two taps + the 'why' ended at 244-266 s, and the 12-05
# 12:37 run (opening took 37 s) was killed at the 300 s budget inside tap 1's wait with no verdict. A call the session
# can't carry falls back to the per-call path (sess_sh rc 75).
sh_() { sess_sh "$*" && return 0; [ $? = 75 ] || return 0; "$A" shell "$(su_q "$*")" </dev/null 2>/dev/null | tr -d '\r'; }
# ime_top: the keyboard's top on screen (device px), empty when no keyboard shows. Sources, best first:
#   1. the IME insets source Android itself hands apps ("InsetsSource ... type=ime frame=[l,t][r,b] ... visible=true",
#      dumpsys window) - the keyboard's real rect on every version;
#   2. the IME window's frame top + its given content insets' top ("mGivenContentInsets=[l,t][r,b]"): Android 14-15 print
#      the frame as "mFrame=", Android 16 as "Frames: ... frame=". On 16 the IME window is the WHOLE screen under the
#      status bar (12-09 emulator: frame=[0,66][2268,2440], content insets top 2241) - the frame top alone read 66, the
#      status bar, and failed a page that had fitted (body ended at 1555 = its keyboard top 563.6 CSS px);
#   3. home's own keyboard inset (--inset-keyboard).
# A top in the screen's upper half is no keyboard's (the sanity check that would have caught 66): the next source.
ime_top() { local t="" f fl ft ci H
  # Any display's IME state, not the first block's: an app window's keyboard shows for its own display (12-03 emulator:
  # the first mInputShown was display 0's false while the window's keyboard was up).
  [ "$(sh_ "dumpsys input_method | grep -c mInputShown=true")" -gt 0 ] 2>/dev/null || return 0
  H=$(sh_ "wm size" | grep -oE "[0-9]+x[0-9]+" | tail -1 | cut -dx -f2)
  ok() { [ -n "$1" ] && [ "$1" -gt $(( ${H:-0} / 2 )) ] 2>/dev/null; }
  f=$(sh_ "dumpsys window | grep -E 'InsetsSource .*type=ime .*visible=true' | grep -m1 -oE ' frame=\[[0-9]+,[0-9]+\]\[[0-9]+,[0-9]+\]'")
  t=$(sed -nE 's/^ ?frame=\[[0-9]+,([0-9]+)\].*/\1/p' <<<"$f"); IME_SRC="ime insets source $f"
  if ! ok "$t"; then
    f=$(sh_ "dumpsys window InputMethod | grep -E 'mFrame=| frame=|mGivenContentInsets='")
    fl=$(grep -m1 -oE '(mFrame| frame)=\[[0-9]+,[0-9]+\]' <<<"$f"); ft=$(sed -nE 's/.*=\[[0-9]+,([0-9]+)\]/\1/p' <<<"$fl")
    ci=$(grep -m1 -oE 'mGivenContentInsets=\[[0-9]+,[0-9]+\]' <<<"$f" | sed -nE 's/.*=\[[0-9]+,([0-9]+)\]/\1/p')
    t=""; [ -n "$ft" ] && t=$((ft + ${ci:-0})); IME_SRC="ime window $fl + content insets top ${ci:-0}"; fi
  if ! ok "$t"; then
    t=$(ev "(()=>{const k=parseFloat(document.documentElement.style.getPropertyValue('--inset-keyboard'))||0;return k>0?String(Math.round((innerHeight-k)*devicePixelRatio)):''})()")
    IME_SRC="home's keyboard inset"; ok "$t" || t=""; fi
  echo "$t"; }
# vd_h <display>: the app's display height (device px).
vd_h() { sh_ "wm size -d $1" | grep -m1 -oE "[0-9]+x[0-9]+" | cut -dx -f2; }
body_of() { wwbody "$WID"; }

# try <key> <fx> <fy>: opens it (as the user would, home's launch path), pinned right, the field tapped; 0 = the keyboard
# is up (APP/WID/bt/bb/h0/disp/top set), 1 = no keyboard (its window closed again, the app ended).
try() { local fx=$2 fy=$3 tx ty
  APP=$1; PKG=${APP#a:}; PKG=${PKG%%/*}
  WID=$(ww_open "$APP" 45) || { say "open $APP: $WID - next"; OPEN_ERR=$WID; WID=""; return 1; }
  MINE_W="$WID"; MINE_PKG=$PKG
  say "opened $APP as $WID"
  r=$(ev "importShim('./ui/webwindows.tsx').then(m=>(m.tile(${WID#w},'right'),'ok')).catch(e=>'ERR '+e)"); say "pinned to the right half: $r"
  disp=$(hcall webwindows.list "[]" "l=>String(l.find(w=>w.id===${WID#w})?.display??'')")
  # The pin confirmed from the body actually read, not assumed: its left edge in the screen's right half and its size
  # steady over two reads (up to 8 s) - the tap is computed from this rect, so a body still moving would aim off.
  sw=$(ev "String(Math.round(innerWidth*devicePixelRatio))"); prev="" bl=""
  for _ in $(seq 1 16); do sleep 0.5; read -r bl bt br bb <<<"$(body_of)"
    [ -n "${bl:-}" ] && [ "$bl" -ge $(( ${sw:-0} / 2 - 40 )) ] && [ "$bl $bt $br $bb" = "$prev" ] && break; prev="$bl $bt $br $bb"; done
  h0=$(vd_h "$disp")
  say "before: body $bl $bt $br $bb (screen ${sw:-?} px wide), display $disp ${h0:-?} px high"
  [ -n "${bt:-}" ] && [ -n "${h0:-}" ] || { bad "no body rect or display size ($disp)"; wwc_end; }
  [ "$bl" -ge $(( ${sw:-0} / 2 - 40 )) ] || say "the pin didn't land on the right half (body left $bl of ${sw:-?}) - tapping the body where it actually is"
  # Aim: the chat's own field (PowosTestChat "field x y w h root H", window px on its display, scaled to the body) when it
  # logged one, else the given fractions of the body read above.
  tx="" ty=""
  if [ "$PKG" = "${FIX:-}" ]; then
    f=$("$A" logcat -d -s PowosTestChat:I 2>/dev/null | grep -oE "field [0-9-]+ [0-9-]+ [0-9]+ [0-9]+ root [0-9]+" | tail -1)
    read -r _ ffx ffy ffw ffh _ _ <<<"$f"
    if [ -n "${ffh:-}" ] && [ "${ffw:-0}" -gt 0 ]; then
      tx=$(awk -v l="$bl" -v r="$br" -v x="$ffx" -v w="$ffw" -v t="$bt" -v b="$bb" -v H="$h0" 'BEGIN{s=(b-t)/H; printf "%d", l+(x+w/2)*s}')
      ty=$(awk -v t="$bt" -v b="$bb" -v y="$ffy" -v h="$ffh" -v H="$h0" 'BEGIN{s=(b-t)/H; printf "%d", t+(y+h/2)*s}')
      say "the chat's field as it logged it: $f -> its middle on screen at $tx,$ty"; fi
  fi
  [ -n "$tx" ] || { tx=$(awk -v l="$bl" -v r="$br" -v f="$fx" 'BEGIN{printf "%d", l+(r-l)*f}'); ty=$(awk -v t="$bt" -v b="$bb" -v f="$fy" 'BEGIN{printf "%d", t+(b-t)*f}'); }
  "$A" logcat -c 2>/dev/null
  # Two taps at most: a first tap that only focuses the window's display (or whose down and up reach the app seconds apart,
  # a long press - emulator 12-03 04:44: down 04:44:08.078, up 04:44:10.901, focus but no SHOW_SOFT_INPUT) gets one more,
  # as a user would tap again; the field is already focused then and a click shows the keyboard.
  local n
  for n in 1 2; do
    sh_ "echo \$(( \$(date +%s) + 6 )) > /data/local/tmp/powos-selfinput; input tap $tx $ty"
    TAPPED=1
    say "tapped the field at $tx,$ty (tap $n)"
    # up to 12 s by the clock, not a poll count (24 polls were ~80 s on the emulator): the keyboard took 6 s to show for a
    # window's app on the emulator (12-03 logcat SHOW_SOFT_INPUT -> shown)
    local until=$((SECONDS + 12))
    top=""; while [ "$SECONDS" -lt "$until" ]; do sleep 0.5; top=$(ime_top); [ -n "$top" ] && return 0; done
    touched && wwc_end
    "$A" logcat -d -s PowosTestChat:I 2>/dev/null | grep -E "touch ACTION_(DOWN|UP)|focus " | tail -3 | sed 's/^/  tap '"$n"': /'
    say "no keyboard 12 s after tap $n"
    # The second tap only while the verdict and the clean-up still fit the queue's budget (WW_DEADLINE).
    [ "$SECONDS" -lt $((WW_DEADLINE - 40)) ] || { say "no time left for a second tap (deadline ${WW_DEADLINE} s)"; break; }
  done
  say "no keyboard came up for the tap in $APP (the field wasn't hit?) - not judged, next"
  why_no_keyboard "$tx" "$ty"
  drop; return 1; }
# why_no_keyboard: the tap's path in logcat - the app's own touch/focus lines (PowosTestChat), home's forward to the
# window's display and its keyboard flag (PowosWebWindows), home's view focus (PowosFocus), and the IME's show/hide asks.
HIT_JS='(()=>{let e=document.elementFromPoint(TX/devicePixelRatio,TY/devicePixelRatio),o=[];for(;e&&o.length<6;e=e.parentElement)o.push(e.tagName.toLowerCase()+(typeof e.className==="string"&&e.className?"."+e.className.trim().split(/ +/).join("."):""));return o.join(" < ")})()'
why_no_keyboard() { local js=${HIT_JS/TX/$1}; js=${js/TY/$2}
  say "  why: the page's element at $1,$2: $(ev "$js")"
  # A touch-modal system dialog over home takes the real tap before the page sees it (12-09 emu: a System UI ANR dialog
  # up 3 h - no 'input: window' forward, the top focus moved to display 0).
  sh_ "dumpsys window windows" | grep -oE 'Window\{[^}]*(Not Responding|isn.t responding|has stopped)[^}]*\}' | sort -u | sed 's/^/  why: a system dialog is up over home (it takes the tap): /'
  local lc; lc=$("$A" logcat -d 2>/dev/null)
  grep -q "PowosWebWindows.*input: window" <<<"$lc" || say "  why: home forwarded no body touch to any window (no 'input: window' line): the tap never reached the page's window body"
  "$A" logcat -d 2>/dev/null | grep -E "PowosTestChat|PowosShade|PowosWebWindows.*(input: window|keyboard)|PowosFocus|SHOW_SOFT_INPUT|HIDE_|showSoftInput|hideSoftInput|ImeTracker|InputDispatcher.*[Ff]ocus" \
    | grep -v "field [0-9]" | tail -40 | sed 's/^/  why: /'
  # What ime_top reads: the IME service's shown state and the IME window's.
  sh_ "dumpsys input_method" | grep -E "InputShown|InputViewShown|mCurFocusedWindow=|ImeVisibility|mShowRequested" | head -12 | sed 's/^/  why imm: /'
  sh_ "dumpsys window InputMethod" | grep -E "Window #|mFrame=| frame=|mGivenContentInsets|isOnScreen|isVisible|mHasSurface|mViewVisibility|mDisplayId" | head -12 | sed 's/^/  why imewin: /'; }
# drop: the tried app's window closed and, started by this check, the app ended.
drop() { [ -n "${WID:-}" ] && ww_close "$WID"; sleep 1
  [ -n "${MINE_PKG:-}" ] && [ "${POWOS_DEVICE:-phone}" != emu ] && sh_ "am force-stop $MINE_PKG"; WID="" MINE_W="" MINE_PKG=""; }
wwc_extra() { [ -n "${MINE_PKG:-}" ] && [ "${POWOS_DEVICE:-phone}" != emu ] && sh_ "am force-stop $MINE_PKG"; MINE_PKG=""
  [ -n "${FIXED:-}" ] && [ "${POWOS_DEVICE:-phone}" != emu ] && "$A" uninstall "$FIX" >/dev/null 2>&1; FIXED=""; sess_stop; }
# chat_install <apk>: the test chat on the device, installed only when the installed one's APK differs (sha256 of the
# device's base.apk vs the built one): 12-09 01:47 the emulator spent 193 s of its 230 s in build + `adb install` on a
# loaded Mac and no tap was ever made. INST_S / INST_HOW say what it cost. The emulator keeps it between runs
# (wwc_extra), so a run there normally installs nothing; the phone has it removed after every run.
chat_install() { local t0=$SECONDS have want
  want=$(shasum -a 256 "$1" | cut -d' ' -f1)
  have=$(sh_ "p=\$(pm path $FIX 2>/dev/null | sed -n 's/^package://p' | head -1); [ -n \"\$p\" ] && sha256sum \"\$p\"" | cut -d' ' -f1)
  if [ -n "$want" ] && [ "$have" = "$want" ]; then INST_HOW="already installed, same APK"; INST_S=0; return 0; fi
  "$A" install -r "$1" >/dev/null 2>&1 || return 1
  INST_S=$((SECONDS - t0)); INST_HOW="installed${have:+ over a different build}"; }

wwc_start
sess_start; say "sessions: shell ${SH_PID:+on}${SH_PID:-off}, page ${CDP_PID:+on}${CDP_PID:-off}"
# A page screen (settings' sheets, the first-run "join" step) is over the whole page: a tap on the window's body hit the
# sheet, not the window (emulator 12-03 04:22: elementFromPoint at the field = div.scr-body < div.scr.tile.sheet, no
# "input: window" from home, no touch in the chat). Shut, as Back would, before the window opens.
SHUT_JS="importShim('./screens.ts').then(m=>{const s=m.screens.value.join(',');m.closeScreens();return s||'none'}).catch(e=>'ERR '+e)"
shut=$(ev "$SHUT_JS"); say "page screens open before the run: $shut"
# The typing target, chosen once home is up (wwc_start: the phone idle, so nothing is installed while it's in use).
{
  # key fx fy: the app and where its text field is, as fractions of the window's body.
  FIX=dev.powos.testchat FIXED=""
  if [ -n "${KB_APP:-}" ]; then CANDS="$KB_APP ${KB_TAP:-0.5 0.08}"
  elif t0=$SECONDS && apk=$("$T/../emu/testwin/build.sh" chat) && BUILD_S=$((SECONDS - t0)) && chat_install "$apk"; then
    FIXED=1; say "test chat ready ($FIX, the check's own typing target): build ${BUILD_S} s, install ${INST_S} s ($INST_HOW)"
    # home's apps list picks the new package up from its broadcast: wait for its key before opening it.
    for _ in $(seq 1 20); do
      [ "$(ev "importShim('./state.ts').then(m=>m.apps.value.some(a=>a.key.startsWith('a:$FIX/'))?'y':'n').catch(()=>'n')")" = y ] && break; sleep 1; done
    CANDS="a:$FIX/com.oneplus.calculator.Chat 0.5 0.96"
  else
    say "test chat not installable - falling back to an app of the phone's own"
    CANDS="a:com.google.android.contacts 0.5 0.07
a:com.google.android.apps.messaging 0.5 0.08
a:com.android.settings 0.5 0.13"; fi
}
up="" busy="" tried=0 TAPPED="" OPEN_ERR="" SETUP_S=$SECONDS
while read -r k fx fy <&3; do
  [ -n "$k" ] || continue
  p=${k#a:}; p=${p%%/*}
  if [ "${POWOS_DEVICE:-phone}" != emu ] && [ "$p" != "${FIX:-}" ] && [ -n "$(sh_ "pidof $p")" ]; then busy="$busy $p"; continue; fi
  # A try (open + pin + two taps + the why) needs ~100 s of the queue's budget: none started past 150 s.
  [ "$SECONDS" -lt 150 ] || break
  tried=$((tried + 1)); try "$k" "$fx" "$fy" && { up=1; break; }
done 3<<<"$CANDS"
[ -n "$busy" ] && say "not used (running already - maybe the user's):$busy"
# Setup ate the budget (12-09 01:47: 216 s to the chat, then the "keyboard never came up ... see 'why'" SKIP with no tap
# and no why): not judged, said as what happened, rc 3 - the queue runs it again, and the chat is installed by then.
if [ -z "$up" ] && [ "$tried" = 0 ] && [ -z "$busy" ]; then
  say "not judged: setup took $SETUP_S s (test chat: build ${BUILD_S:-?} s, install ${INST_S:-?} s), no tap made - stays queued"
  wwc_clean; exit 3; fi
# No tap ever made (every try ended at the open): the stage that failed is the window opening, never the keyboard -
# 12-09 02:33 the emulator's chat had "no live ... window by the check's deadline (window - none)" and the verdict
# still said "the keyboard never came up for taps". Not judged, rc 3 (stays queued), with what was in front (an ANR
# dialog, the first-run setup step, another activity) and a shot of it.
if [ -z "$up" ] && [ -z "${TAPPED:-}" ] && [ "$tried" -gt 0 ]; then
  WW_DEADLINE=$((SECONDS + 30))   # the reads below are past the steps' deadline (ev would answer "ERR deadline")
  front=$(sh_ "dumpsys window" | grep -m1 -E "mCurrentFocus=" | sed -E 's/.*mCurrentFocus=Window\{[^ ]+ [^ ]+ ([^}]*)\}.*/\1/')
  anr=$(sh_ "dumpsys window windows" | grep -m1 -oE "Application Not Responding: [^ }]*")
  scr=$(ev "importShim('./screens.ts').then(m=>m.screens.value.join(',')||'none').catch(e=>'ERR '+e)")
  "$A" shell "screencap -p /data/local/tmp/wwk.png" </dev/null >/dev/null 2>&1 && "$A" pull /data/local/tmp/wwk.png "$OUT/no-window.png" >/dev/null 2>&1
  what="the test chat's window never opened"; [ -n "${FIXED:-}" ] || what="no tried app's window opened"
  say "not judged: $what (front: ${front:-?}${anr:+; $anr}; page screens: ${scr:-?}; last: ${OPEN_ERR:-?}) - no tap made; shot $OUT/no-window.png"
  wwc_clean; exit 3; fi
if [ -z "$up" ]; then
  # The check's own chat opened but no keyboard came for the taps: the tap -> IME path (WebWindows.homeIme, the focus
  # race), not the fit this check judges - named as such, never "no app" (12-03: the chat was there every run).
  [ -n "${FIXED:-}" ] && { say "SKIP: the keyboard never came up for taps on the check's own chat's field (tap -> keyboard path, see 'why' above) - the fit not judged"; wwc_clean; exit 5; }
  say "SKIP: no app free to type in (running:${busy:- none}; the others brought no keyboard) - nothing judged"; wwc_clean; exit 5; fi
sleep 1.5
# Called in this shell (not $(...)) so IME_SRC, the source it read, reaches the verdict line.
ime_top >"$OUT/ime-top.txt"; top=$(cat "$OUT/ime-top.txt")
read -r _ bt1 _ bb1 <<<"$(body_of)"
h1=$(vd_h "$disp")
bottom=$((bt1 + h1))
say "keyboard up: its top at $top (from: ${IME_SRC:-?}); body $bt1..$bb1, display ${h1} px high -> the app's content ends at $bottom"
[ "$bottom" -le $((top + 2)) ] || bad "the app's content ends at $bottom, under the keyboard's top $top ($((bottom - top)) px hidden): the display wasn't fitted above the keyboard"
[ "$h1" -lt "$h0" ] || bad "the app's display stayed $h1 px high (was $h0): the app never relayouted for the keyboard"
# Which stage failed, for the board: the page's fit (home's keyboard inset -> the body ends at the keyboard's top,
# webwindows.tsx fitted) or the host's resize (the body's size -> the virtual display, WebWindows.resizeContent).
if [ "$bottom" -gt $((top + 2)) ] || [ "$h1" -ge "$h0" ]; then
  kb=$(ev "importShim('./ui/webwindows.tsx').then(m=>String(m.kbTop.value)).catch(e=>'ERR '+e)")
  if [ "${bb1:-0}" -gt $((top + 2)) ]; then say "  stage: the PAGE never fitted the window (its body ends at $bb1, under the keyboard's top $top; the page's keyboard top: $kb CSS px - Infinity = home got no keyboard inset)"
  else say "  stage: the page fitted the body (ends at $bb1, above the keyboard's top $top) but the app's display is $h1 px (was $h0): the HOST never resized the app to the body"; fi
fi
if [ "$PKG" = "${FIX:-}" ]; then
  f=$("$A" logcat -d -s PowosTestChat:I 2>/dev/null | grep -oE "field [0-9-]+ [0-9-]+ [0-9]+ [0-9]+ root [0-9]+" | tail -1)
  read -r _ _ fyy _ fh _ _ <<<"$f"
  if [ -n "${fyy:-}" ]; then fb=$((bt1 + fyy + fh)); say "the chat's field: $f -> its bottom on screen at $fb"
    [ "$fb" -le $((top + 2)) ] || bad "the chat's text field ends at $fb, under the keyboard's top $top"; fi
fi
sh_ "echo \$(( \$(date +%s) + 4 )) > /data/local/tmp/powos-selfinput; input keyevent KEYCODE_BACK"
for _ in 1 2 3 4 5 6; do sleep 0.5; [ -z "$(ime_top)" ] && break; done
sleep 1
read -r _ _ _ bb2 <<<"$(body_of)"
say "keyboard down: body ends at $bb2 (was $bb)"
[ "${bb2:-0}" -ge $((bb - 2)) ] || bad "keyboard down, the window still ends at $bb2 (want its own $bb back)"
wwc_end "typing in a right-pinned $APP window: content ends at $bottom, the keyboard's top at $top; its size back after"
