#!/usr/bin/env python3
"""e2e-desktop.py --round R --part 2 [--of 3] [--android-only] - the migrated parts of e2e-desktop.sh (its shim runs
this for them, the window lock taken; the other parts stay on the shell until they move), on lib/e2e.py + powcheck.
  part 2 windows: Calculator (dock if pinned, otherwise home's app registry) - dragged by its bar, resized by its grip
                  (4 frames mid-drag), minimised and restored from the dock, pages swiped beside it, moved to page 2
                  and back over the screen's edges, reopened from recents, the shade pulled over it and pushed away,
                  closed by its bar.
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


QJS = 'parseFloat(getComputedStyle(document.querySelector(".notif-panel")).getPropertyValue("--q"))||0'
EDGE_JS = 'Math.round(document.querySelector(".notif-panel").getBoundingClientRect().bottom*devicePixelRatio)'


class Part2:
    def __init__(self, j):
        self.j, self.p = j, j.p
        self.ct = None

    def bounds(self):
        return self.j.tbounds(self.ct)

    def settled_bounds(self, timeout=4, ok=lambda b: True):
        return self.j.stable(self.bounds, timeout, ok=ok)[1]

    def calculator_open(self):
        j = self.j
        if j.ev("document.visibilityState") != "visible":
            j.fail("no home to launch Calculator (home's page isn't visible)")
            return False
        p = j.pt(dockel(f"a:{CALC}/"))
        if p == "none":
            self.source = "home's app registry"
            key = j.ev(f"importShim('./state.ts').then(m=>m.apps.value.find(a=>a.key.startsWith('a:{CALC}/'))?.key||'none')")
            if not str(key).startswith(f"a:{CALC}/"):
                j.fail(f"Calculator not found in home's apps ({key})")
                return False
            r = j.ev(f"importShim('./state.ts').then(m=>m.launch('{key}')).then(()=>'ok',e=>'ERR '+e)")
            if r != "ok":
                j.fail(f"Calculator launch failed ({r})")
                return False
            j.note("Calculator is not dock-pinned; launched from home's app registry without changing the dock")
            return True
        self.source = "dock"
        return self.dock_tap()

    def dock_tap(self):
        j = self.j
        v = j.ev("document.visibilityState")
        if v != "visible":
            j.fail(f"no dock to tap for Calculator: home's page isn't on screen ({v})")
            return False
        p = j.pt(dockel(f"a:{CALC}/"))
        if not isinstance(p, tuple):
            j.fail(f"no dock cell for Calculator ({p})")
            return False
        return j.tap(p[0], p[1], "Calculator's dock cell")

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
            if self.dock_tap():
                _, s = j.until(self.state, lambda s: s == ("true", False), 6)
                j.step("minimised", "a dock tap on Calculator (in front): minimised")
                j.check(s == ("true", False), "minimised into the dock", f"after the dock tap: minimised, visible = {s}")
            if self.dock_tap():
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
        j = self.j
        with j.phase("close", 30):
            p = j.wwpt(self.ct, ".ww-close") if str(self.ct).startswith("w") else None
            if not p:
                return j.fail("Calculator has no title bar to close it by")
            if not j.tap(p[0], p[1], "Calculator's close button"):
                return
            gone, _ = j.until(lambda: j.wgone(self.ct), lambda v: v, 6)
            j.step("closed", "Calculator closed by its title bar's close button")
            j.check(gone, f"Calculator's window ({self.ct}) is gone", f"Calculator's window {self.ct} is still there after its close button")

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


def main():
    j = Journey("desktop", sys.argv[1:])
    if j.part != 2:
        j.c.env(f"e2e-desktop.py runs the migrated parts only (2); part {j.part} is e2e-desktop.sh's")
    j.setup()
    j.step("start", f"the unfolded home, page 1 (the journey found home on page index {j.page0}; -1 = PowOS AI's)")
    j.note(f"found home on page index {j.page0}, {j.W}x{j.H}; the journey runs from page 1 and goes back there at the end")
    Part2(j).run()
    j.finish()


if __name__ == "__main__":
    main()
