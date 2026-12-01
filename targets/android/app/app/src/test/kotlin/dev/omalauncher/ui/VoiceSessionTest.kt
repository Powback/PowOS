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

    @Test fun startCarriesTheModeAndEndOfSpeech() {
        val dictate = JSONObject(VoiceProtocol.start(VoiceProtocol.Mode.DICTATE, VoiceSettings()))
        assertEquals("transcription_only", dictate.getString("mode"))
        assertFalse(dictate.has("vad_silence_ms"))
        val converse = JSONObject(VoiceProtocol.start(VoiceProtocol.Mode.CONVERSE, VoiceSettings(endOfSpeech = "short")))
        assertEquals("full", converse.getString("mode"))
        assertEquals(250, converse.getInt("vad_silence_ms"))
    }

    @Test fun configCarriesTheSettingsAndLeavesUnsetOnesToTheServer() {
        val c = JSONObject(VoiceProtocol.config(VoiceSettings(provider = "vllm", voice = "bf_emma", backchannel = false, bargeIn = true)))
        assertEquals("config", c.getString("type"))
        assertEquals("vllm", c.getString("provider"))
        assertEquals("bf_emma", c.getString("voice"))
        assertFalse(c.has("model"))
        assertFalse(c.getBoolean("enable_backchannel"))
        assertTrue(c.getBoolean("enable_interruptions"))
    }

    @Test fun settingsFromThePage() {
        val s = VoiceSettings.from(JSONObject("""{"provider":"litellm","model":"general","speed":9,"bargeIn":false,"endOfSpeech":"long"}"""))
        assertEquals("litellm", s.provider)
        assertEquals(2f, s.speed)
        assertFalse(s.bargeIn)
        assertTrue(s.backchannel)
        assertEquals(700, s.vadSilenceMs)
        assertEquals(VoiceSettings(), VoiceSettings.from(null))
        assertEquals(VoiceProtocol.Mode.CONVERSE, VoiceProtocol.Mode.of("converse"))
        assertEquals(VoiceProtocol.Mode.DICTATE, VoiceProtocol.Mode.of("x"))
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
