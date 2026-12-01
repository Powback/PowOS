package dev.omalauncher.wake

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.abs

/**
 * The wake word's pure parts. The frontend against pymicro-features (the features microWakeWord's models were trained on):
 * src/test/resources/wake/hey-jarvis.wav (macOS `say` "hey jarvis", 0.3 s of silence each side) and the uint16
 * features pymicro-features 2.x makes of it (hey-jarvis.features.txt, one 10 ms step per line). The models score that
 * reference 255/255 on "hey jarvis" and 0 on other speech (docs/VOICE.md).
 */
class WakeWordTest {
    private fun pcm(): ShortArray {
        val b = javaClass.getResource("/wake/hey-jarvis.wav")!!.readBytes()
        val data = ByteBuffer.wrap(b, 44, b.size - 44).order(ByteOrder.LITTLE_ENDIAN).asShortBuffer()
        return ShortArray(data.remaining()).also { data.get(it) }
    }

    @Test fun frontendMatchesTfliteMicros() {
        val want = javaClass.getResource("/wake/hey-jarvis.features.txt")!!.readText().trim().lines().map { l -> l.split(" ").map { it.toInt() } }
        val got = mutableListOf<IntArray>()
        val f = MicroFrontend()
        val a = pcm()
        var off = 0
        while (off + MicroFrontend.STEP <= a.size) {
            var used = 0
            while (used < MicroFrontend.STEP) used += f.process(a, off + used, MicroFrontend.STEP - used) { got += it }
            off += MicroFrontend.STEP
        }
        assertEquals(want.size, got.size)
        val diffs = want.indices.flatMap { r -> (0 until MicroFrontend.CHANNELS).map { abs(want[r][it] - got[r][it]) } }
        val mean = diffs.average()
        if (System.getenv("WAKE_DUMP") != null) got.forEach { println("ROW " + it.joinToString(" ")) }
        val exact = diffs.count { it == 0 } * 100 / diffs.size
        println("frontend vs pymicro-features: max ${diffs.max()}, mean $mean, exact $exact%")
        // 12-01: max 481, mean 1.57, 88% exact. The float FFT has no fixed-point rounding noise floor, so a near-silent
        // high channel (6-7.5 kHz) next to a loud one can read 0 where the C reads a little; fed to hey_jarvis (Mac,
        // ai-edge-litert) these features score 255 at the same steps as the reference's (rise 5/37/94/213 vs 6/43/94/219).
        // An exact kissfft fixed16 port would close it (docs/VOICE.md); this holds the picture, not the noise floor.
        assertTrue("mean |diff| $mean", mean < 2.0)
        assertTrue("exact $exact%", exact >= 85)
    }

    @Test fun sqrtRoundsLikeTheC() {
        assertEquals(0L, sqrt64(0))
        assertEquals(3L, sqrt64(9))
        assertEquals(4L, sqrt64(13)) // 3 rem 4 > 3: up
        assertEquals(3L, sqrt64(12)) // 3 rem 3: stays
        assertEquals(1L shl 20, sqrt64(1L shl 40))
    }

    @Test fun ringKeepsTheNewestHalfSecond() {
        val r = AudioRing(seconds = 0.01f) // 160 samples
        r.write(ShortArray(100) { 1 }, 100)
        r.write(ShortArray(100) { 2 }, 100)
        val last = r.last(5) // 80 samples
        val s = ByteBuffer.wrap(last).order(ByteOrder.LITTLE_ENDIAN).asShortBuffer()
        assertEquals(80, s.remaining())
        assertArrayEquals(ShortArray(80) { 2 }, ShortArray(80).also { s.get(it) })
        assertEquals(160 * 2, r.last(1000).size)
        r.clear()
        assertEquals(0, r.last(1000).size)
    }

    @Test fun scoreNeedsTheWholeWindowOverTheCutoffAfterWarmup() {
        val s = WakeScore(cutoff = 0.9f, window = 3, warmup = 2)
        assertFalse(s.add(1f))
        assertFalse(s.add(1f)) // warming up
        assertTrue(s.add(1f))
        assertFalse(s.add(0.5f)) // (1 + 1 + 0.5) / 3 under
        s.reset()
        assertFalse(s.add(1f))
    }
}
