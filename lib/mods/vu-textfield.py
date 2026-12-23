#!/usr/bin/env python3
"""vu-textfield.py [host:port] - says whether a text field of VU's interface has the focus, for the phone's keyboard.

Started by the venice-unleashed launcher on a PowOS phone. Wine shows a game as one text input for its whole life, so
the PowOS app raises no keyboard for a game's window by itself (TapKeyboard.setGame). VU's interface is a web page with
a DevTools endpoint (-dwebui); this asks it which element has the focus and writes 1 or 0 to
/run/powos-app/game-text-field, which the app reads after a tap on a game's window (WebWindowSource.gameTap).
Ends with VU, removing the file. No text or values are read, only whether a field is focused.

HACK: polling a debug endpoint. Real fix: VU telling Windows about its fields (CEF's OnVirtualKeyboardRequested ->
the touch keyboard / IMM), which Wine could pass on.
"""
import http.client
import importlib.util
import os
import sys
import time

OUT = os.path.join(os.environ.get("POWOS_APP_RUN", "/run/powos-app"), "game-text-field")
START_S = 180  # VU's interface comes up in ~20 s; a first start after an update takes longer
POLL_S = 0.12  # the app looks 250 ms after the finger lifts
BEAT_S = 5  # written at least this often: the app ignores a file older than 15 s (a helper that was killed)
GONE = 25  # polls that failed in a row before VU counts as closed (a page change drops the connection for a moment)

# The focused element through same-origin frames (mods' interfaces are frames of VU's page).
FOCUSED = """(()=>{let d=document,e=d.activeElement;
for(let i=0;e&&e.tagName==='IFRAME'&&i<5;i++){try{d=e.contentDocument;e=d&&d.activeElement}catch(_){return false}}
if(!e)return false;
if(e.isContentEditable||e.tagName==='TEXTAREA')return !e.readOnly;
return e.tagName==='INPUT'&&!e.readOnly&&!e.disabled&&
!/^(button|checkbox|radio|range|submit|reset|file|image|color|hidden)$/.test(e.type)})()"""


def cdp_module():
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "vu-cdp.py")
    spec = importlib.util.spec_from_file_location("vu_cdp", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def write(on):
    tmp = OUT + ".new"
    with open(tmp, "w") as f:
        f.write("1\n" if on else "0\n")
    os.replace(tmp, OUT)


def watch(connect, out=write, sleep=time.sleep, now=time.monotonic):
    """Until VU is gone: [out] on every change of "a field has the focus", and every BEAT_S."""
    page, last, beat, failed, end, seen = None, None, 0, 0, now() + START_S, False
    while True:
        try:
            page = page or connect()
            on = page.evaluate(FOCUSED) is True
            seen, failed = True, 0
        except (OSError, ValueError, KeyError, http.client.HTTPException):
            if page:
                page.close()
            page, on, failed = None, False, failed + 1
            if (seen and failed >= GONE) or (not seen and now() > end):
                return
        if on != last or now() - beat >= BEAT_S:
            out(on)
            last, beat = on, now()
        sleep(POLL_S if seen else 1)


def main():
    target = sys.argv[1] if len(sys.argv) > 1 else "localhost:8884"
    cdp = cdp_module()
    try:
        watch(lambda: cdp.CDP(target))
    finally:
        try:
            os.unlink(OUT)
        except OSError:
            pass


if __name__ == "__main__":
    main()
