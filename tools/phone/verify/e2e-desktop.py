#!/usr/bin/env python3
"""e2e-desktop.py --round R --part 1|2|3 [--of 3] [--android-only] - the unfolded home used like a user, for the
manager's review (e2e-desktop.sh is its shim: the free window and the verify lock, then this), on lib/e2e.py + powcheck.
--android-only (the emulator lane - implied there, no KWin/Kate/Plasma): Kate-from-search (its search focus still
judged) and Dolphin/Gwenview in part 1 are a NOTE.
  part 1 apps:    Chrome from the drawer, Kate from search, Calculator (dock if pinned, otherwise app registry) and
                  Dolphin from the dock (each put away in the dock after its look: a floating window covers the drawer),
                  an image from Dolphin (KIO's open, what Dolphin does: Gwenview), Gwenview and Dolphin closed by their
                  title bars' close button.
  part 2 windows: Calculator (dock if pinned, otherwise home's app registry) - dragged by its bar, resized by its grip
                  (4 frames mid-drag), minimised and restored from the dock, pages swiped beside it, moved to page 2
                  and back over the screen's edges, reopened from recents, the shade pulled over it and pushed away,
                  closed by its bar.
  part 3 home:    scrolling inside a window (Chrome) down and up, the drawer's two-stage pull-up (the drawer; pulled
                  further: search + keyboard), edit mode entered (a hold on empty space) and left (Back).
Migrated 12-01 (35 days of e2e-desktop: 84% false FAILs - 23 flaky, 17 check, 13 timeouts): each fixed
`sleep 1.2/1.5/1.8/2` before a read is now a wait on the exact state that read judges (bounds settled, minimised,
page turned, card shown, shade q), each phase has its own deadline and a miss past it is not judged, the inner screen
is forced (be_on). Steps, screenshots and steps.txt as before (same folder, same numbering).
Exit 0 PASS, 1 FAIL, 3 not judged / touched / mostly not judged (re-queued), 5 ENV."""
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "lib"))
from e2e import Journey, dockel, floating  # noqa: E402
from powcheck import TEST_APP  # noqa: E402

CALC = TEST_APP
CHROME = "com.android.chrome"
IMG = "/usr/share/wallpapers/Next/contents/images/1440x2960.png"
LINUX = ("dolphin", "kate", "gwenview")
FOOTPT = open(os.path.join(HERE, "footpt.js")).read()


# --- the decisions (pure: test/tier1/test-powcheck.py runs them without a phone) ------------------------------------
def drag_way(b0, dock_y, W, dx, dy):
    """The drag's direction: up when the window has no room down to the dock (WindowFrame.moved clamps its bottom at
    home's bottom bar), left when it has no room right (a window right of centre went past the screen's edge)."""
    if dock_y is not None and b0 and dock_y - b0[3] < dy * 2:
        dy = -dy
    if b0 and W - b0[2] < dx * 2:
        dx = -dx
    return dx, dy


def moved_with_finger(b0, b1, dx, dy):
    """The window followed the finger: >= 70% of dx and >= 50% of dy, each in the drag's own direction."""
    if not b0 or not b1:
        return False
    sx, sy = (1 if dx > 0 else -1), (1 if dy > 0 else -1)
    return (b1[0] - b0[0]) * sx >= abs(dx) * 7 // 10 and (b1[1] - b0[1]) * sy >= abs(dy) * 5 // 10


def live_resize(w0, widths):
    """Mid-drag widths -> (frames bigger than at the start, never shrank between frames)."""
    grow, mono, wl = 0, True, w0
    for w in widths:
        if w is None:
            mono = False
            continue
        grow += w > w0
        mono = mono and w >= wl
        wl = w
    return grow, mono


def swipe_room(x, d, W, way):
    """A sideways swipe from x, d long (way -1: left, to the next page; 1: back) kept 20 px inside the screen ->
    (to x, its real length)."""
    to = max(20, x - d) if way < 0 else min(W - 20, x + d)
    return to, abs(x - to)


def stage1_ok(s):
    """Stage 1 (a plain swipe up): the drawer up, the search not focused, no keyboard."""
    return s == (True, "no", False)


def stage2_ok(s):
    """Stage 2 (pulled further, held): the search focused and the keyboard up."""
    return s == ("yes", True)


def pull_path(x, y0, H):
    """The long pull (pullup-stage2.sh's): the DOWN and a move past the slop in ONE call (a DOWN held until the next
    adb call is a long press: edit mode), then on to 48 % of the screen. -> (slop y, end y)."""
    return y0 - H * 3 // 100, y0 - H * 48 // 100


# The page's input events for one tap (capture phase, on window): type, target, y (css px), ms since armed; Kate's
# search tap (round 304) moved the focus to its row but never launched it - this says whether a click came, and where.
TAPTRACE_ON = ("(()=>{const T=window.__e2eTap={t0:performance.now(),ev:[]};for(const k of ['pointerdown','pointerup','pointercancel',"
               "'mousedown','mouseup','click','contextmenu','blur','focus'])addEventListener(k,e=>{const t=e.target,"
               "n=t&&t.tagName?t.tagName.toLowerCase()+'.'+String(t.className).split(' ')[0]+(t.dataset&&t.dataset.searchResult?"
               "'['+t.dataset.searchResult+']':''):String(t);if(window.__e2eTap===T&&T.ev.length<40)T.ev.push(k+' '+n+' y'+Math.round("
               "e.clientY||0)+' +'+Math.round(performance.now()-T.t0))},true);return 'armed'})()")
TAPTRACE_READ = ("importShim('./state.ts').then(m=>(window.__e2eTap?window.__e2eTap.ev.join(', '):'none')+' | app menu: '+"
                 "(m.menu.value?m.menu.value.app.key:'none')+', drawer '+m.drawer.value+', query '+JSON.stringify(m.query.value))")
QJS = 'parseFloat(getComputedStyle(document.querySelector(".notif-panel")).getPropertyValue("--q"))||0'
EDGE_JS = 'Math.round(document.querySelector(".notif-panel").getBoundingClientRect().bottom*devicePixelRatio)'


def moved(u, was):
    """Chrome's tree read (Part3.ui) and its hash not the one before (an unread dump never counts as a move)."""
    return bool(u and was and u[0] and was[0] and u[0] != was[0])


class Parts:
    """What every part does with home: a dock tap, the drawer, a window put away in the dock, closed by its bar."""

    def __init__(self, j):
        self.j, self.p = j, j.p
        self.ct = None

    def dock_tap(self, prefix, name):
        """A real tap on its dock cell (read over CDP), only while home's page is on screen (round 263: a cell read
        from a hidden home under a full-screen Chrome, the tap went into Chrome's tab strip)."""
        j = self.j
        v = j.ev("document.visibilityState")
        if v != "visible":
            j.fail(f"no dock to tap for {name}: home's page isn't on screen ({v})")
            return False
        # A long dock scrolls: a cell half out at its top was tapped in the strip above it (round 311, Calculator).
        j.ev(f"(e=>{{e?.scrollIntoView({{block:'nearest',inline:'nearest'}});return 1}})({dockel(prefix)})")
        p = j.pt(dockel(prefix))
        if not isinstance(p, tuple):
            j.fail(f"no dock cell for {name} ({p})")
            return False
        return j.tap(p[0], p[1], f"{name}'s dock cell")

    def open_drawer(self):
        """The drawer by a swipe up from empty space in home's right half (the left half's pull is PowOS AI's panel),
        down to 88% (round 250: the user's windows over the whole 20-75% band) -> the drawer open, read after."""
        j = self.j
        p = j.freept(None, 0, 0, ".54", ".2", ".88")
        if not p and j.clear_home("no empty spot on home to swipe up from"):
            p = j.freept(None, 0, 0, ".54", ".2", ".88")
        if not p:
            j.fail(f"no empty spot on home to swipe up from (windows on screen: {j.winrects()})")
            return False
        if not j.swipe(p[0], p[1], p[0], p[1] - j.H * 30 // 100, 250, "up from empty space (the drawer)"):
            return False
        return j.until(j.isopen, lambda v: v is True, 4)[0]

    def settled(self, wid, timeout=5):
        return self.j.stable(lambda: self.j.tbounds(wid), timeout, ok=lambda b: b is not None)[1]

    def floats(self, wid, name, how, slug, what):
        """Its window listed, its frame settled, then the step judged on that frame."""
        j = self.j
        b = self.settled(wid) if wid else None
        j.step(slug, what)
        return j.check(wid and floating(b, j.W), f"{name} opened as a floating window ({wid}, {b})",
                       f"{name} from {how}: window {wid}, bounds {b}")

    def put_away(self, key, prefix, name, slug):
        """A dock tap on the focused window's app minimises it; when it doesn't, its bar's minimise / close (notes
        only), so the next steps start from home whatever the dock did (round 193)."""
        j = self.j
        before = j.winlist()
        if not self.dock_tap(prefix, name):
            return self.put_away_fallback(key, name)
        hit, m = j.until(lambda: j.win(key, "minimised"), lambda v: v == "true", 6)
        j.note(f"windows.list before the dock tap: {before}")
        j.note(f"windows.list after: {j.winlist()}")
        j.step(slug, f"{name} put away: a tap on its dock cell while its window is in front")
        if hit:
            return j.pass_(f"{name} minimised into the dock")
        log = j.p.shell("logcat -d | grep -v adbd | grep -E 'window [0-9]+: (minimis|after its minimise|back in its window|"
                        "task [0-9]+ (not in front|followed back))|can.t minimise' | tail -6").out.replace("\n", "~")
        j.fail(f"{name} after a dock tap on it in front: minimised={m} (windows.list before: {before}; minimise log: {log})")
        self.put_away_fallback(key, name)

    def put_away_fallback(self, key, name):
        j = self.j
        wid = j.win(key, "id")
        if wid in (None, "none", "") or str(wid).startswith("ERR"):
            return
        p = j.minbtn(wid)
        if p and j.tap(p[0], p[1], f"{name}'s minimise button (fallback)"):
            if j.until(lambda: j.win(key, "minimised"), lambda v: v == "true", 4)[0]:
                return j.note(f"fallback: {name} minimised by its title bar's minimise button")
        p = j.closebtn(wid)
        if p and j.tap(p[0], p[1], f"{name}'s close button (fallback)"):
            if j.until(lambda: j.wgone(wid), lambda v: v, 5)[0]:
                return j.note(f"fallback: {name} closed by its title bar's close button")
        j.note(f"fallback: {name} still up after its bar's minimise and close (the next steps may cascade)")

    def closebar(self, wid, name, slug):
        j = self.j
        p = j.closebtn(wid)
        if not p:
            return j.fail(f"{name} has no title bar to close it by")
        if not j.tap(p[0], p[1], f"{name}'s close button"):
            return
        gone, _ = j.until(lambda: j.wgone(wid), lambda v: v, 6)
        j.step(slug, f"{name} closed by its title bar's close button")
        j.check(gone, f"{name}'s window ({wid}) is gone", f"{name}'s window {wid} is still there after its close button")

    def calculator_open(self):
        return self.app_open(CALC, "Calculator")

    def app_open(self, pkg, name):
        """[name] opened in a window: its dock cell when the dock has one (pinned, or a recent), else home's app
        registry's launch with the drawer shut (a web window, never the drawer's full screen; the dock is the user's,
        never changed: mig15's 'no dock cell for Chrome (none)' was a Chrome neither pinned nor recent)."""
        j = self.j
        if j.ev("document.visibilityState") != "visible":
            j.fail(f"no home to launch {name} (home's page isn't visible)")
            return False
        p = j.pt(dockel(f"a:{pkg}/"))
        if p == "none":
            self.source = "home's app registry"
            key = j.ev(f"importShim('./state.ts').then(m=>m.apps.value.find(a=>a.key.startsWith('a:{pkg}/'))?.key||'none')")
            if not str(key).startswith(f"a:{pkg}/"):
                j.fail(f"{name} not found in home's apps ({key})")
                return False
            r = j.ev(f"importShim('./state.ts').then(m=>m.launch('{key}',{{fullScreen:false}})).then(()=>'ok',e=>'ERR '+e)")
            if r != "ok":
                j.fail(f"{name} launch failed ({r})")
                return False
            j.note(f"{name} is not in the dock; launched from home's app registry without changing the dock")
            return True
        self.source = "dock"
        return self.dock_tap(f"a:{pkg}/", name)

    def calc_tap(self):
        return self.dock_tap(f"a:{CALC}/", "Calculator")


class Part2(Parts):

    def bounds(self):
        return self.j.tbounds(self.ct)

    def settled_bounds(self, timeout=4, ok=lambda b: True):
        return self.j.stable(self.bounds, timeout, ok=ok)[1]

    def open(self):
        j = self.j
        with j.phase("open", 40):
            if not self.calculator_open():
                return False
            ok, wid = j.until(lambda: j.win(CALC, "id"), lambda v: v not in (None, "none", "") and not str(v).startswith("ERR"), 10)
            self.ct = wid if ok else None
            b = self.settled_bounds(5, ok=lambda b: b is not None) if self.ct else None
            j.step("calculator", f"Calculator opened from {self.source}")
            if j.check(self.ct and floating(b, j.W), f"Calculator floats ({self.ct}, {b})", f"no floating Calculator ({self.ct}, {b})"):
                return True
        return False

    def otherat(self, x, y):
        return self.j.ev(f"(()=>{{const d=devicePixelRatio,e=document.elementFromPoint({x}/d,{y}/d)?.closest('.webwindow[data-wwid]'),"
                         f"i=e?.getAttribute('data-wwid');return i&&i!=='{str(self.ct).lstrip('w')}'?'w'+i:'none'}})()")

    def drag(self):
        j = self.j
        with j.phase("drag", 40):
            b0 = self.settled_bounds()
            bp = j.barpt(self.ct)
            if not bp:
                return j.fail("no title bar on Calculator's window")
            dock = j.pt(dockel(f"a:{CALC}/"))
            dx, dy = drag_way(b0, dock[1] if isinstance(dock, tuple) else None, j.W, j.dp(120), j.dp(60))
            x, y = bp
            # The drop clear of the user's own windows: on another window's title bar the drag is a tab drop (WT1).
            for sx, sy in ((1, 1), (1, -1), (-1, 1), (-1, -1)):
                if self.otherat(x + dx * sx, y + dy * sy) == "none":
                    dx, dy = dx * sx, dy * sy
                    break
            else:
                j.note(f"every drop spot {dx},{dy} around the bar is over another window")
            if not j.mdown(x, y, "Calculator's title bar"):
                return
            j.mpath(x, y, x + dx, y + dy, 6, up=True)
            b1 = self.settled_bounds(4, ok=lambda b: b != b0)
            j.step("dragged", f"Calculator dragged by its title bar ({dx},{dy} px)")
            j.check(moved_with_finger(b0, b1, dx, dy), f"it moved with the finger: {b0} -> {b1}", f"dragged {dx},{dy}: {b0} -> {b1}")

    def resize(self):
        j = self.j
        with j.phase("resize", 50):
            g = j.wwpt(self.ct, ".ww-grip-se") if str(self.ct).startswith("w") else None
            if not g:
                return j.fail("no grip on Calculator's window")
            x, y = g
            j.note(f"grip hit test at {x},{y}: " + str(j.ev(
                f"(()=>{{const d=devicePixelRatio,e=document.elementFromPoint({x}/d,{y}/d);return e?e.tagName.toLowerCase()+'.'+"
                "String(e.className).trim().split(/ +/).join('.'):'none'})()")) + " (want div.ww-edge...: else the touch goes to the app)")
            b0 = self.settled_bounds()
            if not b0:
                return j.fail("Calculator's window isn't on screen before the resize")
            w0, widths = b0[2] - b0[0], []
            if not j.mdown(x, y, "Calculator's grip"):
                return
            for i in range(1, 5):
                j.mmove(x + j.dp(40) * i, y + j.dp(30) * i)
                prev = widths[-1] if widths else w0
                # The frame for this move: the width changed from the last frame and held (or held unchanged 1.5 s).
                _, b = j.stable(self.bounds, 2, 0.15, ok=lambda b: b is not None and b[2] - b[0] != prev)
                wi = (b[2] - b[0]) if b else None
                widths.append(wi)
                j.step(f"resize-{i}", f"resizing by the grip, finger still down: frame {i} of 4 (window {wi} px wide)")
                j.note(f"mid-drag frame {i}: {wi} px wide (started {w0})")
            j.mup(x + j.dp(160), y + j.dp(120))
            b1 = self.settled_bounds(4, ok=lambda b: b is not None and b[2] - b[0] > w0)
            w1 = (b1[2] - b1[0]) if b1 else None
            j.step("resized", "the grip let go: Calculator's new size")
            j.check(w1 is not None and w1 > w0, f"resized: {w0} -> {w1} px wide", f"the grip didn't resize it ({w0} -> {w1})")
            grow, mono = live_resize(w0, widths)
            j.check(grow >= 2 and mono, f"live: it grew while the finger moved ({grow} of 4 frames bigger)",
                    f"not live: {grow} of 4 mid-drag frames bigger (monotonic={mono}, widths {widths})")

    def state(self):
        return (self.j.win(CALC, "minimised"), self.j.tvis(self.ct))

    def minimise(self):
        j = self.j
        with j.phase("minimise", 45):
            b0 = self.settled_bounds()
            if self.calc_tap():
                _, s = j.until(self.state, lambda s: s == ("true", False), 6)
                j.step("minimised", "a dock tap on Calculator (in front): minimised")
                j.check(s == ("true", False), "minimised into the dock", f"after the dock tap: minimised, visible = {s}")
            if self.calc_tap():
                _, s = j.until(lambda: self.state() + (self.bounds(),), lambda s: s == ("false", True, b0), 6)
                j.step("restored", "another dock tap: Calculator restored")
                j.check(s == ("false", True, b0), f"restored where it was ({b0})", f"restored: minimised, visible, at = {s} (was {b0})")

    def pages(self, pg0):
        j = self.j
        with j.phase("pages", 45):
            d = j.W * 35 // 100
            b0 = self.settled_bounds()
            p = j.freept(b0, -1, d)
            if not p:
                return j.notjudged("a check limit", "no empty spot beside the window to swipe from (the journey's windows cover it)")
            to, room = swipe_room(p[0], d, j.W, -1)
            if room < j.dp(100):
                return j.notjudged("a check limit", f"the swipe beside the window had only {room} px of room (want at least {j.dp(100)})")
            if room < d * 2 // 3:
                j.note(f"a short swipe beside the window: {room} px of room (of {d}), a flick")
            if not j.swipe(p[0], p[1], to, p[1], 250, "beside the window to the next page"):
                return
            _, s = j.until(lambda: (j.hpage(), j.tvis(self.ct)), lambda s: s == (pg0 + 1, False), 5)
            j.step("page2", "a swipe beside the window: the next page (the window stays on its own page)")
            j.check(s == (pg0 + 1, False), f"page {pg0 + 2} shows, Calculator hidden with its page",
                    f"after the swipe: page, Calculator visible = {s} (from page {pg0})")
            p = j.freept(None, 1, d)
            if not p:
                return j.notjudged("a check limit", "no empty spot on the next page to swipe back from")
            to, _ = swipe_room(p[0], d, j.W, 1)
            if not j.swipe(p[0], p[1], to, p[1], 250, "back to the window's page"):
                return
            want = (pg0, True, b0)
            _, s = j.until(lambda: (j.hpage(), j.tvis(self.ct), self.bounds()), lambda s: s == want, 5)
            j.step("page1", "swiped back: the window's page, the window as it was")
            j.check(s == want, f"back on page {pg0 + 1}, Calculator shown at {b0}", f"back: page, visible, at = {s} (want {want})")

    def edge(self, to_x, slug, what, want):
        j = self.j
        bp = j.barpt(self.ct)
        if not bp:
            j.fail("no title bar to drag")
            return False
        if not j.mdown(bp[0], bp[1], "Calculator's title bar"):
            return False
        j.mpath(bp[0], bp[1], to_x, bp[1], 8, up=True)
        _, s = j.until(lambda: (j.hpage(), j.tvis(self.ct)), lambda s: s == (want, True), 6)
        j.step(slug, what)
        return j.check(s == (want, True), f"home and the window on page {want + 1} together",
                       f"dropped at the edge: home page, Calculator visible = {s} (want page {want})")

    def edges(self, pg0):
        j = self.j
        with j.phase("edges", 50):
            # The screen's last pixel (a finger slid off it pins there; webwindows.tsx EC1 CARRY_PX).
            if self.edge(j.W - 1, "to-page2", "Calculator dragged onto the screen's right edge: it and home go to the next page", pg0 + 1):
                self.edge(1, "to-page1", "and onto the left edge: back to the first page", pg0)

    def recents(self):
        j = self.j
        with j.phase("recents", 45):
            b0 = self.settled_bounds()
            ctask = j.wwhost(self.ct, "task") if str(self.ct).startswith("w") else self.ct
            card = f"document.querySelector('.recents.open .task[data-task=\"{ctask}\"] .task-shot')"
            j.p.shell("input keyevent KEYCODE_APP_SWITCH")
            _, p = j.stable(lambda: j.pt(card), 5, ok=lambda v: isinstance(v, tuple))
            j.step("recents", "the switcher (recents) over the window")
            if not isinstance(p, tuple):
                j.fail(f"the switcher shows no card for Calculator ({p})")
                j.back()
                return
            j.pass_("Calculator's card in the switcher")
            if not j.tap(p[0], p[1], "Calculator's card"):
                return
            gh = "document.querySelector('.recents-expand,.recents.open')?'ghost':'clean'"
            want = (True, b0, "clean")
            _, s = j.until(lambda: (j.tvis(self.ct), self.bounds(), j.ev(gh)), lambda s: s == want, 6)
            j.step("reopened", "Calculator reopened from its card")
            j.check(s[:2] == want[:2], f"back where it was ({b0})", f"reopened: visible, at = {s[:2]} (was {b0})")
            j.check(s[2] == "clean", "no switcher layer or grown card left behind", "the switcher's layer / grown card stays behind the window")

    def shade(self):
        j = self.j
        with j.phase("shade", 45):
            S, X = j.H // 100, j.W * 8 // 10
            q = lambda: j.ev(QJS, "shade")  # noqa: E731
            if not j.mdown(X, 8, "the status bar (the shade)"):
                return
            j.mpath(X, 8, X, 8 + 40 * S, 14, up=True, hold=0)
            _, qv = j.until(q, lambda v: v is not None and v > 0.5, 5)
            j.step("shade", "the shade pulled down over the window")
            j.check(qv is not None and qv > 0.5, f"the shade is open (q {qv}) over Calculator", f"the shade didn't open over the window (q {qv})")
            e = j.ev(EDGE_JS, "shade")
            if not isinstance(e, (int, float)) or e <= 10 * S:
                e = j.H // 2
            if j.mdown(j.W // 2, e - 6 * S, "the shade's lower edge"):
                j.mpath(j.W // 2, e - 6 * S, j.W // 2, e - 26 * S, 10, up=True, hold=0)
            shut, qv = j.until(q, lambda v: v is not None and v < 0.05, 4)
            if not shut:
                j.back()
                shut, qv = j.until(q, lambda v: v is not None and v < 0.05, 4)
                j.note("pushed up it stayed; Back closed it")
            _, vis = j.until(lambda: j.tvis(self.ct), lambda v: v, 3)
            j.step("shade-closed", "the shade pushed away: the window again")
            j.check(shut and vis, "the shade is shut, Calculator still there", f"after closing the shade: q {qv}, Calculator visible={vis}")

    def close(self):
        with self.j.phase("close", 30):
            self.closebar(self.ct, "Calculator", "closed")

    def run(self):
        if not self.open():
            return
        self.drag()
        self.resize()
        self.minimise()
        pg0 = self.j.hpage()  # the window's page: pages and edges come back to it
        if pg0 is None:
            self.j.notjudged("no answer from the page", "home's page unread - pages and edges not run")
        else:
            self.pages(pg0)
            self.edges(pg0)
        self.recents()
        self.shade()
        self.close()


class Part1(Parts):
    def chrome(self):
        """Chrome from the drawer: its A-Z cell (the letter bar's C first when it's off the list's view)."""
        j = self.j
        ch, windowed = None, True
        with j.phase("chrome", 70):
            if not self.open_drawer():
                j.step("drawer", "a swipe up from empty space: the drawer")
                return j.fail("a swipe up from empty space didn't open the drawer")
            j.step("drawer", "the drawer, pulled up from home")
            j.pass_("the drawer opened")
            cel = f"document.querySelector('.drawer .drawer-list .grid.az .app[data-key^=\"a:{CHROME}/\"]')"
            inlist = ("(()=>{const e=" + cel + ",l=document.querySelector('.drawer .drawer-list');if(!e||!l)return 'none';"
                      "const r=e.getBoundingClientRect(),q=l.getBoundingClientRect();return r.top>=q.top&&r.bottom<=q.bottom&&r.bottom<=innerHeight})()")
            if j.ev(inlist) is not True:
                p = j.pt("[...document.querySelectorAll('.drawer .letter-bar span')].find(s=>s.textContent==='C')")
                if isinstance(p, tuple):
                    j.tap(p[0], p[1], "the letter bar's C")
                else:
                    j.note(f"no letter bar C ({p})")
            # The cell in the list's view and still (the letter's scroll landed): the spot the tap reads. The emulator's
            # page answers CDP reads in seconds (emu 1209-0751: only 2 reads fit in 4 s, the second the cell, never twice).
            hit, p = j.stable(lambda: j.pt(cel) if j.ev(inlist) is True else "off", 10 if j.emu else 4,
                              ok=lambda v: isinstance(v, tuple))
            if not hit:
                j.fail(f"Chrome's drawer cell isn't on screen ({p})")
                return j.back()
            j.step("drawer-chrome", "Chrome's cell in the drawer's A-Z list")
            # dfa974e2 (the user 11-30: "Apps tapped in the drawer open as a small window, not full screen"): a drawer
            # tap opens an app with no web window FULL SCREEN; one with a window comes back in it (mig13: "window
            # None" judged the old rule, then home stayed hidden under Chrome and Kate/Calculator/Dolphin cascaded).
            had = j.win(CHROME, "id")
            windowed = isinstance(had, str) and had.startswith("w")
            if not j.tap(p[0], p[1], "Chrome in the drawer"):
                return
            if windowed:
                ch = j.waitwin(CHROME, 8)
                self.floats(ch, "Chrome", "the drawer", "chrome", f"Chrome back in its window ({had}) from the drawer")
            else:
                front, f = j.until(self.p.front, lambda v: str(v).startswith(CHROME + "/"), 8)
                ww = j.win(CHROME, "id")
                j.step("chrome", "Chrome opened from the drawer: full screen")
                j.check(front and not str(ww).startswith("w"), "Chrome opened full screen (in front, no web window)",
                        f"Chrome from the drawer isn't full screen: in front {f!r}, web window {ww}")
            shut, _ = j.until(j.isopen, lambda v: v is False, 3)
            if not shut:
                j.fail("the drawer is still up behind Chrome")
        if ch:
            with j.phase("chrome-away", 30):
                self.put_away(CHROME, f"a:{CHROME}/", "Chrome", "chrome-away")
        elif not windowed:
            self.home_again("Chrome")

    def home_again(self, name):
        """Home over a full-screen app (the Home key): Kate's search and the dock taps after it need home's page."""
        j = self.j
        with j.phase("home-again", 20):
            self.p.shell("input keyevent 3")
            j.hemit("system.home")
            up, v = j.until(lambda: j.ev("document.visibilityState"), lambda s: s == "visible", 6)
            j.step("home-again", f"Home pressed over full-screen {name}: home again")
            j.check(up, "home is on screen again", f"home isn't on screen after Home over {name} ({v})")

    def kate(self):
        """Kate from search: the field focused before anything is typed (never into a terminal)."""
        j = self.j
        kt = None
        with j.phase("kate", 80):
            f = j.searchpt()
            if not isinstance(f, tuple):
                return j.fail(f"no search on home - neither a bar nor the dock's search button ({f})")
            if not j.tap(f[0], f[1], "home's search (the bar, or the dock's search button)"):
                return
            ok, _ = j.until(lambda: j.searched() == "yes" and j.homefocused(), lambda v: v, 4)
            if not ok:
                j.step("search", "home's search tapped")
                j.fail(f"home's search didn't take the focus - nothing typed (field focused: {j.searched()}, keyboard {j.ime()})")
                return j.back()
            if j.a["android_only"]:
                # The tap -> focus is judged on every lane; only Kate itself needs the Linux session.
                j.step("search", "home's search tapped: focused")
                j.pass_("home's search took the focus")
                j.note("Kate from search skipped: --android-only (no Linux session on this lane)")
                j.back()  # the keyboard down, then the launcher shut with its query cleared (the drawer stage after)
                j.ev('importShim("./state.ts").then(m=>(m.closeDrawer(true),"cleared"))')
                return
            j.inj("input text kate")
            hit, p = j.stable(lambda: j.searchresult("l:org.kde.kate"), 5, ok=lambda v: isinstance(v, tuple))
            j.step("search-kate", '"kate" typed into home\'s search: the results')
            if not hit:
                j.fail(f"no Kate in the search results ({p})")
                j.back()
                return j.back()
            j.pass_("Kate in the search results")
            j.ev(TAPTRACE_ON)
            if not j.tap(p[0], p[1], "Kate in the results"):
                return
            kt = j.waitwin("l:org.kde.kate", 30)
            if not kt:
                # Round 304 (12-12): the tap took the focus to Kate's row (search blur to=button.scr-row) and the
                # keyboard went down, but no launch followed (no closeDrawer/launch in logcat); the same flow launches
                # on the emulator. What the page got for the tap says whether its click ever reached the row.
                j.note(f"the page's input events for the tap: {j.ev(TAPTRACE_READ)}")
            self.floats(kt, "Kate", "search", "kate", "Kate opened from search")
            # 1a988bd5 (the user 12-09): a launch keeps the search KEEP_SEARCH_MS (60 s), reopened selected - "kate" stays.
            q = j.ev('importShim("./state.ts").then(m=>m.query.value)')
            j.check(q == "kate", "the search text is kept after the launch", f"after Kate's launch the search is {q!r}, not the kept 'kate'")
            # Then cleared, so the stages after this start from an empty launcher (its A-Z/sections, not "kate"'s results).
            j.ev('importShim("./state.ts").then(m=>(m.closeDrawer(true),"cleared"))')
        if kt:
            with j.phase("kate-away", 30):
                self.put_away("l:org.kde.kate", "l:org.kde.kate", "Kate", "kate-away")

    def calculator(self):
        j = self.j
        ct = None
        with j.phase("calculator", 40):
            if self.calculator_open():
                ct = j.waitwin(CALC, 8)
                self.floats(ct, "Calculator", self.source, "calculator", f"Calculator opened from {self.source}")
        if ct:
            with j.phase("calculator-away", 30):
                self.put_away(CALC, f"a:{CALC}/", "Calculator", "calculator-away")

    def dolphin(self):
        j = self.j
        if j.a["android_only"]:
            j.step("dolphin", "Dolphin from the dock, and an image opened from it (Gwenview) - needs the Linux session")
            return j.note("skipped: --android-only (no Linux session on this lane)")
        dt = None
        with j.phase("dolphin", 50):
            if self.dock_tap("l:org.kde.dolphin", "Dolphin"):
                dt = j.waitwin("l:org.kde.dolphin", 30)
                self.floats(dt, "Dolphin", "the dock", "dolphin", "Dolphin opened from the dock")
        if not dt:
            return
        with j.phase("image", 60):
            j.c.log(f"open {IMG} via kioclient exec (Dolphin's open)")
            j.us(f"setsid -f kioclient exec {IMG} >/tmp/e2e-kio.log 2>&1 </dev/null")
            gt = j.waitwin("l:org.kde.gwenview", 25)
            if not self.floats(gt, "Gwenview", "Dolphin's image", "image", "an image opened from Dolphin: the image viewer (Gwenview)"):
                j.note("kioclient: " + j.us("tail -2 /tmp/e2e-kio.log").replace("\n", " "))
            if gt:
                self.closebar(gt, "Gwenview", "image-closed")
        with j.phase("dolphin-close", 30):
            self.closebar(dt, "Dolphin", "dolphin-closed")

    def run(self):
        self.chrome()
        self.kate()
        self.calculator()
        self.dolphin()


class Part3(Parts):
    def ui(self):
        """Chrome's view tree (uiautomator, one call) -> (hash, its nodes, its scrollable web views). The hash is of
        Chrome's nodes alone (mig13: the whole dump's hash also moved with home's clock/fps text); with no Chrome node
        in the dump, of the whole dump as before (nodes 0)."""
        out = self.p.shell(
            "f=/data/local/tmp/e2e-ui.xml; uiautomator dump $f >/dev/null 2>&1; "
            f"c=$(grep -o '<node [^>]*package=\"{CHROME}\"[^>]*' $f); "
            "n=$(printf '%s' \"$c\" | grep -c .); "
            "s=$(printf '%s' \"$c\" | grep -c 'class=\"android.webkit.WebView\".*scrollable=\"true\"'); "
            "if [ \"$n\" -gt 0 ]; then h=$(printf '%s' \"$c\" | md5sum); else h=$(md5sum < $f); fi; "
            "rm -f $f; echo ${h%% *} $n $s").out.split()
        return (out[0][:12], int(out[1]), int(out[2])) if len(out) == 3 and out[1].isdigit() and out[2].isdigit() else (None, 0, 0)

    def scroll(self):
        """Scrolling inside a window: Chrome's page, down and up (the touches the app's, not home's)."""
        j = self.j
        ch = None
        with j.phase("scroll", 90):
            if not self.app_open(CHROME, "Chrome"):
                return
            ch = j.waitwin(CHROME, 8)
            b = self.settled(ch) if ch else None
            j.step("chrome", f"Chrome opened from {self.source}")
            # Its scroll steps need a floating window's frame (round 263 part 3: an unset bound ended the shell part).
            if j.check(ch and floating(b, j.W), f"Chrome floats ({ch}, {b})", f"no floating Chrome ({ch}, {b})"):
                x, y1, y2 = (b[0] + b[2]) // 2, b[1] + (b[3] - b[1]) * 80 // 100, b[1] + (b[3] - b[1]) * 35 // 100
                u0, pg = self.ui(), j.hpage()
                if u0[1] and not u0[2]:
                    # mig13: the user's tab was a download URL (android.pow/apk/...): a blank page, nothing to scroll
                    # - the touch reached Chrome (display 55, down/up logged) and the page had nowhere to go.
                    j.step("scrolled-down", "a swipe up inside Chrome: its page scrolled down")
                    j.notjudged("a check limit", f"Chrome's tab has nothing to scroll (no scrollable web view in its "
                                f"{u0[1]} nodes) - the user's tab is kept, never navigated")
                elif j.swipe(x, y1, x, y2, 400, "up inside Chrome's page (scroll down)"):
                    _, u1 = j.until(self.ui, lambda u: moved(u, u0), 6, 0.5)
                    _, hs = j.until(lambda: (j.hpage(), j.isopen()), lambda v: v == (pg, False), 2)
                    j.step("scrolled-down", "a swipe up inside Chrome: its page scrolled down")
                    j.check(moved(u1, u0), "Chrome's content moved", "Chrome's content didn't move (its view tree is the same)")
                    j.check(hs == (pg, False), f"home didn't take it (page {pg}, drawer shut)", f"home took the swipe: page, drawer open = {hs}")
                    if j.swipe(x, y2, x, y1, 400, "down inside Chrome's page (scroll up)"):
                        _, u2 = j.until(self.ui, lambda u: moved(u, u1), 6, 0.5)
                        j.step("scrolled-up", "a swipe down inside Chrome: back up")
                        j.check(moved(u2, u1), "Chrome's content moved back", "Chrome's content didn't move back")
        # Put away, not closed by its bar: the drawer's stages below pull on home, and a Chrome left up took both pulls.
        if ch:
            with j.phase("chrome-away", 30):
                self.put_away(CHROME, f"a:{CHROME}/", "Chrome", "chrome-away")

    def home_rest(self):
        """Back until the drawer is shut and the search unfocused: the state the next stage starts from."""
        j = self.j
        for _ in range(3):
            if j.until(lambda: (j.isopen(), j.searched()), lambda v: v == (False, "no"), 1.5)[0]:
                return True
            j.back()
        return j.until(lambda: (j.isopen(), j.searched()), lambda v: v == (False, "no"), 2)[0]

    def drawer(self):
        """The drawer's two stages (pullup-stage2.sh's moves): a plain swipe = the drawer, no keyboard; pulled
        further and held = the search with the keyboard."""
        j = self.j
        with j.phase("stage1", 40):
            self.open_drawer()
            _, s = j.until(lambda: (j.isopen(), j.searched(), j.ime()), stage1_ok, 4)
            j.step("drawer", "stage 1: a plain swipe up - the drawer, no keyboard")
            if not j.check(stage1_ok(s), "the drawer is up, the search isn't focused, no keyboard",
                           f"stage 1: drawer open, search focused, keyboard = {s} (windows on screen: {j.winrects()})"):
                j.note("focus: " + j.p.shell("dumpsys window | grep -m1 mCurrentFocus").out.strip())
        with j.phase("stage2", 45):
            if not self.home_rest():
                j.note("the drawer / search didn't go down after Back - stage 2 starts from there")
            # A spot that is always free (footpt.js: a gap in the dock's / bottom bar's row, right half).
            p = j.ev(FOOTPT)
            p = tuple(int(n) for n in p.split()) if isinstance(p, str) and len(p.split()) == 2 else None
            if not p:
                j.step("search", "stage 2: the long pull")
                return j.notjudged("a check limit", "no empty spot to start the long pull from")
            x, y0 = p
            ys, ye = pull_path(x, y0, j.H)
            j.c.log(f"long pull from {x},{y0} up 48 %")
            if not j.inj(f"input motionevent DOWN {x} {y0}; input motionevent MOVE {x} {ys}", x, y0, "empty space (the long pull)"):
                return
            j.mpath(x, ys, x, ye, 8, up=True)
            _, s = j.until(lambda: (j.searched(), j.ime()), stage2_ok, 5)
            j.step("search", "stage 2: pulled further up - the search, with the keyboard")
            j.check(stage2_ok(s), "the search is focused and the keyboard is up", f"stage 2: search focused, keyboard = {s}")
            self.home_rest()

    def edit(self):
        """Edit mode: a hold on empty space, Back leaves it - the layout untouched."""
        j = self.j
        with j.phase("edit", 40):
            p = j.freept(None, 0, 0)
            if not p:
                j.step("edit", "a hold on empty space: edit mode")
                return j.notjudged("a check limit", "no empty spot on home to hold (the journey's windows cover it)")
            if not j.press(p[0], p[1], 900, "empty space (edit mode)"):
                return
            on, _ = j.until(j.isediting, lambda v: v is True, 4)
            j.step("edit", "a hold on empty space: edit mode")
            j.check(on, "edit mode is on", "a hold on empty space didn't enter edit mode")
            j.back()
            _, s = j.until(lambda: (j.isediting(), j.layout()), lambda v: v == (False, j.lay0), 4)
            j.step("edit-left", "Back: edit mode left")
            j.check(s == (False, j.lay0), "edit mode is off, the layout as it was",
                    f"after Back: editing, layout = {s} (was {j.lay0})")

    def run(self):
        self.scroll()
        self.drawer()
        self.edit()


def main():
    j = Journey("desktop", sys.argv[1:])
    if j.last == 1:
        j.last = 3  # a part given without --of: the round's 3 (e2e-desktop.sh's old default)
    part = {1: Part1, 2: Part2, 3: Part3}.get(j.part)
    if not part:
        j.c.env(f"no part {j.part} (1-3)")
    j.setup(linux=LINUX if j.part == 1 and not j.a["android_only"] else ())
    # An empty launcher to start from: a plain close keeps the search KEEP_SEARCH_MS (1a988bd5), and a kept one opens the
    # drawer on its results - part 1's Chrome A-Z cell and part 3's drawer would be missing.
    j.ev('importShim("./state.ts").then(m=>(m.closeDrawer(true),"cleared"))')
    j.step("start", f"the unfolded home, page 1 (the journey found home on page index {j.page0}; -1 = PowOS AI's)")
    j.note(f"found home on page index {j.page0}, {j.W}x{j.H}; the journey runs from page 1 and goes back there at the end")
    part(j).run()
    j.finish()


if __name__ == "__main__":
    main()
