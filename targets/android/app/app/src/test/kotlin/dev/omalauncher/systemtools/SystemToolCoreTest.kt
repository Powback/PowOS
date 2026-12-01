package dev.omalauncher.systemtools

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/** The system tools' pure parts, one test per action family (SystemTools.kt runs them on the device). */
class SystemToolCoreTest {
    @Test
    fun alarmTimesAndDays() {
        assertEquals(7 * 60 + 30, SystemToolCore.minutes("07:30"))
        assertEquals(7 * 60 + 30, SystemToolCore.minutes("730"))
        assertEquals(19 * 60, SystemToolCore.minutes("7pm"))
        assertEquals(0, SystemToolCore.minutes("12:00am"))
        assertNull(SystemToolCore.minutes("25:00"))
        assertNull(SystemToolCore.minutes("soon"))
        // spoken clock words (bench 12-01: "wake me at quarter to eight" came through as words)
        assertEquals(7 * 60 + 45, SystemToolCore.minutes("quarter to eight"))
        assertEquals(17 * 60 + 30, SystemToolCore.minutes("half past 5 pm"))
        assertEquals(6 * 60 + 10, SystemToolCore.minutes("ten past six"))
        assertEquals(12 * 60, SystemToolCore.minutes("noon"))
        assertEquals(0, SystemToolCore.minutes("midnight"))
        assertEquals(8 * 60, SystemToolCore.minutes("eight o'clock"))
        assertEquals(19 * 60, SystemToolCore.minutes("7 p.m."))
        assertEquals(listOf(1, 3), SystemToolCore.days(JSONArray("[3,1,9,3]")))
        assertEquals("Alarm set for 7:30 on weekdays, gym", SystemToolCore.alarmSay(450, listOf(1, 2, 3, 4, 5), "gym"))
        assertEquals("Alarm set for 6:05 once", SystemToolCore.alarmSay(365, emptyList(), ""))
        assertEquals("on Monday, Friday", SystemToolCore.daysWords(listOf(1, 5)))
    }

    @Test
    fun timersSeveralNamedAddPause() {
        var t = SystemToolCore.Timers(emptyList())
        val (t1, pasta) = t.start("pasta", 600, 0)
        val (t2, second) = t1.start("pasta", 60, 0)
        t = t2
        assertEquals("pasta 2", second.name)
        assertEquals(pasta, t.find("PASTA"))
        assertEquals(second, t.find("")) // no name: the soonest
        val more = t.add(pasta, 60, 100_000)
        assertEquals(560_000L, more.left(100_000))
        val paused = t.pause(more, 200_000)
        assertEquals(460_000L, paused.left(10_000_000)) // a paused timer doesn't run down
        assertEquals(1_460_000L, t.resume(paused, 1_000_000).endsAt)
        t = t.replace(pasta, null)
        assertEquals(listOf("pasta 2"), t.list.map { it.name })
        val back = SystemToolCore.Timers.of(JSONArray(t.store().toString()))
        assertEquals(t.list, back.list)
        assertEquals("1 minute 5 seconds", SystemToolCore.span(65))
        assertEquals("1 hour", SystemToolCore.span(3600))
    }

    @Test
    fun stopwatch() {
        var s = SystemToolCore.Stopwatch.of(null).op("start", 1000)
        s = s.op("lap", 6000)
        assertEquals("Lap 1: 5 seconds", s.say("lap", 6000))
        s = s.op("stop", 11_000)
        assertEquals(10_000L, s.elapsed(99_000))
        assertEquals(s, SystemToolCore.Stopwatch.of(JSONObject(s.store().toString())))
        assertEquals(0L, s.op("reset", 0).elapsed(5))
    }

    @Test
    fun freeAt() {
        val day = listOf(SystemToolCore.Busy("Standup", 900, 930), SystemToolCore.Busy("Lunch", 1200, 1300))
        assertTrue(SystemToolCore.clashes(day, 930, 1200).isEmpty())
        assertEquals("You have Lunch then", SystemToolCore.freeSay(SystemToolCore.clashes(day, 1230, 1330)))
        assertEquals("You're free then", SystemToolCore.freeSay(emptyList()))
        assertEquals(5L, SystemToolCore.at(5, { null }))
        assertEquals(7L, SystemToolCore.at("x", { 7L }))
    }

    @Test
    fun deviceArgs() {
        assertEquals(0.5, SystemToolCore.level(JSONObject().put("level", 50))!!, 1e-9)
        assertEquals(1.0, SystemToolCore.level(JSONObject().put("level", 140))!!, 1e-9)
        assertNull(SystemToolCore.level(JSONObject()))
        assertEquals(1, SystemToolCore.RINGER["vibrate"])
        assertEquals("Wi-Fi off", SystemToolCore.onOff("Wi-Fi", false))
    }

    /** One list: the handlers, the registry entries (SystemToolActions) and the core's names; CONFIRM = the registry's. */
    @Test
    fun registryHasEveryHandler() {
        assertEquals(SystemToolCore.ACTIONS.toSet(), SystemTools.names)
        assertEquals(SystemToolCore.ACTIONS.toSet(), SystemToolActions.list.map { it.name }.toSet())
        val confirm = SystemToolActions.list.filter { it.safety == dev.omalauncher.system.actions.Safety.CONFIRM }.map { it.name }.toSet()
        assertEquals(SystemToolCore.CONFIRM, confirm)
    }

    /** The App API spec (tools/app-api/examples/system.appcap.json) declares exactly these + the registry's; destructive = confirm. */
    @Test
    fun specMatchesTheActions() {
        val f = generateSequence(File("").absoluteFile) { it.parentFile }.map { File(it, "tools/app-api/examples/system.appcap.json") }.firstOrNull { it.exists() }
            ?: return // the test image without the repo's tools/ (test-system-tools.py checks the same)
        val acts = JSONObject(f.readText()).getJSONObject("actions")
        val registry = dev.omalauncher.system.actions.SystemActions.all.keys
        assertEquals(SystemToolCore.ACTIONS.toSet() + registry, acts.keys().asSequence().toSet())
        for (a in SystemToolCore.CONFIRM) assertEquals(a, "spend", acts.getJSONObject(a).getString("safety"))
    }

    /** Spoken day + time (CalendarTools.parse): today 2026-12-01 is a Tuesday. */
    @Test
    fun dayTimeWords() {
        val tue = java.time.LocalDate.of(2026, 12, 1)
        assertEquals(java.time.LocalDateTime.of(2026, 12, 4, 9, 0), SystemToolCore.dayTime("friday 09:00", tue))
        assertEquals(java.time.LocalDateTime.of(2026, 12, 5, 10, 0), SystemToolCore.dayTime("Saturday at 10am", tue))
        assertEquals(java.time.LocalDateTime.of(2026, 12, 7, 9, 0), SystemToolCore.dayTime("monday 9", tue))
        assertEquals(java.time.LocalDateTime.of(2026, 12, 2, 15, 0), SystemToolCore.dayTime("tomorrow 3pm", tue))
        assertEquals(java.time.LocalDateTime.of(2026, 12, 2, 7, 45), SystemToolCore.dayTime("tomorrow at quarter to eight", tue))
        assertEquals(java.time.LocalDateTime.of(2026, 12, 1, 18, 30), SystemToolCore.dayTime("tuesday 18:30", tue))
        assertEquals(null, SystemToolCore.dayTime("15:00", tue))
        assertEquals(null, SystemToolCore.dayTime("someday 15:00", tue))
    }
}
