package dev.omalauncher.ui

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.util.Log
import org.json.JSONObject
import java.io.File

/**
 * Does a conversation hear its own reply? (user 12-01: "powos voice agent is missing the echo cancelling";
 * tools/phone/verify/voice-echo.sh, no touch). A converse session whose question is a recorded WAV (speech-test/,
 * handed in as the wake word's pre-roll, [Preroll]) and whose mic is the real one - echo-cancelled ([VoiceAudio]) - while
 * the reply plays on the loudspeaker. Every event is logged ("voice" tag, "echo-test: ..."), then one verdict line:
 * an interrupt, or a final transcript once the reply began that repeats the reply's words, is the agent hearing itself.
 */
internal object VoiceEchoTest {
    private const val TAG = "voice"
    private const val RUN_MS = 30_000L

    /** The reply's words heard back (2+ shared words of 4+ letters in one final after the question). Pure. */
    fun echoed(
        reply: String,
        heard: String,
    ): Boolean {
        fun words(s: String) = Regex("[\\p{L}']{4,}").findAll(s.lowercase()).map { it.value }.toSet()
        return (words(reply) intersect words(heard)).size >= 2
    }

    fun verdict(
        reply: String,
        heardAfter: List<String>,
        interrupts: Int,
    ): String {
        val echo = heardAfter.filter { echoed(reply, it) }
        return when {
            reply.isBlank() -> "NO REPLY"
            interrupts > 0 -> "ECHO (interrupted $interrupts x)"
            echo.isNotEmpty() -> "ECHO (heard its reply: ${echo.joinToString(" | ")})"
            else -> "CLEAN"
        }
    }

    fun run(
        c: Context,
        name: String,
        settings: VoiceSettings,
    ): String {
        require(name.matches(Regex("[A-Za-z0-9_.-]+\\.wav"))) { "bad test file" }
        // The app's external files dir: adb pushes there without root (S25); files/ as speech.test's (root phones).
        val f = listOfNotNull(c.getExternalFilesDir(null), c.filesDir).map { File(it, "speech-test/$name") }.firstOrNull { it.isFile } ?: return "no file"
        // The question, then 0.6 s of silence so the server's VAD ends it before the room's sound follows.
        Preroll.put(FileSource(f).pcm + ByteArray(16_000 * 2 * 6 / 10))
        val reply = StringBuilder()
        val heardAfter = mutableListOf<String>()
        var interrupts = 0
        var session: VoiceSession? = null
        var done = false
        val finish = {
            if (!done) {
                done = true
                session?.stop()
                Log.i(TAG, "echo-test: reply \"$reply\"; heard after: $heardAfter; verdict ${verdict(reply.toString(), heardAfter, interrupts)}")
            }
        }
        session =
            VoiceSession(c.applicationContext, VoiceProtocol.Mode.CONVERSE, settings, { ev, data ->
                Log.i(TAG, "echo-test: $ev $data")
                when (ev) {
                    "voice.token" -> reply.append(data.optString("token"))
                    "voice.interrupt" -> interrupts++
                    "voice.transcript" -> if (reply.isNotEmpty()) heard(data)?.let { heardAfter += it }
                    "voice.end" -> finish()
                }
            })
        session.begin()
        Handler(Looper.getMainLooper()).postDelayed({ finish() }, RUN_MS)
        return "started"
    }

    /** A final transcript's non-blank text, else null. */
    private fun heard(data: JSONObject): String? = data.optString("text").trim().takeIf { data.optBoolean("final") && it.isNotEmpty() }
}
