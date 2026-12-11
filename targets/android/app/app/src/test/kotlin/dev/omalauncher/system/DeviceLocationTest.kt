package dev.omalauncher.system

import dev.omalauncher.system.DeviceLocation.Basis
import dev.omalauncher.system.DeviceLocation.Fix
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Where the weather is asked for (a typed city, the phone's location, the IP) and the location kept for cold starts. */
class DeviceLocationTest {
    private val now = 1_800_000_000_000L
    private val madrid = Fix(40.4168, -3.7038, 2000.0, now - 60_000)

    @Test fun cityThenLocationThenIp() {
        assertEquals(DeviceLocation.Place("Z%C3%BCrich", Basis.CITY), DeviceLocation.place("Z%C3%BCrich", madrid))
        assertEquals(DeviceLocation.Place("40.42,-3.70", Basis.DEVICE), DeviceLocation.place("", madrid))
        assertEquals(DeviceLocation.Place("", Basis.NETWORK), DeviceLocation.place("", null))
    }

    @Test fun queryIsTwoDecimalsWhateverTheLocale() {
        val before = java.util.Locale.getDefault()
        try {
            // A comma-decimal locale must not turn "40.42,-3.70" into "40,42,-3,70".
            java.util.Locale.setDefault(java.util.Locale.GERMANY)
            assertEquals("40.42,-3.70", DeviceLocation.query(madrid))
            assertEquals("-33.87,151.21", DeviceLocation.query(Fix(-33.8688, 151.2093, null, now)))
            assertEquals("", DeviceLocation.query(null))
        } finally {
            java.util.Locale.setDefault(before)
        }
    }

    @Test fun cacheRoundTripsAndRejectsJunk() {
        assertEquals(madrid, DeviceLocation.fromJson(DeviceLocation.toJson(madrid)))
        val noAccuracy = madrid.copy(accuracy = null)
        assertEquals(noAccuracy, DeviceLocation.fromJson(DeviceLocation.toJson(noAccuracy)))
        assertNull(DeviceLocation.fromJson(null))
        assertNull(DeviceLocation.fromJson("not json"))
        assertNull(DeviceLocation.fromJson("""{"lat": 91, "lon": 0, "at": 1}"""))
        assertNull(DeviceLocation.fromJson("""{"lat": 1}"""))
    }

    @Test fun theNewerFixWinsAndOldOnesAreAskedAgain() {
        val older = madrid.copy(lat = 47.37, lon = 8.54, at = now - 3_600_000)
        assertEquals(madrid, DeviceLocation.newer(older, madrid))
        assertEquals(madrid, DeviceLocation.newer(madrid, older))
        assertEquals(madrid, DeviceLocation.newer(null, madrid))
        assertNull(DeviceLocation.newer(null, null))
        assertTrue(DeviceLocation.stale(null, now))
        assertFalse(DeviceLocation.stale(madrid, now))
        assertTrue(DeviceLocation.stale(older, now))
    }
}
