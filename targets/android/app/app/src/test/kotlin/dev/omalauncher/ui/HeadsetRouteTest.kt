package dev.omalauncher.ui

import android.media.AudioDeviceInfo
import dev.omalauncher.assist.HeadsetVoiceActivity
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** A voice session's route (ui/HeadsetRoute.kt) and the headset settings, without a device. */
class HeadsetRouteTest {
    private val earpiece = HeadsetRoute.Device(1, AudioDeviceInfo.TYPE_BUILTIN_EARPIECE, "phone")
    private val speaker = HeadsetRoute.Device(2, AudioDeviceInfo.TYPE_BUILTIN_SPEAKER, "phone")
    private val sco = HeadsetRoute.Device(7, AudioDeviceInfo.TYPE_BLUETOOTH_SCO, "Galaxy Buds2")
    private val le = HeadsetRoute.Device(9, AudioDeviceInfo.TYPE_BLE_HEADSET, "Galaxy Buds2")

    @Test fun noHeadsetStaysOnThePhone() {
        assertNull(HeadsetRoute.choose(listOf(earpiece, speaker), useHeadset = true))
        assertEquals("phone", HeadsetRoute.label(null))
    }

    @Test fun classicHeadsetGoesOverSco() {
        assertEquals(sco, HeadsetRoute.choose(listOf(earpiece, speaker, sco), useHeadset = true))
        assertEquals("Galaxy Buds2 (sco)", HeadsetRoute.label(sco))
    }

    @Test fun leAudioWinsOverSco() {
        assertEquals(le, HeadsetRoute.choose(listOf(earpiece, sco, speaker, le), useHeadset = true))
        assertEquals("Galaxy Buds2 (le-audio)", HeadsetRoute.label(le))
    }

    @Test fun settingOffKeepsThePhoneEvenWithAHeadset() {
        assertNull(HeadsetRoute.choose(listOf(le, sco), useHeadset = false))
    }

    @Test fun onlyBluetoothTypesCountAsHeadsets() {
        assertTrue(HeadsetRoute.isHeadset(AudioDeviceInfo.TYPE_BLUETOOTH_SCO))
        assertTrue(HeadsetRoute.isHeadset(AudioDeviceInfo.TYPE_BLE_HEADSET))
        assertFalse(HeadsetRoute.isHeadset(AudioDeviceInfo.TYPE_BUILTIN_SPEAKER))
        assertFalse(HeadsetRoute.isHeadset(AudioDeviceInfo.TYPE_BLUETOOTH_A2DP))
    }

    @Test fun settingsDefaultOnAndReadFromVoiceJson() {
        assertTrue(VoiceSettings.from(JSONObject("{}")).headsetMic)
        assertFalse(VoiceSettings.from(JSONObject("""{"headsetMic":false}""")).headsetMic)
        assertTrue(HeadsetVoiceActivity.enabled(null))
        assertTrue(HeadsetVoiceActivity.enabled(JSONObject("{}")))
        assertFalse(HeadsetVoiceActivity.enabled(JSONObject("""{"headsetButton":false}""")))
    }

    @Test fun headsetSettingsNeverReachTheServer() {
        val c = JSONObject(VoiceProtocol.start(VoiceProtocol.Mode.CONVERSE, VoiceSettings(headsetMic = false)))
        assertFalse(c.has("headsetMic"))
        assertFalse(c.has("headset_mic"))
    }
}
