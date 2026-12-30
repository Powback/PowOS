package dev.omalauncher.shell

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * N3b (docs/WEB_WINDOWS.md "Native-glued windows", kwin 0063 mode 2 + 0064): a Linux web window's popup is a layer of
 * its own over home at its window's body + (x, y) x the body's scale, cut by the screen only (never the window), placed
 * in the same transaction as its window; its window's popup area goes to KWin only when it changed, throttled.
 */
class WebWindowPopupsTest {
    private val screen = 2268 to 2440

    @Test
    fun aMenuLongerThanItsWindowShowsWholeOnScreen() {
        // Steam's body at 400,300 x1.0; a 312x900 menu at 151,148 of a ~700 px tall window: past its bottom, all shown.
        val p = PopupPlace.of(WebWindowPopups.Origin(400f, 300f, 1f, true), PopupGeo(151, 148, 312, 900), screen)!!
        assertEquals(551f, p.x, 0f)
        assertEquals(448f, p.y, 0f)
        assertEquals(PopupBox(0, 0, 312, 900), p.crop)
        assertEquals(PopupBox(551, 448, 863, 1348), p.screen)
        assertTrue(p.screen.contains(600f, 1300f))
        assertFalse(p.screen.contains(600f, 1350f))
    }

    @Test
    fun theScreenCutsItTheWindowNever() {
        // Scaled 0.5 (a zoomed-out page), near the bottom right: cut at the screen's edges, in the layer's own px.
        val p = PopupPlace.of(WebWindowPopups.Origin(2000f, 2200f, 0.5f, true), PopupGeo(100, 200, 600, 800), screen)!!
        assertEquals(2050f, p.x, 0f)
        assertEquals(2300f, p.y, 0f)
        assertEquals(PopupBox(0, 0, 436, 280), p.crop)
        assertEquals(PopupBox(2050, 2300, 2268, 2440), p.screen)
        // Left of the screen: its left part cut.
        val q = PopupPlace.of(WebWindowPopups.Origin(-100f, 0f, 1f, true), PopupGeo(0, 0, 300, 300), screen)!!
        assertEquals(PopupBox(100, 0, 300, 300), q.crop)
        assertEquals(PopupBox(0, 0, 200, 300), q.screen)
    }

    @Test
    fun aHiddenWindowsPopupsHide() {
        assertNull(PopupPlace.of(WebWindowPopups.Origin(0f, 0f, 1f, false), PopupGeo(0, 0, 10, 10), screen))
        val off = PopupPlace.of(WebWindowPopups.Origin(5000f, 0f, 1f, true), PopupGeo(0, 0, 10, 10), screen)!!
        assertTrue(off.crop.isEmpty())
    }

    @Test
    fun thePopupAreaIsTheScreenInTaskPx() {
        assertEquals(PopupBox(-400, -300, 1868, 2140), PopupPlace.area(WebWindowPopups.Origin(400f, 300f, 1f, true), screen))
        assertEquals(PopupBox(-800, -600, 3736, 4280), PopupPlace.area(WebWindowPopups.Origin(400f, 300f, 0.5f, true), screen))
    }

    @Test
    fun popupAreasGoWhenChangedAtMostEveryGap() {
        val a = PopupAreas(null)
        val sent = ArrayList<PopupBox>()
        val send = { _: Int, b: PopupBox -> sent.add(b); Unit }
        a.offer(7, PopupBox(0, 0, 10, 10), 1_000, send)
        a.offer(7, PopupBox(0, 0, 10, 10), 1_010, send) // unchanged: nothing
        a.offer(7, PopupBox(1, 0, 11, 10), 1_020, send) // a slide's frame: held
        a.offer(7, PopupBox(2, 0, 12, 10), 1_030, send)
        assertEquals(1, sent.size)
        a.flush(7, 1_100, send) // the trailing one: the newest
        assertEquals(listOf(PopupBox(0, 0, 10, 10), PopupBox(2, 0, 12, 10)), sent)
        a.offer(7, PopupBox(3, 0, 13, 10), 1_250, send)
        assertEquals(3, sent.size)
    }

    @Test
    fun popupsRideTheirWindowsTransactionAndTouches() {
        val src = File("src/main/kotlin/dev/omalauncher/shell/WebWindows.kt").readText()
        val place = src.substringAfter("private fun place(").substringBefore("\n    }\n")
        assertTrue("place() moves its popups in the window's own transaction", place.contains("popups.place(t, it.kwin"))
        assertTrue(src.contains("popups.reattach(re)"))
        val touch = src.substringAfter("private fun onTouch(").substringBefore("\n    }\n")
        assertTrue("a DOWN on a popup is its window's before anything else", touch.indexOf("popupGesture(ev)") in 0 until touch.indexOf("fullEdgeAt(ev)"))
        val layers = File("src/main/kotlin/dev/omalauncher/shell/WebWindowPopups.kt").readText()
        assertTrue("over home's buffer and a full-screen window", layers.contains("const val LAYER = (1 shl 20) + 1"))
        assertTrue(src.contains("const val FULL_LAYER = 1 shl 20"))
    }

    @Test
    fun heldPopupsHideUnderTheSwitcherAndClose() {
        // §3.2: below every PowOS surface. Held (the switcher up), a placed popup hides; released, it shows again.
        val p = PopupPlace.of(WebWindowPopups.Origin(400f, 300f, 1f, true), PopupGeo(151, 148, 312, 900), screen)
        assertTrue(PopupPlace.visible(false, p))
        assertFalse(PopupPlace.visible(true, p))
        assertFalse(PopupPlace.visible(false, null))
        val src = File("src/main/kotlin/dev/omalauncher/shell/WebWindows.kt").readText()
        val shown = src.substringAfter("private fun rootShown(").substringBefore("\n    }\n")
        assertTrue("the windows' hide holds their popups in the same transaction", shown.contains("popups.hold(t, WebWindowPopups.HOLD_SWITCHER, !(on && over))"))
        assertTrue("and closes them (focus left)", shown.contains("dismissPopups(k)"))
        val layers = File("src/main/kotlin/dev/omalauncher/shell/WebWindowPopups.kt").readText()
        assertTrue(layers.contains("l.shown = PopupPlace.visible(held, p)"))
    }

    @Test
    fun aPageOverlayHoldsAndDismissesPopupsAsTheSwitcherDoes() {
        // N3d: two holders (switcher, page overlay); the popups show again only when the last lets go.
        val h = PopupHolds()
        assertTrue("the first holder hides them", h.set(WebWindowPopups.HOLD_PAGE, true))
        assertTrue(h.held)
        assertFalse("a second holder changes nothing (no second dismiss)", h.set(WebWindowPopups.HOLD_SWITCHER, true))
        assertFalse("the overlay closing under the switcher keeps them hidden", h.set(WebWindowPopups.HOLD_PAGE, false))
        assertTrue(h.held)
        assertFalse("a repeated release is nothing", h.set(WebWindowPopups.HOLD_PAGE, false))
        assertTrue("the last holder out shows them", h.set(WebWindowPopups.HOLD_SWITCHER, false))
        assertFalse(h.held)
        // The host side of "w.o": the port routes it, the windows hold + dismiss on the main thread, a reload releases.
        val native = File("src/main/kotlin/dev/omalauncher/shell/ShellNative.kt").readText()
        assertTrue(native.contains("\"w.o\" -> windowOverlay?.invoke(rest)"))
        assertTrue(File("src/main/kotlin/dev/omalauncher/shell/ShellHost.kt").readText().contains("native.windowOverlay = bridge::webWindowOverlay"))
        val src = File("src/main/kotlin/dev/omalauncher/shell/WebWindows.kt").readText()
        val cmd = src.substringAfter("fun overlayCommand(").substringBefore("\n    }\n")
        assertTrue(cmd.contains("popups.hold(t, WebWindowPopups.HOLD_PAGE, on)"))
        assertTrue(cmd.contains("dismissPopups(k)"))
        assertTrue("a reloaded page's overlay is gone", src.substringAfter("fun pageStarted(").substringBefore("\n    }\n").contains("overlayCommand(\"0\")"))
    }

    @Test
    fun aTapOnAPopupReachesItsAppFromItsDown() {
        // 12-30 (emulator): the DOWN on a menu went to linuxClaim before onTouch kept the gesture: "nothing sent", and
        // no menu item, submenu or combo box row of any Linux app could be tapped.
        val src = File("src/main/kotlin/dev/omalauncher/shell/WebWindows.kt").readText()
        val down = src.substringAfter("private fun popupDown(").substringBefore("\n    }\n")
        assertTrue("the DOWN itself is sent", down.contains("linuxInput(win, ev)"))
        assertFalse("not the page's late claim", down.contains("linuxClaim(win)\n"))
    }

    @Test
    fun theTapThatClosesAMenuClicksNothingAndASwipeGoesOn() {
        val up = android.view.MotionEvent.ACTION_UP
        val move = android.view.MotionEvent.ACTION_MOVE
        val t = DismissTap(20f)
        assertFalse("no popup was open", t.swallows(up, 5f, 5f))
        t.began(100f, 100f)
        assertFalse(t.swallows(move, 105f, 100f))
        assertTrue("its UP is no click", t.swallows(up, 106f, 100f))
        assertFalse("once", t.swallows(up, 106f, 100f))
        t.began(100f, 100f)
        assertFalse(t.swallows(move, 160f, 100f))
        assertFalse("a swipe that comes back is still a swipe", t.swallows(up, 100f, 100f))
    }

    @Test
    fun popupsCloseWhenTheirWindowLeavesTheScreen() {
        val src = File("src/main/kotlin/dev/omalauncher/shell/WebWindowPopups.kt").readText()
        val place = src.substringAfter("    fun place(").substringBefore("\n    }\n")
        assertTrue("shown before, its window not shown now", place.contains("o?.shown != true && layers.values.any { it.shown && it.parent == parent }"))
        assertTrue(place.contains("if (open) left(parent)"))
    }
}
