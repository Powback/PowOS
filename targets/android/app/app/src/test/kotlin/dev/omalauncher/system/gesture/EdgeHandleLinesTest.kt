package dev.omalauncher.system.gesture

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** G3: no edge-handle line down the side of a full-screen app (a running game); shown everywhere else they're on. */
class EdgeHandleLinesTest {
    @Test
    fun hiddenOverAFullScreenApp() {
        assertFalse(handleLinesShown(true, SYSUI_STATE_NAV_BAR_HIDDEN))
        assertFalse("other flags with it too", handleLinesShown(true, SYSUI_STATE_NAV_BAR_HIDDEN or (1L shl 21)))
    }

    @Test
    fun shownOverNormalApps() {
        assertTrue(handleLinesShown(true, 0L))
        assertTrue("a shade flag alone doesn't hide them here", handleLinesShown(true, 1L shl 2))
    }

    @Test
    fun neverWhenNotWanted() {
        assertFalse(handleLinesShown(false, 0L))
    }
}
