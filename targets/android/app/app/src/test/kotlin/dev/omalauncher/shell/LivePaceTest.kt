package dev.omalauncher.shell

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class LivePaceTest {
    @Test fun theNextSizeWaitsForTheAppsDrawAndIsTheNewest() {
        val p = LivePace()
        assertEquals(900 to 1000, p.want(900, 1000, 0))
        assertNull(p.want(890, 1000, 40))
        assertNull(p.want(880, 1000, 80))
        assertNull(p.drew(1135, 1000, 90)) // still the old size
        assertEquals(880 to 1000, p.drew(1000, 900, 110)) // Android 16 tells height first
        assertNull(p.drew(1000, 900, 115)) // its second frame at the old size
        assertNull(p.drew(1000, 880, 200)) // nothing newer
        assertEquals(870 to 1000, p.want(870, 1000, 210)) // ready: at once
    }

    @Test fun anAppThatNeverDrawsAtTheSizeStillGetsTheNext() {
        val p = LivePace()
        p.want(900, 1000, 0)
        assertNull(p.want(890, 1000, 100))
        assertNull(p.ready(LivePace.LATE_MS - 1))
        assertEquals(890 to 1000, p.ready(LivePace.LATE_MS))
        assertNull(p.ready(LivePace.LATE_MS + 1))
    }

    @Test fun aSizeWantedWhileNoneMayGoIsKept() {
        val p = LivePace()
        assertNull(p.want(900, 1000, 0, may = false))
        assertNull(p.want(890, 1000, 10, may = false))
        assertEquals(890 to 1000, p.ready(60))
    }
}
