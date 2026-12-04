package dev.omalauncher.ui

import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.ByteBuffer
import java.nio.ByteOrder

/** VoiceAgent's /ws protocol as the one voice client speaks it (VoiceSession.kt), without a server. */
class VoiceSessionTest {
    private fun wav(
        rate: Int,
        pcm: ByteArray,
    ): ByteArray {
        val b = ByteBuffer.allocate(44 + pcm.size).order(ByteOrder.LITTLE_ENDIAN)
        b.put("RIFF".toByteArray()).putInt(36 + pcm.size).put("WAVE".toByteArray())
        b.put("fmt ".toByteArray()).putInt(16).putShort(1).putShort(1).putInt(rate).putInt(rate * 2).putShort(2).putShort(16)
        b.put("data".toByteArray()).putInt(pcm.size).put(pcm)
        return b.array()
    }

    @Test fun aStopWaitsForTheReplyAndItsToolsOnly() {
        // Thinking or speaking, or a phone tool unanswered: the reply is under way and a stop lets it finish.
        assertTrue(VoiceProtocol.replyUnderway("processing", 0))
        assertTrue(VoiceProtocol.replyUnderway("speaking", 0))
        assertTrue(VoiceProtocol.replyUnderway("listening", 1))
        // Listening again (after playback_complete), idle, asleep or not started: nothing to wait for.
        for (p in listOf("listening", "idle", "sleeping", "")) assertFalse(p, VoiceProtocol.replyUnderway(p, 0))
    }

        @Test fun windTestPassesOnlyWhenTheReplyAndItsToolsOutlivedTheStop() {
        val w = WindSeen()
        assertTrue(w.verdict(null).startsWith("NO TURN"))
        assertFalse(w.state("listening"))
        assertTrue(w.state("processing")) // the stop
        assertFalse(w.state("processing"))
        w.tool("started")
        assertTrue(w.verdict(null).startsWith("FAIL")) // the tool unanswered
        w.tool("completed")
        assertTrue(w.verdict(null).startsWith("FAIL")) // nothing spoken
        w.state("speaking")
        assertTrue(w.verdict(null).startsWith("FAIL")) // ended before listening again
        w.state("listening")
        assertTrue(w.verdict(null).startsWith("PASS"))
        assertTrue(w.verdict("voice: connection closed").startsWith("FAIL"))
    }

    @Test fun dictationStartsBareAsTheKeyboardDoes() {
        val dictate = JSONObject(VoiceProtocol.start(VoiceProtocol.Mode.DICTATE, VoiceSettings(endOfSpeech = "short", speed = 1.5f)))
        assertEquals(setOf("type", "mode"), dictate.keys().asSequence().toSet())
        assertEquals("start", dictate.getString("type"))
        assertEquals("transcription_only", dictate.getString("mode"))
    }

    @Test fun conversationStartCarriesTheSettingsAndLeavesUnsetOnesToTheServer() {
        val c = JSONObject(VoiceProtocol.start(VoiceProtocol.Mode.CONVERSE, VoiceSettings(provider = "vllm", voice = "bf_emma", speed = 1.1f, backchannel = false, endOfSpeech = "short")))
        assertEquals("full", c.getString("mode"))
        assertEquals("vllm", c.getString("provider"))
        assertEquals("bf_emma", c.getString("voice"))
        assertFalse(c.has("model"))
        assertEquals(1.1, c.getDouble("speed"), 0.0)
        assertEquals("short", c.getString("end_of_speech"))
        assertFalse(c.getBoolean("backchannel"))
        assertTrue(c.getBoolean("barge_in"))
        assertFalse(c.has("vad_silence_ms"))
    }

    @Test fun settingsFromThePage() {
        val s = VoiceSettings.from(JSONObject("""{"provider":"litellm","model":"general","speed":9,"bargeIn":false,"endOfSpeech":"long"}"""))
        assertEquals("litellm", s.provider)
        assertEquals(2f, s.speed)
        assertFalse(s.bargeIn)
        assertTrue(s.backchannel)
        assertEquals("long", s.endOfSpeech)
        assertEquals(VoiceSettings(), VoiceSettings.from(null))
        assertEquals(VoiceProtocol.Mode.CONVERSE, VoiceProtocol.Mode.of("converse"))
        assertEquals(VoiceProtocol.Mode.DICTATE, VoiceProtocol.Mode.of("x"))
    }

    @Test fun wakeWordAndLanguageOnAConversationsStart() {
        val c = JSONObject(VoiceProtocol.start(VoiceProtocol.Mode.CONVERSE, VoiceSettings(wakeWord = true, language = "no")))
        assertTrue(c.getBoolean("wake_word"))
        assertEquals("no", c.getString("language"))
        val unset = JSONObject(VoiceProtocol.start(VoiceProtocol.Mode.CONVERSE, VoiceSettings()))
        assertFalse(unset.has("wake_word"))
        assertFalse(unset.has("language"))
        assertEquals("adaptive", VoiceSettings.from(JSONObject("""{"endOfSpeech":"x"}""")).endOfSpeech)
    }

    @Test fun storedSettingsPickTheSurfacesBrainAndThePageWins() {
        val stored = JSONObject("""{"voice":"af_heart","speed":1.5,"wakeWord":false,"brains":{"voice":{"provider":"litellm","model":"general"},"keyboard":{"provider":"vllm","model":""}}}""")
        val talk = VoiceSettings.from(VoiceSettings.merged(stored, "voice", null))
        assertEquals("litellm", talk.provider)
        assertEquals("general", talk.model)
        assertEquals("af_heart", talk.voice)
        assertEquals(1.5f, talk.speed)
        assertEquals(null, talk.wakeWord) // the phone's own wake word (wake/), never the server's
        assertEquals("vllm", VoiceSettings.from(VoiceSettings.merged(stored, "keyboard", null)).provider)
        assertEquals("bf_emma", VoiceSettings.from(VoiceSettings.merged(stored, "voice", JSONObject("""{"voice":"bf_emma"}"""))).voice)
        assertEquals(VoiceSettings(), VoiceSettings.from(VoiceSettings.merged(null, "voice", null)))
    }

    @Test fun parsesEveryServerMessage() {
        assertEquals(VoiceProtocol.Msg.Transcript("Hi there.", true), VoiceProtocol.parse("""{"type":"transcript","text":" Hi there.","final":true}"""))
        assertEquals(VoiceProtocol.Msg.Token("Hel"), VoiceProtocol.parse("""{"type":"llm_token","token":"Hel"}"""))
        assertEquals(VoiceProtocol.Msg.State("speaking"), VoiceProtocol.parse("""{"type":"state","phase":"speaking","is_sleeping":false}"""))
        assertEquals(VoiceProtocol.Msg.Interrupt, VoiceProtocol.parse("""{"type":"interrupt"}"""))
        assertEquals(VoiceProtocol.Msg.ToolUse("search", "start"), VoiceProtocol.parse("""{"type":"tool_use","tool":"search","event":"start"}"""))
        assertEquals(VoiceProtocol.Msg.Dock(0.3f), VoiceProtocol.parse("""{"type":"dock","volume":0.3}"""))
        assertEquals(VoiceProtocol.Msg.Dock(1f), VoiceProtocol.parse("""{"type":"undock"}"""))
        assertEquals(VoiceProtocol.Msg.Error("tts_error", "boom"), VoiceProtocol.parse("""{"type":"error","code":"tts_error","message":"boom"}"""))
        assertEquals(VoiceProtocol.Msg.Error("x", "boom"), VoiceProtocol.parse("""{"type":"error","code":"x","message":"boom"}"""))
        assertEquals(VoiceProtocol.Msg.Error("bad_setting", "bad_setting"), VoiceProtocol.parse("""{"type":"error","code":"bad_setting"}"""))
        assertEquals(VoiceProtocol.Msg.Transcript("All the GPUs.", false), VoiceProtocol.parse("""{"type":"transcript","text":"All the GPUs.","final":false}"""))
        val st = VoiceProtocol.parse("""{"type":"settings","speed":1.25,"voice":"bf_emma"}""") as VoiceProtocol.Msg.Settings
        assertEquals(1.25, st.json.getDouble("speed"), 0.0)
        assertFalse(st.json.has("type"))
        assertEquals(VoiceProtocol.Msg.Other, VoiceProtocol.parse("""{"type":"config_sync"}"""))
        assertEquals(VoiceProtocol.Msg.Other, VoiceProtocol.parse("not json"))
        val bc = VoiceProtocol.parse("""{"type":"backchannel","text":"mhm","audio":"AQID"}""") as VoiceProtocol.Msg.Backchannel
        assertEquals("mhm", bc.text)
        assertArrayEquals(byteArrayOf(1, 2, 3), bc.wav)
    }

    @Test fun wavGivesItsPcmAndRate() {
        val pcm = ByteArray(480) { it.toByte() }
        val p = VoiceProtocol.wav(wav(24_000, pcm))!!
        assertEquals(24_000, p.rate)
        assertArrayEquals(pcm, p.data)
        assertNull(VoiceProtocol.wav(byteArrayOf(1, 2, 3)))
    }

    @Test fun wavWithAnUnknownDataLengthRunsToTheEnd() {
        val w = wav(16_000, ByteArray(64) { 7 })
        ByteBuffer.wrap(w).order(ByteOrder.LITTLE_ENDIAN).putInt(40, -1)
        assertEquals(64, VoiceProtocol.wav(w)!!.data.size)
    }
}
