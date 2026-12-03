package dev.omalauncher.shell

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * TT1 (board a-tap-forwarded-to-a-window-arrives-as-a-long-press): a quick tap forwarded to an Android window keeps its
 * real timing - the injected DOWN/UP carry the page's event times, not the time each line was handled.
 */
class WebWindowsTouchTimeTest {
    private val nowUp = 1_000_000L
    private val nowEpoch = 1_764_700_000_000L

    @Test
    fun aDelayedUpKeepsItsOwnTime() {
        // The tap: DOWN at epoch-2900, UP at epoch-2820 (80 ms later), both handled only "now" (2.8 s late).
        val down = TouchTime.uptimeOf((nowEpoch - 2900).toDouble(), nowUp, nowEpoch)
        val up = TouchTime.uptimeOf((nowEpoch - 2820).toDouble(), nowUp, nowEpoch)
        assertEquals(nowUp - 2900, down)
        assertEquals("the app sees an 80 ms tap, not a 2.8 s press", 80L, up - down)
    }

    @Test
    fun untrustedTimesFallBackToNow() {
        assertEquals(nowUp, TouchTime.uptimeOf(0.0, nowUp, nowEpoch))
        assertEquals(nowUp, TouchTime.uptimeOf(Double.NaN, nowUp, nowEpoch))
        assertEquals("stale beyond the dispatcher's limit", nowUp, TouchTime.uptimeOf((nowEpoch - 60_000).toDouble(), nowUp, nowEpoch))
        assertEquals("from the future", nowUp, TouchTime.uptimeOf((nowEpoch + 1_000).toDouble(), nowUp, nowEpoch))
        assertEquals("a few ms ahead (clock jitter) is now", nowUp, TouchTime.uptimeOf((nowEpoch + 10).toDouble(), nowUp, nowEpoch))
    }

    @Test
    fun eventsNeverGoBackInTime() {
        assertEquals(500L, TouchTime.ordered(400L, 500L, 0L))
        assertEquals(620L, TouchTime.ordered(600L, 500L, 620L))
        assertEquals(700L, TouchTime.ordered(700L, 500L, 620L))
    }

    @Test
    fun theLineCarriesBothTimesAndParsesBack() {
        val line = TouchTime.line(TouchTime.Parsed(15, 1, 997_100L, 997_180L, TouchTime.fingers(listOf(Triple(0, 561f, 1945f)))))
        assertEquals("touch 15 1 997100 @997180 0,561.0,1945.0", line)
        val p = TouchTime.parse(line.split(' '), nowUp)
        assertEquals(15, p.displayId)
        assertEquals(1, p.action)
        assertEquals(997_100L, p.downTime)
        assertEquals(997_180L, p.eventTime)
        assertEquals(listOf("0,561.0,1945.0"), p.fingers)
    }

    @Test
    fun olderLinesStillParse() {
        val multi = TouchTime.parse("touch 15 0 5 0,1.0,2.0 1,3.0,4.0".split(' '), nowUp)
        assertEquals(nowUp, multi.eventTime)
        assertEquals(listOf("0,1.0,2.0", "1,3.0,4.0"), multi.fingers)
        val bare = TouchTime.parse("touch 15 0 5 10.0 20.0".split(' '), nowUp)
        assertEquals(listOf("0,10.0,20.0"), bare.fingers)
    }

    /** The paths stay wired: the helper injects with the line's time, touches skip its command queue, the bridge skips main.post. */
    @Test
    fun wiredThrough() {
        val k = "src/main/kotlin/dev/omalauncher/shell/"
        val host = File(k + "WebWindowsHost.kt").readText()
        assertTrue(host.contains("downTime, t.eventTime, action"))
        assertTrue(host.contains("if (a[0] == \"touch\" || a[0] == \"key\" || a[0] == \"focus\") guarded(a)"))
        val ww = File(k + "WebWindows.kt").readText()
        assertTrue(ww.contains("TouchTime.line(TouchTime.Parsed(w.displayId, action, w.downAt, eventAt, TouchTime.fingers(pointers)))"))
        assertTrue(ww.contains("w.downAt = w.touchAt"))
        val bridge = File(k + "ShellBridge.kt").readText()
        assertTrue(bridge.contains("if (method == \"webwindows.input\" && android.os.Looper.myLooper() == android.os.Looper.getMainLooper()) return callNow("))
    }
}
