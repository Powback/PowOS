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
