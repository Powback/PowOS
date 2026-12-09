package dev.omalauncher.shell

import android.app.Activity
import android.app.KeyguardManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import android.view.ViewGroup
import android.view.WindowInsets
import android.view.WindowInsetsController
import android.view.WindowManager
import dev.omalauncher.App

/**
 * The lock screen's face (docs/NATIVE-SYSTEM-UI.md, "Lock screen: PowOS is the face, SystemUI keeps the lock"):
 * when the screen goes off (and so is there as it comes on, the phone locked), PowOS's lock screen shows over Android's (an activity shown when
 * locked: [PowosLockActivity]) - the shell's lock screen (shell/ui/lock.tsx), hot-reloaded as every PowOS screen.
 * Unlocking stays Android's: swiping up asks it (requestDismissKeyguard: its PIN pad, the fingerprint), and once the
 * phone is unlocked the face goes - the keyguard's own fingerprint unlock too (USER_PRESENT): an in-display sensor is
 * listened to while the face occludes the keyguard, and the face leaves its spot untouched (FingerprintSensor). Underneath it Android's own lock screen is always there - whatever happens to the
 * face, the phone stays locked and unlockable.
 */
object LockFace {
    private var registered = false

    fun start(context: Context) {
        if (registered) return
        registered = true
        val app = context.applicationContext
        val main = Handler(Looper.getMainLooper())
        // Heard on a thread of its own, not the main one: a busy main thread (a page drawing, the emulator's software
        // GPU) held SCREEN_OFF/SCREEN_ON/USER_PRESENT back 15-45 s (emulator 12-09), so the face came late or went
        // late. Starting the face (startActivity) is fine from here; only finishing an activity is posted to main.
        val thread = android.os.HandlerThread("PowosLockFace").apply { start() }
        app.registerReceiver(
            object : BroadcastReceiver() {
                override fun onReceive(
                    c: Context,
                    intent: Intent,
                ) {
                    UnlockLog.mark("broadcast ${intent.action?.substringAfterLast('.')}")
                    when (intent.action) {
                        // Up as the screen goes off, so it's there the moment the screen comes on - started on screen-on,
                        // Android's own lock screen showed first, the face a moment later: two lock screens. Not locked
                        // by the time the screen is back on (a lock delay): the face goes by itself (onResume).
                        Intent.ACTION_SCREEN_OFF -> show(app)
                        // Still the fallback (the face was closed meanwhile, or the off broadcast came late).
                        Intent.ACTION_SCREEN_ON ->
                            if (app.getSystemService(KeyguardManager::class.java).isKeyguardLocked) {
                                show(app)
                            } else {
                                main.post { PowosLockActivity.current?.finish() }
                            }
                        // Unlocked (by the face's handoff, the fingerprint, anything): the face goes.
                        Intent.ACTION_USER_PRESENT -> {
                            main.post { PowosLockActivity.current?.finish() }
                            shown(app)
                        }
                    }
                }
            },
            IntentFilter().apply {
                addAction(Intent.ACTION_SCREEN_OFF)
                addAction(Intent.ACTION_SCREEN_ON)
                addAction(Intent.ACTION_USER_PRESENT)
            },
            null,
            Handler(thread.looper),
        )
    }

    private fun show(app: Context) {
        // Up and in front (or only paused by the screen going off): nothing to do. Alive but covered - stopped with the
        // screen on (an `am start` home, a PIN bouncer's dismiss that went nowhere, a fold's relaunch above it) - it's
        // started again: singleTask brings its own task back in front. Returning on "alive" alone left the face behind
        // home under the keyguard for good (lock-fingerprint 12-03 19:11 FAIL: HomeShell resumed, keyguard showing).
        PowosLockActivity.current?.let { if (!covered(app, it)) return else UnlockLog.mark("face covered; brought back in front") }
        app.startActivity(face(app))
        // Without root a screen-off start is a background activity start: Android allows it only while a PowOS overlay
        // window shows (BAL_ALLOW_NON_APP_VISIBLE_WINDOW), else refuses it silently (razr 11-08: BAL_BLOCK, result 102).
        // Not up a moment later: the same face as a full-screen intent, which Android launches over its lock screen.
        if (!andro.marchy.RootMode.enabled()) Handler(Looper.getMainLooper()).postDelayed({ fullScreen(app) }, FSI_AFTER_MS)
    }

    private fun face(app: Context) =
        Intent(app, PowosLockActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_NO_ANIMATION)

    /**
     * The face through a full-screen-intent notification (silent, on its own channel), only when Android lets PowOS use
     * full-screen intents (Android 14+: Settings > Apps > special access; without it the notification would be a
     * heads-up banner on every screen-off, so nothing is posted). Gone as the face shows ([shown]).
     */
    private fun fullScreen(app: Context) {
        PowosLockActivity.current?.let { if (!covered(app, it)) return }
        // Unlocked meanwhile (screen back on before the lock): no face to show.
        val on = app.getSystemService(android.os.PowerManager::class.java).isInteractive
        if (on && !app.getSystemService(KeyguardManager::class.java).isKeyguardLocked) return
        val nm = app.getSystemService(NotificationManager::class.java)
        if (Build.VERSION.SDK_INT >= 34 && !nm.canUseFullScreenIntent()) {
            UnlockLog.mark("face start refused; full-screen intents not allowed for PowOS")
            return
        }
        nm.createNotificationChannel(
            NotificationChannel(FSI_CHANNEL, "Lock screen", NotificationManager.IMPORTANCE_HIGH).apply {
                setSound(null, null)
                enableVibration(false)
                setShowBadge(false)
            },
        )
        val pi = PendingIntent.getActivity(app, 0, face(app), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val n =
            Notification.Builder(app, FSI_CHANNEL)
                .setSmallIcon(android.R.drawable.ic_lock_lock)
                .setContentTitle("PowOS")
                .setCategory(Notification.CATEGORY_SYSTEM)
                .setVisibility(Notification.VISIBILITY_SECRET)
                .setOngoing(true)
                .setFullScreenIntent(pi, true)
                .build()
        UnlockLog.mark("face start refused; full-screen intent")
        nm.notify(FSI_ID, n)
    }

    /**
     * Whether something is over the live face: its own word ([PowosLockActivity.covered]: paused or stopped with the
     * screen on) or the system's - PowOS's top task isn't the face's (home over it). The system's is needed: on a
     * starved main thread (emulator 12-09, "Activity pause timeout") the face's onPause/onStop come after the screen
     * has gone off, so the face never learned home covered it and the next screen-on left home in front of the
     * keyguard (lock-fingerprint 20261209-093922-4287: no "face covered", HomeShell resumed).
     */
    private fun covered(app: Context, face: PowosLockActivity): Boolean {
        @Suppress("DEPRECATION") // still returns the caller's own tasks (home is one of them), top first
        val top = runCatching { app.getSystemService(android.app.ActivityManager::class.java).getRunningTasks(1).firstOrNull()?.taskId }.getOrNull()
        return isCovered(face.covered, face.taskId, top)
    }

    /** [covered]'s decision: the face's own flag, or a known top task that isn't the face's. Unknown top: the flag alone. */
    internal fun isCovered(
        flag: Boolean,
        faceTask: Int,
        topTask: Int?,
    ) = flag || (topTask != null && topTask != faceTask)

    /** The face is up: its full-screen notification (if one was posted) has done its job. */
    internal fun shown(context: Context) {
        runCatching { context.getSystemService(NotificationManager::class.java).cancel(FSI_ID) }
    }

    private const val FSI_AFTER_MS = 400L
    private const val FSI_CHANNEL = "powos-lock-face"
    private const val FSI_ID = 0x10c4

    /** The lock screen's page, kept warm (as the assistant's, AssistWeb): the face is there as the screen comes on. */
    private var host: ShellHost? = null

    internal fun host(context: Context): ShellHost =
        host ?: run {
            val app = context.applicationContext as App
            ShellHost(app, null, app.runtime, "lock").also { host = it }
        }
}

/** The face itself: shown over Android's lock screen, never instead of it. */
class PowosLockActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        current = this
        LockFace.shown(this)
        setShowWhenLocked(true)
        // The face has already slid away under the finger by the time it goes (lock.tsx): no window animation after it.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) overrideActivityTransition(OVERRIDE_TRANSITION_CLOSE, 0, 0)
        window.setDecorFitsSystemWindows(false)
        window.addFlags(WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS)
        val h = LockFace.host(this)
        (h.web.parent as? ViewGroup)?.removeView(h.web)
        h.bridge.lock =
            object : LockSlot {
                override val shortcuts = LockShortcuts(this@PowosLockActivity) { e, v -> h.bridge.emit(e, v) }

                override fun unlock() = unlockThen {}

                override fun unlockThen(then: () -> Unit) {
                    UnlockLog.mark("dismiss requested")
                    UnlockLog.awaitHome = true
                    getSystemService(KeyguardManager::class.java).requestDismissKeyguard(
                        this@PowosLockActivity,
                        object : KeyguardManager.KeyguardDismissCallback() {
                            override fun onDismissSucceeded() {
                                UnlockLog.mark("keyguard dismissed (face finishing)")
                                runCatching(then).onFailure { Log.w("PowosLock", "after the unlock", it) }
                                finish()
                            }

                            override fun onDismissCancelled() = UnlockLog.mark("dismiss cancelled")

                            override fun onDismissError() = UnlockLog.mark("dismiss error")
                        },
                    )
                }
            }
        h.bridge.emit("lock.shown", null)
        glance = LockGlance.Watch(this) { h.bridge.emit("lock.glance", it) }
        setContentView(h.web)
        // An in-display fingerprint sensor: the face takes no touch on it (the spot lock.tsx draws there) - a finger on
        // it is the keyguard's, which listens while the face occludes it and dismisses itself; then the face goes
        // (USER_PRESENT above). FingerprintSensor.kt.
        FingerprintSensor.read(this).takeIf { it.enrolled }?.spot?.let { FingerprintSensor.touchHole(window, it) }
        // A face whose page doesn't answer (it never loaded, it hangs) can't be swiped away - the phone can't be
        // unlocked through it (2026-10-20). But while it covers a locked keyguard a slow page is no reason to go (that
        // drops the user to Android's own lock screen for nothing: emulator 12-09, a starved main thread's late answer
        // closed the face): the page is reloaded instead, and only one hung for good (PageWatchdog.decide) - or an
        // unlocked phone's - lets the face go, Android's own lock screen under it, locked as before.
        watchdog =
            PageWatchdog(
                h.web,
                "PowOS lock face",
                skip = { !getSystemService(android.os.PowerManager::class.java).isInteractive },
                mustStay = { getSystemService(KeyguardManager::class.java).isKeyguardLocked },
                recover = { h.web.reload() },
            ) { finish() }
        // Over the wallpaper, as home: the face lifted away shows what home stands on, not a blank window.
        window.setBackgroundDrawable(ColorDrawable(Color.TRANSPARENT))
        window.addFlags(WindowManager.LayoutParams.FLAG_SHOW_WALLPAPER)
        // The bar under the face is the face's own: transparent, no contrast scrim. The scrim the system draws behind
        // a nav bar that shows (a swipe from the edge, a keyguard handing over) was the undimmed wallpaper's strip at
        // the bottom of the lock screen (2026-10-28 "a brown bar at the bottom").
        window.navigationBarColor = Color.TRANSPARENT
        window.statusBarColor = Color.TRANSPARENT
        window.isNavigationBarContrastEnforced = false
        window.isStatusBarContrastEnforced = false
        // No navigation handle: on a lock screen it goes nowhere (home is behind the lock), and the swipe up is the
        // face's. A swipe from the edge brings it back for a moment, as over a full-screen app.
        window.insetsController?.apply {
            hide(WindowInsets.Type.navigationBars())
            systemBarsBehavior = WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        }
    }

    override fun finish() {
        super.finish()
        // Before Android 14 (from it on, onCreate's says so once).
        @Suppress("DEPRECATION")
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE) overridePendingTransition(0, 0)
    }

    // Not locked with the screen on (the lock never followed the screen-off, or it was unlocked meanwhile): it goes.
    // Screen off, it stays: the lock may come a moment after the face.
    override fun onResume() {
        super.onResume()
        covered = false
        val on = getSystemService(android.os.PowerManager::class.java).isInteractive
        UnlockLog.mark("face resumed (screen ${if (on) "on" else "off"})")
        if (on && !getSystemService(KeyguardManager::class.java).isKeyguardLocked) {
            finish()
            return
        }
        // Up since the screen went off: the page's clock and notifications brought up to now.
        LockFace.host(this).bridge.emit("lock.shown", null)
        watchdog?.start()
        // The charging line follows the charger while the face is up (plugged in, unplugged, level, time until full).
        lastBattery = null
        @Suppress("DEPRECATION")
        registerReceiver(battery, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
        // The glance under the clock (LockGlance): now, and on an alarm or calendar change and the weather's 30 minutes.
        glance?.start()
    }

    /**
     * Something went over the face while the screen was on (paused or stopped while interactive); cleared only when
     * it's resumed again. A pause or stop with the screen off never clears it: on a busy main thread the stop for
     * home's cover arrives after the screen went off (emulator 12-09) and cleared it there. LockFace.show starts the
     * face again when covered (LockFace.covered also asks the system).
     */
    @Volatile var covered = false
        private set

    private fun coveredIfInteractive() {
        if (getSystemService(android.os.PowerManager::class.java).isInteractive) covered = true
    }

    override fun onStop() {
        coveredIfInteractive()
        super.onStop()
    }

    override fun onPause() {
        coveredIfInteractive()
        watchdog?.stop()
        glance?.stop()
        runCatching { unregisterReceiver(battery) }
        super.onPause()
    }

    /** The last battery sent ("battery.changed"): the broadcast repeats on every voltage step, the page hears changes. */
    private var lastBattery: String? = null
    private val battery =
        object : BroadcastReceiver() {
            override fun onReceive(c: Context, intent: Intent) {
                val json = dev.omalauncher.system.Charging.from(c, intent).json().toString()
                if (json == lastBattery) return
                lastBattery = json
                LockFace.host(this@PowosLockActivity).bridge.emit("battery.changed", json)
            }
        }

    private var watchdog: PageWatchdog? = null

    private var glance: LockGlance.Watch? = null

    // Back on a lock screen goes nowhere: the face stays until the phone is unlocked.
    @Deprecated("Back does nothing on a lock screen", ReplaceWith(""))
    override fun onBackPressed() {}

    override fun onDestroy() {
        UnlockLog.mark("face gone")
        if (current === this) current = null
        val h = LockFace.host(this)
        (h.web.parent as? ViewGroup)?.removeView(h.web)
        h.bridge.lock?.shortcuts?.close()
        h.bridge.lock = null
        super.onDestroy()
    }

    companion object {
        /** Set and cleared on the main thread, read from LockFace's receiver thread too. */
        @Volatile var current: PowosLockActivity? = null
    }
}

/**
 * Every step from the lock face to home, under one logcat tag with the phone's uptime (ms) and the time since the
 * screen came on: `adb logcat -d -s PowosUnlock`. Native: broadcast SCREEN_ON/USER_PRESENT, face resumed, dismiss
 * requested, keyguard dismissed, face gone, home resumed, home first frame; the page's (lock.tsx, through lock.mark):
 * ready, swipe start, swipe commit/fell back.
 */
object UnlockLog {
    private var screenOn = 0L

    /** A dismiss was asked: home's next resume and first frame are the unlock's last steps. */
    @Volatile var awaitHome = false

    fun mark(step: String) {
        val now = SystemClock.uptimeMillis()
        if (step == "broadcast SCREEN_ON") screenOn = now
        Log.i("PowosUnlock", "$step t=$now${if (screenOn > 0) " +${now - screenOn}ms since screen on" else ""}")
    }

    /** Home resumed (ShellActivity): after an unlock, when it is resumed and when its page has drawn its next frame. */
    fun homeResumed(web: android.webkit.WebView) {
        if (!awaitHome) return
        awaitHome = false
        mark("home resumed")
        web.postVisualStateCallback(
            0,
            object : android.webkit.WebView.VisualStateCallback() {
                override fun onComplete(requestId: Long) = mark("home first frame")
            },
        )
    }
}

/** What the lock screen's page reaches (lock.unlock). */
interface LockSlot {
    fun unlock()

    /** Asks for the unlock (PIN pad, fingerprint), then runs [then] once it's done - a media card's app, its output picker. */
    fun unlockThen(then: () -> Unit)

    /** The face's corner shortcuts (LockShortcuts): the camera over the lock, the torch. */
    val shortcuts: LockShortcuts
}
