package dev.omalauncher.systemtools

import android.content.Context
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraManager
import android.media.AudioManager
import android.net.wifi.WifiManager
import android.os.BatteryManager
import android.provider.Settings
import android.util.Log
import dev.omalauncher.automations.Automations
import dev.omalauncher.devices.FindMy
import dev.omalauncher.devices.LockAccess
import dev.omalauncher.shell.TilePaths
import dev.omalauncher.system.KeyboardShotService
import dev.omalauncher.system.ScreenRecord
import dev.omalauncher.system.actions.Safety
import dev.omalauncher.system.actions.SystemActions
import dev.omalauncher.systemtools.SystemToolCore.fail
import dev.omalauncher.systemtools.SystemToolCore.ok
import dev.omalauncher.systemtools.SystemToolCore.onOff
import dev.omalauncher.systemtools.SystemToolCore.undo
import org.json.JSONObject
import kotlin.math.roundToInt

/**
 * The App API "system" app's actions, run in the PowOS app - the one entry point: its own time/calendar/device actions
 * here, everything else (comms, media, apps, nav) through the SystemActions registry (system/actions/), so every caller
 * has one call, one schema list (system.appcap.json; system_spec_sync.py generates the registry's entries) and one
 * transport (docs/VOICE.md "Native tools: better than Siri"). Callers: the page (host.systemTools.tool, ShellBridge
 * "system.tool") and Automations' App API action with app "system"; VoiceSession's tool_use is next. No root.
 *
 * [run] answers {ok, say, data?, undo?} (SystemToolCore). A destructive action (SystemToolCore.CONFIRM) only runs with
 * args.confirm == true; without it the answer is {ok:false, needs_confirm:true, say: the question to ask}.
 * Blocking calls (calendar, locate): call it off the main thread.
 */
object SystemTools {
    private const val TAG = "SystemTools"

    private val HANDLERS: Map<String, (Context, JSONObject) -> JSONObject> =
        mapOf(
            "alarm_set" to TimeTools::alarmSet, "alarm_list" to TimeTools::alarmList, "alarm_change" to TimeTools::alarmChange,
            "alarm_delete" to TimeTools::alarmDelete, "alarm_skip_next" to TimeTools::alarmSkipNext,
            "timer_start" to TimeTools::timerStart, "timer_list" to TimeTools::timerList, "timer_add" to TimeTools::timerAdd,
            "timer_pause" to TimeTools::timerPause, "timer_resume" to TimeTools::timerResume, "timer_cancel" to TimeTools::timerCancel,
            "stopwatch" to TimeTools::stopwatch,
            "event_create" to CalendarTools::eventCreate, "event_move" to CalendarTools::eventMove, "event_cancel" to CalendarTools::eventCancel,
            "events_next" to CalendarTools::eventsNext, "free_at" to CalendarTools::freeAt,
            "reminder_set" to CalendarTools::reminderSet, "reminder_cancel" to ::reminderCancel,
            "wifi" to ::wifi, "bluetooth" to ::bluetooth, "dnd" to ::dnd, "focus" to ::focus, "flashlight" to ::flashlight,
            "volume" to ::volume, "ringer" to ::ringer, "brightness" to ::brightness, "rotation" to ::rotation,
            "battery" to ::battery, "screenshot" to ::screenshot, "screen_record" to ::screenRecord, "lock" to ::lock, "find_my" to ::findMy,
        )

    /** The names this app runs: its own (= SystemToolCore.ACTIONS) and the registry's (SystemActions.all). */
    val names: Set<String> get() = HANDLERS.keys + SystemActions.all.keys

    fun run(
        c: Context,
        action: String,
        args: JSONObject,
        consumer: String = "app",
    ): JSONObject {
        val h = HANDLERS[action] ?: return registry(c, action, args, consumer)
        if (action in SystemToolCore.CONFIRM && !args.optBoolean("confirm")) {
            return fail(confirmQuestion(action, args)).put("needs_confirm", true)
        }
        val r = runCatching { h(c.applicationContext, args) }.getOrElse { fail("That didn't work: ${it.message}") }
        Log.i(TAG, "$consumer $action -> ${r.optBoolean("ok")} ${r.optString("say")}")
        return r.put("action", action)
    }

    /**
     * The registry's actions (system/actions/SystemActions.kt: comms, media, apps, nav) through the same call: confirm:true
     * is its `confirmed`, its {confirm: true, say, args} answer is this one's needs_confirm (the caller asks, then calls
     * again with those resolved args + confirm:true).
     */
    private fun registry(
        c: Context,
        action: String,
        args: JSONObject,
        consumer: String,
    ): JSONObject {
        if (action !in SystemActions.all) return fail("I can't do $action")
        val r = SystemActions.run(c.applicationContext, action, args, confirmed = args.optBoolean("confirm"))
        if (r.optBoolean("confirm")) r.put("needs_confirm", true)
        Log.i(TAG, "$consumer $action -> ${r.optBoolean("ok")} ${r.optString("say")}")
        return r.put("action", action)
    }

    fun confirmQuestion(
        action: String,
        args: JSONObject,
    ): String =
        when (action) {
            "alarm_delete" -> "Delete the ${args.optString("label").ifBlank { "alarm" }}?"
            "event_cancel" -> "Cancel that event?"
            else -> "Lock the phone?"
        }

    /** The catalog for the page and a voice brain: every action with whether it needs a confirmation. */
    fun catalog(): org.json.JSONArray =
        org.json.JSONArray(
            SystemToolCore.ACTIONS.map { JSONObject().put("action", it).put("confirm", it in SystemToolCore.CONFIRM) } +
                SystemActions.all.values.map { JSONObject().put("action", it.name).put("confirm", it.safety == Safety.CONFIRM) },
        )

    private fun reminderCancel(
        c: Context,
        j: JSONObject,
    ) = if (Automations.remove(c, j.optString("id"))) ok("Reminder cancelled") else fail("There's no reminder like that")

    // --- switches: the state before is the undo

    @Suppress("DEPRECATION")
    private fun wifi(
        c: Context,
        j: JSONObject,
    ): JSONObject {
        val was = c.getSystemService(WifiManager::class.java)?.isWifiEnabled == true
        return switched(c, Switch("wifi", "Wi-Fi"), j.optBoolean("on", !was), was)
    }

    @Suppress("DEPRECATION", "MissingPermission")
    private fun bluetooth(
        c: Context,
        j: JSONObject,
    ): JSONObject {
        val was = android.bluetooth.BluetoothAdapter.getDefaultAdapter()?.isEnabled == true
        return switched(c, Switch("bt", "Bluetooth", "bluetooth"), j.optBoolean("on", !was), was)
    }

    private fun dnd(
        c: Context,
        j: JSONObject,
    ): JSONObject {
        val nm = c.getSystemService(android.app.NotificationManager::class.java)
        val was = nm.currentInterruptionFilter > android.app.NotificationManager.INTERRUPTION_FILTER_ALL
        return switched(c, Switch("dnd", "Do not disturb"), j.optBoolean("on", !was), was)
    }

    /** A switch: Automations' name for it, its words, the action that sets it (the undo's). */
    private class Switch(val what: String, val words: String, val action: String = what)

    private fun switched(
        c: Context,
        s: Switch,
        on: Boolean,
        was: Boolean,
    ): JSONObject {
        val line = Automations.toggle(c, s.what, on)
        if (line.endsWith("refused")) return fail("Android didn't let me turn ${s.words} ${if (on) "on" else "off"}")
        return ok(onOff(s.words, on), JSONObject().put("on", on), undo(s.action, JSONObject().put("on", was)))
    }

    private fun focus(
        c: Context,
        j: JSONObject,
    ): JSONObject {
        val mode = j.optString("mode")
        Automations.focus(c, mode)
        return ok(if (mode.isBlank()) "Focus off" else "$mode focus on", null, undo("focus", JSONObject().put("mode", "")))
    }

    private fun flashlight(
        c: Context,
        j: JSONObject,
    ): JSONObject {
        val cm = c.getSystemService(CameraManager::class.java)
        val id = cm.cameraIdList.firstOrNull { cm.getCameraCharacteristics(it).get(CameraCharacteristics.FLASH_INFO_AVAILABLE) == true } ?: return fail("This phone has no flashlight")
        val on = j.optBoolean("on", true)
        cm.setTorchMode(id, on)
        return ok(onOff("Flashlight", on), null, undo("flashlight", JSONObject().put("on", !on)))
    }

    private val STREAMS = mapOf("media" to AudioManager.STREAM_MUSIC, "ring" to AudioManager.STREAM_RING, "alarm" to AudioManager.STREAM_ALARM, "call" to AudioManager.STREAM_VOICE_CALL)

    private fun volume(
        c: Context,
        j: JSONObject,
    ): JSONObject {
        val am = c.getSystemService(AudioManager::class.java)
        val name = j.optString("stream", "media")
        val s = STREAMS[name] ?: return fail("No $name volume")
        val max = am.getStreamMaxVolume(s).coerceAtLeast(1)
        val was = am.getStreamVolume(s) * 100 / max
        val v = SystemToolCore.level(j) ?: return ok("$name volume is at $was percent", JSONObject().put("level", was))
        am.setStreamVolume(s, (max * v).roundToInt(), 0)
        return ok("${name.replaceFirstChar { it.uppercase() }} volume ${(v * 100).roundToInt()} percent", null, undo("volume", JSONObject().put("stream", name).put("level", was)))
    }

    private fun ringer(
        c: Context,
        j: JSONObject,
    ): JSONObject {
        val am = c.getSystemService(AudioManager::class.java)
        val mode = SystemToolCore.RINGER[j.optString("mode")] ?: return fail("Ringer: silent, vibrate or normal?")
        val was = SystemToolCore.RINGER.entries.first { it.value == am.ringerMode }.key
        runCatching { am.ringerMode = mode }.onFailure { return fail("Android needs Do not disturb access for PowOS to silence the phone") }
        return ok("Ringer ${j.optString("mode")}", null, undo("ringer", JSONObject().put("mode", was)))
    }

    private fun brightness(
        c: Context,
        j: JSONObject,
    ): JSONObject {
        if (!Settings.System.canWrite(c)) return fail("PowOS may not change system settings - allow it in Settings > Apps > PowOS > Modify system settings")
        val r = c.contentResolver
        val wasAuto = Settings.System.getInt(r, Settings.System.SCREEN_BRIGHTNESS_MODE, 0) == 1
        val wasRaw = Settings.System.getInt(r, Settings.System.SCREEN_BRIGHTNESS, 128)
        val before = JSONObject().put("auto", wasAuto).put("raw", wasRaw)
        if (j.has("auto")) {
            Settings.System.putInt(r, Settings.System.SCREEN_BRIGHTNESS_MODE, if (j.optBoolean("auto")) 1 else 0)
            return ok(onOff("Auto brightness", j.optBoolean("auto")), null, undo("brightness", before))
        }
        val raw = if (j.has("raw")) j.optInt("raw") else ((SystemToolCore.level(j) ?: return fail("How bright?")).let { 1 + it * it * 254 }).roundToInt()
        Settings.System.putInt(r, Settings.System.SCREEN_BRIGHTNESS_MODE, 0)
        Settings.System.putInt(r, Settings.System.SCREEN_BRIGHTNESS, raw)
        return ok("Brightness ${j.optInt("level", raw * 100 / 255)} percent", null, undo("brightness", before))
    }

    private fun rotation(
        c: Context,
        j: JSONObject,
    ): JSONObject {
        if (!Settings.System.canWrite(c)) return fail(TilePaths.WHY_ROTATION)
        val r = c.contentResolver
        val was = Settings.System.getInt(r, Settings.System.ACCELEROMETER_ROTATION, 0) == 1
        val on = j.optBoolean("auto", !was)
        Settings.System.putInt(r, Settings.System.ACCELEROMETER_ROTATION, if (on) 1 else 0)
        return ok(onOff("Auto-rotate", on), null, undo("rotation", JSONObject().put("auto", was)))
    }

    private fun battery(
        c: Context,
        @Suppress("UNUSED_PARAMETER") j: JSONObject,
    ): JSONObject {
        val bm = c.getSystemService(BatteryManager::class.java)
        val pct = bm.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY)
        val charging = bm.isCharging
        return ok("Battery at $pct percent${if (charging) ", charging" else ""}", JSONObject().put("percent", pct).put("charging", charging))
    }

    private fun screenshot(
        c: Context,
        @Suppress("UNUSED_PARAMETER") j: JSONObject,
    ): JSONObject {
        val s = KeyboardShotService.instance ?: return fail(TilePaths.WHY_SCREENSHOT)
        return if (s.performGlobalAction(TilePaths.GLOBAL_SCREENSHOT)) ok("Screenshot taken") else fail("Android didn't take the screenshot")
    }

    private fun screenRecord(
        c: Context,
        j: JSONObject,
    ): JSONObject {
        val recording = ScreenRecord.active()
        val want = j.optBoolean("on", !recording)
        if (want == recording) return ok(if (recording) "Already recording" else "Not recording")
        if (want) ScreenRecord.toggle(c) else ScreenRecord.stop(c)
        return ok(if (want) "Starting a screen recording - say yes on screen" else "Recording stopped, it's in your videos")
    }

    private fun lock(
        c: Context,
        @Suppress("UNUSED_PARAMETER") j: JSONObject,
    ): JSONObject {
        KeyboardShotService.instance?.let { if (it.performGlobalAction(TilePaths.GLOBAL_LOCK)) return ok("Locked") }
        if (!LockAccess.allowed(c)) return fail(TilePaths.WHY_LOCK)
        LockAccess.locker(c).lock()
        return ok("Locked")
    }

    /** This phone's Find my: ring (loud, until stopped), stop, locate (blocking: off the main thread). */
    private fun findMy(
        c: Context,
        j: JSONObject,
    ): JSONObject =
        when (j.optString("op", "ring")) {
            "stop" -> ok("Stopped ringing", FindMy.stop(c))
            "locate" -> ok("Found it", FindMy.locate(c))
            else -> ok("Ringing", FindMy.ring(c), undo("find_my", JSONObject().put("op", "stop")))
        }
}
