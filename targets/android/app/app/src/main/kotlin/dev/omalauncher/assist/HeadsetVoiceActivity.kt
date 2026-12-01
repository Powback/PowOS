package dev.omalauncher.assist

import android.app.Activity
import android.content.ComponentName
import android.content.Context
import android.content.pm.PackageManager
import android.os.Bundle
import android.util.Log
import android.widget.Toast
import org.json.JSONObject

/**
 * A headset's button (docs/VOICE.md "Wake word and headsets"): a long press on AirPods / Galaxy Buds / any headset reaches
 * Android as one of three intents - Bluetooth HFP's voice recognition (AT+BVRA: ACTION_VOICE_COMMAND), the media
 * button's long press (MediaSessionService: ACTION_VOICE_SEARCH_HANDS_FREE locked or screen off, ACTION_WEB_SEARCH
 * otherwise) - and this invisible activity takes each to PowOS's assistant session, as the side button does
 * ([PowosVoiceInteractionService.show]): the page's summoning starts a converse (assistvoice.tsx), its audio on the
 * headset (ui/HeadsetRoute.kt). Settings > voice's "headset button starts PowOS" off: the component is disabled
 * ([apply]), so Android hands the press to whichever other app takes it.
 */
class HeadsetVoiceActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val action = intent?.action.orEmpty()
        val on = enabled(voiceJson(this))
        val shown = on && PowosVoiceInteractionService.show(headset = true)
        Log.i("speech", "headset button: $action -> ${if (!on) "off in Settings > voice" else if (shown) "assistant session" else "PowOS is not the assistant"}")
        if (on && !shown) Toast.makeText(this, "Make PowOS the digital assistant app to talk from your headset", Toast.LENGTH_LONG).show()
        finish()
    }

    companion object {
        private fun voiceJson(c: Context): JSONObject? = runCatching { JSONObject(java.io.File(c.filesDir, "shell-data/voice.json").readText()) }.getOrNull()

        /** "headset button starts PowOS" (voice.json headsetButton), on unless turned off. */
        fun enabled(voice: JSONObject?): Boolean = voice?.optBoolean("headsetButton", true) ?: true

        /** Settings > voice written (ShellBridge store.set "voice"): the headset intents are taken or let go to match. */
        fun apply(
            c: Context,
            voice: JSONObject?,
        ) {
            val state = if (enabled(voice)) PackageManager.COMPONENT_ENABLED_STATE_DEFAULT else PackageManager.COMPONENT_ENABLED_STATE_DISABLED
            val cn = ComponentName(c, HeadsetVoiceActivity::class.java)
            runCatching {
                if (c.packageManager.getComponentEnabledSetting(cn) != state) c.packageManager.setComponentEnabledSetting(cn, state, PackageManager.DONT_KILL_APP)
            }.onFailure { Log.w("speech", "headset button: ${it.message}") }
        }
    }
}
