package dev.omalauncher.ui

import android.content.Context
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioManager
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

    fun label(d: Device?): String = d?.let { "${it.name} (${if (it.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO) "sco" else "le-audio"})" } ?: "phone"
}

/**
 * One session's route ([HeadsetRoute.choose]) held for its length: setCommunicationDevice on start, cleared at [release]
 * so the headset goes back to A2DP (no SCO left open between sessions). A headset gone mid-session: the session carries
 * on with the phone's mic and speaker; one connected mid-session is taken up. [onRoute] (main thread) gets every change:
 * true = the headset (the reply plays as voice communication, which follows the communication device), false = the phone.
 * Android 12+ (setCommunicationDevice); older: always the phone.
 */
internal class HeadsetRouter(
    context: Context,
    private val useHeadset: Boolean,
    private val onRoute: (Boolean, JSONObject) -> Unit,
) {
    private val am = context.getSystemService(AudioManager::class.java)
    private val main = Handler(Looper.getMainLooper())
    private var chosen: HeadsetRoute.Device? = null
    private var released = false

    private val devices =
        object : AudioDeviceCallback() {
            override fun onAudioDevicesAdded(added: Array<out AudioDeviceInfo>) {
                if (chosen == null && added.any { HeadsetRoute.isHeadset(it.type) }) route("headset connected")
            }

            override fun onAudioDevicesRemoved(removed: Array<out AudioDeviceInfo>) {
                val c = chosen ?: return
                if (removed.any { it.id == c.id }) fallBack("${c.name} disconnected")
            }
        }

    fun start() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S || am == null) return report("android < 12", null)
        am.registerAudioDeviceCallback(devices, main)
        route("session start")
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
        val d = HeadsetRoute.choose(list, useHeadset)
        val info = d?.let { c -> am.availableCommunicationDevices.firstOrNull { it.id == c.id } }
        val ok = info != null && runCatching { am.setCommunicationDevice(info) }.getOrDefault(false)
        chosen = if (ok) d else null
        report(if (d != null && !ok) "$why, ${d.name} refused" else why, list)
    }

    private fun fallBack(why: String) {
        if (released) return
        chosen = null
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) runCatching { am?.clearCommunicationDevice() }
        report(why, null)
    }

    private fun report(
        why: String,
        list: List<HeadsetRoute.Device>?,
    ) {
        val c = chosen
        Log.i("voice", "route: ${HeadsetRoute.label(c)} ($why; headset mic ${if (useHeadset) "on" else "off"}; devices ${list?.joinToString { "${it.name}:${it.type}" } ?: "-"})")
        onRoute(c != null, JSONObject().put("route", if (c != null) "headset" else "phone").put("device", c?.name ?: JSONObject.NULL).put("why", why))
    }

    /** Session over: the communication device cleared - the headset back to A2DP. */
    fun release() {
        if (released) return
        released = true
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S || am == null) return
        am.unregisterAudioDeviceCallback(devices)
        if (chosen != null) runCatching { am.clearCommunicationDevice() }
        chosen = null
        Log.i("voice", "route: released")
    }
}
