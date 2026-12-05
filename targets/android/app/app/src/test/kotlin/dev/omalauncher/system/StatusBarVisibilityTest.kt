package dev.omalauncher.system

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** The PowOS status bar follows the focused app's status bar (12-05: Jellyfin full screen kept the strip over the video). */
class StatusBarVisibilityTest {
    @Test
    fun hiddenWhileTheAppHidesTheStatusBar() {
        // The OnePlus Open, Jellyfin playing: statusBars frame 126 px, visible=false.
        assertFalse(StatusBarVisibility.shown(top = 126, visible = false, now = 10_000, revealUntil = 0))
    }

    @Test
    fun shownWithTheStatusBar() {
        assertTrue(StatusBarVisibility.shown(top = 126, visible = true, now = 10_000, revealUntil = 0))
    }

    @Test
    fun noStatusBarInsetKeepsTheStrip() {
        assertTrue(StatusBarVisibility.shown(top = 0, visible = false, now = 10_000, revealUntil = 0))
    }

    @Test
    fun aTopSwipeShowsItTransiently() {
        val until = 10_000 + StatusBarVisibility.REVEAL_MS
        assertTrue(StatusBarVisibility.shown(top = 126, visible = false, now = 10_500, revealUntil = until))
        assertFalse(StatusBarVisibility.shown(top = 126, visible = false, now = until, revealUntil = until))
    }

    @Test
    fun onlyADownwardDragReveals() {
        assertTrue(StatusBarVisibility.swipeReveals(dx = 3f, dy = 40f, slop = 20f))
        assertFalse(StatusBarVisibility.swipeReveals(dx = 60f, dy = 40f, slop = 20f))
        assertFalse(StatusBarVisibility.swipeReveals(dx = 0f, dy = 10f, slop = 20f))
        assertFalse(StatusBarVisibility.swipeReveals(dx = 0f, dy = -40f, slop = 20f))
    }
}
