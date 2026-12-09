package dev.omalauncher.shell

import dev.omalauncher.shell.PageWatchdog.Act
import dev.omalauncher.shell.PageWatchdog.State
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** PageWatchdog.decide: when a window over a silent page goes, and when (the lock face over a locked keyguard) it stays. */
class PageWatchdogTest {
    @Test
    fun aWindowThatMayGoGoesOnTheFirstMiss() {
        for (s in listOf(State.NO_ANSWER, State.NOT_RENDERED, State.CANT_ASK)) assertEquals(Act.CLOSE, PageWatchdog.decide(s, false, 1))
        assertEquals(Act.OK, PageWatchdog.decide(State.ALIVE, false, 0))
    }

    @Test
    fun aStarvedMainThreadIsNeverThePagesFault() {
        assertEquals(Act.WAIT, PageWatchdog.decide(State.STARVED, false, 0))
        assertEquals(Act.WAIT, PageWatchdog.decide(State.STARVED, true, 0))
    }

    @Test
    fun theLockFaceOverALockedKeyguardStaysForASlowPageAndReloadsIt() {
        // Emulator 12-09: one "no answer in 1500 ms" closed the face while the keyguard was locked.
        assertEquals(Act.WAIT, PageWatchdog.decide(State.NO_ANSWER, true, 1))
        assertEquals(Act.RECOVER, PageWatchdog.decide(State.NO_ANSWER, true, 2))
        assertEquals(Act.RECOVER, PageWatchdog.decide(State.NOT_RENDERED, true, 2))
        val acts = (1 until PageWatchdog.GIVE_UP_MISSES).map { PageWatchdog.decide(State.NO_ANSWER, true, it) }
        assertTrue("never closed before ${PageWatchdog.GIVE_UP_MISSES} misses: $acts", Act.CLOSE !in acts)
        assertTrue("reloaded on the way: $acts", Act.RECOVER in acts)
    }

    @Test
    fun aPageHungForGoodOrAnUnaskableWebViewStillLetsItGo() {
        // Else a PIN phone behind a face nobody can swipe is locked out; Android's keyguard is under it.
        assertEquals(Act.CLOSE, PageWatchdog.decide(State.NO_ANSWER, true, PageWatchdog.GIVE_UP_MISSES))
        assertEquals(Act.CLOSE, PageWatchdog.decide(State.CANT_ASK, true, 1))
    }
}
