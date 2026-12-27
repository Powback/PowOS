package dev.omalauncher.shell

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The verify pill's glass only over home's own page: any blur region makes SurfaceFlinger GPU-compose every layer
 * under it each frame (11-05 Broforce soak: every HWC layer CLIENT, the pill the only blur owner).
 */
class VerifyPillGlassTest {
    @Test
    fun glassOverHomeOnly() {
        assertTrue(VerifyRun.glassOver(homeInFront = true, webGame = null))
    }

    @Test
    fun noGlassOverAnAndroidWindowActivity() {
        // A Linux game full screen in PowosWindowActivity: home isn't in front.
        assertFalse(VerifyRun.glassOver(homeInFront = false, webGame = null))
    }

    @Test
    fun noGlassOverAWebWindowGame() {
        assertFalse(VerifyRun.glassOver(homeInFront = true, webGame = "broforce"))
    }

    @Test
    fun noGlassWhileAWebWindowIsUp() {
        // A window check (ww-resize) measures SF's composition: the pill's blur would make it all CLIENT.
        assertFalse(VerifyRun.glassOver(homeInFront = true, webGame = null, webWindow = true))
    }

    @Test
    fun noGlassWhileACheckRuns() {
        // A running check measures (glass-cost, swipe-trace): the pill's blur made every SF frame CLIENT (11-30).
        assertFalse(VerifyRun.glassOver(homeInFront = true, webGame = null, checkRunning = true))
    }

    @Test
    fun `the running time changes once a minute`() {
        assertEquals("<1 min", VerifyRun.elapsed(0))
        assertEquals("<1 min", VerifyRun.elapsed(59))
        assertEquals("1 min", VerifyRun.elapsed(60))
        assertEquals("6 min", VerifyRun.elapsed(419))
    }
}
