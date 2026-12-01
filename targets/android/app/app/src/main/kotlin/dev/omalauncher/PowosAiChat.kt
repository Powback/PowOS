package dev.omalauncher

import android.content.Context
import android.util.Log
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import dev.omalauncher.linux.Guest
import org.json.JSONObject
import java.io.File
import java.util.concurrent.TimeUnit

/**
 * The phone's conversation with PowOS AI: PowOS's persistent manager (`powos manager`, lib/ai/manager), one turn at a
 * time over its normalized event stream (`--once-stdin --json-events`: assistant / tool_use / tool_result / turn_done),
 * the same stream the KDE desktop's manager widget draws. The manager keeps the conversation (it resumes its session
 * for the home directory, the one `powos manager` in a terminal there continues); this keeps what the phone showed,
 * so the chat reopens where it was.
 */
object PowosAiChat {
    private const val TAG = "PowosAiChat"
    private const val KEEP = 300

    /** `powos manager`'s status when it isn't signed in (lib/ai/manager/manager.sh). */
    private const val SIGNIN_EXIT = 4
    /** How long a stop waits for `powos manager --stop` to end the turn before the turn's process is destroyed. */
    private const val STOP_GRACE_MS = 5000L

    sealed class Item {
        abstract fun json(): JSONObject

        data class User(val text: String) : Item() {
            override fun json() = JSONObject().put("kind", "user").put("text", text)
        }

        data class Assistant(val text: String) : Item() {
            override fun json() = JSONObject().put("kind", "assistant").put("text", text)
        }

        /** A tool the agent used; [ok] null while it runs; [out] the head of what it returned (the chat's card shows it expanded). */
        data class Tool(val name: String, val hint: String, val ok: Boolean? = null, val out: String = "") : Item() {
            override fun json() =
                JSONObject().put("kind", "tool").put("name", name).put("hint", hint).put("ok", ok ?: JSONObject.NULL)
                    .apply { if (out.isNotEmpty()) put("out", out) }
        }

        data class Note(val text: String, val error: Boolean = false) : Item() {
            override fun json() = JSONObject().put("kind", "note").put("text", text).put("error", error)
        }

        companion object {
            fun from(o: JSONObject): Item? =
                when (o.optString("kind")) {
                    "user" -> User(o.optString("text"))
                    "assistant" -> Assistant(o.optString("text"))
                    "tool" -> Tool(o.optString("name"), o.optString("hint"), if (o.isNull("ok")) null else o.optBoolean("ok"), o.optString("out"))
                    "note" -> Note(o.optString("text"), o.optBoolean("error"))
                    else -> null
                }
        }
    }

    val items = mutableStateListOf<Item>()

    /**
     * Where [items] stand for a reader outside the page (the keyboard's chat, [dev.omalauncher.system.KeyboardAi.chatPage]):
     * [epoch] changes when another conversation's items are shown (load, a thread opened/closed), [trimmed] counts the
     * items dropped off the head since then ([KEEP]), so `trimmed + index` is a cursor that stays put.
     */
    var epoch = 0
        private set
    var trimmed = 0
        private set

    /** A message sent while a turn was under way: it waits here, in order, and becomes the next turn ([send]). */
    data class Queued(val id: Long, val text: String, val prompt: String, val at: Long = System.currentTimeMillis()) {
        fun json() = JSONObject().put("id", id).put("text", text)
    }

    /** What the user sent mid-turn, oldest first: every chat shows it (dimmed, cancellable) until its turn starts. */
    val queued = mutableStateListOf<Queued>()
    private var queuedId = 0L
    var busy by mutableStateOf(false)
        private set

    /**
     * The stop button was tapped (the pill's send turns into it while a turn runs: shell bar.tsx): `powos manager --stop`
     * is ending the turn under way. Cleared when the turn ends, which then says "stopped" (not an error).
     */
    var stopping by mutableStateOf(false)
        private set

    /** The turn under way's process (the guest's `su`/engine wrapper): destroyed if `--stop` didn't end it in time. */
    @Volatile private var turnProcess: Process? = null

    /**
     * How the manager's claude is signed in (`powos manager --auth`): "endpoint" (the owner's devices: the machine's
     * fleet endpoint, unchanged), "login" (Claude Code's own login in the image: the buyer's account), "signin" (neither:
     * the page shows Sign in to Claude, whose terminal runs `powos manager --signin`), "install" (the manager's claude
     * isn't installed, whatever the sign-in: the page's Install Claude, ClaudeInstall), "" not known yet. The credentials
     * stay in the image; this only ever sees the word.
     */
    var auth by mutableStateOf("")
        private set
    private var authAsking = false
    private var file: File? = null
    private var appContext: Context? = null

    /**
     * A conversation of its own beside the manager's main one: [dir] (under ~) is its working directory - the manager
     * keeps one session per directory, so a fresh dir is a fresh thread, not the main one's busy history. [kind] "app":
     * building a PowOS app (the shell shows its steps as such). Its items are kept in their own file; the chat shows the
     * thread while it's open, the main conversation again once it's closed.
     */
    data class Thread(val dir: String, val title: String, val kind: String) {
        fun json() = JSONObject().put("dir", dir).put("title", title).put("kind", kind)
    }

    var thread by mutableStateOf<Thread?>(null)
        private set

    /** Mail came for the manager while a turn was under way: its turn follows that one. */
    private var inboxWaiting = false

    fun load(context: Context) {
        if (appContext == null) appContext = context.applicationContext
        if (file != null) return
        thread =
            runCatching {
                JSONObject(threadFile(context).readText()).let { Thread(it.getString("dir"), it.getString("title"), it.optString("kind")) }
            }.getOrNull()
        show(context)
        checkAuth()
        main.postDelayed(authPoll, AUTH_POLL_MS)
    }

    /** The login can lapse with nothing on screen (a refresh failing on the authority): asked again now and then. */
    private const val AUTH_POLL_MS = 10 * 60_000L
    private val authPoll: Runnable =
        object : Runnable {
            override fun run() {
                checkAuth()
                main.postDelayed(this, AUTH_POLL_MS)
            }
        }

    /**
     * Asks the image how the manager is signed in, into [auth] (a background thread; one ask at a time).
     *
     * A call while an ask runs is not dropped: it asks once more after it (issue #3, S25: the sign-in's checkAuth came
     * while the page-show ask, started before the credentials were written, was still running; that one answered
     * "signin" and the new one was skipped, so the page said "not signed in" until a force-stop). An ask that hangs
     * (the image still starting, a stuck python3) is killed after [AUTH_ASK_MS], so it can never block every later ask.
     */
    fun checkAuth() {
        if (!Guest.enabled) return
        if (authAsking) {
            authAgain = true
            return
        }
        authAsking = true
        authAgain = false
        Thread({
            val word = askAuth()
            post {
                authAsking = false
                if (word.isNotEmpty()) authIs(word)
                ClaudeInstall.authAnswered(word)
                if (authAgain) checkAuth()
            }
        }, "powos-ai-auth").start()
    }

    /** `powos manager --auth`'s word ("" when it failed or hung past [AUTH_ASK_MS]); blocks, a background thread's. */
    private fun askAuth(): String =
        runCatching {
            val p = Guest.process("exec powos manager --auth", mergeErrors = false).start()
            p.outputStream.close()
            val out = StringBuilder()
            val reader =
                Thread({
                    val text = runCatching { p.inputStream.bufferedReader().readText() }.getOrDefault("")
                    synchronized(out) { out.append(text) }
                }, "powos-ai-auth-out")
            reader.start()
            if (!p.waitFor(AUTH_ASK_MS, TimeUnit.MILLISECONDS)) {
                p.destroyForcibly()
                Log.w(TAG, "auth check timed out after $AUTH_ASK_MS ms")
            }
            reader.join(1_000)
            authWord(synchronized(out) { out.toString() })
        }.getOrElse {
            Log.w(TAG, "auth check failed", it)
            ""
        }

    /** A checkAuth that came while one ran: asked again once that one answers. */
    private var authAgain = false

    /** `powos manager --auth` answers in well under a second (fleet_login.py's authority call is capped at 12 s). */
    private const val AUTH_ASK_MS = 20_000L

    /**
     * A terminal ended (ShellTerminals): when the manager isn't signed in, how it is signed in is asked again - a sign-in
     * done in a terminal (`claude` /login, `powos manager --signin`) wrote the credentials but nothing re-asked, so the
     * launcher kept "not signed in to Claude" (issue #1). The answer reaches the page as ai.changed.
     */
    fun terminalEnded() {
        if (recheckAfterTerminal(auth)) checkAuth()
    }

    /** Signed in already (the fleet endpoint, the image's login): a terminal ending changes nothing. */
    fun recheckAfterTerminal(auth: String) = auth != "endpoint" && auth != "login"

    /** Settings > AI's Sign out: Claude Code's own logout in the image (never the endpoint's), then [auth] again. */
    fun signOut() {
        if (!Guest.enabled) return
        Thread({
            runCatching { Guest.process("exec powos manager --signout", mergeErrors = true).start().apply { outputStream.close() }.waitFor() }
                .onFailure { Log.w(TAG, "sign out failed", it) }
            post { checkAuth() }
        }, "powos-ai-signout").start()
    }

    /**
     * The sign-in state changed: "relogin" (the login is missing or can't refresh - the fleet tenant's, or this image's
     * own) and "signin" ask ClaudeSignIn for the details, which posts "Claude sign-in needed - <tenant>" once per need.
     */
    private fun authIs(word: String) {
        auth = word
        if (word == "relogin" || word == "signin") ClaudeSignIn.refresh(appContext.takeIf { word == "relogin" })
    }

    /** `powos manager --auth`'s word from its output; "" for anything else (an older image without the flag). */
    fun authWord(out: String): String = out.lineSequence().map { it.trim() }.lastOrNull { it.isNotEmpty() }?.takeIf { it in AUTH_WORDS } ?: ""

    private val AUTH_WORDS = setOf("endpoint", "login", "signin", "relogin", "install")

    /** The words a turn's status 4 already explains (manager.sh: the page shows that state, not an error line). */
    private val NOT_READY = setOf("relogin", "signin", "install")

    private fun threadFile(context: Context) = File(context.filesDir, "powos-ai/thread.json")

    /** The open thread's items (or the main conversation's) into [items]. */
    private fun show(context: Context) {
        val t = thread
        val f = if (t == null) File(context.filesDir, "powos-ai/chat.jsonl") else File(context.filesDir, "powos-ai/threads/${t.dir.replace('/', '_')}.jsonl")
        file = f
        epoch++
        trimmed = 0
        items.clear()
        runCatching {
            f.readLines().mapNotNull { runCatching { Item.from(JSONObject(it)) }.getOrNull() }
        }.getOrNull()?.let { items.addAll(it) }
    }

    /**
     * "Create app": a fresh thread in a new directory (~/Projects/new-app-<time>), its first turn [description] wrapped
     * in what building a PowOS app takes (powos app new / install). False while a turn is under way.
     */
    fun newApp(
        context: Context,
        description: String,
    ): Boolean {
        load(context)
        if (busy || description.isBlank() || !Guest.enabled) return false
        val stamp = java.text.SimpleDateFormat("yyMMdd-HHmmss", java.util.Locale.ROOT).format(java.util.Date())
        open(context, Thread("Projects/new-app-$stamp", "New app", "app"))
        send(context, description.trim(), dev.omalauncher.linux.newAppPrompt(description.trim()))
        return true
    }

    /** Back to the main conversation (the thread's files and its directory stay). False while a turn is under way. */
    fun closeThread(context: Context): Boolean {
        load(context)
        if (busy) return false
        open(context, null)
        if (inboxWaiting) {
            inboxWaiting = false
            inboxArrived(context)
        }
        return true
    }

    private fun open(
        context: Context,
        t: Thread?,
    ) {
        thread = t
        val f = threadFile(context)
        runCatching {
            f.parentFile?.mkdirs()
            if (t == null) f.delete() else f.writeText(t.json().toString())
        }
        show(context)
    }

    /** Sends [text] to the manager: one turn, its events into [items] as they come. */
    fun send(
        context: Context,
        text: String,
        /** What the manager gets, if not [text] as shown (a "create app" request wrapped in its instructions). */
        asked: String? = null,
    ) {
        load(context)
        val shown = text.trim()
        val prompt = asked ?: shown
        if (shown.isEmpty()) return
        // Mid-turn: queued (shown in every chat at once), sent when the turn under way ends - before the inbox's.
        if (busy) {
            queued.add(Queued(++queuedId, shown, prompt))
            return
        }
        add(Item.User(shown))
        if (!Guest.enabled) {
            add(Item.Note("PowOS AI runs in PowOS Linux, which ${Guest.NEEDS_IMAGE}.", error = true))
            return
        }
        busy = true
        Thread({ turn(prompt) }, "powos-ai").start()
    }

    /**
     * A spoken turn (the side button's assistant talking to VoiceAgent, shell/ui/assistvoice.tsx) into the conversation
     * as it was said - nothing is asked, the voice brain already answered - so it reads and continues like a typed one.
     */
    fun record(
        context: Context,
        user: String,
        reply: String,
    ) {
        load(context)
        if (user.isBlank()) return
        add(Item.User(user.trim()))
        if (reply.isNotBlank()) add(Item.Assistant(reply.trim()))
    }

    /**
     * Stops the turn under way (the chat's stop button): `powos manager --stop` in PowOS, which ends claude and what it
     * started; what it answered so far stays, a "stopped" line follows. Not ended within [STOP_GRACE_MS] (an old
     * PowOS without --stop, a wedged broker): the turn's process is destroyed. Queued messages still go after it.
     */
    fun stop() {
        if (!busy || stopping) return
        stopping = true
        Thread({
            val said = StringBuilder()
            val rc = runCatching { Guest.run("powos manager --stop") { said.appendLine(it) } }.getOrElse { -1 }
            Log.i(TAG, "stop: rc=$rc ${said.toString().trim()}")
            java.lang.Thread.sleep(STOP_GRACE_MS)
            if (stopping) turnProcess?.let { Log.w(TAG, "stop: turn still running, destroying it"); it.destroyForcibly() }
        }, "powos-ai-stop").start()
    }

    /** Takes a queued message back before its turn starts: it's never sent. */
    fun unqueue(id: Long) {
        queued.removeAll { it.id == id }
    }

    /** A mail an agent sent the user, opened from its notification: in the chat, so it's read where it was opened. */
    fun mail(
        context: Context,
        from: String,
        text: String,
    ) {
        load(context)
        add(Item.Note("mail from $from: $text"))
    }

    /**
     * Mail arrived in the manager's comms inbox (comms' agent-wake/manager-* marker, [Wake]): one turn made of it
     * (`--once-inbox`), now or once the one under way ends - this chat runs the manager a turn at a time, so between
     * turns nothing else would read the inbox and an agent's message waited for the user's next one.
     */
    fun inboxArrived(context: Context) {
        load(context)
        if (!Guest.enabled) return
        // A thread is open: the inbox's turn is the main conversation's, once the thread is closed.
        if (busy || thread != null) {
            inboxWaiting = true
            return
        }
        busy = true
        Thread({ turn(null) }, "powos-ai-inbox").start()
    }

    /** One turn: [prompt] the user's, or null for the inbox's (nothing waiting there: no turn, nothing said). */
    /** Everything sent mid-turn becomes ONE next turn, in queue order; each prompt keeps its send time. */
    private fun sendQueued(): Boolean {
        val all = queued.toList()
        if (all.isEmpty()) return false
        queued.clear()
        val ctx = appContext ?: return true
        if (all.size == 1) {
            send(ctx, all[0].text, all[0].prompt)
            return true
        }
        val fmt = java.text.SimpleDateFormat("HH:mm", java.util.Locale.getDefault())
        val text = all.joinToString("\n\n") { it.text }
        val prompt = all.joinToString("\n\n") { "[sent ${fmt.format(java.util.Date(it.at))}]\n${it.prompt}" }
        send(ctx, text, prompt)
        return true
    }

    private fun turn(prompt: String?) {
        val errors = ArrayDeque<String>()
        var answered = false
        val exit =
            runCatching {
                val mode = if (prompt == null) "--once-inbox" else "--once-stdin"
                // The open thread's own directory (a fresh one, a fresh manager session), else home's.
                val cd = thread?.dir?.let { "mkdir -p ~/$it && cd ~/$it" } ?: "cd ~"
                val process = Guest.process("$cd && exec powos manager $mode --json-events", mergeErrors = false).start()
                turnProcess = process
                Thread({
                    process.errorStream.bufferedReader().forEachLine {
                        synchronized(errors) {
                            errors.addLast(it)
                            if (errors.size > 20) errors.removeFirst()
                        }
                    }
                }, "powos-ai-stderr").start()
                process.outputStream.use { out -> prompt?.let { out.write(it.toByteArray()) } }
                process.inputStream.bufferedReader().forEachLine { line ->
                    val ev = runCatching { JSONObject(line) }.getOrNull() ?: return@forEachLine
                    when (ev.optString("kind")) {
                        "assistant" -> {
                            answered = true
                            post { add(Item.Assistant(ev.optString("text"))) }
                        }
                        "tool_use" -> post { add(Item.Tool(ev.optString("name"), ev.optString("hint"))) }
                        "tool_result" -> post { finishTool(ev.optBoolean("ok", true), ev.optString("out").take(2000)) }
                        // The mail the turn answers: who it's from, as a line in the chat.
                        "inbox" -> post { add(Item.Note(inboxLine(ev.optString("text")))) }
                        // Not signed in (no endpoint, no Claude login in the image): the page's Sign in to Claude.
                        "signin" -> post { authIs("signin") }
                        // The login the endpoint's tenant (or this image) has is missing or can't refresh: the sheet.
                        "relogin" -> post { authIs("relogin") }
                        // Its claude isn't installed (and couldn't be had): the page's Install Claude.
                        "install" -> post { authIs("install") }
                    }
                }
                process.waitFor()
            }.getOrElse {
                Log.w(TAG, "manager turn failed", it)
                -1
            }
        turnProcess = null
        post { turnEnded(prompt, exit, answered, errors) }
    }

    /** On main, after a turn: what it ended with (stopped, an error, nothing), then the next turn waiting, if any. */
    private fun turnEnded(
        prompt: String?,
        exit: Int,
        answered: Boolean,
        errors: ArrayDeque<String>,
    ) {
        if (stopping) stopped() else said(prompt, exit, answered, errors)
        busy = false
        if (sendQueued()) return
        if (inboxWaiting) {
            inboxWaiting = false
            appContext?.let(::inboxArrived)
        }
    }

    /** A turn that ran to its end: an error line when it failed or said nothing (unless that's expected). */
    private fun said(
        prompt: String?,
        exit: Int,
        answered: Boolean,
        errors: ArrayDeque<String>,
    ) {
        if (exit == SIGNIN_EXIT && auth !in NOT_READY) authIs("signin")
        // A turn that failed otherwise (claude's 401 / "run /login" when the login lapsed mid-session): asked again.
        if (exit != 0 && exit != SIGNIN_EXIT) checkAuth()
        if (!quiet(prompt, exit, answered) && (exit != 0 || !answered)) {
            val why = synchronized(errors) { errors.lastOrNull { it.isNotBlank() } }
            add(Item.Note("PowOS AI didn't answer" + (why?.let { ": $it" } ?: " (exit $exit)"), error = true))
        }
    }

    /**
     * Nothing to say about how it ended: the inbox's turn with nothing waiting (already read), or not signed in (status
     * 4, its "signin" event: the page shows Sign in to Claude, not an error line).
     */
    private fun quiet(
        prompt: String?,
        exit: Int,
        answered: Boolean,
    ) = (prompt == null && exit == 0 && !answered) || exit == SIGNIN_EXIT

    /** Stopped by the user (the stop button): what it said so far stays, then a quiet "stopped" - never an error. */
    private fun stopped() {
        stopping = false
        // A step it was in the middle of never finishes: marked as not done, not left running.
        items.forEachIndexed { i, it -> if (it is Item.Tool && it.ok == null) items[i] = it.copy(ok = false, out = "stopped") }
        add(Item.Note("stopped"))
    }

    /**
     * "[inbox message from agent 'coder' (normal)]: …" as "mail from coder: …" - the whole message (several, when the
     * turn is made of several: --once-inbox joins them), only the manager's instruction after each taken off.
     */
    private fun inboxLine(text: String): String {
        val m = Regex("""\[inbox message from agent '([^']+)'[^\]]*\]:\s*(.*)""", RegexOption.DOT_MATCHES_ALL).find(text)
        val from = m?.groupValues?.get(1) ?: "an agent"
        val body = (m?.groupValues?.get(2) ?: text).replace(HANDLE_THIS, "").trimEnd()
        return "mail from $from: $body"
    }

    /** What manager.py's take_inbox puts after each message for the model, not for the user. */
    private val HANDLE_THIS =
        Regex("""\n\nHandle this: fold it into what you tell me, and act or delegate if needed\.""")

    /**
     * Watches [runDir]/agent-wake for comms' "the manager has mail" markers (lib/ai/comms: _phone_wake) and runs the
     * inbox's turn. Markers already there (mail that came while the app wasn't running) count too.
     */
    fun startWake(
        context: Context,
        runDir: File,
    ) {
        if (wake != null) return
        val dir = File(runDir, "agent-wake").apply { mkdirs() }
        // The PowOS session writes the markers (as its user): the app must be able to remove them again.
        dir.setWritable(true, false)
        dir.setExecutable(true, false)
        dir.setReadable(true, false)
        val app = context.applicationContext
        val w = Wake(dir) { android.os.Handler(android.os.Looper.getMainLooper()).post { inboxArrived(app) } }
        wake = w
        w.startWatching()
        if (dir.listFiles { f -> f.name.startsWith("manager-") }?.onEach { it.delete() }?.isNotEmpty() == true) w.ring()
    }

    private var wake: Wake? = null

    private class Wake(
        private val dir: File,
        private val ring: () -> Unit,
    ) : android.os.FileObserver(dir, MOVED_TO or CLOSE_WRITE) {
        fun ring() = ring.invoke()

        override fun onEvent(
            event: Int,
            path: String?,
        ) {
            if (path == null || !path.startsWith("manager-")) return
            File(dir, path).delete()
            ring()
        }
    }

    private fun finishTool(ok: Boolean, out: String) {
        val i = items.indexOfLast { it is Item.Tool && it.ok == null }
        if (i >= 0) {
            items[i] = (items[i] as Item.Tool).copy(ok = ok, out = out)
            save()
        }
    }

    private fun add(item: Item) {
        items.add(item)
        while (items.size > KEEP) {
            items.removeAt(0)
            trimmed++
        }
        save()
    }

    private fun save() {
        val f = file ?: return
        val lines = items.joinToString("\n") { it.json().toString() }
        runCatching {
            f.parentFile?.mkdirs()
            val tmp = File(f.path + ".tmp")
            tmp.writeText(lines)
            tmp.renameTo(f)
        }
    }

    private val main = android.os.Handler(android.os.Looper.getMainLooper())

    private fun post(block: () -> Unit) {
        main.post(block)
    }
}
