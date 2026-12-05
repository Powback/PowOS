package dev.omalauncher.system

import android.annotation.SuppressLint
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.graphics.PixelFormat
import android.hardware.display.DisplayManager
import android.os.PowerManager
import android.service.notification.NotificationListenerService.Ranking
import android.service.notification.StatusBarNotification
import android.util.Log
import android.view.Display
import android.view.Gravity
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.VelocityTracker
import android.view.View
import android.view.ViewConfiguration
import android.view.ViewGroup
import android.view.WindowInsets
import android.view.WindowManager
import android.widget.FrameLayout
import dev.omalauncher.App
import dev.omalauncher.shell.ShellHost
import dev.omalauncher.system.gesture.GestureConsumer
import dev.omalauncher.system.gesture.HomePullAxis
import dev.omalauncher.system.gesture.PanelPull
import dev.omalauncher.widgets.runtime.MediaListener
import org.json.JSONObject
import kotlin.math.abs

/**
 * PowOS's notification shade, in the stock shade's place (docs/NATIVE-SYSTEM-UI.md, "Notification shade + quick
 * settings", option b): SystemUI keeps running and stops pulling its own shade down, and a pull from the top edge
 * brings PowOS's down instead - the web shell's shade page (shell/ui/shade.tsx, mode=shade), following the finger. A
 * thin host, as every slot: the windows, the touch and the flags here, everything shown is the shell.
 *
 * - SystemUI's shade off: StatusBarManager's disable flags (DISABLE_EXPAND, DISABLE2_NOTIFICATION_SHADE and
 *   _QUICK_SETTINGS). They're kept per binder token, and the token is this process's StatusBarManager's: if PowOS dies,
 *   the system drops them and SystemUI's shade is back by itself. Lifted while the lock screen shows (its shade stays
 *   SystemUI's until PowOS has a lock screen face), and lent to SystemUI when the page asks for the system's own
 *   panel (system.notifications: OnePlus's control center, from PowOS's control center's own button) until that one is
 *   closed again. A pull on the status bar's right half brings PowOS's control center (shell/ui/control.tsx), the rest
 *   its notifications ("shade.panel").
 * - The pull: PowOS's gesture input ([pull], on the recents provider's input monitor - GestureMonitor) sees a finger go
 *   down on the status bar without taking it, and takes it (the status bar gets a cancel) only once it's dragged down:
 *   taps on the status bar stay SystemUI's (OnePlus's live capsules). Dragged down, the finger goes to the page
 *   ("shade.drag" { q }, "shade.settle" { open }) as home's own swipe does. Not while the status bar is hidden (a
 *   full-screen app's top edge is its own: its first swipe brings the bars back, SystemUI's).
 * - A strip over the status bar (TYPE_STATUS_BAR_ADDITIONAL, above the status bar and below SystemUI's shade window)
 *   tells the status bar's height and whether it shows (its insets). Never touchable while the monitor runs; without
 *   the monitor ([monitored] false) it takes the pull itself, see the HACK below.
 * - The shade: TYPE_STATUS_BAR_SUB_PANEL, full screen and transparent (the page dims with its own scrim), above the
 *   status bar and SystemUI's windows. The page is kept warm: the window stays added, hidden while the shade is shut
 *   (the page says so: shade.closed), so the next pull shows it at once.
 * - Heads-up banners: SystemUI shows none while its shade is off (its peek needs the panel enabled - its log says
 *   "PEEK=off|disabled panel" for every notification), so the shade shows them ([peek]): for a notification that
 *   would have had one (Notifications.peeks), the shade window comes up as a strip at the top - its height the page's
 *   banner's ("shade.peekHeight"), touchable, never focused (the app below keeps the keyboard) - and the page shows
 *   the banner ("shade.peek"): a tap opens it, up puts it away, down pulls the whole shade ("shade.expand"). Not on
 *   the lock screen (SystemUI's flags are lifted there, its own heads-up shows) nor with the screen off.
 *
 * Needs what the recents provider is granted (STATUS_BAR_SERVICE for the window types, STATUS_BAR for the flags):
 * [PowosRecentsService] runs it while SystemUI is bound to it.
 *
 * HACK (fallback only, when the input monitor can't be had - [monitored] false): the strip then takes the status bar's
 * touches itself, so a tap on something SystemUI shows there doesn't reach it. Real fix: the monitor, which is what
 * runs whenever MONITOR_INPUT is granted (it comes with the recents role, like everything here).
 */
class ShadeHost(
    private val service: Context,
) {
    private val display: Display = service.getSystemService(DisplayManager::class.java).getDisplay(Display.DEFAULT_DISPLAY)
    private val shadeContext = service.createDisplayContext(display).createWindowContext(TYPE_SHADE, null)
    private val edgeContext = service.createDisplayContext(display).createWindowContext(TYPE_EDGE, null)
    private val shadeWm = shadeContext.getSystemService(WindowManager::class.java)
    private val edgeWm = edgeContext.getSystemService(WindowManager::class.java)
    private val probeContext = service.createDisplayContext(display).createWindowContext(WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY, null)
    private val probeWm = probeContext.getSystemService(WindowManager::class.java)

    /** Its token holds the disable flags: kept for the process's life, so they go when it does. */
    private val statusBar = service.getSystemService(Context.STATUS_BAR_SERVICE)

    private var host: ShellHost? = null
    private var shade: Root? = null
    private var edge: Edge? = null
    private var probe: View? = null
    private var statusChrome: StatusChrome? = null
    private var shadeParams: WindowManager.LayoutParams? = null
    private var edgeParams: WindowManager.LayoutParams? = null

    /** The lock screen shows (SystemUI's state): its shade is SystemUI's, and the strip lets the touches through. */
    private var keyguard = service.getSystemService(android.app.KeyguardManager::class.java).isKeyguardLocked

    /** SystemUI's own panel asked for (system.notifications), until it was open and closed again. */
    private var lent = false
    private var lentSeenOpen = false

    /** The status bar is showing: false while a full-screen app hides it (the pet over apps keeps out then). */
    var statusBarShown = true
        private set(value) {
            if (field == value) return
            field = value
            // Read by tools/phone/verify/statusbar-immersive.sh.
            Log.i(
                TAG,
                "status bar strip: shown=$value (probe ${probeTop}px visible=$probeVisible, strip ${barTop}px visible=$barVisible, " +
                    "revealed=${revealUntil > android.os.SystemClock.uptimeMillis()})",
            )
            PetOverlay.current?.update()
            flags()
            edgeLayoutChanged()
            // Off the screen with the status bar (12-05: 'PowOS status bar' stayed isOnScreen over Jellyfin). Only on the
            // probe's word: the strip, gone, would hear no insets of its own to come back on.
            edge?.visibility = if (value || probeTop == 0) View.VISIBLE else View.GONE
        }
    /** The strip's last insets: the status bar's height (0: told of none) and whether it shows ([StatusBarVisibility]). */
    private var barTop = 0
    private var barVisible = true

    /** The probe's last insets ([probeLayout]): the status bar as any app-level window sees it, the focused app's. */
    private var probeTop = 0
    private var probeVisible = true

    /** A top-edge swipe over a full-screen app shows the strip with Android's transient bars until then (uptime ms). */
    private var revealUntil = 0L

    private fun barShownNow() {
        val (top, visible) = StatusBarVisibility.source(probeTop, probeVisible, barTop, barVisible)
        statusBarShown = StatusBarVisibility.shown(top, visible, android.os.SystemClock.uptimeMillis(), revealUntil)
    }

    /** The finger down for a possible transient-bars swipe ([reveal]): where it went down, null when none is followed. */
    private var revealFrom: Pair<Float, Float>? = null
    private val revealSlop by lazy { ViewConfiguration.get(shadeContext).scaledTouchSlop.toFloat() }

    /** The swipe brought Android's transient bars over the full-screen app: PowOS's strip shows with them. */
    private fun reveal() {
        revealUntil = android.os.SystemClock.uptimeMillis() + StatusBarVisibility.REVEAL_MS
        barShownNow()
        edge?.postDelayed({ barShownNow() }, StatusBarVisibility.REVEAL_MS + 16)
    }

    /** The shade is down (or being pulled): read by the launcher overlay's home pull ([PullHost]). */
    var shown = false
        private set

    /** The window is up as a heads-up banner's strip ([peek]), not the whole shade. */
    private var peeking = false
    private val power = service.getSystemService(PowerManager::class.java)

    /** The status bar's height (px), from the strip's insets. */
    private var stripHeight = 0

    /**
     * PowOS's gesture input runs ([pull] gets the status bar's touches from the input monitor): the strip stays out of
     * the way. False: the strip takes the pull itself (the HACK above).
     */
    var monitored = false
        set(value) {
            field = value
            edgeLayoutChanged()
        }

    /** Stops the task stack listener that keeps the app handles' holes fresh ([start]). */
    private var stopTasks: (() -> Unit)? = null

    /** The pull under way (from the monitor or the strip). */
    private val pulling = Pull()

    /** Home pressed (or the switcher) while the shade is down: it goes up, as SystemUI's does. The screen off: a banner goes. */
    private val closer =
        object : BroadcastReceiver() {
            override fun onReceive(
                context: Context,
                intent: Intent,
            ) {
                // HACK: the system broadcasts CLOSE_SYSTEM_DIALOGS (reason "assist") when the side-button AI session starts;
                // the assist overlay opens OVER this panel, so it stays. Real fix: none needed, the reason is the contract.
                if (intent.action == Intent.ACTION_CLOSE_SYSTEM_DIALOGS &&
                    (intent.getStringExtra("reason") == "assist" || dev.omalauncher.system.PetOverlay.assistShowing)
                ) {
                    return
                }
                if (intent.action == Intent.ACTION_SCREEN_OFF) {
                    if (peeking) unpeek()
                    return
                }
                if (shown) settle(false)
            }
        }

    /** Puts PowOS's shade in place of SystemUI's; false (and nothing changed) without the recents permissions. */
    fun start(): Boolean {
        if (host != null) return true
        val missing = listOf(PERMISSION_STATUS_BAR_SERVICE, PERMISSION_STATUS_BAR).filter { service.checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED }
        if (missing.isNotEmpty()) {
            Log.w(TAG, "not PowOS's shade: not granted $missing (PowOS isn't the recents provider)")
            return false
        }
        val runtime = (service.applicationContext as App).runtime
        runtime.start()
        val h = ShellHost(shadeContext, null, runtime, MODE)
        h.bridge.shade =
            object : ShadeSlot {
                override fun closed() = hide()

                override fun expand() = expandPeek()

                override fun peekHeight(px: Int) = sizePeek(px)

                override fun blur(dp: Float) = blur.radius(dp)

                override fun behind(q: Float) = pageBehind(q)
            }
        host = h
        watchdog =
            dev.omalauncher.shell.PageWatchdog(h.web, "PowOS shade") {
                if (peeking) host?.bridge?.emit("shade.peek", null)
                hide()
            }
        val root = Root(shadeContext).apply { addView(h.web, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)) }
        root.visibility = View.GONE
        shade = root
        shadeParams = shadeLayout().also { shadeWm.addView(root, it) }
        reload =
            OverlayReload("shade", shadeWm, { host?.web }, { shade?.let { v -> shadeParams?.let { v to it } } }, { shown || peeking }) {
                // A pull (or a banner) came while the page reloaded: the new page hears it so far, then it counts.
                for ((event, data) in told) host?.bridge?.emit(event, data)
                if (shown) blur.set(behind)
                watchdog?.start()
                if (wantOpen) armOpen()
            }.also { g -> h.filesGate = g::changed }
        val strip = Edge(edgeContext)
        edge = strip
        statusChrome = StatusChrome(edgeContext, { flags(); edgeLayoutChanged() }, { openPanel(it) }).also {
            strip.addView(it.web, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        }
        stripHeight = statusBarHeight()
        edgeParams = edgeLayout(stripHeight).also { edgeWm.addView(strip, it) }
        addProbe()
        dev.omalauncher.shell.HighRefresh.followers += followHome
        // The handles' holes as the tasks are, before the first tap on one: a split just made had its handle under the
        // strip's old region until a finger down re-read them, so that first tap on "•••" was the strip's.
        stopTasks = FreeformTasks.listen { strip.post { handlesAt = 0L; refreshHandles() } }
        // Out of the way at once if the gesture input already runs.
        edgeLayoutChanged()
        @Suppress("DEPRECATION")
        service.registerReceiver(closer, IntentFilter(Intent.ACTION_CLOSE_SYSTEM_DIALOGS).apply { addAction(Intent.ACTION_SCREEN_OFF) })
        current = this
        MediaListener.posted = { sbn, ranking -> root.post { peek(sbn, ranking) } }
        flags()
        Log.i(TAG, "PowOS's shade in place of SystemUI's")
        return true
    }

    /** SystemUI's shade back: the windows gone, the flags lifted. */
    fun stop() {
        if (current === this) current = null
        MediaListener.posted = null
        runCatching { service.unregisterReceiver(closer) }
        dev.omalauncher.shell.HighRefresh.followers -= followHome
        stopTasks?.invoke()
        stopTasks = null
        edge?.let { runCatching { edgeWm.removeView(it) } }
        probe?.let { runCatching { probeWm.removeView(it) } }
        probe = null
        watchdog?.stop()
        watchdog = null
        shade?.let { runCatching { shadeWm.removeView(it) } }
        statusChrome?.destroy()
        statusChrome = null
        edge = null
        shade = null
        host?.destroy()
        host = null
        disable(0, 0)
    }

    /**
     * SystemUI's state flags (ILauncherProxy.onSystemUiStateChanged, QuickStepContract.SYSUI_STATE_*): the lock screen
     * showing, its panel open.
     */
    fun systemUiState(state: Long) {
        keyguard = state and SYSUI_KEYGUARD_SHOWING != 0L
        val systemPanel = state and (SYSUI_NOTIFICATION_PANEL_EXPANDED or SYSUI_QUICK_SETTINGS_VISIBLE) != 0L
        if (lent) {
            if (systemPanel) {
                lentSeenOpen = true
            } else if (lentSeenOpen) {
                lent = false
            }
        }
        // Locked: PowOS's shade isn't shown over the lock screen (its notifications would be).
        if (keyguard && shown) settle(false)
        flags()
        edgeLayoutChanged()
    }

    /**
     * The page asked for SystemUI's own panel (its quick settings): the flags lifted until it has been open and shut
     * again, PowOS's shade going up meanwhile. If it never opens, they're back after a moment.
     */
    fun lend() {
        lent = true
        lentSeenOpen = false
        if (shown) settle(false)
        flags()
        edge?.postDelayed({
            if (lent && !lentSeenOpen) {
                // SystemUI never told of its panel open (its state bits): the flags back, which shuts it if it is.
                Log.w(TAG, "SystemUI's panel never showed as open; PowOS's shade back")
                lent = false
                flags()
            }
        }, LEND_TIMEOUT_MS)
    }

    /**
     * SystemUI's own panel, opened: its control center ([settings], OnePlus's quick settings) or its notifications. The
     * flags lent first; the expand a moment after, so SystemUI has the lifted flags before it's asked to open.
     * HACK: StatusBarManager.expandSettingsPanel / expandNotificationsPanel are hidden API (EXPAND_STATUS_BAR, granted).
     * Real fix: PowOS's own quick settings page (shell/ui/notifications.tsx's row grown into the whole control center).
     */
    @SuppressLint("WrongConstant")
    fun openSystemPanel(settings: Boolean) {
        lend()
        (edge ?: shade)?.postDelayed({
            runCatching {
                HiddenApi.allow()
                statusBar.javaClass.getMethod(if (settings) "expandSettingsPanel" else "expandNotificationsPanel").invoke(statusBar)
            }.onFailure { Log.w(TAG, "can't open SystemUI's panel", it) }
        }, EXPAND_DELAY_MS)
    }

    /** PowOS's shade is down (or coming down): other gestures leave the screen alone meanwhile. */
    val isShown get() = shown

    /**
     * Brings the shade down without a pull (an edge gesture): its control center ([control]) or its notifications.
     * False when it isn't PowOS's to show now (locked, lent to SystemUI).
     */
    fun openPanel(control: Boolean): Boolean {
        val h = host ?: return false
        if (keyguard || lent || DeviceLock.locked(service)) return false
        tell("shade.panel", JSONObject().put("panel", if (control) "control" else "notifications"))
        show()
        settle(true)
        return true
    }

    /** Shuts PowOS's shade if it's down (a swipe up from the bottom edge): true if it was. */
    fun closeIfOpen(): Boolean {
        if (!shown) return false
        settle(false)
        return true
    }

    /**
     * Home's page says a pull down on it is the shade's now (shade.homePull: home's first pages showing, nothing open
     * over them, not editing): a finger down anywhere on home is followed and taken once it's dragged down - the same
     * window, pull and blur as from the status bar over an app. Home has no notification panel of its own.
     */
    var homePull = false
    /** Home's claim-free regions (spec G-R): a drag starting in one is home's own - its dock, column or list scrolls. */
    var homePullExcluded: List<android.graphics.Rect> = emptyList()

    /**
     * Home's page took the finger under way itself (shade.homeClaim): its drag is sideways - a scroller's (the recent
     * apps, a widget's row) or the page swipe. A pull from home's body not yet started never starts for it (the user,
     * 11-23: "scrolling the recent-apps bar on home SOMETIMES activates the notification screen").
     */
    fun homeClaim() {
        if (pulling.following && pulling.fromHome) pulling.claimed = true
    }

    /** Where a pull may start: the status bar (anywhere), or home's body (while [homePull]). */
    private enum class From { STATUS_BAR, HOME }

    /** Whether a finger down on home's body at ([x], [y]) may be the shade's pull. */
    private fun homePullable(
        x: Float,
        y: Float,
    ): Boolean {
        // Never under the PowOS AI overlay: it sits over home and drags its sheet down to close it; the shade took that
        // swipe from it (2026-10-29, `dumpsys input`: powos-gestures stealing from VoiceInteractionSession, then the
        // shade opened). The status bar still pulls the shade over it.
        if (overHome(x, y)) return false
        val home = homePull && Switcher.onHome && Switcher.homeVisible && !Switcher.open && host != null && !shown && !keyguard && !lent
        // Never inside a floating window: home is "on" under every window, and the gesture input sees all touches - a
        // scroll down in Chrome or Kate pulled the shade (the user, 2026-10-23). Any app's window, by WM's bounds (spec
        // G-W): OnePlus's own floating windows aren't in WindowFrames (the user, 2026-10-29).
        return home && !AppWindowAt.covered(service, x, y)
    }

    /** Something of PowOS's over home there that takes its own drags: a control, the AI overlay, the launcher. */
    // The launcher overlay (PullHost) too: down on it is its own (it drags the drawer shut).
    private fun overHome(x: Float, y: Float): Boolean = homeControlAt(x, y) || PetOverlay.assistShowing || PullHost.current?.shown == true

    private fun homeControlAt(x: Float, y: Float): Boolean {
        val r = homePullExcluded.firstOrNull { it.contains(x.toInt(), y.toInt()) }
        // Why a drag on home isn't the shade's, as "not pulling" over the status bar: the first thing to ask.
        if (r != null) Log.i(TAG, "not pulling: excluded (${x.toInt()},${y.toInt()}) in $r of ${homePullExcluded.size}")
        return r != null || dev.omalauncher.shell.ControllerPad.covers(x, y)
    }

    /** The status bar's height now (px, from the strip's insets): a maximised web window's bar lines up with it. */
    val barHeight: Int get() = stripHeight

    /** Web windows' title bars on screen (display px; WebWindows.publishBars): theirs, wherever they reach the strip. */
    private var windowBars: List<android.graphics.Rect> = emptyList()

    /** A maximised web window's bar under the strip: its title's right end and its controls' left (display px). */
    private var windowMerge: IntArray? = null

    /**
     * Spec G-R on the status bar (one list for the strip's touches and the shade's pull, as home's claim-free regions
     * are for home's body): what on the strip is an app's or a window's own - Android's app handles over split and
     * full-screen apps ([AppWindowAt.handles]) and, while home shows, the web windows' title bars and controls. A tap
     * there reaches them ([edgeRegion] leaves them out), a drag down from there isn't the shade's ([pullable]).
     */
    private fun barClaims(): List<android.graphics.Rect> = handles + windowClaims()

    /** The web windows' bars and controls on the strip while home shows: the strip takes these and hands them to home. */
    private fun windowClaims(): List<android.graphics.Rect> =
        if (homeShowing()) windowBars.filter { it.top < stripHeight.coerceAtLeast(1) } else emptyList()

    /** Home's page takes a touch on a web window's bar ([WebWindows] sets it with the bars; null: no home page). */
    private var barSink: ((MotionEvent) -> Unit)? = null

    /** Whose a finger down at ([x], [y]) (display px) on the strip is: [BarHits.route] over the claims as they are now. */
    private fun hitAt(
        x: Float,
        y: Float,
    ): BarHit =
        BarHits.route(
            x.toInt(),
            y.toInt(),
            BarClaims(statusChrome?.controls.orEmpty().map { it.bar() }, handles.map { it.bar() }, windowClaims().map { it.bar() }, statusChrome?.lights.orEmpty().map { it.bar() }),
        )

    private fun android.graphics.Rect.bar() = BarRect(left, top, right, bottom)

    /** The app handles as last read ([refreshHandles]): the strip's region is computed on every draw, never a binder call. */
    private var handles: List<android.graphics.Rect> = emptyList()
    private var handlesAt = 0L

    /** The app handles read again (one binder call, at most every [HANDLES_MS]): on a finger down, before it's judged. */
    private fun refreshHandles() {
        val now = android.os.SystemClock.uptimeMillis()
        if (now - handlesAt < HANDLES_MS) return
        handlesAt = now
        val h = AppWindowAt.handles(service, stripHeight.coerceAtLeast(1), (HANDLE_DP * service.resources.displayMetrics.density).toInt())
        if (h == handles) return
        handles = h
        edge?.requestLayout()
    }

    private fun homeShowing() = Switcher.onHome && Switcher.homeVisible && !Switcher.open

    /**
     * The web windows' bars now ([bars], display px) and a maximised one's merge with the status bar ([merge]: its
     * title's right end, its controls' left; null: none): the strip's touches and its layout follow (main thread).
     */
    fun windowBars(
        bars: List<android.graphics.Rect>,
        merge: IntArray?,
        sink: ((MotionEvent) -> Unit)?,
    ) {
        // The region takes the bars only with a page to hand them to: a sink coming or going redraws it too.
        val sinkCame = (sink == null) != (barSink == null)
        barSink = sink
        if (!sinkCame && bars == windowBars && merge.contentEquals(windowMerge)) return
        windowBars = bars
        windowMerge = merge
        barClaimsChanged()
    }

    /** Home came or went (Switcher), or the windows' bars moved: the strip's merge and touchable region again. */
    fun barClaimsChanged() {
        val strip = edge ?: return
        strip.post {
            val m = windowMerge?.takeIf { homeShowing() }
            statusChrome?.merge(m?.get(0), m?.get(1))
            strip.requestLayout()
        }
    }

    /**
     * The strip's touchable region (display px; it sits at the screen's top left), as [BarHits.stripTakes] says: the
     * status bar page's own controls (chrome.regions: the clock, the indicators, the FPS meter) and the web windows'
     * bars ([windowClaims]: taken and handed to home's page, [Edge.dispatchTouchEvent] - a hole there reached
     * SystemUI's StatusBar window under the strip, never home), less the app handles (SystemUI's own window above its
     * status bar: a hole reaches it). The rest is SystemUI's status bar (the shade's pull doesn't need the strip: the
     * input monitor sees every touch). Without the monitor (the class HACK) the strip takes the pull itself: the whole
     * strip, less the handles.
     */
    private fun edgeRegion(region: android.graphics.Region, width: Int, height: Int) {
        val controls = statusChrome?.controls.orEmpty()
        if (!monitored || controls.isEmpty()) region.set(0, 0, width, height) else {
            region.setEmpty()
            for (r in controls) region.op(r, android.graphics.Region.Op.UNION)
        }
        if (barSink != null) for (r in windowClaims()) region.op(r, android.graphics.Region.Op.UNION)
        for (r in handles) region.op(r, android.graphics.Region.Op.DIFFERENCE)
        // The recording light on the camera's cutout over all: a centred handle (the folded cover) left it a hole.
        for (r in statusChrome?.lights.orEmpty()) region.op(r, android.graphics.Region.Op.UNION)
    }

    /** An app handle or a web window's bar/controls on the strip at ([x], [y]): the tap or drag is theirs (spec G-R). */
    private fun claimedOnBar(
        x: Float,
        y: Float,
    ): Boolean {
        // On the strip the handles must be as they are now (a split just made).
        handlesAt = 0L
        refreshHandles()
        // The recording light outranks a handle under it (BarHits.route): its tap is the strip page's.
        if (hitAt(x, y) == BarHit.CONTROL) return false
        val r = barClaims().firstOrNull { it.contains(x.toInt(), y.toInt()) } ?: return false
        Log.i(TAG, "not pulling: claimed (${x.toInt()},${y.toInt()}) in $r")
        return true
    }

    /** Whether a finger down at ([x], [y]) (display px) may be the shade's pull, and from where. */
    private fun pullable(
        x: Float,
        y: Float,
    ): From? {
        // Never over a locked phone (the lock face reports the keyguard OCCLUDED, which [keyguard] doesn't count).
        if (DeviceLock.locked(service)) return null
        val edge = stripHeight.coerceAtLeast((24 * service.resources.displayMetrics.density).toInt())
        if (y > edge) {
            // A throttled read keeps the strip's region fresh for the next tap.
            refreshHandles()
            return if (homePullable(x, y)) From.HOME else null
        }
        // Decide at DOWN: never pilfer the first pull from a hidden immersive header.
        // Its existing reveal owns this entire gesture; a later pull with the header visible is normal.
        if (dev.omalauncher.shell.WebWindows.headerRevealOwnsTopEdge(x)) return null
        return if (!claimedOnBar(x, y) && barPullable()) From.STATUS_BAR else null
    }

    /** The status bar's pull is PowOS's shade's now (not over the lock screen, nor with SystemUI's panel lent). */
    private fun barPullable(): Boolean {
        val ok = host != null && !shown && !keyguard && !lent && statusBarShown
        // A finger down on the status bar that isn't a pull: why, as it's the first thing to ask when the shade won't come.
        if (!ok) Log.i(TAG, "not pulling: host=${host != null} shown=$shown keyguard=$keyguard lent=$lent statusBarShown=$statusBarShown")
        return ok
    }

    /**
     * The shade's pull on PowOS's gesture input (GestureMonitor): a finger down on the status bar is followed, and taken
     * once it's dragged down.
     */
    val pull =
        object : GestureConsumer {
            override fun onDown(e: MotionEvent): Boolean {
                revealFrom = null
                // A full-screen app hides the status bar: a swipe from its top edge is Android's (its transient bars);
                // followed without taking it, so PowOS's strip shows with them ([reveal]).
                if (!statusBarShown && barTop > 0 && e.rawY <= barTop && !keyguard && !DeviceLock.locked(service) &&
                    !dev.omalauncher.shell.WebWindows.headerRevealOwnsTopEdge(e.rawX)
                ) {
                    revealFrom = e.rawX to e.rawY
                    return true
                }
                val from = pullable(e.rawX, e.rawY) ?: return false
                // The status bar's right half pulls the control center, the rest the notifications - as on OnePlus's.
                // Down on home's body: the notifications, as a stock launcher's.
                val bounds = shadeWm.currentWindowMetrics.bounds
                val control = from == From.STATUS_BAR && e.rawX > bounds.width() * CONTROL_SPLIT
                pulling.fromHome = from == From.HOME
                tell("shade.panel", panelStart(control, e.rawY, bounds.height()))
                pulling.down(e)
                return true
            }

            override fun onEvent(e: MotionEvent): GestureConsumer.Verdict = revealFrom?.let { revealEvent(e, it) } ?: shadeEvent(e)

            private fun revealEvent(
                e: MotionEvent,
                from: Pair<Float, Float>,
            ): GestureConsumer.Verdict {
                if (e.actionMasked != MotionEvent.ACTION_MOVE) {
                    if (e.actionMasked == MotionEvent.ACTION_UP || e.actionMasked == MotionEvent.ACTION_CANCEL) revealFrom = null
                    return if (revealFrom == null) GestureConsumer.Verdict.DROP else GestureConsumer.Verdict.FOLLOW
                }
                val dx = e.rawX - from.first
                val dy = e.rawY - from.second
                if (StatusBarVisibility.swipeReveals(dx, dy, revealSlop)) {
                    revealFrom = null
                    reveal()
                    return GestureConsumer.Verdict.DROP
                }
                if (abs(dx) > revealSlop || dy < -revealSlop) {
                    revealFrom = null
                    return GestureConsumer.Verdict.DROP
                }
                return GestureConsumer.Verdict.FOLLOW
            }

            private fun shadeEvent(e: MotionEvent): GestureConsumer.Verdict =
                when (e.actionMasked) {
                    MotionEvent.ACTION_MOVE ->
                        when (pulling.move(e)) {
                            PullMove.STARTED -> GestureConsumer.Verdict.TAKE
                            PullMove.NOT_A_PULL -> GestureConsumer.Verdict.DROP
                            PullMove.NONE -> GestureConsumer.Verdict.FOLLOW
                        }
                    MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                        pulling.up(e)
                        GestureConsumer.Verdict.DROP
                    }
                    else -> GestureConsumer.Verdict.FOLLOW
                }
        }

    private fun flags() {
        val ownsBar = statusChrome?.ready == true && statusBarShown && !keyguard && !lent
        statusChrome?.web?.visibility = if (ownsBar) View.VISIBLE else View.INVISIBLE
        val icons = if (ownsBar) DISABLE_CLOCK or DISABLE_SYSTEM_INFO or DISABLE_NOTIFICATION_ICONS else 0
        if (keyguard || lent) disable(0, 0) else disable(DISABLE_EXPAND or icons, DISABLE2_QUICK_SETTINGS or DISABLE2_NOTIFICATION_SHADE)
    }

    /**
     * HACK: StatusBarManager.disable/disable2 are hidden API (reflected past the checks: [HiddenApi]); STATUS_BAR, the
     * permission they take, is granted. Real fix: none public - kiosk and setup flows use them the same way.
     */
    private fun disable(
        what: Int,
        what2: Int,
    ) {
        runCatching {
            HiddenApi.allow()
            statusBar.javaClass.getMethod("disable", Int::class.javaPrimitiveType).invoke(statusBar, what)
            statusBar.javaClass.getMethod("disable2", Int::class.javaPrimitiveType).invoke(statusBar, what2)
        }.onFailure { Log.w(TAG, "can't set the status bar's disable flags", it) }
    }

    /**
     * Shows the shade window (the pull started), the whole screen - but not yet touchable or focused: the pull's touches
     * are the gesture input's, and the window only takes touches once the shade has settled open and its page answered
     * ([armOpen]). A page that can't (it never loaded, it hangs) must never leave an invisible window over the screen
     * eating every touch - it did, over the lock face (2026-10-20); [watchdog] takes the window away then.
     */
    private fun show() {
        val root = shade ?: return
        if (shown) return
        shown = true
        peeking = false
        wantOpen = false
        root.visibility = View.VISIBLE
        setFlags(touchable = false, focusable = false, height = ViewGroup.LayoutParams.MATCH_PARENT)
        // A page reloading (a shell push) stays invisible (alpha 0) until it's up; the watchdog starts then.
        if (reload?.reloading != true) watchdog?.start()
    }

    /** A shell push's reload done while hidden ([OverlayReload]): never a pull onto a page still booting. */
    private var reload: OverlayReload? = null

    /** What the page was told since the window last went (by event name), for a page that reloaded meanwhile. */
    private val told = linkedMapOf<String, Any?>()

    /** Settled open while the page was still reloading: opened once it's up. */
    private var wantOpen = false

    /** How far what's behind is blurred by now; applied only while the page can be seen. */
    private var behind = 0f

    private fun blurBehind(amount: Float) {
        behind = amount
        blur.set(if (reload?.reloading == true) 0f else amount)
    }

    /**
     * "shade.panel" for a pull: which panel, and [y] where the finger went down as a fraction of the screen's height -
     * the page opens the panel around it when "open where the finger starts" is on (shell ui/align.ts anchorPull).
     */
    private fun panelStart(
        control: Boolean,
        rawY: Float,
        height: Int,
    ): JSONObject =
        JSONObject()
            .put("panel", if (control) "control" else "notifications")
            .put("y", PanelPull.startFraction(rawY, height).toDouble())

    /** To the page, kept for a reload's new page while the window shows. */
    private fun tell(
        event: String,
        data: Any?,
    ) {
        // Kept from a gesture's start (the panel is told before the window shows) until the window goes.
        told[event] = data
        host?.bridge?.emit(event, data)
    }

    /** The shade settled open: touchable and focused (Back reaches the page) once its page answers it's alive. */
    private fun armOpen() {
        if (reload?.reloading == true) {
            wantOpen = true
            return
        }
        val web = host?.web ?: return
        dev.omalauncher.shell.PageWatchdog.probeShown(web) { alive, why ->
            if (!shown) return@probeShown
            if (alive) {
                setFlags(touchable = true, focusable = true, height = ViewGroup.LayoutParams.MATCH_PARENT)
            } else {
                Log.w(TAG, "shade page isn't answering ($why): the shade goes")
                hide()
            }
        }
    }

    /** The shade settled shut: the page hides the window itself (shade.closed); should it not, the host does. */
    private fun armShut() {
        val root = shade ?: return
        root.removeCallbacks(shutGone)
        root.postDelayed(shutGone, SHUT_MAX_MS)
    }

    private val shutGone =
        Runnable {
            if (shown) {
                Log.w(TAG, "shade settled shut but its page never said closed: the window goes")
                hide()
            }
        }

    private fun setFlags(
        touchable: Boolean,
        focusable: Boolean,
        height: Int,
    ) {
        val root = shade ?: return
        shadeParams?.let {
            var f = it.flags
            f = if (touchable) f and WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE.inv() else f or WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE
            f = if (focusable) f and WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE.inv() else f or WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
            // The mode id is per physical screen: the one picked at creation (cover: 4) is no mode of the inner screen
            // (1-3) after an unfold, and as the top-most window's ask it outvoted home's 120 Hz boost - 60 Hz all over
            // (dumpsys 18:20: shade preferredDisplayMode=4 on the inner screen). Re-pick on the screen it is on now.
            val mode = dev.omalauncher.shell.HighRefresh.fastest(root.display ?: this@ShadeHost.display)
            if (f == it.flags && height == it.height && mode == it.preferredDisplayModeId) return
            it.flags = f
            it.height = height
            dev.omalauncher.shell.HighRefresh.ask(it, root.display ?: this@ShadeHost.display, mode)
            shadeWm.updateViewLayout(root, it)
        }
    }

    /** Whether the page answers, while the window is up (the shade or its banner): no answer, the window goes. */
    private var watchdog: dev.omalauncher.shell.PageWatchdog? = null

    /** The page shut it (shade.closed, the shade or its banner): the window hidden, its page kept for the next pull. */
    private fun hide() {
        val root = shade ?: return
        watchdog?.stop()
        root.removeCallbacks(shutGone)
        root.removeCallbacks(peekGone)
        if (!shown && !peeking) return
        shown = false
        peeking = false
        wantOpen = false
        told.clear()
        blurEase?.cancel()
        blurBehind(0f)
        // Mid-reload the window stays up (alpha 0) for the page to finish loading; it goes when that's done.
        if (reload?.reloading != true) root.visibility = View.GONE
        setFlags(touchable = false, focusable = false, height = ViewGroup.LayoutParams.MATCH_PARENT)
        reload?.hidden()
    }

    /**
     * A notification was posted: if it would have had SystemUI's heads-up (Notifications.peeks), the banner - the shade
     * window as a strip at the top, touchable but not focusable, and the page told ("shade.peek").
     */
    private fun peek(
        sbn: StatusBarNotification,
        ranking: Ranking,
    ) {
        val h = host ?: return
        val root = shade ?: return
        val notifications = (service.applicationContext as App).runtime.widgets.notifications
        if (!notifications.peeks(sbn, ranking)) return
        // The shade down shows it already; locked, SystemUI's own heads-up does (its flags are lifted); screen off: none.
        if (shown || keyguard || lent || !power.isInteractive) return
        val item = notifications.item(sbn)
        if (!peeking) {
            peeking = true
            root.visibility = View.VISIBLE
            // Not touchable until the page says how tall its banner is (shade.peekHeight: it drew it); never focusable.
            setFlags(touchable = false, focusable = false, height = stripHeight + (PEEK_HEIGHT_DP * service.resources.displayMetrics.density).toInt())
            watchdog?.start()
        }
        tell("shade.peek", h.bridge.notificationJson(item))
        // The page puts the banner away itself (shade.closed); should it never, the strip mustn't stay over the top.
        root.removeCallbacks(peekGone)
        root.postDelayed(peekGone, PEEK_MAX_MS)
        Log.i(TAG, "banner for ${sbn.packageName} (${sbn.notification.channelId})")
    }

    /** The banner's strip as tall as the page's banner ([px], from the window's top). */
    private fun sizePeek(px: Int) {
        if (!peeking || px <= 0 || shade == null) return
        setFlags(touchable = true, focusable = false, height = px)
    }

    /** The banner pulled down (or its Reply): the whole shade, open. */
    private fun expandPeek() {
        if (!peeking && !shown) return
        show()
        settle(true)
    }

    private val peekGone = Runnable { if (peeking) unpeek() }

    /** The banner put away without the page (the screen went off, or the page never did). */
    private fun unpeek() {
        host?.bridge?.emit("shade.peek", null)
        hide()
    }

    /**
     * What's behind the shade (the app, home) blurred as it comes down, as SystemUI's shade blurs it: the shade page
     * only tints its panel over it (shell/ui/glass.ts, html.glass-behind). Not for the banner (a strip of the window).
     */
    // The control center's material: home's text, pill and dock unreadable behind it (design: 160 dp, theme.css --shade-blur-native; the page sets it too).
    private val blur = dev.omalauncher.shell.WindowBlur({ shade }, SHADE_BLUR_DP)

    /**
     * The page reports the openness it renders (shell/ui/shade.tsx followBehind): from then on the blur is the page's,
     * on the draw that carries its frame - set here at touch time it led the panel by a frame or two, and the page's
     * own swipe shut never reached it (the blur stayed, then snapped off with the window, 2026-10-28). Until a page
     * says (an older one, mid-reload) the host drives it from its pull as before.
     */
    private var pageDriven = false

    private fun pageBehind(q: Float) {
        pageDriven = true
        blurEase?.cancel()
        if (!shown) return
        behind = q.coerceIn(0f, 1f)
        blur.setOnDraw(if (reload?.reloading == true) 0f else behind)
    }

    private fun drag(q: Double) {
        blurEase?.cancel()
        if (shown && !pageDriven) blurBehind(q.toFloat())
        tell("shade.drag", JSONObject().put("q", q))
    }

    /**
     * Let go: the blur eases to its end as the page's panel does (shell.css [data-q]: --q over 280 ms, this curve).
     * Set at once, a shut (a pull let go short, an assistant's close) took the blur away while the panel was still
     * there, fading: home read straight through it (2026-10-23).
     */
    private var blurEase: android.animation.ValueAnimator? = null

    private fun easeBlur(to: Float) {
        blurEase?.cancel()
        blurEase =
            android.animation.ValueAnimator.ofFloat(behind, to).apply {
                duration = SETTLE_MS
                interpolator = android.view.animation.PathInterpolator(0.2f, 0.9f, 0.3f, 1f)
                addUpdateListener { if (shown) blurBehind(it.animatedValue as Float) }
                start()
            }
    }

    private fun settle(open: Boolean) {
        if (shown && !pageDriven) easeBlur(if (open) 1f else 0f)
        tell("shade.settle", JSONObject().put("open", open))
        if (!shown) return
        if (open) armOpen() else armShut()
    }

    private fun shadeLayout() =
        WindowManager.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.MATCH_PARENT,
            TYPE_SHADE,
            WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE or WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or
                WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN or WindowManager.LayoutParams.FLAG_HARDWARE_ACCELERATED,
            PixelFormat.TRANSLUCENT,
        ).apply {
            title = "PowOS shade"
            // The shade at the display's fastest rate while it shows (the top-most window's ask wins; with none,
            // ColorOS capped it and the home under it at 60 Hz - the user's 17:51 recording). Hidden, it asks nothing.
            dev.omalauncher.shell.HighRefresh.ask(this, this@ShadeHost.display, dev.omalauncher.shell.HighRefresh.fastest(this@ShadeHost.display))
            gravity = Gravity.TOP or Gravity.START
            fitInsetsTypes = 0
            layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS
        }

    private fun edgeLayout(height: Int) =
        WindowManager.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            height,
            TYPE_EDGE,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN or WindowManager.LayoutParams.FLAG_HARDWARE_ACCELERATED,
            PixelFormat.TRANSLUCENT,
        ).apply {
            title = "PowOS status bar"
            gravity = Gravity.TOP or Gravity.START
            fitInsetsTypes = 0
            layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS
            insetsIgnoringZOrder(this)
        }

    /**
     * The status bar probe: 1 px, transparent, untouchable, UNDER SystemUI's status bar (an app overlay), so its insets
     * are an ordinary window's - the status bar's source, hidden while the focused app hides it ([StatusBarVisibility]).
     */
    private fun addProbe() {
        val v =
            View(probeContext).apply {
                setOnApplyWindowInsetsListener { _, insets ->
                    val top = insets.getInsetsIgnoringVisibility(WindowInsets.Type.statusBars()).top
                    val visible = insets.isVisible(WindowInsets.Type.statusBars())
                    if (top != probeTop || visible != probeVisible) Log.i(TAG, "status bar probe: ${top}px visible=$visible")
                    probeTop = top
                    probeVisible = visible
                    barShownNow()
                    insets
                }
            }
        runCatching { probeWm.addView(v, probeLayout()) }
            .onSuccess { probe = v }
            .onFailure { Log.w(TAG, "no status bar probe (the strip stays over full-screen apps)", it) }
    }

    private fun probeLayout() =
        WindowManager.LayoutParams(
            1,
            1,
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE or
                WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN or WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS,
            PixelFormat.TRANSPARENT,
        ).apply {
            title = "PowOS status bar probe"
            gravity = Gravity.TOP or Gravity.START
            fitInsetsTypes = 0
            layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS
        }

    /**
     * The strip sits above SystemUI's status bar, and a window is only told of the insets of windows above it: it never
     * heard that a full-screen app hid the status bar (12-05, Jellyfin: the strip stayed over the video). SystemUI's own
     * windows ask for every inset regardless of z-order; so does the strip ([StatusBarVisibility]).
     * HACK: LayoutParams.receiveInsetsIgnoringZOrder is hidden (Android 14+), reflected past the checks. Real fix: none
     * public - a window can't otherwise follow the focused app's status bar visibility.
     */
    private fun insetsIgnoringZOrder(p: WindowManager.LayoutParams) {
        runCatching {
            HiddenApi.allow()
            WindowManager.LayoutParams::class.java.getField("receiveInsetsIgnoringZOrder").setBoolean(p, true)
        }.onFailure { Log.w(TAG, "the status bar strip can't see the status bar's visibility (it stays over full-screen apps)", it) }
    }

    /**
     * The status bar strip asks for home's mode while home's page does (HighRefresh.wanted): always on screen and over
     * home, its no-ask was the top-most PowOS window under every home swipe - ColorOS's 60 Hz for an unlisted package
     * (the 10-31 trace: home paced at 60 with cheap frames, "statusbar bar recorded").
     */
    private val followHome: (Int) -> Unit = { id ->
        val strip = edge
        val p = edgeParams
        if (strip != null && p != null && p.preferredDisplayModeId != id) {
            dev.omalauncher.shell.HighRefresh.ask(p, strip.display ?: display, id)
            runCatching { edgeWm.updateViewLayout(strip, p) }
        }
    }

    private fun edgeTouchable() = (!monitored || statusChrome?.ready == true) && statusBarShown && !keyguard && !lent

    /** The strip as the state says: touchable only while it's PowOS's shade to pull and the status bar shows. */
    private fun edgeLayoutChanged(height: Int? = null) {
        val strip = edge ?: return
        val p = edgeParams ?: return
        val touchable = edgeTouchable()
        val flags =
            if (touchable) p.flags and WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE.inv() else p.flags or WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE
        val h = height ?: p.height
        if (flags == p.flags && h == p.height) return
        p.flags = flags
        p.height = h
        edgeWm.updateViewLayout(strip, p)
    }

    @SuppressLint("DiscouragedApi", "InternalInsetResource")
    private fun statusBarHeight(): Int {
        val res = service.resources
        val id = res.getIdentifier("status_bar_height", "dimen", "android")
        return if (id != 0) res.getDimensionPixelSize(id) else (24 * res.displayMetrics.density).toInt()
    }

    /** The shade window's root: Back reaches the page (it shuts the panel), as an activity's would. */
    private inner class Root(
        context: Context,
    ) : FrameLayout(context) {
        override fun dispatchKeyEvent(event: KeyEvent): Boolean {
            if (event.keyCode == KeyEvent.KEYCODE_BACK) {
                if (event.action == KeyEvent.ACTION_UP) host?.bridge?.emit("system.back", null)
                return true
            }
            return super.dispatchKeyEvent(event)
        }
    }

    /**
     * The pull, wherever its touches come from (the monitor, or the strip as the fallback): a drag down from the top edge
     * pulls the shade, the page following the finger as the page's own drags do ([PanelPull]: its short --drop at the
     * drawer's gain, open past 15% or on a flick down; a flick up shuts it).
     */
    private inner class Pull {
        private val slop = ViewConfiguration.get(shadeContext).scaledTouchSlop
        private var x0 = 0f
        private var y0 = 0f
        private var dragging = false
        private var q = 0.0
        private var velocity: VelocityTracker? = null

        /** Started on home's body: only a swipe is a pull there - not a hold that then moves (a tile being picked up). */
        var fromHome = false

        /** Home's page took this finger itself (shade.homeClaim: sideways - a scroller, the pages): never a pull now. */
        @Volatile var claimed = false

        /** A finger is being followed (down seen, no up yet): a page's claim only counts for that one. */
        @Volatile var following = false

        /** Where home's body decides (device px): the page's SLOP, so the host and the page lock the same drag alike. */
        private val homeDecide = HomePullAxis.DECIDE_DP * shadeContext.resources.displayMetrics.density

        /** The page's --drop (shell.css .notif-panel, device px) as it last said; 0: not asked yet (15% of the height). */
        private var dropPx = 0f
        private var dropFor = 0

        /** The page's own travel, read from its CSS once per window height - one knob for the page and the pull. */
        private fun askDrop(height: Int) {
            if (dropFor == height) return
            dropFor = height
            val web = host?.web ?: return
            web.evaluateJavascript(
                "(() => { const p = document.querySelector('.notif-panel'); return p ? parseFloat(getComputedStyle(p).getPropertyValue('--drop')) * devicePixelRatio : 0; })()",
            ) { v -> v?.toFloatOrNull()?.takeIf { it > 0f }?.let { dropPx = it } }
        }

        fun down(e: MotionEvent) {
            askDrop(shade?.height?.takeIf { it > 0 } ?: service.resources.displayMetrics.heightPixels)
            x0 = e.rawX
            y0 = e.rawY
            dragging = false
            claimed = false
            following = true
            q = 0.0
            velocity?.recycle()
            velocity = VelocityTracker.obtain().also { it.addMovement(e) }
        }

        fun move(e: MotionEvent): PullMove {
            velocity?.addMovement(e)
            val dx = e.rawX - x0
            val dy = e.rawY - y0
            var result = PullMove.NONE
            if (!dragging) {
                if (fromHome && e.eventTime - e.downTime > HOME_SWIPE_MS && (dy > slop || abs(dx) > slop)) return PullMove.NOT_A_PULL
                if (fromHome) {
                    // Home's body: the page's own axis lock (HomePullAxis) - a sideways or diagonal drag (a strip
                    // scrolling, a page swipe) is never the shade's, nor one the page already claimed (homeClaim).
                    when (HomePullAxis.decide(dx, dy, homeDecide, claimed)) {
                        HomePullAxis.Verdict.UNDECIDED -> return PullMove.NONE
                        HomePullAxis.Verdict.NOT_A_PULL -> return PullMove.NOT_A_PULL
                        HomePullAxis.Verdict.PULL -> {
                            dragging = true
                            show()
                            result = PullMove.STARTED
                        }
                    }
                } else if (dy > slop && dy >= abs(dx)) {
                    dragging = true
                    show()
                    result = PullMove.STARTED
                } else if (abs(dx) > slop || dy < -slop) {
                    return PullMove.NOT_A_PULL
                }
            }
            if (dragging) {
                val height = shade?.height?.takeIf { it > 0 } ?: service.resources.displayMetrics.heightPixels
                q = (if (dropPx > 0f) PanelPull.opennessOver(dy, dropPx) else PanelPull.openness(dy, height.toFloat())).toDouble()
                drag(q)
            }
            return result
        }

        fun up(e: MotionEvent) {
            following = false
            val v = velocity
            velocity = null
            if (dragging) {
                // px/ms of the screen, in CSS px as the page's flick threshold is.
                val vy = v?.let { it.computeCurrentVelocity(1); it.yVelocity / service.resources.displayMetrics.density } ?: 0f
                settle(PanelPull.opens(vy, q, cancelled = e.actionMasked != MotionEvent.ACTION_UP))
            }
            v?.recycle()
            dragging = false
        }
    }

    /**
     * The strip over the status bar: tells the status bar's height and whether it shows (its insets). It takes the pull's
     * touches only without the input monitor (the HACK in the class comment).
     */
    private inner class Edge(
        context: Context,
    ) : FrameLayout(context) {
        init {
            // The status bar's height (it changes on folding) and whether it shows: from the insets the window gets.
            setOnApplyWindowInsetsListener { _, insets ->
                statusChrome?.insets(insets)
                val top = insets.getInsetsIgnoringVisibility(WindowInsets.Type.statusBars()).top
                // Hidden only if this window is told of a status bar at all (top > 0) and it's hidden: a window above the
                // status bar, as this one is, may be given no status bar inset, and that's not a full-screen app.
                barTop = top
                barVisible = insets.isVisible(WindowInsets.Type.statusBars())
                barShownNow()
                if (top > 0) stripHeight = top
                edgeLayoutChanged(top.takeIf { it > 0 })
                insets
            }
        }

        init {
            touchRegion()
        }

        /**
         * The strip's touches only where [edgeRegion] says: a tap on an app handle or a window's control under it
         * reaches them. HACK: ViewTreeObserver's internal-insets listener is hidden (the IME's and SystemUI's own touch
         * regions; PanelLift's keyboard hole the same way), reflected past the checks. Real fix: none public for a
         * window's touchable region (WindowManager.LayoutParams has no region).
         */
        private fun touchRegion() {
            runCatching {
                HiddenApi.allow()
                val type = Class.forName("android.view.ViewTreeObserver\$OnComputeInternalInsetsListener")
                val listener =
                    java.lang.reflect.Proxy.newProxyInstance(type.classLoader, arrayOf(type)) { proxy, method, args ->
                        when (method.name) {
                            "onComputeInternalInsets" -> {
                                val info = args!![0]
                                info.javaClass.getMethod("setTouchableInsets", Int::class.javaPrimitiveType).invoke(info, TOUCHABLE_INSETS_REGION)
                                edgeRegion(info.javaClass.getField("touchableRegion").get(info) as android.graphics.Region, width, height)
                                null
                            }
                            "equals" -> proxy === args?.getOrNull(0)
                            "hashCode" -> System.identityHashCode(proxy)
                            else -> "ShadeHost.edgeRegion"
                        }
                    }
                android.view.ViewTreeObserver::class.java.getMethod("addOnComputeInternalInsetsListener", type).invoke(viewTreeObserver, listener)
            }.onFailure { Log.w(TAG, "the status bar takes its whole strip (no touch region)", it) }
        }

        override fun onInterceptTouchEvent(e: MotionEvent): Boolean = !monitored

        /** This gesture started on a web window's bar: all of it goes to home's page ([barSink]), none to the strip's. */
        private var forwarding = false

        override fun dispatchTouchEvent(e: MotionEvent): Boolean {
            if (e.actionMasked == MotionEvent.ACTION_DOWN) forwarding = barSink != null && BarHits.forwards(hitAt(e.rawX, e.rawY))
            if (!forwarding) return super.dispatchTouchEvent(e)
            barSink?.invoke(e)
            if (e.actionMasked == MotionEvent.ACTION_UP || e.actionMasked == MotionEvent.ACTION_CANCEL) forwarding = false
            return true
        }

        @SuppressLint("ClickableViewAccessibility")
        override fun onTouchEvent(e: MotionEvent): Boolean {
            when (e.actionMasked) {
                MotionEvent.ACTION_DOWN -> pulling.down(e)
                MotionEvent.ACTION_MOVE -> pulling.move(e)
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> pulling.up(e)
            }
            return true
        }
    }

    companion object {
        private const val TAG = "PowosShade"
        private const val MODE = "shade"

        /** What's behind the open shade blurred by this much (dp, the compositor's radius) until the page says. */
        private const val SHADE_BLUR_DP = 160f

        /** The page's settle (shell.css [data-q] --q transition), ms. */
        private const val SETTLE_MS = 280L

        /** The running shade host, for the bridge (system.notifications lends SystemUI's panel through it). */
        var current: ShadeHost? = null
            private set

        // WindowManager.LayoutParams' hidden system types: above the status bar (15) and SystemUI's shade (17), and
        // between the two (16). Both take STATUS_BAR_SERVICE (DisplayPolicy.validateAddingWindowLw).
        private const val TYPE_SHADE = 2017 // TYPE_STATUS_BAR_SUB_PANEL
        private const val TYPE_EDGE = 2041 // TYPE_STATUS_BAR_ADDITIONAL

        /** Hidden in the SDK: STATUS_BAR_SERVICE (signature|recents), STATUS_BAR (signature|privileged|recents). */
        private const val PERMISSION_STATUS_BAR_SERVICE = "android.permission.STATUS_BAR_SERVICE"
        private const val PERMISSION_STATUS_BAR = "android.permission.STATUS_BAR"

        // StatusBarManager's hidden disable flags.
        private const val DISABLE_EXPAND = 0x00010000
        private const val DISABLE_NOTIFICATION_ICONS = 0x00020000
        private const val DISABLE_SYSTEM_INFO = 0x00100000
        private const val DISABLE_CLOCK = 0x00800000
        private const val DISABLE2_QUICK_SETTINGS = 1
        private const val DISABLE2_NOTIFICATION_SHADE = 1 shl 2

        // QuickStepContract's SYSUI_STATE_* bits (this phone's SystemUI: getSystemUiStateString).
        private const val SYSUI_NOTIFICATION_PANEL_EXPANDED = 1L shl 2
        private const val SYSUI_KEYGUARD_SHOWING = 1L shl 6
        private const val SYSUI_QUICK_SETTINGS_VISIBLE = 1L shl 11


        private const val LEND_TIMEOUT_MS = 5000L

        /** Lifted flags first, then the expand. */
        private const val EXPAND_DELAY_MS = 80L

        /** ViewTreeObserver.InternalInsetsInfo.TOUCHABLE_INSETS_REGION (hidden). */
        private const val TOUCHABLE_INSETS_REGION = 3

        /** The app handles are read at most this often (ms): every finger down asks. */
        private const val HANDLES_MS = 250L

        /** An app handle's width on the strip (dp): the "•••" and a finger's slack either side. */
        private const val HANDLE_DP = 72

        /** The status bar's right part (from this fraction of its width) pulls the control center, as on OnePlus's. */
        private const val CONTROL_SPLIT = 0.5f

        /** On home's body, the finger must be moving down within this of its down (ms): later is a long press's drag. */
        private const val HOME_SWIPE_MS = 250L

        /** The banner's strip below the status bar until the page says how tall its banner is ("shade.peekHeight"). */
        private const val PEEK_HEIGHT_DP = 150

        /** Settled shut, the page says closed within this (its slide up is ~300 ms): else the host hides the window. */
        private const val SHUT_MAX_MS = 1_500L

        /** Longer than the page keeps any banner (shade.tsx): past this the host takes it away itself. */
        private const val PEEK_MAX_MS = 30_000L
    }
}

/** How a move of the shade's pull went. */
private enum class PullMove {
    /** Not decided yet. */
    NONE,

    /** It's a pull: the shade came down with it. */
    STARTED,

    /** Sideways or up: not a pull. */
    NOT_A_PULL,
}

/** What the shade page reaches through the bridge (shade.closed, shade.expand, shade.peekHeight). */
interface ShadeSlot {
    /** The panel (or the heads-up banner) is shut: the window can go. */
    fun closed()

    /** The heads-up banner pulled down: the whole shade. */
    fun expand()

    /** The heads-up banner is [px] (device px) tall from the window's top: the window as tall. */
    fun peekHeight(px: Int)

    /** How strongly what's behind the shade is blurred when it's open: the radius at full openness, dp (the page's). */
    fun blur(dp: Float) {}

    /** The panel's openness as the page draws it this frame (0..1): what's behind blurred by it on that draw. */
    fun behind(q: Float) {}
}
