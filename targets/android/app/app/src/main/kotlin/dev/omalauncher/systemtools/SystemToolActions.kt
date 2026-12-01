package dev.omalauncher.systemtools

import android.content.Context
import dev.omalauncher.system.actions.ActionError
import dev.omalauncher.system.actions.Done
import dev.omalauncher.system.actions.Safety
import dev.omalauncher.system.actions.SystemAction
import org.json.JSONObject

/**
 * The time, calendar, reminder and device actions ([SystemTools]' handlers) as entries of the one SystemActions
 * registry (system/actions/SystemActions.kt joins [list]): one name, schema, safety class and run path for every caller
 * - voice (PhoneTools), the page (system.tool), Automations - and the App API spec generated from these declarations
 * (tools/app-api/system_spec_sync.py). A destructive one is Safety.CONFIRM: the registry asks first.
 */
object SystemToolActions {
    private class Tool(name: String, summary: String, safety: Safety, props: String) : SystemAction(name, summary, safety, props) {
        override fun run(
            c: Context,
            args: JSONObject,
        ): Done {
            val r = SystemTools.handle(c, name, JSONObject(args.toString()).put("confirm", true))
            if (!r.optBoolean("ok")) throw ActionError(r.optString("say"))
            val u = r.optJSONObject("undo")?.let { it.optString("action") to (it.optJSONObject("args") ?: JSONObject()) }
            return Done(r.optString("say"), r.optJSONObject("data") ?: JSONObject(), u)
        }
    }

    private fun tool(name: String, summary: String, safety: Safety, props: String): SystemAction = Tool(name, summary, safety, props)

    val list: List<SystemAction> = listOf(
        tool("alarm_set", "Set an alarm in the clock app: time, repeat days, label. Says 'Alarm set for 7:30 on weekdays'.", Safety.WRITE,
            """{"time": {"type": "string", "description": "7:30, 07:30, 7pm"}, "days": {"type": "array", "items": {"type": "integer", "minimum": 0, "maximum": 6}, "description": "repeat days, 0 = Sunday"}, "label": {"type": "string"}}"""),
        tool("alarm_list", "The alarms PowOS set (time, days, label) and the phone's next alarm from any app.", Safety.READ,
            """{}"""),
        tool("alarm_change", "Change a PowOS-set alarm's time, days or label (new_label).", Safety.WRITE,
            """{"label": {"type": "string", "description": "the alarm's label (its handle); empty = the only one"}, "time": {"type": "string"}, "days": {"type": "array", "items": {"type": "integer", "minimum": 0, "maximum": 6}, "description": "repeat days, 0 = Sunday"}, "new_label": {"type": "string"}}"""),
        tool("alarm_delete", "Delete a PowOS-set alarm.", Safety.CONFIRM,
            """{"label": {"type": "string", "description": "the alarm's label (its handle); empty = the only one"}}"""),
        tool("alarm_skip_next", "Skip an alarm's next ring (a repeating one rings again on its next day).", Safety.WRITE,
            """{"label": {"type": "string", "description": "the alarm's label (its handle); empty = the only one"}}"""),
        tool("timer_start", "Start a timer (several at once, each named). Says '10 minutes timer for pasta, starting now'.", Safety.WRITE,
            """{"seconds": {"type": "integer"}, "name": {"type": "string"}}"""),
        tool("timer_list", "Running and paused timers with the time left.", Safety.READ,
            """{}"""),
        tool("timer_add", "Add time to a timer.", Safety.WRITE,
            """{"name": {"type": "string", "description": "the timer's name; empty = the only / soonest one"}, "seconds": {"type": "integer"}}"""),
        tool("timer_pause", "Pause a timer.", Safety.WRITE,
            """{"name": {"type": "string", "description": "the timer's name; empty = the only / soonest one"}}"""),
        tool("timer_resume", "Resume a paused timer.", Safety.WRITE,
            """{"name": {"type": "string", "description": "the timer's name; empty = the only / soonest one"}}"""),
        tool("timer_cancel", "Cancel a timer (undo restarts it with the time it had left).", Safety.WRITE,
            """{"name": {"type": "string", "description": "the timer's name; empty = the only / soonest one"}}"""),
        tool("stopwatch", "The stopwatch: start, stop, lap, reset or read.", Safety.WRITE,
            """{"op": {"enum": ["start", "stop", "lap", "reset", "read"]}}"""),
        tool("event_create", "Add a calendar event (the phone's primary writable calendar).", Safety.WRITE,
            """{"title": {"type": "string"}, "start": {"type": ["string", "integer"], "description": "a day + time (friday 09:00, tomorrow 15:00), ISO local date-time (2026-12-01T15:00), or a time of day (15:00: today, or tomorrow when past)"}, "end": {"type": ["string", "integer"], "description": "a day + time (friday 09:00, tomorrow 15:00), ISO local date-time (2026-12-01T15:00), or a time of day (15:00: today, or tomorrow when past)"}, "minutes": {"type": "integer"}, "location": {"type": "string"}}"""),
        tool("event_move", "Move a calendar event (a bare time of day keeps its day); its length kept unless end is given.", Safety.WRITE,
            """{"id": {"type": "integer"}, "start": {"type": ["string", "integer"], "description": "a day + time (friday 09:00, tomorrow 15:00), ISO local date-time (2026-12-01T15:00), or a time of day (15:00: today, or tomorrow when past)"}, "end": {"type": ["string", "integer"], "description": "a day + time (friday 09:00, tomorrow 15:00), ISO local date-time (2026-12-01T15:00), or a time of day (15:00: today, or tomorrow when past)"}}"""),
        tool("event_cancel", "Delete a calendar event (undo re-creates it).", Safety.CONFIRM,
            """{"id": {"type": "integer"}}"""),
        tool("events_next", "What's next: the coming events of the next week, with the ids event_move and event_cancel take.", Safety.READ,
            """{"n": {"type": "integer"}}"""),
        tool("free_at", "Am I free at T: the events overlapping T for minutes (default 60).", Safety.READ,
            """{"start": {"type": ["string", "integer"], "description": "a day + time (friday 09:00, tomorrow 15:00), ISO local date-time (2026-12-01T15:00), or a time of day (15:00: today, or tomorrow when past)"}, "minutes": {"type": "integer"}}"""),
        tool("reminder_set", "Remind me to X at a time, or arriving at / leaving a place (lat/lng or here:true) - a one-off automation.", Safety.WRITE,
            """{"text": {"type": "string"}, "at": {"type": ["string", "integer"], "description": "a day + time (friday 09:00, tomorrow 15:00), ISO local date-time (2026-12-01T15:00), or a time of day (15:00: today, or tomorrow when past)"}, "place": {"type": "object", "properties": {"lat": {"type": "number"}, "lng": {"type": "number"}, "radius": {"type": "number"}, "here": {"type": "boolean"}, "when": {"enum": ["arrive", "leave"]}}}}"""),
        tool("reminder_cancel", "Cancel a reminder by its id.", Safety.WRITE,
            """{"id": {"type": "string"}}"""),
        tool("wifi", "Wi-Fi on or off (no 'on': toggle).", Safety.WRITE,
            """{"on": {"type": "boolean"}}"""),
        tool("bluetooth", "Bluetooth on or off (no 'on': toggle).", Safety.WRITE,
            """{"on": {"type": "boolean"}}"""),
        tool("dnd", "Do not disturb on or off (no 'on': toggle).", Safety.WRITE,
            """{"on": {"type": "boolean"}}"""),
        tool("flashlight", "The flashlight on or off (no 'on': toggle).", Safety.WRITE,
            """{"on": {"type": "boolean"}}"""),
        tool("focus", "A focus mode on (its name) or off (empty).", Safety.WRITE,
            """{"mode": {"type": "string"}}"""),
        tool("volume", "A stream's volume (media, ring, alarm, call) in percent; no level = read it.", Safety.WRITE,
            """{"stream": {"enum": ["media", "ring", "alarm", "call"]}, "level": {"type": "number", "minimum": 0, "maximum": 100, "description": "percent"}}"""),
        tool("ringer", "Ringer mode: normal, vibrate or silent.", Safety.WRITE,
            """{"mode": {"enum": ["normal", "vibrate", "silent"]}}"""),
        tool("brightness", "Screen brightness in percent, or auto on/off.", Safety.WRITE,
            """{"level": {"type": "number", "minimum": 0, "maximum": 100, "description": "percent"}, "auto": {"type": "boolean"}}"""),
        tool("rotation", "Auto-rotate on or off.", Safety.WRITE,
            """{"auto": {"type": "boolean"}}"""),
        tool("battery", "Battery percent and whether it's charging.", Safety.READ,
            """{}"""),
        tool("screenshot", "Take a screenshot (PowOS's accessibility service).", Safety.WRITE,
            """{}"""),
        tool("screen_record", "Start (asks on screen) or stop a screen recording.", Safety.WRITE,
            """{"on": {"type": "boolean"}}"""),
        tool("lock", "Lock the phone.", Safety.CONFIRM,
            """{}"""),
        tool("find_my", "This phone's Find my: ring loudly, stop, or locate.", Safety.WRITE,
            """{"op": {"enum": ["ring", "stop", "locate"]}}"""),
    )
}
