#!/usr/bin/env python3
"""ww-kb-button.py [OUT] - the body of ww-kb-button.sh, on lib/powcheck.py: a Linux window's title-bar keyboard button
raises Android's keyboard and the KEYBOARD's typing reaches the X11 text field (board task keyboard-doesn-t-open-for-
text-fields-in-wine-li, the user 11-26: the EA app's code field under Proton raised no keyboard - Wine keeps IBus's XIM
focus on the whole window, so the button is the sure path: kbfit.ts hasKeyboardButton -> webwindows.keyboard ->
WebWindowSource.toggleKeyboard). Its own X11 app (ww-kb-probe.py: a PySide6 line edit, xcb, KWin-decorated as Wine's
windows), never Steam or a game. Steps:
  button  the window's bar has a "Keyboard" button
  up      a tap on it: dumpsys input_method mInputShown=true
  touch   a real tap on the window's body (the user's tap on the field): it reaches home's WebView, which takes the
          view focus - the keyboard stays up and must stay the WINDOW's (12-02: the IME's text went to the page)
  typed   text committed through the view IMM serves now, as the IME would (webwindows.imeText: the focused view's
          InputConnection.commitText -> WINDOW_SINK.text -> nativeSendWindowTextInput, WebWindowSource.java; the WebView
          served = "not the window's input", a FAIL) - never `input text`/keyevent, whose key events skip the
          InputConnection and so proved nothing of the user's typing
  down    a second tap on the button: the keyboard goes (mInputShown=false), judged with the host's own log around
          that tap ("keyboard button: down for a web window")
  enter   up again, Enter through the same path: the probe writes the field's text (= the typed word) and quits
The keyboard is always put down at exit, the probe quit, its window closed; nothing of the user's is touched.
Exit 0 PASS, 1 FAIL, 3 not now / not judged, 5 ENV (an APK without webwindows.imeText)."""
import os
import random
import re
import sys
import tempfile
import time

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "lib"))
from powcheck import TOOLS, BridgeError, Check  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = sys.argv[1] if len(sys.argv) > 1 else os.path.expanduser(f"~/.cache/powos-verify/ww-kb-button-{time.strftime('%m%d-%H%M')}")
c = Check("ww-kb-button", out=OUT, budget_s=260)
p = c.phone
USER = os.environ.get("POWCHECK_USER") or os.path.join(TOOLS, "user.sh")
WORD = f"powoskb{random.randint(1000, 99999)}"
TAG = ["WebWindowSource"]
BTN = '.ww-button[aria-label="Keyboard"]'


def us(script):
    """A command in PowOS as the session user (tools/phone/user.sh), in the Plasma session's environment."""
    env = ("P=$(pgrep -x plasmashell | head -1); [ -n \"$P\" ] && while IFS= read -r -d '' kv; do export \"$kv\"; "
           "done < /proc/$P/environ; ")
    with tempfile.NamedTemporaryFile("w", suffix=".sh", delete=False) as f:
        f.write(env + script + "\n")
    try:
        return p._run([USER, f.name], 40)
    finally:
        os.unlink(f.name)


def shown():
    m = re.search(r"mInputShown=(true|false)", p.shell("dumpsys input_method").out)
    return m.group(1) == "true" if m else None


def self_input(cmd):
    """Our own input, marked as the tools' (powos-selfinput, window-lock.sh): never read as the user's touch."""
    return p.root(f"echo $(( $(date +%s) + 6 )) > /data/local/tmp/powos-selfinput; {cmd}")


def wins():
    l = p.bridge("webwindows.list", [])
    return {f"w{w['id']}" for w in l if str(w.get("key", "")).startswith("l:")} if isinstance(l, list) else set()


def button(w):
    js = ("(()=>{const e=document.querySelector('.webwindow[data-wwid=\"%s\"]');const b=e&&e.querySelector('%s');"
          "if(!b)return '';const r=b.getBoundingClientRect(),d=devicePixelRatio;return r.width<1?'':"
          "Math.round((r.left+r.width/2)*d)+' '+Math.round((r.top+r.height/2)*d)})()") % (w[1:], BTN.replace("'", "\\'"))
    v = p.eval("home", js)
    return v if isinstance(v, str) and v else None


def body(w):
    """The window's body centre in screen px (below its bar), or None."""
    js = ("(()=>{const e=document.querySelector('.webwindow[data-wwid=\"%s\"]');if(!e)return '';"
          "const r=e.getBoundingClientRect(),d=devicePixelRatio;return r.width<1?'':"
          "Math.round((r.left+r.width/2)*d)+' '+Math.round((r.top+r.height*0.6)*d)})()") % w[1:]
    v = p.eval("home", js)
    return v if isinstance(v, str) and v else None


def keyboard_down():
    if shown():
        self_input("input keyevent KEYCODE_BACK")
        return "keyboard put down" if p.wait(lambda: shown() is False, 3) else "keyboard still up"
    return None


mine = {"w": None}


def close_mine():
    us("pkill -f ww-kb-probe.py; rm -f /tmp/wwc-kbb.out /tmp/wwc-kbb.log /tmp/ww-kb-probe.py; true")
    if mine["w"]:
        try:
            p.bridge("webwindows.close", [int(mine["w"][1:])])
        except BridgeError:
            pass
        return f"closed {mine['w']}"
    return None


c.step("home, unfolded, web windows")
idle, scr = p.idle()
if scr and scr != "Awake":
    c.notnow(f"screen not on ({scr})")
c.be_on(page="home", screen="inner", timeout=20)
if not isinstance(p.bridge("webwindows.list", []), list):
    c.notnow("home shows no web windows")
c.cleanup(close_mine, "the probe and its window")
c.cleanup(keyboard_down, "the keyboard down")

c.step("the X11 entry")
probe = os.path.join(HERE, "ww-kb-probe.py")
p._run([p.adb, "push", probe, "/data/local/tmp/ww-kb-probe.py"])
p.root("cp /data/local/tmp/ww-kb-probe.py /data/powos/root/tmp/ && chmod 644 /data/powos/root/tmp/ww-kb-probe.py && "
       "rm /data/local/tmp/ww-kb-probe.py")
before = wins()
us("rm -f /tmp/wwc-kbb.out; QT_QPA_PLATFORM=xcb setsid python3 /tmp/ww-kb-probe.py /tmp/wwc-kbb.out "
   ">/tmp/wwc-kbb.log 2>&1 </dev/null &")
new = p.wait(lambda: sorted(wins() - before), timeout=30, every=1)
if not new:
    c.fail("the X11 entry came as no web window in 30 s")
    c.result("")
w = mine["w"] = new[0]
c.log(f"opened the X11 entry as {w}")
keyboard_down()

c.step("button")
pt = p.wait(lambda: button(w), timeout=6)
if not pt:
    c.fail(f"button: no Keyboard button on {w}'s bar")
    c.result("")
c.log(f"button at {pt}")

c.step("up")
self_input(f"input tap {pt}")
if not p.wait(lambda: shown() is True, 4):
    c.fail(f"up: the tap on the button brought no keyboard (mInputShown={shown()})")
    c.result("")
c.pass_("up: the keyboard shows")

c.step("touch (a real tap on the window's body)")
at = body(w)
if not at:
    c.fail(f"touch: no body rect for {w}")
    c.result("")
mark = p.log_mark()
self_input(f"input tap {at}")
# past TapKeyboard's 250 ms raise and the reclaim posted after the up (no line when the focus never left)
p.wait(lambda: "keyboard focus back" in p.logcat_since(mark, TAG), 1.5)
log = p.logcat_since(mark, TAG)
open(os.path.join(OUT, "logcat-touch.txt"), "w").write(log)
c.log(f"after the tap at {at}: {' | '.join(ln.split(': ', 1)[-1] for ln in log.splitlines() if 'keyboard' in ln)[-300:] or 'no keyboard line'}")
c.check(shown() is True, "touch: the keyboard stayed up through a tap on the window",
        f"touch: the tap on the window put the keyboard down (mInputShown={shown()})")

c.step("typed (the view the IME serves after the tap)")
mark = p.log_mark()
try:
    bound = p.bridge("webwindows.imeText", [WORD, False])
except BridgeError as e:
    c.env(f"no webwindows.imeText on home ({e}) - an APK before the keyboard's test path")
log = p.wait(lambda: (lambda l: l if ("chars committed" in l or "not the window's input" in l) else None)(
    p.logcat_since(mark, TAG)), 4) or ""
open(os.path.join(OUT, "logcat-typed.txt"), "w").write(log)
c.check(bound is True and "chars committed" in log,
        f"typed: '{WORD}' committed into {w} through the input connection the keyboard serves after the tap",
        f"typed: the keyboard types into no web window (imeText={bound}; log: {log.strip()[-200:] or 'nothing'})")

c.step("down (a second tap on the button)")
pt = button(w) or pt
mark = p.log_mark()
self_input(f"input tap {pt}")
down = p.wait(lambda: shown() is False, 4)
log = p.logcat_since(mark, TAG)
open(os.path.join(OUT, "logcat-down.txt"), "w").write(log)
c.log(f"around the second tap: {' | '.join(ln.split(': ', 1)[-1] for ln in log.splitlines() if 'keyboard' in ln)[-300:]}")
c.check(down and "keyboard button: down for a web window" in log, "down: the second tap put the keyboard down",
        f"down: after the second tap mInputShown={shown()}, host log: "
        f"{'button down logged' if 'keyboard button: down' in log else 'no button-down line' if 'keyboard button: up' not in log else 'it read the tap as UP'}")

c.step("enter (up again, Enter through the same path)")
self_input(f"input tap {button(w) or pt}")
if not p.wait(lambda: shown() is True, 4):
    c.fail("enter: the third tap brought no keyboard")
else:
    p.bridge("webwindows.imeText", ["", True])
    got = p.wait(lambda: us("cat /tmp/wwc-kbb.out 2>/dev/null").out.strip().splitlines()[-1:] or None, 6)
    got = got[0] if got else ""
    c.log(f"the probe wrote '{got}'")
    c.check(got == WORD, f"typed: '{WORD}' reached the X11 field",
            f"typed: the entry got '{got}', want '{WORD}' (the keyboard's text never reached the X11 field)")
    c.check(p.wait(lambda: shown() is False, 4), "down: the keyboard went with its window",
            "down: the keyboard stayed up after its window closed")

if c.fails and p.touched():
    c.notnow("a real touch during the run - not judged")
c.log(f"artefacts: {OUT}")
c.result(f"the bar's keyboard button raised Android's keyboard for an X11 field, '{WORD}' typed through the keyboard's "
         "commitText path reached it, and a second tap put it down")
