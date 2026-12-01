package dev.omalauncher.system.actions

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject

/**
 * The phone's own functions as one tool list (docs/VOICE.md "Native tools: better than Siri"): every brain - the Local
 * voice LLM through VoiceSession, the Manager/Claude through the App API's "system" app, Automations - calls the same
 * actions by name with JSON args. No root anywhere: each action uses what a normal app may do, and says plainly what it
 * could not (a missing permission, no notification access).
 *
 * Each action has a JSON schema ([SystemAction.schema]), a spoken line for what it did ([Done.say]), an undo where one
 * exists ([Done.undo]: another action + its args), and a safety class:
 *  - READ: runs at once (read my notifications, what's playing);
 *  - WRITE: runs at once and can be undone or is harmless (pause, open an app, copy);
 *  - CONFIRM: never runs without the user's yes - the first call answers {confirm: true, say: "Call Anna Berg?",
 *    args: <resolved>}; the caller asks, then calls again with confirmed = true and those resolved args, so the yes is
 *    for exactly the contact / message the question named (a fuzzy name is never re-resolved after the yes).
 *
 * Groups add their actions in their own file (CommsActions, MediaActions, AppsActions, NavActions); [all] joins them.
 *
 * Names: one style, snake_case ("phone_call", "alarm_set"), so every brain sees the same names (OpenAI function names
 * allow no dots). The older dotted names ("phone.call") and VoiceSession's old wire form ("phone__call") still run:
 * [resolve] maps them.
 */
enum class Safety(
    /** The App API safety class (tools/app-api/schema): CONFIRM maps to "spend", the class that needs --confirm. */
    val appcap: String,
) {
    READ("read"),
    WRITE("reversible-write"),
    CONFIRM("spend"),
}

/** What an action did: the spoken line, data for the brain, and how to undo it (null: no undo). */
class Done(
    val say: String,
    val data: JSONObject = JSONObject(),
    val undo: Pair<String, JSONObject>? = null,
)

/** The question a CONFIRM action asks, with its args resolved (the exact target the yes is for). */
class Ask(
    val say: String,
    val args: JSONObject,
)

/** Refused for a reason the user should hear ("no notification access - allow it in Settings"). */
class ActionError(
    message: String,
) : Exception(message)

abstract class SystemAction(
    val name: String,
    val summary: String,
    val safety: Safety,
    /** JSON schema properties: {"to": {"type": "string", "description": ...}}. */
    private val props: String = "{}",
    val required: List<String> = emptyList(),
) {
    fun schema(): JSONObject =
        JSONObject().put("type", "object").put("properties", JSONObject(props)).put("required", JSONArray(required))

    /** CONFIRM actions: the question and the resolved args (throw [ActionError] when nothing matches). */
    open fun ask(
        c: Context,
        args: JSONObject,
    ): Ask = Ask(summary, args)

    abstract fun run(
        c: Context,
        args: JSONObject,
    ): Done
}

object SystemActions {
    val all: Map<String, SystemAction> by lazy {
        (CommsActions.list + MediaActions.list + AppsActions.list + NavActions.list + dev.omalauncher.systemtools.SystemToolActions.list).associateBy { it.name }
    }

    /** [name] or one of its older spellings ("phone.call", "phone__call") -> the action; null: no such action. */
    fun resolve(name: String): SystemAction? = all[name] ?: all[name.replace("__", "_").replace('.', '_')]

    /** The tool list: [{name, summary, safety, input_schema}] (App API spec, VoiceAgent's client tools, MCP). */
    fun schemas(): JSONArray =
        JSONArray().apply {
            all.values.forEach { a ->
                put(JSONObject().put("name", a.name).put("summary", a.summary).put("safety", a.safety.appcap).put("input_schema", a.schema()))
            }
        }

    /**
     * Runs [name] (blocking: call it off the main thread). {ok, say, data, undo?} when it ran; {ok: false, confirm: true,
     * say, args} when it needs the yes first; {ok: false, error, say} when it couldn't.
     */
    fun run(
        c: Context,
        name: String,
        args: JSONObject,
        confirmed: Boolean = false,
    ): JSONObject {
        val a = resolve(name) ?: return fail("there's no phone action called $name")
        a.required.firstOrNull { args.optString(it).isBlank() }?.let { return fail("${a.name} needs $it") }
        return try {
            if (a.safety == Safety.CONFIRM && !confirmed) {
                val q = a.ask(c, args)
                return JSONObject().put("ok", false).put("confirm", true).put("say", q.say).put("args", q.args)
            }
            val d = a.run(c, args)
            JSONObject().put("ok", true).put("say", d.say).put("data", d.data).apply {
                d.undo?.let { (n, u) -> put("undo", JSONObject().put("action", n).put("args", u)) }
            }
        } catch (e: ActionError) {
            fail(e.message.orEmpty())
        } catch (e: SecurityException) {
            fail("PowOS isn't allowed to do that: ${e.message}")
        }
    }

    internal fun fail(why: String): JSONObject = JSONObject().put("ok", false).put("error", why).put("say", why)
}
