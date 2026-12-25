package dev.omalauncher.shell

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class DisplayBoostTest {
    @Test fun dragIsSaidOnceThenRenewedAndEndsOnce() {
        val l = DisplayBoost.Lease()
        assertNull("no drag, nothing to say", l.step(false, 1))
        assertEquals("1", l.step(true, 10))
        assertNull(l.step(true, 18))
        assertEquals("1", l.step(true, 10 + DisplayBoost.RENEW_MS))
        assertEquals("0", l.step(false, 1100))
        assertNull(l.step(false, 1108))
        assertEquals("the next drag at once, however soon", "1", l.step(true, 1116))
    }

    @Test fun holderOutlastsARenewal() {
        val sh = java.io.File("src/main/assets/display-boost.sh").readText()
        val lease = Regex("DISPLAY_BOOST_LEASE_S:-(\\d+)").find(sh)!!.groupValues[1].toLong()
        assertTrue(lease * 1000 >= 2 * DisplayBoost.RENEW_MS)
    }
}
