package dev.omalauncher.system

import org.json.JSONArray
import org.json.JSONObject

/**
 * The swipe keyboard's AI reply button (android-app-dev projects/swipe-keyboard, ReplyDrafts.java): the keyboard asks
 * PowOS, through [KeyboardAiProvider] (content://com.powos.app.keyboardai, ContentResolver.call), for a screenshot of
 * the app it types into and a few reply variations drafted from that screenshot, the user's voice note (transcribed by
 * the keyboard on the fleet voice path) and the field's context. The keyboard holds no key and never sees a model:
 * PowOS runs `powos manager --drafts` (lib/ai/manager/reply_drafts.py) in PowOS Linux, signed in exactly like the AI
 * chat (the fleet endpoint's claude-auth tenant, or this device's own Claude login).
 *
 * Contract v1 - every call's arg is a JSON object, every answer a Bundle with one string "json" ({"ok": true, ...} or
 * {"ok": false, "error": <word>, "why": <text>}):
 *  - probe   {}                                    -> {"capture": "root"|"accessibility"|"share"|"live"|"none",
 *                                                      "access": "restricted"|"off"|null, "ai": bool,
 *                                                      "secure": bool|null}; "access" (capture "none" only): whether
 *                                                      Android's restricted settings block PowOS's accessibility
 *                                                      toggle ([KeyboardAccess]) - the keyboard's setup steps follow it
 *  - capture {"imeTop": px, "screenH": px}         -> {"shot": id, "w", "h", "via"}; errors secure / needs-access
 *                                                      (+ "access") / failed. Taken only on this explicit call; kept in
 *                                                      memory only ([Shots], never written to disk) for [SHOT_TTL_MS]
 *  - drafts  {"shot", "transcript", "text", "app", "hint", "inputType", "imeOptions", "n", "avoid": [..]}
 *                                                   -> {"variations": [...], "model", "learn": bool, "rid"?}; errors
 *                                                      expired / ai / model / no-reply / timeout / cancelled / signin /
 *                                                      relogin / install. "rid" only while learning (below)
 *  - outcome {"rid", "action": picked|more|dismissed, "picked", "final", "sent", "inputType", "imeOptions"}
 *                                                   -> {} at once; PowOS records it in the background (`powos manager
 *                                                      --kb-outcome`, lib/ai/manager/reply_learn.py: text only, the
 *                                                      Keyboard AI app's database) - how the drafts learn the user's
 *                                                      style. Never for password / incognito fields ([outcomeRequest])
 *  - cancel  {"shot"}                              -> {} the shot's running draft killed, the shot dropped
 *  - release {"shot"}                              -> {} the shot dropped (chips dismissed)
 *  - voice.settings {}                             -> {"engine", "offline"}: Settings > voice's dictation ([voiceSettings])
 *
 * Chat (the keyboard's chat panel): the SAME PowOS AI conversation the AI page shows ([dev.omalauncher.PowosAiChat]: the
 * manager, which has the board and comms tools). Cursors count the conversation's items ([chatPage]):
 *  - chat.send    {"text"}                         -> {"turn": cursor, "queued": bool}; "turn" is where the turn's items
 *                                                      start (queued: a turn is under way, this one follows it)
 *  - chat.poll    {"after": cursor, "epoch"?, "turn"?} -> {"messages": [{"kind", "text", ...}], "next", "epoch",
 *                                                      "reset", "busy", "done", "stopped"}; "reset": the cursor was for
 *                                                      another conversation (or trimmed away) - the messages are the
 *                                                      latest [CHAT_PAGE] instead; "stopped": a stop after "turn"
 *  - chat.stop    {}                               -> {"stopping": bool} (`powos manager --stop`, as the AI page's stop)
 *  - chat.history {"n"}                            -> as chat.poll, the last n (at most [CHAT_PAGE]) messages
 *
 * Who may call ([admit]): the swipe keyboard signed with [KEYBOARD_SIGNER] while it is the current input method, PowOS
 * itself, and root/shell (which can screencap anyway - the device check calls `content call` from adb).
 *
 * Screenshot paths ([KeyboardAiProvider.capture]): rooted - PowOS's su runs `screencap` (after `dumpsys window` says the
 * focused window isn't FLAG_SECURE); no root - PowOS's accessibility service [KeyboardShotService]
 * (AccessibilityService.takeScreenshot, API 30+, enabled once by the user in Android's accessibility settings), else a
 * screen share the user granted from the keyboard ([KeyboardShare], once or for the session), else the
 * live mode's MediaProjection frame when live mode is on ([dev.omalauncher.assist.LiveCapture], its own one-time
 * consent). The keyboard's own rows are cropped off ([cropBottom]); a blacked-out capture (a secure window) is refused.
 */
object KeyboardAi {
    const val AUTHORITY = "com.powos.app.keyboardai"
    const val CONTRACT = 1

    /**
     * SHA-256 of the swipe keyboard's signing certificate: android-app-dev's build key, the one every published build
     * carries and [DefaultKeyboard]'s gate keeps the installed keyboard on.
     */
    const val KEYBOARD_SIGNER = "d284eb721ece90e21d6344ce0cb9a746ab915e4495bb2e00927bd111ab399ae2"

    const val SHOT_TTL_MS = 180_000L
    const val ROOT_UID = 0
    const val SHELL_UID = 2000

    /**
     * Who is calling: its uid, the packages of that uid, their certificates as lowercase SHA-256 hex, and the current
     * input method (Settings.Secure.DEFAULT_INPUT_METHOD, "pkg/.Service").
     */
    data class Caller(
        val uid: Int,
        val packages: List<String>,
        val signers: Set<String>,
        val currentIme: String?,
    )

    /** Why [caller] may not use the button (null: it may); [myUid] is PowOS's own. */
    fun admit(
        caller: Caller,
        myUid: Int,
    ): String? =
        when {
            caller.uid == myUid || caller.uid == ROOT_UID || caller.uid == SHELL_UID -> null
            DefaultKeyboard.PACKAGE !in caller.packages -> "only PowOS's keyboard may ask (uid ${caller.uid}: ${caller.packages.joinToString()})"
            KEYBOARD_SIGNER !in caller.signers -> "the keyboard isn't signed with PowOS's keyboard key"
            caller.currentIme?.substringBefore('/') != DefaultKeyboard.PACKAGE -> "the keyboard isn't the current input method"
            else -> null
        }

    /**
     * Whether `dumpsys window windows` says the focused window is FLAG_SECURE (null: no focused window found). Reads the
     * "Window #N Window{h u0 name}:" blocks, their `fl=` flag lines (not `pfl=`), and mCurrentFocus.
     */
    fun focusedWindowSecure(dump: String): Boolean? {
        val header = Regex("""Window #\d+ (Window\{[^}]+\})""")
        val focus = Regex("""mCurrentFocus=(Window\{[^}]+\})""").find(dump)?.groupValues?.get(1) ?: return null
        val secure = HashMap<String, Boolean>()
        var current: String? = null
        for (line in dump.lineSequence()) {
            header.find(line)?.let {
                current = it.groupValues[1]
                secure.putIfAbsent(it.groupValues[1], false)
            }
            val w = current ?: continue
            Regex("""(?<![A-Za-z])fl=(.*)""").find(line)?.let { m ->
                // Flags run until the next key=value (pfl=, vsysui=, ...).
                val flags = m.groupValues[1].split(' ').takeWhile { '=' !in it }
                if ("SECURE" in flags) secure[w] = true
            }
        }
        return secure[focus] ?: false
    }

    /** True when a capture is (almost) all black: what a FLAG_SECURE window becomes in a screenshot. [argb] samples. */
    fun blackedOut(argb: IntArray): Boolean {
        if (argb.isEmpty()) return true
        val dark =
            argb.count {
                (it shr 16 and 0xff) < 10 && (it shr 8 and 0xff) < 10 && (it and 0xff) < 10
            }
        return dark >= argb.size * 0.98
    }

    /**
     * Rows of a [bitmapH]-tall capture to keep: those above the keyboard. [imeTop] is the keyboard window's top on a
     * [screenH]-tall screen (the keyboard's own coordinates); the capture may be scaled (live mode's third). Invalid
     * input keeps everything.
     */
    fun cropBottom(
        bitmapH: Int,
        imeTop: Int,
        screenH: Int,
    ): Int {
        if (imeTop <= 0 || screenH <= 0 || imeTop >= screenH) return bitmapH
        return (bitmapH.toLong() * imeTop / screenH).toInt().coerceIn(1, bitmapH)
    }

    /** Every method the provider answers; each one goes through [gate] first. */
    val METHODS =
        setOf(
            "probe", "capture", "drafts", "outcome", "cancel", "release", "chat.send", "chat.poll", "chat.stop", "chat.history",
            "clip.push", "clip.offered", "clip.image", "clip.switch", "voice.settings",
        )

    /**
     * voice.settings {} -> {"engine": "gpu"|"gpu-http"|"on-device", "offline": "ask"|"on-device"|"error"}: Settings >
     * voice's STT engine and its when-unreachable choice, from the shell's store [speech] (shell-data/speech.json,
     * shell/state.ts) - the keyboard's dictation follows them.
     */
    fun voiceSettings(speech: JSONObject?): JSONObject {
        val engine = speech?.optString("engine").orEmpty()
        val offline = speech?.optString("offline").orEmpty()
        return ok()
            .put("engine", if (engine == "ondevice" || engine == "on-device") "on-device" else if (engine == "gpu-http") "gpu-http" else "gpu")
            .put("offline", if (offline == "on-device" || offline == "error") offline else "ask")
    }

    /** The most messages one chat.poll / chat.history answers. */
    const val CHAT_PAGE = 50

    /** The longest message the keyboard may send. */
    const val CHAT_MAX_TEXT = 8000

    /** The conversation as the keyboard's chat reads it: [PowosAiChat]'s items ([PowosAiChat.Item.json]) and state. */
    data class ChatState(
        val items: List<JSONObject>,
        /** Items dropped off the head ([PowosAiChat.trimmed]): item i is at cursor trimmed + i. */
        val trimmed: Int,
        /** The conversation shown ([PowosAiChat.epoch]). */
        val epoch: Int,
        val busy: Boolean,
        val queued: Int,
    ) {
        val end get() = trimmed + items.size

        fun at(cursor: Int) = items[cursor - trimmed]
    }

    /** The keyboard's place: messages after [after] (< 0: just the last [last]), in conversation [epoch], its [turn]. */
    data class ChatCursor(
        val after: Int = -1,
        val epoch: Int = -1,
        val turn: Int = -1,
        val last: Int = CHAT_PAGE,
    ) {
        fun stale(s: ChatState) = after >= 0 && (epoch != s.epoch || after < s.trimmed || after > s.end)
    }

    /** One chat.poll / chat.history answer (contract above). "done": no turn under way or waiting. */
    fun chatPage(
        s: ChatState,
        c: ChatCursor,
    ): JSONObject {
        val reset = c.stale(s)
        val msgs = JSONArray()
        for (i in chatFrom(s, c, reset) until s.end) msgs.put(s.at(i))
        return ok()
            .put("messages", msgs)
            .put("next", s.end)
            .put("epoch", s.epoch)
            .put("reset", reset)
            .put("busy", s.busy)
            .put("done", !s.busy && s.queued == 0)
            .put("stopped", chatStopped(s, c))
    }

    private fun chatFrom(
        s: ChatState,
        c: ChatCursor,
        reset: Boolean,
    ) = if (c.after < 0 || reset) maxOf(s.trimmed, s.end - c.last.coerceIn(0, CHAT_PAGE)) else maxOf(c.after, s.end - CHAT_PAGE)

    /** A "stopped" note after the keyboard's turn (same conversation only). */
    private fun chatStopped(
        s: ChatState,
        c: ChatCursor,
    ) = c.turn >= 0 && c.epoch == s.epoch &&
        (maxOf(c.turn, s.trimmed) until s.end).any { s.at(it).let { o -> o.optString("kind") == "note" && o.optString("text") == "stopped" } }

    /** What chat.send passes on: the text trimmed, null when there's nothing to send. */
    fun chatText(ask: JSONObject): String? = ask.optString("text").trim().take(CHAT_MAX_TEXT).takeIf { it.isNotEmpty() }

    /** The refusal for [method] from [caller] (null: go ahead): the same [admit] for every method, new ones included. */
    fun gate(
        method: String,
        caller: Caller,
        myUid: Int,
    ): JSONObject? {
        val why = admit(caller, myUid) ?: return if (method in METHODS) null else error("bad-request", "no method $method")
        return error("denied", why)
    }

    /**
     * A password field (text, web, visible, numeric PIN) or an incognito one (IME_FLAG_NO_PERSONALIZED_LEARNING): the
     * keyboard's ReplyDrafts.isPrivateField - nothing is learned from those.
     */
    fun privateField(
        inputType: Int,
        imeOptions: Int,
    ): Boolean {
        val cls = inputType and 0xF
        val variation = inputType and 0xFF0
        return (cls == 1 && variation in setOf(0x80, 0x90, 0xE0)) || (cls == 2 && variation == 0x10) || (imeOptions and 0x1000000) != 0
    }

    private val ACTIONS = setOf("picked", "more", "dismissed")

    /** The keyboard's outcome report as `powos manager --kb-outcome` reads it; null: not one, or a private field. */
    fun outcomeRequest(ask: JSONObject): JSONObject? {
        val rid = ask.optString("rid")
        val action = ask.optString("action")
        if (rid.isEmpty() || rid.length > 100 || action !in ACTIONS) return null
        if (privateField(ask.optInt("inputType"), ask.optInt("imeOptions"))) return null
        return JSONObject()
            .put("v", CONTRACT)
            .put("rid", rid)
            .put("action", action)
            .put("picked", ask.optInt("picked", -1))
            .put("final", if (action == "picked") ask.optString("final").take(2000) else "")
            .put("sent", ask.optBoolean("sent"))
            .put("inputType", ask.optInt("inputType"))
            .put("imeOptions", ask.optInt("imeOptions"))
    }

    /** The JSON request `powos manager --drafts` reads (reply_drafts.py's contract v1) from the keyboard's [ask]. */
    fun guestRequest(
        ask: JSONObject,
        imageB64: String,
    ): JSONObject {
        val avoid = JSONArray()
        ask.optJSONArray("avoid")?.let { a -> for (i in 0 until minOf(a.length(), 10)) a.optString(i).takeIf { it.isNotBlank() }?.let(avoid::put) }
        return JSONObject()
            .put("v", CONTRACT)
            .put("image", imageB64)
            .put("mime", "image/jpeg")
            .put("transcript", ask.optString("transcript").take(2000))
            .put("text", ask.optString("text").take(2000))
            .put("app", ask.optString("app").take(200))
            .put("hint", ask.optString("hint").take(200))
            .put("inputType", ask.optInt("inputType"))
            .put("imeOptions", ask.optInt("imeOptions"))
            .put("n", ask.optInt("n", 3).coerceIn(1, 5))
            .put("avoid", avoid)
            .put("session", ask.optString("shot").take(100))
    }

    /** The guest's answer (its last JSON line) as the keyboard's answer; anything else is a "model" error. */
    fun guestAnswer(
        out: String,
        exit: Int,
    ): JSONObject {
        val line = out.lineSequence().map { it.trim() }.lastOrNull { it.startsWith("{") }
        val o = line?.let { runCatching { JSONObject(it) }.getOrNull() }
        if (o == null || !o.has("ok")) return error("model", "PowOS AI answered nothing (exit $exit)${out.trim().takeLast(200).let { if (it.isEmpty()) "" else ": $it" }}")
        if (o.optBoolean("ok")) {
            val v = o.optJSONArray("variations")
            if (v == null || v.length() == 0) return error("no-reply", "no variations")
        }
        return o
    }

    fun ok(): JSONObject = JSONObject().put("ok", true)

    fun error(
        word: String,
        why: String,
    ): JSONObject = JSONObject().put("ok", false).put("error", word).put("why", why)

    /** Screenshots between the keyboard's capture and its last draft: in memory only, gone after [SHOT_TTL_MS]. */
    class Shots(private val now: () -> Long = System::currentTimeMillis) {
        private class Shot(
            val jpeg: ByteArray,
            val at: Long,
        )

        private val shots = HashMap<String, Shot>()
        private var serial = 0L

        @Synchronized fun put(jpeg: ByteArray): String {
            expire()
            val id = "s${now()}-${++serial}"
            shots[id] = Shot(jpeg, now())
            return id
        }

        @Synchronized fun get(id: String): ByteArray? {
            expire()
            return shots[id]?.jpeg
        }

        @Synchronized fun drop(id: String) {
            shots.remove(id)
        }

        @Synchronized fun size(): Int {
            expire()
            return shots.size
        }

        private fun expire() {
            val t = now()
            shots.entries.removeAll { t - it.value.at > SHOT_TTL_MS }
        }
    }
}
