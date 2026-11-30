package dev.omalauncher.shell

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The fps meter's host-side frame source (HomeFrames: home's FrameMetrics instead of a page rAF loop, which made every
 * vsync of a page slide a main-thread frame - docs/research/swipe-jank.md).
 */
class FrameRateTest {
    private val ms = 1_000_000L

    @Test
    fun aSixtyHzSlideGivesSixtyFpsAndItsFrameTimes() {
        val r = FrameRate()
        var t = 10_000 * ms
        repeat(61) { r.add(t); t += 16_667_000L }
        val s = r.beat(t, 1L)!!
        assertEquals(60, s.getInt("fps"))
        assertEquals(60, s.getJSONArray("dts").length())
        assertEquals(16.7, s.getJSONArray("dts").getDouble(0), 0.05)
        assertFalse(r.idle)
        // The next beat carries only the frames since this one.
        r.add(t)
        assertEquals(1, r.beat(t + ms, 2L)!!.getJSONArray("dts").length())
    }

    @Test
    fun quietSaysIdleOnceThenNothing() {
        val r = FrameRate()
        r.add(1_000 * ms)
        r.add(1_008 * ms)
        assertFalse(r.beat(1_100 * ms, 1L)!!.has("idle"))
        val idle = r.beat(3_000 * ms, 2L)!!
        assertTrue(idle.getBoolean("idle"))
        assertNull(r.beat(3_500 * ms, 3L))
    }

    @Test
    fun theFirstFrameAfterAPauseIsNoFrameTime() {
        val r = FrameRate()
        r.add(1_000 * ms)
        r.beat(5_000 * ms, 1L) // idle
        assertFalse(r.add(5_000 * ms + 1))
        assertTrue(r.add(5_008 * ms + 1))
        val s = r.beat(5_100 * ms, 2L)!!
        assertEquals(1, s.getJSONArray("dts").length())
        assertEquals(8.0, s.getJSONArray("dts").getDouble(0), 0.05)
    }
}
