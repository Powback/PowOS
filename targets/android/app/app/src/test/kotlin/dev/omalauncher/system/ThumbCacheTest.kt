package dev.omalauncher.system

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.file.Files

/** The switcher's last-good card pictures (11-01 18:27: "cache the last working screenshot of it"). */
class ThumbCacheTest {
    private fun frame(f: (Int) -> Int) = IntArray(64) { f(it) }

    @Test
    fun blackAndFlatFramesAreBlank() {
        assertTrue(ThumbCache.blank(frame { 0xff000000.toInt() }))
        assertTrue(ThumbCache.blank(frame { 0xff0c0c0c.toInt() or (it % 3) }))
        assertTrue(ThumbCache.blank(frame { 0xffffffff.toInt() }))
        assertTrue(ThumbCache.blank(IntArray(0)))
    }

    @Test
    fun aRealFrameIsNotBlank() {
        assertFalse(ThumbCache.blank(frame { if (it % 4 == 0) 0xffffffff.toInt() else 0xff202840.toInt() }))
    }

    /** 12-09 19:46: a dark console's text and a Wine dialog's labels were averaged away at 1/16 (45 px of 720). */
    @Test
    fun theBlankCheckKeepsEnoughOfThePictureForText() {
        assertEquals(4, ThumbCache.sampleFor(720))
        assertEquals(1, ThumbCache.sampleFor(200))
        assertEquals(1, ThumbCache.sampleFor(0))
        assertTrue(720 / ThumbCache.sampleFor(720) >= ThumbCache.CHECK_WIDTH)
        // A console: black with one line of light text is a real frame, not a black one.
        assertFalse(ThumbCache.blank(frame { if (it in 8..13) 0xffc0c0c0.toInt() else 0xff000000.toInt() }))
    }

    @Test
    fun aGoodLivePictureIsServedAndKeptABlankOneNeverReplacesIt() {
        val store = ThumbCache.Store(Files.createTempDirectory("thumbs").toFile())
        val good = byteArrayOf(1, 2, 3)
        assertNull(ThumbCache.choose("a:pkg/act", null, false, store))
        assertArrayEquals(good, ThumbCache.choose("a:pkg/act", good, false, store))
        // After a restart: no live picture - the cached one.
        assertArrayEquals(good, ThumbCache.choose("a:pkg/act", null, false, store))
        // A black capture: the cached one is served and stays.
        assertArrayEquals(good, ThumbCache.choose("a:pkg/act", byteArrayOf(9), true, store))
        assertArrayEquals(good, store.get("a:pkg/act"))
        // A newer good one replaces it.
        val newer = byteArrayOf(4, 5)
        assertArrayEquals(newer, ThumbCache.choose("a:pkg/act", newer, false, store))
        assertArrayEquals(newer, ThumbCache.choose("a:pkg/act", null, false, store))
    }

    @Test
    fun aBlankLivePictureWithNothingCachedIsNoPicture() {
        val store = ThumbCache.Store(Files.createTempDirectory("thumbs").toFile())
        assertNull(ThumbCache.choose("task-7", byteArrayOf(0), true, store))
    }

    /** 12-23: two short lines of text in a 1221x1262 window (Wine's console, its Activation dialog) are a picture. */
    @Test fun aFewWordsOnABigFlatWindowAreAPicture() {
        val big = { bg: Int, ink: Int -> IntArray(180 * 186) { if (it in 200..212) ink else bg } }
        assertFalse(ThumbCache.blank(big(0xff000000.toInt(), 0xff808080.toInt())))
        assertFalse(ThumbCache.blank(big(0xffd4d0c8.toInt(), 0xff606060.toInt())))
        // JPEG noise on one colour is still blank.
        assertTrue(ThumbCache.blank(big(0xffd4d0c8.toInt(), 0xffc8c4bc.toInt())))
    }
}
