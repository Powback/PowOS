package dev.omalauncher.shell

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** LockFace.isCovered: when a live face is started again on the screen off/on. */
class LockFaceCoveredTest {
    @Test fun theFaceOnTopAndNotFlaggedStaysAsItIs() = assertFalse(LockFace.isCovered(false, 12, 12))

    // Emulator 12-09: home started over the face, the face's onStop not yet run (busy main thread) - the system says.
    @Test fun homeOnTopCoversTheFaceBeforeItsOwnStopRan() = assertTrue(LockFace.isCovered(false, 12, 9))

    // Another app's task over it (the camera over the lock) isn't in our task list: the face's own flag says.
    @Test fun theFaceOwnFlagCountsWhenItsTaskLooksTop() = assertTrue(LockFace.isCovered(true, 12, 12))

    @Test fun anUnknownTopLeavesItToTheFlag() {
        assertFalse(LockFace.isCovered(false, 12, null))
        assertTrue(LockFace.isCovered(true, 12, null))
    }
}
