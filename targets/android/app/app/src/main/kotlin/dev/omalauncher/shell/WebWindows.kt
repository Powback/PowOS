package dev.omalauncher.shell

import android.app.ActivityOptions
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.ActivityInfo
import android.graphics.Rect
import android.hardware.display.DisplayManager
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import android.os.SystemClock
import android.provider.Settings
import android.view.InputDevice
import android.view.InputEvent
import android.view.MotionEvent
import android.view.SurfaceControl
import android.view.WindowManager
import android.webkit.WebView
import dev.omalauncher.system.HiddenApi
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedReader
import java.io.BufferedWriter
import java.io.InputStreamReader
import java.io.OutputStreamWriter

/**
 * Web windows: an Android app's window as an element of PowOS home (unfolded; on by default, `Settings.Global
 * powos_web_windows` = 0 turns it off). docs/WEB_WINDOWS.md, steps S1-S3.
 *
 * Why - the user, 2026-10-29: "its because we arent doing it natively inside powos. like the powos home typescript
 * should deal with the windows and their content", "it should be pinned to a page properly natively", "idk why you do
 * this overlay shit". So the window is home's: its position, size, page, z-order and title bar are DOM and state in the
 * page (shell/ui/webwindows.tsx); only its content is the app's.
 *
 * How:
 * - One TRUSTED VirtualDisplay per window, made by [WebWindowsHost] (a shell-uid helper: an app may not create a
 *   trusted display, and on an untrusted one the app's own launches escape to the user's screen - see there). Its
 *   output is a 1x1 ImageReader in the helper: the display stays on, the app runs at its full rate.
 * - The content is the display's MIRROR (IWindowManager.mirrorDisplay, READ_FRAME_BUFFER - the recents role): a layer
 *   tree showing the app's own buffers, so SurfaceFlinger composites the app at the element in the same frame the app
 *   commits (S0: the copy path is a frame later and applies night light twice).
 * - The window is an ELEMENT of home's page (docs/WEB_WINDOWS.md "Element model"; the user, 2026-10-30: "the whole way
 *   we integrate windows is still hacky, it needs to be handled properly fully inside the powos web ui"). Its title
 *   bar, buttons, edges, tile menu and dividers are DOM (shell/ui/webwindows.tsx). Only its CONTENT is native: one
 *   container layer per window (powos-ww-<id>) under one "powos-webwindows" layer, a child of home's own window
 *   surface BELOW home's buffer (layer -1, as a SurfaceView): the page is transparent exactly over the window's body,
 *   and every DOM element above the window (menus, popovers, other windows' bars, the dock) paints over it by DOM
 *   order. Every other window (launcher overlay, shade, PowOS AI, status bar, IME) is above home's whole tree.
 * - Geometry: each frame the page measures each window's body (after transforms: page swipes, the drawer's zoom),
 *   clipped by its ancestors and the screen, its visibility (off page, under an overlay, faded) and its DOM order, and
 *   sends "w.f" over its native port; it goes on the draw that shows that page frame ([FrameSync], the glass's
 *   binding), so the layer and the page's pixels change in one draw. Hidden: the layer, never its display's surface
 *   (that would STOP the app within ~40 ms, S0). A new body size resizes the display (VirtualDisplay.resize in the
 *   helper): the app lays out at its real pixel size.
 * - Input: the page's DOM hit test decides; a press on a body is forwarded ([forward]): Android injected on its
 *   display (v0), Linux the whole native gesture to KWin ([linuxClaim]).
 * - Mirrored and launched only once WM knows the display (mirrorDisplay says false for its first ~100 ms).
 * - Closed: the display's tasks removed (DESTROY_CONTENT_ON_REMOVAL alone leaves the task in recents), then the display.
 *
 * Android input (v0, until S4): the page forwards touches on the body ("webwindows.input"); they are injected on the
 * window's display - InputManager.injectInputEvent through reflection with MotionEvent.setDisplayId, else root
 * `input -d <id> motionevent`. Keyboard: the display's IME policy is the default display's.
 *
 * HACK: the root `input` fallback spawns a process per event (moves coalesced): taps work, drags are coarse. Real fix:
 * S4's injector (a persistent shell-uid helper holding INJECT_EVENTS - [WebWindowsHost] grows it).
 * HACK: IWindowManager.mirrorDisplay, the SurfaceControl() out-constructor, Transaction.setCornerRadius, the resize
 * fill's color layer (Builder.setEffectLayer, Transaction.setColor) and the task calls are hidden, reflected
 * ([HiddenApi]). Real fix: none public for an app (a platform-signed system module).
 * Task reconcile ([reconcile]): a task stack listener (FreeformTasks.listen) re-checks every Android window's display
 * on each task change; a window whose display had its app and is empty now (the app finished, its task moved to another
 * display or was re-parented - OnePlus' Open Canvas took Chrome off its display into com.oplus.pscanvas, then removed
 * it, 2026-10-30) is closed the bar's way ("webwindows.closed"), so no empty frame stays and the next launch of the app
 * makes a new window instead of raising the orphan.
 *
 * Linux windows (S6): KWin's "open" comes here instead of a PowosWindowActivity task ([linuxOpened], through
 * andro.marchy.WebWindowSource and ShellBridge's host); the window is the same container, frame, geometry and touches as
 * an Android app's, with KWin's per-window buffers drawn by the consumer into a layer of its own ([LinuxSource]) in the
 * mirror's place. Body touches go natively to KWin ([linuxInput]); the body size is KWin's window size ("size"); close
 * (its bar's or its switcher card's) is KWin's quit ([linuxGoes]). Not yet: popups as their own surfaces (S7), the
 * keyboard (SystemIME), title updates.
 *
 * Doesn't touch the freeform windows (system/WindowFrames.kt): with the setting off nothing here runs.
 */
class WebWindows(
    private val context: Context,
    private val web: WebView,
    sink: (String, Any?) -> Unit,
) {
    /**
     * Phase 2 (docs/WEB_WINDOWS.md "The host snapshot"): the snapshot's generation ([snapshot]), bumped on every state
     * change - a per-fact event ([bumps]), a window opened or dropped, a Linux offer made or taken.
     */
    private val generation = java.util.concurrent.atomic.AtomicLong(0)

    private val main = Handler(Looper.getMainLooper())

    /**
     * Plan 2.4: "webwindows.changed <generation>" to the page after a bump - at most one per main-loop turn (a burst of
     * bumps is one event, carrying the generation as it is when it goes out), never for moveresize/resend ([bumps]).
     * The page reads the snapshot on it (ui/webwindows.tsx rebuildFromHost). Posted, so a per-fact event emitted with
     * the bump always reaches the page first.
     */
    private val changedSignal = ChangedSignal({ main.post(it) }, { generation.get() }, sink)

    private fun changed() {
        generation.incrementAndGet()
        changedSignal.bumped()
        ControllerPad.frontChanged() // a window opened, closed or was minimised: the controls come or stand aside
    }

    /** Every event to the page; a state event moves the snapshot's generation on first. */
    private val emit: (String, Any?) -> Unit = { event, data ->
        if (bumps(event)) changed()
        sink(event, data)
    }

    private val dm = context.getSystemService(DisplayManager::class.java)
    private val wins = LinkedHashMap<Int, Win>()
    private var nextId = 1
    private val io by lazy { Handler(HandlerThread("powos-webwindows").apply { start() }.looper) }

    /**
     * Body touches' lines to the helper ([Helper.touch]) only (docs/WINDOWS_FIX_PLAN.md 1.2, C4): on [io] they queued
     * behind task polling, mirror retries, display resizes and the order check's dump - a hitch at the start of a drag.
     * One thread, so a window's touches stay in order; at display priority, as the frames they answer.
     */
    private val input by lazy { Handler(HandlerThread("powos-ww-input", android.os.Process.THREAD_PRIORITY_DISPLAY).apply { start() }.looper) }
    private val sync = FrameSync(web, "ww")

    private val helper = Helper()

    /**
     * RL1 (the user, 10-31 14:19: "my widgets A window behind my widgets."): home's page (re)loaded - its window list is
     * gone while these windows live on. Each is unclaimed until the new page names it in a "w.f" (it rebuilds its list
     * from [list] on load); one still unclaimed [CLAIM_MS] later has its layers hidden, never drawn without its frame.
     */
    fun pageStarted() {
        // RL0 (10-31 14:20, "the windows doesn't render again"): a new page's "w.f" frame ids start at 1 again; the
        // last page's count (f399) made FrameSync drop every new frame as old - no geometry, empty bodies.
        sync.reset()
        renderWatch.pageStarted(SystemClock.uptimeMillis())
        // N3d: the last page's overlay went with it; the new one says "w.o 1" again if one opens.
        overlayCommand("0")
        if (wins.isEmpty()) return
        wins.values.forEach { it.claimed = false }
        WindowLog.i(TAG, "page (re)loaded: ${wins.size} window(s) wait for the page to claim them (${wins.keys})")
        main.removeCallbacks(hideUnclaimedRun)
        main.postDelayed(hideUnclaimedRun, CLAIM_MS)
    }

    private val hideUnclaimedRun = Runnable { hideUnclaimed() }

    /**
     * The display helper started now, not at the first Android window: window-bench 11-07 (the window log since 11-01)
     * - an open that started the helper showed its app after 1044 ms p50 / 2472 ms p90 (36 of 121 opens: the first after
     * every app start), one with it running after 354 / 699 ms. Its app_process start was the open's slowest step.
     * Home's bridge calls it when its page starts unfolded and when the page asks whether web windows are on.
     */
    fun warmHelper() {
        io.post { helper.warm() }
    }

    /** Web windows off: the helper's spare display goes ([WebWindowsHost] "pool off"); a stopped helper has none. */
    fun coolHelper() {
        io.post { helper.poolOff() }
    }

    /** Main thread: every window the page hasn't claimed since its load, hidden (layers only; its app keeps running). */
    private fun hideUnclaimed() {
        val left = wins.values.filter { !it.claimed && !it.closed && it.container.isValid && !it.linuxFull }
        if (left.isEmpty()) return
        val t = SurfaceControl.Transaction()
        left.forEach { it.shown = false; t.setVisibility(it.container, false) }
        t.apply()
        publishBars()
        WindowLog.w(TAG, "page reload: window(s) ${left.map { it.id }} not claimed in $CLAIM_MS ms: hidden until the page claims them")
    }

    /**
     * RL1: the host's live windows for a (re)loaded page ("webwindows.list"): each one's id, app key and label
     * ([appOf]: an Android window's component -> its drawer key and name), display, task, state ("floating",
     * "minimised", "full") and, once the page placed it, its frame and body (viewport CSS px) - the page rebuilds its
     * list from it. Tilings and stacks are the page's alone: they come back as floating windows at their last frames.
     */
    fun list(appOf: (ComponentName) -> Pair<String, String>?): JSONArray {
        val out = JSONArray()
        val at = IntArray(2).also(web::getLocationInWindow)
        val dpr = lastDpr.takeIf { it > 0f } ?: density()
        wins.values.filter { !it.closed }.forEach { out.put(listed(it, appOf, at, dpr)) }
        return out
    }

    /**
     * Phase 2: the host snapshot ("webwindows.list" true; docs/WEB_WINDOWS.md "The host snapshot"): [list]'s windows,
     * the KWin windows offered and not opened yet ([pendingLinux]) and the generation they were read at. Main thread.
     */
    fun snapshot(appOf: (ComponentName) -> Pair<String, String>?): JSONObject =
        withLayouts(snapshotJson(generation.get(), list(appOf), pendingLinux) { kwin, game -> pageOwnFrame(andro.marchy.WebWindowSource.ownFrame(kwin), game) }, layouts)

    /**
     * Plan 2.3: the page's own layout records (docs/WEB_WINDOWS.md "The host snapshot"), per window and per home page,
     * stored as the page wrote them and never read here. Not state: writing one moves no generation.
     */
    private val layouts = LayoutRecords()

    /** "webwindows.layout": window [id]'s record ([record] null or "": none). False: no such window. */
    fun layout(
        id: Int,
        record: String?,
    ): Boolean = wins[id]?.takeIf { !it.closed } != null && layouts.window(id, record)

    /** "webwindows.pageLayout": home page [page]'s record (its tiling and tab groups; null or "": none). */
    fun pageLayout(
        page: Int,
        record: String?,
    ): Boolean = layouts.page(page, record)

    /** [listed]'s key and label of Android window [w]: a quick page's ("q:<token>"), else its app's. */
    private fun keyLabel(
        w: Win,
        appOf: (ComponentName) -> Pair<String, String>?,
    ): Pair<String, String> =
        w.quick?.let { QuickPageRoute.key(it) to (QuickPages.entry(it)?.label ?: w.component.packageName) }
            ?: w.desktop
            ?: w.web?.let { url -> WebApps.idOf(url)?.let { id -> "w:$id" to (WebApps.get(context, id)?.name ?: id) } }
            ?: appOf(w.component) ?: ("a:${w.component.packageName}" to w.component.packageName)

    /** [list]'s entry for [w]: geometry from window px ([at]: the WebView's place) to CSS px by [dpr]. */
    private fun listed(
        w: Win,
        appOf: (ComponentName) -> Pair<String, String>?,
        at: IntArray,
        dpr: Float,
    ): JSONObject {
        fun css(r: Rect) = JSONObject().put("left", (r.left - at[0]) / dpr).put("top", (r.top - at[1]) / dpr).put("width", r.width() / dpr).put("height", r.height() / dpr)
        val src = w.linux
        val (key, label) = src?.let { it.offer.key to it.offer.label } ?: keyLabel(w, appOf)
        val o = JSONObject().put("id", w.id).put("key", key).put("label", label).put("display", w.displayId).put("task", w.taskId).put("state", listedState(w)).put("live", w.live)
        if (w.zoom != 1.0) o.put("zoom", w.zoom)
        if (src != null) o.put("kwin", src.kwin).put("ownFrame", pageOwnFrame(andro.marchy.WebWindowSource.ownFrame(src.kwin), src.offer.game))
        src?.failed?.let { o.put("failed", it) }
        w.geo?.let { g -> o.put("frame", css(g.frame)).put("body", css(g.body)).put("maximised", g.maximised) }
        return o
    }

    private fun listedState(w: Win): String =
        when {
            w.full || w.linuxFull -> "full"
            w.pip -> "pip"
            w.leftAt != 0L || w.minimised -> "minimised"
            else -> "floating"
        }

    /** On by default (the board's "switch on", 11-01); `settings put global powos_web_windows 0` turns it off. */
    fun enabled(): Boolean = on(context)

    private val displayListener =
        object : DisplayManager.DisplayListener {
            override fun onDisplayAdded(displayId: Int) {}

            // The screen's size changed (fold, rotate): the helper's spare display follows it (sent only on a change).
            override fun onDisplayChanged(displayId: Int) {
                if (displayId == android.view.Display.DEFAULT_DISPLAY) io.post { helper.pool() }
            }

            override fun onDisplayRemoved(displayId: Int) {
                wins.values.firstOrNull { it.displayId == displayId }?.let { w ->
                    WindowLog.i(TAG, "display $displayId removed: window ${w.id} closed")
                    drop(w, released = true)
                }
            }
        }

    private val reconcileRun = Runnable { reconcile() }

    /** Stops the task stack listener ([reconcile]); null where it can't be registered. */
    private val stopTasks: (() -> Unit)? =
        dev.omalauncher.system.FreeformTasks.listen {
            pipSoon()
            main.post { scheduleReconcile() }
        }

    /** One [pipCheck] pass queued on [io] (the listener fires in bursts: one read per burst, never a delay). */
    private val pipPending = java.util.concurrent.atomic.AtomicBoolean(false)

    /**
     * PP1 (the user, 11-01 15:48: "when I press PiP in Calculator, the PowOS title bar still sticks around"): on the
     * task change itself, not [RECONCILE_MS] later - a window whose app went to Android's PiP or a floating window by
     * itself drops its frame at once ([pipEnter]); one whose PiP was expanded is back in it ([pipLeave]). Any thread.
     */
    private fun pipSoon() {
        if (wins.isEmpty() || !pipPending.compareAndSet(false, true)) return
        io.post {
            pipPending.set(false)
            @Suppress("DEPRECATION")
            val running = runCatching { context.getSystemService(android.app.ActivityManager::class.java).getRunningTasks(MAX_TASKS) }.getOrNull() ?: return@post
            runCatching { wins.values.toList() }.getOrNull()?.filter { it.linux == null && it.displayId >= 0 && it.leftAt == 0L }?.forEach { w ->
                followedTask(w, running)?.let { pipCheck(w, it) }
            }
        }
    }

    /**
     * On [io]: [w]'s task [t] went to PiP / the user's own floating window on display 0 ([pipStep] ENTER) or came back
     * from it (LEAVE): acted on; true while [w] is in PiP or just changed ([follow] stops there), false: not PiP's.
     */
    private fun pipCheck(
        w: Win,
        t: android.app.ActivityManager.RunningTaskInfo,
    ): Boolean {
        val display = WebWindowDisplays.displayOf(t)
        val mode = modeOf(t)
        val main = display == android.view.Display.DEFAULT_DISPLAY
        val float = main && (mode == WINDOWING_MODE_FREEFORM || mode == WINDOWING_MODE_ZOOM) && dev.omalauncher.system.FreeformTasks.isNativeFloat(t.taskId, mode)
        val at = if (display == w.displayId) At.OWN else if (main) At.MAIN else At.ELSEWHERE
        when (pipStep(w.pip, at, mode, float)) {
            Pip.ENTER -> pipEnter(w, t.taskId, "display $display mode $mode")
            Pip.LEAVE -> pipLeave(w, t.taskId, display)
            null -> return w.pip
        }
        return true
    }

    /** On [io]: [w]'s app is Android's PiP / floating window now: its frame and bar gone at once, its card says PiP. */
    private fun pipEnter(
        w: Win,
        task: Int,
        where: String,
    ) {
        if (w.closed || w.pip) return
        w.pip = true
        w.followed = null
        WebWindowDisplays.pip(task, w.id, true)
        WindowLog.i(TAG, "window ${w.id} (${w.component.packageName}): its app's task $task left it by itself ($where: PiP / floating): frame dropped, tracked as PiP")
        main.post {
            hideFrame(w)
            if (!w.closed) emit("webwindows.pip", mapOf("id" to w.id, "on" to true))
        }
    }

    /** On [io]: [w]'s PiP expanded (full screen on display 0, or back on its display): back in its window, shown. */
    private fun pipLeave(
        w: Win,
        task: Int,
        display: Int,
    ) {
        if (w.closed || !w.pip) return
        val ok = display == w.displayId || moveTask(task, w.displayId)
        WindowLog.i(TAG, "window ${w.id}: its PiP (task $task, display $display) expanded: back in its window ($ok)")
        if (!ok) return
        w.pip = false
        w.followed = null
        WebWindowDisplays.pip(task, w.id, false)
        // Back in its window = shown: a minimise while it was in PiP ends here too, as backNow's does (11-11, 3.3 suspect
        // 1: it stayed listed "minimised" and the snapshot could hide the window the user just expanded).
        minimisedIs(w, false)
        main.post { if (!w.closed) emit("webwindows.pip", mapOf("id" to w.id, "on" to false)) }
    }

    /** A task changed (main thread): one [reconcile] [RECONCILE_MS] after the last change of a burst. */
    private fun scheduleReconcile() {
        if (wins.isEmpty()) return
        main.removeCallbacks(reconcileRun)
        main.postDelayed(reconcileRun, RECONCILE_MS)
    }

    /**
     * Main thread: each Android window's display read on [io]; one that had its app and is empty now is checked again
     * [ORPHAN_CONFIRM_MS] later (a trampoline activity, a move in progress) and, still [orphaned], closed - the frame never
     * outlives its task.
     */
    private fun reconcile() {
        tick()
        val all = wins.values.filter { it.linux == null && !it.closed }
        val ws = all.filter { it.displayId >= 0 }
        // Any state (tiled, a hidden tab, full screen, minimised, no display): a known task that is gone closes it.
        val tasked = all.filter { it.displayId < 0 && it.taskId >= 0 }
        if (ws.isEmpty() && tasked.isEmpty()) return
        // A window minimised as a home gesture (MN1: its task left for display 0 / PiP) is checkLeft's, not follow's.
        io.post { reconcileNow(ws, tasked) }
    }

    /** [reconcile]'s next run [HEARTBEAT_MS] on, and the host's window ids to the page (its model agrees: no stale entry in "w.f"). */
    private fun tick() {
        main.removeCallbacks(heartbeat)
        if (wins.isNotEmpty()) main.postDelayed(heartbeat, HEARTBEAT_MS)
        emit("webwindows.alive", org.json.JSONArray(wins.keys.toList()))
        watchSoon()
    }

    // ---- the render watchdog: live windows with no page geometry ([RenderWatch]) ---------------------------------------

    private val renderWatch = RenderWatch()

    /** The last applied "w.f" (uptime ms, and wall-clock ms for the log; 0: none yet). Main thread ([apply]). */
    private var lastFrameAt = 0L
    private var lastFrameWall = 0L

    /** Home's page on a lit screen: its frames run, so a live window with no geometry is a stall, not a pause. */
    private fun homeShown(): Boolean =
        web.isShown && web.windowVisibility == android.view.View.VISIBLE && !underSwitcher && !pageQuiet &&
            context.getSystemService(android.os.PowerManager::class.java).isInteractive

    /**
     * The watch's own beat, every [RenderWatch.WATCH_MS] while there are windows (the reconcile heartbeat's 2 s made its
     * steps 2 s apart: 10-31 15:37 ~9 s to recover). Started by [tick]; it stops when the last window goes.
     */
    private var watching = false
    private val watcher =
        Runnable {
            watching = false
            watch()
            watchSoon()
        }

    private fun watchSoon() {
        if (watching || wins.isEmpty()) return
        watching = true
        main.postDelayed(watcher, RenderWatch.WATCH_MS)
    }

    /** Main thread, every [RenderWatch.WATCH_MS] while there are windows ([watcher]): [RenderWatch]'s step, acted on. */
    private fun watch() {
        val now = SystemClock.uptimeMillis()
        // Only windows the page draws: a minimised (dock, or left by the home gesture) or PiP one gets no "w.f".
        val live = wins.values.count { RenderWatch.owesGeometry(it.live, it.closed, it.full || it.linuxFull || it.pip || it.minimised || it.leftAt != 0L) }
        when (renderWatch.step(now, live, homeShown(), lastFrameAt)) {
            RenderWatch.Act.NONE -> Unit
            // Quiet: the page sends only changed geometry, so an idle second is normal; a working page answers this.
            RenderWatch.Act.PROBE -> emit("webwindows.resend", 0)
            // The rebind: the windows' root onto home's current surface, the WebView's visibility poked, and resent.
            RenderWatch.Act.STALL -> stallRebind(now, live)
            RenderWatch.Act.RELOAD -> stallReload(now, live)
        }
    }

    /**
     * Memory pressure (11-02 05:07: the idle phone at ~49 MB free, the low-memory killer firing; the page slowed, the
     * watchdog reloaded it, the reload allocated a new page - the next stall): the watch rebinds but never reloads for
     * [RenderWatch.PRESSURE_MS] ([RenderWatch.trimmed]); the windows keep their layers and last geometry, and the
     * page's own buffers are Chromium's to release (the WebView gets the same callback). UI_HIDDEN is not pressure.
     */
    private val trimWatch =
        object : android.content.ComponentCallbacks2 {
            override fun onTrimMemory(level: Int) {
                if (!RenderWatch.isPressure(level)) return
                main.post {
                    renderWatch.trimmed(SystemClock.uptimeMillis())
                    if (wins.isNotEmpty()) WindowLog.w(TAG, "memory trim (level $level): ${wins.size} window(s) keep their geometry; no page reload for ${RenderWatch.PRESSURE_MS / 1000}s")
                }
            }

            // A rotation / fold: every full-screen Linux window follows the screen ([refillFull]).
            override fun onConfigurationChanged(newConfig: android.content.res.Configuration) {
                // KWin's output (Xwayland's root, Wine's monitor) first, then the windows' sizes: a window resized
                // before its root no longer covers it and Wine takes it out of full screen (Besiege, 11-07 03:15).
                andro.marchy.WindowTasks.tellScreen(context)
                main.post { refillFull("configuration change") }
                main.postDelayed({ refillFull("configuration settled") }, FULL_REFIT_SETTLE_MS)
            }

            @Deprecated("Deprecated in Java")
            override fun onLowMemory() = onTrimMemory(android.content.ComponentCallbacks2.TRIM_MEMORY_COMPLETE)
        }

    /** The rebind: the windows' root onto home's current surface, the WebView's visibility poked, and resent. */
    private fun stallRebind(
        now: Long,
        live: Int,
    ) {
        val pressure = if (renderWatch.underPressure(now)) " (memory pressure: no reload)" else ""
        WindowLog.w(TAG, "RENDER STALL: $live live window(s), no geometry for ${stallFor(now)} (last w.f at ${lastFrameText()}): rebind$pressure")
        pokeVisibility("render stall")
        for (w in wins.values.toList()) consumerCheck(w, "render stall")
        if (!reattach(null, "render stall")) resend("render stall")
    }

    private fun stallFor(now: Long) = if (lastFrameAt == 0L) "ever" else "${(now - lastFrameAt) / 1000}s"

    private fun lastFrameText() =
        if (lastFrameWall == 0L) "never" else java.text.SimpleDateFormat("HH:mm:ss.SSS", java.util.Locale.US).format(java.util.Date(lastFrameWall))

    /** Still no geometry after the stall's resend: reported (`powos shell errors`, the manager) and home's page reloaded. */
    private fun stallReload(
        now: Long,
        live: Int,
    ) {
        val why = "web windows render empty: $live live window(s), no geometry for ${stallFor(now)} (last w.f at ${lastFrameText()}), a resend unanswered: home reloaded"
        WindowLog.e(TAG, "RENDER STALL: $why")
        ShellErrors.report(context, "home", JSONObject().put("kind", "render-stall").put("message", why).put("ready", true).toString())
        web.reload()
    }

    /** On [io]: [reconcile]'s reads for Android windows [ws]. */
    private fun reconcileNow(
        ws: List<Win>,
        tasked: List<Win> = emptyList(),
    ) {
        @Suppress("DEPRECATION")
        val running = runCatching { context.getSystemService(android.app.ActivityManager::class.java).getRunningTasks(MAX_TASKS) }.getOrNull()
        // A window whose app's task is gone closes, whatever state it is in (on its display, full screen, minimised,
        // removed by PowOS itself or anyone else): the frame never outlives its task.
        running?.let { r -> (ws + tasked).filter { taskDead(it, r) }.forEach { w -> io.postDelayed({ confirmDead(w) }, DEAD_CONFIRM_MS) } }
        ws.filter { it.leftAt == 0L }.forEach { if (running == null || !follow(it, running)) checkOrphan(it) }
        ws.filter { it.leftAt != 0L }.forEach(::checkLeft)
    }

    /** While there are windows, a [reconcile] at least every [HEARTBEAT_MS]: a missed task change never leaves a ghost. */
    private val heartbeat = Runnable { reconcile() }

    /**
     * On [io]: [w]'s app's task (known: [Win.taskId]) is in no running task and its display holds none - its app is
     * gone, wherever the window had it (its display, full screen on display 0, minimised / PiP). Not while adopting.
     */
    private fun taskDead(
        w: Win,
        running: List<android.app.ActivityManager.RunningTaskInfo>,
    ): Boolean {
        if (w.closed || w.adopt >= 0 || w.taskId < 0) return false
        if (running.any { it.taskId == w.taskId }) return false
        return w.displayId < 0 || tasksOn(w.displayId) == 0
    }

    /** On [io]: task [id] is still running somewhere (unknown: true; removing a task that is gone is a no-op). */
    private fun taskAlive(id: Int): Boolean {
        @Suppress("DEPRECATION")
        val running = runCatching { context.getSystemService(android.app.ActivityManager::class.java).getRunningTasks(MAX_TASKS) }.getOrNull() ?: return true
        return running.any { it.taskId == id }
    }

    /** On [io]: [taskDead] still true [DEAD_CONFIRM_MS] later - the window closed the bar's way (main thread). */
    private fun confirmDead(w: Win) {
        @Suppress("DEPRECATION")
        val running = runCatching { context.getSystemService(android.app.ActivityManager::class.java).getRunningTasks(MAX_TASKS) }.getOrNull() ?: return
        if (!taskDead(w, running)) return
        val task = w.taskId
        main.post {
            if (w.closed) return@post
            WindowLog.i(TAG, "window ${w.id} (${w.component.packageName}${stateOf(w)}): its app's task $task is gone (removed by ${dev.omalauncher.system.Tasks.removedBy(task)}): window closed")
            WebWindowDisplays.fullScreen(task, w.id, false)
            // Nothing left to remove: its task is gone already.
            w.full = false
            w.leftAt = 0L
            drop(w)
        }
    }

    /** The Android window that holds (or held) task [taskId], whatever its state: the stale-map fallback of [closeForTask]. */
    internal fun windowOfTask(taskId: Int): Int? =
        if (taskId < 0) null else runCatching { wins.values.toList() }.getOrNull()?.firstOrNull { it.linux == null && !it.closed && it.taskId == taskId }?.id

    /**
     * On [io] (WM1): [w]'s app's task, wherever the system or the app took it - OnePlus' "Floating window" (its "..."
     * menu, WINDOWING_MODE_ZOOM) or freeform, PiP, a split, full screen, on display 0 or in the window's own display -
     * followed by the window, never left as an empty frame beside a native window ([followOf]): floating -> back on its
     * display, full screen there, the same window at its place and size; full screen / split on display 0 -> the
     * window's full-screen state; PiP -> minimised (the frame hidden). True: the task is alive and the window holds it
     * (no orphan check); false: not this window's to follow (gone, another display) - [checkOrphan] decides.
     * Its task is learned from its display while it's there ([Win.taskId]).
     */
    private fun follow(
        w: Win,
        running: List<android.app.ActivityManager.RunningTaskInfo>,
    ): Boolean {
        val t = followedTask(w, running) ?: return false
        // PP1: PiP or the user's own floating window (D1: OnePlus' Floating window on display 0, picked on purpose) is
        // the app leaving its window by itself - tracked as PiP, never pulled back, back in the window when expanded;
        // never an empty frame left on home.
        if (pipCheck(w, t)) return true
        val display = WebWindowDisplays.displayOf(t)
        val mode = modeOf(t)
        val act = followOf(display == w.displayId, display == android.view.Display.DEFAULT_DISPLAY, mode)
        if (act == null) {
            if (display == w.displayId) w.followed = null
            return display == w.displayId
        }
        val key = "$display/$mode"
        if (w.followed == key) return true
        w.followed = key
        WindowLog.i(TAG, "window ${w.id} (${w.component.packageName}): its task ${t.taskId} went to display $display mode $mode by the system or the app: $act")
        followNow(w, t.taskId, act)
        return true
    }

    /** On [io]: [w]'s app's task in [running] (learned from its display while it's there), or null: none to follow. */
    private fun followedTask(
        w: Win,
        running: List<android.app.ActivityManager.RunningTaskInfo>,
    ): android.app.ActivityManager.RunningTaskInfo? {
        if (w.closed || w.full || w.adopt >= 0) return null
        val mine = running.filter { WebWindowDisplays.displayOf(it) == w.displayId }
        if (mine.none { it.taskId == w.taskId }) mine.firstOrNull()?.let { w.taskId = it.taskId }
        val task = w.taskId
        if (task < 0 || WebWindowDisplays.fullScreenWindow(task) == w.id) return null
        return running.firstOrNull { it.taskId == task }
    }

    /** On [io]: [follow]'s [act] for [w]'s [task]. */
    private fun followNow(
        w: Win,
        task: Int,
        act: Follow,
    ) {
        when (act) {
            Follow.BACK -> followBack(w, task)
            Follow.FULL -> {
                // As fullScreenNow, but the system already put it there: the window hidden, held as its full-screen app.
                main.post { hideFrame(w) }
                WebWindowDisplays.fullScreen(task, w.id, true)
                announce(w, true)
            }
            Follow.PIP -> pipEnter(w, task, "PiP")
        }
    }

    /** On [io]: [w]'s floating [task] back on its display, full screen there; the window shown where it was. */
    private fun followBack(
        w: Win,
        task: Int,
    ) {
        val ok = moveTask(task, w.displayId)
        WindowLog.i(TAG, "window ${w.id}: task $task followed back onto its display ${w.displayId}: $ok")
        if (!ok) {
            w.followed = null
            return
        }
        main.post { if (!w.closed) emit("webwindows.show", w.id) }
    }

    /** Main thread: [w]'s container hidden at once (the page drops it from "w.f" a frame later). */
    private fun hideFrame(w: Win) {
        if (w.container.isValid) SurfaceControl.Transaction().setVisibility(w.container, false).apply()
        w.shown = false
    }

    /** Task [t]'s windowing mode (WindowConfiguration, hidden: reflected), or 0 (undefined/unreadable). */
    private fun modeOf(t: android.app.TaskInfo): Int =
        runCatching {
            HiddenApi.allow()
            val c = android.app.TaskInfo::class.java.getField("configuration").get(t) as android.content.res.Configuration
            val wc = android.content.res.Configuration::class.java.getField("windowConfiguration").get(c)!!
            wc.javaClass.getMethod("getWindowingMode").invoke(wc) as Int
        }.getOrDefault(0)

    /** On [io]: [w]'s display read; empty after it had its app: read again [ORPHAN_CONFIRM_MS] later ([confirmOrphan]). */
    private fun checkOrphan(w: Win) {
        val n = tasksOn(w.displayId)
        if (n != null && n > 0) {
            w.landed = true
            fillDisplay(w)
        }
        if (gone(w, n)) io.postDelayed({ confirmOrphan(w) }, ORPHAN_CONFIRM_MS)
    }

    /** On [io]: [w]'s display still empty - the window closed the bar's way (main thread). */
    private fun confirmOrphan(w: Win) {
        val again = tasksOn(w.displayId)
        if (!gone(w, again)) return
        main.post {
            if (!gone(w, again)) return@post
            WindowLog.i(TAG, "window ${w.id} (${w.component.packageName}): its app's task left display ${w.displayId} (finished, moved to another display or re-parented): window closed")
            drop(w)
        }
    }

    private fun gone(
        w: Win,
        tasks: Int?,
    ): Boolean {
        val held = w.full || w.adopt >= 0 || (w.taskId >= 0 && WebWindowDisplays.fullScreenWindow(w.taskId) == w.id)
        return orphaned(w.closed, w.landed, held, tasks)
    }

    init {
        current = this
        runCatching { dm.registerDisplayListener(displayListener, main) }
        context.applicationContext.registerComponentCallbacks(trimWatch)
        // Every touch on home, watched (never taken): a Linux body the page pressed gets the whole gesture natively.
        (web as? HomeWebView)?.touchHook = ::onTouch
    }

    private fun density() = context.resources.displayMetrics.density

    private val dpi get() = context.resources.displayMetrics.densityDpi

    /** A new window's display dpi ([WindowDpi]): the desktop density on the unfolded screen. */
    private fun windowDpi(pkg: String): Int {
        val m = context.resources.displayMetrics
        return WindowDpi.of(m.densityDpi, minOf(m.widthPixels, m.heightPixels), pkg)
    }

    /** One window: its container layer, its display (-1 until the helper made it), its mirror (once WM knows the display). */
    /** What [make]'s window shows besides its app: a quick page's token, or an installed web app's URL ([openWeb]). */
    private class Made(val quick: String? = null, val web: String? = null, val desktop: Pair<String, String>? = null)

    private class Win(
        val id: Int,
        val component: ComponentName,
        val container: SurfaceControl,
        /** The display's size, px (what it was made or last resized to). */
        var w: Int,
        var h: Int,
        /** Its display's dpi at content zoom 1 ([WindowDpi.of]): fixed from its creation. */
        val baseDpi: Int,
    ) {
        /** A quick page's token (QuickPages; ui/quickpage.tsx), null: an app's window. Never reused for an app launch. */
        var quick: String? = null

        /** An installed `.pow` web app's URL (WebApps; [openWeb]): its window shows WebAppActivity on it, null: an app's. */
        var web: String? = null

        /** Plasma's desktop ([openDesktop]): its drawer key and name ("l:org.powos.plasma"), null: an app's window. */
        var desktop: Pair<String, String>? = null

        /** TS1: its content zoom (the user's pinch, [zoom]) and its display's dpi at it ([WindowDpi.zoomed]): every resize at it. */
        var zoom = 1.0
        var dpi = baseDpi

        @Volatile var displayId = -1
        var mirror: SurfaceControl? = null

        /** When [open] made it (uptime ms), and when it was first on screen (0: not yet): "shown N ms after open". */
        val openedAt = SystemClock.uptimeMillis()
        @Volatile var displayAt = 0L
        var shownAt = 0L

        /** The last geometry the page gave it (main thread): applied again when the mirror arrives. */
        var geo: Geo? = null
        var downAt = 0L

        /** TT1: the current body touch's own time (uptime ms, from the page's event time) and the gesture's last sent. */
        var touchAt = 0L
        var lastTouchAt = 0L

        /** PZ1: the fingers on its body now (pointer id -> device px x, y; the pointer index is its place by id), on the bridge thread. */
        val fingers = java.util.TreeMap<Int, FloatArray>()

        /** Its app's content shows: the page dropped the placeholder ([liveWhenDrawn]). */
        var live = false

        /** In the page's last "w.f" and visible (main thread): only those take touches ([hit]). */
        var shown = false

        /** Its app's task (learned from its display when first needed; kept while it's a full-screen app). */
        @Volatile var taskId = -1

        /** A running task to move onto its display instead of a launch (ShellBridge.toWebWindow: an app made a window), or -1. */
        @Volatile var adopt = -1

        /** LaunchReuse.Decision.Apart: its app's task is another tool's (its own virtual display) - launched beside it, MULTIPLE_TASK. */
        @Volatile var apart = false

        /** LaunchReuse.Decision.Another: a second instance of its app - launched NEW_TASK | MULTIPLE_TASK | NEW_DOCUMENT. */
        @Volatile var another = false

        /** The task's "display/mode" [follow] last acted on (once per change), null while it's back in its display. */
        @Volatile var followed: String? = null

        /** Its app is a full-screen app on display 0 now ([fullScreen]): the window is hidden, its display empty. */
        @Volatile var full = false

        /** PP1: its app left it by itself for Android's PiP / a floating window ([pipEnter]): no frame until it's back. */
        @Volatile var pip = false

        /** Minimised the home gesture's way ([minimise]): its task on display 0 (in PiP, or behind home); uptime then, else 0. */
        @Volatile var leftAt = 0L

        /**
         * In the dock: the page's minimise ([minimise]) until a way back ([restore], its PiP expanded). The one source of
         * the window's minimised state - listed ([listedState]) and sent to the page on change ("webwindows.state").
         */
        @Volatile var minimised = false

        @Volatile var closed = false

        /**
         * RL1: the page loaded since names it in a "w.f" (claimed it). False from a page load ([pageStarted]) until then:
         * unclaimed [CLAIM_MS] after the load, its layers are hidden ([hideUnclaimed]) - never a frameless window.
         */
        var claimed = true

        /** Its display has had its app's task (seen by [checkLanded] / [reconcile]); false again on each [launch]. */
        @Volatile var landed = false

        /** A Linux (KWin) window's source instead of a display ([LinuxSource]; docs/WEB_WINDOWS.md S6), else null. */
        var linux: LinuxSource? = null

        /** Its Linux window is full screen ([linuxFullScreen], kwin 0043): the whole screen, no bar, the page's place kept. */
        var linuxFull = false

        /**
         * Its full screen is IMMERSIVE ([LinuxOffer.game], the coordinator's rule 11-02): home's window hides the status
         * bar (Android's immersive: SystemUI's bar and PowOS's strip over it both go), so the game has the whole screen at
         * 1:1 - the 2268x2440 it launched at (_POWOS_SCREEN_SIZE, kwin 0051), no resize to the 2268x2314 below the bar.
         */
        var immersive = false

        /**
         * TB1 (docs/WEB_WINDOWS.md "Title bar: native parity"): its Android app asks its status bar hidden
         * (TaskInfo.requestedVisibleTypes: AOSP's requestingImmersive) while its window is maximised on home - told to
         * the page ("webwindows.immersive"), whose bar then auto-hides. Kept by [immersiveScan] only.
         */
        @Volatile var appImmersive = false

        /** When [linuxFull] last went on (uptime ms), and since when the page's "w.f" lists it as a plain window anyway (0: not): IR1. */
        var linuxFullAt = 0L
        var fullListedAt = 0L

        /**
         * PowOS asked KWin to put it full screen ([fullScreen]) and KWin hasn't confirmed yet ("fullscreen <id> 1"): its
         * full-screen size goes to KWin only then ([fullScreenConfirmed]). Sent with the request, KWin took the size
         * before the window's own full screen and then laid it out at KWin's OUTPUT size - the desktop consumer's, still
         * the folded cover's 1116x2358 on the unfolded screen (the user, 10-30 22:19: Dolphin pillarboxed at ~1116 px).
         */
        var fullAsked = false

        /**
         * Its app put it full screen by itself while another window was the user's ([selfFullScreenNow] false): held
         * here, applied when the user comes to it ([focus]); KWin's "fullscreen <id> 0" drops it.
         */
        var fullHeld = false

        /**
         * Its container hangs under [root], ordered among the page's windows by [Geo.z]. False while [fillScreen] hangs
         * it on home's surface itself (above home's buffer, at [FULL_LAYER]); [place] puts it back under the root.
         */
        var underRoot = true

        /** LH1: hung above home's buffer for a resize drag ([lift]): not under [root], at [LIFT_LAYER]. */
        var lifted = false

        /** RS1: a resize drag's counts ([paced]), the last body size, and the fill under its app ([fillUnder]). */
        var resizing = false
        var steps = 0
        var relayouts = 0

        /** RS12: its last size was a drag's, given to its app's task only: its display still has the one before. */
        var liveSized = false
        var lastBw = 0
        var lastBh = 0
        var fill: SurfaceControl? = null
        var fillColor = 0

        /** [fill] is a color layer ([colorFill]); false: the 1x1 buffer fallback. */
        var fillSolid = false
        var fillUntil = 0L
        var fillPending = false
    }

    /**
     * A Linux window's content: KWin's per-window buffers (the display daemon's surface [kwin], kwin 0013) drawn by the
     * consumer (native_consumer.c, as PowosWindowActivity's SurfaceView) into [content], a buffer layer in the window's
     * container that takes the mirror's place (Win.mirror = content: geometry, crop, hit test and visibility are the
     * same code for both sources). Buffers are the screen's size; the window's body size is their crop and the size
     * KWin lays the window out at ("size"), so a resize allocates nothing and the content is shown 1:1 from the top
     * left: never stretched, never offset.
     */
    private class LinuxSource(
        val kwin: Int,
        val offer: LinuxOffer,
        val content: SurfaceControl,
        val surface: android.view.Surface,
    ) {
        /** The consumer (0 until it started, and after it stopped). */
        @Volatile var handle = 0L

        /** Its start taken (by the queued start or a [consumerCheck] restart): exactly one start runs. */
        val starting = java.util.concurrent.atomic.AtomicBoolean(false)

        /** Its buffers' size and the screen's refresh rate, for a restart ([consumerCheck]). */
        var bw = 0
        var bh = 0
        var rate = 0f

        /** KWin closed the window itself: nothing to tell it on the way out. */
        var kwinClosed = false

        /** Its consumer's starts and stops: a thread of its own ([ConsumerLane]), new after a [consumerCheck] rebind. */
        @Volatile var lane = ConsumerLane("powos-ww-linux-$kwin")

        /** Rebinds so far ([consumerCheck]): a second one, or a start failing after one, says the window failed. */
        var rebinds = 0

        /** [linuxFailed]'s reason ("webwindows.failed"), null while it works: the snapshot's "failed". */
        @Volatile var failed: String? = null
    }

    /**
     * Plan 2.3: the page's opaque layout records - one per window id (page, frame, restore, scale, tile slot, tab group)
     * and one per home page (its tiling, its tab groups). The host keeps the strings as written and never parses them;
     * a window's goes with the window ([drop]). Any thread (the bridge writes, the main thread reads).
     */
    class LayoutRecords {
        private val windows = java.util.concurrent.ConcurrentHashMap<Int, String>()
        private val pages = java.util.concurrent.ConcurrentHashMap<Int, String>()

        /** Window [id]'s record set ([record] null or blank: removed). */
        fun window(
            id: Int,
            record: String?,
        ): Boolean {
            if (record.isNullOrBlank()) windows.remove(id) else windows[id] = record
            return true
        }

        fun window(id: Int): String? = windows[id]

        /** Home page [page]'s record set ([record] null or blank: removed). */
        fun page(
            page: Int,
            record: String?,
        ): Boolean {
            if (record.isNullOrBlank()) pages.remove(page) else pages[page] = record
            return true
        }

        /** Every page's record, page number (as a string) -> record. */
        fun pages(): JSONObject = JSONObject().also { o -> pages.toSortedMap().forEach { (p, r) -> o.put(p.toString(), r) } }

        fun drop(id: Int) {
            windows.remove(id)
        }
    }

    /** A KWin window for a web window: its app id and caption (KWin's), its name and icon (PowOS's, for the bar). */
    class LinuxOffer(
        val appId: String,
        val title: String,
        val label: String,
        val icon: android.graphics.drawable.Drawable?,
        /** A game ([isGame]): its full screen is IMMERSIVE - the status bar hidden, the whole screen the game's. */
        val game: Boolean = false,
        /** The keys of the entries that start the same command ([RunningApps.linuxSameCommand]): a launch's placeholder under any of them takes it. */
        val alts: List<String> = emptyList(),
    ) {
        /** The KWin window it belongs with (kwin 0044 "parent", a web window: [andro.marchy.WebWindowSource.parentOf]), -1 none. */
        var parentKwin = -1

        /** Its app's drawer key ("l:<desktop id>", [linuxOpened]): the app menu's close and its switcher card find it. */
        var key = ""

        /**
         * Its parent's web window id ([linuxOpened], from [parentKwin]), -1 none: a dialog or second window of an app
         * whose window is a web window - the page opens it as that window's child, centred over it, stacked above it and
         * closed with it (docs/WEB_WINDOWS.md §3.2 transients).
         */
        var parent = -1

        /**
         * kwin 0079 ([andro.marchy.WebWindowSource.dialogOf]): as a web window's dialog its own size {w, h} in KWin's
         * task px and 1 = modal; null: an older KWin or no dialog. [offerToPage] turns it into the offer's "size" (CSS
         * px of its body) and "modal" (docs/WEB_WINDOWS.md §3.2 T2b).
         */
        var dialog: IntArray? = null

        /** kwin 0090 ([andro.marchy.WebWindowSource.ownSizeOf]): the size its app opened it at {w, h}, px; null: an older KWin, a game's (it opens full screen). */
        var own: IntArray? = null

        /** [own] in CSS px, as the offer's "own" ([offerToPage]), or null. */
        var ownCss: Pair<Float, Float>? = null

        /** [dialog]'s size in CSS px (the body the page frames, [offerToPage]), or null. */
        var size: Pair<Float, Float>? = null
    }

    /** KWin windows on their way to a web window: offered to the page ("webwindows.adopt"), not opened yet (main thread). */
    private val pendingLinux = HashMap<Int, LinuxOffer>()

    /**
     * One window as the page measured it this frame, in home's window surface px, after transforms: [frame] the
     * element (its bar's place for the status bar), [body] the app's place on screen (scaled), [clip] what of the body
     * its ancestors and the screen let show, [bw]x[bh] the body's own (unscaled) px - the app's display size. z: its
     * DOM order (0 = bottom).
     */
    private class Geo(
        val id: Int,
        val z: Int,
    ) {
        var frame = Rect()
        var body = Rect()
        var clip = Rect()
        var bw = 1
        var bh = 1
        var radius = 0f
        var visible = false
        var alpha = 1f
        var scale = 1f
        var maximised = false

        /** TB1: maximised and its bar auto-hidden (its app immersive, the top window): home's status bar hides ([immersiveBars]). */
        var barHidden = false

        /** The auto-hidden header is temporarily revealed: the next edge pull may open the shade. */
        var barRevealed = false

        /** Maximised (the bar merges with the status bar): where its title ends and its controls start, else -1. */
        var titleEnd = -1
        var controls = -1

        /**
         * RS1: a resize drag is in progress - [cw]x[ch] px is the app's paced size (the page sends a new one at most every
         * 3 frames, ui/webwindows.tsx pace), the body only cropped and the last buffer anchored; else the body's own.
         */
        var resizing = false

        /** LH1: the page lifted it over home for its resize drag (its hole is out of the page's masks): [lift]. */
        var lifted = false
        var cw = 1
        var ch = 1

        /** The theme's surface (0xAARRGGBB): what a body shows where its app hasn't drawn yet (a grow mid-resize). */
        var fill = 0xff000000.toInt()
    }

    /** The layer all windows hang under: home's window surface, under its own buffer. Made on first use (main thread). */
    private var root: SurfaceControl? = null

    private fun root(): SurfaceControl? {
        root?.takeIf { it.isValid }?.let { return it.also { rootAgain(it) } }
        val attached = web.rootSurfaceControl ?: return null.also { WindowLog.w(TAG, "home's window has no surface yet") }
        val sc = SurfaceControl.Builder().setName("powos-webwindows").build()
        // Home stopped (an app full screen over it on display 0): its window surface is gone until it shows again. The
        // root is made anyway, unparented, and hung on home's next surface ([reattach], surfaceCreated) - 11-18 21:11 the
        // camera's adopt (the first window since the app started) returned -1 here ("home's surface refused a child"),
        // its task stayed full screen and display 0 stayed landscape. Its window's display and task move don't need it.
        val t =
            underHome(sc, "made") ?: SurfaceControl.Transaction().also {
                WindowLog.i(TAG, "windows' root made while home has no surface (an app full screen over it): hung on home's next one")
            }
        t.setVisibility(sc, !underSwitcher).apply()
        root = sc
        watchSurface()
        return sc
    }

    /**
     * [r] re-parented BELOW home's own buffer, at -1: a direct child of home's window surface - the layer that holds the
     * buffer - so SurfaceFlinger draws it before that buffer. The window is an element of the page: the page is
     * transparent over its body, and every DOM element above it (another window's bar, the tile menu, popovers, the
     * dock) paints over it. Not the public `buildReparentTransaction`: that hangs it under the window's BOUNDS layer, a
     * z=0 child of the buffer layer, so a -1 there is still ABOVE the buffer - every app's pixels covered every DOM
     * element over its body (Z3, 10-30: SurfaceFlinger's composition list Wallpaper, HomeShell, Discord; Calculator's
     * keypad over Discord's bar, the tile menu opened under its own window's app).
     *
     * HACK: ViewRootImpl.getSurfaceControl is hidden (WindowBlur and GlassBlur reflect it too); without it, the public
     * bounds-layer parent is kept (and logged): windows then cover the page's DOM over them. Real fix: none public for
     * a child under a window's own buffer (SurfaceView uses the same hidden surface).
     */
    private fun underHome(
        r: SurfaceControl,
        why: String,
    ): SurfaceControl.Transaction? {
        val home = homeSurface()
        if (home != null) {
            if (rootParent != "home's buffer") WindowLog.i(TAG, "windows' root under home's buffer ($why)")
            rootParent = "home's buffer"
            return SurfaceControl.Transaction().reparent(r, home).setLayer(r, -1)
        }
        val t = web.rootSurfaceControl?.buildReparentTransaction(r) ?: return null
        if (rootParent != "bounds") WindowLog.w(TAG, "windows' root on home's bounds layer ($why): no window surface by reflection - apps cover the DOM over them")
        rootParent = "bounds"
        return t.setLayer(r, -1)
    }

    /**
     * EW1 (the user, 10-31 00:50: "Windows still don't load ... I have to full screen them"): each new window's open puts
     * the existing root under home's CURRENT window surface again and shows it unless the switcher is really up. The
     * root hangs on a native layer of home's surface taken when it was made; a surface change the callback didn't
     * report ([reattach]) left it on a dead layer, and a switcher close that never reached [switcherOpen] left it
     * hidden - either way every window afterwards was a hole showing the wallpaper (its app VISIBLE on its display)
     * while full screen, which hangs the app elsewhere, still showed. Re-parenting to the same layer is a no-op.
     */
    private fun rootAgain(r: SurfaceControl) {
        val switcher = dev.omalauncher.system.Switcher.open
        if (underSwitcher && !switcher) WindowLog.w(TAG, "windows' root was still hidden for a switcher that is gone: shown again")
        underSwitcher = switcher
        quietCheck("open")
        val t = underHome(r, "open") ?: return WindowLog.w(TAG, "windows' root: home has no surface to hang it on at open").let { }
        t.setVisibility(r, !underSwitcher).apply()
    }

    /** Where [root] hangs, for the log: "home's buffer" or "bounds". */
    private var rootParent = ""

    /** Home's window surface (ViewRootImpl.getSurfaceControl: the layer that holds its buffer), valid, or null. */
    private fun homeSurface(): SurfaceControl? =
        runCatching {
            HiddenApi.allow()
            val vri = web.rootSurfaceControl ?: return null
            vri.javaClass.getMethod("getSurfaceControl").invoke(vri) as SurfaceControl?
        }.onFailure { if (rootParent != "bounds") WindowLog.w(TAG, "home's window surface unreadable", it) }.getOrNull()?.takeIf { it.isValid }

    /**
     * N3d (docs/WEB_WINDOWS.md "Native-glued windows", §3.2): "w.o 1|0" - an overlay of home's page (a menu, sheet,
     * folder, settings, the notification panel, edit mode, the AI page, the drawer: state.ts overlayOpen, one state) is
     * up / down. Popup layers hang ABOVE home's buffer, so the page can't paint its overlay over them: held hidden and
     * dismissed as under the switcher ([rootShown]). A touch already dismissed them ([popupDown]); this covers an
     * overlay opened without one (a key, voice/AI, a system event). Any thread: applied on the main one.
     */
    fun overlayCommand(rest: String) {
        val on = rest.trim() == "1"
        main.post {
            val t = SurfaceControl.Transaction()
            for (k in popups.hold(t, WebWindowPopups.HOLD_PAGE, on)) {
                WindowLog.i(TAG, "window kwin $k: its popups hidden under a page overlay: dismiss")
                andro.marchy.WebWindowSource.dismissPopups(k)
            }
            t.apply()
        }
    }

    /** The switcher is up: every window's layer hidden under it (main thread). */
    private var underSwitcher = false

    /**
     * The windows' root shown ([on]) or hidden, at once (main thread): [switcherOpen]. [over]: the windows above home's
     * buffer too (a full-screen Linux window) - kept hidden during a swipe headed home until it ends ([switcherHome]
     * then takes it out of full screen), it would cover home.
     */
    private fun rootShown(
        on: Boolean,
        over: Boolean = on,
    ) {
        underSwitcher = !on
        fullHidden = !over
        quietCheck("windows root shown=$on, full screen shown=$over")
        val t = SurfaceControl.Transaction()
        // FL3: a full-screen Linux window hangs on home's surface itself, ABOVE home's buffer ([fillScreen]), not under
        // the root: hiding the root left it over the switcher, which opened (NavGesture "gesture: Switcher", 10-30
        // 22:34) under it, unseen - the user, 22:20: "I can't open the switcher now either". Hidden with the root.
        for (w in wins.values) if (!w.underRoot && w.container.isValid) t.setVisibility(w.container, over && w.shown)
        // N3 (§3.2): popups hang above home's buffer too (WebWindowPopups.LAYER): hidden with the windows, and closed -
        // the user left the window for the switcher, as focus leaving closes them in Plasma.
        for (k in popups.hold(t, WebWindowPopups.HOLD_SWITCHER, !(on && over))) {
            WindowLog.i(TAG, "window kwin $k: its popups hidden under the switcher: dismiss")
            andro.marchy.WebWindowSource.dismissPopups(k)
        }
        val r = root?.takeIf { it.isValid }
        if (r == null) {
            t.apply()
            return
        }
        t.setVisibility(r, on).apply()
        WindowLog.i(TAG, "windows ${if (on) "shown again (switcher down)" else "hidden under the switcher (each is its card)"}: ${wins.size} window(s)")
    }

    /**
     * A window for [component], its body at [rect] (CSS px): its id, or -1 (setting off, no surface to host it). [task]:
     * an app's running task to move into it (ShellBridge.toWebWindow) instead of launching the app afresh.
     */
    fun open(
        component: ComponentName,
        rect: JSONObject,
        task: Int = -1,
        another: Boolean = false,
    ): Int {
        if (!openable(component, component.packageName)) return -1
        val how = if (another && task < 0) anotherDecision(component) else launchDecision(component, task)
        if (how is LaunchReuse.Decision.Reuse) return how.window
        return make(component, rect, how, Made())
    }

    /**
     * Quick page [token] (QuickPages; ui/quickpage.tsx)'s window for [component] at [rect]: always a display of its
     * own, its held launch started there - never an app's window reused, never its task adopted. -1: none.
     */
    fun openQuick(
        component: ComponentName,
        rect: JSONObject,
        token: String,
    ): Int = if (openable(component, QuickPageRoute.key(token))) make(component, rect, LaunchReuse.Decision.New, Made(quick = token)) else -1

    /**
     * Installed web app [url]'s window (WebApps, "w:<host>"; issue #8) at [rect]: WebAppActivity on its own display, one
     * per site - never an app's window reused or adopted. -1: none (setting off).
     */
    fun openWeb(
        url: String,
        rect: JSONObject,
    ): Int {
        val component = ComponentName(context, WebAppActivity::class.java)
        if (!openable(component, component.packageName)) return -1
        // The site has a window already: that one (the page fronts it), never a second WebView on the same site.
        wins.values.firstOrNull { !it.closed && it.web == url }?.let { return it.id }
        return make(component, rect, LaunchReuse.Decision.New, Made(web = url))
    }

    /**
     * Plasma (Linux app [key], PLASMA_COMMAND) carried out onto home (board dragging-plasma-out-of-the-launcher-opens-it-in,
     * 11-26): its desktop activity ([andro.marchy.MainActivity], KWin's output) on a display of its own in a web window at
     * [rect], [label] its title - never the full-screen desktop a tap opens. KWin's output follows the activity's surface,
     * so a resize re-lays Plasma out at the window's size (MainActivity.surfaceChanged). One desktop: its window already
     * is that one ("webwindows.show"); its task running elsewhere (behind home) moves in. -1: none (setting off).
     */
    fun openDesktop(
        key: String,
        label: String,
        rect: JSONObject,
    ): Int {
        val component = ComponentName(context, andro.marchy.MainActivity::class.java)
        if (!openable(component, component.packageName)) return -1
        wins.values.firstOrNull { !it.closed && it.desktop != null }?.let {
            WindowLog.i(TAG, "Plasma: window ${it.id} has the desktop already: raised")
            emit("webwindows.show", it.id)
            return it.id
        }
        @Suppress("DEPRECATION")
        val task =
            runCatching { context.getSystemService(android.app.ActivityManager::class.java).getRunningTasks(MAX_TASKS) }.getOrDefault(emptyList())
                .firstOrNull { it.baseActivity == component || it.topActivity == component }?.taskId ?: -1
        WindowLog.i(TAG, "Plasma as a web window: desktop task $task (-1: launched on the window's display)")
        return make(component, rect, if (task >= 0) LaunchReuse.Decision.Adopt(task) else LaunchReuse.Decision.New, Made(desktop = key to label))
    }

    /** Web windows on and [component] resizeable; else false, its held launch ([held]'s key) let go the old way. */
    private fun openable(
        component: ComponentName,
        held: String,
    ): Boolean {
        if (!enabled()) return false.also { WindowLog.w(TAG, "open ${component.packageName}: $SETTING is off") }
        val why = unresizeable(component) ?: return true
        // Fallback: Android's own window (the caller launches it as before; the switcher uses Android's split).
        WindowLog.w(TAG, "fallback: ${component.packageName} keeps Android's own window/split, not a web window: $why")
        // A launch held for this window (WebWindowLaunch) goes the old way now, not after its wait.
        WebWindowLaunch.refused(held)
        return false
    }

    /** [open]'s new window: its display made, [how] (LaunchReuse: Adopt's running task moved in, Apart launched beside another tool's task) or its app launched there. */
    private fun make(
        component: ComponentName,
        rect: JSONObject,
        how: LaunchReuse.Decision,
        made: Made,
    ): Int {
        val adopt = (how as? LaunchReuse.Decision.Adopt)?.task ?: -1
        val pkg = component.packageName
        val parent = root() ?: return -1
        val id = nextId++
        WindowLog.i(TAG, "launch $pkg: new window $id (running task moved in: $adopt; -1: launched)")
        val d = density()
        val w = (rect.optDouble("width") * d).toInt().coerceAtLeast(1)
        val h = (rect.optDouble("height") * d).toInt().coerceAtLeast(1)
        // Hidden until the page's first "w.f" places it.
        val container = SurfaceControl.Builder().setName("powos-ww-$id").setParent(parent).setHidden(true).build()
        val win = Win(id, component, container, w, h, windowDpi(component.packageName))
        win.adopt = adopt
        win.quick = made.quick
        win.web = made.web
        win.desktop = made.desktop
        win.apart = how is LaunchReuse.Decision.Apart
        win.another = how is LaunchReuse.Decision.Another
        wins[id] = win
        changed()
        helper.create(win) { displayId, error ->
            if (displayId < 0) {
                WindowLog.w(TAG, "window $id (${component.packageName}): no display: $error")
                main.post { drop(win, released = true) }
                return@create
            }
            win.displayId = displayId
            win.displayAt = SystemClock.uptimeMillis()
            WebWindowDisplays.add(displayId, id)
            // Closed while its display was being made: the display goes too.
            if (win.closed) return@create helper.release(displayId)
            WindowLog.i(TAG, "window $id: trusted display $displayId ${w}x$h dpi ${win.dpi} (screen $dpi) (${component.packageName})")
            main.post { scheduleReconcile() }
            io.post { mirrorWhenKnown(win, SystemClock.uptimeMillis()) }
        }
        return id
    }

    /**
     * One display per app task: [component]'s app has an Android window already - that window's id (the page raises it,
     * "webwindows.show"), never a second display. [task] (an adopt) of the window's own task: the same. Another task of
     * the app: moved into that window (its display shows the newest), unless it is a new document by design
     * (FLAG_ACTIVITY_NEW_DOCUMENT / MULTIPLE_TASK: Chrome's or Docs' own extra windows) - then a window of its own.
     * Null: none, make one.
     */
    private fun existingFor(
        component: ComponentName,
        task: Int,
    ): Int? {
        val pkg = component.packageName
        val w = wins.values.firstOrNull { it.linux == null && !it.closed && it.quick == null && it.desktop == null && it.component.packageName == pkg } ?: return null
        if (task >= 0 && task != w.taskId && !secondTask(w, task)) return null
        WindowLog.i(TAG, "open $pkg task $task: window ${w.id} (display ${w.displayId}) has the app already: raised, no second display")
        emit("webwindows.show", w.id)
        return w.id
    }

    /**
     * [open]'s rule: [component]'s window to raise (Reuse, "webwindows.show" sent), its task to move into a new window
     * (Adopt: [task], or a fresh launch's app already running anywhere), or New. A fresh launch ([task] < 0): the app's
     * window (one still launching too) or its running task anywhere is THAT one - never a second display (10-31
     * "opening two instances of the app": a fresh display launched with NEW_TASK while the task lived on display 0
     * stayed empty). [LaunchReuse] is the rule.
     */
    private fun launchDecision(
        component: ComponentName,
        task: Int,
    ): LaunchReuse.Decision {
        if (task >= 0) return existingFor(component, task)?.let { LaunchReuse.Decision.Reuse(it, task) } ?: LaunchReuse.Decision.Adopt(task)
        val pkg = component.packageName
        val d = LaunchReuse.decide(pkg, liveWindows(), if (pkg == context.packageName) emptyList() else runningTasks())
        if (d is LaunchReuse.Decision.Reuse) {
            WindowLog.i(TAG, "launch $pkg: reused window ${d.window} (task ${d.task})")
            emit("webwindows.show", d.window)
        }
        return d
    }

    /**
     * [open] of a NEW window (the dock's drag-out, an icon's "new window"; [another]): a second instance of an app that
     * has a window, forced for every app that can run twice ([LaunchReuse.multiInstance]); else [launchDecision]'s.
     */
    private fun anotherDecision(component: ComponentName): LaunchReuse.Decision {
        val pkg = component.packageName
        val mode = runCatching { context.packageManager.getActivityInfo(component, 0).launchMode }.getOrDefault(0)
        val d = LaunchReuse.decideNew(pkg, LaunchReuse.multiInstance(mode), liveWindows(), if (pkg == context.packageName) emptyList() else runningTasks())
        if (d is LaunchReuse.Decision.Another) return d.also { WindowLog.i(TAG, "new window of $pkg (launchMode $mode): a second instance") }
        WindowLog.i(TAG, "new window of $pkg: launchMode $mode keeps one task (singleTask/singleInstance): its window moves instead")
        if (d is LaunchReuse.Decision.Reuse) emit("webwindows.show", d.window)
        return d
    }

    /** [LaunchReuse]'s windows: every live Android window (main thread). */
    private fun liveWindows(): List<LaunchReuse.Window> =
        wins.values.filter { it.linux == null && !it.closed && it.quick == null && it.desktop == null }.map { LaunchReuse.Window(it.id, it.component.packageName, it.taskId, it.displayId) }

    /** [LaunchReuse]'s running tasks with their displays (empty: not readable - a new window then, as before). */
    private fun runningTasks(): List<LaunchReuse.Task> {
        @Suppress("DEPRECATION")
        val tasks = runCatching { context.getSystemService(android.app.ActivityManager::class.java).getRunningTasks(MAX_TASKS) }.getOrDefault(emptyList())
        // A quick page's task (its own display; MULTIPLE_TASK for Settings) is never an app launch's to take.
        val quickDisplays = wins.values.filter { it.quick != null && it.displayId >= 0 }.map { it.displayId }.toSet()
        return tasks.map { LaunchReuse.Task(it.taskId, it.baseActivity?.packageName, it.topActivity?.packageName, WebWindowDisplays.displayOf(it)) }.filter { it.display !in quickDisplays }
    }

    /**
     * [existingFor]: another task [task] of [w]'s app - false: a new document, a window of its own; true: moved into [w]
     * (when it shows on its display now).
     */
    private fun secondTask(
        w: Win,
        task: Int,
    ): Boolean {
        if (newDocument(task)) {
            WindowLog.i(TAG, "open ${w.component.packageName} task $task: a new document of the app (window ${w.id} has task ${w.taskId}): a window of its own")
            return false
        }
        val onDisplay = w.displayId >= 0 && !w.full && w.leftAt == 0L
        if (onDisplay) io.post { WindowLog.i(TAG, "open ${w.component.packageName} task $task: its second task moved into window ${w.id} (display ${w.displayId}): ${moveTask(task, w.displayId)}") }
        return true
    }

    /** Task [task] was started as a new document (FLAG_ACTIVITY_NEW_DOCUMENT / MULTIPLE_TASK): a window of its own by design. */
    private fun newDocument(task: Int): Boolean {
        @Suppress("DEPRECATION")
        val info = runCatching { context.getSystemService(android.app.ActivityManager::class.java).getRunningTasks(MAX_TASKS) }.getOrNull()?.firstOrNull { it.taskId == task }
        return (info?.baseIntent?.flags ?: 0) and (Intent.FLAG_ACTIVITY_NEW_DOCUMENT or Intent.FLAG_ACTIVITY_MULTIPLE_TASK) != 0
    }

    // ---- Linux selftest (tools/phone/verify/window-render.sh --hidden; LinuxSelftest.kt) ------------------------------

    @Volatile private var selftest: LinuxSelftest? = null

    /** Arms [LinuxSelftest] for [appId]'s next KWin window; null = armed, else why not (one running, no Linux web windows here). */
    fun selftestLinux(appId: String): String? {
        selftest?.let { if (it.state != "done") return "a selftest is running (${it.json()})" }
        // Not taken by web windows (folded, the setting off, an old KWin): KWin's window would open as a task on screen.
        if (!andro.marchy.WebWindowSource.wanted()) return "web windows don't take Linux windows here (folded, off or an old KWin)"
        val t = LinuxSelftest(context, main, appId)
        selftest = t
        WindowLog.i(TAG, "selftest: armed for $appId's next KWin window")
        main.postDelayed({ if (t.kwin < 0 && t.state == "armed") t.end("no KWin window of $appId in ${LinuxSelftest.ARM_MS / 1000} s") }, LinuxSelftest.ARM_MS)
        return null
    }

    fun selftestLinuxResult(): String = selftest?.json() ?: JSONObject().put("state", "none").toString()

    // ---- Linux windows (docs/WEB_WINDOWS.md S6) ------------------------------------------------------------------------

    /**
     * KWin opened window [kwin] ([andro.marchy.WebWindowSource]; main thread): a web window of it on home's page on screen,
     * made when the page takes it ("webwindows.adopt" {kwin, key, label} -> adoptWebWindow -> "webwindows.open" ->
     * [openLinux]) - the page owns its place, page and z as for an Android app. One that is a web window already (KWin
     * shows it again: the launcher, the dock) comes back where it was. No page answer within [LINUX_ADOPT_MS] (no
     * page, a page from before S6): it opens as its own task after all, as without web windows.
     */
    /**
     * KWin's "android-<package>" toplevel (sources/powos-shell services.cpp, powos-android-tasks / scrcpy): the Linux
     * session's stand-in for an Android app. 10-31 15:32 Termux (task 2676) had web window 5 and then this offered as
     * window 6 ("l:android-com.termux"): a second, translucent title-bar-only element over the real one. The app's own
     * web window (or its task) is it - never a Linux web window, never its fallback task.
     */
    private fun androidStandIn(appId: String) = appId.startsWith(ANDROID_APP_ID)

    /** KWin window [kwin] of [appId], offered now, will show: not the selftest's (kept offscreen) nor an Android app's stand-in. */
    private fun offerShows(
        kwin: Int,
        appId: String,
    ): Boolean {
        if (androidStandIn(appId)) return false
        val t = selftest ?: return true
        return !((t.kwin < 0 && t.matches(appId)) || selftestOwns(t.kwin, kwin))
    }

    fun linuxOpened(
        kwin: Int,
        key: String,
        offer: LinuxOffer,
    ) {
        wins.values.firstOrNull { it.linux?.kwin == kwin }?.let { w ->
            WindowLog.i(TAG, "KWin window $kwin (${offer.appId}) again: web window ${w.id} shown where it was")
            toFront("KWin window $kwin (${offer.appId}) shown again")
            emit("webwindows.show", w.id)
            return
        }
        if (pendingLinux.containsKey(kwin)) return
        if (offerShows(kwin, offer.appId)) toFront("KWin window $kwin (${offer.appId}) opened")
        // The ship gate's hidden Linux check (selftestLinux): its app's next KWin window never reaches the page.
        selftest?.let { t ->
            if (t.kwin < 0 && t.matches(offer.appId)) return t.take(kwin, offer.appId)
            // KWin's "open" again for the selftest's own window (its "already a task: to the front"): still never the
            // page's - before, it became a visible web window on the user's page mid-check (window-log 11-01 16:43:30).
            if (selftestOwns(t.kwin, kwin)) {
                WindowLog.i(TAG, "selftest: KWin window $kwin again: kept offscreen")
                return
            }
        }
        if (androidStandIn(offer.appId)) {
            WindowLog.i(TAG, "KWin window $kwin (${offer.appId}): the Linux session's stand-in for an Android app - its own window is the app's, not a second web window")
            return
        }
        offer.key = key
        pendingLinux[kwin] = offer
        changed()
        offerToPage(kwin, offer)
        main.postDelayed({
            pendingLinux.remove(kwin)?.let { p ->
                changed()
                WindowLog.w(TAG, "fallback: KWin window $kwin (${p.appId}): the page made no web window in $LINUX_ADOPT_MS ms, a task instead")
                andro.marchy.WebWindowSource.fallback(context, kwin, p.appId, p.title)
            }
        }, LINUX_ADOPT_MS)
    }

    /** KWin window [kwin]'s app gave it the size [w] x [h] px ([refused]: it allows nothing nearer its body's): the page's frame follows. */
    fun linuxOwnSize(
        kwin: Int,
        w: Int,
        h: Int,
        refused: Boolean,
    ) {
        val win = wins.values.firstOrNull { it.linux?.kwin == kwin } ?: return
        if (win.linuxFull) return
        val dpr = lastDpr.takeIf { it > 0f } ?: density()
        WindowLog.i(TAG, "window ${win.id}: KWin window $kwin's own size is ${w}x$h (its body ${win.w}x${win.h})${if (refused) ", it takes no other" else ""}")
        emit("webwindows.ownsize", JSONObject().put("id", win.id).put("width", w / dpr).put("height", h / dpr).put("refused", refused))
    }

    /** [linuxOpened]'s offer of KWin window [kwin] to the page ("webwindows.adopt"), with its parent web window if any (§3.2). */
    private fun offerToPage(
        kwin: Int,
        offer: LinuxOffer,
    ) {
        offer.parent = parentWindow(wins.values.map { it.id to (it.linux?.kwin ?: -1) }, offer.parentKwin)
        val child = if (offer.parent >= 0) ", a child of web window ${offer.parent} (KWin window ${offer.parentKwin})" else ""
        WindowLog.i(TAG, "KWin window $kwin (${offer.appId}, \"${offer.title}\"): offered to the page as ${offer.key}$child")
        // "ownFrame": it draws its own complete frame (Brave, Steam, GTK CSD; kwin 0046) - the page shows no bar over it.
        // Never a game's ([pageOwnFrame]): its borderless window has no bar of its own.
        val own = pageOwnFrame(andro.marchy.WebWindowSource.ownFrame(kwin), offer.game)
        val m = JSONObject().put("kwin", kwin).put("key", offer.key).put("label", offer.label).put("ownFrame", own).put("alts", org.json.JSONArray(offer.alts))
        val dpr = lastDpr.takeIf { it > 0f } ?: density()
        offer.size = offer.dialog?.takeIf { offer.parent >= 0 }?.let { d -> d[0] / dpr to d[1] / dpr }
        offer.ownCss = offer.own?.takeIf { !offer.game }?.let { d -> d[0] / dpr to d[1] / dpr }
        dialogFields(m, offer)
        emit("webwindows.adopt", m)
    }

    /**
     * A Linux window opening (or shown again) on home's page - a launch's result, however it was launched (an icon, Steam,
     * steam:// / -applaunch, powos-open-task): the switcher goes ([dev.omalauncher.system.Switcher.launched]) and home -
     * where the window is - comes to the front when one of PowOS's own activities covers it ([homeToFront]). Agent
     * abzu-fps 11-07 04:19: an empty PowosWindowActivity (a check's restore had started it with no window) stayed in front
     * while ABZÛ opened as home's web window behind it: the game ran unseen. A third-party app in front is left there (a
     * Linux app's own window, e.g. Steam's, must not pull the user out of their app).
     */
    private fun toFront(why: String) {
        dev.omalauncher.system.Switcher.launched(why)
        if (dev.omalauncher.system.Switcher.homeVisible) return
        io.post {
            @Suppress("DEPRECATION")
            val top = runCatching { context.getSystemService(android.app.ActivityManager::class.java).getRunningTasks(1).firstOrNull()?.topActivity }.getOrNull()
            if (!homeToFront(false, top?.packageName, top?.className, context.packageName)) return@post
            WindowLog.i(TAG, "$why: home to the front over ${top?.flattenToShortString()}")
            runCatching {
                context.startActivity(
                    android.content.Intent(android.content.Intent.ACTION_MAIN).addCategory(android.content.Intent.CATEGORY_HOME)
                        .setPackage(context.packageName).addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK).putExtra(EXTRA_WINDOW_FRONT, true),
                )
            }.onFailure { WindowLog.w(TAG, "$why: can't bring home to the front", it) }
        }
    }

    /**
     * The page's "webwindows.open" for KWin window [kwin] ([linuxOpened]), its body at [rect] (CSS px): the window's id,
     * or -1. Its container as an Android app's, its native frame (the app's icon and name), and a buffer layer the
     * consumer draws KWin's window into ([LinuxSource]).
     */
    fun openLinux(
        kwin: Int,
        rect: JSONObject,
    ): Int {
        val p = pendingLinux.remove(kwin) ?: return -1.also { WindowLog.w(TAG, "open KWin window $kwin: not offered (or taken already)") }
        changed()
        val parent = root() ?: return -1.also { andro.marchy.WebWindowSource.fallback(context, kwin, p.appId, p.title) }
        val id = nextId++
        val d = density()
        val w = (rect.optDouble("width") * d).toInt().coerceAtLeast(1)
        val h = (rect.optDouble("height") * d).toInt().coerceAtLeast(1)
        val container = SurfaceControl.Builder().setName("powos-ww-$id").setParent(parent).setHidden(true).build()
        // The screen's size EITHER WAY ROUND - square, its longer side (a resize or a rotation needs no new buffers).
        // KWin bounds a task's size by its buffers: at the portrait 2268x2440 a rotated full-screen game got
        // 2268x2268 of the 2440x2268 screen, folded 2268x1116 of 2484x1116 (bf-resize.sh 11-07 03:10), and Wine,
        // its window no longer covering its monitor, left full screen (Besiege, 1135x1365 floating). A fold to a
        // longer screen still regrows them ([growBuffers]).
        val metrics = context.getSystemService(android.view.WindowManager::class.java).maximumWindowMetrics.bounds
        val side = maxOf(metrics.width(), metrics.height(), w, h)
        val bw = side
        val bh = side
        // Its buffer queue's size = the body (the consumer's crop): a queued buffer shows 1:1, as in a SurfaceView.
        val content =
            SurfaceControl.Builder().setName("powos-ww-$id-linux").setParent(container).setBufferSize(w, h)
                .setFormat(android.graphics.PixelFormat.TRANSLUCENT).build()
        val src = LinuxSource(kwin, p, content, android.view.Surface(content))
        val win = Win(id, ComponentName(context.packageName, "kwin:${p.appId}"), container, w, h, dpi)
        win.linux = src
        // The content takes the mirror's place: shown under the bar, cropped to the body (nothing until KWin's first frame).
        win.mirror = content
        SurfaceControl.Transaction().setLayer(content, 0).setVisibility(content, true).setCrop(content, Rect(0, 0, 0, 0)).apply()
        wins[id] = win
        changed()
        src.bw = bw
        src.bh = bh
        src.rate = web.display?.refreshRate ?: 0f
        src.lane.run { startConsumer(win, src) }
        main.postDelayed({ consumerCheck(win, "open") }, CONSUMER_UP_MS)
        andro.marchy.WebWindowSource.size(kwin, w, h)
        // KWin focused the new window (its task's start): a touch back on the window it came from focuses that again.
        linuxFocused = kwin
        // ...and it is in front of every window: the user's now (Back / Forward, and another window's own full screen
        // waits for the user instead of covering it: selfFullScreenNow).
        focused = id
        WindowLog.i(TAG, "window $id: KWin window $kwin (${p.appId}) as a web window, ${w}x$h")
        gameFullScreenAtOpen(win, p)
        return id
    }

    /**
     * A game's window ([LinuxOffer.game]) opens FULL SCREEN, never as a floating window first (game-resize.sh 11-07:
     * Besiege and My Friend Pedro, Unity under Proton, opened at the page's default 1135x1364; KWin sized their X windows
     * to that, Wine then pinned it as their fixed size (min == max) and they never went full screen - a small floating
     * window, black or one frame, in all 4 fold/rotation states). Full screen at once: KWin sizes the window to the
     * screen before the game settles on a size, and fitFullScreen follows every fold / rotation.
     */
    private fun gameFullScreenAtOpen(
        win: Win,
        p: LinuxOffer,
    ) {
        if (!opensFullScreen(p.game)) return
        main.post {
            if (win.closed || win.linuxFull || win.fullAsked) return@post
            WindowLog.i(TAG, "window ${win.id}: a game's window (${p.appId}): full screen at its open")
            fullScreen(win)
        }
    }

    /** On a consumer thread: Linux window [win]'s consumer started, once ([LinuxSource.starting]). */
    private fun startConsumer(
        win: Win,
        src: LinuxSource,
    ) {
        if (win.closed || !src.starting.compareAndSet(false, true)) return
        val id = win.id
        val kwin = src.kwin
        andro.marchy.WebWindowSource.configure(context)
        val handle = andro.marchy.WebWindowSource.start(src.surface, kwin, src.bw, src.bh)
        if (handle == 0L) {
            WindowLog.e(TAG, "window $id (KWin window $kwin): consumer did not start")
            src.starting.set(false)
            if (src.rebinds > 0) main.post { linuxFailed(win, "did not start again") }
            return
        }
        // Published before the crop: a resize placed meanwhile (place() on main) crops this consumer too, and a
        // touch on the body reaches KWin from the first frame (a 0 handle drops both silently).
        src.handle = handle
        // Its own Android keyboard (kwin 0043 window-ime): KWin's show/hide for it and its typed text on this consumer.
        andro.marchy.WebWindowSource.ownKeyboard(kwin, handle)
        // Its popups as surfaces of their own (kwin 0063/0064): shown as layers of their own over home (mode 2,
        // WebWindowPopups); a KWin without "popup-area" keeps them in the window and the host only records them (1).
        andro.marchy.WebWindowSource.webPopups(kwin, andro.marchy.WebWindowSource.popupMode())
        // Its dialogs as windows of their own (kwin 0078): each opens as this window's child web window (the "parent"
        // the page already takes, T1), not drawn into this window's buffers.
        andro.marchy.WebWindowSource.webDialogs(kwin)
        // Its frame follows its app's size (kwin 0090); a game's is full screen or KWin's to fit (0037, 0085).
        if (!src.offer.game) andro.marchy.WebWindowSource.followOwnSize(kwin)
        // A game's touches and KWin's always-on ask for it never raise the keyboard (TapKeyboard.setGame, 11-06 Broforce).
        andro.marchy.WebWindowSource.gameKeyboard(handle, src.offer.game)
        andro.marchy.WebWindowSource.crop(handle, win.w, win.h)
        andro.marchy.WebWindowSource.refreshRate(handle, src.rate)
        if (win.closed) {
            src.handle = 0
            andro.marchy.WebWindowSource.stop(handle)
            return
        }
        WindowLog.i(TAG, "window $id: KWin window $kwin (${src.offer.appId}) consumer up, buffers ${src.bw}x${src.bh}, body ${win.w}x${win.h}")
        liveWhenDrawn(win)
    }

    /**
     * Main thread: Linux window [win]'s consumer up [CONSUMER_UP_MS] after its open, a page's reclaim after a reload, or
     * a render stall's rebind ([why]) - else re-bound: a start never taken means the consumers' thread is wedged (a stop
     * that never returned), so that thread is left behind and the start runs on a new one. One that did not start
     * (handle 0, not starting) is started again. 10-31 16:00 Dolphin's window 5 showed its placeholder forever and
     * dropped every touch ("its consumer isn't up").
     */
    private fun consumerCheck(
        win: Win,
        why: String,
    ) {
        val src = win.linux ?: return
        when (ConsumerCheck.step(win.closed, src.handle, src.starting.get())) {
            ConsumerCheck.Act.UP -> return
            ConsumerCheck.Act.STARTING -> return WindowLog.w(TAG, "window ${win.id}: consumer still starting ($why)").let { }
            ConsumerCheck.Act.REBIND -> Unit
        }
        if (++src.rebinds > 1) return linuxFailed(win, "still not up ($why)")
        WindowLog.w(TAG, "window ${win.id}: KWin window ${src.kwin}'s consumer not up ($why): re-bound on a new consumer thread")
        src.lane.abandon()
        src.lane = ConsumerLane("powos-ww-linux-${src.kwin}")
        src.lane.run { startConsumer(win, src) }
    }

    /**
     * Main thread: Linux window [win]'s consumer is gone for good (its compositor or consumer not answering, [why]): its
     * body says so under the window's own bar ("webwindows.failed"), never an endless spinner. The page shows the
     * reason as the window's failed state, with its close.
     */
    private fun linuxFailed(
        win: Win,
        why: String,
    ) {
        if (win.closed) return
        WindowLog.e(TAG, "window ${win.id}: KWin window ${win.linux?.kwin}'s consumer $why: shown as not responding")
        win.linux?.failed = LINUX_NOT_RESPONDING
        emit("webwindows.failed", JSONObject().put("id", win.id).put("reason", LINUX_NOT_RESPONDING))
    }

    /**
     * The switcher's cards for Linux web windows (they have no Android task): (card id, window id, app key, name), top
     * window first. Card ids are [LINUX_CARD] + the window id, above any task id, so Tasks.remove / tasks.open / the
     * card picture come back here ([closeForTask], [openForTask], [cardShot]). Main thread.
     */
    fun linuxCards(): List<LinuxCard> =
        wins.values.filter { it.linux != null }.sortedByDescending { it.geo?.z ?: -1 }.map { w ->
            val o = w.linux!!.offer
            LinuxCard(LINUX_CARD + w.id, w.id, o.key, o.label, w.linux!!.kwin)
        }

    /** [linuxGoes]: what KWin is told as a Linux web window goes. */
    enum class LinuxGoes { GONE, HAND_BACK, QUIT }

    class LinuxCard(
        val id: Int,
        val window: Int,
        val key: String,
        val label: String,
        /** Its KWin window task: its own icon is run/window-icons/<kwin>.png (kwin 0080, [LinuxWindowIcons]). */
        val kwin: Int = -1,
    )

    /**
     * Closes every Linux web window of app [key] ("l:<desktop id>"; the app menu's close) as its bar's close does:
     * KWin closes each window, then ends the app if it stays (quit). True if it had one. Main thread.
     */
    fun closeLinuxApp(key: String): Boolean {
        val ws = wins.values.filter { it.linux?.offer?.key == key }
        ws.forEach { w ->
            WindowLog.i(TAG, "window ${w.id}: closed with its app $key (the app menu's close)")
            drop(w)
        }
        return ws.isNotEmpty()
    }

    /** KWin closed window [kwin] (main thread): its web window goes, nothing told back. */
    fun linuxClosed(kwin: Int) {
        if (pendingLinux.remove(kwin) != null) changed()
        selftest?.takeIf { it.kwin == kwin }?.let { it.kwinClosed = true; WindowLog.i(TAG, "selftest: KWin closed window $kwin") }
        val w = wins.values.firstOrNull { it.linux?.kwin == kwin } ?: return
        w.linux?.kwinClosed = true
        WindowLog.i(TAG, "KWin closed window $kwin: web window ${w.id} goes")
        drop(w)
    }

    /**
     * A Linux window [w] going ([drop]; nothing for an Android one): its touch over, its consumer off (on its thread)
     * and, unless KWin closed it, KWin told: [handBack] = a task again, else quit.
     */
    private fun dropLinux(
        w: Win,
        handBack: Boolean,
    ) {
        if (linuxTouch === w) linuxTouch = null
        popupsGo(w)
        // A game closed in its immersive full screen (it quit, KWin closed it): the status bar comes back with it.
        if (w.immersive) {
            w.immersive = false
            statusBar(w, true)
        }
        main.post { quietCheck("window ${w.id} closed") }
        val src = w.linux ?: return
        // On the window's own thread, bounded (native_consumer.c times its dequeue out): never another window's wait.
        val lane = src.lane
        val stopped =
            lane.stop {
                val h = src.handle
                src.handle = 0
                andro.marchy.WebWindowSource.stop(h)
                src.surface.release()
            }
        if (stopped != null) {
            main.postDelayed({
                if (!stopped.isDone) {
                    WindowLog.e(TAG, "close window ${w.id}: KWin window ${src.kwin}'s consumer stop still blocked after ${ConsumerLane.STOP_MS} ms: its thread left (no other window waits on it)")
                    lane.abandon()
                }
            }, ConsumerLane.STOP_MS)
        }
        when (linuxGoes(src.kwinClosed, handBack)) {
            LinuxGoes.GONE -> return
            LinuxGoes.HAND_BACK -> andro.marchy.WebWindowSource.fallback(context, src.kwin, src.offer.appId, src.offer.title)
            LinuxGoes.QUIT -> andro.marchy.WebWindowSource.quit(context, src.kwin)
        }
        WindowLog.i(TAG, "close window ${w.id}: KWin window ${src.kwin} ${if (handBack) "handed back as a task" else "quit (KWin closes it, then ends the app)"}")
    }

    /**
     * On [io]: the display mirrored as soon as WM knows it (mirrorDisplay says false before - S0: ~100 ms), then the
     * app launched onto it (not before either: a launch on a display WM doesn't have yet goes elsewhere).
     */
    private fun mirrorWhenKnown(
        win: Win,
        since: Long,
    ) {
        if (win.closed) return
        val out =
            try {
                mirror(win.displayId)
            } catch (e: Exception) {
                // S1's open question (docs/WEB_WINDOWS.md): mirrorDisplay from PowOS's own uid. Logged when refused.
                WindowLog.w(TAG, "mirrorDisplay(${win.displayId}) refused for PowOS's uid: ${e.cause ?: e}")
                main.post { drop(win) }
                return
            }
        val waited = SystemClock.uptimeMillis() - since
        when {
            out != null -> {
                WindowLog.i(TAG, "window ${win.id}: display ${win.displayId} mirrored after $waited ms (PowOS uid)")
                main.post { attach(win, out) }
            }
            waited > MIRROR_WAIT_MS -> {
                WindowLog.w(TAG, "window ${win.id}: display ${win.displayId} not known to WM after $waited ms")
                main.post { drop(win) }
            }
            else -> io.postDelayed({ mirrorWhenKnown(win, since) }, 16)
        }
    }

    /** The display's mirror (a new layer tree showing its content), or null: WM doesn't know the display yet. Throws: refused. */
    private fun mirror(displayId: Int): SurfaceControl? {
        val m = mirrors ?: error("no IWindowManager.mirrorDisplay")
        val out = m.newSurfaceControl.newInstance()
        if (m.mirrorDisplay.invoke(m.wm, displayId, out) as Boolean && out.isValid) return out
        out.release()
        return null
    }

    /** On the main thread: [out] shown in [win]'s container, then the app launched onto its display. */
    private fun attach(
        win: Win,
        out: SurfaceControl,
    ) {
        if (win.closed || !win.container.isValid) {
            out.release()
            return
        }
        win.mirror = out
        val t = SurfaceControl.Transaction().reparent(out, win.container).setLayer(out, 0).setVisibility(out, true)
        // Boundless until cropped: nothing of it shows until the page's geometry says where the body is.
        t.setCrop(out, Rect(0, 0, 0, 0))
        win.geo?.let {
            place(t, win, it)
            shown(win, it)
        }
        t.apply()
        imePolicy(win.displayId)
        // The page's no-task clock (ui/webwindows.tsx BOUND) starts here, not at the open: display + mirror can take
        // seconds (emulator 12-03: 3.7-4.6 s), and a clock from the open removed the window before its task existed.
        emit("webwindows.launched", win.id)
        if (win.adopt >= 0) io.post { adoptNow(win) } else launch(win)
        io.post { liveWhenDrawn(win) }
    }

    /**
     * On [io]: [win]'s app is an app already running (task [Win.adopt]) - the switcher's "PowOS desktop window", the
     * system menu's "Desktop window": that task moved onto the window's display ([moveTask], as the full screen button's
     * way back), never a second launch. Not movable (gone, refused): the app launched there instead.
     */
    private fun adoptNow(win: Win) {
        if (win.closed) return
        val task = win.adopt
        win.adopt = -1
        val ok = moveTask(task, win.displayId)
        WindowLog.i(TAG, "window ${win.id}: app's task $task ${if (ok) "moved onto display ${win.displayId}" else "NOT moved: launched there instead"}")
        if (ok) win.taskId = task else main.post { if (!win.closed) launch(win) }
    }

    // ---- geometry ------------------------------------------------------------------------------------------------------

    /**
     * "w.f <frame> <dpr> <n> [<id> <frame x y w h> <body x y w h> <clip l t r b> <radius> <visible> <alpha> <scale>
     * <maximised> <titleEnd> <controls>] * n" (viewport CSS px, measured after transforms; bottom window first: its index
     * is its z), on the port's thread. Every window the page shows is in it; one that isn't is hidden. Applied on the
     * draw that shows page frame <frame> ([FrameSync.next]: the window's next draw, not the visual-state callback's
     * draw a frame or more later).
     */
    fun frameCommand(
        rest: String,
        direct: Boolean = false,
    ) {
        val (frame, geos, pageMs) = parse(rest) ?: return
        val cookie = sync.receive(frame)
        via = if (direct) "direct" else "port"
        sync.next(frame, cookie, pageMs) { apply(frame, geos) }
    }

    @Volatile private var lastDpr = 1f

    /** Sums of the page's share (rAF frame time to its send) and the hop (send to receipt), ms, over [rxSplit] frames. */
    @Volatile private var rxPage = 0.0
    @Volatile private var rxHop = 0.0
    @Volatile private var rxSplit = 0

    /** How the last "w.f" came: "direct" (ShellNative's geometry interface, a binder thread) or "port" (main first). */
    @Volatile private var via = "port"

    /** A parsed "w.f": its page frame id, the windows, the page frame's time (wall ms; NaN when the page didn't stamp it). */
    private data class Parsed(
        val frame: Long,
        val geos: List<Geo>,
        val pageMs: Double,
    )

    private fun parse(rest: String): Parsed? =
        try {
            val t = rest.trim().split(' ')
            val dpr = t[1].toFloat()
            lastDpr = dpr
            // The WebView's place in its window (none for home: full screen): geometry is in the window surface's space.
            val c = Cursor(t, 3, dpr, IntArray(2).also(web::getLocationInWindow))
            val geos = List(t[2].toInt()) { z -> entry(c, z) }
            val page = t.getOrNull(c.i)?.toDoubleOrNull() ?: Double.NaN
            // The page's send time (its second stamp, wall-clock ms): "rx=" split into the page's share and the hop.
            t.getOrNull(c.i + 1)?.toDoubleOrNull()?.takeIf { !page.isNaN() }?.let { sent ->
                rxPage += sent - page
                rxHop += System.currentTimeMillis() - sent
                rxSplit++
            }
            Parsed(t[0].toLong(), geos, page)
        } catch (e: RuntimeException) {
            WindowLog.w(TAG, "w.f: bad geometry ($e)")
            null
        }

    /** Reads "w.f"'s words in order: CSS px to window px. */
    private class Cursor(
        val t: List<String>,
        var i: Int,
        val dpr: Float,
        val at: IntArray,
    ) {
        fun word() = t[i++]

        fun px(o: Int) = Math.round(word().toFloat() * dpr) + o

        /** x y w h ([wh]) or l t r b. */
        fun rect(wh: Boolean): Rect {
            val l = px(at[0])
            val top = px(at[1])
            return if (wh) Rect(l, top, l + px(0), top + px(0)) else Rect(l, top, px(at[0]), px(at[1]))
        }

        /** An x, or -1 for a negative (absent) one. */
        fun x(): Int = word().toFloat().let { if (it < 0) -1 else Math.round(it * dpr) + at[0] }
    }

    /** One window's entry (see [frameCommand]). */
    private fun entry(
        c: Cursor,
        z: Int,
    ): Geo =
        Geo(c.word().toInt(), z).apply {
            frame = c.rect(true)
            body = c.rect(true)
            clip = c.rect(false)
            radius = c.word().toFloat() * c.dpr
            visible = c.word() == "1"
            alpha = c.word().toFloat().coerceIn(0f, 1f)
            scale = c.word().toFloat().takeIf { it > MIN_ZOOM } ?: 1f
            // TB1: 2/3 = auto-hidden header, currently hidden/revealed (older pages send 0/1/2).
            c.word().let { m ->
                maximised = m == "1" || m == "2" || m == "3"
                barHidden = m == "2" || m == "3"
                barRevealed = m == "3"
            }
            titleEnd = c.x()
            controls = c.x()
            // LH1: 1 = resizing, 2 = resizing and lifted, 3 = lifted only (the drag's end until the page's hole is back).
            resizeWord(c.word()).let { (r, l) -> resizing = r; lifted = l }
            val pw = c.word().toFloat()
            val ph = c.word().toFloat()
            appSize(pw * c.dpr, ph * c.dpr)
            fill = (0xff000000.toInt() or c.word().toInt(16))
        }

    /**
     * [Geo.bw]/[Geo.bh] and [Geo.cw]/[Geo.ch] from the page's app size [pw] x [ph] (its CSS layout size x dpr: device
     * px, rounded ONCE here). Never derived from the measured (transformed, rounded) body and its 2-decimal scale when
     * the page gave the size: that moved by a pixel whenever an ancestor's transform did, and each pixel was a display
     * resize - YouTube flickered after a rescale (10-30). During a drag the body's measured size stays the step count's.
     */
    private fun Geo.appSize(
        pw: Float,
        ph: Float,
    ) {
        val mw = Math.round(body.width() / scale).coerceAtLeast(1)
        val mh = Math.round(body.height() / scale).coerceAtLeast(1)
        val gw = if (pw > 0) Math.round(pw).coerceAtLeast(1) else mw
        val gh = if (ph > 0) Math.round(ph).coerceAtLeast(1) else mh
        bw = if (resizing) mw else gw
        bh = if (resizing) mh else gh
        cw = gw
        ch = gh
    }

    /** On the main thread, on the draw that shows the page frame the geometry was measured on. */
    private fun apply(
        frame: Long,
        geos: List<Geo>,
    ) {
        val t = SurfaceControl.Transaction()
        placeAll(t, geos)
        // Fix plan 1.4 (C3): the one writer of full-screen layers - every geometry transaction ends with every full-screen
        // window's state ([fullLayer], idempotent), so whatever rode home's draw before it, the last write is right.
        for (w in wins.values) if (w.linuxFull && !w.closed) fullLayer(t, w)
        val attached = web.rootSurfaceControl
        if (attached == null) {
            t.apply()
        } else {
            // No invalidate: the page's commit draws ([FrameSync.next]).
            attached.applyTransactionOnDraw(t)
        }
        lastFrameAt = SystemClock.uptimeMillis()
        lastFrameWall = System.currentTimeMillis()
        logFrame(frame, geos)
        orderCheckSoon(geos)
        immersiveBars()
        immersiveSoon()
    }

    // ---- TB1: the title bar's auto-hide (docs/WEB_WINDOWS.md "Title bar: native parity") -------------------------------

    /** An [immersiveScan] is queued on [io]. */
    private val immersivePending = java.util.concurrent.atomic.AtomicBoolean(false)

    /**
     * One [immersiveScan] [IMMERSIVE_POLL_MS] from now, unless one is queued. HACK: polled - a window's requested insets
     * reach only the task organizer (WM Shell's onTaskInfoChanged, AOSP TaskOrganizerController.onTaskInfoChanged),
     * never a task stack listener, so a launcher isn't told. Real fix: PowOS as a WM Shell task organizer (none for an
     * app). Polls only while an Android window is on home (or one was immersive); nothing otherwise. FS1 (the user, 12-04:
     * "The title bar still shows when a full screen video whatever is showing"): a floating or tiled window is watched
     * too - the page maximises it for its app's full screen (webwindows.tsx immersiveChanged).
     */
    private fun immersiveSoon() {
        if (wins.isEmpty() || !immersivePending.compareAndSet(false, true)) return
        io.postDelayed({
            immersivePending.set(false)
            immersiveScan()
        }, IMMERSIVE_POLL_MS)
    }

    /** On [io]: each watched Android window's app's immersive request read; a change goes to the page. */
    private fun immersiveScan() {
        val all = runCatching { wins.values.toList() }.getOrNull() ?: return
        val watched = all.filter(::watchedImmersive)
        if (watched.isEmpty() && all.none { it.appImmersive }) return
        val running = if (watched.isEmpty()) emptyList() else allTasks()
        for (w in all) immersiveIs(w, w in watched && requestingImmersive(typesOf(w, running)))
        if (watched.isNotEmpty()) immersiveSoon()
    }

    /** [immersiveScan]'s: [w] is an Android window shown on home with a task ([immersiveWatched]) - floating, tiled or maximised. */
    private fun watchedImmersive(w: Win): Boolean {
        val onHome = w.shown && w.leftAt == 0L && !w.full && !w.pip && !w.minimised
        return immersiveWatched(w.linux == null && !w.closed, onHome, w.taskId)
    }

    @Suppress("DEPRECATION")
    private fun allTasks(): List<android.app.ActivityManager.RunningTaskInfo> =
        runCatching { context.getSystemService(android.app.ActivityManager::class.java).getRunningTasks(MAX_TASKS) }.getOrDefault(emptyList())

    /** [w]'s task's requested visible types in [running], -1: none there or unreadable. */
    private fun typesOf(
        w: Win,
        running: List<android.app.ActivityManager.RunningTaskInfo>,
    ): Int = running.firstOrNull { it.taskId == w.taskId }?.let(::requestedVisibleTypes) ?: -1

    /** [w]'s app immersive [on] (a change: logged and told to the page). */
    private fun immersiveIs(
        w: Win,
        on: Boolean,
    ) {
        if (on == w.appImmersive) return
        w.appImmersive = on
        WindowLog.i(TAG, "window ${w.id} (${w.component.packageName}): its app ${if (on) "hides its status bar (immersive): its bar auto-hides" else "is not immersive (or not on home): its bar stays"}")
        main.post { emit("webwindows.immersive", mapOf("id" to w.id, "on" to on)) }
    }

    /** HACK: TaskInfo.requestedVisibleTypes is hidden (reflected; AOSP fills it from the task's top main window). -1: unreadable. Real fix: none public. */
    private fun requestedVisibleTypes(t: android.app.TaskInfo): Int =
        runCatching { android.app.TaskInfo::class.java.getField("requestedVisibleTypes").getInt(t) }.getOrDefault(-1)

    /** TB1: [w]'s bar is auto-hidden (the page's maximised word 2) and it is on screen. */
    private fun barHiddenOnScreen(w: Win): Boolean {
        val g = w.geo ?: return false
        return g.barHidden && g.visible && w.shown && !w.closed
    }

    /** Queried at DOWN, not cached: a closed/minimised/off-page window cannot retain the edge. */
    private fun headerOwnsTopEdge(x: Float): Boolean {
        if (!web.isShown || web.windowVisibility != android.view.View.VISIBLE || underSwitcher) return false
        fullLinux()?.let { return hiddenHeaderOwnsEdge(!it.minimised && !it.closed, it.immersive, revealedFull == it.id) }
        return wins.values.any { hiddenHeaderAt(it, x) }
    }

    /** A rendered web header under this horizontal edge position, still eligible for its first pull. */
    private fun hiddenHeaderAt(w: Win, x: Float): Boolean {
        val g = w.geo ?: return false
        if (x < g.clip.left || x >= g.clip.right) return false
        return hiddenHeaderOwnsEdge(headerOnScreen(w, g), g.barHidden, g.barRevealed)
    }

    private fun headerOnScreen(w: Win, g: Geo): Boolean =
        g.visible && w.shown && !w.closed && !w.minimised && !w.full && !w.pip

    /** TB1: home's status bar is hidden for a window's auto-hidden bar ([immersiveBars]). */
    private var barsHiddenForWindow = false

    /**
     * TB1: home's status bar hidden while a maximised window's bar is auto-hidden on screen (the page's maximised word
     * 2: its app immersive, the top window), as AOSP's full immersive desktop task takes the whole screen; a swipe from
     * the top shows it for a moment (BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE) while the page slides the bar in. Back when
     * none is; a game's immersive full screen keeps it hidden. Main thread.
     */
    private fun immersiveBars() {
        val want = barsHiddenFor(wins.values.map(::barHiddenOnScreen))
        if (want == barsHiddenForWindow) return
        barsHiddenForWindow = want
        val c = web.windowInsetsController ?: return
        if (want) {
            c.systemBarsBehavior = android.view.WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            c.hide(android.view.WindowInsets.Type.statusBars())
        } else if (wins.values.none { it.linuxFull && it.immersive && !it.closed }) {
            c.show(android.view.WindowInsets.Type.statusBars())
        }
        WindowLog.i(TAG, "TB1: status bar ${if (want) "hidden: a maximised immersive window's bar auto-hides" else "back: no auto-hidden bar on screen"}")
    }

    // ---- the layer order check: SurfaceFlinger's composition against the page's z ----------------------------------------

    /** The page's z order of the shown windows (bottom first) last checked, and when the last check ran (uptime ms). */
    private var checkedOrder: List<Int> = emptyList()
    private var lastOrderCheck = 0L
    @Volatile private var orderCheckBroken = false
    @Volatile private var orderCheckOk = false
    @Volatile private var orderCheckViaRoot = false

    /**
     * After [apply]: when the shown windows' page order changed (a raise, an open), or [ORDER_RECHECK_MS] after the last
     * check while two or more are shown, SurfaceFlinger's last composition is compared with the page's order
     * ([orderCheck]) a little later, once it has composed. Not every frame: a SurfaceFlinger dump takes its locks.
     * Off unless [ORDER_CHECK_PROP] is "1" (docs/WINDOWS_FIX_PLAN.md 1.1, C4): the dump ran on [io], through root, 300 ms
     * after every raise and every 10 s with two windows, ahead of touch injection and resizes. A diagnostic, so the
     * verify scripts turn it on (window-bench.sh's switch phase: `setprop debug.powos.ww_order_check 1`).
     */
    private fun orderCheckSoon(geos: List<Geo>) {
        if (!orderCheckWanted()) return
        val order = geos.filter { g -> g.visible && wins[g.id]?.let { it.shown && !it.linuxFull && it.mirror != null } == true }.sortedBy { it.z }.map { it.id }
        val now = SystemClock.uptimeMillis()
        if (order.isEmpty()) {
            checkedOrder = order
            return
        }
        if (order == checkedOrder && now - lastOrderCheck < ORDER_RECHECK_MS) return
        checkedOrder = order
        lastOrderCheck = now
        val names = order.associateWith { id -> wins[id]?.let(::layerKey) ?: "" }
        io.postDelayed({ orderCheck(order, names) }, ORDER_CHECK_DELAY_MS)
    }

    /** The order check may run: it isn't broken (no dump) and [ORDER_CHECK_PROP] turns it on. */
    private fun orderCheckWanted(): Boolean = !orderCheckBroken && orderCheckOn(debugProp(ORDER_CHECK_PROP))

    /** What names [win]'s content in SurfaceFlinger's output: its Linux layer, or its app's package (the mirror's clones). */
    private fun layerKey(win: Win): String = if (win.linux != null) "powos-ww-${win.id}-linux" else "${win.component.packageName}/"

    /** On [io]: SurfaceFlinger's output layer order for the shown display against the page's [order] (bottom first). */
    private fun orderCheck(
        order: List<Int>,
        names: Map<Int, String>,
    ) {
        val dump = surfaceFlingerDump() ?: return
        val layers = outputLayers(dump)
        if (layers == null) {
            if (!dump.contains("Output Layer")) {
                orderCheckBroken = true
                WindowLog.w(TAG, "layer order check: the dump has no output layers (${dump.take(120).replace('\n', ' ')}); off")
            }
            return
        }
        val at = order.associateWith { id -> names[id]?.takeIf { it.isNotEmpty() }?.let { n -> layers.indexOfFirst { it.contains(n) } } ?: -1 }
        val home = layers.indexOfFirst { it.contains("HomeShell") }
        // LH1: a window lifted for its resize drag is over home's buffer on purpose (no page hole under it then).
        val divergence = orderDivergence(order, at) ?: overHome(at.filterKeys { wins[it]?.lifted != true }, home)
        if (divergence == null) {
            if (!orderCheckOk) WindowLog.i(TAG, "layer order check: ok - page (bottom first) ${order.joinToString()} at output layers ${order.map { at[it] }}, home's buffer at $home (logged once)")
            orderCheckOk = true
            return
        }
        WindowLog.w(
            TAG,
            "layer order != page order: $divergence; page (bottom first) ${order.joinToString { "$it(${names[it]})" }}, " +
                "SurfaceFlinger's output: ${layers.withIndex().joinToString { (i, n) -> "$i ${n.take(60)}" }} (home's buffer at $home)",
        )
    }

    /** Z3: every window's content under home's buffer ([home]: its output layer), or the DOM over it is covered; null: so. */
    private fun overHome(
        at: Map<Int, Int>,
        home: Int,
    ): String? {
        val over = at.filterValues { it > home && home >= 0 }.keys
        return if (over.isEmpty()) null else "window(s) ${over.joinToString()} drawn OVER home's buffer (layer $home): the page's DOM over them is covered"
    }

    /**
     * On [io]: SurfaceFlinger's dump, or null (the check then off, logged). The app's uid gets "Permission Denial: can't
     * dump SurfaceFlinger" (10-30, why the check never said anything): root's dump then, logged once.
     */
    private fun surfaceFlingerDump(): String? =
        runCatching {
            val p = ProcessBuilder("dumpsys", "SurfaceFlinger").redirectErrorStream(true).start()
            val own = p.inputStream.bufferedReader().use { it.readText() }.also { p.waitFor() }
            if (!own.startsWith("Permission Denial")) return@runCatching own
            if (!orderCheckViaRoot) WindowLog.i(TAG, "layer order check: SurfaceFlinger refuses the app's uid, read as root")
            orderCheckViaRoot = true
            andro.marchy.RootShell.run("dumpsys SurfaceFlinger", null, ROOT_DUMP_MS).output
        }.getOrElse {
            orderCheckBroken = true
            WindowLog.w(TAG, "layer order check: no SurfaceFlinger dump ($it); off")
            null
        }

    /** [g]'s window is under the finger: resized, or lifted over home for its move ([lift]). */
    private fun dragged(g: Geo): Boolean = (g.resizing || g.lifted) && g.visible && wins[g.id] != null

    private fun placeAll(
        t: SurfaceControl.Transaction,
        geos: List<Geo>,
    ) {
        // A full-screen Linux window keeps its own place ([linuxFullScreen]): neither placed nor hidden by the page.
        val shown = wins.values.filter { it.linuxFull }.mapTo(HashSet()) { it.id }
        pageAgrees(geos)
        for (g in geos.filterNot { it.id in shown }) {
            val win = wins[g.id] ?: continue
            shown += g.id
            if (!win.claimed) {
                WindowLog.i(TAG, "window ${win.id}: claimed by the reloaded page (its frame and bar are back)")
                // Its content too: a Linux window's consumer up within [CONSUMER_UP_MS], else re-bound.
                if (win.linux != null) main.postDelayed({ consumerCheck(win, "reclaimed") }, CONSUMER_UP_MS)
            }
            win.claimed = true
            win.shown = g.visible
            win.geo = g
            place(t, win, g)
            shown(win, g)
        }
        for (win in wins.values) {
            if (win.id in shown || !win.container.isValid) continue
            win.shown = false
            hideLayers(t, win)
        }
        publishBars()
        DisplayBoost.frame(geos.any(::dragged))
    }

    /**
     * The status bar's share of the windows (ShadeHost.windowBars, spec G-R): each shown window's title bar on screen -
     * a maximised one's title and controls only, its middle being the status bar's (TB1/TB2) - and the top-most
     * maximised window's merge. Home's surface is at the screen's top left, so window px are display px (main thread).
     */
    private fun publishBars() {
        val bars = ArrayList<Rect>()
        var merge: IntArray? = null
        for (win in wins.values.sortedBy { it.geo?.z ?: -1 }) merge = barsOf(win, bars) ?: merge
        dev.omalauncher.system.ShadeHost.current?.windowBars(bars, merge, ::barTouch)
    }

    /**
     * A touch the status bar strip took on a window's bar (ShadeHost: SystemUI's StatusBar window is under the strip, so
     * a hole there never reached home) into home's page, where the bar is: from the strip's window coordinates to the
     * WebView's (both at the screen's top left on the same display; main thread).
     */
    private fun barTouch(ev: MotionEvent) {
        val at = IntArray(2).also(web::getLocationOnScreen)
        val e = MotionEvent.obtain(ev)
        e.offsetLocation(ev.rawX - ev.x - at[0], ev.rawY - ev.y - at[1])
        web.dispatchTouchEvent(e)
        e.recycle()
    }

    /** [win]'s bar parts on screen into [out]; maximised, its merge (title end, controls start), else null. */
    private fun barsOf(
        win: Win,
        out: MutableList<Rect>,
    ): IntArray? {
        if (win.linuxFull) return null // full screen: no bar of its own on screen
        val g = win.geo?.takeIf { win.shown && it.visible && win.mirror != null } ?: return null
        val f = g.frame
        // The bar is the element above its body (DOM: ui/webwindows.tsx TitleBar).
        val bottom = g.body.top
        if (!g.maximised || g.titleEnd < 0 || g.controls < 0) {
            out += Rect(f.left, f.top, f.right, bottom)
            return null
        }
        out += Rect(f.left, f.top, g.titleEnd, bottom)
        out += Rect(g.controls, f.top, f.right, bottom)
        return intArrayOf(g.titleEnd, g.controls)
    }

    /**
     * At most one line a second (a page-driven move sends one a frame). "behind": how many newer page frames had already
     * arrived when this one was applied (0 now: each applies before the next draw). "lag": applies by window draws
     * between the frame's receipt and its apply ([FrameSync.lag]: 0 = on the draw that shows its page frame, 1, 2, 3+),
     * the content trailing the DOM chrome by that many frames (docs/WEB_WINDOWS.md "Measured lag"). "pf": the same counted
     * from the page frame itself ([FrameSync.pageLag]: catches a draw before the message reached the host), "rx": the
     * mean ms from the page frame to the host's receipt, "via": the channel the last one came on.
     */
    private fun logFrame(
        frame: Long,
        geos: List<Geo>,
    ) {
        val behind = sync.received - frame
        if (behind > 0) behindFrames++
        appliedFrames++
        val now = SystemClock.uptimeMillis()
        // An empty frame too (every window minimised): the ship check (ship.sh render_watch) reads "w.f" lines as the page alive.
        if (now - lastPlaceLog < PLACE_LOG_MS) return
        lastPlaceLog = now
        WindowLog.i(TAG, "w.f f$frame behind=$behind (${behindFrames}/$appliedFrames applies behind) lag=${sync.lag.joinToString("/")} pf=${sync.pageLag.joinToString("/")} rx=${"%.1f".format(sync.receiptMs / sync.pageLag.sum().coerceAtLeast(1))}ms (page ${"%.1f".format(rxPage / rxSplit.coerceAtLeast(1))} + hop ${"%.1f".format(rxHop / rxSplit.coerceAtLeast(1))}) via=$via " + geos.joinToString { "${it.id}@${it.body.toShortString()} clip ${it.clip.toShortString()} z${it.z} ${if (it.visible) "shown" else "hidden"}" })
    }

    private var lastPlaceLog = 0L
    private var behindFrames = 0
    private var appliedFrames = 0

    /**
     * [win] on screen for the first time (frame placed by the page's geometry and its display mirrored): the open's
     * latency logged, the number the next regression shows in (2026-10-30: Chrome's window 15-20 s after the tap).
     */
    private fun shown(
        win: Win,
        g: Geo,
    ) {
        if (win.shownAt != 0L || !g.visible || win.mirror == null) return
        win.shownAt = SystemClock.uptimeMillis()
        val ms = win.shownAt - win.openedAt
        val display = if (win.displayAt > 0) "display after ${win.displayAt - win.openedAt} ms" else "no display (KWin)"
        val line = "window ${win.id} (${win.linux?.offer?.appId ?: win.component.packageName}): shown $ms ms after open ($display)"
        if (ms > SHOWN_SLOW_MS) WindowLog.w(TAG, "$line - slow, over $SHOWN_SLOW_MS ms") else WindowLog.i(TAG, line)
    }


    /** [g] into [t]: the container at the body (cropped to its clip, rounded, ordered, faded, shown), the mirror in it. */
    private fun place(
        t: SurfaceControl.Transaction,
        win: Win,
        g: Geo,
    ) {
        val c = win.container
        if (!c.isValid) return
        if (!lift(t, win, g)) underRoot(t, win)
        frameAt(t, win, g)
        cornerRadius(t, c, g.radius)
        // Every window's z is its page order, a Linux one's as an Android one's: one parent (the root), one z each.
        t.setLayer(c, zOf(win, g))
        t.setAlpha(c, g.alpha)
        // Hidden is the layer, never the display's surface (a null surface stops the app).
        t.setVisibility(c, layerShown(win, g))
        fillUnder(t, win, g)
        val released = paced(win, g)
        // N3b: its popups' layers at its body in this same transaction (glued to it and its page), cut by the screen only.
        win.linux?.let { popups.place(t, it.kwin, WebWindowPopups.Origin(g.body.left.toFloat(), g.body.top.toFloat(), g.scale, g.visible && !g.clip.isEmpty)) }
        resizeContent(win, g.cw, g.ch, g.resizing)
        released?.let { counts -> if (win.linux == null && win.displayId >= 0) helper.settle(win.displayId, counts) else WindowLog.i(TAG, "$counts (Linux: no settle measure)") }
    }

    /**
     * RS1's counts: each step of a resize drag (a new body size) and each real resize ([resizeContent]) while it lasts;
     * on release (the first geometry without [Geo.resizing]) the final resize goes out and the settle is measured -
     * "window N: resize: R relayouts for S steps, settled X ms after release" (Android: the helper's display frames,
     * [Helper.settle]; Linux: no frame signal here, the counts only).
     */
    private fun paced(
        win: Win,
        g: Geo,
    ): String? {
        var released: String? = null
        if (g.resizing) {
            pacedStep(win, g)
        } else if (win.resizing) {
            win.resizing = false
            val final = if (g.bw != win.w || g.bh != win.h) 1 else 0
            released = "window ${win.id}: resize: ${win.relayouts + final} relayouts for ${win.steps} steps"
        }
        win.lastBw = g.bw
        win.lastBh = g.bh
        return released
    }

    /** One geometry of a resize drag: a step when the body changed, a relayout when the app's paced size did. */
    private fun pacedStep(
        win: Win,
        g: Geo,
    ) {
        if (!win.resizing) {
            win.resizing = true
            win.steps = 0
            win.relayouts = 0
        }
        if (g.bw != win.lastBw || g.bh != win.lastBh) win.steps++
        if (g.cw != win.w || g.ch != win.h) win.relayouts++
    }

    /**
     * RS1: the theme's surface under the app's layer in [win]'s container - what a grow shows until the app draws at
     * its new size (its last buffer anchored top left over it, never stretched). A color layer ([colorFill]: no buffer,
     * so HWC composes it as a solid color); the container's crop clips it. Shown only while resizing and
     * [FILL_HOLD_MS] after (an app's own translucency is never filled otherwise).
     */
    private fun fillUnder(
        t: SurfaceControl.Transaction,
        win: Win,
        g: Geo,
    ) {
        val now = SystemClock.uptimeMillis()
        if (g.resizing) win.fillUntil = now + FILL_HOLD_MS
        val on = now < win.fillUntil
        if (!on && win.fill == null) return
        val f = win.fill ?: newFill(win) ?: return
        if (win.fillColor != g.fill) paintFill(t, win, f, g.fill)
        // LH1: the body only - a color layer is unbounded, and the container's crop starts a radius above the body (its
        // round top corners hidden under the bar): lifted over home, a fill there would paint over the bar's bottom.
        if (win.fillSolid) t.setCrop(f, Rect(0, 0, g.bw, g.bh))
        t.setLayer(f, -1)
        t.setVisibility(f, on)
        if (on && !win.fillPending) {
            win.fillPending = true
            main.postDelayed({ win.fillPending = false; hideFill(win) }, FILL_HOLD_MS + 16)
        }
    }

    /** [win]'s fill hidden once its hold ran out with no new geometry (the page sends none when nothing moved). */
    private fun hideFill(win: Win) {
        val f = win.fill?.takeIf { it.isValid } ?: return
        if (SystemClock.uptimeMillis() < win.fillUntil) return
        SurfaceControl.Transaction().setVisibility(f, false).apply()
    }

    /**
     * [win]'s fill: a color layer (hidden Builder.setEffectLayer + Transaction.setColor, [colorFill]). It was a 1x1
     * buffer drawn through Surface(SurfaceControl).lockCanvas and scaled by [FILL_SCALE]: that Surface is a BLAST queue
     * whose CPU canvas never applies the display's transform hint (only HWUI/EGL pre-rotate), so its buffer went out
     * with transform 0, and on a panel mounted rotated (the razr's main display: framebufferSpace ROTATION_270) SF hands
     * HWC that buffer with the display's inverse, ROT_270; and the container's crop of a 1 px buffer scaled 8192x maps
     * to ~0.12 px of it, a 0x0 source crop. HWC took neither: the fill was CLIENT (GPU) on every resize (11-10 23:21
     * dump, "[BBQ] powos-ww-65-fill ... CLIENT ROT_270 ... 0.0 0.0 0.0 0.0"). A color layer has no buffer, transform
     * or source crop: HWC's SOLID_COLOR.
     */
    private fun newFill(win: Win): SurfaceControl? {
        if (!win.container.isValid) return null
        val b = SurfaceControl.Builder().setName("powos-ww-${win.id}-fill").setParent(win.container).setHidden(true)
        val solid = colorFill?.let { (layer, _) -> runCatching { layer.invoke(b) }.isSuccess } == true
        val f = if (solid) b.build() else b.setBufferSize(1, 1).setOpaque(true).build()
        if (!solid) SurfaceControl.Transaction().setScale(f, FILL_SCALE, FILL_SCALE).apply()
        win.fill = f
        win.fillSolid = solid
        win.fillColor = 0
        return f
    }

    /** Hidden SurfaceControl.Builder.setEffectLayer (API 31+; setColorLayer on 30) and Transaction.setColor, reflected. */
    private val colorFill by lazy {
        runCatching {
            HiddenApi.allow()
            val bc = SurfaceControl.Builder::class.java
            val layer = runCatching { bc.getMethod("setEffectLayer") }.getOrElse { bc.getMethod("setColorLayer") }
            layer to SurfaceControl.Transaction::class.java.getMethod("setColor", SurfaceControl::class.java, FloatArray::class.java)
        }.onFailure { WindowLog.w(TAG, "no color layer: the resize fill is a GPU-composed buffer", it) }.getOrNull()
    }

    private fun paintFill(
        t: SurfaceControl.Transaction,
        win: Win,
        f: SurfaceControl,
        argb: Int,
    ) {
        win.fillColor = argb
        if (win.fillSolid) {
            val rgb = floatArrayOf(((argb shr 16) and 0xff) / 255f, ((argb shr 8) and 0xff) / 255f, (argb and 0xff) / 255f)
            runCatching { colorFill?.second?.invoke(t, f, rgb) }.onFailure { WindowLog.w(TAG, "window ${win.id}: fill color not set", it) }
            return
        }
        val surface = android.view.Surface(f)
        runCatching {
            val canvas = surface.lockCanvas(null)
            canvas.drawColor(argb)
            surface.unlockCanvasAndPost(canvas)
        }.onFailure { WindowLog.w(TAG, "window ${win.id}: fill not drawn", it) }
        surface.release()
    }

    /**
     * [win]'s container back under [root] when it hangs elsewhere (home's surface, left by [fillScreen]): a container
     * outside the root is ordered against home's surface's children, not against the other windows, so its [Geo.z]
     * meant nothing there (docs/WEB_WINDOWS.md S6). A no-op for one under the root already.
     */
    private fun underRoot(
        t: SurfaceControl.Transaction,
        win: Win,
    ) {
        if (win.underRoot || win.linuxFull) return
        val r = root?.takeIf { it.isValid } ?: return
        if (!win.container.isValid) return
        t.reparent(win.container, r)
        win.underRoot = true
        if (win.lifted) {
            win.lifted = false
            WindowLog.i(TAG, "window ${win.id}: resize drag over: back under home's buffer, at the page's z (LH1)")
        } else {
            WindowLog.w(TAG, "window ${win.id}: its layer was outside the windows' root (left by full screen): back under it, at the page's z")
        }
    }

    /** [win]'s z: the page's, or [LIFT_LAYER] while lifted over home's buffer ([lift]). */
    private fun zOf(
        win: Win,
        g: Geo,
    ): Int = if (win.lifted) LIFT_LAYER else g.z

    /** [win]'s layer shown for [g]; a lifted one is outside the root, so it is hidden under the switcher itself. */
    private fun layerShown(
        win: Win,
        g: Geo,
    ): Boolean = g.visible && !g.clip.isEmpty && win.mirror != null && !(win.lifted && underSwitcher)

    /**
     * LH1 (11-11, the phone's resize traces ww-resize-1111-00*: home's page frame was the cost - every move rewrote the
     * CSS masks that cut the dragged window's hole, repainting `.page-under`'s mask and every lower window's frame):
     * while the page says so ([Geo.lifted], ui/webwindows.tsx liftStart - only the top window of its page, for a resize
     * drag), [win]'s container hangs ABOVE home's buffer (home's bounds layer, as [fullLayer]'s and the popups', at
     * [LIFT_LAYER]: under both), so the page needs no hole for it and writes its masks once at the drag's start and once
     * at its end. Same transaction as the page frame that dropped (or brought back) the hole; the page overlaps each
     * switch by a few frames, lifted with the hole still cut, so a late apply never shows the page over the app.
     * true: lifted (already, or now). [underRoot] brings it back once the page stops saying so.
     */
    private fun lift(
        t: SurfaceControl.Transaction,
        win: Win,
        g: Geo,
    ): Boolean {
        if (!g.lifted || win.linuxFull) return false
        if (win.lifted) return true
        val move = web.rootSurfaceControl?.buildReparentTransaction(win.container) ?: return false
        t.merge(move)
        win.lifted = true
        win.underRoot = false
        WindowLog.i(TAG, "window ${win.id}: lifted over home's buffer for its resize drag (LH1)")
        return true
    }

    /** A new body size ([bw]x[bh] px) to [win]'s source: KWin's window size, or its display's (the helper). */
    private fun resizeContent(
        win: Win,
        bw: Int,
        bh: Int,
        live: Boolean = false,
    ) {
        if (bw == win.w && bh == win.h && (live || !win.liveSized)) return
        val src = win.linux
        if (src != null) {
            linuxResize(win, src, bw, bh)
        } else if (win.displayId >= 0) {
            win.w = bw
            win.h = bh
            // The app lays out at the body's real size; the crop already follows the DOM (its last frame shows anchored
            // top-left until it draws at the new size).
            // RS12: while its edge is dragged only the app's task is; the display takes the final size.
            win.liveSized = live
            if (live) helper.drag(win.displayId, bw, bh) else helper.resize(win.displayId, bw, bh, win.dpi)
        }
    }

    /** KWin's window [src] of [win] laid out at [bw] x [bh] px, its buffer queue and the consumer's crop the same. */
    private fun linuxResize(
        win: Win,
        src: LinuxSource,
        bw: Int,
        bh: Int,
    ) {
        win.w = bw
        win.h = bh
        if (bw > src.bw || bh > src.bh) growBuffers(win, src, maxOf(bw, bh))
        // KWin lays the window out at the body's size; the consumer's crop and the buffer queue's size follow in
        // this transaction, so its next frames show 1:1 (one of the old size is dropped by the queue, never stretched).
        // Its own transaction, applied now: a buffer size riding [t] (applyTransactionOnDraw merges it into the
        // view's next frame natively) would skip SurfaceControl's Java-side queue resize - every later frame rejected.
        if (src.content.isValid) SurfaceControl.Transaction().setBufferSize(src.content, bw, bh).apply()
        andro.marchy.WebWindowSource.crop(src.handle, bw, bh)
        andro.marchy.WebWindowSource.size(src.kwin, bw, bh)
    }

    /**
     * [src]'s consumer again with square buffers of [side] px: the body outgrew them (unfolded 2268x2440 -> the cover's
     * 1116x2484). KWin shows a task only as large as its buffers, so a full-screen game would stay cropped to the old
     * ones. On the consumer's lane: the old consumer stops, the new one starts (KWin re-imports, as on a reconnect).
     */
    private fun growBuffers(
        win: Win,
        src: LinuxSource,
        side: Int,
    ) {
        WindowLog.i(TAG, "window ${win.id}: body outgrew its buffers ${src.bw}x${src.bh}: consumer again at ${side}x$side")
        src.bw = side
        src.bh = side
        src.lane.run {
            val h = src.handle
            if (h == 0L || win.closed) return@run
            src.handle = 0
            andro.marchy.WebWindowSource.stop(h)
            src.starting.set(false)
            startConsumer(win, src)
        }
    }

    /**
     * The window's layers for [g] into [t]: the container at the body's place on screen, scaled as the element is
     * (a page's zoom, the window's own), cropped to the body's clip in its own px - and [Geo.radius] above it, under
     * the DOM title bar, so the rounded corners round only the body's bottom (its top ones are under the bar, which is
     * DOM over home's buffer and has no content of the window under it). The mirror (or Linux content) at 0,0, cropped
     * to the body's own size.
     */
    private fun frameAt(
        t: SurfaceControl.Transaction,
        win: Win,
        g: Geo,
    ) {
        val c = win.container
        val s = g.scale
        t.setPosition(c, g.body.left.toFloat(), g.body.top.toFloat())
        t.setScale(c, s, s)
        val crop = clipOf(g)
        t.setCrop(c, crop)
        win.mirror?.takeIf { it.isValid }?.let { m ->
            t.setPosition(m, 0f, 0f)
            t.setScale(m, 1f, 1f)
            t.setCrop(m, Rect(0, 0, g.bw, g.bh))
        }
    }

    /** [g]'s visible part in the container's own px, [Geo.radius] above the body when its top shows; 0,0,0,0: none. */
    private fun clipOf(g: Geo): Rect {
        val local = { v: Int, o: Int -> (v - o) / g.scale }
        val r = Math.ceil(g.radius.toDouble()).toInt()
        val top = if (g.clip.top <= g.body.top) -r else Math.floor(local(g.clip.top, g.body.top).toDouble()).toInt()
        val crop =
            Rect(
                Math.floor(local(g.clip.left, g.body.left).toDouble()).toInt().coerceAtLeast(0),
                top,
                Math.ceil(local(g.clip.right, g.body.left).toDouble()).toInt().coerceAtMost(g.bw),
                Math.ceil(local(g.clip.bottom, g.body.top).toDouble()).toInt().coerceAtMost(g.bh),
            )
        return if (crop.isEmpty) Rect() else crop
    }

    private val setCornerRadius by lazy {
        runCatching {
            HiddenApi.allow()
            SurfaceControl.Transaction::class.java.getMethod("setCornerRadius", SurfaceControl::class.java, Float::class.javaPrimitiveType)
        }.onFailure { WindowLog.w(TAG, "no setCornerRadius: square windows", it) }.getOrNull()
    }

    private fun cornerRadius(
        t: SurfaceControl.Transaction,
        sc: SurfaceControl,
        r: Float,
    ) {
        runCatching { setCornerRadius?.invoke(t, sc, r) }
    }

    // ---- home's surface recreated (stop/start, screen off/on, fold) --------------------------------------------------------

    /**
     * Home's window surface is destroyed when home stops and made anew when it shows again (WindowManager: "HomeShell
     * ... state from DRAW_PENDING to NO_SURFACE; reason: destroySurface"; VRI "relayoutWindow result ...
     * surfaceControlChanged:true"). [root] was a child of the OLD surface: it stayed a valid handle but an orphan
     * (`dumpsys SurfaceFlinger --list`: "powos-webwindows#5397 z=-1" with no parentId), so every window - and every
     * window opened after (root() reused it) - showed nothing (the user, 2026-10-30: "when I got to the home again the
     * chrome window had no content"). Now the root is re-parented onto each new surface in the transaction that goes
     * with its first frame; containers and mirrors hang under the root and come with it, the apps never relaunch.
     *
     * HACK: ViewRootImpl.addSurfaceChangedCallback / SurfaceChangedCallback are hidden (what SurfaceView uses),
     * reflected through a Proxy. Fallback (public, API 34): window visibility back to VISIBLE -> re-parent on the next
     * pre-draw. Real fix: none public for a child layer of a window's own surface.
     */
    private var surfaceWatched = false

    private fun watchSurface() {
        if (surfaceWatched) return
        val vri = web.rootSurfaceControl ?: return
        surfaceWatched = true
        if (hookSurfaceChanged(vri)) return
        if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.UPSIDE_DOWN_CAKE) reattachWhenVisible()
    }

    /** ViewRootImpl.addSurfaceChangedCallback with a Proxy of its hidden interface; false: refused. */
    private fun hookSurfaceChanged(vri: Any): Boolean =
        runCatching {
            HiddenApi.allow()
            val cb = Class.forName("android.view.ViewRootImpl\$SurfaceChangedCallback")
            val proxy = java.lang.reflect.Proxy.newProxyInstance(cb.classLoader, arrayOf(cb)) { p, m, args -> surfaceCall(p, m.name, args) }
            vri.javaClass.getMethod("addSurfaceChangedCallback", cb).invoke(vri, proxy)
        }.onFailure { WindowLog.w(TAG, "no surface callback: re-attached on window visibility instead", it) }.isSuccess

    /** One call on the surface callback's Proxy (UI thread). */
    private fun surfaceCall(
        proxy: Any,
        name: String,
        args: Array<out Any?>?,
    ): Any? =
        when (name) {
            "surfaceCreated", "surfaceReplaced" -> {
                pokeVisibility(name)
                reattach(args?.getOrNull(0) as? SurfaceControl.Transaction, name).let { null }
            }
            "surfaceDestroyed" -> WindowLog.i(TAG, "home's surface destroyed: ${wins.size} window(s) wait for the next one").let { null }
            "hashCode" -> System.identityHashCode(proxy)
            "equals" -> proxy === args?.getOrNull(0)
            "toString" -> "powos-webwindows surface watch"
            else -> null
        }

    /** The public fallback: window visible again -> re-parent on the next pre-draw (the new surface is made in that traversal). */
    @androidx.annotation.RequiresApi(android.os.Build.VERSION_CODES.UPSIDE_DOWN_CAKE)
    private fun reattachWhenVisible() {
        web.viewTreeObserver.addOnWindowVisibilityChangeListener { v ->
            if (v != android.view.View.VISIBLE) return@addOnWindowVisibilityChangeListener
            val vto = web.viewTreeObserver
            vto.addOnPreDrawListener(
                object : android.view.ViewTreeObserver.OnPreDrawListener {
                    override fun onPreDraw(): Boolean {
                        if (vto.isAlive) vto.removeOnPreDrawListener(this)
                        reattach(null, "visible")
                        return true
                    }
                },
            )
        }
    }

    /** Main thread: [root] onto home's current surface ([t]: the new surface's first-frame transaction, else applied now); lost mirrors made again. */
    private fun reattach(
        t: SurfaceControl.Transaction?,
        why: String,
    ): Boolean {
        val r = root?.takeIf { it.isValid } ?: return false
        val re = underHome(r, "home's surface $why") ?: run { WindowLog.w(TAG, "home's surface $why: no surface to re-attach to"); return false }
        fullAgain(re, why)
        if (t != null) t.merge(re) else re.apply()
        WindowLog.i(TAG, "home's surface $why: windows' root re-attached (${wins.size} window(s): ${wins.values.joinToString { "${it.id}@d${it.displayId}" }})")
        for (w in wins.values) if (w.displayId >= 0 && w.mirror?.isValid == false) io.post { remirror(w) }
        // Every window's whole layer state again, from the page's next frame (not only when its geometry next changes).
        resend("home's surface $why")
        return true
    }

    /**
     * FS9 (11-05 21:38, unfolded: Broforce launched, home stayed in front - "the game's window not in front"): every
     * full-screen Linux window's layer onto home's CURRENT surface in [re] too. [fillScreen] hangs it on home's surface
     * itself, not under the root, so moving only the root left a game full screen since before a screen off/on on the
     * dead surface ("layer not reachable from root"): nothing of it on screen, home's page under it, its own KWin "again"
     * showed it there. The layer's own position, crop, z and visibility go with it.
     */
    private fun fullAgain(
        re: SurfaceControl.Transaction,
        why: String,
    ) {
        var any = false
        for (w in wins.values) {
            if (!w.linuxFull || w.closed || !fullLayer(re, w)) continue
            any = true
            WindowLog.i(TAG, "home's surface $why: full-screen window ${w.id} re-attached above home's buffer")
        }
        popups.reattach(re) // N3b: popup layers hang on home's surface too
        // FS10: and again after the new surface's first draw - a placement queued before must not land last.
        if (any) main.post { restateFull("home's surface $why") }
    }

    /**
     * HACK: home's WebView told it is hidden and shown again (two visibility changes in one UI message: nothing draws
     * between them), so Chromium updates the page's visibility and restarts its frames. 10-31 15:37: home's surface
     * came back but the page's rAF stayed paused, no "w.f" for ~9 s. Real fix: Chromium re-derives the page's
     * visibility when the WebView's window surface is re-made (it does on a window visibility change only).
     */
    private fun pokeVisibility(why: String) {
        if (web.visibility != android.view.View.VISIBLE) return
        web.visibility = android.view.View.INVISIBLE
        web.visibility = android.view.View.VISIBLE
        web.invalidate()
        WindowLog.i(TAG, "home's page visibility poked: $why")
    }

    /**
     * Main thread: the helper's "quiet <displayId> <ms> <rebinds>" - no display frame for <ms> since its last resize
     * ([FrozenWatch]). A window whose app is alive and on screen is re-bound in place (never closed for the user).
     */
    private fun quiet(line: String) {
        val a = line.split(' ')
        val displayId = a.getOrNull(1)?.toIntOrNull() ?: return
        val ms = a.getOrNull(2)?.toLongOrNull() ?: return
        val w = wins.values.firstOrNull { it.displayId == displayId } ?: return
        val alive = !w.closed && w.landed && !w.full && w.leftAt == 0L
        val visible = w.shown && homeShown()
        if (!FrozenWatch.rebind(ms, alive, visible)) {
            WindowLog.i(TAG, "window ${w.id}: no VD frames for ${ms} ms after a resize, not rebound (alive $alive, visible $visible)")
            return
        }
        WindowLog.w(TAG, "window ${w.id}: FROZEN (no VD frames for ${"%.1f".format(ms / 1000.0)}s) - rebinding")
        helper.rebind(displayId)
    }

    /** On [io]: [w]'s display mirrored again into its container (its mirror lost), the app left running as it is. */
    private fun remirror(w: Win) {
        if (w.closed) return
        val out = runCatching { mirror(w.displayId) }.getOrNull() ?: run { WindowLog.w(TAG, "window ${w.id}: display ${w.displayId} not mirrored again"); return }
        main.post {
            if (w.closed || !w.container.isValid) return@post out.release()
            w.mirror?.release()
            w.mirror = out
            val t = SurfaceControl.Transaction().reparent(out, w.container).setLayer(out, 0).setVisibility(out, true).setCrop(out, Rect(0, 0, 0, 0))
            w.geo?.let { place(t, w, it) }
            t.apply()
            WindowLog.i(TAG, "window ${w.id}: display ${w.displayId} mirrored again")
            resend("window ${w.id} mirrored again")
        }
    }

    // ---- input: the page's DOM decides what a touch is on, the host delivers it (docs "Element model") ---------------

    /**
     * Every touch on home as the WebView gets it ([HomeWebView.touchHook], main thread) - only WATCHED, never taken: the
     * window's frame (bar, buttons, edges, tile menu, dividers) is DOM, and the page's own hit test decides what a press
     * is on, so a menu, a popover or another window's bar over a window gets its touches by DOM order alone. The gesture
     * is kept so that a Linux window the page says was pressed ([forward] "down") gets the WHOLE gesture natively from
     * its first event, every pointer (Z4) - not the page's single pointer.
     */
    private var gesture: MotionEvent? = null

    /**
     * The last gesture that ended (UP/CANCEL) before any window claimed it: its DOWN, its end and when, so a page answer
     * ([forward] "down") that comes after the finger lifted still gives the Linux window the whole tap ([linuxClaim]).
     * A quick tap (adb's `input tap`, a fast finger) ends before the page's pointerdown reaches the host: [gesture] was
     * already null then and the tap went nowhere - home logged "gesture to KWin window" and KWin got nothing (11-10
     * ww-popups: 15 gestures logged, 0 XI2 touches in Xwayland; one tap of 15 got through at 09:20).
     */
    private var endedDown: MotionEvent? = null
    private var endedUp: MotionEvent? = null
    private var endedAt = 0L

    /** The Linux window the current gesture belongs to (the page pressed its body), else null. */
    private var linuxTouch: Win? = null

    /** N3b: the gesture began on a popup layer of this window ([popupDown]): all of it is the window's, none the page's. */
    private var popupTouch: Win? = null

    /** N3b: every Linux web window's popups as layers of their own (kwin 0063 mode 2 + 0064). Main thread. */
    private val popups by lazy {
        WebWindowPopups(context, { web.rootSurfaceControl }, main) { kwin ->
            WindowLog.i(TAG, "window kwin $kwin left the screen with popups open: dismiss")
            andro.marchy.WebWindowSource.dismissPopups(kwin)
        }
    }

    /** KWin's "popup" for Linux window [kwin] (mode 2): its layer made or moved. Main thread. */
    internal fun linuxPopup(
        kwin: Int,
        id: Int,
        geo: PopupGeo,
    ) {
        if (wins.values.none { it.linux?.kwin == kwin && !it.closed }) {
            WindowLog.i(PopupLog.TAG, "popup $kwin $id: no web window for it")
            return
        }
        popups.popup(kwin, id, geo)
    }

    /** [win] (not on the page this frame) hidden: its container and its popups' layers. */
    private fun hideLayers(
        t: SurfaceControl.Transaction,
        win: Win,
    ) {
        t.setVisibility(win.container, false)
        win.linux?.let { popups.place(t, it.kwin, null) }
    }

    /** Linux window [w] going: its popup layers and their gesture with it (N3b). */
    private fun popupsGo(w: Win) {
        if (popupTouch === w) popupTouch = null
        w.linux?.let { popups.closed(it.kwin) }
    }

    /**
     * N3b, every touch on home first: a gesture begun on a popup layer goes on being its window's (true: taken), and a
     * DOWN is checked against the popups ([popupDown]).
     */
    private fun popupGesture(ev: MotionEvent): Boolean {
        val w = popupTouch
        if (w == null) {
            if (ev.actionMasked == MotionEvent.ACTION_DOWN) return popupDown(ev)
            dismissTap.step(ev)
            return false
        }
        linuxInput(w, ev)
        if (ev.actionMasked == MotionEvent.ACTION_UP || ev.actionMasked == MotionEvent.ACTION_CANCEL) popupTouch = null
        return true
    }

    /** The gesture that closed the popups by its DOWN outside them ([DismissTap]). */
    private val dismissTap by lazy { DismissTap(android.view.ViewConfiguration.get(context).scaledTouchSlop.toFloat()) }

    /** KWin's "popup-gone". Main thread. */
    fun linuxPopupGone(
        kwin: Int,
        id: Int,
    ) = popups.gone(kwin, id)

    /**
     * N3b, a DOWN on home ([onTouch]): on a popup layer, the gesture is its window's (true - KWin's task finds the popup
     * under the finger; the page never sees it, the popup covers it). Elsewhere, with popups open: every window whose
     * body isn't under the finger is told "dismiss" (a click outside a menu closes it; one on the window's body is
     * KWin's own: the page gives the window that touch, and its task dismisses).
     */
    private fun popupDown(ev: MotionEvent): Boolean {
        dismissTap.over()
        val open = popups.parents()
        if (open.isEmpty()) return false
        val at = IntArray(2).also(web::getLocationInWindow)
        val x = ev.getX(0) + at[0]
        val y = ev.getY(0) + at[1]
        val kwin = popups.at(x, y)
        val win = kwin?.let { k -> wins.values.firstOrNull { it.linux?.kwin == k && !it.closed } }
        if (win != null) {
            popupTouch = win
            WindowLog.i(TAG, "window ${win.id}: a touch on its popup at ${x.toInt()},${y.toInt()}")
            // Its DOWN now, from this event: the gesture is kept for the page's claim only after this ([onTouch]), so
            // [linuxClaim] had none to give and every tap on a menu reached no app (found on the emulator 12-30).
            dropEnded()
            linuxFocus(win)
            linuxInput(win, ev)
            return true
        }
        if (dismissOutside(open, x.toInt(), y.toInt())) dismissTap.began(ev)
        return false
    }

    /** A DOWN at [x], [y] off every popup: each window of [open] whose body isn't under it is told "dismiss"; true: one was. */
    private fun dismissOutside(
        open: Set<Int>,
        x: Int,
        y: Int,
    ): Boolean {
        var told = false
        for (k in open) {
            val w = wins.values.firstOrNull { it.linux?.kwin == k } ?: continue
            if (w.geo?.body?.contains(x, y) == true && !w.linuxFull) continue
            WindowLog.i(TAG, "window ${w.id}: a tap outside it and its popups: dismiss")
            andro.marchy.WebWindowSource.dismissPopups(k)
            told = true
        }
        return told
    }

    /** The KWin window that last got "focus" from a touch here: told again only when another one is touched. */
    private var linuxFocused = -1

    private fun logImmersiveTouch(ev: MotionEvent) {
        val a = ev.actionMasked
        // TB1 evidence: cancellation alone does not identify its owner (SystemUI, WebView,
        // another gesture). Keep native receipt and actual status visibility separate from
        // the app's requested hidden state. Never reveal a title bar just on CANCEL.
        if (barsHiddenForWindow && a != MotionEvent.ACTION_MOVE) {
            val status = web.rootWindowInsets?.isVisible(android.view.WindowInsets.Type.statusBars())
            WindowLog.i(TAG, "TB1 input: home action=$a raw=${ev.rawX},${ev.rawY} local=${ev.x},${ev.y} fingers=${ev.pointerCount} statusVisible=$status hiddenWindows=${wins.values.filter(::barHiddenOnScreen).map { it.id }}")
            if (a == MotionEvent.ACTION_CANCEL) main.postDelayed({
                WindowLog.i(TAG, "TB1 input: after cancel statusVisible=${web.rootWindowInsets?.isVisible(android.view.WindowInsets.Type.statusBars())} hiddenRequested=$barsHiddenForWindow")
            }, 100)
        }
    }

    private fun onTouch(ev: MotionEvent): Boolean {
        val a = ev.actionMasked
        logImmersiveTouch(ev)
        imeGesture(ev)
        if (popupGesture(ev)) return true
        if (a == MotionEvent.ACTION_DOWN) {
            gesture?.recycle()
            gesture = MotionEvent.obtain(ev)
            dropEnded()
            linuxTouch = null
            fullEdge = null
            // A full-screen Linux window's top / bottom edge strip stays home's (FL2): the status bar's pull-down and
            // the home gesture reach the page, and pulling in from there leaves full screen.
            fullEdgeAt(ev)?.let { e ->
                // GQ1: the page runs again before this gesture's first event reaches it.
                quietCheck("edge gesture", edge = true)
                fullEdge = e
                return false
            }
        }
        // An edge pull in progress, or (TB2) a full-screen window's revealed bar: the page's.
        if (edgeOrReveal(ev)) return false
        // A full-screen Linux window is over all of home (nothing of the page is on screen): every other touch is its.
        fullLinux()?.let { return linuxInput(it, ev) }
        val claimed = linuxTouch
        claimed?.let { linuxInput(it, ev) }
        if (a == MotionEvent.ACTION_UP || a == MotionEvent.ACTION_CANCEL) endGesture(ev, claimed != null)
        return false
    }

    /** The gesture ended at [ev]: kept ([endedDown]) when no window claimed it yet - the page's answer may still come. */
    private fun endGesture(
        ev: MotionEvent,
        claimed: Boolean,
    ) {
        val g = gesture
        gesture = null
        dropEnded()
        if (claimed || g == null) {
            g?.recycle()
            return
        }
        endedDown = g
        endedUp = MotionEvent.obtain(ev)
        endedAt = SystemClock.uptimeMillis()
    }

    private fun dropEnded() {
        endedDown?.recycle()
        endedUp?.recycle()
        endedDown = null
        endedUp = null
    }

    /** A gesture begun in a full-screen Linux window's edge strip ([fullEdgeAt]): its window, start and side (-1 top, 1 bottom). */
    private class FullEdge(
        val id: Int,
        val y0: Float,
        val side: Int,
    )

    private var fullEdge: FullEdge? = null

    /**
     * TB2 (docs/WEB_WINDOWS.md "Title bar: native parity"): the full-screen Linux window whose bar a pull in from the top
     * edge revealed (AOSP's full immersive header, shown with the transient status bar), else -1. Its layer's top is
     * cropped under the page's bar ([fullLayer]); touches on the bar are the page's ([revealTouch]); hidden again
     * [BAR_REVEAL_MS] after the last touch on it (SystemUI's AutoHideController), [BAR_USER_HIDE_MS] after a touch on
     * the app. Main thread.
     */
    private var revealedFull = -1

    /** The gesture now began on the revealed bar ([revealTouch]). */
    private var revealTouching = false
    private val revealHide = Runnable { revealFull(-1, "idle") }

    /** The revealed bar's bottom in home's window px: under the status bar (its room kept while hidden), [TITLE_DP] tall. */
    private fun revealBottom(): Int {
        val insets = web.rootWindowInsets
        val bar = insets?.getInsetsIgnoringVisibility(android.view.WindowInsets.Type.statusBars())?.top ?: 0
        val cut = insets?.getInsets(android.view.WindowInsets.Type.displayCutout())?.top ?: 0
        return maxOf(bar, cut) + (TITLE_DP * density()).toInt()
    }

    /** TB2: full-screen window [id]'s bar revealed (-1: hidden), told to the page ("webwindows.reveal"); [why]: the log's. */
    private fun revealFull(
        id: Int,
        why: String,
    ) {
        main.removeCallbacks(revealHide)
        if (id >= 0) main.postDelayed(revealHide, BAR_REVEAL_MS)
        if (id == revealedFull) return
        val was = revealedFull
        revealedFull = id
        revealTouching = false
        if (was >= 0) emit("webwindows.reveal", mapOf("id" to was, "on" to false))
        if (id >= 0) emit("webwindows.reveal", mapOf("id" to id, "on" to true))
        WindowLog.i(TAG, "TB2: window ${if (id >= 0) id else was}: full-screen bar ${if (id >= 0) "revealed" else "hidden"} ($why)")
        restateFull("TB2 bar ${if (id >= 0) "revealed" else "hidden"}")
        quietCheck("TB2 bar reveal")
    }

    /** [onTouch]'s: [ev] is an edge pull's ([edgePull]) or (TB2) on a revealed full-screen bar ([revealTouch]) - the page's. */
    private fun edgeOrReveal(ev: MotionEvent): Boolean {
        fullEdge?.let { e ->
            edgePull(e, ev)
            return true
        }
        return revealTouch(ev)
    }

    /**
     * TB2: [ev] while a full-screen window's bar is revealed - true: the gesture began on the bar (the page's: it is
     * passed on, and keeps the bar up until [BAR_REVEAL_MS] after it ends); a gesture on the app hides the bar soon.
     */
    private fun revealTouch(ev: MotionEvent): Boolean {
        if (revealedFull < 0) return false
        val a = ev.actionMasked
        if (a == MotionEvent.ACTION_DOWN) {
            revealTouching = yOf(ev) < revealBottom()
            main.removeCallbacks(revealHide)
            if (!revealTouching) main.postDelayed(revealHide, BAR_USER_HIDE_MS)
        }
        if (!revealTouching) return false
        if (a == MotionEvent.ACTION_UP || a == MotionEvent.ACTION_CANCEL) {
            revealTouching = false
            main.postDelayed(revealHide, BAR_REVEAL_MS)
        }
        return true
    }

    /** [ev]'s first finger's y in home's window px. */
    private fun yOf(ev: MotionEvent): Float = ev.getY(0) + IntArray(2).also(web::getLocationInWindow)[1]

    /** [ev]'s first finger in the edge strip of the full-screen Linux window, if one is full screen; else null. */
    private fun fullEdgeAt(ev: MotionEvent): FullEdge? {
        val w = fullLinux() ?: return null
        val y = yOf(ev)
        val h = context.getSystemService(android.view.WindowManager::class.java).maximumWindowMetrics.bounds.height()
        val insets = web.rootWindowInsets
        val min = (EDGE_STRIP_DP * density()).toInt()
        val top = maxOf(min, insets?.getInsets(android.view.WindowInsets.Type.statusBars())?.top ?: 0)
        val bottom = maxOf(min, insets?.getInsets(android.view.WindowInsets.Type.systemGestures())?.bottom ?: 0)
        val side = fullScreenEdge(y, h, top, bottom)
        return if (side == 0) null else FullEdge(w.id, y, side)
    }

    /**
     * A pull in from [e]'s edge, past [EDGE_PULL_DP]: from the top, its bar slides in over it (TB2, [revealFull]: AOSP's
     * immersive header comes with the transient status bar, the app stays full screen); from the bottom, the window
     * leaves full screen ([toWindow]).
     */
    private fun edgePull(
        e: FullEdge,
        ev: MotionEvent,
    ) {
        when (ev.actionMasked) {
            MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                fullEdge = null
                quietCheck("edge gesture over")
            }
            MotionEvent.ACTION_MOVE -> {
                val dy = yOf(ev) - e.y0
                if (dy * -e.side > EDGE_PULL_DP * density()) {
                    fullEdge = null
                    if (edgePullReveals(e.side)) {
                        revealFull(e.id, "top edge pull")
                    } else {
                        WindowLog.i(TAG, "window ${e.id}: bottom edge pull: leaves full screen")
                        toWindow(e.id)
                    }
                }
            }
        }
    }

    /**
     * Home or Back with a full-screen Linux window (FL3: no app state leaves the user without a way home): it leaves
     * full screen, back in its window. True: one did (ShellActivity's Back then stops there).
     */
    fun leaveFullScreen(why: String): Boolean {
        val w = wins.values.firstOrNull { it.linuxFull } ?: return false
        WindowLog.i(TAG, "window ${w.id}: $why: leaves full screen")
        return toWindow(w.id)
    }

    /** GQ1: home's page paused ([GameBoost.pageQuiet]) - by [quietCheck] only, which also resumes it. Main thread. */
    private var pageQuiet = false

    /** [rootShown]'s full-screen windows hidden (a swipe headed home: home's page shows through) - GQ1 runs the page. */
    private var fullHidden = false

    /**
     * GQ1: home's page paused while a game's immersive full screen covers it, running again the moment any of it can
     * show or take a gesture ([GameBoost.pageQuiet]); [why]: the log's. Main thread; called on every change of what
     * it reads (full screen on/off, a window closed, the switcher up/down, an edge gesture's start/end).
     */
    private fun quietCheck(
        why: String,
        edge: Boolean = fullEdge != null || revealedFull >= 0,
    ) {
        val gameFull = wins.values.any { it.linuxFull && it.immersive && !it.closed && it.linux != null }
        val want = GameBoost.pageQuiet(gameFull, underSwitcher || fullHidden || dev.omalauncher.system.Switcher.open, edge)
        if (want == pageQuiet) return
        pageQuiet = want
        runCatching { if (want) web.onPause() else web.onResume() }.onFailure { WindowLog.w(TAG, "GQ1: home's page pause/resume failed", it) }
        WindowLog.i(TAG, "GQ1: home's page ${if (want) "paused under a game's full screen" else "running again"} ($why)")
    }

    /** The full-screen Linux window, unless the switcher is up, else null. */
    private fun fullLinux(): Win? {
        if (underSwitcher) return null
        val w = wins.values.firstOrNull { it.linuxFull && it.linux != null } ?: return null
        // IR1: a stale full screen (its window closed, its layer or consumer gone, KWin closed it) never takes touches.
        val why = staleFull(w) ?: return w
        if (staleFullLogged != w.id) {
            staleFullLogged = w.id
            WindowLog.w(TAG, "IR1: window ${w.id} is marked full screen but $why: its touches go to home's page")
            // The page's model wins: back in its window, as the page shows it.
            if (w.fullListedAt != 0L && !w.closed) main.post { linuxFullScreen(w, false) }
        }
        return null
    }

    /**
     * The page's "w.f" against the host's windows: an id the host has no more is told closed ([staleInPage]); a
     * full-screen Linux window it lists as a plain window (its "webwindows.full" lost, a page reload) is marked since
     * when, for [fullLinux]'s IR1 check.
     */
    private fun pageAgrees(geos: List<Geo>) {
        val listed = geos.mapTo(HashSet()) { it.id }
        listed.filterNot { it in wins }.forEach(::staleInPage)
        val now = SystemClock.uptimeMillis()
        wins.values.filter { it.linuxFull }.forEach { w -> w.fullListedAt = if (w.id !in listed) 0L else w.fullListedAt.takeIf { it != 0L } ?: now }
    }

    /** The window [fullLinux] last refused (logged once). */
    private var staleFullLogged = -1

    /** Why full-screen Linux window [w] must not take touches (IR1), or null: it may. */
    private fun staleFull(w: Win): String? {
        val src = w.linux ?: return "not a Linux window"
        val now = SystemClock.uptimeMillis()
        val listed = w.fullListedAt != 0L && now - w.fullListedAt > STALE_FULL_MS && now - w.linuxFullAt > STALE_FULL_MS
        return when {
            w.closed -> "closed"
            !w.container.isValid -> "its layer is gone"
            src.kwinClosed -> "KWin closed it"
            src.handle == 0L -> "its consumer is stopped"
            listed -> "the page shows it as a plain window (not full screen) for ${now - w.fullListedAt} ms"
            else -> null
        }
    }

    /** Ids in the page's "w.f" this host has no window for (each told once). */
    private val staleIds = HashSet<Int>()

    /** The page's "w.f" lists window [id], which the host has no more: the page drops it ("webwindows.closed"). */
    private fun staleInPage(id: Int) {
        if (id < 0 || !staleIds.add(id)) return
        WindowLog.w(TAG, "window $id is in the page's w.f but not the host's: the page told it is closed")
        emit("webwindows.closed", id)
    }

    /**
     * The page pressed [win]'s body ("webwindows.input" "down"): the gesture is the Linux window's from here, its DOWN
     * replayed from [gesture] (the page's answer comes after the WebView saw it).
     * HACK: the moves between the DOWN and the page's answer (one frame, ~8 ms) are not replayed - KWin sees the first
     * move after them as a small jump. Real fix: the page's hit regions on the host side (S4), deciding at the DOWN.
     */
    private fun linuxClaim(win: Win) {
        val src = win.linux ?: return
        linuxTouch = win
        linuxFocus(win)
        val g = win.geo
        val down = gesture
        val late = down == null && endedDown != null && SystemClock.uptimeMillis() - endedAt <= LATE_CLAIM_MS
        WindowLog.i(TAG, "window ${win.id}: gesture to KWin window ${src.kwin}${g?.let { " (body ${it.body.toShortString()} x${it.scale})" } ?: ""}${claimNote(src, down != null, late)}")
        if (down != null) {
            linuxInput(win, down)
        } else if (late) {
            replayEnded(win)
        }
    }

    /** KWin's focus to [win]'s window, told once per change of the touched one. */
    private fun linuxFocus(win: Win) {
        val src = win.linux ?: return
        if (linuxFocused == src.kwin) return
        linuxFocused = src.kwin
        andro.marchy.WebWindowSource.focus(src.kwin)
    }

    /** What [linuxClaim] gives KWin, for its log line. */
    private fun claimNote(
        src: LinuxSource,
        live: Boolean,
        late: Boolean,
    ): String =
        when {
            src.handle == 0L -> ": its consumer isn't up, dropped"
            live -> ""
            late -> ": the finger lifted ${SystemClock.uptimeMillis() - endedAt} ms before the page's answer, its down and up replayed"
            else -> ": no gesture to give it (it ended over $LATE_CLAIM_MS ms ago, or never began here), nothing sent"
        }

    /**
     * The tap that ended before the page claimed it, to [win]: its DOWN, then its UP.
     * HACK: the moves between them are not replayed (a tap has none worth keeping; a fast swipe lands as a tap at its
     * start). Real fix: the page's hit regions on the host side (S4), deciding at the DOWN.
     */
    private fun replayEnded(win: Win) {
        endedDown?.let { linuxInput(win, it) }
        endedUp?.let { linuxInput(win, it) }
        dropEnded()
    }

    /**
     * [forward] for a Linux window: a DOWN claims the native gesture ([linuxClaim]); a "cancel" (the page ended the press
     * unfinished: a second finger made it the window's pinch) gives KWin a CANCEL and home the rest ([linuxRelease]).
     */
    private fun forwardLinux(
        w: Win,
        action: String,
    ): Boolean {
        if (action == "down") linuxClaim(w)
        if (action == "cancel") main.post { linuxRelease(w) }
        return true
    }

    /** [win]'s claim of the current gesture ended early ([forward] "cancel"): KWin gets a CANCEL, home keeps the rest. */
    private fun linuxRelease(win: Win) {
        if (linuxTouch !== win) return
        val g = gesture
        if (g == null) {
            linuxTouch = null
            return
        }
        val ev = MotionEvent.obtain(g).apply { action = MotionEvent.ACTION_CANCEL }
        try {
            linuxInput(win, ev)
        } finally {
            ev.recycle()
        }
        linuxTouch = null
    }

        /** [ev] to [win]'s KWin window in its body's own px (the body's place and scale on screen, as the page measured it). */
    private fun linuxInput(
        win: Win,
        ev: MotionEvent,
    ): Boolean {
        val a = ev.actionMasked
        if (a == MotionEvent.ACTION_UP || a == MotionEvent.ACTION_CANCEL) linuxTouch = null
        val src = win.linux ?: return true
        val at = IntArray(2).also(web::getLocationInWindow)
        if (win.linuxFull) {
            // Full screen: the window is at its full-screen place (below the status bar, or all of it immersive), 1:1.
            val area = fullScreenArea(win.immersive)
            andro.marchy.WebWindowSource.touch(src.handle, ev, at[0] - area.left.toFloat(), at[1] - area.top.toFloat(), 1f)
            return true
        }
        val g = win.geo ?: return true
        andro.marchy.WebWindowSource.touch(src.handle, ev, at[0] - g.body.left.toFloat(), at[1] - g.body.top.toFloat(), g.scale)
        return true
    }

    /**
     * The window's app's content shows (the placeholder can go, the manager's LW1): "webwindows.live" to the page once.
     * HACK: there is no "first frame drawn" signal for a mirrored display; a task on it plus [LIVE_AFTER_MS] stands in.
     * Real fix: a frame callback on the mirror's first buffer (S8). Linux windows have the real signal: the consumer's
     * first present ([FirstFrame]).
     */
    private fun liveWhenDrawn(
        w: Win,
        since: Long = SystemClock.uptimeMillis(),
        nudged: Boolean = false,
    ) {
        if (w.closed || w.live) return
        // Linux: live on the consumer's first present (FirstFrame), never on "consumer up" alone - 11-06 16:46 Dolphin
        // went live 270 ms after its consumer with no frame: a blank window.
        w.linux?.let { return linuxLiveWhenDrawn(w, it, since, nudged) }
        val landed = (tasksOn(w.displayId) ?: 0) > 0
        if (landed || SystemClock.uptimeMillis() - since > ESCAPE_CHECK_MS) io.postDelayed({ main.post { goLive(w) } }, LIVE_AFTER_MS)
        else io.postDelayed({ liveWhenDrawn(w, since) }, 100)
    }

    /** [liveWhenDrawn] for Linux window [w]: live on [src]'s first present; a nudge to KWin when none comes ([FirstFrame]). */
    private fun linuxLiveWhenDrawn(
        w: Win,
        src: LinuxSource,
        since: Long,
        nudged: Boolean,
    ) {
        val waited = SystemClock.uptimeMillis() - since
        when (FirstFrame.step(waited, andro.marchy.WebWindowSource.presented(src.kwin), nudged)) {
            FirstFrame.Act.LIVE -> {
                WindowLog.i(TAG, "window ${w.id}: KWin window ${src.kwin}'s first frame $waited ms after its consumer came up, ${SystemClock.uptimeMillis() - w.openedAt} ms after open")
                main.post { goLive(w) }
            }
            FirstFrame.Act.GIVE_UP ->
                WindowLog.w(TAG, "window ${w.id}: KWin window ${src.kwin} drew no frame in $waited ms - its placeholder stays (the page says it never drew)")
            FirstFrame.Act.NUDGE -> {
                // HACK: a window that drew before its consumer connected sends nothing until something changes;
                // a 1 px size change makes KWin configure it and the app draw. Real fix: KWin re-sends the
                // window's current buffer to a consumer that connects (kwin backend, "export" on connect).
                WindowLog.w(TAG, "window ${w.id}: KWin window ${src.kwin} drew no frame in $waited ms: asked to lay out again")
                main.post { if (!w.closed && !w.linuxFull) nudgeLayout(src.kwin, w.w, w.h) }
                io.postDelayed({ liveWhenDrawn(w, since, true) }, FIRST_FRAME_POLL_MS)
            }
            FirstFrame.Act.WAIT -> io.postDelayed({ liveWhenDrawn(w, since, nudged) }, FIRST_FRAME_POLL_MS)
        }
    }

    private fun nudgeLayout(
        kwin: Int,
        width: Int,
        height: Int,
    ) {
        andro.marchy.WebWindowSource.size(kwin, width, maxOf(1, height - 1))
        andro.marchy.WebWindowSource.size(kwin, width, height)
    }

    /** Main thread: [liveWhenDrawn]'s "webwindows.live", once. */
    private fun goLive(w: Win) {
        if (w.closed || w.live) return
        w.live = true
        WindowLog.i(TAG, "window ${w.id}: live (its content shows; the page drops the placeholder)")
        emit("webwindows.live", w.id)
    }

    // ---- input (v0, until S4) ------------------------------------------------------------------------------------------

    /**
     * A touch on the element's body (CSS px from its top-left, unscaled), the page's DOM hit test having said it is the
     * window's - the ONE call site both sources go through ([forward]).
     */
    fun input(
        id: Int,
        action: String,
        at: BodyTouch,
    ): Boolean {
        val w = wins[id] ?: return false
        return forward(w, action, at)
    }

    /** A body touch's place (CSS px from the body's top-left, unscaled) and finger (PZ1: 0, 1, ... of one gesture). */
    data class BodyTouch(val x: Double, val y: Double, val finger: Int = 0, val t: Double = 0.0)

    /**
     * A body touch to [w]'s app: Linux - a DOWN claims the native gesture for KWin ([linuxClaim]; its moves and UP
     * come from the gesture itself, every pointer); Android - injected on its display (v0; S4: the injector). Both
     * focus their window: KWin's "focus", or the injected touch moving the top focused display to the window's.
     * PZ1: every finger of a body gesture is [pointer] (0, 1, ...): Android gets ONE multi-touch gesture (a second
     * finger's DOWN is ACTION_POINTER_DOWN, every MOVE carries every finger), so a pinch in Chrome zooms its page; a
     * Linux window already gets every native pointer from its claim, so only finger 0 claims.
     */
    private fun forward(
        w: Win,
        action: String,
        at: BodyTouch,
    ): Boolean {
        if (w.linux != null) return if (at.finger == 0 || action == "cancel") forwardLinux(w, action) else true
        if (w.displayId < 0) return false
        val px = (at.x * density()).toFloat()
        val py = (at.y * density()).toFloat()
        // TT1: the touch's own time (the page's event time), not when this call got here: a DOWN and UP that waited in
        // a queue still reach the app as the tap they were.
        w.touchAt = TouchTime.uptimeOf(at.t, SystemClock.uptimeMillis(), System.currentTimeMillis())
        val act = fingerAction(w, action, at.finger, px to py) ?: return true
        val eventAt = eventTime(w, act)
        val pts = fingersSent(w, act, at.finger)
        // The injector: the shell-uid helper (holds INJECT_EVENTS), one line per event over its stdin - no process per
        // touch. The fallbacks below only when it can't be reached.
        if (helper.touch(w, act, pts, eventAt)) {
            if (act != MotionEvent.ACTION_MOVE) WindowLog.i(TAG, "input: window ${w.id} $action finger ${at.finger} of ${pts.size} at ${px.toInt()},${py.toInt()} -> display ${w.displayId} (helper)")
            return true
        }
        WindowLog.w(TAG, "input: window ${w.id} $action -> display ${w.displayId}: helper unreachable, falling back")
        val props = Array(pts.size) { i -> MotionEvent.PointerProperties().apply { id = pts[i].first; toolType = MotionEvent.TOOL_TYPE_FINGER } }
        val coords = Array(pts.size) { i -> MotionEvent.PointerCoords().apply { x = pts[i].second; y = pts[i].third; pressure = 1f; size = 1f } }
        injectFallback(w, MotionEvent.obtain(w.downAt, eventAt, act, pts.size, props, coords, 0, 0, 1f, 1f, 0, 0, InputDevice.SOURCE_TOUCHSCREEN, 0))
        return true
    }

    /** TT1: [act]'s eventTime - its own time, never before the gesture's down or its previous event. */
    private fun eventTime(
        w: Win,
        act: Int,
    ): Long {
        val t = TouchTime.ordered(w.touchAt, w.downAt, if (act == MotionEvent.ACTION_DOWN) 0L else w.lastTouchAt)
        w.lastTouchAt = t
        return t
    }

    /** PZ1: every finger [act] carries (id, x, y), then the lifted ones dropped from [Win.fingers]. */
    private fun fingersSent(
        w: Win,
        act: Int,
        finger: Int,
    ): List<Triple<Int, Float, Float>> {
        val pts = w.fingers.entries.map { (id, p) -> Triple(id, p[0], p[1]) }
        when (act and MotionEvent.ACTION_MASK) {
            MotionEvent.ACTION_POINTER_UP -> w.fingers.remove(finger)
            MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> w.fingers.clear()
        }
        return pts
    }

    /**
     * PZ1: finger [finger] of [w]'s body gesture at [at] (device px) into [Win.fingers]: the MotionEvent action for it (a
     * second finger's down ACTION_POINTER_DOWN with its pointer index, its up ACTION_POINTER_UP), or null: nothing to
     * send (a finger the app never got a down for, a cancel with none down).
     */
    private fun fingerAction(
        w: Win,
        action: String,
        finger: Int,
        at: Pair<Float, Float>,
    ): Int? {
        val f = w.fingers
        val index = { f.headMap(finger).size shl MotionEvent.ACTION_POINTER_INDEX_SHIFT }
        if (action == "down") return fingerDown(w, finger, at) ?: (MotionEvent.ACTION_POINTER_DOWN or index())
        if (action != "move" && action != "up") return if (f.isEmpty()) null else MotionEvent.ACTION_CANCEL
        val p = f[finger] ?: return null
        p[0] = at.first
        p[1] = at.second
        return when {
            action == "move" -> MotionEvent.ACTION_MOVE
            f.size == 1 -> MotionEvent.ACTION_UP
            else -> MotionEvent.ACTION_POINTER_UP or index()
        }
    }

    /** [fingerAction]'s down: ACTION_DOWN for the gesture's first finger (its start), null for a later one. */
    private fun fingerDown(
        w: Win,
        finger: Int,
        at: Pair<Float, Float>,
    ): Int? {
        val first = w.fingers.isEmpty()
        if (first) {
            w.downAt = w.touchAt
            androidGesture = true
            main.post { homeIme(false) }
        }
        w.fingers[finger] = floatArrayOf(at.first, at.second)
        // A press on its body: the window the user is in (Back / Forward go to it: windowKey).
        if (first) focused = w.id
        return if (first) MotionEvent.ACTION_DOWN else null
    }

    /** Without the helper: PowOS's own injectInputEvent (refused without INJECT_EVENTS), else root `input` per event. */
    private fun injectFallback(
        w: Win,
        ev: MotionEvent,
    ) {
        try {
            if (injectWorks != false && injectReflect(w.displayId, ev)) {
                if (injectWorks == null) WindowLog.i(TAG, "input path: InputManager.injectInputEvent (reflection, setDisplayId)")
                injectWorks = true
                return
            }
            if (injectWorks != false) WindowLog.i(TAG, "input path: root `input -d <id> motionevent` (reflection refused)")
            injectWorks = false
            injectRoot(w.displayId, ev)
        } finally {
            ev.recycle()
        }
    }

    // ---- the keyboard (K2) ---------------------------------------------------------------------------------------------

    /** The current gesture pressed an Android window's body ([forward] "down"); reset at each DOWN on home. */
    @Volatile private var androidGesture = false

    /** Home's window may take the focus (no FLAG_NOT_FOCUSABLE): what [homeIme] last set. */
    private var homeImeOn = true

    /**
     * Every touch on home ([onTouch]): a gesture that was not an Android window's body (home's own UI, a title bar, a
     * Linux body) gives home the focus and the keyboard back - at its DOWN when the finger is on no Android window's body
     * at all ([onAndroidBody], so a tap into home's own field finds home focusable), else at its UP once the page has
     * said what it was on (a menu or another window over a body). Posted: the page's "down" for this gesture (bridge
     * thread) is in long before its UP.
     */
    private fun imeGesture(ev: MotionEvent) {
        val action = ev.actionMasked
        if (action == MotionEvent.ACTION_DOWN) {
            androidGesture = false
            if (!homeImeOn && !onAndroidBody(ev)) homeIme(true)
        }
        if (action == MotionEvent.ACTION_UP) main.post { if (!androidGesture) homeIme(true) }
    }

    /** [ev]'s first finger is on a shown Android window's body (what the page last measured; home's window px). */
    private fun onAndroidBody(ev: MotionEvent): Boolean {
        val at = IntArray(2).also(web::getLocationInWindow)
        val x = (ev.getX(0) + at[0]).toInt()
        val y = (ev.getY(0) + at[1]).toInt()
        return runCatching { wins.values.toList() }.getOrDefault(emptyList()).any { w ->
            val g = w.geo
            w.linux == null && !w.closed && !w.minimised && g != null && g.visible && g.clip.contains(x, y)
        }
    }

    /**
     * FF2, on main: home's window may (true) or may not (false) take the FOCUS - and with it the keyboard. Off while an
     * Android web window is the user's (its launch, a press on its body) until a gesture on home that is not one; on
     * again, home's task is given the top focus back ([Helper.focusDisplay]: its own touches no longer take it).
     *
     * Why FLAG_NOT_FOCUSABLE, not only "no keyboard": the real finger of every press on a window's body lands on home's
     * window (display 0) before the page forwards it to the app's display. A focusable home that isn't the focused
     * window makes that press a "pointer down outside focus" (InputDispatcher -> WindowManagerService
     * handlePointerDownOutsideFocus): display 0 becomes the top focused display, the app's window loses its window focus,
     * and gets it back only when the injected DOWN (FF1) moves it again - through SurfaceFlinger's input windows, 300 ms
     * to 1.2 s late on the phone (ww-keyboard 12-03 23:36-23:37: "windowFocus false" 170 ms AFTER the app's DOWN, back
     * 460 ms later; tap 2's DOWN and UP arrived with windowFocus false). The field the tap focused asked for its keyboard
     * in that gap and was refused client-side ("Ignoring showSoftInput() ... is not served", PHASE_CLIENT_VIEW_SERVED),
     * and nothing asks again: the first tap into a field brought no keyboard. A NOT_FOCUSABLE window can't receive focus
     * from a tap outside (WindowState.receiveFocusFromTapOutside = canReceiveKeys), so the press never moves the focus
     * off the app: the app keeps its window focus, its served view and the IME across every press on its body.
     * It also keeps home from being the IME client (as FLAG_ALT_FOCUSABLE_IM did before: 2026-10-30 Discord, home's
     * WebView took the IME client back with CHECK_FOCUS 2 ms after the app's show) - mayUseInputMethod is false for a
     * NOT_FOCUSABLE window, and canBeImeTarget too (only both flags or neither may be one), so the keyboard
     * (DISPLAY_IME_POLICY_FALLBACK_DISPLAY, [imePolicy]) still shows on display 0 for the app; its touches go to the IME
     * window, never through home.
     * HACK: a window flag toggled from touches. Real fix: the S4 injector's process takes the real touch for bodies
     * (home never sees it, so never takes the focus or the IME), or the page tells the host which element owns the IME.
     */
    private fun homeIme(on: Boolean) {
        if (on == homeImeOn) return
        val activity = activityOf(web.context) ?: return
        homeImeOn = on
        if (on) activity.window.clearFlags(WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE) else activity.window.addFlags(WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE)
        // Its own touch no longer moved the focus to display 0 (it came while home wasn't focusable): home's task gets it.
        if (on) helper.focusDisplay(android.view.Display.DEFAULT_DISPLAY, activity.taskId)
        WindowLog.i(TAG, "home's window ${if (on) "takes the focus and the keyboard again" else "leaves the focus and the keyboard to the web window's app"}")
    }

    /** FF2: [w] (an Android window) is going: home takes the focus back when no other Android window is up to keep it. */
    private fun homeImeAfter(w: Win) {
        if (w.linux != null || homeImeOn) return
        if (wins.values.any { it.linux == null && !it.closed && !it.minimised }) return
        homeIme(true)
    }

    private fun activityOf(c: Context): android.app.Activity? {
        var x: Context? = c
        while (x != null) {
            if (x is android.app.Activity) return x
            x = (x as? android.content.ContextWrapper)?.baseContext
        }
        return null
    }

    // ---- closing -------------------------------------------------------------------------------------------------------

    /** Gone: its tasks removed, its display released, "webwindows.closed" for the page. */
    fun close(id: Int): Boolean {
        val w = wins[id] ?: return false
        dev.omalauncher.system.Tasks.logRemove("close", w.taskId, "web window $id (${w.component.packageName}, display ${w.displayId})")
        val full = w.full || w.leftAt != 0L
        drop(w)
        // Its app's task off the display by now (a move in flight - full screen, a minimise, PiP - ran before the close's
        // removeTasks): it goes with the window all the same. Queued after drop's own removals on [io].
        val app = w.taskId
        if (w.linux == null && app >= 0 && !full) io.post { if (taskAlive(app)) removeTask(app, "app of window $id, off its display at the close") }
        return true
    }

    fun closeAll() {
        if (current === this) current = null
        (web as? HomeWebView)?.touchHook = null
        // Its bars and their touches go with it: the strip hands nothing to a page that's gone.
        dev.omalauncher.system.ShadeHost.current?.windowBars(emptyList(), null, null)
        homeIme(true)
        gesture?.recycle()
        gesture = null
        dropEnded()
        // Linux windows keep running as their own tasks (home's page is going: nothing would show them); Android ones
        // close with their displays as before.
        wins.values.toList().forEach { drop(it, handBack = it.linux != null) }
        pendingLinux.keys.toList().forEach { kwin -> pendingLinux.remove(kwin)?.let { changed(); andro.marchy.WebWindowSource.fallback(context, kwin, it.appId, it.title) } }
        runCatching { dm.unregisterDisplayListener(displayListener) }
        runCatching { context.applicationContext.unregisterComponentCallbacks(trimWatch) }
        main.removeCallbacks(reconcileRun)
        stopTasks?.invoke()
        helper.stop()
        root?.let { r ->
            if (r.isValid) SurfaceControl.Transaction().reparent(r, null).apply()
            r.release()
        }
        root = null
    }

    /** On the main thread. [released]: the display is already gone (removed, or never made). */
    private fun drop(
        w: Win,
        released: Boolean = false,
        handBack: Boolean = false,
    ) {
        if (wins.remove(w.id) == null) return
        changed()
        layouts.drop(w.id)
        w.closed = true
        logDrop(w, released)
        dropLinux(w, handBack)
        WindowLog.i(TAG, "close window ${w.id} (${w.component.packageName}, display ${w.displayId}, task ${w.taskId}${if (w.full) ", full screen" else ""}): 1/4 layers off")
        releaseLayers(w)
        main.post {
            publishBars()
            immersiveBars()
            if (revealedFull == w.id) revealFull(-1, "window closed")
            homeImeAfter(w)
        }
        val displayId = w.displayId
        WebWindowDisplays.remove(displayId)
        WebWindowDisplays.windowGone(w.id)
        // A full-screen app out of this window (its task on display 0 now): it goes with the window.
        val fullTask = w.taskId.takeIf { (w.full || w.leftAt != 0L) && it >= 0 }
        if (fullTask != null) io.post { removeTask(fullTask, "full screen / minimised (PiP) app of window ${w.id}") }
        if (displayId >= 0 && !released) {
            io.post {
                // DESTROY_CONTENT_ON_REMOVAL finishes the activities but leaves the task in recents (S0): removed first.
                removeTasks(displayId)
                WindowLog.i(TAG, "close window ${w.id}: 3/4 display $displayId released")
                helper.release(displayId)
            }
        }
        WindowLog.i(TAG, "close window ${w.id}: 2/4 layers gone (container, mirror), page told (webwindows.closed) - 4/4")
        emit("webwindows.closed", w.id)
    }

    private fun logDrop(
        w: Win,
        released: Boolean,
    ) {
        val gone = if (released) ", display gone" else ""
        dev.omalauncher.system.Tasks.logRemove("drop", w.taskId, "web window ${w.id} (${w.component.packageName}, display ${w.displayId}$gone${stateOf(w)})")
    }

    /** ", full screen" / ", minimised" / "": [w]'s app's state for a log line. */
    private fun stateOf(w: Win): String =
        when {
            w.full -> ", full screen"
            w.leftAt != 0L -> ", minimised"
            else -> ""
        }

    /** [w]'s layers (mirror, frame, container) off the screen in one transaction, then released. */
    private fun releaseLayers(w: Win) {
        val t = SurfaceControl.Transaction()
        w.mirror?.let { if (it.isValid) t.reparent(it, null) }
        if (w.container.isValid) t.reparent(w.container, null)
        t.apply()
        w.fill?.release()
        w.fill = null
        w.mirror?.release()
        w.container.release()
    }

    /** Every task on [displayId] removed (MANAGE_ACTIVITY_TASKS / REMOVE_TASKS, held as the recents provider). */
    private fun removeTasks(displayId: Int) {
        runCatching {
            HiddenApi.allow()
            val atm = Class.forName("android.app.ActivityTaskManager").getMethod("getService").invoke(null)!!
            val roots = atm.javaClass.getMethod("getAllRootTaskInfosOnDisplay", Int::class.javaPrimitiveType).invoke(atm, displayId) as List<*>
            val ids = LinkedHashSet<Int>()
            for (r in roots) {
                if (r == null) continue
                runCatching { r.javaClass.getField("childTaskIds").get(r) as IntArray }.getOrNull()?.forEach { ids += it }
                ids += android.app.TaskInfo::class.java.getField("taskId").getInt(r)
            }
            val remove = atm.javaClass.getMethod("removeTask", Int::class.javaPrimitiveType)
            for (id in ids) {
                dev.omalauncher.system.Tasks.logRemove("removeTask", id, "every task on closed web window display $displayId", removes = true)
                val ok = runCatching { remove.invoke(atm, id) as Boolean }.getOrDefault(false)
                WindowLog.i(TAG, "display $displayId: task $id removed=$ok")
            }
        }.onFailure { WindowLog.w(TAG, "display $displayId: its tasks not removed (they stay in recents)", it) }
    }

    private fun removeTask(
        id: Int,
        why: String,
    ) {
        dev.omalauncher.system.Tasks.logRemove("removeTask", id, why, removes = true)
        val ok = runCatching { atm().javaClass.getMethod("removeTask", Int::class.javaPrimitiveType).invoke(atm(), id) as Boolean }.getOrDefault(false)
        WindowLog.i(TAG, "task $id removed=$ok ($why)")
    }

    // ---- minimise: a home gesture's lifecycle (MN1/MN2) -------------------------------------------------------------------

    /**
     * MN1 (the user, 2026-10-30 22:52: "Click the minimize button on for example YouTube. It should act as if I swiped
     * home on it ... If I swipe home on YouTube it's activating this picture in picture floating YouTube thing"): the
     * page's minimise of Android window [id] (bar button, dock toggle, a tile dropped to the dock). An app whose top
     * activity declares picture-in-picture gets exactly a home swipe: its task moved to display 0, then home started
     * there - a user-initiated start, so the app pauses as the user leaving (onUserLeaveHint, onPause, onStop) and may
     * enter PiP (enterPictureInPictureMode from the hint, or auto-enter): native PiP, draggable, over home and windows.
     * Display 0 because Android's PiP is the pinned task of the display the activity is on - entered on the window's
     * own (hidden) display it would never show. An app without PiP is just hidden, as before (moving it would cost a
     * relayout for nothing). The window keeps its display (empty meanwhile) and frame: [restore] / [checkLeft] (PiP
     * expanded, its switcher card opened) put the app back in it (MN2). Main thread.
     */
    fun minimise(id: Int): Boolean {
        val w = wins[id] ?: return false
        if (w.full) return true
        minimisedIs(w, true)
        if (!minimiseGoesPip(w.linux != null, w.displayId, w.leftAt != 0L, true)) return true
        io.post { leaveNow(w) }
        return true
    }

    /**
     * [w]'s minimised state is [on] now: the page told on change ("webwindows.state" {id, minimised}) - its dock toggle
     * reads that, never its own guess (e2e round 193: Calculator, no PiP, was "just hidden" and listed "floating").
     */
    private fun minimisedIs(
        w: Win,
        on: Boolean,
    ) {
        if (w.minimised == on) return
        w.minimised = on
        main.post { if (!w.closed) emit("webwindows.state", mapOf("id" to w.id, "minimised" to on)) }
    }

    /** On [io]: [minimise]'s home gesture for [w]'s task. */
    private fun leaveNow(w: Win) {
        if (w.closed || w.leftAt != 0L) return
        val task = taskOn(w.displayId) ?: return Unit.also { WindowLog.w(TAG, "window ${w.id}: no task on display ${w.displayId} to minimise") }
        val top = taskInfo(task)?.topActivity
        if (top == null || !minimiseGoesPip(w.linux != null, w.displayId, false, supportsPip(top))) {
            WindowLog.i(TAG, "window ${w.id}: minimised (${top?.flattenToShortString()} has no picture-in-picture: just hidden)")
            return
        }
        w.taskId = task
        w.leftAt = android.os.SystemClock.uptimeMillis()
        // Known as its window's BEFORE it lands on display 0: the old path's adopt must never float it, the switcher's
        // card opens it as a task ([checkLeft] then brings it back into its window).
        WebWindowDisplays.fullScreen(task, w.id, true)
        if (!moveTask(task, android.view.Display.DEFAULT_DISPLAY)) {
            WebWindowDisplays.fullScreen(task, w.id, false)
            w.leftAt = 0L
            WindowLog.w(TAG, "window ${w.id}: minimise's move to display 0 FAILED: just hidden")
            return
        }
        // PiP only from a leave of an app in front on display 0: home started at once (15:45:03, YouTube: home 54 ms
        // after the move, its window not yet relaid out at the screen's size, no PiP - "mode 1 visible false") pauses
        // it before it is the foreground app a home swipe leaves. Home once it shows there and settled ([leaveStep]).
        awaitFront(w, Leave(task, top, android.os.SystemClock.uptimeMillis()))
    }

    /** [leaveNow]'s home gesture under way: [task] (top activity [top]) moved to display 0 at [movedAt]. */
    private class Leave(
        val task: Int,
        val top: ComponentName,
        val movedAt: Long,
    ) {
        /** Uptime it was first seen in front on display 0, or -1 (not in front). */
        private var frontAt = -1L

        /** In front ([front]) at [now]: for how long ([leaveStep]'s frontFor), -1 not in front. */
        fun frontFor(
            front: Boolean,
            now: Long,
        ): Long {
            frontAt = if (!front) -1L else if (frontAt < 0) now else frontAt
            return if (frontAt < 0) -1L else now - frontAt
        }
    }

    /** On [io]: [leaveNow]'s wait for [l]'s task in front on display 0 ([leaveStep]), then home ([leaveHome]). */
    private fun awaitFront(
        w: Win,
        l: Leave,
    ) {
        if (w.closed || w.leftAt == 0L) return
        val t = taskInfo(l.task)
        val now = android.os.SystemClock.uptimeMillis()
        val front = t != null && visibleOf(t) == true && WebWindowDisplays.displayOf(t) == android.view.Display.DEFAULT_DISPLAY
        when (leaveStep(front, now - l.movedAt, l.frontFor(front, now))) {
            LeaveStep.WAIT -> io.postDelayed({ awaitFront(w, l) }, LEAVE_POLL_MS)
            LeaveStep.HOME -> leaveHome(w, l, front)
        }
    }

    /** On [io]: the home start of [leaveNow]'s home gesture, [w]'s app in front on display 0 ([front]) or past the cap. */
    private fun leaveHome(
        w: Win,
        l: Leave,
        front: Boolean,
    ) {
        val task = l.task
        val top = l.top
        val waited = android.os.SystemClock.uptimeMillis() - l.movedAt
        // The leave's settle ([checkLeft]) counts from home's start, not the move: the app is in front until now.
        w.leftAt = android.os.SystemClock.uptimeMillis()
        if (!front) WindowLog.w(TAG, "window ${w.id}: task $task not in front on display 0 after $waited ms: home all the same")
        val home = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_HOME).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK).putExtra(EXTRA_APP_LEFT, true)
        val ok = runCatching { context.startActivity(home, ActivityOptions.makeBasic().setLaunchDisplayId(android.view.Display.DEFAULT_DISPLAY).toBundle()) }
            .onFailure { WindowLog.w(TAG, "window ${w.id}: home not started for the minimise", it) }.isSuccess
        WindowLog.i(TAG, "window ${w.id}: minimised as a home gesture (${top.flattenToShortString()}, task $task in front on display 0 after $waited ms, home started=$ok)")
        io.postDelayed({ WindowLog.i(TAG, "window ${w.id}: after its minimise task $task is ${taskInfo(task)?.let { "mode ${windowingMode(it)} visible ${visibleOf(it)} on display ${WebWindowDisplays.displayOf(it)}" } ?: "gone"}") }, LEFT_SETTLE_MS)
    }

    /**
     * TS1: window [id]'s app at content zoom [k] ([WindowDpi.zoomed]): its display keeps its size and takes the new dpi
     * (the app reconfigures in place, its state kept). The page's pinch on a bar sends it on release. Main thread.
     */
    fun zoom(
        id: Int,
        k: Double,
    ): Boolean {
        val w = wins[id] ?: return false
        if (w.linux != null) return false
        w.zoom = WindowDpi.clampZoom(k)
        val dpi = WindowDpi.zoomed(w.baseDpi, w.zoom)
        if (dpi == w.dpi) return true
        WindowLog.i(TAG, "window $id: content zoom ${w.zoom}: dpi ${w.dpi} -> $dpi (${w.w}x${w.h} kept)")
        w.dpi = dpi
        if (w.displayId >= 0) helper.resize(w.displayId, w.w, w.h, dpi)
        return true
    }

    /** The window the user is in (last pressed: its body here, its bar via the page's [focus]), -1: home. */
    @Volatile private var focused = -1

    /** [GameBoost]'s game in front among these windows (its app id), null: none. Any thread. */
    /** A web window up (not closed or minimised): its layer is under home's buffer, so a blur over home composes it. */
    private fun anyShown(): Boolean = runCatching { wins.values.any { !it.closed && !it.minimised } }.getOrDefault(false)

    private fun frontGame(): String? {
        val all = runCatching { wins.values.toList() }.getOrNull() ?: return null
        val ws = all.mapNotNull { w -> w.linux?.let { GameBoost.WebWin(w.id, it.offer.appId, it.offer.game, w.closed, w.minimised, w.linuxFull || w.immersive) } }
        return GameBoost.webFront(WebWindowLaunch.homeInFront, ws, focused)
    }

    /** The page: window [id] pressed (its bar or body), -1: home pressed outside every window. */
    fun focus(id: Int): Boolean {
        focused = id
        andro.marchy.WebWindowSource.pressed(wins[id]?.linux?.handle ?: 0L)
        wins[id]?.takeIf { it.fullHeld }?.let { w ->
            main.post {
                if (!w.fullHeld || w.closed) return@post
                w.fullHeld = false
                WindowLog.i(TAG, "window ${w.id}: the user came to it: its own full screen now")
                linuxFullScreen(w, true)
            }
        }
        return true
    }

    /**
     * The page's "webwindows.keyboard": Linux window [id]'s title-bar keyboard button - Android's keyboard up typing into
     * it (down again if it is up for it), whatever KWin asked: X11/Wine text fields give no per-field signal (11-26 EA
     * app, a game's window: its asks are held). False: not a live Linux window.
     */
    fun keyboard(id: Int): Boolean {
        val handle = wins[id]?.linux?.handle ?: return false
        if (handle == 0L) return false
        WindowLog.i(TAG, "window $id: keyboard button")
        main.post { andro.marchy.WebWindowSource.toggleKeyboard(handle) }
        return true
    }

    /**
     * [key] (Back / Forward) that reached PowOS: pressed on the display of the window the user is in
     * ([WindowKeys.target]) - its app goes back / forward a page, at its root it finishes and the window closes with its
     * task. False: no window is the user's (or no display maker), home's page has it. Any thread.
     */
    fun windowKey(key: WindowKeys.Key): Boolean {
        val all = runCatching { wins.values.toList() }.getOrNull() ?: return false
        val t = WindowKeys.target(all.map { WindowKeys.Win(it.id, it.displayId, it.closed, it.shown, it.quick != null, it.linux != null) }, focused) ?: return false
        val sent = helper.line(WindowKeys.line(t.displayId, key))
        WindowLog.i(TAG, "${key.name.lowercase()}: to window ${t.id}${if (t.quick) " (a quick page)" else ""} on display ${t.displayId}: ${if (sent) "sent" else "no display helper"}")
        return sent
    }

    /** MN2: the page's way back from minimised (dock, switcher, its page): an app [minimise] moved out, back in window [id]. */
    fun restore(id: Int): Boolean {
        val w = wins[id] ?: return false
        minimisedIs(w, false)
        if (w.leftAt == 0L) return true
        io.post { backNow(w, "restored") }
        return true
    }

    /** On [io]: [w]'s task back on its display, in front (out of PiP too: startActivityFromRecents full screen there). */
    private fun backNow(
        w: Win,
        why: String,
    ) {
        if (w.closed || w.leftAt == 0L) return
        w.leftAt = 0L
        minimisedIs(w, false)
        val task = w.taskId
        val alive = taskDisplay(task) != null
        val ok = if (alive) moveTask(task, w.displayId) else true.also { main.post { if (!w.closed) launch(w) } }
        WebWindowDisplays.fullScreen(task, w.id, false)
        WindowLog.i(TAG, "window ${w.id}: back in its window ($why; task $task ${if (alive) "moved back to display ${w.displayId}: $ok" else "gone: launched again"})")
    }

    /**
     * On [io], on a task change: minimised window [w]'s task. Gone (its PiP dismissed): the window closes with it, as
     * the app did. Full screen and visible on display 0 after the leave settled (PiP expanded, its switcher card or a
     * launch brought it to the front): back into its window, shown on its page (MN2: "PiP expand brings it back to its
     * window, not to full screen").
     */
    private fun checkLeft(w: Win) {
        if (w.closed || w.leftAt == 0L) return
        if (android.os.SystemClock.uptimeMillis() - w.leftAt < LEFT_SETTLE_MS) return
        val t = taskInfo(w.taskId)
        if (t == null) {
            main.post { leftGone(w) }
            return
        }
        if (windowingMode(t) != WINDOWING_MODE_FULLSCREEN || visibleOf(t) != true) return
        backNow(w, "PiP expanded / brought to the front")
        main.post { if (!w.closed) emit("webwindows.show", w.id) }
    }

    /** Main thread: [checkLeft] found [w]'s minimised app gone (its PiP dismissed): the window closes with it. */
    private fun leftGone(w: Win) {
        if (w.closed || w.leftAt == 0L) return
        WindowLog.i(TAG, "window ${w.id}: its minimised app (task ${w.taskId}) is gone (PiP dismissed): window closed")
        w.leftAt = 0L
        WebWindowDisplays.fullScreen(w.taskId, w.id, false)
        drop(w)
    }

    /** Task [taskId]'s info, or null: not running. */
    private fun taskInfo(taskId: Int): android.app.ActivityManager.RunningTaskInfo? {
        if (taskId < 0) return null
        @Suppress("DEPRECATION")
        val tasks = runCatching { context.getSystemService(android.app.ActivityManager::class.java).getRunningTasks(MAX_TASKS) }.getOrDefault(emptyList())
        return tasks.firstOrNull { it.taskId == taskId }
    }

    /** HACK: TaskInfo.getWindowingMode is hidden (reflected). Real fix: none public for an app. -1: unreadable. */
    private fun windowingMode(t: android.app.TaskInfo): Int =
        runCatching { android.app.TaskInfo::class.java.getMethod("getWindowingMode").invoke(t) as Int }.getOrDefault(-1)

    /** HACK: TaskInfo.isVisible is hidden before API 34's isVisible() (reflected). Real fix: none for older APIs. */
    private fun visibleOf(t: android.app.TaskInfo): Boolean? =
        runCatching { android.app.TaskInfo::class.java.getField("isVisible").getBoolean(t) }.getOrNull()

    /**
     * [component] declares android:supportsPictureInPicture. HACK: ActivityInfo.FLAG_SUPPORTS_PICTURE_IN_PICTURE is
     * hidden (read reflected, its AOSP value as the fallback). Real fix: none public (it's the manifest attribute's flag).
     */
    private fun supportsPip(component: ComponentName): Boolean {
        val flag = runCatching { ActivityInfo::class.java.getField("FLAG_SUPPORTS_PICTURE_IN_PICTURE").getInt(null) }.getOrDefault(0x400000)
        return runCatching { context.packageManager.getActivityInfo(component, 0).flags and flag != 0 }.getOrDefault(false)
    }

    // ---- full screen app, and back to a window ------------------------------------------------------------------------

    /**
     * The bar's full screen button (the manager's rule, 10-29): [win]'s app becomes a real FULL-SCREEN APP - its task
     * moved off its display to display 0, full screen and in front: home gestures, its own switcher card, never a big
     * floating window. The window stays in the page's model, hidden ("webwindows.full" on), with its display (empty
     * meanwhile) and its frame: [toWindow] puts the app back there. On [io]: binder calls.
     */
    private fun fullScreen(win: Win) {
        val src = win.linux
        if (src != null) {
            if (!andro.marchy.WebWindowSource.canFullScreen()) {
                // A KWin before 0043 can't be asked for its F11, but the button is still FULL SCREEN, never the work
                // area's maximise (the user, 10-30 20:15: "When I press maximise, I still mean full screen"; Dolphin
                // under the old KWin got "the work area's maximise"): PowOS puts it over the whole screen itself, no
                // bar, KWin's window at the screen's size. Pinned by WebWindowsBarTest.
                WindowLog.i(TAG, "window ${win.id}: KWin takes no full-screen request: full screen by PowOS alone")
                linuxFullScreen(win, true)
                return
            }
            // KWin puts the window itself full screen (its F11); shown so at once, KWin's "fullscreen <id> 1|0" confirms.
            WindowLog.i(TAG, "window ${win.id}: KWin window ${src.kwin} full screen asked")
            win.fullAsked = true
            andro.marchy.WebWindowSource.fullScreen(src.kwin, true)
            linuxFullScreen(win, true)
            // HACK: KWin that never answers (a window that can't go full screen says "stays", so this is a lost line):
            // sized anyway. Real fix: kwin 0047 sizes a requested full screen by the task, never by its output.
            main.postDelayed({ if (win.fullAsked) fullScreenConfirmed(win, "no answer from KWin in 1.5 s") }, 1_500L)
            return
        }
        if (win.displayId < 0 || win.full) return
        // Hidden at once (the page drops it from "w.f" a frame later), as minimise.
        if (win.container.isValid) SurfaceControl.Transaction().setVisibility(win.container, false).apply()
        win.shown = false
        io.post { fullScreenNow(win) }
    }

    /** On [io]: [fullScreen]'s move. */
    private fun fullScreenNow(win: Win) {
        // Closed while this waited on [io] (10-31 03:05, "Clear all": window 1 closed at .466, this ran at .588 and moved
        // Chrome's task to display 0 before the close's removeTasks(224) - the task outlived its window, a second window
        // took it and the next Tasks.remove found the closed window 1 in the stale full-screen map): nothing to move.
        if (win.closed) return
        val task = taskOn(win.displayId)
        if (task == null) {
            WindowLog.w(TAG, "window ${win.id}: no task on display ${win.displayId} to make full screen")
            announce(win, false)
            return
        }
        win.taskId = task
        // Its display had its app's task (MX1: the launch checks never see an empty display as "not landed").
        win.landed = true
        // Known as a full-screen web window BEFORE it lands on display 0: the old path's adopt must never float it.
        WebWindowDisplays.fullScreen(task, win.id, true)
        val ok = moveTask(task, android.view.Display.DEFAULT_DISPLAY)
        if (!ok || win.closed) WebWindowDisplays.fullScreen(task, win.id, false)
        if (win.closed) {
            // Closed during the move: its app goes with it, wherever the move left it.
            removeTask(task, "app of window ${win.id}, closed while it went full screen")
            return
        }
        WindowLog.i(TAG, "window ${win.id}: ${if (ok) "its app (task $task) is a full-screen app on display 0" else "full screen FAILED (task $task stays on display ${win.displayId})"}")
        if (ok) fillsScreen(win, task)
        announce(win, ok)
    }

    /** On [io]: FS2 ([FullScreenTask]) - [win]'s app on display 0 fills it, now and once the system settled. */
    private fun fillsScreen(
        win: Win,
        task: Int,
    ) {
        FullScreenTask.ensure(context, task, win.id, "at the move")
        io.postDelayed({ if (win.full && !win.closed && win.taskId == task) FullScreenTask.ensure(context, task, win.id, "settled") }, FullScreenTask.SETTLE_MS)
    }

    /** On the main thread: [win] is a full-screen app ([full]) or a window again - "webwindows.full" to the page. */
    private fun announce(
        win: Win,
        full: Boolean,
    ) = main.post {
        if (win.closed) return@post
        win.full = full
        emit("webwindows.full", mapOf("id" to win.id, "on" to full, "task" to win.taskId))
        if (!full) resend("window ${win.id} back from full screen")
    }

    /**
     * The page sends every window's geometry again on its next frame ("webwindows.resend"), changed or not, so the
     * whole layer state - parent, z, crop, position, visibility - is committed after a transition the page's geometry
     * string may not see: back from full screen, a mirror made again, home's surface re-attached. Before (10-30 22:59):
     * a Discord window back from full screen showed a bare hole until the user dragged it (its next changed geometry).
     */
    private fun resend(why: String) {
        WindowLog.i(TAG, "geometry resend asked: $why")
        emit("webwindows.resend", 0)
    }

    /**
     * Linux window [win] full screen ([on]: the container over the whole screen above the other windows, no bar, every
     * touch its; "webwindows.full" lets the page keep its place) or back in its window (the page's next frame places it
     * and KWin's window takes the body's size again). Main thread.
     */
    private fun linuxFullScreen(
        win: Win,
        on: Boolean,
    ) {
        val src = win.linux ?: return
        if (win.closed || win.linuxFull == on) return
        markLinuxFull(win, on)
        if (!on) win.fullAsked = false
        immersive(win, src, on)
        // Covers every web window now: a new window of its app opens as a task in front of it (WindowTasks.open).
        andro.marchy.WebWindowSource.shownFullScreen(src.kwin, on)
        val t = SurfaceControl.Transaction()
        if (on) {
            fillScreen(t, win, src)
        } else {
            // Back under home's surface among the page's windows: the page's next frame places it.
            // In this transaction, at the page's last place and z: left to the page's next frame it kept FULL_LAYER
            // (above every other window) until the page measured a change - and none comes while nothing moves.
            win.geo?.let { place(t, win, it) } ?: underRoot(t, win)
            t.apply()
            // FS10: a full-screen state still queued on home's draw ([restateFull]) must not land after this and put
            // the window back over everything: its place under the root queued after it.
            backOnDraw(win)
        }
        WindowLog.i(TAG, "window ${win.id}: KWin window ${src.kwin} ${if (on) "full screen" else "back in its window"}")
        win.full = on
        emit("webwindows.full", mapOf("id" to win.id, "on" to on))
        if (!on) resend("window ${win.id} back from full screen")
        publishBars()
        quietCheck("window ${win.id} full screen=$on")
    }

    /**
     * A rotation or fold under a full-screen Linux window: its layers and KWin's window to the screen's new size
     * ([fillScreen]). Before, [fillScreen] ran only when the window went full screen - a rotation left a game (ABZU,
     * game-resize.sh 11-07 01:33) at its portrait 2268x2439 on the landscape 2440x2268 screen, cropped and off its place,
     * the window never told the new size ("rotating breaks the games", the user, 11-07). Main thread.
     */
    private fun refillFull(why: String) {
        for (w in wins.values) {
            val src = w.linux ?: continue
            if (w.closed || !w.linuxFull || w.fullAsked) continue
            val a = fullScreenArea(w.immersive)
            if (!fullFollows(w.w, w.h, a.width(), a.height())) continue
            WindowLog.i(TAG, "window ${w.id}: full screen follows the screen ($why): ${w.w}x${w.h} -> ${a.width()}x${a.height()}")
            fillScreen(SurfaceControl.Transaction(), w, src)
        }
    }

    /** FS10: [win] back in its window, its container under the root at the page's place, queued on home's next draw. */
    private fun backOnDraw(win: Win) {
        val c = win.container.takeIf { it.isValid } ?: return
        val r = root?.takeIf { it.isValid } ?: return
        val t = SurfaceControl.Transaction().reparent(c, r)
        win.geo?.let { g ->
            frameAt(t, win, g)
            cornerRadius(t, c, g.radius)
            t.setLayer(c, g.z).setAlpha(c, g.alpha).setVisibility(c, g.visible && !g.clip.isEmpty && win.mirror != null)
        } ?: t.setVisibility(c, false)
        web.rootSurfaceControl?.applyTransactionOnDraw(t) ?: t.apply()
        web.invalidate()
    }

    /** [win]'s [Win.linuxFull] set to [on], its IR1 marks reset. */
    private fun markLinuxFull(
        win: Win,
        on: Boolean,
    ) {
        win.linuxFull = on
        win.linuxFullAt = SystemClock.uptimeMillis()
        win.fullListedAt = 0L
        if (staleFullLogged == win.id) staleFullLogged = -1
        // TB2: its revealed bar goes with its full screen.
        if (!on && revealedFull == win.id) revealFull(-1, "left full screen")
    }

    /**
     * [linuxFullScreen]'s on: [win]'s layers over the whole screen at 1:1 below the status bar ([fullScreenArea]), KWin's
     * window at that size - at once, or on KWin's confirmation when PowOS asked for the full screen ([Win.fullAsked]).
     */
    private fun fillScreen(
        t: SurfaceControl.Transaction,
        win: Win,
        src: LinuxSource,
    ) {
        if (linuxTouch !== win) linuxTouch = null
        val area = fullScreenArea(win.immersive)
        fullLayer(t, win)
        t.apply()
        win.shown = true
        restateFull("window ${win.id} full screen")
        if (win.fullAsked) {
            WindowLog.i(TAG, "window ${win.id}: full screen ${area.width()}x${area.height()} at ${area.left},${area.top}: sized on KWin's answer")
        } else {
            linuxResize(win, src, area.width(), area.height())
        }
    }

    /**
     * The ONE place a full-screen Linux window's layer state is written (into [t]): its container ABOVE home's buffer
     * (a child of home's CURRENT surface itself, as the windows' root is - full screen is not an element of the page,
     * nothing of the page paints over it; the root's own layer is -1, under home), over the whole full-screen area at
     * 1:1, at [FULL_LAYER], shown unless the switcher or a swipe home hides it; its app's layer at 0,0 inside. Every
     * value is stated each time, so writing it again is idempotent: [fillScreen], [fullAgain] (home's surface made
     * again) and [restateFull] (FS10) all write it here. False: no layer or no surface to hang it on.
     */
    private fun fullLayer(
        t: SurfaceControl.Transaction,
        win: Win,
    ): Boolean {
        val c = win.container.takeIf { it.isValid } ?: return false
        val move = web.rootSurfaceControl?.buildReparentTransaction(c) ?: return false
        t.merge(move)
        win.underRoot = false
        win.lifted = false
        // FL5: the app's area starts below the status bar, never under it (the user, 10-30 22:19: Dolphin's toolbar
        // drawn through the clock and icons).
        val area = fullScreenArea(win.immersive)
        // TB2: its revealed bar's strip cropped off the top (the page's bar shows there; the app keeps its size).
        val top = if (revealedFull == win.id) revealCrop(revealBottom(), area.top) else 0
        t.setPosition(c, area.left.toFloat(), area.top.toFloat()).setScale(c, 1f, 1f).setAlpha(c, 1f)
            .setCrop(c, Rect(0, top, area.width(), area.height())).setLayer(c, FULL_LAYER).setVisibility(c, fullVisible(win))
        cornerRadius(t, c, 0f)
        win.linux?.content?.takeIf { it.isValid }?.let { m -> t.setPosition(m, 0f, 0f).setScale(m, 1f, 1f).setCrop(m, Rect(0, 0, area.width(), area.height())) }
        // N3b: its popups with it, at the full-screen origin - every restate too, so a page placement can't leave them behind.
        win.linux?.let { popups.place(t, it.kwin, WebWindowPopups.Origin(area.left.toFloat(), area.top.toFloat(), 1f, fullVisible(win))) }
        return true
    }

    /** A full-screen window's layer shows unless the switcher is up or a swipe home hides it ([rootShown]). */
    private fun fullVisible(win: Win): Boolean = !underSwitcher && !fullHidden && !win.closed

    /**
     * FS10 (11-07 03:14, Besiege unfolded: Steam's window on screen, the status bar up, no game layer composed although
     * the game ran and "full screen" was logged): the page's placements ride home's NEXT DRAW ([apply]:
     * applyTransactionOnDraw), and right after home's surface is made again (the game's start had stopped home) that
     * draw waits on the window's first-frame sync for 100+ ms. A placement queued before the full-screen move - the new
     * window placed (or, not yet in the page's list, hidden) as a plain window - then landed AFTER the move and undid
     * it: layer, crop and visibility back to the page's, the game invisible. Broforce at 03:09 won the same race by
     * 50 ms. Now the full-screen state is queued on home's next draw too, AFTER anything queued before it (a later
     * merge wins), and home is asked to draw; every later page placement ends with it as well ([apply], fix plan 1.4),
     * so the 250/1,000/3,000 ms direct restates that covered a late placement are gone. The immersive status bar is
     * still asked hidden again on [IMMERSIVE_REHIDE_MS] (asked during the surface's transition, it stayed up): that is
     * the system bar's own state, not a layer write, and no placement carries it.
     */
    private fun restateFull(why: String) {
        val t = SurfaceControl.Transaction()
        val full = wins.values.filter { it.linuxFull && !it.closed && fullLayer(t, it) }
        if (full.isEmpty()) return
        val attached = web.rootSurfaceControl
        if (attached == null) t.apply() else attached.applyTransactionOnDraw(t)
        web.invalidate()
        WindowLog.i(TAG, "full screen restated on home's next draw ($why): ${full.joinToString { "window ${it.id}" }}")
        if (full.any { it.immersive }) for (ms in IMMERSIVE_REHIDE_MS) main.postDelayed({ immersiveAgain() }, ms)
    }

    /** [restateFull]'s status bar: hidden again while an immersive full-screen window is still up. */
    private fun immersiveAgain() {
        if (wins.values.any { it.linuxFull && !it.closed && it.immersive }) statusBarHidden()
    }

    /** Home's window's status bar asked hidden again for an immersive full screen (idempotent, not logged). */
    private fun statusBarHidden() {
        val c = web.windowInsetsController ?: return
        c.systemBarsBehavior = android.view.WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        c.hide(android.view.WindowInsets.Type.statusBars())
    }

    /**
     * A full-screen Linux window's place: the whole screen less the status bar on top, or - [immersive], a game - the
     * whole screen (display px = home's window px).
     */
    private fun fullScreenArea(immersive: Boolean): Rect {
        val b = context.getSystemService(android.view.WindowManager::class.java).maximumWindowMetrics.bounds
        val insets = web.rootWindowInsets
        val bar = insets?.getInsetsIgnoringVisibility(android.view.WindowInsets.Type.statusBars())?.top ?: 0
        val cut = insets?.getInsets(android.view.WindowInsets.Type.displayCutout())?.top ?: 0
        return Rect(0, fullScreenTop(b.height(), maxOf(bar, cut), immersive), b.width(), b.height())
    }

    /** A game goes immersive ([on]) before its area is measured (the whole screen); back in its window the bar comes back. */
    private fun immersive(
        win: Win,
        src: LinuxSource,
        on: Boolean,
    ) {
        if (on) win.immersive = src.offer.game
        if (!win.immersive) return
        if (!on) win.immersive = false
        statusBar(win, !on)
    }

    /**
     * Home's window's status bar [shown] or hidden for immersive [win] (Android's immersive mode: a swipe from the top
     * shows the bars over the game for a moment, never resizes it). ShadeHost's strip reads the bar hidden from its
     * insets and hides PowOS's status chrome with it (its flags()); the shade's pull stays off while the bar is hidden.
     */
    private fun statusBar(
        win: Win,
        shown: Boolean,
    ) {
        val c = web.windowInsetsController ?: return
        // TB1: a maximised immersive window's auto-hidden bar still wants it hidden ([immersiveBars]).
        if (shown && barsHiddenForWindow) return
        if (shown) {
            c.show(android.view.WindowInsets.Type.statusBars())
        } else {
            c.systemBarsBehavior = android.view.WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            c.hide(android.view.WindowInsets.Type.statusBars())
        }
        WindowLog.i(TAG, "window ${win.id}: a game's full screen: status bar ${if (shown) "back" else "hidden (immersive)"}")
    }

    /**
     * KWin confirmed [win]'s full screen (or never answered): its window to the full-screen size now. KWin's own full
     * screen took its output's size (setFullScreen: FullScreenArea) - and that output is the desktop consumer's, the
     * folded cover's while unfolded - and kwin 0040 kept it while the task's size equalled the one from before the full
     * screen. A size sent after the answer differs from that one: the task's size wins.
     */
    private fun fullScreenConfirmed(
        win: Win,
        why: String,
    ) {
        if (!win.fullAsked) return
        win.fullAsked = false
        val src = win.linux ?: return
        if (win.closed || !win.linuxFull) return
        val area = fullScreenArea(win.immersive)
        WindowLog.i(TAG, "window ${win.id}: KWin window ${src.kwin} full screen ($why): sized ${area.width()}x${area.height()}")
        linuxResize(win, src, area.width(), area.height())
    }

    /** KWin's "fullscreen <kwin> 1|0" (ShellBridge's host, main thread): the window went full screen or left it. */
    fun linuxFullScreen(
        kwin: Int,
        on: Boolean,
    ) {
        val w = wins.values.firstOrNull { it.linux?.kwin == kwin } ?: return
        if (on && w.linuxFull) fullScreenConfirmed(w, "KWin's answer")
        if (!on) w.fullHeld = false
        if (on && heldFullScreen(w)) return
        linuxFullScreen(w, on)
    }

    /**
     * KWin's own full screen for [w] (its app's, not the bar's button) while another window is the user's: held
     * ([Win.fullHeld], [selfFullScreenNow]) instead of covering it. True: held. 11-03 e2e round 213: Broforce (Proton)
     * re-asserts its full screen whenever Wine recomputes its states (another window opening, a fold): it covered Kate
     * just opened in front - every tap the game's, the dock's minimise and Calculator's launch never reached the page.
     */
    private fun heldFullScreen(w: Win): Boolean {
        if (w.linuxFull || w.fullAsked) return false
        val open = wins.values.filter { !it.closed && !it.minimised && it.leftAt == 0L }.map { it.id }
        if (selfFullScreenNow(w.id, focused, open, pendingLinux.isNotEmpty())) return false
        w.fullHeld = true
        WindowLog.i(TAG, "window ${w.id}: KWin window ${w.linux?.kwin} went full screen by itself behind window $focused: held until the user comes to it")
        return true
    }

    // ---- Linux windows that draw their own frame (CSD: Brave, Chrome, Steam, GTK header bars; kwin 0046) -------------

    /** KWin window [kwin] draws its own frame now ([kwinOwn]) or not: the page shows its bar or not ([pageOwnFrame]; main thread). */
    fun linuxOwnFrame(
        kwin: Int,
        kwinOwn: Boolean,
    ) {
        val w = wins.values.firstOrNull { it.linux?.kwin == kwin } ?: return
        val game = w.linux?.offer?.game == true
        val own = pageOwnFrame(kwinOwn, game)
        WindowLog.i(
            TAG,
            "window ${w.id}: KWin window $kwin ${if (own) "draws its own frame: no PowOS bar" else if (kwinOwn) "is a game's borderless window: PowOS's bar" else "has PowOS's bar"}",
        )
        emit("webwindows.frame", mapOf("id" to w.id, "own" to own))
    }

    /**
     * KWin window [kwin]'s own frame dragged ("moveresize <id> move|<edges>": its tab strip, its edge): the touch doing
     * it stops going to KWin (a cancel for every pointer), and the page's frame follows the rest of it - a move as its
     * bar's drag, a resize as its edge grab ("webwindows.moveresize" {id, edges}; the page's Body holds the pointer).
     * Main thread.
     */
    fun linuxMoveResize(
        kwin: Int,
        edges: String,
    ) {
        val w = wins.values.firstOrNull { it.linux?.kwin == kwin } ?: return
        if (w.linuxFull) return
        val g = gesture
        if (linuxTouch === w && g != null) {
            val src = w.linux
            val cancel = MotionEvent.obtain(g).apply { action = MotionEvent.ACTION_CANCEL }
            if (src != null) {
                val at = IntArray(2).also(web::getLocationInWindow)
                val geo = w.geo
                if (geo != null) andro.marchy.WebWindowSource.touch(src.handle, cancel, at[0] - geo.body.left.toFloat(), at[1] - geo.body.top.toFloat(), geo.scale)
            }
            cancel.recycle()
            linuxTouch = null
        }
        WindowLog.i(TAG, "window ${w.id}: KWin window $kwin's own frame ${if (edges == "move") "dragged: the window moves" else "resized ($edges): the window resizes"}")
        emit("webwindows.moveresize", mapOf("id" to w.id, "edges" to edges))
    }

    /**
     * KWin window [kwin]'s own frame's buttons (main thread): "maximize" = PowOS full screen (the user's rule: max = full
     * screen; a double click on its tab strip too), "minimize" = the page's minimise (to the dock).
     */
    fun linuxControl(
        kwin: Int,
        action: String,
    ) {
        val w = wins.values.firstOrNull { it.linux?.kwin == kwin } ?: return
        WindowLog.i(TAG, "window ${w.id}: KWin window $kwin's own $action button")
        when (action) {
            "maximize" -> if (w.linuxFull) toWindow(w.id) else fullScreen(w.id)
            "minimize" -> emit("webwindows.control", mapOf("id" to w.id, "action" to "minimise"))
        }
    }

    /** The page's "webwindows.fullScreen": window [id]'s app full screen ([fullScreen]); false: no such window. */
    fun fullScreen(id: Int): Boolean {
        val w = wins[id] ?: return false
        if (w.linuxFull) return true
        if (w.full) return front(id)
        fullScreen(w)
        return true
    }

    /**
     * Window [id]'s full-screen app back into its window (the switcher card's "Back to window"): its task moved back to
     * the window's display, the window shown where it was ("webwindows.full" off: the page shows it on its page).
     */
    fun toWindow(id: Int): Boolean {
        val w = wins[id] ?: return false
        w.linux?.let { src ->
            // A full-screen Linux window: KWin takes it out of full screen (its "fullscreen 0" confirms), shown back now.
            if (w.linuxFull && andro.marchy.WebWindowSource.canFullScreen()) andro.marchy.WebWindowSource.fullScreen(src.kwin, false)
            if (w.linuxFull) linuxFullScreen(w, false) else emit("webwindows.full", mapOf("id" to w.id, "on" to false))
            return true
        }
        if (!w.full) return true.also { notFull(w) }
        io.post { toWindowNow(w) }
        return true
    }

    /**
     * [toWindow] of Android window [w] not full screen: "webwindows.full" off. 11-11 (windows plan 3.3, suspect 4): asked
     * while the bar's full-screen move is still on [io] (its card exists from the map set before the move), the move
     * landing overruled it; now asked again once it landed - [io] runs fullScreenNow first, whose announce is posted to
     * main before this re-ask.
     */
    private fun notFull(w: Win) {
        emit("webwindows.full", mapOf("id" to w.id, "on" to false))
        io.post { main.post { if (w.full && !w.closed) toWindow(w.id) } }
    }

    /** On [io]: [toWindow]'s move. */
    private fun toWindowNow(w: Win) {
        val task = w.taskId
        // Still running: moved back. Gone meanwhile (its app finished): the app launched on its display afresh.
        val alive = taskDisplay(task) != null
        val ok = if (alive) moveTask(task, w.displayId) else true.also { main.post { if (!w.closed) launch(w) } }
        WindowLog.i(TAG, "window ${w.id}: back to a window (task $task ${if (alive) "moved back to display ${w.displayId}: $ok" else "gone: launched again"})")
        if (!ok) return
        WebWindowDisplays.fullScreen(task, w.id, false)
        announce(w, false)
    }

    /** Window [id]'s full-screen app to the front again (a dock tap on it): back on display 0, full screen. */
    private fun front(id: Int): Boolean {
        val w = wins[id] ?: return false
        io.post {
            if (taskDisplay(w.taskId) == null) {
                WindowLog.i(TAG, "window ${w.id}: its full-screen app (task ${w.taskId}) is gone: back to its window")
                main.post { toWindow(id) }
                return@post
            }
            if (moveTask(w.taskId, android.view.Display.DEFAULT_DISPLAY)) fillsScreen(w, w.taskId)
        }
        return true
    }

    /** The window (its id) task [taskId] belongs to while it's a full-screen app out of one ([fullScreen]), or null. */
    fun windowOfFullTask(taskId: Int): Int? = wins.values.firstOrNull { it.full && it.taskId == taskId }?.id

    /** The app's task on [displayId] (its first root task's top leaf), or null. */
    private fun taskOn(displayId: Int): Int? =
        runCatching {
            val roots = atm().javaClass.getMethod("getAllRootTaskInfosOnDisplay", Int::class.javaPrimitiveType).invoke(atm(), displayId) as List<*>
            roots.filterNotNull().firstNotNullOfOrNull { r ->
                val children = runCatching { r.javaClass.getField("childTaskIds").get(r) as IntArray }.getOrNull()
                children?.firstOrNull() ?: android.app.TaskInfo::class.java.getField("taskId").getInt(r)
            }
        }.onFailure { WindowLog.w(TAG, "display $displayId: its tasks unreadable", it) }.getOrNull()

    /** The display task [taskId] runs on, or null (not running). */
    private fun taskDisplay(taskId: Int): Int? {
        if (taskId < 0) return null
        @Suppress("DEPRECATION")
        val tasks = runCatching { context.getSystemService(android.app.ActivityManager::class.java).getRunningTasks(MAX_TASKS) }.getOrDefault(emptyList())
        return tasks.firstOrNull { it.taskId == taskId }?.let { WebWindowDisplays.displayOf(it) }
    }

    /**
     * Task [taskId] onto display [displayId], full screen and in front: IActivityTaskManager.moveRootTaskToDisplay
     * (MANAGE_ACTIVITY_TASKS, held as the recents provider), then startActivityFromRecents with that display and
     * WINDOWING_MODE_FULLSCREEN (START_TASKS_FROM_RECENTS: in front, focused, its windowing mode set). Still elsewhere:
     * root `cmd activity display move-stack` (shell's own path to the same call). True once the task is there.
     * HACK: the task calls and ActivityOptions.setLaunchWindowingMode are hidden, reflected ([HiddenApi]); root is the
     * last resort. Real fix: none public for an app (a platform-signed system module would call WM directly).
     */
    private fun moveTask(
        taskId: Int,
        displayId: Int,
    ): Boolean {
        HiddenApi.allow()
        val from = taskDisplay(taskId)
        val moved =
            runCatching { atm().javaClass.getMethod("moveRootTaskToDisplay", Int::class.javaPrimitiveType, Int::class.javaPrimitiveType).invoke(atm(), taskId, displayId) }
                .onFailure { WindowLog.w(TAG, "moveRootTaskToDisplay($taskId, $displayId) refused: ${it.cause ?: it}") }.isSuccess
        val started = fromRecents(taskId, displayId)
        var now = taskDisplay(taskId)
        if (now != displayId) {
            val r = runCatching { andro.marchy.RootShell.run("cmd activity display move-stack $taskId $displayId") }.getOrNull()
            WindowLog.w(TAG, "task $taskId still on display $now: root move-stack -> code ${r?.code} ${r?.output?.take(160)}")
            fromRecents(taskId, displayId)
            now = taskDisplay(taskId)
        }
        WindowLog.i(TAG, "task $taskId to display $displayId: moveRootTaskToDisplay=$moved startActivityFromRecents=$started, now on display $now")
        // Off display 0 into a window: a rotation it asked for there must not outlive it (HomeRotation).
        if (now == displayId && from == android.view.Display.DEFAULT_DISPLAY && displayId != android.view.Display.DEFAULT_DISPLAY) {
            main.post { activityOf(web.context)?.let { HomeRotation.back(it, "task $taskId moved to display $displayId") } }
        }
        return now == displayId
    }

    /** startActivityFromRecents([taskId]) on [displayId], full screen: its result >= 0. */
    private fun fromRecents(
        taskId: Int,
        displayId: Int,
    ): Boolean {
        val opts = ActivityOptions.makeBasic().setLaunchDisplayId(displayId)
        runCatching { ActivityOptions::class.java.getMethod("setLaunchWindowingMode", Int::class.javaPrimitiveType).invoke(opts, WINDOWING_MODE_FULLSCREEN) }
        return runCatching {
            (atm().javaClass.getMethod("startActivityFromRecents", Int::class.javaPrimitiveType, android.os.Bundle::class.java).invoke(atm(), taskId, opts.toBundle()) as Int) >= 0
        }.onFailure { WindowLog.w(TAG, "startActivityFromRecents($taskId) on display $displayId refused: ${it.cause ?: it}") }.getOrDefault(false)
    }

    private fun atm(): Any = Class.forName("android.app.ActivityTaskManager").getMethod("getService").invoke(null)!!

    // ---- the switcher's card picture ------------------------------------------------------------------------------------

    /**
     * Window [windowId]'s content now (its display's mirror, captured: what the window shows), as a bitmap, or null.
     * The switcher's card for a web window when the system has no task snapshot of it (a task on a display that never
     * leaves the screen is never snapshotted on its own; ShellHost asks takeTaskSnapshot first). A Linux window's is
     * taken of its container, the part of it on screen: its own layer captured alone is all transparent (12-24: every
     * Linux card was "blank"). HACK: ScreenCapture is hidden, reflected. Real fix: none for an app.
     */
    fun contentShot(windowId: Int): android.graphics.Bitmap? {
        val w = wins[windowId] ?: return null
        val m = w.mirror?.takeIf { it.isValid } ?: return null
        val body = Rect(0, 0, w.w, w.h)
        if (w.linux != null && !body.intersect(clipOf(w.geo ?: return null))) return null
        val layer = if (w.linux != null) w.container else m
        return runCatching {
            HiddenApi.allow()
            val sc = Class.forName("android.window.ScreenCapture")
            val builder = Class.forName("android.window.ScreenCapture\$LayerCaptureArgs\$Builder").getConstructor(SurfaceControl::class.java).newInstance(layer)
            builder.javaClass.getMethod("setSourceCrop", Rect::class.java).invoke(builder, body)
            val args = builder.javaClass.getMethod("build").invoke(builder)
            val shot = sc.getMethod("captureLayers", args.javaClass).invoke(null, args) ?: return null
            val hw = shot.javaClass.getMethod("asBitmap").invoke(shot) as android.graphics.Bitmap? ?: return null
            hw.copy(android.graphics.Bitmap.Config.ARGB_8888, false)
        }.onFailure { WindowLog.w(TAG, "window $windowId: its content not captured", it) }.getOrNull()
    }

    // ---- launch, IME -----------------------------------------------------------------------------------------------------

    /**
     * Why [component] can't be a web window (a tile resizes it at will), or null. An activity declaring
     * resizeableActivity=false and targeting below SDK 36 (Android 16 ignores the flag on large screens for 36+) would
     * run letterboxed in size-compat on the display: Android's own window and split handle it better.
     * HACK: ActivityInfo.resizeMode is hidden (reflected). Real fix: none public (isResizeableActivity is the hidden
     * twin).
     */
    private fun unresizeable(component: ComponentName): String? =
        runCatching {
            HiddenApi.allow()
            val info = context.packageManager.getActivityInfo(component, 0)
            val mode = android.content.pm.ActivityInfo::class.java.getField("resizeMode").getInt(info)
            val target = info.applicationInfo.targetSdkVersion
            if (mode == RESIZE_MODE_UNRESIZEABLE && target < 36) "not resizeable (resizeMode 0, targetSdk $target)" else null
        }.getOrNull()

    /**
     * After the launch: the app must have a task on the window's display. None after [ESCAPE_CHECK_MS] (it refused the
     * display, or its launch went to the default display): the window goes and the app opens as Android's own window
     * (fallback, logged).
     */
    private fun checkLanded(w: Win) {
        io.postDelayed({ if (!w.closed && !awayByChoice(w) && tasksOn(w.displayId) == 0) pullStrayTask(w) }, STRAY_CHECK_MS)
        io.postDelayed({ landedOrFallback(w) }, ESCAPE_CHECK_MS)
    }

    /**
     * MX1 (the user, 11-01 15:39: "it's going fullscreen for a sec and then it's back to desktop"): [w]'s task left its
     * display because the user put it there - full screen on display 0 ([fullScreen]) or minimised ([minimise]). Its
     * display is empty on purpose: the launch checks never pull the task back (window 22 went full screen at 2.2 s,
     * the 3 s check found display 65 empty and moved Chrome back into the window).
     */
    private fun awayByChoice(w: Win): Boolean =
        w.full || w.leftAt != 0L || (w.taskId >= 0 && WebWindowDisplays.fullScreenWindow(w.taskId) == w.id)

    /** On [io], [ESCAPE_CHECK_MS] after the launch: landed, the app's stray task pulled in, or the fallback. */
    private fun landedOrFallback(w: Win) {
        if (w.closed || awayByChoice(w)) return
        val n = tasksOn(w.displayId)
        if (n != null && n > 0) {
            w.landed = true
            fillDisplay(w)
        }
        if (n == null || n > 0 || pullStrayTask(w)) return
        WindowLog.w(TAG, "fallback: ${w.component.packageName} has no task on display ${w.displayId} ${ESCAPE_CHECK_MS} ms after its launch: Android's own window instead of web window ${w.id}")
        main.post {
            drop(w)
            runCatching {
                context.startActivity(Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER).setComponent(w.component).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            }.onFailure { WindowLog.w(TAG, "fallback launch of ${w.component.packageName} failed", it) }
        }
    }

    /**
     * On [io], LN1 (10-31 00:22: PowApps from the launcher opened an empty window - its task was on display 0 with a
     * package-installer dialog, and the launch onto the window's display only brought that task forward there): the
     * app's own running task outside every other window ([w]'s display empty) is moved into [w], dialogs and all, so a
     * frame never stands without a bound task. True: moved.
     */
    private fun pullStrayTask(w: Win): Boolean {
        val stray = strayTask(w) ?: return false
        val ok = moveTask(stray, w.displayId)
        WindowLog.w(TAG, "window ${w.id} (${w.component.packageName}): its display was empty, the app's task $stray ran elsewhere - ${if (ok) "moved into the window" else "NOT moved"}")
        if (ok) w.landed = true
        return ok
    }

    /** On [io]: [w]'s app's running task on a known display that is neither [w]'s nor another window's, or null. */
    private fun strayTask(w: Win): Int? {
        val pkg = w.component.packageName
        // Read off main: a copy that races an open/close gives up (no move rather than a wrong one).
        val windowDisplays = runCatching { wins.values.filter { !it.closed }.map { it.displayId }.toSet() }.getOrNull() ?: return null
        @Suppress("DEPRECATION")
        val tasks = runCatching { context.getSystemService(android.app.ActivityManager::class.java).getRunningTasks(MAX_TASKS) }.getOrDefault(emptyList())
        return tasks.firstOrNull { t ->
            val d = WebWindowDisplays.displayOf(t)
            d >= 0 && d !in windowDisplays && (t.baseActivity?.packageName == pkg || t.topActivity?.packageName == pkg)
        }?.taskId
    }

    /**
     * On [io]: every task on [w]'s display fills it. A task that came onto it in freeform (an existing task the launch
     * only brought forward, kept its freeform bounds - [WebWindowLaunch.fillDisplay] sets full screen for new ones)
     * drew its content offset inside the body and cut at its right and bottom (board: PowTerm at +188,+116 device px).
     * Such a task is started from recents full screen on the same display ([fromRecents]).
     */
    private fun fillDisplay(w: Win) {
        val tasks =
            runCatching {
                HiddenApi.allow()
                atm().javaClass.getMethod("getAllRootTaskInfosOnDisplay", Int::class.javaPrimitiveType).invoke(atm(), w.displayId) as List<*>
            }.getOrNull() ?: return
        for (t in tasks.filterIsInstance<android.app.TaskInfo>()) {
            val mode = windowingMode(t)
            if (mode == WINDOWING_MODE_FULLSCREEN || mode < 0) continue
            val ok = fromRecents(t.taskId, w.displayId)
            WindowLog.w(TAG, "window ${w.id}: task ${t.taskId} on its display ${w.displayId} was in windowing mode $mode, not filling the body - full screen there: $ok")
        }
    }

    /** How many root tasks [displayId] has, or null (unknown: no fallback on a guess). */
    private fun tasksOn(displayId: Int): Int? =
        runCatching {
            HiddenApi.allow()
            val atm = Class.forName("android.app.ActivityTaskManager").getMethod("getService").invoke(null)!!
            (atm.javaClass.getMethod("getAllRootTaskInfosOnDisplay", Int::class.javaPrimitiveType).invoke(atm, displayId) as List<*>).size
        }.getOrNull()

    /** [launch]'s flags beside NEW_TASK: a task of its own for Apart, a new document task for a second instance. */
    private fun launchFlags(w: Win): Int =
        when {
            w.another -> Intent.FLAG_ACTIVITY_MULTIPLE_TASK or Intent.FLAG_ACTIVITY_NEW_DOCUMENT
            w.apart -> Intent.FLAG_ACTIVITY_MULTIPLE_TASK
            else -> 0
        }

    private fun launch(w: Win) {
        // FF2: the app launched here takes the focus; home's window doesn't take it back with the first press on its body.
        main.post { if (!w.closed) homeIme(false) }
        w.landed = false
        checkLanded(w)
        // A launch held for this window (a notification, a widget, settings search: WebWindowLaunch) starts on its
        // display instead of the app's launcher activity - straight into the window, never via display 0.
        if (WebWindowLaunch.take(w.quick?.let(QuickPageRoute::key) ?: w.component.packageName, w.displayId)) return
        // A quick page starts only its held page, never its app's launcher activity (that's the full window).
        w.quick?.let {
            WindowLog.w(TAG, "quick page $it (window ${w.id}): no held launch for its display: nothing started")
            return
        }
        val intent =
            // A task of its own on this display (MULTIPLE_TASK): the site's document task elsewhere stays where it is.
            w.web?.let { WebAppActivity.intent(context, it).addFlags(Intent.FLAG_ACTIVITY_MULTIPLE_TASK) }
                ?: Intent(Intent.ACTION_MAIN)
                    .addCategory(Intent.CATEGORY_LAUNCHER)
                    .setComponent(w.component)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or launchFlags(w))
        if (w.another) WindowLog.i(TAG, "window ${w.id}: a second instance of ${w.component.packageName}: launched as a new document task")
        if (w.apart) WindowLog.i(TAG, "window ${w.id}: ${w.component.packageName}'s task is on another tool's display: launched as a task of its own, that one left alone")
        try {
            val opts = WebWindowLaunch.fillDisplay(ActivityOptions.makeBasic().setLaunchDisplayId(w.displayId))
            context.startActivity(intent, opts.toBundle())
            WindowLog.i(TAG, "launched ${w.component.flattenToShortString()} on display ${w.displayId} (ActivityOptions)")
        } catch (e: Exception) {
            WindowLog.w(TAG, "ActivityOptions launch on display ${w.displayId} refused: ${e.message}; trying root am start")
            io.post {
                val flags = "0x" + Integer.toHexString(Intent.FLAG_ACTIVITY_NEW_TASK or launchFlags(w))
                val r = runCatching { andro.marchy.RootShell.run("am start --display ${w.displayId} --windowingMode $WINDOWING_MODE_FULLSCREEN -f $flags -n ${w.component.flattenToShortString()}") }.getOrNull()
                WindowLog.i(TAG, "launched ${w.component.flattenToShortString()} on display ${w.displayId} (root am start): code ${r?.code} ${r?.output?.take(200)}")
            }
        }
    }

    /** The keyboard for this display shows on the default display (DISPLAY_IME_POLICY_FALLBACK_DISPLAY). */
    private fun imePolicy(displayId: Int) {
        val result =
            runCatching {
                val wms = Class.forName("android.view.WindowManagerGlobal").getMethod("getWindowManagerService").invoke(null)!!
                wms.javaClass.getMethod("setDisplayImePolicy", Int::class.javaPrimitiveType, Int::class.javaPrimitiveType).invoke(wms, displayId, IME_POLICY_FALLBACK_DISPLAY)
            }
        if (result.isSuccess) WindowLog.i(TAG, "IME policy of display $displayId: fallback to default display (ok)")
        else WindowLog.w(TAG, "IME policy of display $displayId not set: ${result.exceptionOrNull()?.let { it.cause ?: it }}")
    }

    // ---- the helper (WebWindowsHost, shell uid) ------------------------------------------------------------------------

    /**
     * [WebWindowsHost] in its own long-lived `su 2000` (one superuser request when it starts, as RootShell's note asks
     * of long-lived root processes), started at the first window. Its stdin closing (this process gone) releases every
     * display it made; it dying drops every window. All calls but [read] and [touch] on [io]; [touch] on [input]. The
     * pipe ([send], [ensure], [stop]) is shared by both, under the Helper's lock: each line goes out whole.
     */
    private inner class Helper {
        @Volatile private var process: Process? = null
        private var writer: BufferedWriter? = null
        private val waiting = HashMap<String, (Int, String?) -> Unit>()

        /** Started ahead of the first window ([warmHelper]); a running one is left as it is. On [io]. */
        fun warm() {
            if (process?.isAlive != true) WindowLog.i(TAG, "display helper: started ahead of the first window")
            ensure()
            pool()
        }

        /** The "pool" line last sent, and to which helper process (a new helper starts with no spare). */
        private var poolSent: String? = null
        private var poolTo: Process? = null

        /**
         * The helper's spare display at the screen's size now ([SparePool]: an Android window's open takes it instead of
         * making a display, ~409 ms, window-bench p5 11-10). Sent only when the size or the helper changed. On [io].
         */
        fun pool() {
            val b = context.getSystemService(android.view.WindowManager::class.java).maximumWindowMetrics.bounds
            val line = "pool ${b.width()} ${b.height()} ${context.resources.displayMetrics.densityDpi}"
            val p = process
            if (line == poolSent && p != null && p === poolTo && p.isAlive) return
            if (send(line)) {
                poolSent = line
                poolTo = process
            }
        }

        /** No spare (web windows off). On [io]. */
        fun poolOff() {
            if (process?.isAlive != true) return
            poolSent = null
            send("pool off")
        }

        /** Running, or null (logged). Under the lock ([send]). */
        private fun ensure(): BufferedWriter? {
            writer?.let { if (process?.isAlive == true) return it }
            val apk = context.applicationInfo.sourceDir
            val cmd = "CLASSPATH='$apk' exec app_process /system/bin ${WebWindowsHost::class.java.name}"
            return try {
                // Group uhid (3011) as adb's shell has it: the helper's per-display touchscreen is a uinput device
                // (WebWindowsHost.Touch); a bare `su 2000` gets no supplementary groups and /dev/uinput is refused.
                val p = ProcessBuilder("su", "-g", "2000", "-G", "3011", "2000", "-c", cmd).redirectErrorStream(true).start()
                process = p
                writer = BufferedWriter(OutputStreamWriter(p.outputStream))
                Thread({ read(p) }, "powos-ww-helper").apply { isDaemon = true }.start()
                WindowLog.i(TAG, "display helper started (shell uid, app_process)")
                writer
            } catch (e: Exception) {
                WindowLog.w(TAG, "display helper not started", e)
                null
            }
        }

        /** Its own thread: the helper's answers. */
        private fun read(p: Process) {
            val r = BufferedReader(InputStreamReader(p.inputStream))
            while (true) answer(runCatching { r.readLine() }.getOrNull() ?: break)
            WindowLog.w(TAG, "display helper gone (exit ${runCatching { p.waitFor() }.getOrNull()}): its windows close")
            val left = synchronized(waiting) { waiting.values.toList().also { waiting.clear() } }
            left.forEach { it(-1, "helper gone") }
            main.post { wins.values.filter { it.displayId >= 0 }.toList().forEach { drop(it, released = true) } }
        }

        private fun answer(line: String) {
            val a = line.split(' ', limit = 3)
            val waiter = if (a.size >= 2 && (a[0] == "display" || a[0] == "error")) synchronized(waiting) { waiting.remove(a[1]) } else null
            when {
                a[0] == "hello" -> WindowLog.i(TAG, "display helper ready")
                a[0] == "display" -> waiter?.invoke(a.getOrNull(2)?.trim()?.toIntOrNull() ?: -1, "bad answer: $line")
                a[0] == "error" -> waiter?.invoke(-1, a.getOrNull(2))
                a[0] == "quiet" -> main.post { quiet(line) }
                else -> WindowLog.i(TAG, "display helper: $line")
            }
        }

        @Synchronized
        private fun send(line: String): Boolean {
            val w = ensure() ?: return false
            return try {
                w.write(line)
                w.newLine()
                w.flush()
                true
            } catch (e: java.io.IOException) {
                WindowLog.w(TAG, "display helper: '$line' not sent", e)
                false
            }
        }

        /** [win]'s display, its size and dpi now; [done] hears its id (or -1 and why) on the helper's thread. */
        fun create(
            win: Win,
            done: (Int, String?) -> Unit,
        ) {
            val id = win.id
            val w = win.w
            val h = win.h
            val dpi = win.dpi
            io.post { create(id, "$w $h $dpi", done) }
        }

        private fun create(
            id: Int,
            size: String,
            done: (Int, String?) -> Unit,
        ) {
            synchronized(waiting) { waiting["$id"] = done }
            if (!send("create $id $size")) synchronized(waiting) { waiting.remove("$id") }?.invoke(-1, "no helper")
            pool() // a helper started by this create has no spare yet; else a no-op
        }

        /** Coalesced: only the newest size per display goes out (a drag resizes every frame). */
        private val sizes = HashMap<Int, String>()

        fun resize(
            displayId: Int,
            w: Int,
            h: Int,
            dpi: Int,
        ) = size(displayId, "resize $displayId $w $h $dpi")

        /** RS12: the size of a window whose edge is dragged ([LiveSize]); [resize] ends the drag. */
        fun drag(
            displayId: Int,
            w: Int,
            h: Int,
        ) = size(displayId, "drag $displayId $w $h")

        private fun size(
            displayId: Int,
            line: String,
        ) {
            val first = synchronized(sizes) { (displayId !in sizes).also { sizes[displayId] = line } }
            if (first) io.post { synchronized(sizes) { sizes.remove(displayId) }?.let { send(it) } }
        }

        /** After a resize drag's final resize: the helper logs [counts] with the settle time ("settled ..."). */
        fun settle(
            displayId: Int,
            counts: String,
        ) = io.post { send("settle $displayId $counts") }

        fun release(displayId: Int) {
            io.post { send("release $displayId") }
        }

        fun rebind(displayId: Int) {
            io.post { send("rebind $displayId") }
        }

        /**
         * A body touch injected on [displayId] by the helper (in order on [input], never behind [io]'s work); false when
         * no helper runs (the caller falls back). The helper answers "log touch ..." for every down/up (and any move it
         * couldn't inject); a down or up queued on [input] more than [INPUT_LATE_MS] logs its wait.
         */
        fun touch(
            w: Win,
            action: Int,
            pointers: List<Triple<Int, Float, Float>>,
            eventAt: Long,
        ): Boolean {
            if (process?.isAlive != true) return false
            // FF1: the gesture's DOWN goes after its display took the top focus (the helper waits for it, bounded), so
            // the app has window focus when the tap focuses its field and its keyboard request isn't dropped.
            if (action == MotionEvent.ACTION_DOWN) focusFirst(w)
            val line = TouchTime.line(TouchTime.Parsed(w.displayId, action, w.downAt, eventAt, TouchTime.fingers(pointers)))
            val queued = SystemClock.uptimeMillis()
            input.post {
                val late = SystemClock.uptimeMillis() - queued
                if (late > INPUT_LATE_MS && action != MotionEvent.ACTION_MOVE) WindowLog.w(TAG, "input: window ${w.id} touch line waited $late ms for the input thread")
                if (!send(line)) WindowLog.w(TAG, "input: '$line' not sent")
            }
            return true
        }

        /** FF1: [w]'s display to the top focus ahead of its DOWN - on [input], so ahead of [touch]'s line. */
        fun focusFirst(w: Win) = focusDisplay(w.displayId, w.taskId)

        /** [displayId] (task [taskId], -1: its top one) to the top focus, on [input] in order with the touches. */
        fun focusDisplay(
            displayId: Int,
            taskId: Int,
        ) {
            if (process?.isAlive != true) return
            val line = FocusFirst.line(displayId, taskId)
            input.post { if (!send(line)) WindowLog.w(TAG, "input: '$line' not sent") }
        }

        /** [line] to the display maker, as it is ([QuickPageRoute.backLine]). False: it isn't running. */
        fun line(line: String): Boolean {
            if (process?.isAlive != true) return false
            io.post { if (!send(line)) WindowLog.w(TAG, "helper: '$line' not sent") }
            return true
        }

        fun stop() =
            io.post {
                synchronized(this) {
                    runCatching { writer?.close() }
                    writer = null
                    process = null
                }
            }
    }

    private class Mirrors(
        val wm: Any,
        val mirrorDisplay: java.lang.reflect.Method,
        val newSurfaceControl: java.lang.reflect.Constructor<SurfaceControl>,
    )

    private val mirrors: Mirrors? by lazy {
        runCatching {
            HiddenApi.allow()
            val wm = Class.forName("android.view.WindowManagerGlobal").getMethod("getWindowManagerService").invoke(null) ?: error("no window manager")
            Mirrors(
                wm,
                Class.forName("android.view.IWindowManager").getMethod("mirrorDisplay", Int::class.javaPrimitiveType, SurfaceControl::class.java),
                SurfaceControl::class.java.getDeclaredConstructor().apply { isAccessible = true },
            )
        }.onFailure { WindowLog.w(TAG, "no IWindowManager.mirrorDisplay: no web windows", it) }.getOrNull()
    }

    // null: not tried yet; false: refused once, root from then on.
    private var injectWorks: Boolean? = null
    private val injectMethod by lazy {
        runCatching { android.hardware.input.InputManager::class.java.getMethod("injectInputEvent", InputEvent::class.java, Int::class.javaPrimitiveType) }.getOrNull()
    }
    private val setDisplayId by lazy { runCatching { MotionEvent::class.java.getMethod("setDisplayId", Int::class.javaPrimitiveType) }.getOrNull() }

    private fun injectReflect(
        displayId: Int,
        ev: MotionEvent,
    ): Boolean {
        val inject = injectMethod ?: return false
        val setId = setDisplayId ?: return false
        return try {
            ev.source = InputDevice.SOURCE_TOUCHSCREEN
            setId.invoke(ev, displayId)
            val im = context.getSystemService(android.hardware.input.InputManager::class.java)
            inject.invoke(im, ev, 0) as? Boolean ?: false // INJECT_INPUT_EVENT_MODE_ASYNC
        } catch (e: Exception) {
            WindowLog.w(TAG, "injectInputEvent refused: ${(e.cause ?: e)}")
            false
        }
    }

    // Root fallback: moves coalesced to the latest, downs and ups in order.
    private val moveLock = Any()
    private var pendingMove: String? = null

    private fun injectRoot(
        displayId: Int,
        ev: MotionEvent,
    ) {
        // `input motionevent` is one pointer: a second finger's down/up can't be said (PZ1: the helper's path can).
        if (ev.actionMasked == MotionEvent.ACTION_POINTER_DOWN || ev.actionMasked == MotionEvent.ACTION_POINTER_UP) return
        val verb = VERBS[ev.actionMasked] ?: "CANCEL"
        val cmd = "input -d $displayId touchscreen motionevent $verb ${ev.x.toInt()} ${ev.y.toInt()}"
        if (ev.actionMasked != MotionEvent.ACTION_MOVE) {
            io.post { runCatching { andro.marchy.RootShell.run(cmd) }.onFailure { WindowLog.w(TAG, "root input failed", it) } }
            return
        }
        val queued = synchronized(moveLock) { (pendingMove != null).also { pendingMove = cmd } }
        if (queued) return
        io.post {
            val c = synchronized(moveLock) { pendingMove.also { pendingMove = null } }
            if (c != null) runCatching { andro.marchy.RootShell.run(c) }
        }
    }

    /** [leaveStep]'s answer: keep waiting, or start home now. */
    enum class LeaveStep { WAIT, HOME }

    /**
     * Plan 2.4: coalesces generation bumps into one [CHANGED] event per [post] turn (the main looper: at most one per
     * tick, whatever the number of bumps in it). Any thread may call [bumped]; the event carries [generation] as it is
     * when it goes out, so the page never reads an older one than the last bump.
     */
    internal class ChangedSignal(
        private val post: (Runnable) -> Unit,
        private val generation: () -> Long,
        private val sink: (String, Any?) -> Unit,
    ) {
        private val queued = java.util.concurrent.atomic.AtomicBoolean(false)

        fun bumped() {
            if (!queued.compareAndSet(false, true)) return
            post(
                Runnable {
                    queued.set(false)
                    sink(CHANGED, generation())
                },
            )
        }
    }

    companion object {
        /** Phase 2: events that are per-frame or per-gesture traffic, not state: they never move the generation. */
        internal val REALTIME = setOf("webwindows.moveresize", "webwindows.resend", "webwindows.ownsize")

        /**
         * Plan 2.4: events that state nothing new - "alive" restates the window ids every heartbeat ([HEARTBEAT_MS]; an
         * open or a drop already bumped), "changed" is the bump's own signal ([ChangedSignal]).
         */
        internal val RESTATE = setOf("webwindows.alive", CHANGED)

        /** Phase 2: [event] is a state change of the snapshot (any web-window event but [REALTIME] and [RESTATE]). */
        internal fun bumps(event: String) = event.startsWith("webwindows.") && event !in REALTIME && event !in RESTATE

        /**
         * An offer's §3.2 transient fields on its "webwindows.adopt" / snapshot entry [m]: its parent web window, and as
         * a dialog (kwin 0079, T2b) its own body size in CSS px ("size" {width, height}: the page frames it at that size
         * centred over the parent) and "modal" (a tap on the parent raises it; the parent takes no input meanwhile).
         */
        internal fun dialogFields(
            m: JSONObject,
            o: LinuxOffer,
        ) {
            o.ownCss?.let { (w, h) -> m.put("own", JSONObject().put("width", w).put("height", h)) }
            if (o.parent < 0) return
            m.put("parent", o.parent)
            o.size?.let { (w, h) -> m.put("size", JSONObject().put("width", w).put("height", h)) }
            if (o.size != null && o.dialog?.getOrNull(2) == 1) m.put("modal", true)
        }

        /** Plan 2.4: the event that says the snapshot moved on (its data: the generation). */
        internal const val CHANGED = "webwindows.changed"

        /**
         * Phase 2: the host snapshot (docs/WEB_WINDOWS.md "The host snapshot"): {generation, windows, pendingLinux},
         * each pending offer with its kwin id, key, label, ownFrame ([ownFrame] of its kwin id and game flag) and alts.
         */
        internal fun snapshotJson(
            generation: Long,
            windows: JSONArray,
            pending: Map<Int, LinuxOffer>,
            ownFrame: (Int, Boolean) -> Boolean,
        ): JSONObject {
            val offers = JSONArray()
            pending.forEach { (kwin, o) ->
                offers.put(
                    JSONObject().put("kwin", kwin).put("key", o.key).put("label", o.label)
                        .put("ownFrame", ownFrame(kwin, o.game)).put("alts", JSONArray(o.alts))
                        .also { dialogFields(it, o) },
                )
            }
            return JSONObject().put("generation", generation).put("windows", windows).put("pendingLinux", offers)
        }

        /**
         * The web window (its id) of KWin window [parentKwin] among [windows] (web window id to its KWin id, -1 an
         * Android one's), or -1: a new Linux window's parent (§3.2 transients; [LinuxOffer.parent]).
         */
        internal fun parentWindow(
            windows: List<Pair<Int, Int>>,
            parentKwin: Int,
        ): Int = if (parentKwin < 0) -1 else windows.firstOrNull { it.second == parentKwin }?.first ?: -1

        /** Plan 2.3: [snapshot] with the page's layout records - each window's `layout` (if it has one) and `pages`. */
        internal fun withLayouts(
            snapshot: JSONObject,
            layouts: LayoutRecords,
        ): JSONObject {
            val windows = snapshot.getJSONArray("windows")
            for (i in 0 until windows.length()) {
                val w = windows.getJSONObject(i)
                layouts.window(w.getInt("id"))?.let { w.put("layout", it) }
            }
            return snapshot.put("pages", layouts.pages())
        }

        private const val TAG = "PowosWebWindows"

        /**
         * On the HOME intent a minimise starts ([leaveNow]: the app's home-gesture lifecycle): not a Home press. Read as
         * one (ShellActivity.homePressed), it opened the switcher over home - its layer took the next tap (the search
         * bar's, e2e round 193 step 06) and showed the minimised app's task, which [checkLeft] then took for "brought to
         * the front" and put back in its window (step 55).
         */
        const val EXTRA_APP_LEFT = "dev.omalauncher.shell.appLeft"

        /** On the HOME intent [toFront] starts (a Linux window opened on home's page): not a Home press either. */
        const val EXTRA_WINDOW_FRONT = "dev.omalauncher.shell.windowFront"

        /**
         * Whether a Linux window opening on home's page brings home to the front: home is out of sight and what covers
         * it is one of PowOS's own activities (a window task, the switcher's) - never home itself, never another app.
         */
        fun homeToFront(
            homeVisible: Boolean,
            frontPackage: String?,
            frontClass: String?,
            ownPackage: String,
        ): Boolean = !homeVisible && frontPackage == ownPackage && frontClass != null && frontClass != ShellActivity::class.java.name && !frontClass.endsWith(".HomeShell")

        /** A task change's [reconcile] waits this long, and an empty display is read again this long after. */
        private const val RECONCILE_MS = 400L

        /** How long after a gesture ended a page's "down" for it still gets it ([linuxClaim]): the page's answer is ~1-3 frames. */
        private const val LATE_CLAIM_MS = 500L

        /** An empty display is read again this long after: a window closes only when its task was gone over a second. */
        private const val ORPHAN_CONFIRM_MS = 1000L

        /** A dead task ([taskDead]) is read again this long after: with [RECONCILE_MS], its window closes within 1 s. */
        private const val DEAD_CONFIRM_MS = 300L

        /** [reconcile] runs at least this often while there are windows (task changes run it sooner). */
        private const val HEARTBEAT_MS = 2000L

        /** KWin's app id prefix for the Linux session's Android-app stand-ins ([androidStandIn]). */
        private const val ANDROID_APP_ID = "android-"

        /** A Linux window's consumer is up within this of its open or its reclaim, else re-bound ([consumerCheck]). */
        private const val CONSUMER_UP_MS = ConsumerCheck.CONSUMER_UP_MS

        /** A Linux window whose consumer is gone ([linuxFailed]): its body's text ("webwindows.failed"). */
        const val LINUX_NOT_RESPONDING = "Linux app not responding: reopen"

        /** RL1: a window the page hasn't claimed this long after a page load is hidden ([pageStarted]). */
        private const val CLAIM_MS = 3000L

        /** IR1: a full-screen Linux window the page lists as a plain window this long is stale (no full-screen touches). */
        private const val STALE_FULL_MS = 500L

        /** [WebWindows.minimise]: its move + home (and the PiP entry) settle in this; [checkLeft] waits it out. */
        private const val LEFT_SETTLE_MS = 2000L

        /** [awaitFront]'s poll of the minimised task while it comes to the front on display 0. */
        private const val LEAVE_POLL_MS = 50L

        /** [leaveStep]: in front this long before home (its window relaid out at the screen's size and drawn). */
        const val LEAVE_FRONT_SETTLE_MS = 400L

        /** [leaveStep]: home after this at most, in front or not (never an app left full screen by a minimise). */
        const val LEAVE_FRONT_MAX_MS = 1500L

        /** An open slower than this to show is logged as a warning ([shown]). */
        private const val SHOWN_SLOW_MS = 1000L

        /**
         * [reconcile]'s rule: an Android window is an orphan (its frame closes) when its display is known empty
         * ([tasks] == 0) after it had its app ([landed]) - not while launching (checkLanded's), nor while [held]: adopting
         * a task, or a full-screen app out of it (also marked before its move to display 0). [tasks] null: unreadable,
         * never a close on a guess.
         */
        fun orphaned(
            closed: Boolean,
            landed: Boolean,
            held: Boolean,
            tasks: Int?,
        ): Boolean = !closed && landed && !held && tasks == 0

        /** [follow]'s answer for a window's task. */
        enum class Follow { BACK, FULL, PIP }

        /** [pipStep]'s answer: the app left its window for PiP / a floating window, or came back from it. */
        enum class Pip { ENTER, LEAVE }

        /** Where a window's task is: its own display, display 0, or another one. */
        enum class At { OWN, MAIN, ELSEWHERE }

        /**
         * PP1's rule for a window's task, [pip]: the window tracks it as PiP now; [at]: on the window's display, display 0
         * or another; [float]: the user's own floating window on display 0 (FreeformTasks.isNativeFloat). PiP (2) or such a
         * float -> ENTER; tracked and then full screen / a split on display 0, or anything on its own display -> LEAVE
         * (expanded); another display: null (the orphan rule decides).
         */
        fun pipStep(
            pip: Boolean,
            at: At,
            mode: Int,
            float: Boolean,
        ): Pip? {
            if (at == At.ELSEWHERE) return null
            val away = mode == WINDOWING_MODE_PINNED || float
            if (!pip) return if (away) Pip.ENTER else null
            return if (!away && expanded(at, mode)) Pip.LEAVE else null
        }

        /** [pipStep]: a task out of PiP is back - on its own display, or full screen / a split on display 0. */
        private fun expanded(
            at: At,
            mode: Int,
        ): Boolean = at == At.OWN || mode == WINDOWING_MODE_FULLSCREEN || mode == WINDOWING_MODE_MULTI_WINDOW

        /**
         * [follow]'s rule, by where the task is ([own]: the window's display, [main]: display 0) and its windowing mode:
         * floating (freeform 5, OnePlus' zoom 100) anywhere of these two -> [Follow.BACK] (full screen on its display);
         * PiP (2) -> [Follow.PIP]; full screen (1) or a split (6) on display 0 -> [Follow.FULL]; else (full screen in its
         * own display, another display) nothing.
         */
        fun followOf(
            own: Boolean,
            main: Boolean,
            mode: Int,
        ): Follow? =
            when {
                !own && !main -> null
                mode == WINDOWING_MODE_PINNED -> Follow.PIP
                mode == WINDOWING_MODE_FREEFORM || mode == WINDOWING_MODE_ZOOM -> Follow.BACK
                main && (mode == WINDOWING_MODE_FULLSCREEN || mode == WINDOWING_MODE_MULTI_WINDOW) -> Follow.FULL
                else -> null
            }

        /**
         * WM1: task [taskId] (floating on display 0: SystemFloat's hand-over) is a web window's app - followed back into
         * that window ([follow], at once), never a second window. False: no window's.
         */
        /** [displayOfApp]: [pkg]'s window holds a full-screen app on display 0 now. */
        const val FULL_APP = -2

        /**
         * The display of [pkg]'s Android web window (WebWindowLaunch: a launch goes straight onto it), -1 while it is
         * being made, [FULL_APP] when its app is full screen now, null: no window. Any thread (a snapshot).
         */
        fun displayOfApp(pkg: String): Int? {
            val ww = current ?: return null
            // wins is main-thread state; a copy taken off it may race a change: then no window (the old way).
            val w = (runCatching { ww.wins.values.toList() }.getOrNull() ?: return null).firstOrNull { it.linux == null && !it.closed && it.quick == null && it.component.packageName == pkg } ?: return null
            return if (w.full) FULL_APP else w.displayId
        }

        fun followTask(taskId: Int): Boolean {
            val ww = current ?: return false
            val w = ww.wins.values.firstOrNull { it.taskId == taskId && it.linux == null && !it.closed && !it.full } ?: return false
            WindowLog.i(TAG, "task $taskId floating on display 0 is window ${w.id}'s app: followed, no second window")
            ww.main.removeCallbacks(ww.reconcileRun)
            ww.main.post(ww.reconcileRun)
            return true
        }

        /**
         * PowOS removed task [taskId] directly (Tasks.remove found no web window by its display maps): a window that
         * still holds it by id closes now, the bar's way - never a ghost frame left for the reconcile. Any thread.
         */
        fun taskRemovedByPowos(taskId: Int) {
            val ww = current ?: return
            ww.main.post {
                val id = ww.windowOfTask(taskId) ?: return@post
                WindowLog.w(TAG, "task $taskId removed by PowOS outside its window's close: web window $id closed with it (a stale task map)")
                ww.close(id)
            }
        }

        /** A Linux web window's switcher card id: this + its window id (no Android task id gets near it). */
        const val LINUX_CARD = 1 shl 29

        /** A touch line that waited longer than this for [input] is logged ([Helper.touch]). */
        const val INPUT_LATE_MS = 8L

        /** The debug property that turns the layer order check ([orderCheckSoon]) on: "1". Unset = off. */
        const val ORDER_CHECK_PROP = "debug.powos.ww_order_check"

        /** [ORDER_CHECK_PROP]'s value -> the check runs. Only an explicit "1": unset, "0" or unreadable = off. */
        fun orderCheckOn(prop: String?): Boolean = prop?.trim() == "1"

        private val sysPropGet by lazy {
            runCatching { Class.forName("android.os.SystemProperties").getMethod("get", String::class.java, String::class.java) }.getOrNull()
        }

        /** A system property's value, read in-process (no getprop child); null when unreadable (JVM tests). */
        fun debugProp(name: String): String? = runCatching { sysPropGet?.invoke(null, name, "") as String? }.getOrNull()

        /** The order check ([orderCheckSoon]) waits this long after the apply, for SurfaceFlinger to compose it. */
        private const val ORDER_CHECK_DELAY_MS = 300L

        /** The order check's root dump gives up after this long (it shares the root shell with input's fallback). */
        private const val ROOT_DUMP_MS = 3_000L

        /** ... and runs again at most this often while the order is unchanged and two or more windows are shown. */
        private const val ORDER_RECHECK_MS = 10_000L

        /**
         * The output layer names (bottom first) of the enabled display that composed home in a "dumpsys SurfaceFlinger"
         * [dump] ("Display <id> ... isEnabled=true ... - Output Layer 0x...(<name>)"), or null: none such.
         */
        fun outputLayers(dump: String): List<String>? {
            val displays = dump.split(Regex("(?m)^Display \\d+ "))
            val shown = displays.drop(1).firstOrNull { it.contains("isEnabled=true") && it.contains("HomeShell") } ?: return null
            return Regex("(?m)^\\s*- Output Layer 0x[0-9a-f]+\\((.*)\\)\\s*$").findAll(shown).map { it.groupValues[1] }.toList()
        }

        /**
         * The page's [order] (window ids, bottom first) against [at] (each window's first output layer index, -1: not
         * composed): a line naming the first pair SurfaceFlinger drew the other way round, or null when they agree.
         */
        fun orderDivergence(
            order: List<Int>,
            at: Map<Int, Int>,
        ): String? {
            val seen = order.filter { (at[it] ?: -1) >= 0 }
            for (i in seen.indices) {
                for (j in i + 1 until seen.size) {
                    val lo = seen[i]
                    val hi = seen[j]
                    if (at.getValue(lo) > at.getValue(hi)) {
                        return "window $hi is above window $lo in the page but drawn under it (layers ${at.getValue(hi)} < ${at.getValue(lo)})"
                    }
                }
            }
            return null
        }

        /** A full-screen Linux window's layer among the windows ([linuxFullScreen]): above every page-ordered one. */
        private const val FULL_LAYER = 1 shl 20

        /** LH1: a resize drag's lifted window over home's buffer ([lift]): under a full-screen window and the popups. */
        internal const val LIFT_LAYER = FULL_LAYER - 1

        /** LH1: the page's <resizing> word as (resizing, lifted); an older page's "0"/"1" never lifts. */
        internal fun resizeWord(w: String): Pair<Boolean, Boolean> = (w == "1" || w == "2") to (w == "2" || w == "3")

        /** A full-screen Linux window's edge strips stay home's at least this tall (dp): the status bar, the home gesture. */
        private const val EDGE_STRIP_DP = 24

        /** How far in from an edge strip (dp) a pull reveals the bar (top) or leaves full screen (bottom). */
        private const val EDGE_PULL_DP = 24

        /** TB1: how often a maximised Android window's immersive request is read ([immersiveSoon]'s HACK poll). */
        private const val IMMERSIVE_POLL_MS = 300L

        /** TB2: a revealed bar hides this long after the last touch on it (SystemUI AutoHideController.AUTO_HIDE_TIMEOUT_MS). */
        private const val BAR_REVEAL_MS = 2_250L

        /** TB2: ... and this long after a touch on the app (AutoHideController.USER_AUTO_HIDE_TIMEOUT_MS). */
        private const val BAR_USER_HIDE_MS = 350L

        /** The page's bar height (ui/webwindows.tsx TITLE, CSS px = dp). */
        private const val TITLE_DP = 36

        /** WindowInsets.Type.statusBars() (AOSP: 1 << 0; the JVM tests have no android.view). */
        private const val STATUS_BARS = 1

        /** TB1: AOSP's TaskInfo.requestingImmersive - the app asks its status bar hidden. -1 (unreadable): not. */
        fun requestingImmersive(requestedVisibleTypes: Int): Boolean = requestedVisibleTypes != -1 && requestedVisibleTypes and STATUS_BARS == 0

        /** TB1/FS1: whose immersive request [immersiveScan] reads - an open [android] window on home (not left / full / PiP / minimised), with a task, maximised or not. */
        fun immersiveWatched(
            android: Boolean,
            onHome: Boolean,
            taskId: Int,
        ): Boolean = android && onHome && taskId >= 0

        /** Gesture arbitration uses the rendered header, not an overlay window's possibly zero status inset. */
        fun hiddenHeaderOwnsEdge(onScreen: Boolean, autoHidden: Boolean, revealed: Boolean): Boolean =
            onScreen && autoHidden && !revealed

        /** Main-thread gesture monitor: the first top pull belongs to the existing header reveal. */
        fun headerRevealOwnsTopEdge(x: Float): Boolean = current?.headerOwnsTopEdge(x) == true

        /** TB1: home's status bar hidden when any window's bar is auto-hidden on screen ([immersiveBars]). */
        fun barsHiddenFor(autoHiddenOnScreen: List<Boolean>): Boolean = autoHiddenOnScreen.any { it }

        /** TB2: a pull in from a full-screen window's top edge ([side] -1) reveals its bar; from the bottom it leaves full screen. */
        fun edgePullReveals(side: Int): Boolean = side < 0

        /** TB2: the full-screen layer's crop top under a revealed bar ending at [barBottom], the layer at [areaTop] (px). */
        fun revealCrop(
            barBottom: Int,
            areaTop: Int,
        ): Int = maxOf(0, barBottom - areaTop)

        /**
         * A full-screen Linux window's top on an [h] px tall screen whose status bar is [bar] px: below the bar, or the
         * screen's top when it is [immersive] (a game: the bar hidden).
         */
        fun fullScreenTop(
            h: Int,
            bar: Int,
            immersive: Boolean = false,
        ): Int = if (immersive) 0 else bar.coerceIn(0, h / 4)

        /**
         * KWin says window [id]'s app put it full screen by itself (not the bar's button): cover the screen now only
         * when it is the user's window - [focused] (the last pressed or newest-opened window, -1: home) is it, or home
         * has the user and it is the newest of the [open] windows (not minimised) with no new one [coming] (offered by
         * KWin, not open yet). A window in the background - a game Wine re-asserts full screen for whenever another
         * window opens or the screen folds - waits for the user instead ([Win.fullHeld]).
         */
        fun selfFullScreenNow(
            id: Int,
            focused: Int,
            open: List<Int>,
            coming: Boolean = false,
        ): Boolean {
            if (id !in open) return false
            if (focused == id) return true
            if (focused in open) return false
            return !coming && open.max() == id
        }

        /** Whether a full-screen window of [w]x[h] must be refitted to a screen area of [aw]x[ah] (a rotation / fold). */
        fun fullFollows(
            w: Int,
            h: Int,
            aw: Int,
            ah: Int,
        ): Boolean = aw > 0 && ah > 0 && (w != aw || h != ah)

        /** A rotation's new screen size, settled: [refillFull] runs again this long after the configuration change. */
        const val FULL_REFIT_SETTLE_MS = 400L

        /**
         * FS10: after an immersive full screen or home's surface made again, the status bar asked hidden again this long
         * after (ms): past a first-frame sync (100+ ms seen, 11-07 03:14) and a slow transition's.
         */
        val IMMERSIVE_REHIDE_MS = longArrayOf(250L, 1_000L, 3_000L)

        /**
         * Whether the page leaves out PowOS's bar over a Linux window: KWin says it draws its own complete frame
         * ([kwinOwn], kwin 0046 "decor ... own": undecorated - _MOTIF_WM_HINTS no decorations, GTK frame extents, an
         * xdg toplevel with client-side decorations) and it is not a [game]'s. A game's undecorated window is a
         * borderless one (Unity -popupwindow, a Wine WS_POPUP, SDL_WINDOW_BORDERLESS), not a frame: it has no close,
         * full-screen or resize of its own, so it keeps PowOS's bar (the user, 11-08: Broforce "shows as a window but
         * without a title bar, so there's no way to resize it or make it fullscreen"). Its bar's full screen is the
         * game's immersive full screen ([immersive]). Since kwin 0068 KWin itself tells a borderless window (any app's:
         * fixed size or opened at its output's size, with no frame extents and no move of its own) from a frame, so
         * "own" no longer comes for one; [game] stays as the rule for a known game whose borderless window is resizable.
         */
        fun pageOwnFrame(
            kwinOwn: Boolean,
            game: Boolean,
        ): Boolean = kwinOwn && !game

        /** Whether a Linux window opens full screen at once: a game's ([isGame], [LinuxOffer.game]); anything else floats. */
        fun opensFullScreen(game: Boolean): Boolean = game

        private val STEAM_GAME_CLASS = Regex("steam_app_\\d+")

        /**
         * Whether a Linux window offered as [appId] (its desktop id, or its X11 class: kwin 0052) is a game's, whose full
         * screen is immersive: a Proton game (steam_app_<id>), or an app whose desktop file says Game in [categories] -
         * but never Steam itself (its desktop file says Game too; its windows are a launcher's, with the bar).
         */
        fun isGame(
            appId: String,
            categories: String?,
        ): Boolean {
            val id = appId.lowercase()
            if (STEAM_GAME_CLASS.matches(id)) return true
            if (id == "steam" || id.endsWith(".steam")) return false
            return categories?.split(';')?.any { it.trim().equals("Game", ignoreCase = true) } == true
        }

        /** Which edge strip [y] is in on an [h] px tall screen: -1 the top ([top] px), 1 the bottom ([bottom] px), 0 neither. */
        /**
         * MN1's home start, a minimise of a PiP app ([leaveNow]): HOME once its task has been in front on display 0
         * ([front]) for [LEAVE_FRONT_SETTLE_MS] ([frontFor], -1: not yet), as the app a home swipe leaves is; HOME
         * anyway [LEAVE_FRONT_MAX_MS] after the move ([sinceMove]). Else WAIT.
         */
        fun leaveStep(
            front: Boolean,
            sinceMove: Long,
            frontFor: Long,
        ): LeaveStep =
            when {
                sinceMove >= LEAVE_FRONT_MAX_MS -> LeaveStep.HOME
                front && frontFor >= LEAVE_FRONT_SETTLE_MS -> LeaveStep.HOME
                else -> LeaveStep.WAIT
            }

        /**
         * MN1: a minimise is a home gesture (task to display 0, home, PiP) only for an Android window ([linux] false)
         * on its own display ([displayId] >= 0), not left already, whose top activity declares picture-in-picture
         * ([supportsPip]). Every other minimise just hides the window.
         */
        fun minimiseGoesPip(
            linux: Boolean,
            displayId: Int,
            left: Boolean,
            supportsPip: Boolean,
        ): Boolean = !linux && displayId >= 0 && !left && supportsPip

        fun fullScreenEdge(
            y: Float,
            h: Int,
            top: Int,
            bottom: Int,
        ): Int =
            when {
                y < top -> -1
                y >= h - bottom -> 1
                else -> 0
            }

        /** [shot] as a card's JPEG, at most [width] px wide. */
        private fun jpeg(
            shot: android.graphics.Bitmap,
            width: Int,
        ): ByteArray {
            val scaled = if (shot.width > width) android.graphics.Bitmap.createScaledBitmap(shot, width, shot.height * width / shot.width, true) else shot
            return java.io.ByteArrayOutputStream().also { scaled.compress(android.graphics.Bitmap.CompressFormat.JPEG, 82, it) }.toByteArray()
        }

        /** KWin window [kwin] is the hidden Linux selftest's ([selftestKwin], -1 = none taken yet): never the page's. */
        fun selftestOwns(
            selftestKwin: Int,
            kwin: Int,
        ): Boolean = selftestKwin >= 0 && selftestKwin == kwin

        /** The Linux web window card [taskId] stands for ([linuxCards]), or null for a real task. */
        fun linuxCardWindow(taskId: Int): Int? = (taskId - LINUX_CARD).takeIf { taskId >= LINUX_CARD }

        /**
         * What KWin is told as Linux window goes ([dropLinux]): nothing if KWin closed it itself; the task back
         * ([handBack]: out of the web window, the app stays); else - the user closed it: its bar's close, its switcher
         * card swiped away ([closeForTask]), the app menu's close - "quit": KWin closes the window (WM_DELETE_WINDOW /
         * xdg close) and ~3 s later, if its process still runs, ends that process's tree only (kwin 0042 ->
         * session/powos-app-quit: a Steam game's own launch chain by its AppId; Steam's own window: Steam quits, its
         * games too, and stays closed until the user opens it again).
         */
        fun linuxGoes(
            kwinClosed: Boolean,
            handBack: Boolean,
        ): LinuxGoes =
            when {
                kwinClosed -> LinuxGoes.GONE
                handBack -> LinuxGoes.HAND_BACK
                else -> LinuxGoes.QUIT
            }
        const val SETTING = "powos_web_windows"

        /** Home's web windows (the one home page's), or null: what [closeForTask] closes through. */
        @Volatile private var current: WebWindows? = null

        /** The game whose web window the user plays now ([GameBoost.webFront]), null: none, or no home. Any thread. */
        fun frontGame(): String? = current?.frontGame()

        /** Any web window up on home ([anyShown]): VerifyRun's pill drops its glass then. */
        fun anyShown(): Boolean = current?.anyShown() == true

        /** [key] to the web window the user is in ([windowKey]), from outside home (PowOS's edge back): false - none. */
        fun keyToWindow(key: WindowKeys.Key): Boolean = current?.windowKey(key) == true

        /**
         * The switcher up ([open]) or down (Switcher.open's setter). It is home's own page, and the windows are a layer
         * of home ABOVE its page: up, they covered the switcher - the live window at full size, its bar over the cards
         * (the user, 10-30 18:39: "They still show up wrong in the switcher. When they are like floating."). So the
         * windows' root is hidden while it's up (each window then is its card: its content as a picture, ShellHost
         * /_task via [cardShot]) and shown again after; a card tapped shows its window where it was.
         */
        fun switcherOpen(
            open: Boolean,
            homeBound: Boolean = false,
        ) {
            val ww = current ?: return
            ww.main.post { ww.rootShown(rootShownFor(open, homeBound), !open) }
        }

        /** The windows' root shows unless the switcher is up - or up only as a swipe already at home ([swipeShowsHome]). */
        fun rootShownFor(
            switcherOpen: Boolean,
            homeBound: Boolean,
        ): Boolean = !switcherOpen || homeBound

        /** A swipe's homeness (0..1, NavGestureClassifier) at which home, not the switcher, is what shows: its home point. */
        fun swipeShowsHome(homeness: Float): Boolean = homeness >= 1f

        /**
         * Home from the switcher (its "recents.end" to home, or its close): a full-screen Linux window leaves full screen
         * as on Home ([leaveFullScreen], FL3) - shown again with the windows' root, it covered home after "swipe up to the
         * switcher, then home". [opening]: the switcher closed to that window (its card tapped), not home - it stays
         * full screen if it was (another full-screen window still leaves, it would cover it). Any thread.
         */
        fun switcherHome(
            why: String,
            opening: Int? = null,
        ) {
            val ww = current ?: return
            ww.main.post {
                if (opening != null && ww.wins[opening]?.linuxFull == true) {
                    WindowLog.i(TAG, "window $opening: $why: its card was tapped, it stays full screen")
                } else {
                    ww.leaveFullScreen(why)
                }
            }
        }

        /**
         * A full-screen Linux window is up on home's page (main thread). It is home's own page underneath, so no
         * Android task is visible: the nav swipe asks this to treat it as an app (a swipe = home, a hold = the switcher)
         * instead of as home's main page, where a swipe up opens the switcher (10-31 02:13, the user: "If I open an
         * application full screen and then swipe home then it always activates the switcher instead").
         */
        fun fullScreenUp(): Boolean = current?.fullLinux() != null

        /** The home swipe over a full-screen window: it leaves full screen and is minimised to the dock - home shows. */
        fun homeGesture(why: String) {
            val ww = current ?: return
            ww.main.post {
                val w = ww.wins.values.firstOrNull { it.linuxFull } ?: return@post
                ww.leaveFullScreen(why)
                if (!w.closed) ww.emit("webwindows.control", mapOf("id" to w.id, "action" to "minimise"))
            }
        }

        /**
         * THE close of a web window for a task (Tasks.remove: the switcher's swipe away, "Clear all", any task removal
         * PowOS makes): when task [taskId] is a web window's - on its display, or a full-screen app out of one - that
         * window is closed exactly as its bar's close does ([close] -> [drop]: its layers off at once in one transaction,
         * its tasks removed, its display released, the page told). True: it was one (the caller does nothing more).
         * Before (2026-10-30 18:30, the user: "I try to close it while the switcher but it just left me with this
         * gray"): the switcher removed only the task; the window, its frame's background and its empty display stayed.
         */
        fun closeForTask(
            context: Context,
            taskId: Int,
        ): Boolean {
            val ww = current ?: return false
            linuxCardWindow(taskId)?.let { id ->
                WindowLog.i(TAG, "card $taskId removed (switcher / Tasks.remove): Linux web window $id - closing it (the bar's close path)")
                ww.main.post { ww.close(id) }
                return true
            }
            val id = WebWindowDisplays.windowOf(context, taskId) ?: ww.windowOfTask(taskId) ?: return false
            dev.omalauncher.system.Tasks.logRemove("closeForTask", taskId, "web window $id")
            WindowLog.i(TAG, "task $taskId removed (switcher / Tasks.remove): it is web window $id - closing the window (the bar's close path)")
            ww.main.post { ww.close(id) }
            return true
        }

        /**
         * Task [taskId]'s switcher card tapped: a web window's floating window comes back where it was - shown,
         * on top, home on its page ("webwindows.show" to home's page) - never startActivityFromRecents (that would pull
         * the task off its display). Its full-screen app: false, the caller opens it as any full-screen task. True: done.
         */
        fun openForTask(
            context: Context,
            taskId: Int,
        ): Boolean {
            val ww = current ?: return false
            linuxCardWindow(taskId)?.let { id ->
                WindowLog.i(TAG, "card $taskId opened from the switcher: Linux web window $id shown where it was, on its page")
                ww.main.post { ww.emit("webwindows.show", id) }
                return true
            }
            if (WebWindowDisplays.fullScreenWindow(taskId) != null) return false
            val id = WebWindowDisplays.windowOf(context, taskId) ?: return false
            WindowLog.i(TAG, "task $taskId opened from the switcher: web window $id shown where it was, on its page")
            ww.main.post { ww.emit("webwindows.show", id) }
            return true
        }

        /** Task [taskId], a web window's full-screen app, back into its window (its card's "Back to window"). */
        fun toWindowForTask(taskId: Int): Boolean {
            val ww = current ?: return false
            val id = WebWindowDisplays.fullScreenWindow(taskId) ?: return false
            ww.main.post { ww.toWindow(id) }
            return true
        }

        /**
         * Task [taskId]'s picture for its switcher card when it's a web window on its display: takeTaskSnapshot now
         * (the system never snapshots a task on a display that stays on), else its window's content captured from
         * the mirror. JPEG, at most [width] px wide; null: not a web window, or no picture.
         */
        fun cardShot(
            context: Context,
            taskId: Int,
            width: Int = 720,
        ): ByteArray? {
            val ww = current ?: return null
            linuxCardWindow(taskId)?.let { id ->
                val shot = ww.contentShot(id) ?: return null.also { WindowLog.w(TAG, "Linux card $taskId (window $id): no picture of its content (no live layer)") }
                return jpeg(shot, width)
            }
            val id = WebWindowDisplays.windowOf(context, taskId) ?: return null
            if (WebWindowDisplays.fullScreenWindow(taskId) != null) return null
            dev.omalauncher.system.Tasks.capture(taskId)
            dev.omalauncher.system.Tasks.snapshot(taskId, width)?.let { return it }
            val shot = ww.contentShot(id) ?: return null.also { WindowLog.w(TAG, "task $taskId (window $id): no picture for its card") }
            WindowLog.i(TAG, "task $taskId (window $id): card picture from its mirror (no task snapshot)")
            return jpeg(shot, width)
        }

        /**
         * After PowOS's process came back (an APK update, a crash) with web windows on: home started again if nothing
         * did it within [HOME_GRACE_MS]. Seen 2026-10-30 15:45:59 (d41c991b rolled back): the update killed home while
         * a web window's app (Calculator, display 37) had the phone's top focus - "Changing focus from
         * Window{... Calculator} to null,diplayid=37" - its display went with the old process's helper, and Android
         * never ran startHomeOnDisplay for display 0 again (none until the rollback 2.5 min later): no home, the boot
         * check failed. A touch on a web window's display takes the global focus (S0 (c)), so this can follow any
         * restart. Off the main thread, after a grace, only when no home task runs: never a second home.
         * HACK: a self-heal. Real fix: S5 hands the top focus back to display 0 whenever a web window's display goes
         * (and the system restarting home on its own display regardless of focus).
         */
        fun homeAfterRestart(context: Context) {
            if (!on(context)) return
            val app = context.applicationContext
            Thread({
                runCatching { Thread.sleep(HOME_GRACE_MS) }
                if (dev.omalauncher.system.FreeformTasks.homeTaskId(app) != null) return@Thread
                val home = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_HOME).setPackage(app.packageName).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                runCatching { app.startActivity(home, ActivityOptions.makeBasic().setLaunchDisplayId(android.view.Display.DEFAULT_DISPLAY).toBundle()) }
                    .onSuccess { WindowLog.w(TAG, "no home ${HOME_GRACE_MS} ms after PowOS came back (web windows on): started it on display 0") }
                    .onFailure { WindowLog.w(TAG, "no home after PowOS came back, and starting it failed", it) }
            }, "powos-ww-home").start()
        }

        private const val HOME_GRACE_MS = 4000L

        /** Web windows on: Android apps opened from the wide home are web windows (only those stand the old path down: WebWindowDisplays). */
        /**
         * On only with root: the display helper is a `su 2000` app_process ([Helper]) and every window op goes through
         * it (am start --display, input, SurfaceFlinger). Without root it never starts ("display helper not started:
         * Cannot run program su", razr fold 2026-11-08) and each Android app opened as a web window got nothing; off,
         * apps open as ordinary Android tasks / Android's own freeform - the clean fallback
         * (docs/research/nonroot-parity.md row 7).
         */
        fun on(context: Context): Boolean = andro.marchy.RootMode.enabled() && isOn(runCatching { Settings.Global.getInt(context.contentResolver, SETTING) }.getOrNull())

        /** Web windows are THE window path (board "device check, then switch on", 11-01): on unless stored 0; unset = on. */
        fun isOn(stored: Int?): Boolean = stored != 0
        private const val PLACE_LOG_MS = 1000L

        /** RS1: the fill under a resized app stays this long after release (its final relayout's ~100-200 ms). */
        private const val FILL_HOLD_MS = 400L

        /** The 1x1 fill's scale (the no-color-layer fallback, [newFill]): past any body; the container's crop is its size. */
        private const val FILL_SCALE = 8192f
        /** After a task lands on a window's display (or a Linux consumer starts): its first frame is taken as drawn. */
        private const val LIVE_AFTER_MS = 250L

        /** How often a Linux window's consumer is asked for its first present ([FirstFrame]). */
        private const val FIRST_FRAME_POLL_MS = 16L

        /** A scale below this in "w.f" is a bad one (an element measured mid-mount): taken as 1. */
        private const val MIN_ZOOM = 0.05f
        private const val MIRROR_WAIT_MS = 2000L

        /** A KWin window offered to the page ([linuxOpened]) and not taken by then opens as its own task. */
        private const val LINUX_ADOPT_MS = 3000L
        private const val ESCAPE_CHECK_MS = 3000L

        /** LN1: an empty window's display checked this soon after its launch for the app's task elsewhere. */
        private const val STRAY_CHECK_MS = 700L
        private const val RESIZE_MODE_UNRESIZEABLE = 0
        private const val IME_POLICY_FALLBACK_DISPLAY = 1
        private const val WINDOWING_MODE_FULLSCREEN = 1
        private const val WINDOWING_MODE_PINNED = 2
        private const val WINDOWING_MODE_FREEFORM = 5
        private const val WINDOWING_MODE_MULTI_WINDOW = 6

        /** OnePlus' own floating ("zoom") window: its "..." menu's "Floating window". */
        private const val WINDOWING_MODE_ZOOM = 100
        private const val MAX_TASKS = 64
        private val VERBS = mapOf(MotionEvent.ACTION_DOWN to "DOWN", MotionEvent.ACTION_MOVE to "MOVE", MotionEvent.ACTION_UP to "UP")
    }
}
