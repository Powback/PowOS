package dev.omalauncher.devices

import android.content.Context
import android.util.Log
import org.json.JSONObject
import java.security.SecureRandom
import java.util.Base64
import java.util.concurrent.ConcurrentHashMap

/**
 * Find my device for every device signed in to the account, paired or not (docs/DEVICES.md "Ring and locate"; the user,
 * 11-29: "we should probably have that functionality on the devices app"). The asker seals a command - ring, ring_stop
 * or locate - with the account's drop key ([Drops], the same envelope as Send to my device) and the realm carries it as
 * a drop of kind "findmy" (PowStation enroll/powos-enroll.py: one device, memory only, 5 min); the target's [DropInbox]
 * picks it up, [FindMy] runs it, and the answer goes back to the asker the same way. Authorization is the account: only
 * its devices' realm tokens reach the realm and only they hold the drop key - no new token, no pairing.
 *
 * The bridge ("devices.findMy": the AI page's Devices tab and the Devices app's signed-in cards) waits a while for the
 * answer; a device that doesn't answer in time (asleep, off the network) still gets the command while the realm keeps
 * it, and the call says so ({pending: true}) instead of failing.
 */
object FindMyRemote {
    private const val TAG = "PowosFindMy"
    const val KIND = "findmy"
    const val TYPE = "findmy"
    val OPS = setOf("ring", "ring_stop", "locate")

    /** How long the asker waits for the answer: a locate's fix takes up to 10 s on top of the target's next poll. */
    private const val WAIT_RING_MS = 25_000L
    private const val WAIT_LOCATE_MS = 40_000L
    private const val STEP_MS = 1_500L
    private val rnd = SecureRandom()

    /** Answers by the id of the command they answer, until the asker takes them. */
    private val answers = ConcurrentHashMap<String, JSONObject>()

    // --- pure (FindMyRemoteTest)

    fun command(
        op: String,
        id: String,
        volume: Double? = null,
    ): JSONObject {
        require(op in OPS) { "no such Find my action: ${op.take(24)}" }
        return JSONObject().put("v", 1).put("op", op).put("id", id).also { j -> volume?.let { j.put("volume", it.coerceIn(0.0, 1.0)) } }
    }

    fun answer(
        re: String,
        result: JSONObject?,
        error: String?,
        code: String = "failed",
    ): JSONObject =
        JSONObject().put("v", 1).put("op", "answer").put("re", re).put("ok", error == null).also { j ->
            if (error == null) j.put("result", result ?: JSONObject()) else j.put("error", error).put("code", code)
        }

    /** A Find my item's JSON, or null when it isn't one. */
    fun parse(item: Drops.Item): JSONObject? =
        if (item.type != TYPE) null else runCatching { JSONObject(item.text) }.getOrNull()?.takeIf { it.optString("op").isNotBlank() }

    /** The realm's refusal in the asker's words: an older realm that doesn't carry Find my yet says so plainly. */
    fun refusalWords(why: String) =
        if (Regex("""kind: clip or send""").containsMatchIn(why)) "your PowStation doesn't carry Find my yet - it needs its update" else why

    // --- the asker

    /**
     * Ask [to] (a device id of this account) to [op]; blocking up to [WAIT_LOCATE_MS] - call it off the main thread.
     * -> {ok: true, result} (locate's result: FindMy.place's shape), or {pending: true} when it hasn't answered yet;
     * throws with the reason when it can't be asked or the device refused.
     */
    fun ask(
        c: Context,
        to: String,
        op: String,
        volume: Double? = null,
    ): JSONObject {
        val id = Base64.getUrlEncoder().withoutPadding().encodeToString(ByteArray(12).also { rnd.nextBytes(it) })
        val cmd = command(op, id, volume)
        val self = PowStation.realm(c, "state", null).optString("id")
        require(to.isNotBlank()) { "which device?" }
        require(to != self) { "this is this device" }
        when (val s = Drops.put(c, KIND, to, Drops.Item(TYPE, cmd.toString().toByteArray(), mime = "application/json"))) {
            is Drops.Sent.No -> throw IllegalStateException(refusalWords(s.why))
            is Drops.Sent.Ok -> Unit
        }
        val until = System.currentTimeMillis() + if (op == "locate") WAIT_LOCATE_MS else WAIT_RING_MS
        while (System.currentTimeMillis() < until) {
            runCatching { poll(c) }.onFailure { Log.w(TAG, "poll: $it") }
            answers.remove(id)?.let { a ->
                check(a.optBoolean("ok")) { a.optString("error").ifBlank { "it refused" } }
                return JSONObject().put("ok", true).put("result", a.optJSONObject("result") ?: JSONObject())
            }
            Thread.sleep(STEP_MS)
        }
        return JSONObject().put("pending", true).put("id", id)
    }

    // --- both ends: one look at what waits here

    /**
     * What waits for this device: answers are kept for their asker, commands run here (each on its own thread - a
     * locate takes up to 10 s) and answered. Taken off the realm before they run, so a command runs once.
     */
    @Synchronized
    fun poll(c: Context) {
        val waiting = Drops.waiting(c, KIND) ?: return
        waiting.forEach { handle(c, it) }
        if (answers.size > 64) answers.clear() // answers nobody waits for any more (the asker gave up)
    }

    private fun handle(
        c: Context,
        w: Drops.Waiting,
    ) {
        val item = Drops.take(c, w)
        Drops.done(c, w.id)
        val p = item?.let { parse(it) } ?: return
        if (p.optString("op") != "answer") return Thread({ run(c, w, p) }, "powos-findmy").apply { isDaemon = true }.start()
        p.optString("re").takeIf { it.isNotBlank() }?.let { answers[it] = p }
    }

    private fun run(
        c: Context,
        w: Drops.Waiting,
        p: JSONObject,
    ) {
        val re = p.optString("id")
        val a =
            try {
                Log.i(TAG, "${p.optString("op")} asked by ${w.fromName.ifBlank { w.from }}")
                answer(re, execute(c, p), null)
            } catch (e: DeviceActionError) {
                answer(re, null, e.message ?: "failed", e.code)
            } catch (e: Exception) {
                answer(re, null, e.message ?: "failed")
            }
        val sent = Drops.put(c, KIND, w.from, Drops.Item(TYPE, a.toString().toByteArray(), mime = "application/json"))
        if (sent is Drops.Sent.No) Log.w(TAG, "answer to ${w.from}: ${sent.why}")
    }

    private fun execute(
        c: Context,
        p: JSONObject,
    ): JSONObject =
        when (p.optString("op")) {
            "ring" -> FindMy.ring(c, if (p.has("volume")) p.optDouble("volume", 1.0) else 1.0)
            "ring_stop" -> FindMy.stop(c)
            "locate" -> FindMy.locate(c)
            else -> throw DeviceActionError("no op '${p.optString("op").take(24)}'", "bad-request")
        }
}
