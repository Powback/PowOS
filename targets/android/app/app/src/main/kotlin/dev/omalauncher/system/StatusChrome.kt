package dev.omalauncher.system

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.os.BatteryManager
import android.view.View
import android.view.WindowInsets
import dev.omalauncher.App
import dev.omalauncher.shell.ChromeSlot
import dev.omalauncher.shell.PageWatchdog
import dev.omalauncher.shell.ShellHost
import org.json.JSONObject
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.cancel
import dev.omalauncher.widgets.runtime.MediaListener

/** System data for shell/ui/chrome.tsx. Android keeps system services; the web page owns the visible bar. */
class StatusChrome(private val context: Context, private val changed: () -> Unit, private val open: (Boolean) -> Unit) : ChromeSlot {
    private val host = ShellHost(context, null, (context.applicationContext as App).runtime, "statusbar")
    val web get() = host.web
    var ready = false
        private set
    private val scope = MainScope()
    private val data = JSONObject().put("kind", "status")
    private val connectivity = context.getSystemService(ConnectivityManager::class.java)
    private val receiver = object : BroadcastReceiver() {
        override fun onReceive(c: Context, intent: Intent) {
            when (intent.action) {
                Intent.ACTION_SCREEN_OFF, Intent.ACTION_SCREEN_ON -> return screen(intent.action == Intent.ACTION_SCREEN_ON)
            }
            if (intent.action == Intent.ACTION_BATTERY_CHANGED) {
                val level = intent.getIntExtra(BatteryManager.EXTRA_LEVEL, -1)
                val scale = intent.getIntExtra(BatteryManager.EXTRA_SCALE, -1)
                data.put("battery", if (level >= 0 && scale > 0) level * 100 / scale else JSONObject.NULL)
                data.put("charging", intent.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0) != 0)
            }
            publish()
        }
    }
    private val network = object : ConnectivityManager.NetworkCallback() {
        override fun onCapabilitiesChanged(n: Network, caps: NetworkCapabilities) { web.post { connection() } }
        override fun onLost(n: Network) { web.post { connection() } }
    }
    /** The recording light (chrome.tsx RecordingRing): "recording" camera|screen|mic|null, "recordingApps". */
    private val recording = RecordingWatcher.shared(context)
    private val recordingChanged: () -> Unit = { recordingState(recording.state()); publish() }
    /** The stock status bar's icons (SIMs, Wi-Fi strength, Bluetooth, alarm...): their own event, so only they redraw. */
    private val signals = StatusSignals(context) { host.bridge.emit("system.status", it.json()) }
    private val watchdog = PageWatchdog(web, "PowOS status bar", skip = {
        !context.getSystemService(android.os.PowerManager::class.java).isInteractive
    }) { ready = false; web.visibility = View.INVISIBLE; changed() }

    init {
        host.bridge.chrome = this
        web.visibility = View.INVISIBLE
        @Suppress("DEPRECATION")
        context.registerReceiver(receiver, IntentFilter(Intent.ACTION_BATTERY_CHANGED).apply {
            addAction(Intent.ACTION_TIME_TICK)
            addAction(Intent.ACTION_TIME_CHANGED)
            addAction(Intent.ACTION_TIMEZONE_CHANGED)
            addAction(Intent.ACTION_LOCALE_CHANGED)
            addAction(Intent.ACTION_SCREEN_OFF)
            addAction(Intent.ACTION_SCREEN_ON)
        })
        connectivity.registerDefaultNetworkCallback(network)
        connection()
        recordingState(recording.state())
        recording.watch(recordingChanged)
        scope.launch { MediaListener.changes.collect {
            val count = runCatching { MediaListener.connected?.activeNotifications?.size }.getOrNull()
            data.put("notifications", count ?: JSONObject.NULL)
            // The live activities round the camera ring (chrome.tsx LiveIsland): media, calls, timers, progress.
            data.put("live", LiveActivities.json(context, LiveActivities.read(context)))
            publish()
        } }
    }
    override fun state() = data
    override fun status() = signals.now().json()
    override fun ready() {
        ready = true
        changed()
        watchdog.start()
    }
    /**
     * The page's own controls on the strip (chrome.regions: every [data-action] element - the clock, the indicators,
     * the FPS meter), display px: the strip is touchable only there ([ShadeHost] edgeRegion).
     */
    var controls: List<android.graphics.Rect> = emptyList()
        private set

    /** The recording light's region (data-action "privacy"), also in [controls]: it outranks app handles (BarHits). */
    var lights: List<android.graphics.Rect> = emptyList()
        private set

    override fun regions(regions: org.json.JSONArray) {
        val d = context.resources.displayMetrics.density
        val all =
            (0 until regions.length()).mapNotNull { i ->
                regions.optJSONObject(i)?.let { r ->
                    val x = r.optDouble("x").toFloat() * d
                    val y = r.optDouble("y").toFloat() * d
                    r.optString("action") to android.graphics.Rect(x.toInt(), y.toInt(), Math.round(x + r.optDouble("width").toFloat() * d), Math.round(y + r.optDouble("height").toFloat() * d))
                }
            }.filter { !it.second.isEmpty }
        val list = all.map { it.second }
        val light = all.filter { it.first == "privacy" || it.first == "live" }.map { it.second }
        web.post {
            if (list == controls && light == lights) return@post
            controls = list
            lights = light
            web.rootView.requestLayout()
        }
    }

    /**
     * A maximised web window's bar under the strip (TB1): the title ends at [titleEnd] and the window's controls start
     * at [controlsStart] (display px; null: no merge). The page lays the clock out after the title and the indicators
     * before the controls ("mergeLeft"/"mergeRight", CSS px from each side).
     */
    private var merged: Pair<Int?, Int?> = null to null

    fun merge(
        titleEnd: Int?,
        controlsStart: Int?,
    ) {
        if (merged == titleEnd to controlsStart) return
        merged = titleEnd to controlsStart
        val d = context.resources.displayMetrics.density
        val width = context.resources.displayMetrics.widthPixels
        val left = titleEnd?.let { it / d }
        val right = controlsStart?.let { (width - it) / d }
        if (left != null) data.put("mergeLeft", left.toDouble()) else data.remove("mergeLeft")
        if (right != null) data.put("mergeRight", right.toDouble()) else data.remove("mergeRight")
        publish()
    }

    // privacy: the recording ring's tap - the control center, its privacy row; live:<key> the live pill's - that app.
    override fun action(name: String) {
        when {
            name == "notifications" -> open(false)
            name == "controls" || name == "privacy" -> open(true)
            name.startsWith("live:") -> LiveActivities.open(context, name.removePrefix("live:"))
        }
    }
    private fun connection() {
        val caps = connectivity.getNetworkCapabilities(connectivity.activeNetwork)
        val kind = when {
            caps == null -> "offline"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "wifi"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "cellular"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "ethernet"
            else -> null
        }
        data.put("network", kind ?: JSONObject.NULL)
        data.put("vpn", caps?.hasTransport(NetworkCapabilities.TRANSPORT_VPN) == true)
        publish()
    }
    fun insets(insets: WindowInsets) {
        val cutout = insets.displayCutout
        val width = context.resources.displayMetrics.widthPixels
        val d = context.resources.displayMetrics.density
        val left = cutout?.boundingRects?.filter { it.left < width / 3 }?.maxOfOrNull { it.right } ?: 0
        val right = cutout?.boundingRects?.filter { it.right > width * 2 / 3 }?.maxOfOrNull { width - it.left } ?: 0
        data.put("left", (maxOf(left, cutout?.safeInsetLeft ?: 0) / d) + 8)
        data.put("right", (maxOf(right, cutout?.safeInsetRight ?: 0) / d) + 8)
        // A punch-hole in the middle third (the folded cover screen's camera) sat on the centred FPS meter, so the
        // meter "wasn't there" (the user, 2026-10-28). chrome.tsx keeps the meter left of it.
        val hole = cutout?.boundingRects?.filter { it.left >= width / 3 && it.right <= width * 2 / 3 }?.minByOrNull { it.left }
        if (hole != null) data.put("holeLeft", hole.left / d) else data.remove("holeLeft")
        camera(insets, d)
        publish()
    }

    private var cameraLogged = ""

    /** The recording light's camera hole on this strip ("camera", CSS px; none: the dot) - [CameraCutout.onStrip], [CameraHole]. */
    private fun camera(
        insets: WindowInsets,
        d: Float,
    ) {
        // The camera's own cutout (the cover's centred punch-hole folded, the inner screen's unfolded): the recording
        // light rings it - when it's on this strip. The window's cutout first, else the display's (this strip sits at
        // the display's top left, so the same px): a window's cutout is dropped once the strip doesn't reach it.
        val cutout = insets.displayCutout
        val strip = insets.getInsetsIgnoringVisibility(WindowInsets.Type.statusBars()).top.takeIf { it > 0 } ?: web.height
        val shown = cutout?.boundingRects.orEmpty().map { BarRect(it.left, it.top, it.right, it.bottom) }
        val whole = runCatching { context.display?.cutout?.boundingRects }.getOrNull().orEmpty().map { BarRect(it.left, it.top, it.right, it.bottom) }
        // The ring hugs the camera's own hole, not the padded cutout box round it ([CameraHole]; 11-25 "too big").
        val camera = CameraCutout.onStrip(shown, whole, strip)?.let { CameraHole.read(context, it) }
        val key = "$camera/$whole/$strip"
        if (key != cameraLogged) {
            cameraLogged = key
            android.util.Log.i("PowosStatus", "camera hole on the strip: ${camera ?: "none (the light is a dot)"}; window's $shown, display's $whole, strip $strip px, rotation ${runCatching { context.display?.rotation }.getOrNull()}")
        }
        if (camera != null) {
            data.put("camera", JSONObject().put("x", camera.l / d).put("y", camera.t / d).put("width", (camera.r - camera.l) / d).put("height", (camera.b - camera.t) / d))
        } else {
            data.remove("camera")
        }
    }

    private fun recordingState(state: RecordingOps.State) {
        data.put("recording", state.ring?.key ?: JSONObject.NULL)
        data.put("recordingApps", org.json.JSONArray(state.apps))
    }
    /**
     * The screen off: the bar's page paused (hidden) and told ("system.screen"), running again when it is on. An overlay
     * window isn't hidden by the screen going off, so its WebView kept asking for frames that were never drawn - Chromium
     * skipped its BeginFrames and rAF came ever slower (60 -> 770 ms over 93 s: the fps meter's recording of 12-09 read
     * that as "slows to ~1 fps and keeps getting worse", perf-1796845416594), and its timers ran on with the screen off.
     */
    private fun screen(on: Boolean) {
        runCatching { if (on) web.onResume() else web.onPause() }
        host.bridge.emit("system.screen", JSONObject().put("on", on))
    }
    private fun publish() {
        data.put("clock", android.text.format.DateFormat.getTimeFormat(context).format(java.util.Date()))
        host.bridge.emit("chrome.changed", data)
    }
    fun destroy() {
        watchdog.stop()
        signals.destroy()
        recording.unwatch(recordingChanged)
        scope.cancel()
        context.unregisterReceiver(receiver)
        connectivity.unregisterNetworkCallback(network)
        host.destroy()
    }
}
