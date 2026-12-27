package dev.omalauncher.system

import org.junit.Assert.assertEquals
import org.junit.Test

/** Where the user is, for the session's sleep: away only with home in front and no Linux window on top there. */
class RunningAppsUserTest {
    @Test
    fun awayOnlyOnHomeWithoutALinuxWindowOnTop() {
        assertEquals("away", RunningApps.userState(home = true, linux = false))
        assertEquals("here", RunningApps.userState(home = true, linux = true))
        // A Linux app in its own task, or the screen off: home says nothing about them.
        assertEquals("here", RunningApps.userState(home = false, linux = false))
        assertEquals("here", RunningApps.userState(home = false, linux = true))
    }
}
