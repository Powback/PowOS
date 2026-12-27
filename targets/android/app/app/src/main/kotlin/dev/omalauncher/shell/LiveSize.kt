package dev.omalauncher.shell

import android.graphics.Rect
import android.os.Handler
import android.os.SystemClock
import android.view.InputWindowHandle
import android.view.WindowManager
import android.window.WindowInfosListener

/**
 * RS12: one window's sizes while its edge is dragged: the next goes to the app only once it has drawn the last (or
 * [LATE_MS] passed: an app that keeps its own size never does), the newest always, those between never. Pure, for the
 * JVM tests.
 */
internal class LivePace {
    private var asked: Pair<Int, Int>? = null
    private var askedAt = 0L
    private var next: Pair<Int, Int>? = null

    /** The drag is at [w]x[h] at [now]: the size to give the app now, or null (kept until it's ready). */
    fun want(
        w: Int,
        h: Int,
        now: Long,
    ): Pair<Int, Int>? {
        next = w to h
        return ready(now)
    }

    /** A window on the display drew a buffer of [a]x[b] (either way round): the next size, if that was the one asked. */
    fun drew(
        a: Int,
        b: Int,
        now: Long,
    ): Pair<Int, Int>? {
        val s = asked ?: return null
        if (s != (a to b) && s != (b to a)) return null
        asked = null
        return ready(now)
    }

    /** At [now]: the next size, if one waits and the app is ready for it. */
    fun ready(now: Long): Pair<Int, Int>? {
        if (asked != null && now - askedAt < LATE_MS) return null
        val s = next ?: return null
        next = null
        asked = s
        askedAt = now
        return s
    }

    companion object {
        const val LATE_MS = 300L
    }
}

/**
 * RS12 (the phone, 12-27: a Calculator edge drag asked for 15 sizes in 0.7 s and settled 1.1-1.4 s after release):
 * a drag's sizes go to the window's TASK, not its display. Every size a display takes runs WM's display-change
 * transition (DeferredDisplayUpdater: a snapshot, an animation, the next one queued behind it - ~170 ms each) and has
 * the input reader set up all its devices again; a task's bounds set by a WindowContainerTransaction - AOSP's desktop
 * windows' own live resize - do neither. The display takes the final size once, on release ([finish]).
 * Everything runs on [on] (the helper's frames thread).
 */
internal class LiveSize(
    private val on: Handler,
    private val say: (String) -> Unit,
) {
    private val paces = HashMap<Int, LivePace>()

    /** Displays whose tasks have bounds of their own, by the turn that set them last ([clearWhen] of an older turn stops). */
    private val bound = HashMap<Int, Int>()
    private var turn = 0
    private var given = 0
    private val tasks = DisplayTasks()
    private var drawn: Drawn? = null

    /** `drag <displayId> <w> <h>`: the dragged window's body is this size now. */
    fun drag(
        id: Int,
        w: Int,
        h: Int,
    ) = on.post {
        val pace = paces.getOrPut(id) { LivePace() }
        if (drawn == null) drawn = Drawn().also { d -> runCatching { d.register() }.onFailure { say("log live size: no window infos ($it)") } }
        pace.want(w, h, SystemClock.uptimeMillis())?.let { give(id, it) }
    }

    /**
     * The drag ended at [w]x[h]: its tasks get it at once, [resize] gives it to the display, and once WM has the
     * display at it the tasks follow their display again. A display never dragged is only resized.
     */
    fun finish(
        id: Int,
        w: Int,
        h: Int,
        resize: () -> Unit,
    ) {
        on.post {
            paces.remove(id)
            if (paces.isEmpty()) stopWatching()
            if (id in bound) give(id, w to h).also { say("log display $id: $given sizes to its app in the drag") }
            given = 0
        }
        resize()
        on.post { bound[id]?.let { clearWhen(id, Rect(0, 0, w, h), it, SystemClock.uptimeMillis() + CLEAR_MS) } }
    }

    /** Display [id] is gone. */
    fun forget(id: Int) =
        on.post {
            paces.remove(id)
            bound.remove(id)
            if (paces.isEmpty()) stopWatching()
        }

    private fun stopWatching() {
        drawn?.let { d -> runCatching { d.unregister() } }
        drawn = null
    }

    private fun give(
        id: Int,
        size: Pair<Int, Int>,
    ) {
        bound[id] = ++turn
        given++
        runCatching { tasks.bounds(id, Rect(0, 0, size.first, size.second)) }.onFailure { say("log display $id: live size refused: ${it.cause ?: it}") }
        // An app that never draws at it: the next size anyway.
        on.postDelayed({ paces[id]?.ready(SystemClock.uptimeMillis())?.let { give(id, it) } }, LivePace.LATE_MS + 1)
    }

    /** The tasks of display [id] follow it again once WM has it at [size] (or at [until]), unless a later drag set them. */
    private fun clearWhen(
        id: Int,
        size: Rect,
        mine: Int,
        until: Long,
    ) {
        if (bound[id] != mine) return
        val there = runCatching { tasks.displayBounds(id) }.getOrNull()
        if (there != size && SystemClock.uptimeMillis() < until) {
            on.postDelayed({ clearWhen(id, size, mine, until) }, CLEAR_STEP_MS)
            return
        }
        bound.remove(id)
        runCatching { tasks.bounds(id, Rect()) }.onFailure { say("log display $id: live size not cleared: ${it.cause ?: it}") }
    }

    /** The windows' drawn sizes as SurfaceFlinger composes them, while a drag lasts. */
    private inner class Drawn : WindowInfosListener() {
        override fun onWindowInfosChanged(
            windowHandles: Array<InputWindowHandle>,
            displayInfos: Array<DisplayInfo>,
        ) {
            val apps = windowHandles.filter { it.displayId != 0 && it.layoutParamsType in APP_WINDOWS }.map { Triple(it.displayId, it.contentSize.width, it.contentSize.height) }
            on.post { apps.forEach { (id, w, h) -> paces[id]?.drew(w, h, SystemClock.uptimeMillis())?.let { give(id, it) } } }
        }
    }

    private companion object {
        /** An activity's own windows (never its splash screen's, a transition's snapshot). */
        val APP_WINDOWS = WindowManager.LayoutParams.TYPE_BASE_APPLICATION..WindowManager.LayoutParams.TYPE_APPLICATION

        /** WM takes a display's new size ~20-100 ms after it is given; checked this often, at most this long. */
        const val CLEAR_STEP_MS = 50L
        const val CLEAR_MS = 2000L
    }
}

/** The root tasks on a window's display, and their bounds (hidden framework calls: the helper is the shell user). */
private class DisplayTasks {
    private val atm by lazy { Class.forName("android.app.ActivityTaskManager").getMethod("getService").invoke(null)!! }
    private val onDisplay by lazy { atm.javaClass.getMethod("getAllRootTaskInfosOnDisplay", Int::class.javaPrimitiveType) }
    private val change = Class.forName("android.window.WindowContainerTransaction")
    private val setBounds = change.getMethod("setBounds", Class.forName("android.window.WindowContainerToken"), Rect::class.java)
    private val organizer = Class.forName("android.window.WindowOrganizer")
    private val apply = organizer.getMethod("applyTransaction", change)

    private fun of(id: Int) = (onDisplay.invoke(atm, id) as? List<*>).orEmpty().filterNotNull()

    /** Every root task on display [id] at [r] (empty: its display's own size). */
    fun bounds(
        id: Int,
        r: Rect,
    ) {
        val t = change.getConstructor().newInstance()
        of(id).forEach { setBounds.invoke(t, it.javaClass.getField("token").get(it), r) }
        apply.invoke(organizer.getConstructor().newInstance(), t)
    }

    /** Display [id]'s size as WM has it, from its first task's configuration. */
    fun displayBounds(id: Int): Rect? {
        val task = of(id).firstOrNull() ?: return null
        val config = task.javaClass.getField("configuration").get(task)
        val window = config.javaClass.getField("windowConfiguration").get(config)
        return window.javaClass.getMethod("getMaxBounds").invoke(window) as Rect
    }
}
