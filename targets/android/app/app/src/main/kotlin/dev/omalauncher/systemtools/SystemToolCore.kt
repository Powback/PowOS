package dev.omalauncher.systemtools

import org.json.JSONArray
import org.json.JSONObject

/**
 * The phone's own jobs as App API "system" actions (docs/VOICE.md "Native tools: better than Siri"), the part with no
 * Android in it so the unit tests run on the JVM: argument parsing, the timers' and stopwatch's state, free/busy, and
 * the spoken line each action answers with. [SystemTools] runs them on the device; tools/app-api/examples/
 * system.appcap.json declares the same names with their JSON schemas for every other brain (test-system-tools.sh
 * keeps the two lists equal).
 *
 * Every answer is {ok, say, data?, undo?} - `say` is the one line a voice reads back; `undo` is the call that reverts
 * it (an action + args) where there is one. A destructive action ([CONFIRM]) answers {needs_confirm, say} until it is
 * called again with confirm:true.
 */
object SystemToolCore {
    /** Destructive: they only run with confirm:true (the appcap spec marks them `spend`, confirm required). */
    val CONFIRM = setOf("alarm_delete", "event_cancel", "lock")

    /** Every action [SystemTools] runs, in the spec's order (system.appcap.json has exactly these). */
    val ACTIONS =
        listOf(
            "alarm_set", "alarm_list", "alarm_change", "alarm_delete", "alarm_skip_next",
            "timer_start", "timer_list", "timer_add", "timer_pause", "timer_resume", "timer_cancel", "stopwatch",
            "event_create", "event_move", "event_cancel", "events_next", "free_at", "reminder_set", "reminder_cancel",
            "wifi", "bluetooth", "dnd", "focus", "flashlight", "volume", "ringer", "brightness", "rotation",
            "battery", "screenshot", "screen_record", "lock", "find_my",
        )

    fun ok(
        say: String,
        data: Any? = null,
        undo: JSONObject? = null,
    ): JSONObject =
        JSONObject().put("ok", true).put("say", say).apply {
            if (data != null) put("data", data)
            if (undo != null) put("undo", undo)
        }

    fun fail(say: String): JSONObject = JSONObject().put("ok", false).put("say", say)

    fun undo(
        action: String,
        args: JSONObject,
    ): JSONObject = JSONObject().put("action", action).put("args", args)

    private val NUMBER_WORDS = listOf("zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve")

    /** Clock words that are a time on their own (minutes after midnight). */
    private val SPECIAL = mapOf("noon" to 720, "midday" to 720, "midnight" to 0)

    /** "<n> past|to <hour>": "quarter to eight", "half past 5", "ten past six", "twenty to noon". */
    private val PHRASE = Regex("(quarter|half|\\d{1,2}|[a-z]+)(?: minutes?)? (past|after|to|before) (\\w+)")

    private val PART = mapOf("quarter" to 15, "half" to 30, "twenty" to 20)

    /** "8", "eight", "noon" -> 8 / 8 / 12; null when it's none. */
    private fun hourWord(w: String): Int? = w.toIntOrNull() ?: NUMBER_WORDS.indexOf(w).takeIf { it >= 0 } ?: SPECIAL[w]?.div(60)

    /** Spoken clock words -> minutes after midnight: "quarter to eight" 465, "noon", "eight" (bench 12-01: the brain
     *  passes the user's words through). null: not spoken words. */
    private fun spoken(d: String): Int? = SPECIAL[d] ?: NUMBER_WORDS.indexOf(d).takeIf { it >= 0 }?.times(60) ?: phrase(d)

    private fun phrase(d: String): Int? {
        val (n, dir, hour) = PHRASE.matchEntire(d)?.destructured ?: return null
        val off = PART[n] ?: hourWord(n) ?: return null
        val h = hourWord(hour) ?: return null
        return if (dir == "to" || dir == "before") (h * 60 - off + 1440) % 1440 else h * 60 + off
    }

    /** "7:30" / "730" / "7" -> (7, 30) / (7, 30) / (7, 0); null when it isn't digits. */
    private fun digits(d: String): Pair<Int, Int>? {
        val parts = if (':' in d) d.split(':') else if (d.length > 2) listOf(d.dropLast(2), d.takeLast(2)) else listOf(d, "0")
        val h = parts.getOrNull(0)?.toIntOrNull() ?: return null
        val m = parts.getOrNull(1)?.toIntOrNull() ?: return null
        return h to m
    }

    /** "07:30", "7:30", "730", "7", "7 pm", "quarter to eight", "noon" -> minutes after midnight; null when it isn't a time of day. */
    fun minutes(s: String): Int? {
        val t = s.trim().lowercase().replace(Regex("\\s+"), " ").replace(Regex("\\b([ap])\\.?m\\.?$"), "$1m")
        val half = listOf("am", "pm").firstOrNull { t.endsWith(it) }.orEmpty()
        val d = t.removeSuffix(half).trim().removeSuffix("o'clock").removeSuffix("oclock").trim()
        val (h, m) = spoken(d)?.let { it / 60 to it % 60 } ?: digits(d) ?: return null
        val hour = if (half == "pm" && h < 12) h + 12 else if (half == "am" && h == 12) 0 else h
        return (hour * 60 + m).takeIf { hour in 0..23 && m in 0..59 }
    }

    fun clock(min: Int): String = "%d:%02d".format(min / 60, min % 60)

    private val WEEKDAYS = listOf("sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday")

    /**
     * A spoken day + time, "friday 09:00", "tomorrow at 3pm", "today 15:00", "monday 9" -> the local date-time (a
     * weekday = its next one, today included); null when it isn't one. The voice brain names days better than it
     * adds them to a date (tools/voice/bench, 12-01: Saturday passed as Friday's date).
     */
    fun dayTime(
        s: String,
        today: java.time.LocalDate,
    ): java.time.LocalDateTime? {
        val w = s.trim().lowercase().replace(Regex("\\s+at\\s+|,\\s*"), " ").split(Regex("\\s+"), limit = 2)
        if (w.size != 2) return null
        val d = w[0].removeSuffix("s")
        val date = when (d) {
            "today", "tonight", "morning", "afternoon", "evening", "night" -> today
            "tomorrow" -> today.plusDays(1)
            else -> WEEKDAYS.indexOfFirst { it == d || (d.length >= 3 && it.startsWith(d)) }.takeIf { it >= 0 }?.let { target ->
                today.plusDays(((target - today.dayOfWeek.value % 7 + 7) % 7).toLong())
            }
        } ?: return null
        val m = minutes(w[1]) ?: return null
        return date.atTime(m / 60, m % 60)
    }

    private val DAY_NAMES = listOf("Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday")

    /** Repeat days 0 = Sunday .. 6 = Saturday (the automations' convention), sorted, out-of-range dropped. */
    fun days(a: JSONArray?): List<Int> = (0 until (a?.length() ?: 0)).mapNotNull { a!!.optInt(it, -1).takeIf { d -> d in 0..6 } }.distinct().sorted()

    fun daysWords(days: List<Int>): String =
        when {
            days.isEmpty() -> "once"
            days.size == 7 -> "every day"
            days == listOf(1, 2, 3, 4, 5) -> "on weekdays"
            days == listOf(0, 6) -> "on weekends"
            else -> "on " + days.joinToString(", ") { DAY_NAMES[it] }
        }

    fun alarmSay(
        min: Int,
        days: List<Int>,
        label: String,
    ): String = "Alarm set for ${clock(min)} ${daysWords(days)}" + (if (label.isBlank()) "" else ", $label")

    /** A length in words: "1 hour 5 minutes", "45 seconds". */
    fun span(totalS: Long): String {
        val h = totalS / 3600
        val m = (totalS % 3600) / 60
        val s = totalS % 60
        val parts = listOfNotNull(unit(h, "hour"), unit(m, "minute"), unit(s, "second"))
        return parts.joinToString(" ").ifEmpty { "0 seconds" }
    }

    private fun unit(
        n: Long,
        word: String,
    ): String? = if (n <= 0) null else "$n $word${if (n == 1L) "" else "s"}"

    // --- timers: several at once, each named; the state is the app's (prefs JSON), the ring an exact alarm.

    /** One timer: [endsAt] while running, [leftMs] while paused. */
    data class Timer(val name: String, val lengthMs: Long, val endsAt: Long?, val leftMs: Long) {
        fun left(now: Long): Long = if (endsAt != null) (endsAt - now).coerceAtLeast(0) else leftMs

        fun json(now: Long): JSONObject =
            JSONObject().put("name", name).put("length_s", lengthMs / 1000).put("left_s", left(now) / 1000).put("paused", endsAt == null)

        companion object {
            fun of(j: JSONObject) =
                Timer(j.getString("name"), j.getLong("lengthMs"), if (j.has("endsAt")) j.getLong("endsAt") else null, j.optLong("leftMs"))
        }

        fun store(): JSONObject = JSONObject().put("name", name).put("lengthMs", lengthMs).put("leftMs", leftMs).apply { if (endsAt != null) put("endsAt", endsAt) }
    }

    /** The timers' state; pure: every change returns the new list and what to say. */
    class Timers(val list: List<Timer>) {
        fun find(name: String): Timer? = if (name.isBlank()) list.singleOrNull() ?: list.minByOrNull { it.endsAt ?: Long.MAX_VALUE } else list.firstOrNull { it.name.equals(name, true) }

        /** A free name: the asked one, else "timer", "timer 2", ... */
        fun name(asked: String): String {
            val base = asked.ifBlank { "timer" }
            if (list.none { it.name.equals(base, true) }) return base
            return generateSequence(2) { it + 1 }.map { "$base $it" }.first { n -> list.none { it.name.equals(n, true) } }
        }

        fun start(asked: String, seconds: Long, now: Long): Pair<Timers, Timer> {
            val t = Timer(name(asked), seconds * 1000, now + seconds * 1000, seconds * 1000)
            return Timers(list + t) to t
        }

        fun replace(old: Timer, new: Timer?): Timers = Timers(list.mapNotNull { if (it === old) new else it })

        fun add(t: Timer, seconds: Long, now: Long): Timer =
            if (t.endsAt != null) t.copy(endsAt = t.endsAt + seconds * 1000, lengthMs = t.lengthMs + seconds * 1000)
            else t.copy(leftMs = t.left(now) + seconds * 1000, lengthMs = t.lengthMs + seconds * 1000)

        fun pause(t: Timer, now: Long): Timer = t.copy(endsAt = null, leftMs = t.left(now))

        fun resume(t: Timer, now: Long): Timer = if (t.endsAt != null) t else t.copy(endsAt = now + t.leftMs)

        fun json(now: Long): JSONArray = JSONArray(list.map { it.json(now) })

        fun store(): JSONArray = JSONArray(list.map { it.store() })

        companion object {
            fun of(a: JSONArray): Timers = Timers((0 until a.length()).map { Timer.of(a.getJSONObject(it)) })
        }
    }

    // --- stopwatch: one, start/stop/lap/reset/read

    data class Stopwatch(val startedAt: Long?, val heldMs: Long, val laps: List<Long>) {
        fun elapsed(now: Long): Long = heldMs + (startedAt?.let { now - it } ?: 0)

        fun op(op: String, now: Long): Stopwatch =
            when (op) {
                "start" -> if (startedAt != null) this else copy(startedAt = now)
                "stop" -> copy(startedAt = null, heldMs = elapsed(now))
                "lap" -> copy(laps = laps + elapsed(now))
                "reset" -> Stopwatch(null, 0, emptyList())
                else -> this
            }

        fun say(op: String, now: Long): String {
            val t = span(elapsed(now) / 1000)
            return when (op) {
                "start" -> "Stopwatch running"
                "stop" -> "Stopwatch stopped at $t"
                "lap" -> "Lap ${laps.size}: $t"
                "reset" -> "Stopwatch reset"
                else -> if (startedAt != null) "$t and counting" else "Stopwatch at $t"
            }
        }

        fun json(now: Long): JSONObject =
            JSONObject().put("running", startedAt != null).put("elapsed_ms", elapsed(now)).put("laps_ms", JSONArray(laps))

        fun store(): JSONObject = JSONObject().put("heldMs", heldMs).put("laps", JSONArray(laps)).apply { if (startedAt != null) put("startedAt", startedAt) }

        companion object {
            fun of(j: JSONObject?): Stopwatch {
                if (j == null) return Stopwatch(null, 0, emptyList())
                val l = j.optJSONArray("laps") ?: JSONArray()
                return Stopwatch(if (j.has("startedAt")) j.getLong("startedAt") else null, j.optLong("heldMs"), (0 until l.length()).map { l.getLong(it) })
            }
        }
    }

    // --- calendar: am I free?

    data class Busy(val title: String, val start: Long, val end: Long, val id: Long = 0)

    /** The events overlapping [start, end): empty = free. */
    fun clashes(
        events: List<Busy>,
        start: Long,
        end: Long,
    ): List<Busy> = events.filter { it.start < end && it.end > start }

    fun freeSay(clash: List<Busy>): String =
        if (clash.isEmpty()) "You're free then" else "You have ${clash.joinToString(" and ") { it.title.ifBlank { "an event" } }} then"

    /** An epoch-ms number, or a string [parse] reads (CalendarTools.parse: ISO local date-time or a time of day). */
    fun at(
        v: Any?,
        parse: (String) -> Long?,
    ): Long? =
        when (v) {
            is Number -> v.toLong()
            is String -> v.toLongOrNull() ?: parse(v)
            else -> null
        }

    // --- device

    /** 0..100 -> 0.0..1.0, clamped; null when absent. */
    fun level(j: JSONObject): Double? = if (j.has("level")) (j.optDouble("level", 0.0) / 100.0).coerceIn(0.0, 1.0) else null

    fun onOff(
        what: String,
        on: Boolean,
    ): String = "$what ${if (on) "on" else "off"}"

    val RINGER = mapOf("silent" to 0, "vibrate" to 1, "normal" to 2, "ring" to 2)
}
