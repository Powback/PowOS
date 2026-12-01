package dev.omalauncher.ui

import android.content.Context
import android.media.AudioAttributes
import android.media.MediaPlayer
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder

/**
 * Settings > voice's choices, from the VoiceAgent the owner config names (POWOS_VOICE_URL): `/voices`, `/llm-providers`
 * and each provider's `/models` (docs/PROTOCOL.md "Related HTTP"), and a voice's preview (`/tts-preview`) played here.
 * Network calls: the bridge runs them off the main thread (ShellBridge "voice.catalog" / "voice.preview").
 */
internal object VoiceCatalog {
    private const val TAG = "voice"
    private var player: MediaPlayer? = null

    /** ws(s)://host[:port]/ws -> http(s)://host[:port]; "" when none is configured. */
    fun httpBase(ws: String): String {
        if (ws.isBlank()) return ""
        val u = runCatching { URL(ws.replaceFirst(Regex("^ws"), "http")) }.getOrNull() ?: return ""
        return "${u.protocol}://${u.authority}"
    }

    /**
     * {voices: [id], voice: default id, providers: [{id, label}], provider: default, models: {provider: [id]}}, or
     * {error} when the server can't be reached (the screen says so; the stored picks stay).
     */
    fun catalog(c: Context): JSONObject {
        val base = httpBase(VoiceSession.url(c)).ifEmpty { return JSONObject().put("error", "no voice server configured") }
        return runCatching {
            val v = get("$base/voices")
            val p = get("$base/llm-providers")
            val ids = p.optJSONArray("providers") ?: JSONArray()
            val labels = p.optJSONObject("labels") ?: JSONObject()
            val providers = JSONArray()
            val models = JSONObject()
            for (i in 0 until ids.length()) {
                val id = ids.getString(i)
                providers.put(JSONObject().put("id", id).put("label", labels.optString(id, id)))
                models.put(id, runCatching { get("$base/models?provider=${enc(id)}").optJSONArray("models") }.getOrNull() ?: JSONArray())
            }
            JSONObject().put("voices", v.optJSONArray("voices") ?: JSONArray()).put("voice", v.opt("default") ?: JSONObject.NULL)
                .put("providers", providers).put("provider", p.opt("default") ?: JSONObject.NULL).put("models", models)
        }.getOrElse {
            Log.w(TAG, "catalog: $it")
            JSONObject().put("error", "voice server unreachable")
        }
    }

    /** Plays [voice]'s short sample (`/tts-preview`); false when it couldn't be fetched. */
    fun preview(
        c: Context,
        voice: String,
    ): Boolean {
        val base = httpBase(VoiceSession.url(c)).ifEmpty { return false }
        val wav =
            runCatching { bytes("$base/tts-preview?voice=${enc(voice)}") }.getOrElse {
                Log.w(TAG, "preview $voice: $it")
                return false
            }
        if (wav.isEmpty()) return false
        val f = File(c.cacheDir, "voice-preview.wav").apply { writeBytes(wav) }
        synchronized(this) {
            player?.release()
            player =
                MediaPlayer().apply {
                    setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ASSISTANT).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
                    setDataSource(f.path)
                    prepare()
                    start()
                }
        }
        return true
    }

    private fun enc(s: String) = URLEncoder.encode(s, "UTF-8")

    private fun get(url: String) = JSONObject(String(bytes(url)))

    private fun bytes(url: String): ByteArray {
        val conn = URL(url).openConnection() as HttpURLConnection
        conn.connectTimeout = 3000
        conn.readTimeout = 8000
        try {
            if (conn.responseCode !in 200..299) error("HTTP ${conn.responseCode}")
            return conn.inputStream.use { it.readBytes() }
        } finally {
            conn.disconnect()
        }
    }
}
