package dev.omalauncher.ui

import android.content.Context
import dev.omalauncher.system.actions.SystemActions
import org.json.JSONArray
import org.json.JSONObject
import java.time.Instant
import java.time.LocalDateTime
import java.time.ZoneId

/**
 * A voice conversation's phone tools (docs/VOICE.md "Native tools"; VoiceAgent docs/PROTOCOL.md "Phone tools"): the
 * one system-actions core ([SystemActions]) as the session's `tools`, and each `tool_call` run through it as
 * consumer "voice". No catalog of its own: names and schemas come from the core at runtime.
 *
 * Tool names: the core's own (snake_case, "phone_call"); an older client's "phone__call" still runs (SystemActions.resolve).
 *
 * Phone state ([state]): what the brain needs so it never has to guess an id - PowOS's alarms (label = handle), the
 * running timers, the coming events (with ids), what's playing, the clock - sent as `phone_state` at the session's
 * start, each time the server listens for a new turn, and after every tool run (VoiceSession; VoiceAgent puts it in
 * the prompt, phone_tools.state_block). The bench (tools/voice/bench) feeds the same shape.
 *
 * Confirm: a CONFIRM action's first call answers {needs_confirm, say: "Call Anna Berg?"} and keeps the core's resolved
 * args; the model asks, and only a later call of the same tool with "confirm": true runs it - with the args the
 * question named, never the model's (a fuzzy name isn't re-resolved after the yes). A confirm:true with no question
 * asked first is asked anyway.
 */
internal class PhoneTools(
    private val context: Context,
) {
    companion object {
        /**
         * The phone right now, compact: {now, alarms: [{label, time, days}], timers: [{name, left_s, paused}],
         * events: [{id, title, start}] (the next week, start = ISO local), playing: {title, artist, app, playing}}.
         * Each part from the core's own READ action; a part that can't be read (no calendar access) is left out.
         */
        fun state(c: Context): JSONObject {
            fun data(action: String, args: JSONObject = JSONObject()): JSONObject? =
                SystemActions.run(c, action, args).takeIf { it.optBoolean("ok") }?.optJSONObject("data")
            val out = JSONObject().put("now", LocalDateTime.now().withSecond(0).withNano(0).toString())
            data("alarm_list")?.optJSONArray("alarms")?.let { out.put("alarms", it) }
            data("timer_list")?.optJSONArray("timers")?.let { t ->
                out.put("timers", JSONArray((0 until t.length()).map { t.getJSONObject(it) }.map { JSONObject().put("name", it.optString("name")).put("left_s", it.optLong("left_s")).put("paused", it.optBoolean("paused")) }))
            }
            data("events_next", JSONObject().put("n", 6))?.optJSONArray("events")?.let { e ->
                val zone = ZoneId.systemDefault()
                out.put("events", JSONArray((0 until e.length()).map { e.getJSONObject(it) }.map {
                    JSONObject().put("id", it.optLong("id")).put("title", it.optString("title"))
                        .put("start", LocalDateTime.ofInstant(Instant.ofEpochMilli(it.optLong("start")), zone).withSecond(0).withNano(0).toString())
                }))
            }
            data("media_now")?.takeIf { it.optString("title").isNotBlank() }?.let {
                out.put("playing", JSONObject().put("title", it.optString("title")).put("artist", it.optString("artist")).put("app", it.optString("app")).put("playing", it.optBoolean("playing")))
            }
            return out
        }

        /** The core's tool list as OpenAI function tools (the start message's `tools`). */
        fun schemas(): JSONArray {
            val core = SystemActions.schemas()
            val out = JSONArray()
            for (i in 0 until core.length()) {
                val a = core.getJSONObject(i)
                val params = JSONObject(a.getJSONObject("input_schema").toString())
                if (a.optString("safety") == "spend") {
                    params.getJSONObject("properties").put("confirm", JSONObject().put("type", "boolean").put("description", "true only after the user said yes to your question"))
                }
                val fn = JSONObject().put("name", a.getString("name")).put("description", a.optString("summary")).put("parameters", params)
                out.put(JSONObject().put("type", "function").put("function", fn))
            }
            return out
        }
    }

    /** The CONFIRM questions asked this session: core action name -> the resolved args the yes is for. */
    private val asked = mutableMapOf<String, JSONObject>()

    /** Runs one tool call (blocking: off the main thread); the JSON for `tool_result`. */
    fun run(
        wireName: String,
        args: JSONObject,
    ): JSONObject {
        val name = SystemActions.resolve(wireName)?.name ?: wireName
        val yes = args.optBoolean("confirm")
        args.remove("confirm")
        val resolved = asked.remove(name)
        if (yes && resolved != null) return SystemActions.run(context, name, resolved, confirmed = true)
        val r = SystemActions.run(context, name, args)
        if (r.optBoolean("confirm")) {
            asked[name] = r.optJSONObject("args") ?: args
            return JSONObject().put("needs_confirm", true).put("say", r.optString("say"))
        }
        return r
    }
}
