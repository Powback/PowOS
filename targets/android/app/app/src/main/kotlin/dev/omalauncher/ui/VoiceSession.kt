package dev.omalauncher.ui

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.Executors
import java.util.concurrent.LinkedBlockingQueue

/**
 * Settings > voice (docs/VOICE.md "Everything is a setting"), the values a session sends on its start - VoiceAgent applies
 * them to that session only (docs/PROTOCOL.md `start`), never persisting them. An unset one ("" / null) leaves the
 * server's own. The shell writes them to its store (shell/state.ts voicePrefs -> shell-data/voice.json); [stored] reads
 * that on every start, the page's own start fields on top.
 */
internal data class VoiceSettings(
    /** VoiceAgent's LLM provider (`/llm-providers`: "vllm" = Local, "litellm" = llm.pow's catalogue); "" = the server's. */
    val provider: String = "",
    val model: String = "",
    /** A `/voices` id; "" = the server's default (bf_emma). */
    val voice: String = "",
    /** The reply's speaking rate (0.5-2), Kokoro's own `speed` on the server - no time-stretch here. */
    val speed: Float = 1f,
    val backchannel: Boolean = true,
    val bargeIn: Boolean = true,
    /** End-of-speech sensitivity: "short" / "adaptive" (the server's VAD) / "long". */
    val endOfSpeech: String = "adaptive",
    /** Wake word: true = the session starts asleep and wakes on one; null = the server's own. */
    val wakeWord: Boolean? = null,
    /** STT language hint ("en", "no", ...); "" = the server's. */
    val language: String = "",
    /** A conversation's mic and reply on a connected Bluetooth headset (HeadsetRouter); off = always the phone's. Not sent. */
    val headsetMic: Boolean = true,
) {
    companion object {
        private val END_OF_SPEECH = setOf("short", "adaptive", "long")

        fun from(j: JSONObject?): VoiceSettings {
            if (j == null) return VoiceSettings()
            return VoiceSettings(
                provider = j.optString("provider"),
                model = j.optString("model"),
                voice = j.optString("voice"),
                speed = j.optDouble("speed", 1.0).toFloat().coerceIn(0.5f, 2f),
                backchannel = j.optBoolean("backchannel", true),
                bargeIn = j.optBoolean("bargeIn", true),
                endOfSpeech = j.optString("endOfSpeech", "adaptive").takeIf { it in END_OF_SPEECH } ?: "adaptive",
                wakeWord = if (j.has("wakeWord") && !j.isNull("wakeWord")) j.optBoolean("wakeWord") else null,
                language = j.optString("language"),
                headsetMic = j.optBoolean("headsetMic", true),
            )
        }

        /**
         * Settings > voice as stored (voice.json: the shared fields + "brains" {surface: {provider, model}}), [surface]'s
         * brain picked, then [page]'s fields over them (a page's start can still name its own).
         */
        fun merged(
            stored: JSONObject?,
            surface: String,
            page: JSONObject?,
        ): JSONObject {
            val out = JSONObject()
            // The wake word is the phone's own (wake/): the session it opens is already awake, so it never goes to the server.
            stored?.keys()?.forEach { k -> if (k != "brains" && !k.startsWith("wake")) out.put(k, stored.get(k)) }
            stored?.optJSONObject("brains")?.optJSONObject(surface)?.let { b ->
                out.put("provider", b.optString("provider")).put("model", b.optString("model"))
            }
            page?.keys()?.forEach { k -> if (!page.isNull(k)) out.put(k, page.get(k)) }
            return out
        }

        /** Settings > voice as the shell stored it (shell-data/voice.json), or null. */
        fun stored(c: Context): JSONObject? = runCatching { JSONObject(java.io.File(c.filesDir, "shell-data/voice.json").readText()) }.getOrNull()
    }
}

/**
 * VoiceAgent's `/ws` protocol (server.py WebSocketSession; ~/Projects/VoiceAgent docs/PROTOCOL.md): the client sends
 * `start` (mode + this session's settings, never persisted - `config` would write the server's saved preferences, so a
 * session never sends it), raw 16 kHz mono Int16 PCM in binary frames of [CHUNK_BYTES] (512 samples, 32 ms: Silero
 * VAD's frame),
 * `barge_in`, `playback_complete` (its reply's audio queue has played: paces the next turn) and `stop`. The server
 * sends `transcript` {text, final}, `llm_token` {token}, `state` {phase: listening|processing|speaking|idle|...},
 * `interrupt` (stop playback now), `backchannel` {text, audio: base64 WAV}, `tool_use` {tool, event}, `dock` {volume} /
 * `undock`, `error` {code, message}, `settings` (what the session runs with, after every start), and the reply's speech as binary frames, each a whole WAV (24 kHz mono 16-bit).
 * Dictation ([Mode.DICTATE], the swipe keyboard's way): the server's VAD cuts segments; a partial transcript is the
 * current segment so far, a final that segment's text (not the whole). Pure, so unit-tested (VoiceSessionTest).
 */
internal object VoiceProtocol {
    /** The owner config's POWOS_VOICE_URL (the owner's: ws://voiceagent.pow/ws); "" = none configured. */
    @Volatile var url = ""
    const val CHUNK_BYTES = 1024

    /** Dictation (transcription only) or a conversation (STT -> LLM -> TTS). */
    enum class Mode(
        val wire: String,
    ) {
        DICTATE("transcription_only"),
        CONVERSE("full"),
        ;

        companion object {
            fun of(s: String) = if (s == "converse" || s == "full") CONVERSE else DICTATE
        }
    }

    /**
     * A conversation's start carries Settings > voice (unset provider/model/voice = the server's); dictation's is the
     * bare mode, as the swipe keyboard's: the server's own segmenting.
     */
    fun start(
        mode: Mode,
        s: VoiceSettings,
        tools: JSONArray? = null,
    ): String =
        JSONObject().put("type", "start").put("mode", mode.wire).apply {
            if (mode == Mode.CONVERSE) settings(this, s)
            // Phone tools (PhoneTools.kt): the brain's tool_call comes back here, runs on the phone, answers tool_result
            if (mode == Mode.CONVERSE && tools != null && tools.length() > 0) put("tools", tools)
        }.toString()

    /** The phone's state for the brain (PhoneTools.state): at the start, each new turn and after every tool run. */
    fun phoneState(state: JSONObject): String = JSONObject().put("type", "phone_state").put("state", state).toString()

    /** The client's answer to a phone tool's `tool_call`. */
    fun toolResult(
        id: String,
        result: JSONObject,
    ): String = JSONObject().put("type", "tool_result").put("id", id).put("result", result).toString()

    /** Settings > voice's fields onto a start; unset provider/model/voice/language/wake word left out (the server's). */
    private fun settings(
        j: JSONObject,
        s: VoiceSettings,
    ) {
        mapOf("provider" to s.provider, "model" to s.model, "voice" to s.voice, "language" to s.language).forEach { (k, v) -> if (v.isNotEmpty()) j.put(k, v) }
        j.put("speed", Math.round(s.speed * 100) / 100.0)
        j.put("end_of_speech", s.endOfSpeech)
        j.put("backchannel", s.backchannel)
        j.put("barge_in", s.bargeIn)
        s.wakeWord?.let { j.put("wake_word", it) }
    }

    /**
     * A conversation's reply still under way: the server thinking or speaking (it listens again only after the client's
     * playback_complete, docs/PROTOCOL.md), or a phone tool's tool_call not answered yet. A stop then lets it finish.
     */
    fun replyUnderway(
        phase: String,
        toolsPending: Int,
    ) = toolsPending > 0 || phase == "processing" || phase == "speaking"

    const val STOP = """{"type":"stop"}"""
    const val BARGE_IN = """{"type":"barge_in"}"""
    const val PLAYBACK_COMPLETE = """{"type":"playback_complete"}"""

    sealed class Msg {
        data class Transcript(
            val text: String,
            val final: Boolean,
        ) : Msg()

        data class Token(
            val token: String,
        ) : Msg()

        data class State(
            val phase: String,
        ) : Msg()

        object Interrupt : Msg()

        data class Backchannel(
            val text: String,
            val wav: ByteArray,
        ) : Msg()

        data class ToolUse(
            val tool: String,
            val event: String,
        ) : Msg()

        /** A phone tool for the client to run (docs/PROTOCOL.md "Phone tools"); answered by [toolResult]. */
        data class ToolCall(
            val id: String,
            val name: String,
            val args: JSONObject,
        ) : Msg()

        data class Dock(
            val volume: Float,
        ) : Msg()

        data class Error(
            val code: String,
            val message: String,
        ) : Msg()

        data class Settings(
            val json: JSONObject,
        ) : Msg()

        object Other : Msg()
    }

    private val readers: Map<String, (JSONObject) -> Msg> =
        mapOf(
            "transcript" to { j -> Msg.Transcript(j.optString("text").trim(), j.optBoolean("final", false)) },
            "llm_token" to { j -> Msg.Token(j.optString("token")) },
            "state" to { j -> Msg.State(j.optString("phase")) },
            "interrupt" to { _ -> Msg.Interrupt },
            "backchannel" to { j ->
                Msg.Backchannel(j.optString("text"), runCatching { java.util.Base64.getDecoder().decode(j.optString("audio")) }.getOrDefault(ByteArray(0)))
            },
            "tool_use" to { j -> Msg.ToolUse(j.optString("tool"), j.optString("event")) },
            "tool_call" to { j -> Msg.ToolCall(j.optString("id"), j.optString("name"), j.optJSONObject("arguments") ?: JSONObject()) },
            "dock" to { j -> Msg.Dock(j.optDouble("volume", 0.3).toFloat()) },
            "undock" to { _ -> Msg.Dock(1f) },
            "settings" to { j -> Msg.Settings(j.apply { remove("type") }) },
            "error" to { j -> Msg.Error(j.optString("code", "error"), j.optString("message").ifBlank { j.optString("code", "error") }) },
        )

    fun parse(json: String): Msg =
        runCatching {
            val j = JSONObject(json)
            readers[j.optString("type")]?.invoke(j) ?: Msg.Other
        }.getOrDefault(Msg.Other)

    /** A WAV's PCM: its data chunk and sample rate (16-bit mono assumed, as VoiceAgent's TTS sends); null if not a WAV. */
    class Pcm(
        val rate: Int,
        val data: ByteArray,
    )

    fun wav(b: ByteArray): Pcm? {
        if (b.size < 12 || String(b, 0, 4) != "RIFF" || String(b, 8, 4) != "WAVE") return null
        val bb = ByteBuffer.wrap(b).order(ByteOrder.LITTLE_ENDIAN)
        var off = 12
        var rate = 24_000
        while (off + 8 <= b.size) {
            val id = String(b, off, 4)
            val len = bb.getInt(off + 4)
            val body = off + 8
            if (id == "data") return Pcm(rate, b.copyOfRange(body, dataEnd(b.size, body, len)))
            if (id == "fmt " && body + 8 <= b.size) rate = bb.getInt(body + 4)
            if (len < 0) return null
            off = body + len + (len and 1)
        }
        return null
    }

    /** A streamed WAV's data length can be 0 / -1 (unknown): to the end. */
    private fun dataEnd(
        size: Int,
        body: Int,
        len: Int,
    ) = if (len <= 0 || body + len > size) size else body + len

    /** Any-size PCM in, exact [CHUNK_BYTES] frames out (the server's VAD takes a frame as given). */
    class Rechunker(
        private val emit: (ByteArray) -> Unit,
    ) {
        private val buf = ByteArray(CHUNK_BYTES)
        private var n = 0

        fun write(
            b: ByteArray,
            len: Int,
        ) {
            var off = 0
            while (off < len) {
                val k = minOf(CHUNK_BYTES - n, len - off)
                System.arraycopy(b, off, buf, n, k)
                n += k
                off += k
                if (n == CHUNK_BYTES) {
                    emit(buf.copyOf())
                    n = 0
                }
            }
        }

        /** The last partial frame, padded with silence. */
        fun flush() {
            if (n == 0) return
            java.util.Arrays.fill(buf, n, CHUNK_BYTES, 0)
            emit(buf.copyOf())
            n = 0
        }
    }
}

/**
 * The reply's voice: one streaming AudioTrack (voice-communication usage on the mic's audio session [micSession], so
 * the platform echo canceller has the reply as its reference - [VoiceAudio]; low-latency), chunks played back to back on its own
 * thread; [interrupt] silences it at once (pause + flush: the hardware's buffer goes, not just the queue). Once the
 * queue has played, [onDrained] (the server's playback_complete). Listener cues play on a second track beside it.
 */
internal class VoicePlayer(
    private val onFirstAudio: () -> Unit,
    private val micSession: () -> Int = { 0 },
    /** The loudest it plays (a check's silent reply: 0). */
    private val maxVolume: Float = 1f,
    private val onDrained: () -> Unit,
) {
    private val queue = LinkedBlockingQueue<ByteArray>()
    private var track: AudioTrack? = null
    private var rate = 0

    @Volatile private var generation = 0

    @Volatile private var running = true

    @Volatile private var volume = maxVolume

    /** Voice communication: it follows the communication device (headset or loudspeaker, HeadsetRouter) and the AEC hears it. */
    private val usage = VoiceAudio.plan(converse = true).replyUsage

    /** The audio session the stream track was built on; the mic's opening (or reopening) moves the next chunk onto it. */
    private var trackSession = -1
    private var playedAny = false
    private val thread = Thread({ loop() }, "voice-play").apply { isDaemon = true }

    init {
        thread.start()
    }

    fun play(wav: ByteArray) = queue.offer(wav)

    fun interrupt() {
        generation++
        queue.clear()
        track?.let { t ->
            runCatching {
                t.pause()
                t.flush()
            }
        }
    }

    fun duck(v: Float) {
        volume = v.coerceIn(0f, maxVolume)
        track?.setVolume(volume)
    }

    fun cue(wav: ByteArray) {
        val pcm = VoiceProtocol.wav(wav) ?: return
        Thread({
            val t = newTrack(pcm.rate, AudioTrack.MODE_STATIC, pcm.data.size) ?: return@Thread
            try {
                t.write(pcm.data, 0, pcm.data.size)
                t.play()
                Thread.sleep(pcm.data.size * 500L / pcm.rate + 50)
            } catch (_: Exception) {
            } finally {
                t.release()
            }
        }, "voice-cue").apply { isDaemon = true }.start()
    }

    fun release() {
        running = false
        interrupt()
        thread.interrupt()
    }

    private fun newTrack(
        r: Int,
        mode: Int,
        bytes: Int,
    ): AudioTrack? =
        runCatching {
            val min = AudioTrack.getMinBufferSize(r, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_16BIT)
            AudioTrack.Builder()
                .setAudioAttributes(
                    AudioAttributes.Builder().setUsage(usage).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build(),
                ).setAudioFormat(
                    AudioFormat.Builder().setSampleRate(r).setEncoding(AudioFormat.ENCODING_PCM_16BIT).setChannelMask(AudioFormat.CHANNEL_OUT_MONO).build(),
                ).setTransferMode(mode)
                .setBufferSizeInBytes(if (mode == AudioTrack.MODE_STATIC) bytes else maxOf(min, r / 10 * 2))
                .setPerformanceMode(AudioTrack.PERFORMANCE_MODE_LOW_LATENCY)
                .setSessionId(VoiceAudio.replySession(micSession()))
                .build()
        }.onFailure { Log.w("voice", "no AudioTrack: ${it.message}") }.getOrNull()

    private fun streamTrack(r: Int): AudioTrack? {
        val s = micSession()
        // The mic closed mid-reply (a stop lets the reply play out, VoiceSession.stop): the track it plays on stays -
        // a new one would drop what the old still has buffered.
        if (track != null && rate == r && (trackSession == s || s == 0)) return track
        track?.release()
        rate = r
        trackSession = s
        track =
            newTrack(r, AudioTrack.MODE_STREAM, 0)?.also { t -> t.setVolume(volume) }
        return track
    }

    private fun loop() {
        try {
            while (running) playOne(queue.take())
        } catch (_: InterruptedException) {
        } finally {
            track?.release()
            track = null
        }
    }

    private fun playOne(wav: ByteArray) {
        val gen = generation
        val pcm = VoiceProtocol.wav(wav) ?: return
        val t = streamTrack(pcm.rate) ?: return
        if (t.playState != AudioTrack.PLAYSTATE_PLAYING) t.play()
        if (!playedAny) {
            playedAny = true
            onFirstAudio()
        }
        write(t, pcm, gen)
        if (gen == generation && queue.isEmpty()) {
            // What's written still has to leave the buffer before "played".
            Thread.sleep((t.bufferSizeInFrames * 1000L / pcm.rate).coerceAtMost(300))
            if (gen == generation && queue.isEmpty()) onDrained()
        }
        if (gen != generation) playedAny = false
    }

    /** Small writes: an interrupt lands within one (~20 ms), never after a whole sentence. */
    private fun write(
        t: AudioTrack,
        pcm: VoiceProtocol.Pcm,
        gen: Int,
    ) {
        var off = 0
        val step = pcm.rate / 50 * 2
        while (off < pcm.data.size && gen == generation && running) {
            val n = t.write(pcm.data, off, minOf(step, pcm.data.size - off))
            if (n <= 0) return
            off += n
        }
    }

    /** A new turn: its first audio is measured again. */
    fun nextTurn() {
        playedAny = false
    }
}

/**
 * The ONE PowOS voice client (docs/VOICE.md Phase 1): a session on VoiceAgent's `/ws`, dictating
 * ([VoiceProtocol.Mode.DICTATE]) or conversing ([VoiceProtocol.Mode.CONVERSE]). Sends the current Settings > voice on
 * its start, streams the mic (16 kHz), plays the reply ([VoicePlayer]) and
 * hands every server event to [onEvent] as (name, JSON) - the shell's "voice.*" events. Barge-in: the server's VAD
 * hears the user over the reply and sends `interrupt`; playback stops within one frame. End of speech -> first audio
 * is measured per turn ("voice.latency"). GPU dictation ([StreamSession]) runs on a DICTATE session: its events, its
 * mic through [source], [flush] at its stop.
 */
/**
 * The voice sessions' lifecycle lines (start, a stop asked and why, a reply let finish, the end), at I on tag "voice"
 * and also in the app's files/voice-sessions.log (~the last 64 KB): logcat's main buffer covers ~15 s on this phone,
 * so "what closed the conversation mid-reply?" (12-04, 19:46) had no answer from the phone an hour later.
 */
internal object VoiceLog {
    private const val MAX_BYTES = 64 * 1024
    private val io = Executors.newSingleThreadExecutor { Thread(it, "voice-log").apply { isDaemon = true } }

    fun i(
        c: Context,
        line: String,
    ) {
        Log.i("voice", line)
        val at = System.currentTimeMillis()
        val dir = c.applicationContext.filesDir
        runCatching {
            io.execute {
                runCatching {
                    val f = java.io.File(dir, "voice-sessions.log")
                    val stamp = java.text.SimpleDateFormat("MM-dd HH:mm:ss.SSS", java.util.Locale.US).format(java.util.Date(at))
                    f.appendText("$stamp $line\n")
                    if (f.length() > MAX_BYTES) f.writeText(f.readText().takeLast(MAX_BYTES / 2).substringAfter('\n'))
                }
            }
        }
    }
}

/** Audio a wake-word hit hands to the conversation it opens: taken once, by the next converse start within [TTL_MS]. */
internal object Preroll {
    private const val TTL_MS = 8000L
    private var pcm: ByteArray? = null
    private var at = 0L

    @Synchronized fun put(b: ByteArray) {
        pcm = b
        at = SystemClock.elapsedRealtime()
    }

    @Synchronized fun take(): ByteArray? = pcm.takeIf { SystemClock.elapsedRealtime() - at < TTL_MS }.also { pcm = null }
}

internal class VoiceSession(
    private val context: Context,
    val mode: VoiceProtocol.Mode,
    private val settings: VoiceSettings,
    private val onEvent: (String, JSONObject) -> Unit,
    private val source: PcmSource = VoiceAudio.plan(mode == VoiceProtocol.Mode.CONVERSE).let { MicSource(it.source, it.effects) },
    /** The reply's loudest (VoiceWindTest: 0, the check plays it silently). */
    replyVolume: Float = 1f,
) {
    companion object {
        private const val TAG = "voice"

        /** The owner config's POWOS_VOICE_URL, or "" (not configured: this device isn't one of the owner's). */
        fun url(c: Context): String = VoiceProtocol.url.ifEmpty { OwnerConfig.read(c)["POWOS_VOICE_URL"].orEmpty() }

        /**
         * A stop that came while the reply was under way waits this long at most for it to play out (a phone tool
         * plus a long spoken answer); then the session ends anyway.
         */
        const val WIND_MAX_MS = 120_000L

        private var ids = 0
    }

    /** "session #n": this session in the log (tag "voice", [VoiceLog]). */
    val id = synchronized(VoiceSession) { ++ids }
    private val name = "session #$id (${mode.name.lowercase()})"

    private val audio = VoiceAudio.plan(mode == VoiceProtocol.Mode.CONVERSE)
    private val main = Handler(Looper.getMainLooper())
    private val io = Executors.newSingleThreadExecutor { Thread(it, "voice-ws").apply { isDaemon = true } }

    @Volatile private var up = false
    private var ended = false
    private var endOfSpeechAt = 0L
    private var phase = ""

    /** Phone tools called and not answered yet (main thread). */
    private var toolsPending = 0

    /** A stop came mid-reply: the mic is off, the socket stays until the reply has played and its tools are answered. */
    private var winding = false
    private val windCap = Runnable { end("the reply didn't finish within ${WIND_MAX_MS / 1000} s of the stop") }
    private val ws =
        VoiceSocket(url(context), { t -> main.post { message(t) } }, { why -> main.post { end("voice: ${why ?: "connection closed"}") } }) { b ->
            player?.play(b)
        }
    private val player: VoicePlayer? =
        if (mode == VoiceProtocol.Mode.CONVERSE) {
            VoicePlayer({ main.post { firstAudio() } }, { source.session }, replyVolume) { send { ws.sendText(VoiceProtocol.PLAYBACK_COMPLETE) } }
        } else {
            null
        }
    private val tools by lazy { PhoneTools(context) }
    private val toolRunner = Executors.newSingleThreadExecutor { Thread(it, "voice-tools").apply { isDaemon = true } }
    private val chunks = VoiceProtocol.Rechunker { f -> send { ws.send(f) } }

    /**
     * A conversation's mic + reply as a voice call (MODE_IN_COMMUNICATION, [VoiceAudio]): on a Bluetooth headset while
     * one is connected (Settings > voice), else the phone's loudspeaker.
     */
    private val router: HeadsetRouter? =
        if (mode == VoiceProtocol.Mode.CONVERSE) {
            HeadsetRouter(context, settings.headsetMic, audio.audioMode) { _, info -> onEvent("voice.route", info) }
        } else {
            null
        }

    fun begin() {
        val u = url(context)
        VoiceLog.i(context, "$name: start, $settings")
        if (u.isEmpty()) return end("voice: no voice server configured")
        // Before the mic opens, so its first frame already comes from the headset.
        router?.start()
        io.execute {
            try {
                ws.connect()
                ws.sendText(VoiceProtocol.start(mode, settings, if (mode == VoiceProtocol.Mode.CONVERSE) PhoneTools.schemas() else null))
                up = true
                sendPhoneState()
            } catch (e: Exception) {
                // Dictation's words as before the move onto this session (shown in the bar's placeholder).
                val what = if (mode == VoiceProtocol.Mode.DICTATE) "speech server" else "voice server"
                main.post { end("voice: $what unreachable (voiceagent.pow: ${e.message ?: e.javaClass.simpleName})") }
            }
        }
        preroll()
        source.start { b, n -> synchronized(chunks) { chunks.write(b, n) } }
    }

    /** The wake word's last ~0.5 s (wake/WakeWordService.kt), so the words said right after the name aren't cut. */
    private fun preroll() {
        if (mode != VoiceProtocol.Mode.CONVERSE) return
        val p = Preroll.take() ?: return
        synchronized(chunks) { chunks.write(p, p.size) }
    }

    /**
     * Dictation's stop: the last partial frame, then [silenceMs] of silence (the server's VAD ends the segment and
     * transcribes it - a `stop` drops what it hasn't); [sent] on the main thread once it's out.
     */
    fun flush(
        silenceMs: Int,
        sent: () -> Unit,
    ) {
        synchronized(chunks) { chunks.flush() }
        send {
            val silence = ByteArray(VoiceProtocol.CHUNK_BYTES)
            repeat(silenceMs / 32) { ws.send(silence) }
            main.post(sent)
        }
    }

    /** A control message from the page (barge_in, config, ...), sent as is. */
    fun sendJson(json: String) {
        if (runCatching { JSONObject(json).optString("type") }.getOrNull() == "barge_in") player?.interrupt()
        send { ws.sendText(json) }
    }

    private fun send(what: () -> Unit) {
        if (io.isShutdown) return
        runCatching {
            io.execute {
                if (!up) return@execute
                try {
                    what()
                } catch (e: IOException) {
                    up = false
                    main.post { end("voice: ${e.message ?: e.javaClass.simpleName}") }
                }
            }
        }
    }

    private fun message(json: String) {
        if (ended) return
        when (val m = VoiceProtocol.parse(json)) {
            // Every one, a blank partial too: it clears the segment shown. Whisper's words for silence or noise
            // (subtitle credits, "Thank you.") are dropped, see WhisperJunk.
            is VoiceProtocol.Msg.Transcript -> {
                val t = WhisperJunk.clean(m.text)
                if (t != m.text) Log.i(TAG, "$name: dropped Whisper junk \"${m.text}\"")
                onEvent("voice.transcript", JSONObject().put("text", t).put("final", m.final))
            }
            is VoiceProtocol.Msg.Token -> onEvent("voice.token", JSONObject().put("token", m.token))
            is VoiceProtocol.Msg.State -> state(m.phase)
            else -> playback(m)
        }
    }

    /** The messages about the reply's audio, tools and errors. */
    private fun playback(m: VoiceProtocol.Msg) {
        when (m) {
            VoiceProtocol.Msg.Interrupt -> {
                player?.interrupt()
                onEvent("voice.interrupt", JSONObject())
            }
            is VoiceProtocol.Msg.Backchannel -> {
                player?.cue(m.wav)
                onEvent("voice.backchannel", JSONObject().put("text", m.text))
            }
            // Phase 2 forwards these to the PowOS manager / App API; for now the page shows them.
            is VoiceProtocol.Msg.ToolUse -> onEvent("voice.tool", JSONObject().put("tool", m.tool).put("event", m.event))
            is VoiceProtocol.Msg.ToolCall -> toolCall(m)
            is VoiceProtocol.Msg.Dock -> player?.duck(m.volume)
            is VoiceProtocol.Msg.Settings -> {
                Log.i(TAG, "$name: server runs with ${m.json}")
                onEvent("voice.settings", m.json)
            }
            is VoiceProtocol.Msg.Error -> {
                Log.w(TAG, "server error ${m.code}: ${m.message}")
                onEvent("voice.error", JSONObject().put("code", m.code).put("message", m.message))
            }
            else -> {}
        }
    }

    /** A phone tool: run off the main thread (intents, App API), the answer back as tool_result, the page told. */
    private fun toolCall(m: VoiceProtocol.Msg.ToolCall) {
        onEvent("voice.tool", JSONObject().put("tool", m.name).put("event", "started").put("args", m.args))
        toolsPending++
        VoiceLog.i(context, "$name: tool_call ${m.name} (${m.id})${if (winding) ", answered though the session was stopped" else ""}")
        toolRunner.execute {
            val r = tools.run(m.name, m.args)
            Log.i(TAG, "tool ${m.name} ${m.args} -> $r")
            // The state first: the turn goes on with the result, so the brain's next call already sees the change.
            val st = runCatching { PhoneTools.state(context) }.getOrNull()
            send {
                st?.let { ws.sendText(VoiceProtocol.phoneState(it)) }
                ws.sendText(VoiceProtocol.toolResult(m.id, r))
                VoiceLog.i(context, "$name: tool_result ${m.name} (${m.id}) sent")
            }
            main.post {
                toolsPending--
                if (!ended) onEvent("voice.tool", JSONObject().put("tool", m.name).put("event", "completed").put("result", r))
                windDone()
            }
        }
    }

    /** A conversation's phone state to the server (PhoneTools.state), read off the main thread. */
    private fun sendPhoneState() {
        if (mode != VoiceProtocol.Mode.CONVERSE || toolRunner.isShutdown) return
        toolRunner.execute {
            val st = runCatching { PhoneTools.state(context) }.onFailure { Log.w(TAG, "phone state: ${it.message}") }.getOrNull() ?: return@execute
            send { ws.sendText(VoiceProtocol.phoneState(st)) }
        }
    }

    private fun state(p: String) {
        // Each new turn: the alarms/timers/events/playing as they are now (another app or the user may have changed them).
        if (p == "listening" && phase != "listening") sendPhoneState()
        if (p == "processing" && phase != "processing") {
            endOfSpeechAt = SystemClock.elapsedRealtime()
            player?.nextTurn()
        }
        phase = p
        onEvent("voice.state", JSONObject().put("phase", p).put("mode", mode.name.lowercase()))
        windDone()
    }

    /** Stopped mid-reply: the reply has played (the server listens again) and every tool is answered - it ends now. */
    private fun windDone() {
        if (winding && !ended && !VoiceProtocol.replyUnderway(phase, toolsPending)) end("stopped; the reply finished first ($phase)")
    }

    private fun firstAudio() {
        if (endOfSpeechAt == 0L) return
        val ms = SystemClock.elapsedRealtime() - endOfSpeechAt
        endOfSpeechAt = 0L
        Log.i(TAG, "end of speech -> first audio: $ms ms")
        onEvent("voice.latency", JSONObject().put("ms", ms))
    }

    /**
     * The session is over for its caller ([why]: who asked, logged). Dictation, or a conversation between turns: it ends
     * now. A conversation mid-reply (thinking, speaking, or a phone tool not answered): the mic goes off at once (a
     * dictation can have it) and the socket stays until the reply has played and its tools are answered (at most
     * [WIND_MAX_MS]) - closing it there lost the reply and the tool's result (12-04: every converse socket closed
     * 0.5-5 s in, mid-reply, when a dictation started). Its events go on to the page meanwhile; "voice.end" comes last.
     */
    fun stop(why: String? = null) {
        if (ended) return
        val under = mode == VoiceProtocol.Mode.CONVERSE && VoiceProtocol.replyUnderway(phase, toolsPending)
        VoiceLog.i(context, "$name: stop asked (${why ?: "no reason given"}), phase ${phase.ifEmpty { "-" }}, $toolsPending tool(s) pending${if (under) ": the mic off, the reply plays out" else ""}")
        if (!under) return end(null)
        if (winding) return
        winding = true
        source.stop()
        main.postDelayed(windCap, WIND_MAX_MS)
    }

    /** Ends now, whatever is under way ([why] logged): a new session replaces it, the page went away. */
    fun cancel(why: String) {
        if (ended) return
        VoiceLog.i(context, "$name: cancelled ($why), phase ${phase.ifEmpty { "-" }}, $toolsPending tool(s) pending")
        end(null)
    }

    private fun end(why: String?) {
        if (ended) return
        ended = true
        main.removeCallbacks(windCap)
        source.stop()
        player?.release()
        router?.release()
        send { ws.sendText(VoiceProtocol.STOP) }
        runCatching { io.execute { ws.close() } }
        io.shutdown()
        toolRunner.shutdown()
        VoiceLog.i(context, "$name: end${if (why != null) ", $why" else ""}")
        onEvent("voice.end", JSONObject().put("error", why?.takeUnless { winding } ?: JSONObject.NULL))
    }
}
