package dev.omalauncher.ui

import android.content.Context
import dev.omalauncher.system.actions.SystemActions
import org.json.JSONArray
import org.json.JSONObject

/**
 * A voice conversation's phone tools (docs/VOICE.md "Native tools"; VoiceAgent docs/PROTOCOL.md "Phone tools"): the
 * one system-actions core ([SystemActions]) as the session's `tools`, and each `tool_call` run through it as
 * consumer "voice". No catalog of its own: names and schemas come from the core at runtime.
 *
 * Tool names: the core's "phone.call" is sent as "phone__call" (function names allow [a-zA-Z0-9_-] only).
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
        fun wire(name: String) = name.replace(".", "__")

        fun core(name: String) = name.replace("__", ".")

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
                val fn = JSONObject().put("name", wire(a.getString("name"))).put("description", a.optString("summary")).put("parameters", params)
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
        val name = core(wireName)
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
