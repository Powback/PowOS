package dev.omalauncher.wake

import android.annotation.SuppressLint
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.os.BatteryManager
import android.os.IBinder
import android.os.PowerManager
import android.os.Process
import android.os.SystemClock
import android.util.Log
import dev.omalauncher.assist.PowosVoiceInteractionService
import dev.omalauncher.ui.MicGate
import dev.omalauncher.ui.Preroll
import dev.omalauncher.ui.VoiceSettings
import org.json.JSONObject
import java.io.File

/**
 * The wake word's listener (docs/VOICE.md "Wake word and headsets"): a foreground service (type microphone, so Android
 * shows its mic indicator) reading 10 ms chunks into [AudioRing] and [WakeDetector], nothing else - no file, no
 * network, no transcription. A hit opens the assistant (the side button's converse, shell/ui/assistvoice.tsx) and hands
 * it the last 0.5 s ([Preroll]). It yields the mic to every other recording ([MicGate.tryEnter]) and listens again
 * once the mic is free. Settings > voice (voice.json: wakeWord, wakePhrase, wakeWhen) decide whether and when it runs;
 * [sync] applies them (the store's write and the app's start call it). Without root this is the path: Android's
 * HotwordDetectionService needs a privileged/preinstalled assistant (CAPTURE_AUDIO_HOTWORD), see docs/VOICE.md.
 */
class WakeWordService : Service() {
    companion object {
        private const val TAG = "wakeword"
        private const val CHANNEL = "wake-word"
        private const val CHUNK = MicroFrontend.STEP
        private const val PREROLL_MS = 500

        /** Starts or stops the listener to match Settings > voice. Safe on any thread; a refused start is logged. */
        fun sync(c: Context) {
            val on = VoiceSettings.stored(c)?.optBoolean("wakeWord", false) == true
            val i = Intent(c, WakeWordService::class.java)
            runCatching { if (on) c.startForegroundService(i) else c.stopService(i) }
                .onFailure { Log.w(TAG, "wake word ${if (on) "start" else "stop"} refused: ${it.message}") }
        }
    }

    /** The listening thread's generation: a phrase change starts a new one, the old one ends at its next chunk. */
    @Volatile private var gen = 0
    private var phrase: String? = null
    private val stats by lazy { WakeStats(File(filesDir, "shell-data/wake-stats.json")) }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(
        intent: Intent?,
        flags: Int,
        startId: Int,
    ): Int {
        val spec = WakeModels.of(VoiceSettings.stored(this)?.optString("wakePhrase"))
        // Android refuses a microphone service started while PowOS isn't in front (the store's write and the app's start
        // are, from home); refused, it stays off until the next sync.
        val fg = runCatching { startForeground(1907, notification(spec.phrase), ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE) }
        if (fg.isFailure) {
            Log.w(TAG, "wake word: no microphone service now: ${fg.exceptionOrNull()?.message}")
            stopSelf()
            return START_NOT_STICKY
        }
        if (phrase != spec.id) {
            phrase = spec.id
            val my = ++gen
            Thread({ loop(spec, my) }, "wake-word").start()
        }
        return START_STICKY
    }

    override fun onDestroy() {
        gen++
        super.onDestroy()
    }

    private fun notification(phrase: String): Notification {
        val nm = getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel(CHANNEL, "Wake word", NotificationManager.IMPORTANCE_MIN))
        return Notification.Builder(this, CHANNEL)
            .setSmallIcon(android.R.drawable.ic_btn_speak_now)
            .setContentTitle("Listening for \"$phrase\"")
            .setContentText("On the phone only: nothing is recorded or sent until you say it")
            .setOngoing(true)
            .build()
    }

    /** Listens whenever Settings > voice's "when" allows and the mic is free; otherwise checks again each second. */
    private fun loop(
        spec: WakeModels.Model,
        my: Int,
    ) {
        Process.setThreadPriority(Process.THREAD_PRIORITY_AUDIO)
        val detector = runCatching { WakeDetector.load(this, spec) }.getOrElse {
            Log.e(TAG, "wake word model ${spec.id} didn't load: ${it.message}")
            return
        }
        Log.i(TAG, "wake word on: \"${spec.phrase}\" (cutoff ${spec.cutoff})")
        try {
            while (gen == my) {
                val turn = if (allowed()) MicGate.shared.tryEnter() else null
                if (turn == null) {
                    SystemClock.sleep(1000)
                    continue
                }
                try {
                    listen(turn, detector, my)
                } finally {
                    MicGate.shared.leave(turn)
                }
            }
        } finally {
            detector.close()
            stats.save()
        }
    }

    /** "when": always / screen on / charging. */
    private fun allowed(): Boolean =
        when (VoiceSettings.stored(this)?.optString("wakeWhen")) {
            "screen" -> getSystemService(PowerManager::class.java).isInteractive
            "charging" -> getSystemService(BatteryManager::class.java).isCharging
            else -> true
        }

    @SuppressLint("MissingPermission")
    private fun open(): AudioRecord? {
        val min = AudioRecord.getMinBufferSize(MicroFrontend.RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
        val rec =
            runCatching {
                AudioRecord(MediaRecorder.AudioSource.VOICE_RECOGNITION, MicroFrontend.RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, maxOf(min, CHUNK * 2 * 16))
            }.getOrNull()
        if (rec?.state == AudioRecord.STATE_INITIALIZED) return rec
        Log.w(TAG, "the mic didn't open")
        rec?.release()
        return null
    }

    private fun listen(
        turn: MicGate.Turn,
        detector: WakeDetector,
        my: Int,
    ) {
        val rec = open() ?: return SystemClock.sleep(5000)
        val ring = AudioRing()
        detector.reset()
        try {
            rec.startRecording()
            stats.begin()
            read(rec, ring, detector) { gen == my && turn.mine }
        } finally {
            runCatching { rec.stop() }
            rec.release()
            stats.end()
            ring.clear()
        }
    }

    /** 10 ms at a time while [mine]: into the ring and the detector; a hit hands over and ends the turn. */
    private fun read(
        rec: AudioRecord,
        ring: AudioRing,
        detector: WakeDetector,
        mine: () -> Boolean,
    ) {
        val pcm = ShortArray(CHUNK)
        var n = 0
        while (mine() && rec.read(pcm, 0, CHUNK) == CHUNK) {
            ring.write(pcm, CHUNK)
            if (detector.feed(pcm, CHUNK)) return hit(ring)
            // Each second: the "when" still holds (screen off / unplugged stops it); each minute the stats are saved.
            if (++n % 100 == 0 && !allowed()) return
            if (n % 6000 == 0) stats.tick()
        }
    }

    /** The phrase: the assistant opens and talks (its converse takes the pre-roll); the mic is released for it. */
    private fun hit(ring: AudioRing) {
        Log.i(TAG, "wake word heard")
        stats.hit()
        Preroll.put(ring.last(PREROLL_MS))
        android.os.Handler(mainLooper).post {
            if (!PowosVoiceInteractionService.show()) Log.w(TAG, "wake word: PowOS isn't the assistant, nothing to open")
        }
        // The assistant's converse takes the mic (MicGate); give it a moment before listening again.
        SystemClock.sleep(1500)
    }
}

/**
 * What the listener costs, for Settings > voice's battery line: time listening, the listening thread's CPU time,
 * hits - since the switch was turned on. In shell-data/wake-stats.json (the page reads store "wake-stats").
 */
internal class WakeStats(
    private val file: File,
) {
    private val j = runCatching { JSONObject(file.readText()) }.getOrDefault(JSONObject())
    private var since = 0L
    private var cpu0 = 0L

    fun begin() {
        since = SystemClock.elapsedRealtime()
        cpu0 = android.os.Debug.threadCpuTimeNanos()
    }

    fun tick() {
        end()
        save()
        begin()
    }

    fun end() {
        if (since == 0L) return
        add("listenMs", SystemClock.elapsedRealtime() - since)
        // The listening thread's own CPU (the frontend + the model run on it): what the wake word costs, nothing else.
        add("cpuMs", (android.os.Debug.threadCpuTimeNanos() - cpu0) / 1_000_000)
        since = 0L
    }

    fun hit() = add("hits", 1)

    private fun add(
        k: String,
        v: Long,
    ) {
        j.put(k, j.optLong(k) + v)
    }

    fun save() {
        runCatching { file.writeText(j.toString()) }
    }
}
