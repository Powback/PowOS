package dev.omalauncher.ui

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.media.MediaRecorder
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Log
import org.json.JSONObject

/**
 * Where a voice session's mic and reply go (docs/VOICE.md "Wake word and headsets"): a Bluetooth headset while one is
 * connected and Settings > voice's "use headset mic during a session" is on - LE Audio when the device offers it, else
 * SCO/HFP - otherwise the phone. Pure, so unit-tested (HeadsetRouteTest).
 */
internal object HeadsetRoute {
    /** A communication device as AudioManager lists it (AudioDeviceInfo's id, type, product name). */
    data class Device(
        val id: Int,
        val type: Int,
        val name: String,
    )

    /** Headset types, best first: LE Audio (one link for mic + speech, no HFP drop to 16 kHz), then classic SCO/HFP. */
    private val PREFERENCE = listOf(AudioDeviceInfo.TYPE_BLE_HEADSET, AudioDeviceInfo.TYPE_BLE_SPEAKER, AudioDeviceInfo.TYPE_BLUETOOTH_SCO)

    fun isHeadset(type: Int) = type in PREFERENCE

    /** The headset to route a session to, or null (the phone's own mic and speaker): off, or none connected. */
    fun choose(
        available: List<Device>,
        useHeadset: Boolean,
    ): Device? {
        if (!useHeadset) return null
        return PREFERENCE.firstNotNullOfOrNull { t -> available.firstOrNull { it.type == t } }
    }

    /** A route change's log reason: [d] refused, the loudspeaker taken, or just [why]. */
    fun why(
        why: String,
        d: Device?,
        ok: Boolean,
    ): String =
        when {
            d != null && !ok -> "$why, ${d.name} refused"
            d != null && !isHeadset(d.type) -> "$why, loudspeaker"
            else -> why
        }

    fun label(d: Device?): String = d?.let { "${it.name} (${if (it.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO) "sco" else "le-audio"})" } ?: "phone"

    /**
     * Where a conversation's reply plays: the headset ([choose]), else the phone's loudspeaker - never the earpiece
     * that MODE_IN_COMMUNICATION picks by default (the assistant overlay is talked to at arm's length). Null: neither
     * is listed (the platform's own default).
     */
    fun output(
        available: List<Device>,
        useHeadset: Boolean,
    ): Device? = choose(available, useHeadset) ?: available.firstOrNull { it.type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER }
}

/**
 * A conversation's audio as one voice call, so the platform's echo canceller hears the reply it has to remove
 * (user 12-01: "powos voice agent is missing the echo cancelling"): the phone in MODE_IN_COMMUNICATION for the
 * session, the mic recorded as VOICE_COMMUNICATION with AcousticEchoCanceler + NoiseSuppressor (+ AGC) on its session,
 * and the reply played as USAGE_VOICE_COMMUNICATION on that SAME audio session - the AEC's far-end reference. Before,
 * the reply was USAGE_ASSISTANT on a session of its own: no reference, and the agent barged in on its own voice.
 * Dictation keeps the voice-recognition source (no reply to cancel, and no call mode). Pure, so unit-tested.
 */
internal object VoiceAudio {
    data class Plan(
        /** MediaRecorder.AudioSource of the mic. */
        val source: Int,
        /** AcousticEchoCanceler / NoiseSuppressor / AutomaticGainControl on the mic's session. */
        val effects: Boolean,
        /** AudioManager mode held for the session, or null (left as it is). */
        val audioMode: Int?,
        /** The reply's AudioAttributes usage. */
        val replyUsage: Int,
    )

    fun plan(converse: Boolean): Plan =
        if (converse) {
            Plan(MediaRecorder.AudioSource.VOICE_COMMUNICATION, true, AudioManager.MODE_IN_COMMUNICATION, AudioAttributes.USAGE_VOICE_COMMUNICATION)
        } else {
            Plan(MediaRecorder.AudioSource.VOICE_RECOGNITION, false, null, AudioAttributes.USAGE_ASSISTANT)
        }

    /** The reply's track joins the mic's session once it is known (> 0); before it, a session of its own. */
    fun replySession(micSession: Int): Int = if (micSession > 0) micSession else AudioManager.AUDIO_SESSION_ID_GENERATE
}

/**
 * One session's route held for its length: the phone in [audioMode] (MODE_IN_COMMUNICATION for a conversation,
 * [VoiceAudio]; the previous mode back at [release]), and setCommunicationDevice to [HeadsetRoute.output] - a headset
 * ([HeadsetRoute.choose]) or the loudspeaker. Cleared at [release] so a headset goes back to A2DP (no SCO left open
 * between sessions). A headset gone mid-session: the session carries on with the phone's mic and loudspeaker; one
 * connected mid-session is taken up. [onRoute] (main thread) gets every change: true = the headset, false = the phone.
 * Android 12+ (setCommunicationDevice); older: the phone, its speakerphone on.
 */
internal class HeadsetRouter(
    context: Context,
    private val useHeadset: Boolean,
    private val audioMode: Int? = null,
    private val onRoute: (Boolean, JSONObject) -> Unit,
) {
    private val am = context.getSystemService(AudioManager::class.java)
    private val main = Handler(Looper.getMainLooper())
    private var chosen: HeadsetRoute.Device? = null
    private var routed = false
    private var released = false
    private var modeBefore: Int? = null

    private val devices =
        object : AudioDeviceCallback() {
            override fun onAudioDevicesAdded(added: Array<out AudioDeviceInfo>) {
                if (chosen == null && added.any { HeadsetRoute.isHeadset(it.type) }) route("headset connected")
            }

            override fun onAudioDevicesRemoved(removed: Array<out AudioDeviceInfo>) {
                val c = chosen ?: return
                if (removed.any { it.id == c.id }) route("${c.name} disconnected")
            }
        }

    fun start() {
        enterMode()
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S || am == null) return legacySpeaker()
        am.registerAudioDeviceCallback(devices, main)
        route("session start")
    }

    /** The session's audio mode (a voice call's: the echo canceller's path), the one before kept for [release]. */
    private fun enterMode() {
        val m = audioMode ?: return
        if (am == null) return
        modeBefore = am.mode
        runCatching { am.mode = m }.onFailure { Log.w("voice", "audio mode $m refused: ${it.message}") }
        Log.i("voice", "audio mode ${am.mode} (was $modeBefore)")
    }

    @Suppress("DEPRECATION")
    private fun legacySpeaker() {
        if (audioMode != null) runCatching { am?.isSpeakerphoneOn = true }
        report("android < 12", null)
    }

    private fun available(): List<HeadsetRoute.Device> =
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S || am == null) {
            emptyList()
        } else {
            am.availableCommunicationDevices.map { HeadsetRoute.Device(it.id, it.type, it.productName?.toString().orEmpty()) }
        }

    private fun route(why: String) {
        if (released || Build.VERSION.SDK_INT < Build.VERSION_CODES.S || am == null) return
        val list = available()
        // Only a call-mode session picks the loudspeaker; otherwise no headset = the platform's own route.
        val d = if (audioMode != null) HeadsetRoute.output(list, useHeadset) else HeadsetRoute.choose(list, useHeadset)
        val ok = d != null && communicate(d)
        if (!ok && routed) runCatching { am.clearCommunicationDevice() }
        routed = ok
        chosen = d?.takeIf { ok && HeadsetRoute.isHeadset(it.type) }
        report(HeadsetRoute.why(why, d, ok), list)
    }

    /** setCommunicationDevice to [d] as AudioManager lists it now; false if it's gone or refused. */
    private fun communicate(d: HeadsetRoute.Device): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S || am == null) return false
        val info = am.availableCommunicationDevices.firstOrNull { it.id == d.id } ?: return false
        return runCatching { am.setCommunicationDevice(info) }.getOrDefault(false)
    }

    private fun report(
        why: String,
        list: List<HeadsetRoute.Device>?,
    ) {
        val c = chosen
        Log.i("voice", "route: ${HeadsetRoute.label(c)} ($why; headset mic ${if (useHeadset) "on" else "off"}; devices ${list?.joinToString { "${it.name}:${it.type}" } ?: "-"})")
        onRoute(c != null, JSONObject().put("route", if (c != null) "headset" else "phone").put("device", c?.name ?: JSONObject.NULL).put("why", why))
    }

    /** Session over: the communication device cleared (a headset back to A2DP), the audio mode as it was. */
    @Suppress("DEPRECATION")
    fun release() {
        if (released) return
        released = true
        if (am == null) return
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            am.unregisterAudioDeviceCallback(devices)
            if (routed) runCatching { am.clearCommunicationDevice() }
        } else if (audioMode != null) {
            runCatching { am.isSpeakerphoneOn = false }
        }
        modeBefore?.let { m -> runCatching { am.mode = m } }
        chosen = null
        routed = false
        Log.i("voice", "route: released (audio mode ${am.mode})")
    }
}
