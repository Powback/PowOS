package dev.omalauncher.shell

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * FF1 (board a-tap-forwarded-to-a-window-arrives-as-a-long-press, part 2): a tap on an Android window's body moves the
 * top focus to its display first; its DOWN is injected only after that (bounded), so the app has window focus when the
 * tap focuses its field.
 */
class WebWindowsFocusFirstTest {
    private class Clock {
        var t = 0L
        val log = mutableListOf<String>()
    }

    @Test
    fun theDownWaitsForTheMoveThenSettles() {
        val c = Clock()
        val waited = FocusFirst.await({ c.t >= 20 }, { c.t }, { c.t += it; c.log += "sleep $it" })
        assertTrue("focus moved at 20 ms, then the settle", waited >= 20 + FocusFirst.SETTLE_MS)
        assertTrue("never past the bound", waited <= FocusFirst.BOUND_MS)
    }

    @Test
    fun aMoveThatNeverComesHoldsTheTapNoLongerThanTheBound() {
        val c = Clock()
        val waited = FocusFirst.await({ false }, { c.t }, { c.t += it })
        assertEquals(-1L, waited)
        assertTrue(c.t <= FocusFirst.BOUND_MS + FocusFirst.STEP_MS)
    }

    @Test
    fun theSettleNeverCrossesTheBound() {
        val c = Clock()
        val waited = FocusFirst.await({ c.t >= 140 }, { c.t }, { c.t += it })
        assertTrue(waited in 140..FocusFirst.BOUND_MS)
    }

    @Test
    fun theLine() = assertEquals("focus 19 42", FocusFirst.line(19, 42))

    /** The ordering stays wired: the focus line is queued on the input thread before the DOWN's touch line, and the
     *  helper runs it on its stdin thread (in order with the touches, not on its command queue). */
    @Test
    fun focusLineGoesAheadOfTheDown() {
        val k = "src/main/kotlin/dev/omalauncher/shell/"
        val ww = File(k + "WebWindows.kt").readText()
        val focus = ww.indexOf("if (act == MotionEvent.ACTION_DOWN) helper.focusFirst(w)")
        val touch = ww.indexOf("if (helper.touch(w, act, pts, eventAt))")
        assertTrue(focus in 0 until touch)
        assertTrue(ww.contains("input.post { if (!send(line)) WindowLog.w(TAG, \"input: '\$line' not sent\") }"))
        val host = File(k + "WebWindowsHost.kt").readText()
        assertTrue(host.contains("if (a[0] == \"touch\" || a[0] == \"key\" || a[0] == \"focus\") guarded(a)"))
        assertTrue(host.contains("\"focus\" -> Focus.first(a[1].toInt(), a[2].toInt())"))
    }
}
