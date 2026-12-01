package dev.omalauncher.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** The echo check's verdict (ui/VoiceEchoTest.kt, tools/phone/verify/voice-echo.sh), without a device. */
class VoiceEchoTestTest {
    private val reply = "Sure, I'll remind you tomorrow morning to call Mats about the server."

    @Test fun replyWordsHeardBackAreEcho() {
        assertTrue(VoiceEchoTest.echoed(reply, "remind you tomorrow"))
        assertTrue(VoiceEchoTest.verdict(reply, listOf("call Mats about the server"), 0).startsWith("ECHO"))
    }

    @Test fun otherWordsAreNotEcho() {
        assertFalse(VoiceEchoTest.echoed(reply, "what's the weather"))
        assertFalse(VoiceEchoTest.echoed(reply, "the a to"))
        assertEquals("CLEAN", VoiceEchoTest.verdict(reply, listOf("thanks, that's all"), 0))
    }

    @Test fun anInterruptIsEchoAndNoReplyIsSaid() {
        assertTrue(VoiceEchoTest.verdict(reply, emptyList(), 1).startsWith("ECHO (interrupted"))
        assertEquals("NO REPLY", VoiceEchoTest.verdict("", emptyList(), 0))
    }
}
