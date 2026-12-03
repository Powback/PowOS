package dev.omalauncher.shell

/**
 * TT1: a body touch keeps its real timing on its way to an Android window's app (12-03 emulator: a quick tap's DOWN
 * reached the app at 04:44:08.078 and its UP at 04:44:10.901 - injected with "now" as their times, the app saw a
 * 2.8 s long press and never asked for the keyboard). The page sends each touch's own time (epoch ms:
 * performance.timeOrigin + event.timeStamp); the host puts it on uptimeMillis' clock and the helper injects the
 * MotionEvent with it as eventTime (downTime = the DOWN's), instead of the time the line happened to be read.
 */
internal object TouchTime {
    /** Older than this (or from the future), a page time is not trusted: "now" instead (InputDispatcher drops >10 s). */
    const val MAX_AGE_MS = 5_000L

    /** The page's [epochMs] on the uptime clock, given the two clocks' [nowUptime] / [nowEpoch]; [nowUptime] if absent. */
    fun uptimeOf(
        epochMs: Double,
        nowUptime: Long,
        nowEpoch: Long,
    ): Long {
        if (epochMs.isNaN() || epochMs <= 0.0) return nowUptime
        val age = nowEpoch - epochMs.toLong()
        if (age < -50 || age > MAX_AGE_MS) return nowUptime
        return nowUptime - age.coerceAtLeast(0)
    }

    /** Never before the gesture's down nor the gesture's previous event (a clock step between two touches). */
    fun ordered(
        at: Long,
        downAt: Long,
        last: Long,
    ) = maxOf(at, downAt, last)

    /** One touch line's fields; [fingers] are "<id>,<x>,<y>" (device px on that display). */
    class Parsed(val displayId: Int, val action: Int, val downTime: Long, val eventTime: Long, val fingers: List<String>)

    /** [pointers] (id, x, y) as [Parsed.fingers]. */
    fun fingers(pointers: List<Triple<Int, Float, Float>>) = pointers.map { (id, x, y) -> "$id,$x,$y" }

    /** The helper's line: "touch <displayId> <action> <downTime> @<eventTime> <id>,<x>,<y> ...". */
    fun line(t: Parsed) = "touch ${t.displayId} ${t.action} ${t.downTime} @${t.eventTime} " + t.fingers.joinToString(" ")

    /** [line]'s words back ([now] when a line has no @eventTime; the older "... <x> <y>" is finger 0 alone). */
    fun parse(
        a: List<String>,
        now: Long,
    ): Parsed {
        val at = a.getOrNull(4)?.takeIf { it.startsWith("@") }
        val rest = a.drop(if (at != null) 5 else 4)
        val fingers = if (rest.size == 2 && ',' !in rest[0]) listOf("0,${rest[0]},${rest[1]}") else rest
        return Parsed(a[1].toInt(), a[2].toInt(), a[3].toLong(), at?.drop(1)?.toLongOrNull() ?: now, fingers)
    }
}

/**
 * FF1: a tap on an Android window's body moves the phone's top focus to its display BEFORE its DOWN is injected (12-03
 * emulator, after TT1: the test chat's first tap logged "touch ACTION_DOWN ... windowFocus false", then "focus true
 * windowFocus false imeActive false" - the injected DOWN itself moved focus, asynchronously, so the field the tap focused
 * asked for the keyboard while its window had no window focus and the request was dropped: no keyboard on the first
 * tap). The host sends [line] ahead of the DOWN on the same input thread; the helper moves the window's task to the
 * front (setFocusedRootTask) when its display isn't the focused one and [await]s the move, bounded by [BOUND_MS], so
 * the app has window focus when its DOWN and UP arrive. Only the helper's thread waits, never the page.
 */
internal object FocusFirst {
    /** The most a DOWN waits for its display's focus: a tap is never held longer (then it goes as before). */
    const val BOUND_MS = 150L

    /** After the focused display moved: InputDispatcher hears the new focused window with SurfaceFlinger's next input
     *  windows update (~a frame or two), so the app's focus event is queued ahead of the DOWN. */
    const val SETTLE_MS = 34L

    /** Polling step while the move is pending. */
    const val STEP_MS = 4L

    /** The helper's line: "focus <displayId> <taskId>" (taskId -1: the display's top task). */
    fun line(
        displayId: Int,
        taskId: Int,
    ) = "focus $displayId $taskId"

    /**
     * Waits until [focused], then [SETTLE_MS] more, all within [bound] ms of the start. The ms waited, or -1 when the
     * focus didn't move within [bound] (the DOWN goes anyway).
     */
    fun await(
        focused: () -> Boolean,
        now: () -> Long,
        sleep: (Long) -> Unit,
        bound: Long = BOUND_MS,
        settle: Long = SETTLE_MS,
    ): Long {
        val t0 = now()
        while (!focused()) {
            if (now() - t0 >= bound) return -1
            sleep(STEP_MS)
        }
        val left = bound - (now() - t0)
        if (left > 0) sleep(minOf(settle, left))
        return now() - t0
    }
}
