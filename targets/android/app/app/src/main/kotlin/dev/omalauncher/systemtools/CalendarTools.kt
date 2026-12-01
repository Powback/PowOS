package dev.omalauncher.systemtools

import android.Manifest
import android.content.ContentUris
import android.content.ContentValues
import android.content.Context
import android.content.pm.PackageManager
import android.provider.CalendarContract
import dev.omalauncher.automations.Automations
import dev.omalauncher.systemtools.SystemToolCore.fail
import dev.omalauncher.systemtools.SystemToolCore.ok
import dev.omalauncher.systemtools.SystemToolCore.undo
import org.json.JSONArray
import org.json.JSONObject
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.LocalTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter

/**
 * Calendar ([CalendarContract]: the phone's own calendars, whatever account syncs them) and reminders (an automation
 * that runs once: Automations.kt's time or place trigger + a notification, so "when I get home" uses the same
 * proximity alert as the user's own automations). No root; the calendar needs PowOS's Calendar permission.
 */
internal object CalendarTools {
    private const val NO_CAL = "PowOS may not use your calendar - allow Calendar in Settings > Apps > PowOS > Permissions"
    private const val HOUR = 3_600_000L

    private fun can(
        c: Context,
        p: String,
    ) = c.checkSelfPermission(p) == PackageManager.PERMISSION_GRANTED

    /** ISO local date-time, a day + time ("friday 09:00", "tomorrow 3pm"), "HH:MM" (today, or tomorrow when past). */
    fun parse(s: String): Long? {
        val z = ZoneId.systemDefault()
        runCatching { return LocalDateTime.parse(s).atZone(z).toInstant().toEpochMilli() }
        SystemToolCore.dayTime(s, LocalDate.now())?.let { return it.atZone(z).toInstant().toEpochMilli() }
        val m = SystemToolCore.minutes(s) ?: return null
        var t = LocalDate.now().atTime(LocalTime.of(m / 60, m % 60))
        if (t.isBefore(LocalDateTime.now())) t = t.plusDays(1)
        return t.atZone(z).toInstant().toEpochMilli()
    }

    private fun at(v: Any?) = SystemToolCore.at(v, ::parse)

    private fun words(ms: Long): String =
        LocalDateTime.ofInstant(java.time.Instant.ofEpochMilli(ms), ZoneId.systemDefault()).format(DateTimeFormatter.ofPattern("EEE H:mm"))

    /** The primary writable calendar, else the first writable one. */
    private fun calendar(c: Context): Long? {
        val cols = arrayOf(CalendarContract.Calendars._ID, CalendarContract.Calendars.IS_PRIMARY)
        val sel = "${CalendarContract.Calendars.CALENDAR_ACCESS_LEVEL} >= ${CalendarContract.Calendars.CAL_ACCESS_CONTRIBUTOR} AND ${CalendarContract.Calendars.VISIBLE} = 1"
        c.contentResolver.query(CalendarContract.Calendars.CONTENT_URI, cols, sel, null, "${CalendarContract.Calendars.IS_PRIMARY} DESC")?.use { cur ->
            if (cur.moveToFirst()) return cur.getLong(0)
        }
        return null
    }

    fun eventCreate(
        c: Context,
        j: JSONObject,
    ): JSONObject {
        if (!can(c, Manifest.permission.WRITE_CALENDAR)) return fail(NO_CAL)
        val start = at(j.opt("start")) ?: return fail("When is it?")
        val end = at(j.opt("end")) ?: (start + j.optLong("minutes", 60) * 60_000)
        val cal = calendar(c) ?: return fail("There's no calendar on this phone I can write to")
        val v = ContentValues().apply {
            put(CalendarContract.Events.CALENDAR_ID, cal)
            put(CalendarContract.Events.TITLE, j.optString("title").ifBlank { "Event" })
            put(CalendarContract.Events.DTSTART, start)
            put(CalendarContract.Events.DTEND, end)
            put(CalendarContract.Events.EVENT_TIMEZONE, ZoneId.systemDefault().id)
            if (j.optString("location").isNotBlank()) put(CalendarContract.Events.EVENT_LOCATION, j.optString("location"))
        }
        val uri = c.contentResolver.insert(CalendarContract.Events.CONTENT_URI, v) ?: return fail("The calendar didn't take it")
        val id = ContentUris.parseId(uri)
        return ok("${j.optString("title").ifBlank { "Event" }} added for ${words(start)}", JSONObject().put("id", id).put("start", start).put("end", end), undo("event_cancel", JSONObject().put("id", id).put("confirm", true)))
    }

    private fun event(
        c: Context,
        id: Long,
    ): JSONObject? {
        val cols = arrayOf(CalendarContract.Events.TITLE, CalendarContract.Events.DTSTART, CalendarContract.Events.DTEND, CalendarContract.Events.EVENT_LOCATION)
        c.contentResolver.query(ContentUris.withAppendedId(CalendarContract.Events.CONTENT_URI, id), cols, null, null, null)?.use { cur ->
            if (cur.moveToFirst()) return JSONObject().put("id", id).put("title", cur.getString(0).orEmpty()).put("start", cur.getLong(1)).put("end", cur.getLong(2)).put("location", cur.getString(3).orEmpty())
        }
        return null
    }

    fun eventMove(
        c: Context,
        j: JSONObject,
    ): JSONObject {
        if (!can(c, Manifest.permission.WRITE_CALENDAR)) return fail(NO_CAL)
        val e = event(c, j.optLong("id")) ?: return fail("I can't find that event")
        // A bare time of day ("move it to 3 pm") keeps the event's own day.
        val sameDay = (j.opt("start") as? String)?.let(SystemToolCore::minutes)?.let { m ->
            LocalDateTime.ofInstant(java.time.Instant.ofEpochMilli(e.getLong("start")), ZoneId.systemDefault()).toLocalDate()
                .atTime(m / 60, m % 60).atZone(ZoneId.systemDefault()).toInstant().toEpochMilli()
        }
        val start = sameDay ?: at(j.opt("start")) ?: return fail("Move it to when?")
        val end = at(j.opt("end")) ?: (start + (e.getLong("end") - e.getLong("start")))
        val v = ContentValues().apply { put(CalendarContract.Events.DTSTART, start); put(CalendarContract.Events.DTEND, end) }
        c.contentResolver.update(ContentUris.withAppendedId(CalendarContract.Events.CONTENT_URI, e.getLong("id")), v, null, null)
        return ok("Moved ${e.optString("title")} to ${words(start)}", e.put("start", start).put("end", end), undo("event_move", JSONObject().put("id", e.getLong("id")).put("start", e.getLong("start")).put("end", e.getLong("end"))))
    }

    fun eventCancel(
        c: Context,
        j: JSONObject,
    ): JSONObject {
        if (!can(c, Manifest.permission.WRITE_CALENDAR)) return fail(NO_CAL)
        val e = event(c, j.optLong("id")) ?: return fail("I can't find that event")
        c.contentResolver.delete(ContentUris.withAppendedId(CalendarContract.Events.CONTENT_URI, e.getLong("id")), null, null)
        return ok("Cancelled ${e.optString("title")}", e, undo("event_create", JSONObject(e.toString()).apply { remove("id") }))
    }

    /** Instances (repeating events expanded) in [from, to), soonest first. */
    private fun instances(
        c: Context,
        from: Long,
        to: Long,
    ): List<SystemToolCore.Busy> {
        val b = CalendarContract.Instances.CONTENT_URI.buildUpon()
        ContentUris.appendId(b, from)
        ContentUris.appendId(b, to)
        val cols = arrayOf(CalendarContract.Instances.TITLE, CalendarContract.Instances.BEGIN, CalendarContract.Instances.END, CalendarContract.Instances.ALL_DAY, CalendarContract.Instances.EVENT_ID)
        val out = mutableListOf<SystemToolCore.Busy>()
        c.contentResolver.query(b.build(), cols, null, null, "${CalendarContract.Instances.BEGIN} ASC")?.use { cur ->
            while (cur.moveToNext()) if (cur.getInt(3) == 0) out += SystemToolCore.Busy(cur.getString(0).orEmpty(), cur.getLong(1), cur.getLong(2), cur.getLong(4))
        }
        return out
    }

    fun eventsNext(
        c: Context,
        j: JSONObject,
    ): JSONObject {
        if (!can(c, Manifest.permission.READ_CALENDAR)) return fail(NO_CAL)
        val now = System.currentTimeMillis()
        val next = instances(c, now, now + 7 * 24 * HOUR).filter { it.end > now }.take(j.optInt("n", 3).coerceIn(1, 20))
        val say = next.firstOrNull()?.let { "Next: ${it.title.ifBlank { "an event" }} at ${words(it.start)}" } ?: "Nothing in the next week"
        return ok(say, JSONObject().put("events", JSONArray(next.map { JSONObject().put("id", it.id).put("title", it.title).put("start", it.start).put("end", it.end) })))
    }

    fun freeAt(
        c: Context,
        j: JSONObject,
    ): JSONObject {
        if (!can(c, Manifest.permission.READ_CALENDAR)) return fail(NO_CAL)
        val start = at(j.opt("start")) ?: return fail("Free when?")
        val end = start + j.optLong("minutes", 60) * 60_000
        val clash = SystemToolCore.clashes(instances(c, start - 24 * HOUR, end + 24 * HOUR), start, end)
        return ok(SystemToolCore.freeSay(clash), JSONObject().put("free", clash.isEmpty()).put("clashes", JSONArray(clash.map { it.title })))
    }

    /**
     * "Remind me to X at T / when I get home": a one-off automation (once:true; Automations drops it after it runs):
     * a time trigger on T's weekday, or a place trigger (lat/lng, or "here" = where the phone is now).
     */
    fun reminderSet(
        c: Context,
        j: JSONObject,
    ): JSONObject {
        val text = j.optString("text").ifBlank { return fail("Remind you of what?") }
        val trigger = trigger(c, j) ?: return fail("When or where should I remind you?")
        val id = "rem-" + System.currentTimeMillis().toString(36)
        val a = JSONObject().put("id", id).put("name", "Reminder: $text").put("on", true).put("once", true).put("trigger", trigger)
            .put("actions", JSONArray().put(JSONObject().put("kind", "notify").put("title", "Reminder").put("text", text)))
        Automations.add(c, a)
        val whenWords = if (trigger.optString("kind") == "place") (if (trigger.optString("when") == "leave") "when you leave there" else "when you get there") else "at ${trigger.optString("at")}"
        return ok("I'll remind you to $text $whenWords", JSONObject().put("id", id), undo("reminder_cancel", JSONObject().put("id", id)))
    }

    private fun trigger(
        c: Context,
        j: JSONObject,
    ): JSONObject? {
        j.optJSONObject("place")?.let { p ->
            val here = if (p.optBoolean("here")) Automations.here(c) else p
            if (here == null || !here.has("lat")) return null
            return JSONObject().put("kind", "place").put("lat", here.getDouble("lat")).put("lng", here.getDouble("lng"))
                .put("radius", p.optDouble("radius", 150.0)).put("when", p.optString("when", "arrive"))
        }
        val ms = at(j.opt("at")) ?: return null
        val t = LocalDateTime.ofInstant(java.time.Instant.ofEpochMilli(ms), ZoneId.systemDefault())
        return JSONObject().put("kind", "time").put("at", "%02d:%02d".format(t.hour, t.minute)).put("days", JSONArray().put(t.dayOfWeek.value % 7))
    }
}
