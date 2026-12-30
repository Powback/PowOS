package dev.omalauncher.shell

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.pm.PackageManager
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.view.WindowInsets
import android.view.inputmethod.InputMethodManager
import android.webkit.WebView
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.snapshots.Snapshot
import androidx.compose.ui.graphics.asAndroidBitmap
import dev.omalauncher.AgentMail
import dev.omalauncher.PowosAiActivity
import dev.omalauncher.linux.Guest
import dev.omalauncher.linux.matches
import dev.omalauncher.system.RunningApps
import kotlin.concurrent.thread
import dev.omalauncher.ClaudeInstall
import dev.omalauncher.ClaudeSignIn
import dev.omalauncher.PowosAiChat
import dev.omalauncher.Runtime
import dev.omalauncher.theme.Style
import dev.omalauncher.ui.Palette
import dev.omalauncher.widgets.runtime.MediaListener
import dev.omalauncher.widgets.runtime.NotificationPicture
import dev.omalauncher.ui.Speech
import dev.omalauncher.linux.Agent
import dev.omalauncher.linux.matches
import dev.omalauncher.linux.newAppCommand
import dev.omalauncher.widgets.newWidgetCommand
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toArgb
import dev.omalauncher.ui.PtyTerminal
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

/**
 * The host API (shell/bridge.d.ts) for the WebView: the page calls `PowosHost.call(id, method, argsJson)` and gets
 * its answer through `window.__powosHost.resolve(id, json)` or `.reject(id, message)`; events go to
 * `window.__powosHost.emit(name, json)`. shell/bridge.js wraps this into window.powos.
 *
 * Everything runs on the main thread: the launcher's state (apps, usage, icons) is Compose state, read and written
 * there, as the Compose launcher does.
 */
class ShellBridge(
    /** Where it runs: the launcher's activity, or a system slot's window (a dream, an overlay) - no activity there. */
    private val context: Context,
    /** The activity, when there is one: only asking for a permission needs it. */
    private val activity: Activity?,
    private val runtime: Runtime,
    private val web: WebView,
) {
    private val main = Handler(Looper.getMainLooper())
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private val data get() = File(context.filesDir, "shell-data").apply { mkdirs() }
    private val home = ShellHome(runtime)
    private val widgets = ShellWidgets(runtime, scope, ::emit)
    private val terminals = ShellTerminals(runtime, scope, ::emit)

    /** The terminals drawn by PowTerm's terminal (Termux's view), over their elements ([ShellTermViews]). */
    private val termViews = ShellTermViews(context, runtime, web, terminals, ::emit)

    /** The clipboard's recent copies, local only: the terminals' paste picker ([ClipHistory]). */
    private val clips = ClipHistory.of(context)
    private val clipChanged = ClipboardManager.OnPrimaryClipChangedListener { clips.add(ClipHistory.primaryText(context, clipboard())) }
    private val media = ShellMedia(context, runtime, scope, ::emit)
    private val places by lazy { FilePlaces(context, runtime) }
    /** Android apps as home elements (on unless Settings.Global powos_web_windows = 0; home's activity only). */
    private val webWindows by lazy { WebWindows(context, web, ::emit) }

    @Volatile private var webWindowsMade = false

    /** Home / Back (ShellActivity, main thread): a full-screen Linux web window leaves full screen; true if one did. */
    fun leaveFullScreen(why: String): Boolean = webWindowsMade && webWindows.leaveFullScreen(why)

    /** Back / Forward to the web window the user is in (WebWindows.windowKey); false: home's page has it. */
    fun windowKey(key: WindowKeys.Key): Boolean = webWindowsMade && webWindows.windowKey(key)

    /**
     * Linux (KWin) windows as web windows (docs/WEB_WINDOWS.md S6): KWin's "open" comes here instead of a
     * PowosWindowActivity task while web windows are on and the home is the wide one. Set by home's bridge only.
     */
    private val linuxWindows =
        object : andro.marchy.WebWindowSource.Host {
            override fun wants() = WebWindows.on(context) && context.resources.configuration.smallestScreenWidthDp >= 600

            override fun open(
                id: Int,
                appId: String,
                title: String,
            ) {
                val app = RunningApps.linuxAppOf(runtime.linuxApps, appId)
                val key = "l:${app?.id ?: appId}"
                val label = runtime.displayName(appId, title)
                val icon = app?.let { runtime.linuxIcons[it.id] }?.let { android.graphics.drawable.BitmapDrawable(context.resources, it.asAndroidBitmap()) }
                val alts = app?.let { a -> RunningApps.linuxSameCommand(runtime.linuxApps, a).map { "l:${it.id}" } }.orEmpty()
                val offer = WebWindows.LinuxOffer(appId, title, label, icon, WebWindows.isGame(appId, app?.categories), alts)
                    .also {
                        it.parentKwin = andro.marchy.WebWindowSource.parentOf(id)
                        it.dialog = andro.marchy.WebWindowSource.dialogOf(id)
                        it.own = andro.marchy.WebWindowSource.ownSizeOf(id)
                    }
                main.post { webWindows.also { webWindowsMade = true }.linuxOpened(id, key, offer) }
            }

            override fun title(
                id: Int,
                title: String,
            ) {}

            override fun closed(id: Int) {
                main.post { if (webWindowsMade) webWindows.linuxClosed(id) }
            }

            override fun fullScreen(
                id: Int,
                on: Boolean,
            ) {
                main.post { if (webWindowsMade) webWindows.linuxFullScreen(id, on) }
            }

            override fun ownSize(
                id: Int,
                w: Int,
                h: Int,
                refused: Boolean,
            ) {
                main.post { if (webWindowsMade) webWindows.linuxOwnSize(id, w, h, refused) }
            }

            override fun ownFrame(
                id: Int,
                own: Boolean,
            ) {
                main.post { if (webWindowsMade) webWindows.linuxOwnFrame(id, own) }
            }

            override fun moveResize(
                id: Int,
                edges: String,
            ) {
                main.post { if (webWindowsMade) webWindows.linuxMoveResize(id, edges) }
            }

            override fun control(
                id: Int,
                action: String,
            ) {
                main.post { if (webWindowsMade) webWindows.linuxControl(id, action) }
            }

            // kwin 0063/0064: a Linux web window's popups as surfaces of their own - layers of their own over home with
            // a KWin that takes "popup-area" (N3b, WebWindowPopups), else recorded offscreen only ([PopupLog], N3a).
            override fun popup(
                parent: Int,
                popup: Int,
                x: Int,
                y: Int,
                w: Int,
                h: Int,
            ) {
                val geo = PopupGeo(x, y, w, h)
                if (!andro.marchy.WebWindowSource.popupLayers()) return popupLog.popup(parent, popup, geo)
                main.post { if (webWindowsMade) webWindows.linuxPopup(parent, popup, geo) }
            }

            override fun popupGone(
                parent: Int,
                popup: Int,
            ) {
                if (!andro.marchy.WebWindowSource.popupLayers()) return popupLog.popupGone(parent, popup)
                main.post { if (webWindowsMade) webWindows.linuxPopupGone(parent, popup) }
            }
        }

    /** N3a's log-only popup consumer (kwin 0063): made on the first popup. */
    private val popupLog by lazy { PopupLog(context) }

    /** An app floated not by the user's pick ([SystemFloat]): a web window, as the switcher's "Desktop window". */
    private val systemFloat: (Int) -> Unit = { id -> main.post { toWebWindow(id) } }

    /** The page's web-window geometry, "w.f ..." over its native port ([ShellNative], port thread): [WebWindows.frameCommand]. */
    fun webWindowFrame(
        rest: String,
        direct: Boolean,
    ) {
        if (webWindowsMade) webWindows.frameCommand(rest, direct)
    }

    /** "w.o 1|0" over the native port: an overlay of home's page up / down ([WebWindows.overlayCommand], N3d). */
    fun webWindowOverlay(rest: String) {
        if (webWindowsMade) webWindows.overlayCommand(rest)
    }

    /** Speech to text for the bar's mic (the Compose prompt bar's): the page gets its state as it changes. */
    private val speech = Speech(context.applicationContext) { pageName() }.also { s -> lookups.execute { s.warm() } }

    /** The page's mode (home, pull, assist, ...), for the speech log. */
    private fun pageName() = runCatching { web.url?.let { android.net.Uri.parse(it).getQueryParameter("mode") } }.getOrNull() ?: "home"

    /**
     * A page (re)loaded in this window (ShellHost.onPageStarted): a dictation the old page started has no page to
     * end it any more - a hold's would listen on until its cap. It goes (AO3); the new page starts its own.
     */
    fun pageStarted() {
        if (speech.listening) Log.i("speech", "${pageName()}: page reloaded mid-dictation, its dictation cancelled")
        speech.cancel()
        voice?.cancel("${pageName()}: page reloaded")
        voice = null
        // RL1: the old page's web windows wait for the new page to claim them (hidden if it doesn't).
        if (webWindowsMade) webWindows.pageStarted()
        // The first Android window's display helper started ahead of it (WebWindows.warmHelper), on home unfolded only:
        // web windows exist there; a folded phone never pays for the process.
        if (activity != null && WebWindows.on(context) && context.resources.configuration.smallestScreenWidthDp >= WIDE_DP)
            main.postDelayed({ webWindows.also { webWindowsMade = true }.warmHelper() }, HELPER_WARM_MS)
    }
    /** The panel's quick settings: what an app may switch, and Android's panels for the rest. */
    private val quick: QuickSettings =
        QuickSettings(context) { main.post { emit("qs.changed", quick.state()) } }.also {
            // A tile opening its activity or dialog: the control center goes, as SystemUI's panel does.
            it.collapse = { main.post { emit("qs.collapse", null) } }
        }

    /** Other apps' Android widgets on home (AppWidgets.kt): their frames and home's changes come to this page. */
    private val appWidgets = AppWidgets.get(context)
    private val appWidgetEvents: (String, Any?) -> Unit = { event, payload -> emit(event, payload) }

    /** The home's own panels (the Agents widget), and this page's view of the agents (AgentsSpool). */
    private val panels = ShellPanels.get(context)

    /** Settings and the screens it opens (style, the stores, Linux, coding agents...): shell/ui/screens.tsx. */
    val screens = ShellScreens(context, activity, runtime, scope, ::emit)
    private val agentsView = dev.omalauncher.AgentsSpool.Viewer(::emit)

    /** Remote input (RemoteInput.kt): the phone as a computer's keyboard and mouse, "remote.*" calls. */
    private val remote = RemoteInput.Client(context, activity, ::emit)

    /** HDMI in (HdmiIn.kt, shell/ui/hdmiin.tsx): what's plugged in, its permissions, the screen held - "hdmiin.*" calls. */
    val hdmiIn = HdmiIn(context, activity, ::emit)

    /** The smart glasses (glasses/Glasses.kt): pairing, connection, their display, input and mic - "glasses.*" calls. */
    private val glasses = dev.omalauncher.glasses.Glasses.Client(context, activity, ::emit)

    /** Health Connect, read-only (HealthConnectBridge.kt): the health central's source, "health.*" calls. */
    val health =
        HealthConnectBridge(context, activity, scope) { status ->
            js("window.dispatchEvent(new CustomEvent('powos:health-granted', { detail: $status }))")
        }

    /** Set by the lock screen's face (PowosLockActivity): unlocking, through Android. */
    var lock: LockSlot? = null

    /** Set by the screensaver (PowosDozeService) while it shows StandBy: a tap on it ends the dream (to the lock face). */
    var standbyExit: (() -> Unit)? = null

    /** The screen-off display's page: hears a track / play-pause change while the screen is off (ShellMedia.whileOff). */
    var mediaWhileOff: Boolean
        get() = media.whileOff
        set(v) {
            media.whileOff = v
        }

    /** Only the status/frame host assigns this scoped interface. */
    var chrome: ChromeSlot? = null

    /** Set by the assistant's session (its page is the assist screen): the screen it was opened over, closing it. */
    var assist: dev.omalauncher.assist.AssistSlot? = null

    /** Set by the shade host (its page is the shade): the window to put away once the panel is shut. */
    var shade: dev.omalauncher.system.ShadeSlot? = null

    /** Set by an overlay host (Quick Tools, the pull-up panels over apps): its window, put away once the page is shut. */
    var overlay: dev.omalauncher.system.OverlaySlot? = null

    private var lastInsets = JSONObject().put("top", 0).put("bottom", 0).put("left", 0).put("right", 0).put("keyboard", 0)

    /**
     * What Compose's GlobalSnapshotManager does for a composition: state written outside a snapshot (the widget
     * engine's, the app lists, PowOS AI's chat) is applied - and every snapshotFlow here hears of it - on the next
     * main-thread turn. Without a composition nothing applied it but the odd stray frame: a widget's screen opened
     * a second after its tap.
     */
    private var applyPending = false
    private val applyObserver =
        Snapshot.registerGlobalWriteObserver {
            if (!applyPending) {
                applyPending = true
                main.post {
                    applyPending = false
                    Snapshot.sendApplyNotifications()
                }
            }
        }

    /** The wallpaper's picture another one (ShellWallpaper): the page frosts it again. */
    private val wallpaperChanged: () -> Unit = { emit("system.glass", ShellWallpaper.info(context, blurBehind = shade != null || overlay != null, look = false)) }

    /** Who uses the mic / camera / location (the recording light's AppOps watch, one for the app): the shade's privacy row. */
    private val privacy = dev.omalauncher.system.RecordingWatcher.shared(context)
    private val privacyChanged: () -> Unit = { emit("privacy.changed", privacyList()) }

    /** Android's wallpaper changed (its colors are recomputed for every change), or the theme's background did. */
    private val wallpaperColors = android.app.WallpaperManager.OnColorsChangedListener { _, _ -> ShellWallpaper.refresh(context) }
    private val themeChanged: () -> Unit = { ShellWallpaper.refresh(context) }

    /** The no-root lock admin turned on or off (devices/LockAccess.kt): the Devices app's "this phone" row follows. */
    private val lockChanged: (JSONObject) -> Unit = { emit("devices.lock", it) }

    init {
        // The games' built-in fps counter follows the fps meter's switch (store "perf.meter"), from the start.
        andro.marchy.GameFpsCounter.on = runCatching {
            store("perf.meter").takeIf { it.isFile }?.let { JSONObject(it.readText()).optBoolean("on") } ?: false
        }.getOrDefault(false)
        // Home's bridge: an app the system's own window menu floats becomes a web window (SystemFloat, web windows on).
        if (activity != null) SystemFloat.start(context, systemFloat)
        if (activity != null) andro.marchy.WebWindowSource.host = linuxWindows
        // Linux web windows' Android keyboard is hosted by home (kwin 0043 window-ime: show/hide on each window's consumer).
        if (activity != null) andro.marchy.WebWindowSource.hostIme(activity)
        ShellWallpaper.onChange.add(wallpaperChanged)
        runCatching { android.app.WallpaperManager.getInstance(context).addOnColorsChangedListener(wallpaperColors, main) }
        dev.omalauncher.theme.ThemeStore.changeListeners.add(themeChanged)
        dev.omalauncher.devices.LockAccess.listeners.add(lockChanged)
        runCatching { clipboard().addPrimaryClipChangedListener(clipChanged) }
        // Live mode on or off (its consent answered, its capture stopped): the assistant's page follows.
        dev.omalauncher.assist.LiveCapture.onChange = { main.post { emit("assist.live", liveState()) } }
        // An agent told the user something: the PowOS AI page lists it.
        scope.launch { snapshotFlow { AgentMail.recent.toList() }.drop(1).collect { emit("ai.mail", aiMail()) } }
        // An app started or stopped using the mic / camera / location: the shade's privacy row (ui/privacy.tsx) follows.
        privacy.watch(privacyChanged)
        // A notification posted or gone: the panel lists them again.
        // The listener's binder read (getActiveNotifications) and each item's extras off the main thread, a burst of
        // changes as one list: on main they blocked Android's frame 117-159 ms during the shade's scroll (perf
        // shade-scroll 11-07, native gapSeen in ShellBridge.notificationList). The JSON (ShellIcons: main only) stays here.
        scope.launch {
            MediaListener.changes.collect { // a StateFlow: a burst collapses to one list
                val n = runtime.widgets.notifications
                val items = withContext(Dispatchers.IO) { runCatching { n.items() }.getOrDefault(emptyList()) }
                emit("notifications.changed", notificationList(n.available, items))
            }
        }
        // The terminal font or text size changed (the Style screen, a pinch on a page terminal, style.toml edited): the
        // page's terminals ask for their style again.
        scope.launch {
            snapshotFlow { runtime.style.style[Style.TERMINAL_FONT] to runtime.style.style[Style.TERMINAL_TEXT] }
                .drop(1)
                .collect { emit("term.style", null) }
        }
        // The theme picked or recolored (here, in the Compose launcher, a theme file edited): the page recolors.
        scope.launch { snapshotFlow { theme().toString() }.drop(1).collect { emit("theme.changed", JSONObject(it)) } }
        // What's heard so far, while listening (and why it failed).
        scope.launch {
            snapshotFlow {
                JSONObject().put("listening", speech.listening).put("text", speech.text).put("error", speech.error ?: JSONObject.NULL)
                    .put("elsewhere", speech.elsewhere).toString()
            }
                .drop(1)
                .collect { emit("speech.state", JSONObject(it)) }
        }
        // Another window's start ended this one's dictation: the page drops it (no speech.done comes for it).
        scope.launch { snapshotFlow { speech.superseded }.drop(1).collect { emit("speech.cancelled", JSONObject().put("why", "superseded")) } }
        // Installs, removals, Linux apps, and an app's icon drawn anew or for the first time (ShellIcons names each by
        // its pixels): the page reloads its list. An icon arriving that looks as it did last time changes nothing.
        scope.launch {
            snapshotFlow { listOf(runtime.androidApps.apps.size, runtime.linuxApps.size, ShellIcons.version.intValue, WebApps.version.intValue) }.drop(1).collect { emit("apps.changed", null) }
        }
        scope.launch { runtime.refreshApps() }
        // Android's split formed or ended: the page's pair entity (ui/pairs.tsx: the dock's group cell, the recent pair).
        scope.launch {
            dev.omalauncher.system.SplitDrawer.pairs.drop(1).collect {
                emit("tasks.splitPair", withContext(Dispatchers.Default) { splitPair() })
            }
        }
        // An app's task opened or gone, a Linux app's window, or its freeze or thaw: the running dots (ui/running.ts).
        scope.launch {
            snapshotFlow { RunningApps.tasks.value to RunningApps.linux.value }.drop(1).collect { emit("apps.running", running()) }
        }
        // SL1: a game Steam is launching (PowOS's tap or Steam's own UI): home's page shows its placeholder window from
        // the launch's first step, with its phase, until the game's window takes it (webwindows.tsx steamLaunches).
        scope.launch {
            snapshotFlow { RunningApps.launches.value to dev.omalauncher.system.SteamLaunchTasks.held.value }.collect { (text, _) ->
                if (activity == null) return@collect
                // Folded (or web windows off): the game's own task as its launch window (SteamLaunchTasks).
                dev.omalauncher.system.SteamLaunchTasks.update(context, dev.omalauncher.system.SteamLaunchTasks.parse(text, runtime.linuxApps))
                emit("apps.launching", RunningApps.launchesFor(text, runtime.linuxApps, dev.omalauncher.system.SteamLaunchTasks.held.value))
            }
        }
        // A floating window opened, minimised, brought back or closed: the dock shows the windows again.
        scope.launch { snapshotFlow { dev.omalauncher.system.WindowFrames.running.value }.drop(1).collect { emit("windows.changed", windows()) } }
        // A window kept on screen though home had it on another page (just launched/activated, or full screen:
        // WindowFrames.mayHide): home moves it to the page on screen, as for a window brought back.
        scope.launch {
            snapshotFlow { dev.omalauncher.system.WindowFrames.keptOnPage.value }.drop(1).collect { k -> k?.ids?.forEach { emit("windows.raised", it) } }
        }
        // A window let go at a screen edge: home moves it to the next page (ui/desktops.ts).
        scope.launch {
            snapshotFlow { dev.omalauncher.system.WindowFrames.edges.value }.drop(1).collect { d ->
                if (d != null) emit("windows.edge", mapOf("id" to d.id, "side" to d.side))
            }
        }
        // The home screen changed (here, in the Compose launcher, or a widget file arriving): the page re-reads it.
        scope.launch { snapshotFlow { home.fingerprint() }.drop(1).collect { emit("home.changed", null) } }
        // PowOS AI's conversation (shared with its own app): every item and the busy flag, as they stream in.
        PowosAiChat.load(context.applicationContext)
        appWidgets.listen(appWidgetEvents)
        // Built and serialized off the main thread (the whole conversation, every streamed token: 54 ms of JSONStringer
        // on main in perf-1793396392624, a dropped home frame each); only the page's emit is posted to main.
        scope.launch(Dispatchers.Default) { snapshotFlow { aiChat().toString() }.drop(1).collect { emit("ai.changed", it) } }
        // Something that needs Linux was asked for without it (a terminal, a Linux widget): home offers to install it.
        if (activity is ShellActivity) {
            scope.launch {
                snapshotFlow { runtime.linuxWanted }.collect { wanted ->
                    if (!wanted) return@collect
                    runtime.linuxWanted = false
                    openScreen(ShellScreens.LINUX)
                }
            }
        }
    }

    /** Health Connect's calls answer later (it is suspend, and its dialog is Android's): not through [dispatch]. */
    private fun callHealth(
        id: Int,
        method: String,
        args: String,
    ) {
        val a = if (args.isBlank()) JSONArray() else JSONArray(args)
        health.call(method, a) { result, err ->
            main.post { if (err == null) respond(id, result) else js(reply("reject($id, ${JSONObject.quote(err)})")) }
        }
    }

    /**
     * The AI page's "works" / "still broken" on a Ready-to-try task ([args]: task id, works): the user's verdict through
     * the board's own CLI in the PowOS session (`powos agents check set` = the reporter-only check_set reducer, a check
     * named "you", PASS or FAIL; works then `powos agents task works`: the slice it tried done, the task closed only
     * when nothing else is open on it - an epic with planned steps stays open, no error). Never `task done`: a works tap
     * isn't a close, and an older CLI copy's `task done` closed the web-windows epic with its W1 step still open
     * (2026-10-30 19:4x - the phone's CLI had no `task works`, so the old `|| task done` fallback ran, without the
     * open-steps rule). A CLI without `task works`: the user PASS is recorded and the task stays for its owner. The
     * page's own database connection isn't a reporter, so it can't call those reducers itself. Off the main thread;
     * answers when the board has it, or rejects with the CLI's last line.
     */
    private fun callVerdict(
        id: Int,
        args: String,
    ) {
        val a = JSONArray(args)
        val task = a.getString(0)
        val works = a.getBoolean(1)
        // "still broken: <the user's words>" from the card's reply line (absent from an older page): one line, bounded.
        val said = a.optString(2).replace(Regex("\\s+"), " ").trim().take(VERDICT_LINE_MAX)
        val failLine = said.ifEmpty { "still broken: the user tried it" }
        thread(name = "ai-verdict", isDaemon = true) {
            val err =
                runCatching {
                    require(VERDICT_TASK.matches(task)) { "bad task id: $task" }
                    check(Guest.enabled) { "PowOS Linux ${Guest.NEEDS_IMAGE}" }
                    val t = dev.omalauncher.linux.shellQuote(task)
                    val job = dev.omalauncher.linux.shellQuote("you-$task-${System.currentTimeMillis()}")
                    // HACK: an older phone CLI copy has no `task works` (unknown verb): the PASS above is the record and
                    // nothing closes. Real fix: the CLI ships with the APK that calls it (one versioned bridge contract).
                    val command =
                        if (works) "powos agents check set $t $job PASS --name you --line 'works: the user tried it' --shipped 1 && { powos agents task works $t || ! powos agents help 2>/dev/null | grep -q 'agents task works'; }"
                        else "powos agents check set $t $job FAIL --name you --line ${dev.omalauncher.linux.shellQuote(failLine)} --shipped 1 && powos agents task set $t --status working"
                    val out = ArrayList<String>()
                    val code = Guest.run(command) { out += it }
                    check(code == 0) { out.lastOrNull { it.isNotBlank() } ?: "powos agents failed ($code)" }
                }.exceptionOrNull()
            main.post { if (err == null) respond(id, null) else js(reply("reject($id, ${JSONObject.quote(err.message ?: err.toString())})")) }
        }
    }

    /** One call from the page (PowosHost.postMessage, ShellHost.listen: its top frame at its own origin only). */
    fun call(
        id: Int,
        method: String,
        args: String,
    ) {
        if (method.startsWith("health.")) return callHealth(id, method, args)
        if (method == "ai.verdict") return callVerdict(id, args)
        if (method in OFF_MAIN) return callOffMain(id, method, args)
        offMainPool(method)?.let { return callOffMain(id, method, args, it) }
        // TT1: a web window's body touch at once - the page's messages already arrive on the main thread; re-posting
        // queued a tap's DOWN/UP behind every other call (focus moves, emits), and the app saw a long press.
        if (method == "webwindows.input" && android.os.Looper.myLooper() == android.os.Looper.getMainLooper()) return callNow(id, method, args)
        main.post { callNow(id, method, args) }
    }

    /** [call] on the main thread now. */
    private fun callNow(
        id: Int,
        method: String,
        args: String,
    ) {
        MainStallWatch.call = method
        try {
            val a = if (args.isBlank()) JSONArray() else JSONArray(args)
            respond(id, dispatch(method, a))
        } catch (e: Exception) {
            Log.w(TAG, "$method failed", e)
            js(reply("reject($id, ${JSONObject.quote(e.message ?: e.toString())})"))
        } finally {
            MainStallWatch.call = null
            MainStallWatch.lastCall = method
            MainStallWatch.lastCallEnd = android.os.SystemClock.uptimeMillis()
        }
    }

    /**
     * The page's file calls ([OFF_MAIN]: store.get / store.set / perf.save) on one IO thread, in the order sent, the
     * answer posted back to the main thread: the same results, without disk reads and writes on the UI thread - the
     * thread the WebView draws on (a slow flash write there is a page frame lost).
     */
    /** The thread a call that mustn't run on the main one goes to besides [fileIo]: lookups, the hub, Find my. */
    private fun offMainPool(method: String): java.util.concurrent.Executor? =
        when (method) {
            in LOOKUPS -> lookups
            in REALM -> realmIo
            "devices.findMy" -> findIo
            "apps.network" -> AppNetwork.io
            "ai.newSession" -> findIo
            "voice.catalog", "voice.preview" -> findIo
            "apps.iconDiagnostics" -> findIo
            else -> null
        }

    private fun callOffMain(
        id: Int,
        method: String,
        args: String,
        on: java.util.concurrent.Executor = fileIo,
    ) {
        on.execute {
            val r =
                runCatching {
                    val a = if (args.isBlank()) JSONArray() else JSONArray(args)
                    dispatch(method, a)
                }
            main.post {
                r.fold({ respond(id, it) }, { e ->
                    Log.w(TAG, "$method failed", e)
                    js(reply("reject($id, ${JSONObject.quote(e.message ?: e.toString())})"))
                })
            }
        }
    }

    private fun dispatch(
        method: String,
        a: JSONArray,
    ): Any? =
        when (method) {
            "apps.list" -> apps()
            // No root: the launcher's own PowOS apps and where SpacetimeDB stands (LocalApps; off the main thread: LOOKUPS).
            "apps.local" -> LocalApps.json(context)
            "apps.getLinux" -> runtime.installLinux(emptyList()).let { null }
            "apps.launch" -> launch(a.getString(0), a.optJSONObject(1)?.optBoolean("fullScreen") == true)
            "webwindows.enabled" -> (activity != null && webWindows.also { webWindowsMade = true }.enabled()).also { if (it) webWindows.warmHelper() else if (webWindowsMade) webWindows.coolHelper() }
            "webwindows.open" ->
                if (activity == null) -1
                // Plasma itself (PLASMA_COMMAND) carried out onto home: its desktop activity in a window of its own
                // (WebWindows.openDesktop), never a KWin toplevel nor the full-screen desktop a tap opens.
                else if (a.optInt(3, -1) < 0 && plasmaApp(a.getString(0)) != null) webWindows.also { webWindowsMade = true }.openDesktop(a.getString(0), plasmaApp(a.getString(0))!!.name, a.getJSONObject(1))
                // A Linux window KWin opened ("webwindows.adopt" with its KWin id): its consumer in a web window.
                else if (a.getString(0).startsWith("l:")) webWindows.also { webWindowsMade = true }.openLinux(a.optInt(3, -1), a.getJSONObject(1))
                // A quick page's card (QuickPages, "quickpage.show"): its own display, its held page started there.
                else if (a.getString(0).startsWith("q:")) QuickPages.entry(a.getString(0).removePrefix("q:"))?.let { q ->
                    webWindows.also { webWindowsMade = true }.openQuick(q.component, a.getJSONObject(1), q.token)
                } ?: -1
                // An installed .pow web app (WebApps, issue #8): WebAppActivity on its site, a window of its own.
                else if (a.getString(0).startsWith("w:")) WebApps.get(context, a.getString(0).removePrefix("w:"))?.let { app ->
                    runtime.usage.record(a.getString(0))
                    WebApps.opened(context, app.id)
                    webWindows.also { webWindowsMade = true }.openWeb(app.url, a.getJSONObject(1))
                } ?: -1
                else android(a.getString(0))?.let { app ->
                    runtime.usage.record(a.getString(0))
                    webWindows.also { webWindowsMade = true }.open(app.component, a.getJSONObject(1), a.optInt(2, -1), a.optBoolean(4, false))
                } ?: -1
            "webwindows.input" -> webWindowsMade && webWindows.input(a.getInt(0), a.getString(1), WebWindows.BodyTouch(a.getDouble(2), a.getDouble(3), a.optInt(4, 0), a.optDouble(5, 0.0)))
            // RL1: a (re)loaded page's window list rebuilt from the host's live windows. [0] true: the whole host
            // snapshot (docs/WEB_WINDOWS.md "The host snapshot": generation, windows, pendingLinux); else the bare
            // windows array the page reads until it moves to the snapshot (WINDOWS_FIX_PLAN 2.4).
            "webwindows.list" -> {
                val appOf: (android.content.ComponentName) -> Pair<String, String>? = { c -> runtime.androidApps.apps.firstOrNull { it.component == c }?.let { "a:${it.key}" to it.label } }
                val whole = a.optBoolean(0, false)
                when {
                    !webWindowsMade -> if (whole) JSONObject().put("generation", 0).put("windows", JSONArray()).put("pendingLinux", JSONArray()).put("pages", JSONObject()) else JSONArray()
                    whole -> webWindows.snapshot(appOf)
                    else -> webWindows.list(appOf)
                }
            }
            "webwindows.close" -> webWindowsMade && webWindows.close(a.getInt(0))
            // Plan 2.3: the page's opaque layout record of window [0] / home page [0] ([1]: its JSON text, null: none) -
            // stored and handed back in the snapshot ("webwindows.list" true), never read by the host.
            "webwindows.layout" -> webWindowsMade && webWindows.layout(a.getInt(0), a.optString(1).takeUnless { a.isNull(1) })
            "webwindows.pageLayout" -> webWindowsMade && webWindows.pageLayout(a.getInt(0), a.optString(1).takeUnless { a.isNull(1) })
            // The ship gate's hidden Linux check (window-render.sh --hidden): Linux app [0]'s next KWin window through
            // the web-window consumer offscreen - never on the page. "started", else why not.
            "webwindows.selftestLinux" ->
                if (activity == null) "not home's bridge"
                else runtime.linuxApps.firstOrNull { it.id == a.getString(0) }?.let { app ->
                    webWindows.also { webWindowsMade = true }.selftestLinux(app.id)
                        ?: "started".also { runtime.launch(app) { why -> Log.w(TAG, "selftest launch ${app.id}: $why") } }
                } ?: "no Linux app ${a.getString(0)}"
            "webwindows.selftestLinuxResult" -> RawJson(webWindows.also { webWindowsMade = true }.selftestLinuxResult())
            "webwindows.fullScreen" -> webWindowsMade && webWindows.fullScreen(a.getInt(0))
            "webwindows.toWindow" -> webWindowsMade && webWindows.toWindow(a.getInt(0))
            "webwindows.minimise" -> webWindowsMade && webWindows.minimise(a.getInt(0))
            "webwindows.restore" -> webWindowsMade && webWindows.restore(a.getInt(0))
            "webwindows.zoom" -> webWindowsMade && webWindows.zoom(a.getInt(0), a.getDouble(1))
            "apps.info" -> android(a.getString(0))?.let { runtime.androidApps.openInfo(it) }
            // Settings > style > icons > "send icon diagnostics": every app's raw icon + layers + bake, zipped and uploaded (ui/IconDiagnostics.kt).
            "apps.iconDiagnostics" -> runtime.androidApps.iconDiagnostics()
            "apps.uninstall" ->
                if (a.getString(0).startsWith("w:")) WebApps.uninstall(context, a.getString(0).removePrefix("w:"))
                else android(a.getString(0))?.let { runtime.androidApps.uninstall(it) }
            // A .pow web app's site permissions (WebAppPermissions: what its window may use), and taking one back.
            "apps.permissions" ->
                a.getString(0).takeIf { it.startsWith("w:") }?.let { key ->
                    JSONArray(WebPermissions.KINDS.filter { it in WebAppPermissions.of(context, key.removePrefix("w:")) })
                } ?: JSONArray()
            "apps.revoke" -> a.getString(0).startsWith("w:") && WebAppPermissions.revoke(context, a.getString(0).removePrefix("w:"), a.getString(1))
            // App API's "+ add app": the deep links an app opens, read from its manifest - nothing fired (AppLinks.kt).
            "apps.links" -> AppLinks.read(context, a.getString(0))
            // The app's own shortcuts for its long-press menu (Chrome "New tab"), and starting one (AppShortcuts.kt).
            "apps.shortcuts" -> android(a.getString(0))?.let { AppShortcuts.read(context, it) } ?: JSONArray()
            // How an app reaches the network: its own proxy, past the VPN, or not at all (AppNetwork.kt, docs/APP-NETWORK.md).
            "apps.network" -> AppNetwork.call(context, a.getJSONObject(0))
            "apps.startShortcut" -> android(a.getString(0))?.let { app ->
                runtime.usage.record(a.getString(0))
                dev.omalauncher.system.Switcher.launched("shortcut ${a.getString(0)}")
                AppShortcuts.start(context, app, a.getString(1))
            } ?: false
            "usage.recent" -> JSONArray(installed(runtime.usage.recent).take(a.optInt(0, 5)))
            // The launcher's "Suggested" (shell/ui/drawer.tsx): most used first, by the same decayed launch counts.
            "usage.frequent" -> JSONArray(installed(runtime.usage.frequent()).take(a.optInt(0, 8)))
            // The launcher's "Quick launch" folders (FilePlaces.kt): only those that open here, and opening one.
            "files.places" -> places.list()
            "files.open" -> places.open(a.getString(0))
            // A PowOS app's finished video into the gallery, in chunks (PageFiles.save; fileIo keeps their order).
            "gallery.save" -> PageFiles.save(context, a.getJSONObject(0))
            "store.get" -> store(a.getString(0)).takeIf { it.isFile }?.readText()?.let { RawJson(it) }
            "store.set" -> {
                store(a.getString(0)).writeText(a.get(1).let { if (it is String) JSONObject.quote(it) else it.toString() })
                // Settings > voice's "headset button starts PowOS": the headset intents taken or let go (HeadsetVoiceActivity).
                if (a.getString(0) == "voice") dev.omalauncher.assist.HeadsetVoiceActivity.apply(context, a.optJSONObject(1))
                // The fps meter's switch takes effect in every shell window at once (status bar, home), not on its next poll.
                if (a.getString(0) == "perf.meter") runCatching { JSONObject(a.get(1).toString()).toString() }.getOrNull()?.let {
                    broadcast("perf.meter", it)
                    // A game's window task shows its own counter (the bar's meter is hidden under a full-screen game).
                    andro.marchy.GameFpsCounter.on = runCatching { JSONObject(it).optBoolean("on") }.getOrDefault(false)
                }
                // Settings > voice: the wake word's switch, phrase and "when" apply now (wake/WakeWordService.kt).
                if (a.getString(0) == "voice") dev.omalauncher.wake.WakeWordService.sync(context)
                Unit
            }
            // SI1: the one search/chat bar input home's bar (and its search widget) and the launcher overlay share (barsync.ts):
            // re-built (never spliced raw), a write from an older generation refused (a dictation's late words after a send),
            // every kept one numbered (seq: pages adopt only newer ones) and sent to the other windows. The answer is what
            // is kept now - this write, or the newer state that refused it.
            "bar.publish" -> a.optJSONObject(0)?.let { v ->
                val kept = synchronized(live) {
                    val cur = barInput
                    if (cur != null && v.optLong("gen") < cur.optLong("gen")) return@synchronized null to cur
                    val next = JSONObject().put("text", v.optString("text").take(BAR_TEXT_MAX)).put("hearing", v.optBoolean("hearing"))
                        .put("gen", v.optLong("gen")).put("seq", (cur?.optLong("seq") ?: 0L) + 1)
                    barInput = next
                    next to next
                }
                kept.first?.let { broadcast("bar.input", it.toString(), except = this) }
                RawJson(kept.second.toString())
            }
            "bar.get" -> synchronized(live) { barInput?.toString() }?.let { RawJson(it) }
            // The main shell's frame samples (fps + new frame times, ~4 Hz) to the other windows' meter: re-parsed, never spliced raw.
            "perf.publish" -> a.getString(0).takeIf { it.length < 8192 }?.let { broadcast("perf.sample", JSONObject(it).toString(), except = this) }
            // Perf trace from the status bar's fps meter: saved where PowOS AI sees it (the shared run dir), the last 20 kept,
            // and mailed to the coordinator (the Mac session running PowOS) so every recording reaches it with its full data.
            // The fps meter's native trace section (MainStallWatch): main-thread blocks and frame gaps while it records.
            // With it the WebViews' Chrome trace (WebTrace: JS stacks, layout/paint/raster, compositor), its file named in the result.
            "perf.native" -> if (a.optBoolean(0, false)) {
                MainStallWatch.start(homeWindow())
                WebTrace.start()
                true
            } else {
                val trace = WebTrace.stop(java.io.File(context.filesDir, "run/powos-ai-shared"))
                MainStallWatch.stop().put(
                    "chromeTrace",
                    trace?.let { "/run/powos-app/powos-ai-shared/${it.name}" } ?: (WebTrace.error ?: "not traced"),
                )
            }
            // The fps meter's frames from home's window (HomeFrames: FrameMetrics, no page rAF), to the other windows as
            // "perf.sample" at most 2/s. Home's page asks while the meter is on and it is visible; false stops it.
            "perf.frames" -> if (a.optBoolean(0, false)) HomeFrames.start(homeWindow()) { broadcast("perf.sample", it, except = this) } else HomeFrames.stop().let { true }
            // The PowOS window in front (a game): its presents since its consumer started, for the meter's rate; null = none.
            "perf.front" -> andro.marchy.PowosWindowActivity.frontPresents()?.let { p ->
                JSONObject().put("id", p[0]).put("presented", p[1]).put("undrawn", p[2]).put("at", System.currentTimeMillis())
            }
            "perf.save" -> {
                val dir = java.io.File(context.filesDir, "run/powos-ai-shared").apply { mkdirs() }
                val name = "perf-${System.currentTimeMillis()}.json"
                dir.listFiles { f -> f.name.startsWith("perf-") }?.sortedBy { it.lastModified() }?.dropLast(19)?.forEach { it.delete() }
                val json = a.getString(0)
                java.io.File(dir, name).writeText(json)
                val path = "/run/powos-app/powos-ai-shared/$name"
                // A check's recording (source "verify": perf-scenarios.sh) is saved for the check but mailed to no one (f428).
                if (perfMailWanted(json)) sendPerfToCoordinator(json, path)
                path
            }
            "ai.chat" -> aiChat()
            "ai.send" -> {
                PowosAiChat.send(context.applicationContext, a.getString(0))
                // Asked here, it's also an app in the switcher, the same conversation a swipe away. Not from home's
                // PowOS AI page (second arg false): putting the task in recents starts the chat activity for a
                // moment, and its window covered home - a ~1 s black screen on every send. That page is the
                // conversation already, a swipe from home.
                if (a.optBoolean(1, true)) PowosAiActivity.keepInRecents(context) else Unit
            }
            "ai.unqueue" -> PowosAiChat.unqueue(a.getLong(0))
            // A spoken turn (assistvoice.tsx: the side button's assistant talking) into the conversation, nothing asked.
            "ai.record" -> PowosAiChat.record(context.applicationContext, a.getString(0), a.optString(1))
            // The pill's stop button (it is the send button while a turn runs): ends the turn under way.
            "ai.stop" -> PowosAiChat.stop()
            // How it's signed in, asked again (after the sign-in terminal ends); Settings > AI's Sign out.
            "ai.auth" -> PowosAiChat.checkAuth()
            "ai.signOut" -> PowosAiChat.signOut()
            // Install Claude (auth "install"): `powos manager --install`, its progress as ai.changed's install.
            "ai.install" -> ClaudeInstall.start()
            // The native Claude sign-in (ClaudeSignIn: claude-login through the fleet authority or in the image):
            // Login (the link opens in the browser, the page shows the code box), the pasted code, close, the link again.
            "ai.signin.status" -> ClaudeSignIn.refresh()
            "ai.signin.start" -> ClaudeSignIn.start(context)
            "ai.signin.complete" -> ClaudeSignIn.complete(a.getString(0))
            "ai.signin.cancel" -> ClaudeSignIn.cancel()
            "ai.signin.reopen" -> ClaudeSignIn.reopen(context)
            "ai.open" -> PowosAiActivity.open(context, null)
            // Home's PowOS AI page shown or not. Taken and dropped: the side button opens the assist overlay over that page
            // too (the user, 11-02: "I tried to open like the AI overlay with the side button on the AI page and it
            // doesn't work") - nothing here reads it any more; pages still send it.
            "ai.pageShown" -> Unit
            // "Create app": PowOS AI in a fresh thread of its own building it (PowosAiChat.newApp); back to the main one.
            "ai.newApp" -> PowosAiChat.newApp(context.applicationContext, a.getString(0))
            "ai.closeThread" -> PowosAiChat.closeThread(context.applicationContext)
            "ai.mail" -> aiMail()
            "ai.mailRead" -> AgentMail.read(context, a.getString(0))
            "ai.mailClear" -> AgentMail.readAll(context)
            "ai.sessions" -> aiSessions()
            "ai.attach" -> aiAttach(a.getString(0))
            "ai.newSession" -> aiNewSession(a.getString(0), a.opt(1) as? String ?: "")
            "lock.unlock" -> lock?.unlock()
            // The face's corner shortcuts (LockShortcuts): what this phone has, the torch switched, the camera over the lock.
            "lock.shortcuts" -> requireNotNull(lock) { "not the lock face" }.shortcuts.state()
            "lock.torch" -> requireNotNull(lock) { "not the lock face" }.shortcuts.torch(a.optBoolean(0, true))
            "lock.camera" -> requireNotNull(lock) { "not the lock face" }.shortcuts.camera()
            "lock.mark" -> UnlockLog.mark("page ${a.getString(0)}")
            // The fingerprint sensor for the face's spot / hint (FingerprintSensor): its kind, a finger enrolled, where.
            "lock.sensor" -> FingerprintSensor.read(context).json(context.resources.displayMetrics.density)
            // The glance under the clock (LockGlance): the next alarm, the next event, the weather - as they are now.
            "lock.glance" -> LockGlance.read(context)
            // Settings > automations (ui/automations.ts; automations/Automations.kt runs them, page or not).
            "automations.list" -> dev.omalauncher.automations.Automations.list(context)
            "automations.save" -> dev.omalauncher.automations.Automations.save(context, a.getJSONArray(0)).let { dev.omalauncher.automations.Automations.list(context) }
            "automations.run" -> dev.omalauncher.automations.Automations.run(context, a.getString(0), "run now")
            "automations.here" -> dev.omalauncher.automations.Automations.here(context)
            "automations.takeFocus" -> dev.omalauncher.automations.Automations.takeFocus(context)
            "automations.next" -> dev.omalauncher.automations.Automations.next(a.getJSONObject(0))
            "automations.actions" -> dev.omalauncher.automations.Automations.apiActions()
            // App API "system" actions (systemtools/SystemTools.kt): the phone's alarms, timers, calendar, device switches.
            "system.tools" -> dev.omalauncher.systemtools.SystemTools.catalog()
            "system.tool" -> dev.omalauncher.systemtools.SystemTools.run(context, a.getString(0), a.optJSONObject(1) ?: JSONObject(), "app")
            // The face's edit (lockedit.tsx) only once the phone is unlocked (a biometric, a trusted device) with the face up.
            "lock.locked" -> context.getSystemService(android.app.KeyguardManager::class.java).isDeviceLocked
            // A corner shortcut set to an app: the unlock first (PIN pad / fingerprint), the app once it's done.
            "lock.open" -> a.getString(0).let { key -> requireNotNull(lock) { "not the lock face" }.unlockThen { launch(key, false) } }
            // A notification tapped on the face (notifications.tsx Card, locked): the unlock first (its PendingIntent sent from
            // behind the keyguard starts nothing the user sees), then its tap action - as stock's lock screen does.
            "lock.openNotif" -> a.getString(0).let { key -> requireNotNull(lock) { "not the lock face" }.unlockThen { runtime.widgets.notifications.control("open", key) } }
            // StandBy (standby.tsx) tapped: the screensaver ends, the lock screen (or what was up) shows.
            "standby.exit" -> requireNotNull(standbyExit) { "not StandBy" }.invoke()
            "qs.destinations" -> SettingsSearch(context).destinations { broadcast("qs.destinations", "null") }
            // The launcher search's personal sources (SearchSources: contacts, files, the web; shell/searchsources.ts).
            "search.state" -> SearchSources.state(context)
            "search.ask" -> SearchSources.ask(context, activity)
            "search.contacts" -> SearchSources.contacts(context, a.getString(0))
            "search.files" -> SearchSources.files(context, a.getString(0))
            "search.open" -> SearchSources.open(context, a.getString(0), a.getString(1))
            "search.web" -> SearchSources.web(context, a.getString(0))
            "qs.state" -> quick.state()
            "qs.toggle" -> quick.toggle(a.getString(0)).let { quick.state() }
            "qs.open" -> quick.open(a.getString(0))
            // Quick pages (QuickPages): one settings page as a compact card; its pop-out; the page couldn't make its card.
            "quickpage.open" -> QuickPages.open(context, a.getJSONObject(0))
            "quickpage.popout" -> QuickPages.popOut(a.getString(0)) { if (webWindowsMade) webWindows.close(a.optInt(1, -1)) }
            "quickpage.refused" -> WebWindowLaunch.refused(QuickPageRoute.key(a.getString(0)))
            // The control center's "add quick page" list: this device's settings pages, their own names and pictures.
            "quickpage.pages" -> QuickPageCatalog.pages(context)
            // The window the user is in (its bar or body pressed; -1: home): Back / Forward go to it (WindowKeys).
            "webwindows.focus" -> webWindowsMade && webWindows.focus(a.getInt(0))
            "webwindows.linuxFront" -> true.also { dev.omalauncher.system.RunningApps.linuxFront(a.getBoolean(0)) }
            // A Linux window's title-bar keyboard button (ui/webwindows.tsx Controls): Android's keyboard into it, or down.
            "webwindows.keyboard" -> webWindowsMade && webWindows.keyboard(a.getInt(0))
            // A check's typing through the keyboard's own input connection (verify/ww-kb-button.py): false = none bound.
            "webwindows.imeText" -> andro.marchy.WebWindowSource.imeText(a.getString(0), a.optBoolean(1, false))
            "qs.set" -> quick.set(a.getString(0), a.getDouble(1)).let { quick.state() }
            "qs.listening" -> quick.listening(a.getBoolean(0))
            // The touch controller overlay (andro.marchy.GamepadOverlay): the control centre's Controller tile.
            "pad.state" -> ControllerPad.shown()
            "pad.overlay" -> ControllerPad.show(context, a.getBoolean(0))
            "pad.edit" -> ControllerPad.edit()
            "media.state" -> media.state()
            "media.control" -> mediaControl(a.getString(0), a.optString(1).takeIf { it.isNotEmpty() })
            "media.seek" -> media.seek(a.optString(0).takeIf { it.isNotEmpty() }, a.getDouble(1))
            // On the lock face the picker, as the app, waits for the unlock (stock's lock screen player does the same).
            "media.output" -> a.optString(0).takeIf { it.isNotEmpty() }.let { pkg -> lock?.unlockThen { media.output(pkg) } ?: media.output(pkg) }
            "chrome.state" -> requireNotNull(chrome) { "not a chrome page" }.state()
            "chrome.ready" -> requireNotNull(chrome) { "not a chrome page" }.ready()
            "chrome.action" -> requireNotNull(chrome) { "not a chrome page" }.action(a.getString(0))
            "chrome.regions" -> requireNotNull(chrome) { "not a chrome page" }.regions(a.getJSONArray(0))
            "shade.closed" -> shade?.closed()
            "shade.expand" -> shade?.expand()
            "shade.peekHeight" -> shade?.peekHeight((a.getDouble(0) * density()).toInt())
            "shade.blur" -> shade?.blur(a.getDouble(0).toFloat())
            // The shade page's openness as it renders it this frame: the blur behind on the same frame.
            "shade.behind" -> shade?.behind(a.getDouble(0).toFloat())
            // Home's page: whether a pull down on it is the shade's now. True: PowOS's shade takes it (on the gesture input).
            "shade.homePull" -> homePull(a.getBoolean(0), a, a.optBoolean(2, false))
            // Home's page took the finger under way sideways (a scroller's, the pages'): the host's pull never starts on it.
            "shade.homeClaim" -> dev.omalauncher.system.ShadeHost.current?.homeClaim()
            // Home without the gesture input: the shade down, not following the finger.
            "shade.open" -> dev.omalauncher.system.ShadeHost.current?.let { s -> main.post { s.openPanel(control = false) } } ?: notifications(true)
            "overlay.closed", "pull.closed" -> overlay?.closed()
            "pull.launched" -> overlay?.launched()
            // The pull page's backdrop blur (theme.css --backdrop-blur-native, dp): the same radius as the widgets' glass.
            "pull.blur" -> dev.omalauncher.system.PullHost.current?.radius(a.getDouble(0).toFloat())
            // Home's page: the launcher overlay up over home (the pill, the side button's chat) / its lift on home's body.
            "pull.open" -> launcherOpen(a.getString(0), a.optJSONObject(1))
            "pull.drive" -> launcherDrive(a.getString(0), a.opt(1))
            "pull.homePull" -> launcherHomePull(a.getBoolean(0), a, a.optBoolean(2, false))
            // Which shell panel is open (system/Panels.kt): the bottom-edge home gesture closes it.
            "panels.open" -> dev.omalauncher.system.Panels.set(a.getString(0), this)
            "panels.closed" -> dev.omalauncher.system.Panels.set(null, this)
            // The floating app windows for the dock (system/WindowFrames.kt), and one brought back.
            "windows.list" -> windows()
            "apps.running" -> running()
            // The app menu's close (shell/ui/desktops.ts closeApp): a Steam game or Steam itself closed cleanly.
            "apps.close" -> closeApp(a.getString(0))
            // The switcher's "Running in background" (ui/recents.tsx): apps with a live process and no card, and their stop.
            "apps.background" -> backgroundApps()
            "apps.stopBackground" -> stopBackground(a.getString(0))
            "windows.restore" -> (dev.omalauncher.system.WindowFrames.current?.restore(a.getInt(0)) ?: false).also { if (it) emit("windows.raised", a.getInt(0)) }
            // The dock's tap on the focused window's app (ui/desktops.ts dockTap): it goes, as its minimise button does.
            "windows.minimise" -> dev.omalauncher.system.WindowFrames.current?.let { f -> main.post { f.minimise(a.getInt(0)) }; true } ?: false
            "windows.maximise" -> dev.omalauncher.system.WindowFrames.current?.let { f -> main.post { f.maximise(a.getInt(0)) }; true } ?: false
            // Where home's bottom bar starts (CSS px from the page's top): windows open and maximise above it.
            "windows.area" -> { dev.omalauncher.system.AppWindows.barTop = screenRect(JSONObject().put("left", 0).put("top", a.getDouble(0)).put("width", 0).put("height", 0)).top; true }
            // Home's pages are desktops (ui/desktops.ts): the windows of the pages not on screen, out of sight.
            "windows.desktop" -> dev.omalauncher.system.WindowFrames.current?.desktop(a.getJSONArray(0).let { h -> (0 until h.length()).map { h.getInt(it) }.toSet() }) ?: false
            // A page swipe moves the windows of the pages it shows with them, frame by frame (system/PageSlide.kt).
            "windows.slide" -> dev.omalauncher.system.PageSlide.call(context, a, density())
            "tasks.list" -> tasks()
            "tasks.open" -> openTask(a.getInt(0), a.opt(1))
            "tasks.remove" -> dev.omalauncher.system.Tasks.remove(context, a.getInt(0)).also { appWidgets.heal() }
            "tasks.split" -> dev.omalauncher.system.Tasks.splitApps(context, a.getInt(0), a.getInt(1))
            "tasks.openSplit" -> openSplit(a.getInt(0), a.getInt(1))
            "tasks.splitPair" -> splitPair() ?: JSONObject.NULL
            "tasks.launchPair" -> launchPair(a.getString(0), a.getString(1))
            "tasks.desktopWindow" -> desktopWindow(a.getInt(0), a.optBoolean(1, true))
            "tasks.float" -> dev.omalauncher.system.Tasks.float(context, a.getInt(0))
            "tasks.toWindow" -> toWebWindow(a.getInt(0)).also { if (it) dev.omalauncher.system.Switcher.hide() }
            "tasks.info" -> dev.omalauncher.system.Tasks.info(context, a.getInt(0))
            "tasks.screenshot" -> dev.omalauncher.system.Tasks.screenshot(context, a.getInt(0))
            // The switcher's drag up and toward a side: OxygenOS's Open Canvas (system/CanvasDock.kt, ui/carddock.ts).
            "tasks.canvas" -> dev.omalauncher.system.CanvasDock.available(context)
            "tasks.canvasDock" -> canvasDock(a.getInt(0), a.getString(1), a.opt(2))
            "tasks.canvasVertical" -> dev.omalauncher.system.CanvasDock.vertical(context)
            "tasks.canvasState" -> dev.omalauncher.system.CanvasDock.state() ?: JSONObject.NULL
            "tasks.canvasSides" -> JSONArray(dev.omalauncher.system.CanvasDock.sides(context))
            // Home's switcher layer (shell/ui/recents.tsx, system/Switcher.kt).
            "recents.slot" -> a.optJSONObject(0)?.let { dev.omalauncher.system.Switcher.slot(this, screenRect(it), it.optDouble("radius", 0.0).toFloat() * density()) }
            "recents.ready" -> dev.omalauncher.system.Switcher.ready(this)
            "recents.closed" -> dev.omalauncher.system.Switcher.closed(context, this, a.optInt(0, -1).takeIf { it >= 0 })
            "recents.state" -> dev.omalauncher.system.Switcher.state()
            "recents.layer" -> dev.omalauncher.system.Switcher.layer(this, a.optBoolean(0))
            "assist.screen" -> assist?.screen()
            "assist.close" -> assist?.close()
            "assist.attach" -> assist?.attach(a.optString(0).takeIf { it.isNotEmpty() && it != "null" })
            "assist.touchable" -> assist?.touchable(a.optJSONObject(0)?.let { touchRect(it) })
            "assist.live" -> {
                if (a.optBoolean(0)) dev.omalauncher.assist.LiveCapture.start(context) else dev.omalauncher.assist.LiveCapture.stop(context)
                null
            }
            "assist.liveState" -> liveState()
            "assist.filmstrip" -> dev.omalauncher.assist.LiveCapture.filmstrip(context)
            "theme.get" -> theme()
            "theme.list" -> themeList()
            "theme.pick" -> pickTheme(a.getString(0))
            "screens.watch" -> screens.watch(a.getString(0))
            "screens.unwatch" -> screens.unwatch(a.getString(0))
            "screens.act" -> screens.dispatch(a.getString(0), a.getString(1), a.opt(2)?.takeIf { it != JSONObject.NULL })
            "agents.default" -> runtime.agents.default?.name
            "agents.newWidget" -> withAgent { newWidgetCommand(it.bin) to "New widget" }
            "agents.newApp" -> withAgent { newAppCommand(it.bin) to "New app" }
            // The Agents view (AgentsSpool): its state while this page is subscribed, one agent's events, the notification's Open.
            "agents.snapshot" -> dev.omalauncher.AgentsSpool.subscribe(agentsView)
            "agents.unsubscribe" -> dev.omalauncher.AgentsSpool.unsubscribe(agentsView)
            "agents.events" -> dev.omalauncher.AgentsSpool.watchEvents(agentsView, a.optString(0).takeIf { it.isNotEmpty() && !a.isNull(0) })
            "agents.takeOpen" -> dev.omalauncher.AgentsSpool.takeOpen()
            "agents.answer" -> dev.omalauncher.AgentsSpool.answer(a.getString(0), a.getString(1), a.optString(2).takeIf { it.isNotEmpty() && !a.isNull(2) })
            "agents.message" -> dev.omalauncher.AgentsSpool.message(a.getString(0), a.getString(1))
            "agents.type" -> dev.omalauncher.AgentsSpool.type(a.getString(0), a.getString(1), a.optString(2), a.optString(3).takeIf { it.isNotEmpty() && !a.isNull(3) })
            // "Test now" on the AI page: the verify queue's runner (on the Mac) takes that task's phone checks now.
            "verify.go" -> VerifyRun.go(a.getString(0))
            // The runner's state (paused, or its heartbeat stale): the page's "checks paused · resume", as "verify.state".
            "verify.state" -> VerifyRun.state { emit("verify.state", it) }
            // The shade's "tests" control: stop the checks (resume = verify.go "all"); dry = only "this host has it".
            "verify.stop" -> if (a.optBoolean(0)) Unit else VerifyRun.stop()
            "agents.interrupt" -> dev.omalauncher.AgentsSpool.interrupt(a.getString(0))
            "speech.start" -> listen(a.optBoolean(0))
            // The one voice client (ui/VoiceSession.kt, docs/VOICE.md): VoiceAgent's /ws, dictate or converse.
            "voice.start" -> voiceStart(a.optString(0, "dictate"), a.optJSONObject(1))
            // A conversation mid-reply plays it out first (VoiceSession.stop); [0] = why the page stops it, logged.
            "voice.stop" -> voice?.stop("${pageName()}: ${a.optString(0).ifEmpty { "the page" }}")
            "voice.send" -> voice?.sendJson(a.getString(0))
            // Settings > voice's choices and a voice's sample (ui/VoiceCatalog.kt): network, so off main ([offMainPool]).
            "voice.catalog" -> dev.omalauncher.ui.VoiceCatalog.catalog(context)
            "voice.preview" -> dev.omalauncher.ui.VoiceCatalog.preview(context, a.getString(0))
            "speech.stop" -> speech.stop()
            "speech.hold" -> speech.hold()
            "speech.quiet" -> speech.quiet(a.optLong(0, 1500))
            "speech.warm" -> speech.warm()
            "speech.cancel" -> speech.cancel()
            // Tests with recorded audio instead of the mic (GpuSpeech.kt SpeechEngines.test): logged, nothing reaches a page.
            "speech.test" -> dev.omalauncher.ui.SpeechEngines.test(context, a.getString(0), a.optString(1, "gpu"))
            // A conversation hearing its own reply? (tools/phone/verify/voice-echo.sh): a recorded question, the real mic.
            "voice.echoTest" -> dev.omalauncher.ui.VoiceEchoTest.run(context, a.getString(0), voiceSettings("converse", null))
            // A conversation stopped mid-reply plays the reply out and answers its tool (tools/phone/verify/voice-wind.sh).
            "voice.windTest" -> dev.omalauncher.ui.VoiceWindTest.run(context, a.getString(0), voiceSettings("converse", null))
            // A gesture past its commit threshold (the page's ui/haptics.ts): the system's touch feedback, on this page's view.
            "haptics.tick" -> dev.omalauncher.ui.Haptics.tick(web)
            "haptics.confirm" -> dev.omalauncher.ui.Haptics.confirm(web)
            "keyboard.show" -> keyboard(true, a.optString(0) == "terminal")
            "keyboard.hide" -> keyboard(false)
            "system.insets" -> lastInsets
            "system.display" -> display()
            "system.notifications" -> notifications(a.optBoolean(0, true))
            "system.battery" -> battery()
            "system.status" -> chrome?.status() ?: JSONObject.NULL
            // The pet over apps: on or off (null: just read it) - system/PetOverlay.
            "pet.overlay" -> dev.omalauncher.system.PetOverlay.enabled(context, if (a.length() == 0 || a.isNull(0)) null else a.optBoolean(0))
            // The shade's window blurs what's behind it itself (ShadeHost): its page only tints.
            "system.glass" -> ShellWallpaper.info(context, blurBehind = shade != null || overlay != null)
            // This phone's lock from other devices (devices/LockAccess.kt): the person's own choice, Android's screen asks.
            "devices.lock" -> dev.omalauncher.devices.LockAccess.state(context)
            "devices.lockAllow" -> dev.omalauncher.devices.LockAccess.ask(activity ?: context)
            "devices.lockStop" -> dev.omalauncher.devices.LockAccess.stop(context)
            // This phone approving / revoking other devices with its own enrollment (devices/PowStation.kt): [REALM].
            "devices.realm" -> dev.omalauncher.devices.PowStation.realm(context, a.getString(0), a.optJSONObject(1))
            // "Continue on..." (ui/handoff.tsx, devices/Handoff.kt): the devices a card can go to, and its handoff.
            "devices.handoffTargets" -> dev.omalauncher.devices.Handoff.targets(context)
            "devices.handoff" -> dev.omalauncher.devices.Handoff.send(context, a.getString(0), a.getJSONObject(1))
            // Ring / Stop ringing / Locate another device of the account through the realm (devices/FindMyRemote.kt).
            "devices.findMy" ->
                dev.omalauncher.devices.FindMyRemote.ask(
                    context,
                    a.getString(0),
                    a.getString(1),
                    a.optJSONObject(2)?.takeIf { it.has("volume") }?.optDouble("volume"),
                )
            "privacy.list" -> privacyList()
            "privacy.open" -> openPermissions(a.getString(0))
            "notifications.list" -> notificationList()
            "notifications.open" -> runtime.widgets.notifications.control("open", a.getString(0))
            "notifications.dismiss" -> runtime.widgets.notifications.control("dismiss", a.getString(0))
            "notifications.clearAll" -> runtime.widgets.notifications.clearAll()
            "notifications.snooze" -> runtime.widgets.notifications.snooze(a.getString(0), a.getLong(1))
            "notifications.action" -> runtime.widgets.notifications.action(a.getString(0), a.getInt(1), a.optString(2).takeIf { !a.isNull(2) && it.isNotEmpty() })
            "notifications.access" -> runtime.widgets.notifications.askAccess()
            "notifications.focus" -> a.getJSONArray(0).let { l -> runtime.widgets.notifications.focusAllow = (0 until l.length()).map(l::getString).toSet() }
            // Android widgets are home items too, kept by AppWidgets ("aw:" keys).
            "home.get" -> panels.merge(appWidgets.merge(home.snapshot()))
            "home.place" -> if (panels.owns(a.getString(0))) panels.place(a.getString(0), a.getJSONObject(1), a.getInt(2)).also { emit("home.changed", null) } else if (appWidgets.owns(a.getString(0))) appWidgets.place(a.getString(0), a.getJSONObject(1), a.getInt(2)) else home.place(a.getString(0), a.getJSONObject(1), a.getInt(2))
            "home.add" -> home.add(a.getString(0), a.getInt(1), a.optJSONObject(2))
            "home.remove" -> if (panels.owns(a.getString(0))) panels.remove(a.getString(0)).also { emit("home.changed", null) } else if (appWidgets.owns(a.getString(0))) appWidgets.remove(a.getString(0)) else home.remove(a.getString(0))
            "home.addPanel" -> panels.add(a.getString(0), a.getInt(1), a.getJSONObject(2)).also { emit("home.changed", null) }
            "home.group" -> home.group(a.getString(0), a.getString(1))
            "home.arrange" -> home.arrange(a.getInt(0), a.getInt(1))
            "appwidgets.providers" -> appWidgets.providers()
            "appwidgets.add" -> appWidgets.add(a.getString(0), a.getInt(1), a.getJSONObject(2), a.getDouble(3), a.getDouble(4))
            "appwidgets.watch" -> appWidgets.watch(appWidgetEvents, a.getInt(0), a.getDouble(1), a.getDouble(2))
            "appwidgets.unwatch" -> appWidgets.unwatch(appWidgetEvents, a.getInt(0))
            "appwidgets.watchData" -> appWidgets.watchData(appWidgetEvents, a.getInt(0), a.getBoolean(1))
            "appwidgets.image" -> appWidgets.image(a.getString(0)) ?: JSONObject.NULL
            "appwidgets.touch" -> appWidgets.touch(a.getInt(0), a.getString(1), a.getDouble(2), a.getDouble(3), a.getDouble(4), a.getDouble(5))
            "appwidgets.configure" -> appWidgets.reconfigure(a.getInt(0))
            "widgets.watch" -> widgets.watch(a.getString(0), a.optBoolean(1))
            "widgets.unwatch" -> widgets.unwatch(a.getString(0), a.optBoolean(1))
            "widgets.fire" ->
                widgets.fire(
                    a.getString(0),
                    a.optBoolean(1),
                    a.getString(2),
                    a.getString(3),
                    a.optJSONArray(4)?.let { l -> List(l.length()) { l.optDouble(it) } }.orEmpty(),
                )
            "widgets.size" -> widgets.size(a.getString(0), a.getInt(1), a.getInt(2), a.getDouble(3), a.getDouble(4))
            "widgets.canvas" -> widgets.canvas(a.getString(0), a.getString(1), a.getDouble(2), a.getDouble(3))
            "widgets.metrics" -> widgets.metrics(a.getJSONObject(0).toString())
            "widgets.page" -> widgets.page(a.getInt(0))
            "widgets.tap" -> widgets.tap(a.getString(0))
            "widgets.screen" -> widgets.screen()
            "widgets.closeScreen" -> widgets.closeScreen()
            "term.open" -> terminals.open(a.getString(0), a.optStringOrNull(1), a.optStringOrNull(2), a.getInt(3), a.getInt(4), a.optBoolean(5))
            "term.write" -> terminals.write(a.getString(0), a.getString(1))
            "term.resize" -> terminals.resize(a.getString(0), a.getInt(1), a.getInt(2))
            "term.close" -> {
                termViews.unview(a.getString(0))
                terminals.close(a.getString(0))
            }
            // PowTerm's terminal over the page's element (ShellTermViews): place/look/touch mode, focus, the extra keys.
            "term.view" -> termViews.view(a.getString(0), a.getJSONObject(1))
            "term.unview" -> termViews.unview(a.getString(0))
            "term.feed" -> termViews.feed(a.getString(0), a.getString(1), a.optBoolean(2))
            "term.focus" -> termViews.focus(a.getString(0), a.getBoolean(1))
            "term.mods" -> termViews.mods(a.getInt(0), a.getInt(1))
            "term.paste" -> termViews.paste(a.getString(0))
            "term.pasteText" -> termViews.pasteText(a.getString(0), a.getString(1))
            "term.copy" -> termViews.copy(a.getString(0))
            "term.key" -> termViews.key(a.getString(0), a.getString(1))
            "term.style" -> terminalStyle(if (a.isNull(0)) null else a.getDouble(0))
            "clipboard.read" -> clipboard().primaryClip?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.coerceToText(context)?.toString()
            "clipboard.write" -> {
                clipboard().setPrimaryClip(ClipData.newPlainText("PowOS", a.getString(0)))
                clips.add(a.getString(0))
            }
            // The paste picker's cards: the clipboard now first (a copy made in another app, readable now home has
            // the focus), then the rest of the local history (ClipHistory).
            "clipboard.history" -> {
                clips.add(ClipHistory.primaryText(context, clipboard()))
                clips.toJson()
            }
            else ->
                when {
                    method.startsWith("remote.") -> remote.call(method.removePrefix("remote."), a)
                    method.startsWith("glasses.") -> glasses.call(method.removePrefix("glasses."), a)
                    method.startsWith("hdmiin.") -> hdmiIn.call(method.removePrefix("hdmiin."), a)
                    else -> throw IllegalArgumentException("no such call: $method")
                }
        }

    private fun apps(): JSONArray {
        val list = JSONArray()
        for (app in runtime.androidApps.apps) {
            list.put(
                JSONObject()
                    .put("key", "a:${app.key}")
                    .put("label", app.label)
                    .put("icon", icon("a:${app.key}"))
                    .put("kind", "android")
                    .put("work", app.work)
                    .put("clone", app.clone)
                    .put("system", app.system)
                    // The app library's folders (shell/ui/library.ts): Android's own category, when the app says one.
                    .putOpt("category", app.category.takeIf { it >= 0 }),
            )
        }
        // Every .pow site (WebApps, synced with PowStation's catalog): opened in a web window on its site. "web" is the
        // kind of app it is (pwa / page / sleeps), "offline" the catalog didn't answer on the last try (off the LAN/VPN).
        val webOffline = WebApps.reachable == false
        for (app in WebApps.list(context)) {
            list.put(
                JSONObject()
                    .put("key", "w:${app.id}")
                    .put("label", app.name)
                    .put("icon", icon("w:${app.id}"))
                    .put("kind", "web")
                    .put("url", app.url)
                    .put("web", app.web)
                    .putOpt("webCategory", app.category.ifEmpty { null })
                    .apply { if (webOffline) put("offline", true) },
            )
        }
        for (app in runtime.linuxApps) {
            list.put(
                JSONObject()
                    .put("key", "l:${app.id}")
                    .put("label", app.name)
                    .put("icon", icon("l:${app.id}"))
                    .put("kind", "linux")
                    // Plasma (PLASMA_COMMAND) opens its own Android activity with the whole desktop (Runtime.showDesktop),
                    // never a KWin toplevel: the page mustn't wait for one (its placeholder said "It opened no window.").
                    .apply { if (app.exec == dev.omalauncher.linux.PLASMA_COMMAND) put("desktop", true) }
                    .putOpt("categories", app.categories),
            )
        }
        return list
    }

    /** Linux app [key] ("l:<id>") when it is Plasma itself (PLASMA_COMMAND: the whole desktop), else null. */
    private fun plasmaApp(key: String) =
        if (!key.startsWith("l:")) null else runtime.linuxApps.firstOrNull { "l:${it.id}" == key && it.exec == dev.omalauncher.linux.PLASMA_COMMAND }

    /** The launcher overlay up at once ([dev.omalauncher.system.PullHost.open]); false: no overlay host (no recents service). */
    private fun launcherOpen(kind: String, how: JSONObject?): Boolean {
        val pull = dev.omalauncher.system.PullHost.current ?: return false
        main.post { pull.open(kind, how) }
        return true
    }

    /**
     * Home's page drives the overlay's pull (DS2: a swipe up from the dock's search button, a strip the host's own lift
     * leaves to the dock): "begin" with the open's how, "drag" with the openness, "end" with whether it opens.
     */
    private fun launcherDrive(phase: String, arg: Any?): Boolean {
        val pull = dev.omalauncher.system.PullHost.current ?: return false
        main.post {
            when (phase) {
                "begin" -> pull.pullBegin("apps", arg as? JSONObject)
                "drag" -> pull.pullDrag((arg as? Number)?.toFloat() ?: 0f)
                "end" -> pull.pullEnd(arg == true)
            }
        }
        return true
    }

    /** Home's page: whether a swipe up on it is the launcher overlay's now (as [homePull] is the shade's swipe down). */
    private fun launcherHomePull(on: Boolean, args: JSONArray, split: Boolean): Boolean {
        val pull = dev.omalauncher.system.PullHost.current ?: return false
        val shade = dev.omalauncher.system.ShadeHost.current
        main.post {
            pull.homePullExcluded = claimFree(args)
            pull.homeSplit = split
            pull.homePull = on
        }
        // Taken on the gesture input, as the shade's: only while that runs.
        return shade?.monitored == true
    }

    /**
     * Home's claim-free regions (spec G-R: the dock, bottom row or side column with its recents, and every list that
     * scrolls) on the screen: arg 3, a list of page rects; an older page sends only the dock's rect, arg 1.
     */
    private fun claimFree(a: JSONArray): List<android.graphics.Rect> {
        val list = a.optJSONArray(3)
        if (list == null) return listOfNotNull(a.optJSONObject(1)?.let { screenRect(it) })
        return (0 until list.length()).mapNotNull { i -> list.optJSONObject(i)?.let { screenRect(it) } }
    }

    private fun homePull(on: Boolean, args: JSONArray, mainPage: Boolean): Boolean {
        val shade = dev.omalauncher.system.ShadeHost.current ?: return false
        main.post {
            shade.homePullExcluded = claimFree(args)
            shade.homePull = on
            dev.omalauncher.system.Switcher.homeMainPage = mainPage
        }
        return shade.monitored
    }

    /**
     * Pulls the notification shade down ([open]) or puts it away: home's swipe down, and back up in the same swipe, as
     * on a stock launcher. HACK: StatusBarManager's expandNotificationsPanel / collapsePanels aren't public API - every
     * third-party launcher (Lawnchair, Neo) calls them like this, with EXPAND_STATUS_BAR; the supported way, an
     * accessibility service's GLOBAL_ACTION_NOTIFICATIONS, needs the user to turn one on for us, and only opens it.
     * The shade following the finger (as the Pixel launcher's) takes SystemUI's privileged motion proxy.
     */
    @SuppressLint("WrongConstant")
    private fun notifications(open: Boolean): Boolean =
        runCatching {
            // PowOS's shade in SystemUI's place: SystemUI's own panel is lent back to it for this - its control center.
            val shade = dev.omalauncher.system.ShadeHost.current
            if (open && shade != null) return shade.openSystemPanel(settings = true).let { true }
            val bar = context.getSystemService("statusbar")
            bar.javaClass.getMethod(if (open) "expandNotificationsPanel" else "collapsePanels").invoke(bar)
        }.onFailure { Log.w(TAG, "can't ${if (open) "open" else "close"} the notification shade", it) }.isSuccess

    /**
     * Brings task [id] back - from its card at [from] (CSS px, the page's), growing out of it to full screen
     * (ActivityOptions.makeScaleUpAnimation) when given.
     */
    private fun openTask(
        id: Int,
        from: Any?,
    ): Boolean {
        val options =
            when {
                // The page grew the card to the screen already: the app appears at once over its own snapshot.
                from == "instant" -> android.app.ActivityOptions.makeCustomAnimation(context, dev.omalauncher.R.anim.powos_none, dev.omalauncher.R.anim.powos_none)
                from is JSONObject -> {
                    val r = viewRect(from)
                    android.app.ActivityOptions.makeScaleUpAnimation(web, r.left, r.top, r.width(), r.height())
                }
                else -> android.app.ActivityOptions.makeBasic()
            }
        // A web window floating on its display: shown where it was, on its page (home's page does it).
        if (WebWindows.openForTask(context, id)) return true.also { dev.omalauncher.system.Switcher.hide() }
        // Unfolded: a full-screen task comes back as a floating window, like any app opened there.
        val floats = dev.omalauncher.system.AppWindows.floating(context)
        // Its window hidden on another home page: shown there, home goes to that page (openAway).
        val ok = (floats && openAway(id)) || dev.omalauncher.system.Tasks.open(context, id, dev.omalauncher.system.AppWindows.taskOptions(context, id, options))
        // A floating window leaves home in sight, so home never stops and "recents.hide" (Switcher.homeStopped) never
        // comes: the switcher's layer - and the card grown over it - stayed behind the window, a full-screen ghost of
        // the app (2026-10-23). The layer goes once the window is up over its card.
        if (ok && floats) android.os.Handler(android.os.Looper.getMainLooper()).postDelayed({ dev.omalauncher.system.Switcher.hide() }, WINDOW_UP_MS)
        return ok
    }

    /**
     * Task [id]'s floating window hidden because it lives on another home page (a page slide took it away): shown again
     * and in front, and home goes to its page ("windows.raised", ui/desktops.ts) - as a dock tap does. Before, a
     * recents card only moved the task to front: its leash stayed hidden, home stayed on the other page, no window and
     * no title bar (2026-10-29, e2e-desktop step 39). False if it isn't such a window.
     */
    private fun openAway(id: Int): Boolean {
        val frames = dev.omalauncher.system.WindowFrames.current ?: return false
        if (!frames.isAway(id) || !frames.restore(id)) return false
        Log.i(TAG, "task $id opened from recents, away on its page: shown, home to its page")
        emit("windows.raised", id)
        return true
    }

    /**
     * Task [id] into a PowOS desktop window ([on]) or back to full screen. A PowOS desktop window is a freeform task under
     * AppWindows' rules (60% x 70% in the windows' area, cascaded, window density, PowOS title bar, a home page's desktop in
     * windows.list) - what any app opened on the unfolded home gets; "Floating window" (Tasks.float) is a bare freeform
     * task at a fixed spot. NOTE: the two are still separate systems (Android freeform vs the web shell's desktop); unify
     * them later so one "window" menu item places every app the same way. Unfolded only (false folded).
     */
    private fun desktopWindow(
        id: Int,
        on: Boolean,
    ): Boolean {
        if (!dev.omalauncher.system.AppWindows.floating(context)) return false
        // Web windows on: a PowOS desktop window IS a web window on home (toWebWindow), the switcher closing onto it.
        if (on && activity != null && WebWindows.on(context)) return toWebWindow(id).also { if (it) dev.omalauncher.system.Switcher.hide() }
        val ok =
            if (on) {
                dev.omalauncher.system.Tasks.open(context, id, dev.omalauncher.system.AppWindows.taskOptions(context, id, android.app.ActivityOptions.makeBasic()))
            } else {
                dev.omalauncher.system.FreeformTasks.setFullScreen(context, id, true, null)
            }
        if (ok) android.os.Handler(android.os.Looper.getMainLooper()).postDelayed({ dev.omalauncher.system.Switcher.hide() }, WINDOW_UP_MS)
        return ok
    }

    /**
     * THE way an app's task becomes a PowOS desktop window when web windows are on - the switcher card's "PowOS desktop
     * window" / "Back to window" and the system's own window menu (the "..." app handle's item, WebWindows.watchSystemFloat)
     * all come here. A web window's full-screen app goes back into its window (WebWindows.toWindow); a web window
     * already is shown where it is; any other app gets a new web window on home's current page holding ITS task
     * (moved onto the window's trusted display, never relaunched): at the task's floating bounds when it floats now,
     * else where its window was last put by hand (WindowPlaces), else the page's default centred size. False: not
     * possible here (web windows off, no home activity, the task gone, an app the drawer doesn't list).
     */
    fun toWebWindow(id: Int): Boolean {
        // D1: "Desktop window" picked for a native floating window: it is PowOS's now (its native-float mark gone, and
        // marked PowOS's own a moment so its zoom mode doesn't read as the user's float again while it moves).
        dev.omalauncher.system.FreeformTasks.clearNativeFloat(id)
        dev.omalauncher.system.FreeformTasks.markOwnFloat(id)
        if (WebWindows.toWindowForTask(id)) return true
        // WM1: a web window's own app floated out of it (OnePlus' "Floating window"): that window takes it back.
        if (WebWindows.followTask(id)) return true
        if (WebWindows.openForTask(context, id)) return true
        if (activity == null || !WebWindows.on(context)) return false
        return newWebWindow(id)
    }

    /** [toWebWindow] for an app that has no web window: the page told to make one holding task [id] ("webwindows.adopt"). */
    private fun newWebWindow(id: Int): Boolean {
        val component = taskComponent(id) ?: return false.also { Log.w(TAG, "task $id: not running, no web window for it") }
        val app = drawerApp(component) ?: return false.also { Log.w(TAG, "task $id (${component.packageName}): no drawer app, no web window for it") }
        val bounds = lastBounds(id, component.packageName)
        val payload = JSONObject().put("task", id).put("key", "a:${app.key}").put("label", app.label)
        bounds?.let { payload.put("body", pageRect(it)) }
        Log.i(TAG, "task $id (${component.packageName}) to a web window at ${bounds?.toShortString() ?: "the default place"}")
        emit("webwindows.adopt", payload)
        return true
    }

    /** The drawer's app for [component] (that activity, else its package's). */
    private fun drawerApp(component: android.content.ComponentName) =
        runtime.androidApps.apps.firstOrNull { it.component == component }
            ?: runtime.androidApps.apps.firstOrNull { it.component.packageName == component.packageName }

    /** Where task [id] floats now (screen px), else where [pkg]'s window was last put by hand (WindowPlaces), else null. */
    private fun lastBounds(
        id: Int,
        pkg: String,
    ): android.graphics.Rect? =
        dev.omalauncher.system.FreeformTasks.cached(context).firstOrNull { it.id == id }?.bounds
            ?: dev.omalauncher.system.WindowPlaces.get(context, dev.omalauncher.system.WindowPlaces.key(context, pkg))

    /** Running task [id]'s app (its base activity), or null: not running. */
    private fun taskComponent(id: Int): android.content.ComponentName? {
        @Suppress("DEPRECATION")
        val tasks = runCatching { context.getSystemService(android.app.ActivityManager::class.java).getRunningTasks(64) }.getOrDefault(emptyList())
        return tasks.firstOrNull { it.taskId == id }?.let { it.baseActivity ?: it.topActivity }
    }

    private fun density() = context.resources.displayMetrics.density

    /** A page rect { left, top, width, height } (CSS px) in the WebView's own px. */
    private fun viewRect(o: JSONObject): android.graphics.Rect {
        val d = density()
        val l = (o.optDouble("left") * d).toInt()
        val t = (o.optDouble("top") * d).toInt()
        return android.graphics.Rect(l, t, l + (o.optDouble("width") * d).toInt(), t + (o.optDouble("height") * d).toInt())
    }

    /** A page rect (CSS px) on the screen (px). */
    private fun screenRect(o: JSONObject): android.graphics.Rect {
        val at = IntArray(2).also(web::getLocationOnScreen)
        return viewRect(o).apply { offset(at[0], at[1]) }
    }

    /** The recent tasks, as the page lists them (the switcher's events carry them). */
    fun recentTasks(): JSONArray = tasks()

    /**
     * The recent tasks (the switcher's): [{ id, label, key, icon, snapshot }] newest first - the app's drawer key and
     * icon when it's in the drawer, its last frame served by ShellHost (/_task/<id>, new each time it's asked).
     */
    private fun tasks(): JSONArray {
        // A snapshot URL per task and per time it was last in front: the page's cache keeps a card's picture till the
        // task was used again (the switcher's own app gets a fresh one when its window lands, Switcher.settle).
        val stamp = System.currentTimeMillis()
        // Unfolded, every task comes back as a floating window ("floats"); one that is a window already comes back where
        // it is ("window", CSS px of this page): its card grows to there, never to the full screen.
        val floats = dev.omalauncher.system.AppWindows.floating(context)
        val windows = if (floats) dev.omalauncher.system.FreeformTasks.cached(context).associateBy { it.id } else emptyMap()
        @Suppress("DEPRECATION")
        val running = runCatching { context.getSystemService(android.app.ActivityManager::class.java).getRunningTasks(64) }.getOrDefault(emptyList())
        val list = dev.omalauncher.system.Tasks.list(context).map { t -> taskJson(t, stamp, windows[t.id]?.bounds, running) }
        return JSONArray(linuxCards(stamp) + splitCard(list))
    }

    /**
     * Android's split screen (WM Shell's, as SplitDrawer hears it) as ONE card where its newer app was: the left / top
     * app's id, both labels, and "split" - each side's { id, label, icon, snapshot, share } - which the page draws as
     * both icons over the whole split (ui/switcher.tsx). A tap restores the split ([openSplit]), a swipe closes both.
     * [list] as it is when there's no split or one of its tasks isn't listed.
     */
    private fun splitCard(list: List<JSONObject>): List<JSONObject> {
        val pair = dev.omalauncher.system.SplitDrawer.pair
        if (pair.size != 2) return list
        val sides = pair.map { id -> list.firstOrNull { it.optInt("id") == id } ?: return list }
        val card = JSONObject(sides[0].toString())
        // Never pulled into a floating window as a single app's card is unfolded: the split comes back as a split.
        card.remove("floats")
        card.remove("window")
        card.put("label", sides.joinToString(" | ") { it.optString("label") })
        // Side by side ("2h") or one over the other ("2v", the folded screen's): its combined icon and picture as on screen.
        card.put("splitLayout", dev.omalauncher.system.SplitDrawer.layout(context))
        card.put(
            "split",
            JSONArray(
                sides.map { o ->
                    JSONObject().put("id", o.getInt("id")).put("label", o.optString("label")).put("icon", o.opt("icon"))
                        .put("snapshot", o.optString("snapshot"))
                        .put("share", (dev.omalauncher.system.SplitDrawer.splitShare(o.getInt("id")) ?: 0.5f).toDouble())
                },
            ),
        )
        val at = list.indexOfFirst { it.optInt("id") in pair }
        return list.filterNot { it.optInt("id") in pair }.toMutableList().apply { add(at, card) }
    }

    /**
     * Android's split screen as the page's pair entity (ui/pairs.tsx): { ids, keys, layout } - its two tasks left /
     * top first, their apps' drawer keys - or null when there's no split or a side isn't a drawer app.
     */
    private fun splitPair(): JSONObject? {
        val pair = dev.omalauncher.system.SplitDrawer.pair
        if (pair.size != 2) return null
        val listed = dev.omalauncher.system.Tasks.list(context).associateBy { it.id }
        val keys = pair.map { id -> listed[id]?.let { taskApp(it).first } ?: return null }
        return JSONObject()
            .put("ids", JSONArray(pair))
            .put("keys", JSONArray(keys))
            .put("layout", dev.omalauncher.system.SplitDrawer.layout(context))
    }

    /**
     * Task [id] docked into Open Canvas on [side] ("left" / "right" / "top" / "bottom") beside [other] - the user's pick:
     * a task id, or an app key ("a:pkg/act") - { ok, reason? } (CanvasDock.dock).
     */
    private fun canvasDock(
        id: Int,
        side: String,
        other: Any?,
    ): JSONObject {
        val no = { why: String -> JSONObject().put("ok", false).put("reason", why) }
        val s = dev.omalauncher.system.CanvasDock.Side.of(side) ?: return no("Unknown side $side")
        val o =
            when (other) {
                is Number -> dev.omalauncher.system.CanvasDock.Other.Task(other.toInt())
                is String -> other.toIntOrNull()?.let { dev.omalauncher.system.CanvasDock.Other.Task(it) } ?: dev.omalauncher.system.CanvasDock.Other.App(other)
                else -> return no("Pick the app for the other side")
            }
        val r = dev.omalauncher.system.CanvasDock.dock(context, id, s, o)
        return JSONObject().put("ok", r.ok).apply { r.reason?.let { put("reason", it) } }
    }

    /**
     * The pair entity's launch (a recent pair's tap, ui/pairs.tsx): apps [first] (left / top) and [second] split
     * together. Still split: the split back ([openSplit]). Both with a task and WM Shell's ISplitScreen PowOS's (the
     * recents role, root): its split of the two ([Tasks.splitApps], one WM Shell transition). Otherwise - no root, or an
     * app not running - Android's public launch-adjacent ([Tasks.launchAdjacent]). Android apps only ("a:" keys).
     */
    private fun launchPair(
        first: String,
        second: String,
    ): Boolean {
        val apps = listOf(first, second).map { k -> android(k) ?: return false.also { Log.w(TAG, "pair $first | $second: $k is no Android app") } }
        listOf(first, second).forEach { runtime.usage.record(it) }
        dev.omalauncher.system.Switcher.launched("launch pair $first | $second")
        val pkgs = apps.map { it.component.packageName }
        val ok = splitTasksOf(pkgs) ?: launchThenSplit(apps.map { it.component }) ?: dev.omalauncher.system.Tasks.launchAdjacent(context, apps[0].component, apps[1].component)
        runtime.usage.settle()
        return ok
    }

    /**
     * [launchPair] with WM Shell's ISplitScreen PowOS's (root) and an app with no task: the apps without one started
     * (plain launches, [first] then [second]), then WM Shell's split of the two tasks ([Tasks.splitApps]) once both are
     * listed. Not launch-adjacent there: OxygenOS intercepts FLAG_ACTIVITY_LAUNCH_ADJACENT (atms_intercept
     * interceptStartForSplitScreenMode) into its own pocket-studio canvas (com.oplus.pscanvas ContainerActivity, phone
     * job 20261109-121732-73666) - both apps on screen but no WM Shell split, so no "tasks.splitPair" and no pair entity.
     * Null: no ISplitScreen (launch-adjacent instead).
     *
     * HACK: the new tasks are polled for (Tasks.list every 150 ms, 3 s at most) before the split. Real fix: WM Shell's
     * ISplitScreen.startIntents (both apps started split in one transition), once its transaction code on this
     * SystemUI is read from its dex as startTasks' was.
     */
    private fun launchThenSplit(comps: List<android.content.ComponentName>): Boolean? {
        if (dev.omalauncher.system.Tasks.splitScreen == null) return null
        val running = dev.omalauncher.system.Tasks.list(context).mapNotNull { it.component?.packageName }.toSet()
        val start =
            comps.filter { it.packageName !in running }.map { c ->
                android.content.Intent(android.content.Intent.ACTION_MAIN)
                    .addCategory(android.content.Intent.CATEGORY_LAUNCHER)
                    .setComponent(c)
                    .addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK or android.content.Intent.FLAG_ACTIVITY_RESET_TASK_IF_NEEDED)
            }
        if (start.isNotEmpty()) runCatching { context.startActivities(start.toTypedArray()) }.onFailure { Log.w(TAG, "pair: can't start $comps", it) }.getOrNull() ?: return null
        Log.i(TAG, "pair ${comps.joinToString(" | ") { it.packageName }}: started ${start.size}, then WM Shell's split")
        scope.launch(Dispatchers.Default) {
            repeat(20) {
                kotlinx.coroutines.delay(150)
                val tasks = dev.omalauncher.system.Tasks.list(context)
                val ids = comps.map { c -> tasks.firstOrNull { it.component?.packageName == c.packageName }?.id }
                if (ids.all { it != null }) {
                    dev.omalauncher.system.Tasks.splitApps(context, ids[0]!!, ids[1]!!)
                    return@launch
                }
            }
            Log.w(TAG, "pair $comps: no task for both after 3 s, not split")
        }
        return true
    }

    /** [launchPair]'s split of packages [pkgs]' running tasks (the split back, or WM Shell's split); null: launch them instead. */
    private fun splitTasksOf(pkgs: List<String>): Boolean? {
        val tasks = dev.omalauncher.system.Tasks.list(context)
        val ids = pkgs.map { p -> tasks.firstOrNull { it.component?.packageName == p }?.id ?: return null }
        val pair = dev.omalauncher.system.SplitDrawer.pair
        if (pair.toSet() == ids.toSet()) return openSplit(pair[0], pair[1])
        if (dev.omalauncher.system.Tasks.splitScreen == null) return null
        return dev.omalauncher.system.Tasks.splitApps(context, ids[0], ids[1])
    }

    /**
     * The switcher's split card tapped: the split back as it was. Still split (WM Shell keeps both stages, in the
     * background): its left / top task from recents brings the whole split root to front, as Quickstep's grouped task
     * does - plain options, never AppWindows' floating ones. The split gone meanwhile: split again ([Tasks.split]).
     */
    private fun openSplit(
        first: Int,
        second: Int,
    ): Boolean {
        val pair = dev.omalauncher.system.SplitDrawer.pair
        val staged = first in pair && second in pair
        Log.i(TAG, "split card $first | $second: ${if (staged) "restored (still split)" else "split again"}")
        return if (staged) dev.omalauncher.system.Tasks.open(context, first) else dev.omalauncher.system.Tasks.split(first, second)
    }

    /**
     * Linux web windows have no Android task: a card each all the same (WebWindows.linuxCards), so the switcher shows,
     * opens and swipes them away and the app menu's close (ui/desktops.ts closeApp: its tasks by key) closes them -
     * Tasks.remove / tasks.open / the card picture reach WebWindows by the card's id. First: the most recent windows.
     */
    private fun linuxCards(stamp: Long): List<JSONObject> {
        if (!webWindowsMade) return emptyList()
        val run = java.io.File(context.filesDir, "run")
        return webWindows.linuxCards().map { c ->
            val key = c.key.takeIf { it.isNotEmpty() }
            // Its last good picture is this window's, not its app's: every Proton window is "l:steam_proton".
            dev.omalauncher.system.ThumbCache.name(c.id, key?.let { "$it#w${c.window}" })
            // Its app's icon when a desktop entry names it, else the window's own (KWin's: _NET_WM_ICON - a Wine or
            // Proton window's PE icon): Wine's "vu.com" / Proton's "steam_proton" name none (12-09 19:46: blank cards).
            val app = key?.removePrefix("l:")?.takeIf { runtime.linuxIcons[it] != null }?.let { icon("l:$it") }
            JSONObject()
                .put("id", c.id)
                .put("label", c.label)
                .put("key", key ?: JSONObject.NULL)
                .put("icon", LinuxWindowIcons.pick(app, LinuxWindowIcons.url(run, c.kwin), key?.let(::icon)) ?: JSONObject.NULL)
                .put("webwindow", c.window)
                .put("snapshot", "${ShellHost.ORIGIN}/_task/${c.id}?v=$stamp")
                .apply { if (dev.omalauncher.system.AppWindows.floating(context)) put("floats", true) }
        }
    }

    /** One recent task as the switcher lists it ([tasks]); [w]: its floating window's bounds, [floats]: unfolded. */
    private fun taskJson(
        t: dev.omalauncher.system.Tasks.Task,
        stamp: Long,
        w: android.graphics.Rect?,
        running: List<android.app.ActivityManager.RunningTaskInfo>,
    ): JSONObject {
        val o = taskBase(t)
        // A window's picture is taken fresh as it's served (ShellHost): its version names its bounds too, so a window
        // resized since is fetched again, not the cached one of its old size.
        val version = webWindowFields(o, t.id, running) ?: t.lastActive.takeIf { it > 0 } ?: stamp
        o.put("snapshot", "${ShellHost.ORIGIN}/_task/${t.id}?v=$version${w?.let { "-${it.width()}x${it.height()}" } ?: ""}")
        if (dev.omalauncher.system.AppWindows.floating(context)) o.put("floats", true)
        if (w != null) o.put("window", pageRect(w))
        return o
    }

    /** Task [t]'s id, label, drawer key and icon. */
    private fun taskBase(t: dev.omalauncher.system.Tasks.Task): JSONObject {
        val (key, name) = taskApp(t)
        dev.omalauncher.system.ThumbCache.name(t.id, key)
        return JSONObject()
            .put("id", t.id)
            .put("label", t.label ?: name ?: t.component?.packageName ?: "")
            .put("key", key ?: JSONObject.NULL)
            .put("icon", key?.let(::icon) ?: JSONObject.NULL)
    }

    /**
     * A web window's task (floating on its display, or its full-screen app): which window ("webwindow", "fullScreen")
     * into [o]. A floating one's picture version: now (its lastActive never moves while it stays on screen; its card
     * gets its content as it is). Null: not floating as a web window.
     */
    private fun webWindowFields(
        o: JSONObject,
        id: Int,
        running: List<android.app.ActivityManager.RunningTaskInfo>,
    ): Long? {
        val ww = WebWindowDisplays.windowOf(context, id, running) ?: return null
        o.put("webwindow", ww)
        if (WebWindowDisplays.pipWindow(id) != null) return null.also { o.put("pip", true) }
        if (WebWindowDisplays.fullScreenWindow(id) == null) return System.currentTimeMillis()
        o.put("fullScreen", true)
        return null
    }

    /** A screen rect (px) as a rect of this page (CSS px). */
    private fun pageRect(w: android.graphics.Rect): JSONObject {
        val at = IntArray(2).also(web::getLocationOnScreen)
        val d = density()
        return JSONObject().put("left", (w.left - at[0]) / d).put("top", (w.top - at[1]) / d).put("width", w.width() / d).put("height", w.height() / d)
    }

    /**
     * Task [t]'s app in the drawer: (its key, its name), or nulls. A Linux window's task (PowosWindowActivity) and
     * Plasma's desktop (MainActivity) are PowOS's own package, so the package says nothing there: the PowOS app they
     * show, never PowOS's own launcher entry (the generic card the switcher showed for Dolphin before).
     */
    private fun taskApp(t: dev.omalauncher.system.Tasks.Task): Pair<String?, String?> {
        val c = t.component
        if (c?.packageName == context.packageName) {
            val linux =
                if (c.className == andro.marchy.MainActivity::class.java.name) {
                    runtime.linuxApps.firstOrNull { it.exec == dev.omalauncher.linux.PLASMA_COMMAND }
                } else {
                    linuxApp(t.id, c.packageName, t.label)
                }
            if (linux != null || c.className == andro.marchy.PowosWindowActivity::class.java.name) return Pair(linux?.let { "l:${it.id}" }, linux?.name)
        }
        val apps = runtime.androidApps.apps.filter { it.profile == null }
        val app = apps.firstOrNull { it.component == c } ?: apps.firstOrNull { it.component.packageName == c?.packageName }
        return Pair(app?.let { "a:${it.key}" }, app?.label)
    }

    /** Which apps run, key -> "running" | "frozen" (RunningApps). */
    private fun running(): JSONObject = RunningApps.shellMap(runtime.androidApps.apps.map { it.key to it.component.packageName }, runtime.linuxApps)

    /**
     * A media card's control: play/pause/skip/custom act at once, also on the lock face (as stock's lock screen player);
     * "open" (the card's body: its app) asks for the unlock there first.
     */
    private fun mediaControl(
        command: String,
        pkg: String?,
    ) {
        val slot = lock
        if (command == "open" && slot != null) slot.unlockThen { media.control(command, pkg) } else media.control(command, pkg)
    }

    /** The notification panel's list: { available, items: [notificationJson] }. */
    private fun notificationList(): JSONObject {
        val n = runtime.widgets.notifications
        return notificationList(n.available, n.items())
    }

    /** [items] as the panel's list; the drawer's apps indexed once, not scanned per notification. */
    private fun notificationList(
        available: Boolean,
        items: List<dev.omalauncher.widgets.runtime.Notifications.Item>,
    ): JSONObject {
        val apps = runtime.androidApps.apps.toList().groupBy { it.component.packageName }
        return JSONObject().put("available", available).put("snooze", true).put("items", JSONArray(items.map { notificationJson(it, apps[it.pkg].orEmpty()) }))
    }

    /**
     * A notification as the page shows it: { key, app, icon, title, text, time, clearable, profile, actions: [{ title,
     * input, semantic }], category, pkg, group, conversation, messages: [{ sender, text, time }], conversationTitle,
     * groupConversation, tappable, picture?, smallIcon?, color, dot } - picture and smallIcon (URLs, NotificationPicture)
     * only when it has one, color its tint for that icon (null: none) - the
     * panel's (grouped: notifications.tsx), and the shade's
     * heads-up banner's ("shade.peek").
     */
    fun notificationJson(
        item: dev.omalauncher.widgets.runtime.Notifications.Item,
        apps: List<dev.omalauncher.AndroidApp> = runtime.androidApps.apps.filter { it.component.packageName == item.pkg },
    ): JSONObject {
        // The app's drawer icon (its own profile's, badge and all, when it's from a work or cloned one).
        val app = apps.firstOrNull { (item.profile == null) == (it.profile == null) }
        return messaging(
            item,
            JSONObject()
                .put("key", item.key)
                .put("app", item.app)
                .put("icon", linuxIcon(item) ?: app?.let { icon("a:${it.key}") } ?: JSONObject.NULL)
                .put("title", item.title)
                .put("text", item.text)
                .put("time", item.time)
                .put("clearable", item.clearable)
                .put("profile", item.profile ?: JSONObject.NULL)
                .put("actions", JSONArray(item.actions.map { JSONObject().put("title", it.title).put("input", it.input).put("semantic", it.semantic) }))
                .put("category", item.category ?: JSONObject.NULL)
                // A Plasma one groups by its Linux app (not with PowOS's own notifications, which share the app's package).
                .put("pkg", item.linuxEntry?.let { "linux:" + it.ifEmpty { item.app } } ?: item.pkg)
                .put("group", item.group ?: JSONObject.NULL)
                .put("conversation", item.conversation)
                // A media player's own (MediaStyle with a session): the lock face shows its media card instead.
                .put("media", item.media)
                // Stock would count it on its app's icon dot (not silent, dots allowed): shell/apps/notifdots.ts.
                .put("dot", item.dot),
        )
    }

    /**
     * MessagingStyle's part of [item] (the What needs me app's who and line): sender "" is the user's own reply; and
     * its big picture's URL, only when it has one (NotificationPicture).
     */
    private fun messaging(
        item: dev.omalauncher.widgets.runtime.Notifications.Item,
        o: JSONObject,
    ): JSONObject =
        NotificationPicture.put(o, NotificationPicture.url(ShellHost.ORIGIN, item.key, item.time, item.picture))
            .put("messages", JSONArray(item.messages.map { JSONObject().put("sender", it.sender).put("text", it.text).put("time", it.time) }))
            .put("conversationTitle", item.conversationTitle ?: JSONObject.NULL)
            .put("groupConversation", item.groupConversation)
            .put("tappable", item.tappable)
            // Its small icon, tinted: an Android one's (a Plasma one shows its Linux app's icon).
            .put("color", NotificationPicture.color(item.color) ?: JSONObject.NULL)
            .apply { if (item.smallIcon && item.linuxEntry == null) put("smallIcon", NotificationPicture.smallUrl(ShellHost.ORIGIN, item.key, item.time)) }

    /**
     * A Plasma notification's icon (PlasmaBridge): its Linux app's drawer icon - by its desktop entry, else the app
     * whose Icon= it named, else by name - or Plasma's own; null for an Android notification.
     */
    private fun linuxIcon(item: dev.omalauncher.widgets.runtime.Notifications.Item): String? {
        val entry = item.linuxEntry ?: return null
        val apps = runtime.linuxApps
        val app =
            apps.firstOrNull { entry.isNotEmpty() && it.id == entry }
                ?: apps.firstOrNull { !item.linuxIcon.isNullOrEmpty() && it.icon == item.linuxIcon }
                ?: apps.firstOrNull { it.name.equals(item.app, ignoreCase = true) }
                ?: apps.firstOrNull { it.id == "org.powos.plasma" }
        return app?.let { icon("l:${it.id}") }
    }

    /** Live mode's state for the page: on or not, frames kept. */
    private fun liveState() =
        JSONObject().put("on", dev.omalauncher.assist.LiveCapture.running).put("frames", dev.omalauncher.assist.LiveCapture.count())

    /** A rectangle from the page (CSS px: left, top, width, height) in device px. */
    private fun touchRect(r: JSONObject): android.graphics.Rect {
        val d = context.resources.displayMetrics.density
        val l = (r.getDouble("left") * d).toInt()
        val t = (r.getDouble("top") * d).toInt()
        return android.graphics.Rect(l, t, l + (r.getDouble("width") * d).toInt(), t + (r.getDouble("height") * d).toInt())
    }

    /** The battery: its level (0-100) and whether it's charging, from Android's sticky battery broadcast. */
    /** The battery with how it charges (system/Charging.kt): the lock face's charging line reads it. */
    private fun battery(): JSONObject = dev.omalauncher.system.Charging.read(context).json()

    /** The colors in use: the launcher's palette as CSS (what the page's tokens follow), and the theme's own by name. */
    private fun theme(): JSONObject {
        val p = Palette.current
        fun c(color: Color) = WidgetTree.cssColor(color.toArgb())
        val css =
            JSONObject()
                .put("background", c(p.background))
                .put("surface", c(p.surface))
                .put("overlay", c(p.overlay))
                .put("foreground", c(p.foreground))
                .put("muted", c(p.muted))
                .put("accent", c(p.accent))
                .put("border", c(p.border))
                .put("red", c(p.red))
                .put("green", c(p.green))
        val named = JSONObject()
        p.named.forEach { (k, v) -> named.put(k, c(v)) }
        return JSONObject().put("name", runtime.themes.picked).put("light", p.isLight).put("css", css).put("colors", named)
    }

    /** The themes to pick from (as the home menu's strip): name, title and the colors a swatch shows. */
    private fun themeList(): JSONArray =
        JSONArray(
            runtime.themes.choices.map { t ->
                val colors = JSONObject()
                for (k in listOf("background", "foreground", "accent", "red", "yellow", "green", "magenta")) t.colors[k]?.let { colors.put(k, it) }
                JSONObject().put("name", t.name).put("title", t.title).put("colors", colors)
            },
        )

    /** Recolors at once, then applies the whole theme (its background, the guest's configs), as the home menu does. */
    private fun pickTheme(name: String) {
        val theme = runtime.themes.choices.firstOrNull { it.name == name } ?: error("no theme $name")
        runtime.themes.pick(theme)
        scope.launch { if (runtime.themes.complete) runtime.themes.applyPicked() else runtime.themes.fetchPicked() }
    }

    /**
     * A saved fps-meter recording to the coordinator's comms inbox (priority high, so its mail monitor picks it up): the
     * summary inline, the full trace's path in the guest. Off the bridge thread; a failure only logs (the file and the
     * AI chat message still stand).
     * HACK: shells out to `powos comms send` through RootedGuest, as AgentsSpool.message does - the real fix is a comms
     * reducer the app calls directly (Phase 2's SpacetimeDB comms), no guest process per message.
     */
    private fun sendPerfToCoordinator(json: String, path: String) {
        val summary = runCatching { JSONObject(json).optJSONObject("summary")?.toString() }.getOrNull() ?: "{}"
        val text = "Perf recording from the phone's fps meter (record/stop). Full data: $path (on the phone; Android path " +
            "/data/user/0/${context.packageName}/files/run/powos-ai-shared/${path.substringAfterLast('/')}). Summary: $summary"
        Thread({
            runCatching {
                dev.omalauncher.linux.Guest.run(
                    "powos comms send coordinator ${dev.omalauncher.linux.shellQuote(text)} --from shell --priority high",
                )
            }.onFailure { android.util.Log.w("ShellBridge", "perf: can't mail the coordinator", it) }
        }, "perf-send").start()
    }

    /**
     * Runs the default agent on a task (new widget, new app) in a terminal, as the home menu does; without Linux or
     * an agent, opens the screen that sets them up. Returns what it did: "started", "linux" or "agents".
     */
    private fun withAgent(task: (Agent) -> Pair<String, String>): String {
        val agent = runtime.agents.default
        return when {
            !(runtime.bootstrap.isInstalled || runtime.powosSession) -> "linux".also { openScreen(ShellScreens.LINUX) }
            agent == null -> "agents".also { openScreen(ShellScreens.AGENTS_SCREEN) }
            else -> "started".also { task(agent).let { (command, title) -> runtime.terminal(command, title, agent) } }
        }
    }

    /** Opens one of the page's screens (shell/ui/screens.tsx), as if it had been tapped there. */
    private fun openScreen(name: String) = emit("screens.open", JSONObject().put("name", name))

    /**
     * Starts listening ([hold]: across pauses, until speech.stop); the whole text goes to the page as "speech.done".
     * Without the mic permission it asks for it first: "asked" (the answer comes as "speech.permission").
     */
    private fun listen(hold: Boolean): String {
        if (context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            // Asked from an activity only (a slot's window can't): elsewhere the mic isn't there until it's granted.
            val asker = activity ?: return "unavailable"
            asker.requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO), MIC_REQUEST)
            return "asked"
        }
        if (!speech.available) return "unavailable"
        speech.start(hold) { heard -> emit("speech.done", JSONObject().put("text", heard)) }
        return "started"
    }

    private var voice: dev.omalauncher.ui.VoiceSession? = null

    /**
     * A voice session ([dev.omalauncher.ui.VoiceSession]): [mode] "dictate" | "converse", [settings] Settings > voice's
     * values; its events go to the page as "voice.*" (voice.end last). One at a time: a new start ends the last.
     */
    private fun voiceStart(
        mode: String,
        settings: JSONObject?,
    ): String {
        if (context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            val asker = activity ?: return "unavailable"
            asker.requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO), MIC_REQUEST)
            return "asked"
        }
        if (dev.omalauncher.ui.VoiceSession.url(context).isEmpty()) return "unconfigured"
        voice?.cancel("${pageName()}: a new $mode session replaces it")
        val s =
            dev.omalauncher.ui.VoiceSession(context, dev.omalauncher.ui.VoiceProtocol.Mode.of(mode), voiceSettings(mode, settings), onEvent = { name, data ->
                emit(name, data)
            })
        voice = s
        s.begin()
        return "started"
    }

    /**
     * Settings > voice as stored (read on every start, so a change applies from the next session), the page's own fields
     * over it; a conversation uses the "voice" surface's brain, dictation the keyboard's.
     */
    private fun voiceSettings(
        mode: String,
        page: JSONObject?,
    ) = dev.omalauncher.ui.VoiceSettings.run { from(merged(stored(context), if (mode == "converse") "voice" else "keyboard", page)) }

    /** The answer to the mic permission request ([ShellActivity.onRequestPermissionsResult]). */
    fun micPermission(granted: Boolean) = emit("speech.permission", JSONObject().put("granted", granted))

    private fun aiMail() =
        JSONArray(AgentMail.recent.map { JSONObject().put("id", it.id).put("from", it.from).put("text", it.text).put("time", it.time).put("priority", it.priority) })

    /**
     * The agents at work: the tmux sessions (where agents run) of PowOS and of every host it has a link to (`powos
     * terms list`: the Mac over its existing ssh link, read in the background so this never waits on the network),
     * listed off the main thread and sent as "ai.sessions" - per session its host, name, windows, last activity (Unix
     * seconds), attached, the active pane's title (an agent's current task: Claude Code titles it), folder, command and
     * whether an agent runs in it - and each host's state as "ai.hosts". Only read; nothing is sent to them. A PowOS
     * without `powos terms` (an older rootfs): its own tmux only. Empty off PowOS's session.
     */
    private fun aiSessions() {
        if (!runtime.powosSession) return emit("ai.sessions", JSONArray())
        thread(name = "ai-sessions", isDaemon = true) {
            val terms = termsHosts()
            if (terms == null) {
                val list = ownTmuxSessions()
                main.post { emit("ai.sessions", list) }
                return@thread
            }
            val (hosts, list) = splitTerms(terms)
            main.post {
                emit("ai.hosts", hosts)
                emit("ai.sessions", list)
            }
        }
    }

    /** `powos terms list --json`'s hosts, or null from a PowOS without it. */
    private fun termsHosts(): JSONArray? {
        val out = StringBuilder()
        runCatching { Guest.run("powos terms list --json 2>/dev/null") { out.append(it).append('\n') } }
        return runCatching { JSONObject(out.toString().trim()).getJSONArray("hosts") }.getOrNull()
    }

    /** The hosts (each with its session count, without its sessions) and every host's sessions in one list. */
    private fun splitTerms(terms: JSONArray): Pair<JSONArray, JSONArray> {
        val list = JSONArray()
        val hosts = JSONArray()
        for (i in 0 until terms.length()) {
            val h = terms.getJSONObject(i)
            val sessions = h.optJSONArray("sessions") ?: JSONArray()
            for (j in 0 until sessions.length()) list.put(sessions.getJSONObject(j))
            h.remove("sessions")
            hosts.put(h.put("count", sessions.length()))
        }
        return hosts to list
    }

    /** PowOS's own tmux sessions, read directly (a PowOS without `powos terms`). */
    private fun ownTmuxSessions(): JSONArray {
        val format = listOf("session_name", "session_activity", "session_attached", "pane_title", "pane_current_path", "pane_current_command").joinToString("\t") { "#{$it}" }
        val lines = ArrayList<String>()
        runCatching { Guest.run("tmux list-sessions -F '$format' 2>/dev/null") { lines += it } }
        return JSONArray(
            lines.mapNotNull { line ->
                val f = line.split('\t')
                if (f.size < 6) return@mapNotNull null
                JSONObject()
                    .put("name", f[0])
                    .put("activity", f[1].toLongOrNull() ?: 0)
                    .put("attached", f[2] != "0")
                    .put("title", f[3])
                    .put("path", f[4])
                    .put("command", f[5])
            },
        )
    }

    /** Opens a terminal on tmux session [name] (an agent's), as the tile's picker would. */
    /**
     * The terminal picker's "+ new" (shell/ui/termpicker.tsx): a new detached tmux session on [host] (`powos terms new`,
     * over that host's link for another), named [name] or the first free term-N; its name, null when it wasn't made.
     * Off the main thread ([findIo]: another host's answer can take an ssh login).
     */
    private fun aiNewSession(
        host: String,
        name: String,
    ): String? {
        val ok = Regex("[A-Za-z0-9_.:-]+")
        require(host.matches(ok)) { "bad host: $host" }
        require(name.isEmpty() || name.matches(ok)) { "bad session name: $name" }
        val out = ArrayList<String>()
        val code = Guest.runOwn("powos terms new '$host'${if (name.isEmpty()) "" else " '$name'"} 2>/dev/null") { out += it.trim() }
        return out.lastOrNull { it.matches(ok) }.takeIf { code == 0 }
    }

    private fun aiAttach(name: String) {
        require(name.matches(Regex("[A-Za-z0-9_.:-]+"))) { "bad session name: $name" }
        runtime.terminal("tmux attach -t '$name'", name)
    }

    private fun aiChat() =
        JSONObject()
            .put("busy", PowosAiChat.busy)
            // The stop button: this host can stop a turn (ai.stop), and is stopping one now.
            .put("stoppable", true)
            .put("stopping", PowosAiChat.stopping)
            .put("items", JSONArray(PowosAiChat.items.map { it.json() }))
            .put("thread", PowosAiChat.thread?.json() ?: JSONObject.NULL)
            .put("queued", JSONArray(PowosAiChat.queued.map { it.json() }))
            .put("auth", PowosAiChat.auth)
            .put("signin", ClaudeSignIn.json())
            .put("install", ClaudeInstall.json())

    /**
     * [key]'s icon ("a:<key>" / "l:<id>"): its file's URL (ShellIcons), the same until the icon changes. One never
     * drawn yet is asked for by key - a 404 until the catalog has it, when the list comes again with its file.
     */
    private fun icon(key: String): String {
        val bitmap =
            when {
                key.startsWith("a:") -> runtime.androidApps.icons[key.removePrefix("a:")]
                key.startsWith("l:") -> runtime.linuxIcons[key.removePrefix("l:")]
                key.startsWith("w:") -> WebApps.icon(context, key.removePrefix("w:"))
                else -> null
            }
        return ShellIcons.url(key, bitmap) ?: "${ShellHost.ORIGIN}/_icon/${Uri.encode(key)}"
    }

    /** Recent keys still installed, in the page's form ("a:…" / "l:…"). */
    private fun installed(keys: List<String>): List<String> {
        val have = runtime.androidApps.apps.map { "a:${it.key}" }.toSet() + runtime.linuxApps.map { "l:${it.id}" } + WebApps.list(context).map { "w:${it.id}" }
        return keys.filter { it in have }
    }

    /**
     * The floating windows, top-most first: { id, pkg, label, minimised, away, app }. app is the shell's key of a PowOS
     * (Linux) app shown in the window (its task is PowOS's own, PowosWindowActivity: pkg says nothing), else absent.
     */
    private fun windows(): JSONArray =
        JSONArray(
            dev.omalauncher.system.WindowFrames.running.value.map {
                val linux = linuxApp(it.id, it.pkg, it.label)
                JSONObject().put("id", it.id).put("pkg", it.pkg ?: "").put("label", linux?.name ?: it.label).put("minimised", it.minimised).put("away", it.away)
                    .apply { if (linux != null) put("app", "l:${linux.id}") }
                    .apply { it.bounds?.let { b -> put("bounds", JSONArray(listOf(b.left, b.top, b.right, b.bottom))) } }
            },
        )

    /**
     * The PowOS app whose window task [id] shows (a task of PowOS's own package only), or null: by the app id KWin
     * gave the window (its desktop file name), else - none given (an X11 app without one) or none matching - by its
     * [caption]'s app name (KDE's captions end in " — <app>").
     */
    private fun linuxApp(
        id: Int,
        pkg: String?,
        caption: String?,
    ): dev.omalauncher.linux.LinuxApp? {
        if (pkg != context.packageName) return null
        val appId = andro.marchy.WindowTasks.appIdOfTask(id) ?: return null
        // The same app-of-window rule as web windows' (RunningApps.linuxAppOf: desktop id, else X11 class - Steam's
        // "steam", a Proton game's steam_app_<id>): a desktop-id-only match missed Steam's window, so a dock tap on
        // Steam (folded / web windows off: restoreLinux) started a SECOND Steam (the user 11-03).
        return RunningApps.linuxAppOf(runtime.linuxApps, appId) ?: byCaption(caption)
    }

    /** The PowOS app a window's [caption] names: all of it, or its last " — " / " - " part (Plasma itself left out). */
    private fun byCaption(caption: String?): dev.omalauncher.linux.LinuxApp? {
        val c = caption?.trim().orEmpty()
        if (c.isEmpty()) return null
        val tail = c.substringAfterLast(" — ").substringAfterLast(" - ")
        return runtime.linuxApps.firstOrNull { it.exec != dev.omalauncher.linux.PLASMA_COMMAND && (it.name.equals(c, true) || it.name.equals(tail, true)) }
    }

    /**
     * PowOS app [key]'s windows that are tasks (left from an app restart: KWin's "new windows as tasks" before home's page
     * was up) moved into web windows of home, when web windows take windows (WindowTasks.moveToWeb: unfolded, on, not
     * full screen). A raise of such a task sends KWin nothing, so [WindowTasks]' own move on KWin's show again never ran
     * for a launch: 11-08 00:58-01:39 Kate's task 2828 and Steam's 2815/2816 floated over home - ww-glue/ww-popups got no
     * web window, and Kate over home took the e2e's and window-bench's close-button taps. True: one moved (its web
     * window comes as "webwindows.adopt", which home's placeholder for the launch takes).
     */
    private fun moveLinuxToWeb(key: String): Boolean =
        dev.omalauncher.system.WindowFrames.running.value
            .filter { linuxApp(it.id, it.pkg, it.label)?.let { a -> "l:${a.id}" } == key }
            .map { andro.marchy.WindowTasks.moveToWeb(it.id) }
            .any { it }

    /** A PowOS app's floating window, if it has one (shown, minimised or on another page): brought back, its task. */
    private fun restoreLinux(key: String): Int? {
        val w = dev.omalauncher.system.WindowFrames.running.value.firstOrNull { linuxApp(it.id, it.pkg, it.label)?.let { a -> "l:${a.id}" } == key } ?: return null
        return w.id.takeIf { dev.omalauncher.system.WindowFrames.current?.restore(it) == true }
    }

    /**
     * Closes PowOS app [key] cleanly when it is a Steam game (the games tooling's own close, lib/game.sh `powos game
     * <appid> stop`: its launch chain TERMed, wineserver too) or Steam itself (`powos-app-quit --steam`: its games
     * closed, Steam asked to -shutdown, ended if it stays, and marked closed by the user so nothing starts it again). False for anything else: the page removes its tasks instead, as a
     * window's close button does. Runs in the PowOS session off the main thread; its result goes to logcat.
     */
    private fun closeApp(key: String): Boolean {
        if (!Guest.enabled) return false
        val app = runtime.linuxApps.firstOrNull { "l:${it.id}" == key } ?: return false
        val game = Regex("""rungameid/(\d+)""").find(app.exec)?.groupValues?.get(1)
        val steam = app.exec.trim().substringBefore(' ').substringAfterLast('/') == "steam"
        val command =
            when {
                game != null -> "timeout 20 powos game $game stop"
                // The switcher's quit for Steam (session/powos-app-quit): games closed, -shutdown, TERM fallback, and the
                // user-closed mark that keeps PowOS from starting it again until the user does.
                steam -> "timeout 60 powos-app-quit --steam"
                else -> return false
            }
        thread(name = "app-close", isDaemon = true) {
            val code = runCatching { Guest.runOwn(command) { Log.i("PowosShell", "close $key: $it") } }.getOrElse { -1 }
            Log.i("PowosShell", "close $key: exit $code")
        }
        return true
    }

    private fun android(key: String) = runtime.androidApps.apps.firstOrNull { "a:${it.key}" == key }

    /**
     * Apps running with no task of their own, for the switcher's "Running in background" (ui/recents.tsx): [{ key,
     * label, icon, frozen? }] - Android apps whose processes do work (BackgroundApps: Termux's session, a player), then
     * the PowOS session's Linux apps the sleep watcher tracks (RunningApps.linux: Steam in its tray). The page leaves out
     * those with a card (a Linux window's task is one). The owner's profile only: a work profile's app has its own stop.
     */
    private fun backgroundApps(): JSONArray {
        val own = runtime.androidApps.apps.filter { it.profile == null }
        val pkgs = dev.omalauncher.system.BackgroundApps.list(context, own.map { it.component.packageName }.toSet())
        val android = pkgs.mapNotNull { p -> own.firstOrNull { it.component.packageName == p } }.distinctBy { it.component.packageName }
        val out = android.map { JSONObject().put("key", "a:${it.key}").put("label", it.label).put("icon", icon("a:${it.key}")) }.toMutableList()
        val linux = RunningApps.shellMap(emptyList(), runtime.linuxApps)
        for (key in linux.keys()) {
            val app = runtime.linuxApps.firstOrNull { "l:${it.id}" == key } ?: continue
            out += JSONObject().put("key", key).put("label", app.name).put("icon", icon(key)).put("frozen", linux.optString(key) == "frozen")
        }
        return JSONArray(out)
    }

    /**
     * Stops background app [key]: an Android app force-stopped (BackgroundApps.stop), a Linux one closed as the app
     * menu's close does ([closeApp]: Steam asked to shut down, a game's launch chain ended). Only an app the list shows
     * now (BackgroundApps.filter: never PowOS, a system or persistent app), Steam's helpers or the session (powos-app-quit's list).
     */
    private fun stopBackground(key: String): Boolean =
        when {
            key.startsWith("l:") -> closeApp(key)
            key.startsWith("a:") ->
                // Only one the list shows now: never anything the filter keeps out, whatever the page asks.
                android(key)?.takeIf { it.profile == null }?.component?.packageName?.takeIf { p ->
                    p in dev.omalauncher.system.BackgroundApps.list(context, setOf(p))
                }?.let { dev.omalauncher.system.BackgroundApps.stop(context, it) } ?: false
            else -> false
        }

    private fun launch(
        key: String,
        fullScreen: Boolean = false,
    ) {
        runtime.usage.record(key)
        // Any launch: the switcher goes, what was launched is what shows (Switcher.launched).
        dev.omalauncher.system.Switcher.launched("launch $key")
        // Web windows on (unfolded): an app opened from another of PowOS's windows (the launcher overlay, Quick Tools,
        // the AI) opens as a web window on home, as home's own launch does (state.ts launch -> openWebWindow) - never
        // an Android freeform window with the old WindowFrames bar (the Phone app from the launcher, 2026-10-30).
        if (launchOnHome(key, fullScreen)) {
            runtime.usage.settle()
            return
        }
        // Home's page couldn't make the window a held launch asked for (WebWindowLaunch; its "webwindows.launch"
        // fallback is apps.launch): that launch (a notification's, a settings page) goes the old way, not the app's main screen.
        if (activity != null && android(key)?.let { WebWindowLaunch.refused(it.component.packageName) } == true) return
        when {
            // An app with a floating window already (shown or minimised): that window comes back, no second launch.
            key.startsWith("a:") ->
                android(key)?.let { app ->
                    // Brought back: home goes to the page it's on (windows.raised, ui/desktops.ts).
                    val id = dev.omalauncher.system.WindowFrames.current?.restoreApp(app.component.packageName)
                    if (id != null) emit("windows.raised", id) else runtime.androidApps.open(app, fullScreen)
                }
            // A PowOS app's floating window likewise (unfolded: its task floats, WindowTasks), else it opens.
            key.startsWith("l:") -> launchLinux(key)
            key.startsWith("w:") -> launchWeb(key)
        }
        // The strip shows it first next time home shows (the Compose launcher settles on stop, likewise).
        runtime.usage.settle()
    }

    /** A .pow web app [key] without web windows (folded, the setting off): its site's own task, full screen. */
    private fun launchWeb(key: String) {
        val app = WebApps.get(context, key.removePrefix("w:")) ?: return
        WebApps.opened(context, app.id)
        runCatching { context.startActivity(WebAppActivity.intent(context, app.url)) }.onFailure { Log.w(TAG, "launch $key: ${it.message}") }
    }

    /** PowOS app [key]: its floating window back, else it starts; one that can't start tells the pages why ("apps.launchfailed"). */
    private fun launchLinux(key: String) {
        // Its tasks into web windows first: their "webwindows.adopt" is the launch's window.
        if (moveLinuxToWeb(key)) {
            Log.i(TAG, "launch $key: its task moved into a web window")
            return
        }
        val raised = restoreLinux(key)
        val app = if (raised == null) runtime.linuxApps.firstOrNull { "l:${it.id}" == key } else null
        // Each way a tap goes, in logcat: Dolphin's 2026-10-30 21:00 tap left no trace of which one it took.
        Log.i(TAG, "launch $key: " + if (raised != null) "its window $raised came back" else if (app != null) "starting ${app.exec}" else "no such app")
        val failed = { why: String -> broadcast("apps.launchfailed", JSONObject().put("key", key).put("reason", why).toString()) }
        // Its window is a task of its own (over a full-screen game), not home's: the placeholder home's page put up goes.
        val asTask = { broadcast("apps.launchedastask", JSONObject().put("key", key).toString()) }
        when {
            raised != null -> {
                asTask()
                emit("windows.raised", raised)
            }
            // The page's placeholder says why at once, not "loading" for 20 s.
            app != null -> runtime.launch(app, asTask, failed)
            else -> failed("It isn't installed")
        }
    }

    /** Android app [key] ("a:") has a web window now (WebWindows.displayOfApp); other keys: false. */
    private fun hasWebWindow(key: String): Boolean =
        key.startsWith("a:") && android(key)?.let { WebWindows.displayOfApp(it.component.packageName) } != null

    /** Not home's bridge, web windows on: home's page asked to open [key] as a web window ("webwindows.launch"); false: not so here. */
    private fun launchOnHome(
        key: String,
        fullScreen: Boolean = false,
    ): Boolean {
        // A launcher drawer tap asks for full screen (state.ts drawerFullScreen): straight on, never home's web window -
        // unless the app has one already (it comes back there, as home's own launch does).
        if (fullScreen && !hasWebWindow(key)) return false
        // A Linux app too (LW3): home's page shows its placeholder window at once and launches it from there.
        if (activity != null || !(key.startsWith("a:") || key.startsWith("l:") || key.startsWith("w:")) || !dev.omalauncher.system.AppWindows.webDesktop(context)) return false
        val home = synchronized(live) { live.firstOrNull { it.activity != null } } ?: return false
        Log.i(TAG, "$key launched from an overlay: a web window on home")
        home.emit("webwindows.launch", JSONObject().put("key", key))
        return true
    }

    /** One of the shell's data files: a plain name, so the page can't reach outside its folder. */
    private fun store(name: String): File {
        require(name.matches(Regex("[A-Za-z0-9_.-]+")) && !name.startsWith(".")) { "bad store name: $name" }
        return File(data, "$name.json")
    }

    /** Each keyboard call's number: a show's re-asks ([raiseIme]) end at the next call. */
    private var imeAsk = 0

    /**
     * The IME asked for, then checked: a show in the same moment the page's field took the focus (the pull-up's search,
     * ui/overpull.ts) can reach the input method before the WebView's field does, and is dropped with no error
     * (2026-12-26: the field focused, no keyboard). Not up [IME_CHECK_MS] later: asked again, [left] times at most.
     */
    private fun raiseIme(imm: InputMethodManager, left: Int = 2) {
        val ask = imeAsk
        imm.showSoftInput(web, 0)
        if (left == 0) return
        main.postDelayed({
            val up = web.rootWindowInsets?.isVisible(WindowInsets.Type.ime()) != false
            if (ask != imeAsk || up || !web.hasWindowFocus()) return@postDelayed
            Log.i(TAG, "keyboard.show: not up after $IME_CHECK_MS ms, asked again")
            raiseIme(imm, left - 1)
        }, IME_CHECK_MS)
    }

    private fun keyboard(show: Boolean, terminal: Boolean = false) {
        val imm = context.getSystemService(Context.INPUT_METHOD_SERVICE) as InputMethodManager
        // A terminal's keys are Termux's (HomeWebView.terminalInput); any other field's, or none, the page's own.
        (web as? HomeWebView)?.terminalInput = show && terminal
        imeAsk++
        // An overlay's page (the pull-up panel over apps/desktop, Quick Tools): its own window must be the IME target -
        // home's focus (homeTyping below) has nothing to do with it, and lifting home's non-focusable flag from here
        // let WM hand the focus to home under the panel (2026-10-28: no keyboard in the pull-up panel's search).
        overlay?.let { o ->
            overlayKeyboard(o, show, imm)
            return
        }
        // Home is non-focusable while desktop windows show (FreeformTasks.homeFocusable): a text field lifts that.
        dev.omalauncher.system.FreeformTasks.homeTyping(context, show)
        if (show) {
            andro.marchy.WebWindowSource.homeTypes()
            web.requestFocus()
            if (web.hasWindowFocus()) {
                raiseIme(imm)
                return
            }
            // Desktop mode: a floating task (a terminal, Dolphin, Steam) keeps the input focus while home is tapped, so
            // Android serves the IME to that task and ignores ours - no keyboard. homeTyping above made home focusable
            // and every shown window task non-focusable, so WM's focus update hands the focus to home (the top
            // focusable task); the IME is shown once the window has it. No moveTaskToFront of home: in desktop mode
            // that is a TO_FRONT transition after which WM Shell re-raised the desktop's freeform tasks and the focus
            // went to a floating Linux window (PowosWindowActivity), hiding the IME (2026-10-28).
            Log.i(TAG, "keyboard.show without window focus: waiting for home's focus")
            val listener = object : android.view.ViewTreeObserver.OnWindowFocusChangeListener {
                override fun onWindowFocusChanged(hasFocus: Boolean) {
                    if (!hasFocus) return
                    web.viewTreeObserver.takeIf { it.isAlive }?.removeOnWindowFocusChangeListener(this)
                    web.requestFocus()
                    raiseIme(imm)
                }
            }
            web.viewTreeObserver.addOnWindowFocusChangeListener(listener)
            // Never wait forever: a focus that doesn't come drops the listener.
            main.postDelayed({ web.viewTreeObserver.takeIf { it.isAlive }?.removeOnWindowFocusChangeListener(listener) }, 1500)
            web.windowInsetsController?.show(WindowInsets.Type.ime())
        } else {
            imm.hideSoftInputFromWindow(web.windowToken, 0)
        }
    }

    /** The overlay page's keyboard: its own window becomes the IME target (see keyboard()). */
    private fun overlayKeyboard(o: dev.omalauncher.system.OverlaySlot, show: Boolean, imm: InputMethodManager) {
        val flags = o.typing(show)
        Log.i(TAG, "keyboard.show=$show in an overlay: $flags")
        if (!show) {
            imm.hideSoftInputFromWindow(web.windowToken, 0)
            return
        }
        web.requestFocus()
        if (web.hasWindowFocus()) {
            raiseIme(imm)
            return
        }
        // The window's focus follows its flag change: the IME is asked for once it has it.
        val listener = object : android.view.ViewTreeObserver.OnWindowFocusChangeListener {
            override fun onWindowFocusChanged(hasFocus: Boolean) {
                if (!hasFocus) return
                web.viewTreeObserver.takeIf { it.isAlive }?.removeOnWindowFocusChangeListener(this)
                web.requestFocus()
                raiseIme(imm)
            }
        }
        web.viewTreeObserver.addOnWindowFocusChangeListener(listener)
        main.postDelayed({ web.viewTreeObserver.takeIf { it.isAlive }?.removeOnWindowFocusChangeListener(listener) }, 1500)
        web.windowInsetsController?.show(WindowInsets.Type.ime())
    }

    /**
     * How the launcher's terminals look (PtyTerminal): text of [points] (null: the terminal text size) in CSS px, the
     * pad around it, Android's font scale (for a widget's textSize in sp), and the terminal font family, whose file
     * ShellActivity serves once PowOS's copy is fetched ("font": false until then; "term.style" says when it's there).
     * The terminal text size is PowTerm's (Termux's TerminalView: an em of the text size in sp, 12 by default), not
     * foot's rounded point size; "own" is whether the family is the user's choice (not the setting's default): the
     * page draws the system monospace, as PowTerm does, unless it is.
     */
    private fun terminalStyle(points: Double?): JSONObject {
        val font = runtime.terminalFont
        val metrics = context.resources.displayMetrics
        val fontScale = context.resources.configuration.fontScale
        val file = PtyTerminal.fontFile(context, font.family) { emit("term.style", null) }
        return JSONObject()
            .put("size", points?.let { font.pixels(it) / metrics.density } ?: (font.em * fontScale).toDouble())
            .put("own", font.family != Style.TERMINAL_FONT.default)
            .put("pad", font.padPixels / metrics.density)
            .put("fontScale", fontScale)
            .put("family", font.family)
            .put("font", file != null)
    }

    private fun clipboard() = context.getSystemService(ClipboardManager::class.java)

    private fun JSONArray.optStringOrNull(i: Int) = if (isNull(i)) null else getString(i)

    /**
     * The display state the page lays out by (shell/hosts/wide.ts), in dp: the window's size (not the page's, which can
     * lag a fold while hidden), the display id, rotation, and folded (the cover screen: under 600dp wide).
     */
    fun display(): JSONObject {
        val d = context.resources.displayMetrics.density
        val bounds = (activity?.windowManager ?: context.getSystemService(android.view.WindowManager::class.java)).currentWindowMetrics.bounds
        // No activity yet (the page asks before its window is attached): the application context has no display and
        // context.display threw ("system.display failed", razr fold 2026-11-08) - the default display then.
        val disp =
            activity?.display
                ?: runCatching { context.display }.getOrNull()
                ?: context.getSystemService(android.hardware.display.DisplayManager::class.java)?.getDisplay(android.view.Display.DEFAULT_DISPLAY)
        return JSONObject()
            .put("widthDp", Math.round(bounds.width() / d))
            .put("heightDp", Math.round(bounds.height() / d))
            .put("displayId", disp?.displayId ?: 0)
            .put("rotation", disp?.rotation ?: 0)
            .put("folded", bounds.width() / d < 600)
    }

    private var lastDisplay = ""

    /** [display] pushed as "system.display" when it changed (or [force]: on resume/visible). */
    fun pushDisplay(force: Boolean = false) {
        val now = runCatching { display() }.getOrNull() ?: return
        if (!force && now.toString() == lastDisplay) return
        if (now.toString() != lastDisplay) Log.i(DISPLAY_TAG, "display $now")
        lastDisplay = now.toString()
        emit("system.display", now)
    }

    /** Fold, unfold, rotation, another display: DisplayManager hears of all of them, hidden or not. */
    private val displayListener =
        object : android.hardware.display.DisplayManager.DisplayListener {
            override fun onDisplayAdded(displayId: Int) = pushDisplay()

            override fun onDisplayRemoved(displayId: Int) = pushDisplay()

            override fun onDisplayChanged(displayId: Int) = pushDisplay()
        }

    init {
        context.getSystemService(android.hardware.display.DisplayManager::class.java).registerDisplayListener(displayListener, main)
    }

    /**
     * The window's insets in CSS px, sent as "system.insets" when they change (the keyboard's included). [keepStatusRoom]
     * (home): the top keeps the status bar's room while it is hidden.
     */
    fun insets(
        w: WindowInsets,
        keepStatusRoom: Boolean = false,
    ) {
        val d = context.resources.displayMetrics.density
        val bars = w.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout())
        val ime = w.getInsets(WindowInsets.Type.ime())
        // TB1: home keeps the status bar's room while it is hidden (a maximised immersive window's or a game's): it never
        // re-lays out under a hidden or transient status bar - its windows' places and the revealed bar's top stay.
        val room = if (keepStatusRoom) w.getInsetsIgnoringVisibility(WindowInsets.Type.statusBars()).top else 0
        val top = maxOf(bars.top, room)
        val next =
            JSONObject()
                .put("top", top / d)
                .put("bottom", bars.bottom / d)
                .put("left", bars.left / d)
                .put("right", bars.right / d)
                .put("keyboard", ime.bottom / d)
        if (next.toString() == lastInsets.toString()) return
        lastInsets = next
        emit("system.insets", next)
    }

    /** [emit] now, on the main thread (a frame's worth of the switcher's drag: no extra hop). */
    fun emitNow(
        event: String,
        payload: String,
    ) {
        js("window.__powosHost && window.__powosHost.emit(${JSONObject.quote(event)}, $payload)")
    }

    fun emit(
        event: String,
        payload: Any?,
    ) {
        val json =
            when (payload) {
                null -> "null"
                is Map<*, *> -> JSONObject(payload).toString()
                else -> payload.toString()
            }
        main.post { js("window.__powosHost && window.__powosHost.emit(${JSONObject.quote(event)}, $json)") }
    }

    private fun respond(
        id: Int,
        result: Any?,
    ) {
        val json =
            when (result) {
                null, Unit -> "null"
                is String -> JSONObject.quote(result)
                is RawJson -> result.text
                else -> result.toString()
            }
        js(reply("resolve($id, $json)"))
    }

    /**
     * An answer to the page - dropped (counted in window.__powosLate) when the page that asked is gone: a reload with
     * calls in flight answered into the new page before its bridge.ts loaded, "Cannot read properties of undefined
     * (reading 'resolve')" (2026-10-20 01:51:37).
     */
    private fun reply(call: String) =
        "window.__powosHost && window.__powosHost.${call.substringBefore('(')} ? window.__powosHost.$call : (window.__powosLate = (window.__powosLate | 0) + 1)"

    private fun js(code: String) = web.evaluateJavascript(code, null)

    fun close() {
        health.close()
        if (activity != null) SystemFloat.stop(systemFloat)
        if (andro.marchy.WebWindowSource.host === linuxWindows) andro.marchy.WebWindowSource.host = null
        if (activity != null) andro.marchy.WebWindowSource.unhostIme(activity)
        if (webWindowsMade) webWindows.closeAll()
        runCatching { context.getSystemService(android.hardware.display.DisplayManager::class.java).unregisterDisplayListener(displayListener) }
        ShellWallpaper.onChange.remove(wallpaperChanged)
        privacy.unwatch(privacyChanged)
        runCatching { android.app.WallpaperManager.getInstance(context).removeOnColorsChangedListener(wallpaperColors) }
        dev.omalauncher.theme.ThemeStore.changeListeners.remove(themeChanged)
        dev.omalauncher.devices.LockAccess.listeners.remove(lockChanged)
        screens.close()
        appWidgets.unlisten(appWidgetEvents)
        remote.close()
        glasses.close()
        dev.omalauncher.AgentsSpool.forget(agentsView)
        quick.close()
        media.close()
        speech.cancel()
        voice?.cancel("${pageName()}: window closed")
        applyObserver.dispose()
        termViews.removeAll()
        runCatching { clipboard().removePrimaryClipChangedListener(clipChanged) }
        terminals.closeAll()
        scope.cancel()
    }

    /**
     * The shade's privacy row (ui/privacy.tsx): { now, items: [{ pkg, uid, app, icon, kinds: ["camera"|"screen"|"mic"|
     * "location"], active, ended, own }] } - one per app using one now, or that stopped within RecordingOps.GRACE_MS
     * (ended: when, epoch ms). app: its drawer label (else the package's label, else the package); icon: its drawer
     * icon or null; own: PowOS itself (dictation) - its chip stops it rather than opening a permission page.
     */
    private fun privacyList(): JSONObject {
        val items = JSONArray()
        for (chip in privacy.chips()) items.put(privacyItem(chip))
        return JSONObject().put("now", System.currentTimeMillis()).put("items", items)
    }

    private fun privacyItem(chip: dev.omalauncher.system.RecordingOps.Chip): JSONObject {
        val own = chip.pkg == context.packageName
        // Non-root: a capture Android names no app for (RecordingOps.ANONYMOUS) - said as such, no icon.
        if (chip.pkg == dev.omalauncher.system.RecordingOps.ANONYMOUS) {
            return JSONObject().put("pkg", chip.pkg).put("uid", chip.uid).put("app", "An app").put("icon", JSONObject.NULL)
                .put("kinds", JSONArray(chip.kinds.map { it.key })).put("active", chip.active)
                .put("ended", chip.ended ?: JSONObject.NULL).put("own", false).put("anonymous", true)
        }
        val user = android.os.UserHandle.getUserHandleForUid(chip.uid)
        val apps = runtime.androidApps.apps.filter { it.component.packageName == chip.pkg }
        val app = apps.firstOrNull { it.user == user } ?: apps.firstOrNull()
        val label = if (own) "PowOS" else app?.label ?: packageLabel(chip.pkg)
        return JSONObject()
            .put("pkg", chip.pkg)
            .put("uid", chip.uid)
            .put("app", label)
            .put("icon", app?.takeIf { !own }?.let { icon("a:${it.key}") } ?: JSONObject.NULL)
            .put("kinds", JSONArray(chip.kinds.map { it.key }))
            .put("active", chip.active)
            .put("ended", chip.ended ?: JSONObject.NULL)
            .put("own", own)
    }

    /** A package with no drawer entry (a system service): its own label, else its name. */
    private fun packageLabel(pkg: String): String {
        val pm = context.packageManager
        return runCatching { pm.getApplicationLabel(pm.getApplicationInfo(pkg, 0)).toString() }.getOrDefault(pkg)
    }

    /**
     * [pkg]'s page where its camera / mic / location permissions are (a privacy chip's tap): Android's app info, whose
     * Permissions entry is one tap on. The permission controller's own MANAGE_APP_PERMISSIONS screen would be the page
     * itself, but it takes GRANT_RUNTIME_PERMISSIONS, which PowOS isn't granted.
     */
    private fun openPermissions(pkg: String): Boolean =
        runCatching {
            context.startActivity(
                // The anonymous chip (pkg ""): Android's privacy settings, where its own dashboard names the app.
                (if (pkg.isEmpty()) android.content.Intent(android.provider.Settings.ACTION_PRIVACY_SETTINGS)
                else android.content.Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", pkg, null)))
                    .addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK),
            )
        }.onFailure { Log.w(TAG, "can't open $pkg's permissions", it) }.isSuccess

    /** Stored JSON, passed through as it is. */
    private class RawJson(
        val text: String,
    )

    init {
        synchronized(live) { live.add(this) }
    }

    /** Home's window (the launcher activity's), whichever shell window asked: the meter records from the status bar. */
    private fun homeWindow(): android.view.Window? = (activity as? ShellActivity ?: synchronized(live) { live.firstNotNullOfOrNull { it.activity as? ShellActivity } })?.window

    private fun broadcast(event: String, json: String, except: ShellBridge? = null) {
        val all = synchronized(live) { live.toList() }
        all.forEach { if (it !== except) it.emit(event, json) }
    }

    companion object {
        /** [event] to every open shell window (SearchSources: a permission answered). */
        fun broadcastAll(event: String, json: String) {
            val all = synchronized(live) { live.toList() }
            all.forEach { it.emit(event, json) }
        }

        /**
         * WebWindowLaunch: home's page asked for [pkg]'s web window ("webwindows.launch", as from the launcher overlay:
         * its frame shows at once; an open one comes up). False: no home page, or [pkg] has no drawer app.
         */
        /**
         * [event] to home's page (web windows on, folded or unfolded: a quick page's card, QuickPageRoute.decide): false -
         * no home page there, or web windows off (the caller's safety net runs).
         */
        fun showOnHome(
            context: Context,
            event: String,
            json: JSONObject,
        ): Boolean {
            val home = synchronized(live) { live.firstOrNull { it.activity != null } } ?: return false
            if (!WebWindows.on(context)) return false
            home.emit(event, json)
            return true
        }

        fun openOnHome(
            context: Context,
            pkg: String,
        ): Boolean {
            val home = synchronized(live) { live.firstOrNull { it.activity != null } } ?: return false
            val apps = home.runtime.androidApps.apps
            val app = apps.firstOrNull { it.component.packageName == pkg && it.profile == null } ?: apps.firstOrNull { it.component.packageName == pkg } ?: return false
            if (!dev.omalauncher.system.AppWindows.webDesktop(context)) return false
            home.emit("webwindows.launch", JSONObject().put("key", "a:${app.key}"))
            return true
        }

        /** The bridge calls that only touch files or re-serialize (perf.publish: the meter's own ~4 Hz cost): run by [callOffMain], never on the main thread. */
        private val OFF_MAIN = setOf("store.get", "store.set", "gallery.save", "perf.save", "perf.publish", "automations.actions", "system.tool")

        /**
         * Calls that are package manager lookups, answered from [lookups] (not [fileIo]: a store read mustn't wait on
         * them). qs.destinations: SettingsSearch's per-package getLaunchIntentForPackage / icons, 153 ms on the main
         * thread (perf-1793409701579); the same list, now built once per index/locale/app change (SettingsSearch.Key).
         */
        // speech.warm: the recognizers' package manager / settings lookups (and speech.json) ran on the main thread
        // and a 58 ms frame landed 54 ms after it (perf-1793456386286): looked up here; only the recognizer binding,
        // which Android requires on the main thread, is posted back there (NativeSpeech.warm).
        // quickpage.pages: a resolveActivity and an icon drawn per settings page (QuickPageCatalog).
        // search.contacts / search.files: ContentResolver queries (SearchSources), never on the main thread.
        private val LOOKUPS = setOf("search.contacts", "search.files", "search.state", "apps.local", "qs.destinations", "speech.warm", "quickpage.pages", "apps.background", "apps.stopBackground", "apps.shortcuts")
        private val lookups = java.util.concurrent.Executors.newSingleThreadExecutor { r -> Thread(r, "shell-lookups").apply { isDaemon = true } }

        /** The hub's network calls (devices.realm: up to 10 s on a slow LAN), on their own thread: never the UI's, nor a lookup's. */
        private val REALM = setOf("devices.realm", "devices.handoffTargets", "devices.handoff")
        private val realmIo = java.util.concurrent.Executors.newSingleThreadExecutor { r -> Thread(r, "shell-realm").apply { isDaemon = true } }

        /** Find my asks (devices.findMy): each waits up to 40 s for the other device's answer, so never on [realmIo]. */
        private val findIo = java.util.concurrent.Executors.newCachedThreadPool { r -> Thread(r, "shell-findmy").apply { isDaemon = true } }

        /** One thread for them all, so a page's set then get stay in that order. */
        private val fileIo = java.util.concurrent.Executors.newSingleThreadExecutor { r -> Thread(r, "shell-store").apply { isDaemon = true } }

        /** Every open shell window's bridge (weak: a closed window just drops out), for events meant for all of them. */
        private val live: MutableSet<ShellBridge> = java.util.Collections.newSetFromMap(java.util.WeakHashMap())

        /** SI1: the shared bar input ({text, hearing, gen, seq}, "bar.publish"), guarded by [live]'s lock; null until written. */
        private var barInput: JSONObject? = null

        /** The bar's text, at most (a long paste still syncs; the field never holds a book). */
        private const val BAR_TEXT_MAX = 8000

        private const val TAG = "PowosShell"

        /** Home's page started: the web windows' display helper this much later (after the page's own start work). */
        private const val HELPER_WARM_MS = 3_000L

        /** How long an asked-for keyboard has to come up before it is asked for again ([raiseIme]). */
        private const val IME_CHECK_MS = 300L

        /** The smallest width (dp) of a screen web windows open on: the unfolded inner screen (~820 dp; the cover ~400). */
        private const val WIDE_DP = 600

        /** A board task id, as the page's "works" / "still broken" may name one (apps/agents caps ids at 64). */
        private val VERDICT_TASK = Regex("[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}")

        /** A verdict's check line, at most (the user's reply on a "still broken" card). */
        private const val VERDICT_LINE_MAX = 300

        /** logcat tag of every display/fold push (and the page's wide/narrow switch, via its console). */
        private const val DISPLAY_TAG = "PowosDisplay"

        /** A task opened as a floating window is up over its grown card by then: the switcher's layer may go. */
        private const val WINDOW_UP_MS = 150L

        /** ShellActivity's request code for the mic permission. */
        const val MIC_REQUEST = 41
    }
}
