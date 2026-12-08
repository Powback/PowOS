package dev.omalauncher.ui

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.util.Log
import java.io.File

/**
 * A conversation stopped mid-reply still plays its reply and answers its phone tool (12-04: the phone closed the converse
 * socket 0.5-5 s in, when a dictation started - the reply and the tool's result were lost; VoiceSession.stop).
 * tools/phone/verify/voice-wind.sh, no mic and no touch: a converse session whose audio is a recorded question
 * (speech-test/<name>, then silence: [FileSource]), its reply played at volume 0. As soon as the server thinks
 * ("processing"), it is stopped as a dictation's start stops it. Logged on tag "voice" ("wind-test: ..."), then one
 * verdict line at its end: PASS = the session stayed open after the stop, every tool_call got its tool_result, the reply
 * was spoken and it ended only after the server listened again.
 */
/** What a wind test's session went through after its stop, and the verdict on it. Pure. */
internal class WindSeen {
    var stopped = false
    var spoke = false
    var listenedAfter = false
    var calls = 0
    var results = 0

    /** A server phase; true for the first "processing" - the moment to stop, as a dictation's start would. */
    fun state(p: String): Boolean {
        val first = p == "processing" && !stopped
        if (first) stopped = true
        if (stopped && p == "speaking") spoke = true
        if (spoke && p == "listening") listenedAfter = true
        return first
    }

    fun tool(event: String) {
        if (event == "started") calls++
        if (event == "completed") results++
    }

    fun verdict(error: String?): String =
        when {
            !stopped -> "NO TURN (the server never started thinking)"
            error != null -> "FAIL (ended with an error: $error)"
            results < calls -> "FAIL ($calls tool call(s), $results answered)"
            !spoke -> "FAIL (no reply spoken after the stop)"
            !listenedAfter -> "FAIL (ended before the reply finished)"
            else -> "PASS ($calls tool call(s) answered, the reply played out)"
        }
}

internal object VoiceWindTest {
    private const val TAG = "voice"
    private const val RUN_MS = 150_000L

    fun run(
        c: Context,
        name: String,
        settings: VoiceSettings,
    ): String {
        require(name.matches(Regex("[A-Za-z0-9_.-]+\\.wav"))) { "bad test file" }
        // The app's own files first: that is where voice-wind.sh puts it (as root, owned by the app); an external-dir copy
        // adb's shell user pushed may not be readable. Each miss and the file used are logged: the bridge's answer never
        // reaches the check (it posts the call and returns), so 12-04's "no file" was a SKIP with no reason.
        val dirs = listOfNotNull(c.filesDir, c.getExternalFilesDir(null)).map { File(it, "speech-test/$name") }
        val f = dirs.firstOrNull { it.isFile && it.canRead() }
        if (f == null) {
            Log.w(TAG, "wind-test: no file (looked in ${dirs.joinToString { it.path }})")
            return "no file"
        }
        Log.i(TAG, "wind-test: file ${f.path} (${f.length()} bytes)")
        val seen = WindSeen()
        var session: VoiceSession? = null
        var done = false
        val main = Handler(Looper.getMainLooper())
        val finish = { error: String? ->
            if (!done) {
                done = true
                session?.cancel("wind-test over")
                Log.i(TAG, "wind-test: verdict ${seen.verdict(error)}")
            }
        }
        session =
            VoiceSession(c.applicationContext, VoiceProtocol.Mode.CONVERSE, settings, { ev, data ->
                Log.i(TAG, "wind-test: $ev $data")
                when (ev) {
                    "voice.state" -> if (seen.state(data.optString("phase"))) main.post { session?.stop("wind-test: a dictation started mid-reply") }
                    "voice.tool" -> seen.tool(data.optString("event"))
                    "voice.end" -> finish(data.optString("error").takeIf { !data.isNull("error") })
                }
            }, FileSource(f), replyVolume = 0f)
        session.begin()
        main.postDelayed({ finish("no end within ${RUN_MS / 1000} s") }, RUN_MS)
        return "started"
    }
}
