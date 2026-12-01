package dev.omalauncher.systemtools

import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.media.AudioAttributes
import android.media.RingtoneManager
import android.net.Uri
import android.provider.AlarmClock
import dev.omalauncher.R
import dev.omalauncher.system.AppWindows
import dev.omalauncher.systemtools.SystemToolCore.fail
import dev.omalauncher.systemtools.SystemToolCore.ok
import dev.omalauncher.systemtools.SystemToolCore.undo
import org.json.JSONArray
import org.json.JSONObject

/**
 * Alarms, timers and the stopwatch ([SystemTools]' time actions). Alarms live in the phone's clock app (AlarmClock
 * intents, EXTRA_SKIP_UI): no app may read another's alarms, so PowOS keeps a ledger of the ones it set (label =
 * the handle the clock's dismiss-by-label finds) and adds AlarmManager's next alarm clock (any app's) to the list.
 * Timers and the stopwatch are PowOS's own - several named timers, add time, pause - which the clock's intents can't
 * do: exact alarms ([Done]) ring them, a countdown notification shows each.
 */
internal object TimeTools {
    private const val PREFS = "systemtools"
    private const val CH_RUN = "timers"
    private const val CH_DONE = "timers-done"
    private const val ACTION_DONE = "com.powos.app.systemtools.TIMER_DONE"

    private fun prefs(c: Context) = c.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    private fun arr(
        c: Context,
        key: String,
    ): JSONArray = runCatching { JSONArray(prefs(c).getString(key, "[]")) }.getOrElse { JSONArray() }

    private fun put(
        c: Context,
        key: String,
        v: Any,
    ) = prefs(c).edit().putString(key, v.toString()).commit()

    // --- alarms

    private fun alarms(c: Context): List<JSONObject> = arr(c, "alarms").let { a -> (0 until a.length()).map { a.getJSONObject(it) } }

    private fun findAlarm(
        c: Context,
        j: JSONObject,
    ): JSONObject? {
        val label = j.optString("label")
        val list = alarms(c)
        return if (label.isBlank()) list.singleOrNull() else list.firstOrNull { it.optString("label").equals(label, true) }
    }

    /** The clock's "days" extra: Calendar.SUNDAY (1) .. SATURDAY (7). */
    private fun clockDays(days: List<Int>) = ArrayList(days.map { it + 1 })

    private fun clock(
        c: Context,
        i: Intent,
    ) = AppWindows.startActivity(c, i.putExtra(AlarmClock.EXTRA_SKIP_UI, true).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))

    fun alarmSet(
        c: Context,
        j: JSONObject,
    ): JSONObject {
        val min = SystemToolCore.minutes(j.optString("time")) ?: return fail("I need a time, like 7:30")
        val days = SystemToolCore.days(j.optJSONArray("days"))
        val label = j.optString("label").ifBlank { "Alarm ${SystemToolCore.clock(min)}" }
        val i = Intent(AlarmClock.ACTION_SET_ALARM).putExtra(AlarmClock.EXTRA_HOUR, min / 60).putExtra(AlarmClock.EXTRA_MINUTES, min % 60)
            .putExtra(AlarmClock.EXTRA_MESSAGE, label)
        if (days.isNotEmpty()) i.putExtra(AlarmClock.EXTRA_DAYS, clockDays(days))
        runCatching { clock(c, i) }.onFailure { return fail("There's no clock app to set it in") }
        put(c, "alarms", JSONArray(alarms(c).filterNot { it.optString("label").equals(label, true) } + JSONObject().put("time", SystemToolCore.clock(min)).put("days", JSONArray(days)).put("label", label)))
        return ok(SystemToolCore.alarmSay(min, days, j.optString("label")), JSONObject().put("label", label), undo("alarm_delete", JSONObject().put("label", label).put("confirm", true)))
    }

    fun alarmList(
        c: Context,
        @Suppress("UNUSED_PARAMETER") j: JSONObject,
    ): JSONObject {
        val next = c.getSystemService(AlarmManager::class.java)?.nextAlarmClock?.triggerTime
        val list = alarms(c)
        val say = if (list.isEmpty()) "No alarms set by PowOS" else list.joinToString("; ") { "${it.optString("time")} ${SystemToolCore.daysWords(SystemToolCore.days(it.optJSONArray("days")))}" }
        return ok(say, JSONObject().put("alarms", JSONArray(list)).put("next_any_ms", next ?: JSONObject.NULL))
    }

    private fun dismiss(
        c: Context,
        label: String,
    ) = clock(
        c,
        Intent(AlarmClock.ACTION_DISMISS_ALARM).putExtra(AlarmClock.EXTRA_ALARM_SEARCH_MODE, AlarmClock.ALARM_SEARCH_MODE_LABEL).putExtra(AlarmClock.EXTRA_MESSAGE, label),
    )

    fun alarmDelete(
        c: Context,
        j: JSONObject,
    ): JSONObject {
        val a = findAlarm(c, j) ?: return fail("I can't find that alarm - only ones PowOS set can be changed")
        dismiss(c, a.optString("label"))
        put(c, "alarms", JSONArray(alarms(c).filterNot { it.optString("label") == a.optString("label") }))
        return ok("Deleted the ${a.optString("time")} alarm", a, undo("alarm_set", a))
    }

    fun alarmChange(
        c: Context,
        j: JSONObject,
    ): JSONObject {
        val a = findAlarm(c, j) ?: return fail("I can't find that alarm - only ones PowOS set can be changed")
        dismiss(c, a.optString("label"))
        put(c, "alarms", JSONArray(alarms(c).filterNot { it.optString("label") == a.optString("label") }))
        val next = JSONObject().put("time", j.optString("time").ifBlank { a.optString("time") })
            .put("days", j.optJSONArray("days") ?: a.optJSONArray("days")).put("label", j.optString("new_label").ifBlank { a.optString("label") })
        return alarmSet(c, next).also { if (it.optBoolean("ok")) it.put("undo", undo("alarm_change", JSONObject(next.toString()).put("new_label", a.optString("label")).put("time", a.optString("time")).put("days", a.optJSONArray("days")))) }
    }

    /** The clock dismisses an upcoming alarm's next ring: a repeating one rings again on its next day. */
    fun alarmSkipNext(
        c: Context,
        j: JSONObject,
    ): JSONObject {
        val a = findAlarm(c, j) ?: return fail("I can't find that alarm - only ones PowOS set can be skipped")
        dismiss(c, a.optString("label"))
        val repeats = (a.optJSONArray("days")?.length() ?: 0) > 0
        if (!repeats) put(c, "alarms", JSONArray(alarms(c).filterNot { it.optString("label") == a.optString("label") }))
        return ok("Skipping the next ${a.optString("time")} alarm", a)
    }

    // --- timers

    private fun timers(c: Context) = SystemToolCore.Timers.of(arr(c, "timers"))

    private fun save(
        c: Context,
        t: SystemToolCore.Timers,
    ) {
        put(c, "timers", t.store())
        rearm(c, t)
    }

    private fun pending(
        c: Context,
        name: String,
        flags: Int = PendingIntent.FLAG_UPDATE_CURRENT,
    ): PendingIntent? =
        PendingIntent.getBroadcast(
            c,
            name.hashCode(),
            Intent(c, Done::class.java).setAction(ACTION_DONE).setData(Uri.parse("powos-timer://" + Uri.encode(name))).putExtra("name", name),
            flags or PendingIntent.FLAG_IMMUTABLE,
        )

    /** One exact alarm + countdown notification per running timer; gone ones cancelled. */
    private fun rearm(
        c: Context,
        t: SystemToolCore.Timers,
    ) {
        val am = c.getSystemService(AlarmManager::class.java)
        val nm = c.getSystemService(NotificationManager::class.java)
        channels(nm)
        val known = prefs(c).getStringSet("armed", emptySet())!!
        for (gone in known - t.list.map { it.name }.toSet()) {
            pending(c, gone, PendingIntent.FLAG_NO_CREATE)?.let { am.cancel(it); it.cancel() }
            nm.cancel(("timer:$gone").hashCode())
        }
        for (x in t.list) {
            if (x.endsAt != null) am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, x.endsAt, pending(c, x.name)!!)
            else pending(c, x.name, PendingIntent.FLAG_NO_CREATE)?.let { am.cancel(it) }
            nm.notify(("timer:${x.name}").hashCode(), countdown(c, x))
        }
        prefs(c).edit().putStringSet("armed", t.list.map { it.name }.toSet()).apply()
    }

    private fun countdown(
        c: Context,
        x: SystemToolCore.Timer,
    ): Notification =
        Notification.Builder(c, CH_RUN).setSmallIcon(R.drawable.ic_notification).setContentTitle(x.name.replaceFirstChar { it.uppercase() })
            .setOngoing(true).setOnlyAlertOnce(true).apply {
                if (x.endsAt != null) setUsesChronometer(true).setChronometerCountDown(true).setWhen(x.endsAt).setShowWhen(true)
                else setContentText("Paused, ${SystemToolCore.span(x.leftMs / 1000)} left")
            }.build()

    private fun channels(nm: NotificationManager) {
        nm.createNotificationChannel(NotificationChannel(CH_RUN, "Timers", NotificationManager.IMPORTANCE_LOW))
        nm.createNotificationChannel(
            NotificationChannel(CH_DONE, "Timer done", NotificationManager.IMPORTANCE_HIGH).apply {
                setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM), AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ALARM).build())
            },
        )
    }

    fun timerStart(
        c: Context,
        j: JSONObject,
    ): JSONObject {
        val s = j.optLong("seconds", 0)
        if (s <= 0) return fail("How long should the timer be?")
        val (all, t) = timers(c).start(j.optString("name"), s, System.currentTimeMillis())
        save(c, all)
        val named = if (t.name == "timer") "" else " for ${t.name}"
        return ok("${SystemToolCore.span(s)} timer$named, starting now", t.json(System.currentTimeMillis()), undo("timer_cancel", JSONObject().put("name", t.name)))
    }

    fun timerList(
        c: Context,
        @Suppress("UNUSED_PARAMETER") j: JSONObject,
    ): JSONObject {
        val now = System.currentTimeMillis()
        val all = timers(c)
        val say = if (all.list.isEmpty()) "No timers running" else all.list.joinToString("; ") { "${it.name}: ${SystemToolCore.span(it.left(now) / 1000)} left" + if (it.endsAt == null) ", paused" else "" }
        return ok(say, JSONObject().put("timers", all.json(now)))
    }

    /** A change to one timer: the new timer (null: gone), the line to say, the undo action (null: none). */
    private class Change(
        val f: (SystemToolCore.Timers, SystemToolCore.Timer, Long) -> SystemToolCore.Timer?,
        val say: (SystemToolCore.Timer, SystemToolCore.Timer?, Long) -> String,
        val undo: String? = null,
    )

    /** One timer changed (by name; no name = the only / the soonest one). */
    private fun change(
        c: Context,
        j: JSONObject,
        ch: Change,
    ): JSONObject {
        val now = System.currentTimeMillis()
        val all = timers(c)
        val t = all.find(j.optString("name")) ?: return fail("There's no timer like that running")
        val n = ch.f(all, t, now)
        save(c, all.replace(t, n))
        return ok(ch.say(t, n, now), n?.json(now) ?: t.json(now), ch.undo?.let { undo(it, JSONObject().put("name", t.name)) })
    }

    fun timerAdd(
        c: Context,
        j: JSONObject,
    ) = change(c, j, Change({ a, t, now -> a.add(t, j.optLong("seconds", 60), now) }, { _, n, now -> "${SystemToolCore.span(n!!.left(now) / 1000)} left on ${n.name}" }))

    fun timerPause(
        c: Context,
        j: JSONObject,
    ) = change(c, j, Change({ a, t, now -> a.pause(t, now) }, { t, _, _ -> "Paused ${t.name}" }, "timer_resume"))

    fun timerResume(
        c: Context,
        j: JSONObject,
    ) = change(c, j, Change({ a, t, now -> a.resume(t, now) }, { t, _, _ -> "Resumed ${t.name}" }, "timer_pause"))

    fun timerCancel(
        c: Context,
        j: JSONObject,
    ): JSONObject {
        val left = timers(c).find(j.optString("name"))?.let { it.left(System.currentTimeMillis()) / 1000 }
        return change(c, j, Change({ _, _, _ -> null }, { t, _, _ -> "Cancelled ${t.name}" })).also { r ->
            if (r.optBoolean("ok") && left != null) r.put("undo", undo("timer_start", JSONObject().put("name", r.getJSONObject("data").optString("name")).put("seconds", left)))
        }
    }

    // --- stopwatch

    fun stopwatch(
        c: Context,
        j: JSONObject,
    ): JSONObject {
        val now = System.currentTimeMillis()
        val op = j.optString("op", "read")
        val sw = SystemToolCore.Stopwatch.of(runCatching { JSONObject(prefs(c).getString("stopwatch", "{}")!!) }.getOrNull()).op(op, now)
        put(c, "stopwatch", sw.store())
        return ok(sw.say(op, now), sw.json(now))
    }

    /** A timer's end: it rings (the high-importance channel's alarm sound) and leaves the list. */
    class Done : BroadcastReceiver() {
        override fun onReceive(
            c: Context,
            i: Intent,
        ) {
            val name = i.getStringExtra("name") ?: return
            val all = timers(c)
            val t = all.list.firstOrNull { it.name == name && it.endsAt != null } ?: return
            save(c, all.replace(t, null))
            val nm = c.getSystemService(NotificationManager::class.java)
            channels(nm)
            nm.notify(
                ("timer-done:$name").hashCode(),
                Notification.Builder(c, CH_DONE).setSmallIcon(R.drawable.ic_notification).setContentTitle("Time's up")
                    .setContentText(name.replaceFirstChar { it.uppercase() }).setCategory(Notification.CATEGORY_ALARM).setAutoCancel(true).build(),
            )
        }
    }
}
