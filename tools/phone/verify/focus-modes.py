#!/usr/bin/env python3
"""focus-modes.py [OUT] - the body of focus-modes.sh (its shim takes the window lock and runs this), on lib/powcheck.py.
Board focus-modes-and-a-notification-digest: the control center's focus tile (shell/ui/focus.ts, control.tsx) turns a
focus mode on: Android's Do not disturb goes on (qs.state dnd), and a notification posted then from an app the mode
doesn't allow (the shell user's `cmd notification post`, package com.android.shell) is held - no card in the list,
counted on the digest card (.notif-digest). The tile again: the focus ends, Do not disturb off, the digest card still
there ("while ... was on"); its "Show" puts the notification in the list. Real input (the shade pulled, taps on the
tile and Show). Cleanup on any exit: the test notification dismissed through the host (only this check's tag), the
focus state and Do not disturb as they were, home in front.
Exit 0 PASS, 1 FAIL, 3 a real touch / not judged, 5 + "ENV:" when it can't run.
Migrated 12-01 (its 12-01 07:00 run: "cleanup: SyntaxError" from the shell-quoted JS, the post never seen listed on a
shade page whose bridge wasn't answering yet - here bridge(page="shade") warms the page first)."""
import json
import os
import sys
import time

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "lib"))
from powcheck import TEST_PREFIX, BridgeError, CdpError, Check  # noqa: E402

OUT = sys.argv[1] if len(sys.argv) > 1 else os.path.expanduser(f"~/.cache/powos-verify/focus-modes-{time.strftime('%m%d-%H%M')}")
c = Check("focus-modes", out=OUT, budget_s=240)
p = c.phone
TAG = f"{TEST_PREFIX}-focus"
TEXT = "held while the focus is on"
CARDS = ('[...document.querySelectorAll(".notif-items .notif:not(.notif-digest)")]'
         f'.filter(e=>(e.textContent||"").includes({json.dumps(TEXT)})).length')
DIGEST = 'document.querySelector(".notif-digest")?.textContent ?? ""'
# The centre of an element in device pixels once it stands still - its box the same for 2 animation frames in a row
# (a panel still sliding in moves its tiles; a card list still laying out moves Show) - or null (none, never laid out,
# still moving after 120 frames). ONE page-side read, a promise: on the emulator every CDP read takes seconds, so two
# matching reads from here within the wait never came (12-09: "no Show" with Show in the card's text).
CENTER = ('(e=>new Promise(ok=>{{if(!e)return ok(null);{scroll}let last=null,same=0,n=0;const f=()=>{{'
          'const r=e.getBoundingClientRect();const k=r.height>0?[r.left,r.top,r.width,r.height].map(Math.round).join():null;'
          'if(k&&k===last){{if(++same>=2){{const d=devicePixelRatio;'
          'return ok([Math.round((r.left+r.width/2)*d),Math.round((r.top+r.height/2)*d)])}}}}else same=0;'
          'last=k;if(++n>120)return ok(null);requestAnimationFrame(f)}};requestAnimationFrame(f)}}))({el})')
TILE = CENTER.format(scroll="", el='document.querySelector("[data-key=\\"powos.focus\\"] button")')
SHOW = CENTER.format(scroll='e.scrollIntoView({block:"center"});',
                     el='[...document.querySelectorAll(".notif-digest button")].find(e=>e.textContent.trim()==="Show")')

def ev(js):
    return p.eval("shade", js)


def store(k):
    return ev(f"localStorage.getItem({json.dumps('powos.' + k)})")


def dnd():
    return p.bridge("qs.state", [], page="shade", fn="s=>s.dnd")


READS = []  # the last settled()'s reads: (s since its start, value or the error), logged when it found nothing


def settled(js, timeout=5):
    """js (a CENTER: it resolves once its element stood still in the page) -> its value, polled for presence only."""
    t0 = time.time()
    READS.clear()

    def f():
        try:
            v = ev(js)
        except (CdpError, BridgeError) as e:
            READS.append((round(time.time() - t0, 1), f"error: {e}"[:160]))
            raise
        READS.append((round(time.time() - t0, 1), v))
        return v
    return p.wait(f, timeout, 0.3)

def tap(xy, where):
    p.shell(["input", "tap", xy[0], xy[1]])
    c.stop_if_touched(where)


c.step("start")
awake = p.shell("dumpsys power").out
if "mWakefulness=Awake" not in awake:
    c.env("the screen is not on - not woken (rule); nothing done")
c.be_on(page="home")
try:
    DND0 = dnd()
except (CdpError, BridgeError) as e:
    c.env(f"no shade page / qs.state ({e})")
if not isinstance(DND0, bool):
    c.env(f"qs.state dnd is {DND0!r}")
ON0, DIG0 = store("focus.on"), store("focus.digest")
if ON0 is not None:
    c.env(f"a focus is on already ({ON0}) - the user's; nothing done")
c.log(f"start: dnd={DND0} focus.on={ON0}")


def home():
    p.shell("cmd statusbar collapse; input keyevent 4; am start -a android.intent.action.MAIN "
            "-c android.intent.category.HOME >/dev/null")
    return "home"


def put_back():
    # The page's own storage as it was (the storage event follows in the other pages), then Do not disturb.
    ev("(()=>{const s=(k,v)=>v===null?localStorage.removeItem('powos.'+k):localStorage.setItem('powos.'+k,v);"
       f"s('focus.on',{json.dumps(ON0)});s('focus.digest',{json.dumps(DIG0)});return 'ok'}})()")
    if dnd() != DND0:
        p.bridge("qs.toggle", ["dnd"], page="shade")
    return f"focus storage back, dnd={dnd()}"


c.cleanup(home, "home")
c.cleanup(put_back, "focus + dnd")
c.cleanup(lambda: f"dismissed {p.notif_dismiss(TAG)}", "test notification")
p.notif_dismiss(TAG)  # a leftover of an earlier run, never counted as this one's
ev("localStorage.removeItem('powos.focus.digest')")  # a clean slate (restored after): no digest from before

c.step("the control center")
W, H = p.size()
p.shell("cmd statusbar collapse")
p.shell(["input", "swipe", W * 800 // 1000, 8, W * 800 // 1000, H * 600 // 1000, 350])
c.stop_if_touched("open")
p.wait(lambda: p.page_visible("shade"), 4)
# The focus tile is in the whole view only (shell.css: folded, a .cc3-list shows its first 6 cells). The inner screen
# opens whole already (ccexpand.ts expandedByDefault) and a further drag there can fold it (dragging the notifications
# folds it back) - the 12-02/12-03 emulator runs passed, then found no tile, by where that unconditional pull landed.
# So: pulled further only while folded, and the whole view confirmed before the tile is looked for.
WHOLE = '!!document.querySelector(".cc3-list.whole")'
for _ in range(2):
    if p.wait(lambda: ev(WHOLE) or None, 1.5):
        break
    p.shell(["input", "swipe", W // 2, H * 450 // 1000, W // 2, H * 750 // 1000, 300])
    c.stop_if_touched("pull")
c.log(f"the whole view: {bool(ev(WHOLE))}")

c.step("the focus tile on")
t = settled(TILE)
if not t:
    c.fail("the focus tile isn't shown in the control center (on)")
    c.result("")
tap(t, "on")
on = p.wait(lambda: (lambda v: v if v and '"since"' in v else None)(store("focus.on")), 5)
c.log(f"after the tap: focus.on={store('focus.on')} dnd={dnd()}")
c.check(on, "the tile turned a focus on", f"the tile didn't turn a focus on (focus.on={store('focus.on')})")
c.check(p.wait(lambda: dnd() is True, 3), "Do not disturb is on", f"focus on, Do not disturb is not (dnd={dnd()})")

c.step("a notification while it's on")
c.log(f"post (shell uid): {p.notif_post(TAG, 'focus check', TEXT).out}")
key = p.wait(lambda: p.notif_keys(TAG), 6)
if not key:
    c.fail(f"the test notification (tag {TAG}) wasn't listed within 6 s of its post")
    c.result("")
c.log(f"listed: {key}")
digest = p.wait(lambda: (lambda d: d if "held" in d else None)(ev(DIGEST)), 4) or ev(DIGEST)
cards = ev(CARDS)
c.log(f"while on: matching cards={cards} digest={digest!r}")
c.check(cards == 0, "no card for the held notification", f"the held notification shows as a card ({cards})")
c.check("held" in digest, "the digest card counts it", f"no digest card counting it ({digest!r})")

c.step("the focus tile off")
t = settled(TILE)
if not t:
    c.fail("the focus tile isn't shown in the control center (off)")
    c.result("")
tap(t, "off")
# focus.ts's storedJson writes the ended focus as JSON null (the string "null"); absent also means none
c.check(p.wait(lambda: store("focus.on") in (None, "null"), 5), "the focus ended", f"the focus didn't end ({store('focus.on')})")
c.check(p.wait(lambda: dnd() is False, 3), "Do not disturb is off", "focus off, Do not disturb still on")
digest = p.wait(lambda: (lambda d: d if "was on" in d else None)(ev(DIGEST)), 4) or ev(DIGEST)
c.log(f"after: digest={digest!r} focus.digest={store('focus.digest')} listed={p.notif_keys(TAG)}")
c.check("was on" in digest, "the digest card stays after the focus", f"the digest card isn't there after the focus ended ({digest!r})")

c.step("Show")
s = settled(SHOW, 3)
if not s:
    c.log(f"Show's reads (s, centre): {READS}")
    try:
        c.log("digest buttons (text, top, height): " + str(ev(
            'JSON.stringify([...document.querySelectorAll(".notif-digest button")].map(b=>'
            '{const r=b.getBoundingClientRect();return [b.textContent,Math.round(r.top),Math.round(r.height)]}))')))
    except (CdpError, BridgeError) as e:
        c.log(f"digest buttons: not read ({e})")
    c.log(f"shot: {p.shot(os.path.join(OUT, 'no-show.png'))}")
    c.fail("no Show on the digest card")
else:
    tap(s, "show")
    n = p.wait(lambda: ev(CARDS), 4)
    c.log(f"after Show: matching cards={n} digest={ev('!!document.querySelector(\".notif-digest\")')}")
    c.check(n, "Show put the held notification in the list", "Show didn't put the held notification in the list")
c.log(f"artefacts: {OUT}")
c.result("the focus tile turns a focus + Do not disturb on/off; a non-allowed app's notification is held on the digest "
         "card and shown by its Show")
