package dev.omalauncher.ui

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack
import android.media.MediaRecorder
import android.media.PlaybackParams
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import org.json.JSONObject
import java.io.IOException
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.Executors
import java.util.concurrent.LinkedBlockingQueue

/**
 * Settings > voice (docs/VOICE.md "Everything is a setting"), the values a session sends on its start. Every field is
 * optional on the wire: an unset one leaves VoiceAgent's own (persisted) value.
 */
internal data class VoiceSettings(
    /** VoiceAgent's LLM provider (`/llm-providers`: "vllm" = Local, "litellm" = llm.pow's catalogue); "" = the server's. */
    val provider: String = "",
    val model: String = "",
    /** A `/voices` id; "" = the server's default (bf_emma). */
    val voice: String = "",
    /** Playback speed, applied here (time-stretched, pitch kept): VoiceAgent has no speed setting. */
    val speed: Float = 1f,
    val backchannel: Boolean = true,
    val bargeIn: Boolean = true,
    /** End-of-speech sensitivity: "short" / "adaptive" (the server's VAD) / "long". */
    val endOfSpeech: String = "adaptive",
) {
    companion object {
        fun from(j: JSONObject?): VoiceSettings {
            if (j == null) return VoiceSettings()
            return VoiceSettings(
                provider = j.optString("provider"),
                model = j.optString("model"),
                voice = j.optString("voice"),
                speed = j.optDouble("speed", 1.0).toFloat().coerceIn(0.5f, 2f),
                backchannel = j.optBoolean("backchannel", true),
                bargeIn = j.optBoolean("bargeIn", true),
                endOfSpeech = j.optString("endOfSpeech", "adaptive"),
            )
        }
    }

    /** The VAD silence that ends a turn, ms; null = the server's own (adaptive). */
    val vadSilenceMs: Int? get() =
        when (endOfSpeech) {
            "short" -> 250
            "long" -> 700
            else -> null
        }
}

/**
 * VoiceAgent's `/ws` protocol (server.py WebSocketSession, VoiceAgent master): the client sends `config` (provider,
 * model, voice, cues, interruptions), then `start` (mode, VAD silence), raw 16 kHz mono Int16 PCM in binary frames,
 * `barge_in`, `playback_complete` (its reply's audio queue has played: paces the next turn) and `stop`. The server
 * sends `transcript` {text, final}, `llm_token` {token}, `state` {phase: listening|processing|speaking|idle|...},
 * `interrupt` (stop playback now), `backchannel` {text, audio: base64 WAV}, `tool_use` {tool, event}, `dock` {volume} /
 * `undock`, `error` {code, message}, and the reply's speech as binary frames, each a whole WAV (24 kHz mono 16-bit).
 * Pure, so unit-tested (VoiceSessionTest).
 */
internal object VoiceProtocol {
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

    fun config(s: VoiceSettings): String =
        JSONObject().put("type", "config").apply {
            if (s.provider.isNotEmpty()) put("provider", s.provider)
            if (s.model.isNotEmpty()) put("model", s.model)
            if (s.voice.isNotEmpty()) put("voice", s.voice)
            put("enable_backchannel", s.backchannel)
            put("enable_interruptions", s.bargeIn)
        }.toString()

    fun start(
        mode: Mode,
        s: VoiceSettings,
    ): String =
        JSONObject().put("type", "start").put("mode", mode.wire).apply {
            s.vadSilenceMs?.let { put("vad_silence_ms", it) }
        }.toString()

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

        data class Dock(
            val volume: Float,
        ) : Msg()

        data class Error(
            val code: String,
            val message: String,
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
            "dock" to { j -> Msg.Dock(j.optDouble("volume", 0.3).toFloat()) },
            "undock" to { _ -> Msg.Dock(1f) },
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
}

/**
 * The reply's voice: one streaming AudioTrack (assistant usage, low-latency), chunks played back to back on its own
 * thread; [interrupt] silences it at once (pause + flush: the hardware's buffer goes, not just the queue). Once the
 * queue has played, [onDrained] (the server's playback_complete). Listener cues play on a second track beside it.
 */
internal class VoicePlayer(
    private val speed: Float,
    private val onFirstAudio: () -> Unit,
    private val onDrained: () -> Unit,
) {
    private val queue = LinkedBlockingQueue<ByteArray>()
    private var track: AudioTrack? = null
    private var rate = 0

    @Volatile private var generation = 0

    @Volatile private var running = true

    @Volatile private var volume = 1f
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
        volume = v.coerceIn(0f, 1f)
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
                    AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ASSISTANT).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build(),
                ).setAudioFormat(
                    AudioFormat.Builder().setSampleRate(r).setEncoding(AudioFormat.ENCODING_PCM_16BIT).setChannelMask(AudioFormat.CHANNEL_OUT_MONO).build(),
                ).setTransferMode(mode)
                .setBufferSizeInBytes(if (mode == AudioTrack.MODE_STATIC) bytes else maxOf(min, r / 10 * 2))
                .setPerformanceMode(AudioTrack.PERFORMANCE_MODE_LOW_LATENCY)
                .build()
        }.onFailure { Log.w("voice", "no AudioTrack: ${it.message}") }.getOrNull()

    private fun streamTrack(r: Int): AudioTrack? {
        if (track != null && rate == r) return track
        track?.release()
        rate = r
        track =
            newTrack(r, AudioTrack.MODE_STREAM, 0)?.also { t ->
                if (speed != 1f) runCatching { t.playbackParams = PlaybackParams().setSpeed(speed).setPitch(1f) }
                t.setVolume(volume)
            }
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
 * its start, streams the mic (16 kHz, as GPU dictation's [StreamSession] does), plays the reply ([VoicePlayer]) and
 * hands every server event to [onEvent] as (name, JSON) - the shell's "voice.*" events. Barge-in: the server's VAD
 * hears the user over the reply and sends `interrupt`; playback stops within one frame. End of speech -> first audio
 * is measured per turn ("voice.latency").
 */
internal class VoiceSession(
    private val context: Context,
    val mode: VoiceProtocol.Mode,
    private val settings: VoiceSettings,
    private val onEvent: (String, JSONObject) -> Unit,
    private val source: PcmSource =
        MicSource(if (mode == VoiceProtocol.Mode.CONVERSE) MediaRecorder.AudioSource.VOICE_COMMUNICATION else MediaRecorder.AudioSource.VOICE_RECOGNITION),
) {
    companion object {
        private const val TAG = "voice"

        /** The owner config's POWOS_VOICE_URL, or "" (not configured: this device isn't one of the owner's). */
        fun url(c: Context): String = VoiceAgentProtocol.url.ifEmpty { OwnerConfig.read(c)["POWOS_VOICE_URL"].orEmpty() }
    }

    private val main = Handler(Looper.getMainLooper())
    private val io = Executors.newSingleThreadExecutor { Thread(it, "voice-ws").apply { isDaemon = true } }

    @Volatile private var up = false
    private var ended = false
    private var endOfSpeechAt = 0L
    private var phase = ""
    private val ws =
        VoiceSocket(url(context), { t -> main.post { message(t) } }, { why -> main.post { end("voice: ${why ?: "connection closed"}") } }) { b ->
            player?.play(b)
        }
    private val player: VoicePlayer? =
        if (mode == VoiceProtocol.Mode.CONVERSE) {
            VoicePlayer(settings.speed, { main.post { firstAudio() } }) { send { ws.sendText(VoiceProtocol.PLAYBACK_COMPLETE) } }
        } else {
            null
        }
    private val chunks = VoiceAgentProtocol.Rechunker { f -> send { ws.send(f) } }

    fun begin() {
        val u = url(context)
        Log.i(TAG, "session (${mode.name.lowercase()}): start, $settings")
        if (u.isEmpty()) return end("voice: no voice server configured")
        io.execute {
            try {
                ws.connect()
                ws.sendText(VoiceProtocol.config(settings))
                ws.sendText(VoiceProtocol.start(mode, settings))
                up = true
            } catch (e: Exception) {
                main.post { end("voice: voice server unreachable (${e.message ?: e.javaClass.simpleName})") }
            }
        }
        source.start { b, n -> synchronized(chunks) { chunks.write(b, n) } }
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
            is VoiceProtocol.Msg.Transcript -> {
                val t = WhisperJunk.clean(m.text)
                if (t.isNotBlank() || m.final) onEvent("voice.transcript", JSONObject().put("text", t).put("final", m.final))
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
            is VoiceProtocol.Msg.Dock -> player?.duck(m.volume)
            is VoiceProtocol.Msg.Error -> {
                Log.w(TAG, "server error ${m.code}: ${m.message}")
                onEvent("voice.error", JSONObject().put("code", m.code).put("message", m.message))
            }
            else -> {}
        }
    }

    private fun state(p: String) {
        if (p == "processing" && phase != "processing") {
            endOfSpeechAt = SystemClock.elapsedRealtime()
            player?.nextTurn()
        }
        phase = p
        onEvent("voice.state", JSONObject().put("phase", p).put("mode", mode.name.lowercase()))
    }

    private fun firstAudio() {
        if (endOfSpeechAt == 0L) return
        val ms = SystemClock.elapsedRealtime() - endOfSpeechAt
        endOfSpeechAt = 0L
        Log.i(TAG, "end of speech -> first audio: $ms ms")
        onEvent("voice.latency", JSONObject().put("ms", ms))
    }

    fun stop() = end(null)

    private fun end(why: String?) {
        if (ended) return
        ended = true
        source.stop()
        player?.release()
        send { ws.sendText(VoiceProtocol.STOP) }
        runCatching { io.execute { ws.close() } }
        io.shutdown()
        Log.i(TAG, "session (${mode.name.lowercase()}): end${if (why != null) ", $why" else ""}")
        onEvent("voice.end", JSONObject().put("error", why ?: JSONObject.NULL))
    }
}
