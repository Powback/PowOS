package andro.marchy

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Board keyboard-doesn-t-open-for-text-fields-in-wine-li: a touch on a Linux window lends the view focus to home's
 * WebView while the keyboard stays up for the window - its letters then went to the page. SystemIME takes the focus
 * back (reclaimFocus) only while the keyboard is still the window's.
 */
class SystemIMEFocusTest {
    @Test
    fun aTouchOnTheWindowLendsTheFocusAndTheWindowTakesItBack() {
        // The hidden input in use, the WebView (no text field of the page) focused: lent, take it back.
        assertTrue(SystemIME.focusLent(true, false, false))
    }

    @Test
    fun homesOwnFieldKeepsTheKeyboard() {
        // The launcher's search focused: the keyboard is the page's now.
        assertFalse(SystemIME.focusLent(true, false, true))
    }

    @Test
    fun thePageMayNotTakeTheFocusWhileAWindowTypes() {
        assertTrue(SystemIME.keepsFocus(true, true, false))
        assertFalse(SystemIME.keepsFocus(true, true, true)) // the user pressed home: its field may have the keyboard
        assertFalse(SystemIME.keepsFocus(false, true, false)) // no window types
        assertFalse(SystemIME.keepsFocus(true, false, false)) // nothing of ours to keep
    }

    @Test
    fun nothingToTakeBackWhenFocusedOrReleased() {
        assertFalse(SystemIME.focusLent(true, true, false)) // still focused here
        assertFalse(SystemIME.focusLent(false, false, false)) // keyboard put down: the input let go
    }
}
