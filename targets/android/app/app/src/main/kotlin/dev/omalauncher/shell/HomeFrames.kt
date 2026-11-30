package dev.omalauncher.shell

import android.os.Handler
import android.os.HandlerThread
import android.view.FrameMetrics
import android.view.Window
import org.json.JSONArray
import org.json.JSONObject
import java.lang.ref.WeakReference

/**
 * The fps meter's frame source (perf.frames): home's frames as its window drew them (FrameMetrics), sent to the status
 * bar's meter as "perf.sample" at most [HomeFrames.BEAT_MS] apart. It replaced home's page-side rAF sampler (fpssample.ts):
 * a rAF every vsync while anything moved turned the compositor-driven page slide into a main-thread frame each vsync
 * (style recalc + commit, 28-34 ms/s; docs/research/swipe-jank.md). FrameMetrics costs the page nothing: HWUI reports a
 * frame only when the window drew one, every WebView frame included (the WebView draws through the window's RenderNode).
 */
class FrameRate {
    private val vsyncs = LongArray(RING)
    private var head = 0
    private var count = 0
    private var lastVsync = 0L
    private val pending = FloatArray(CAP)
    private var pendingN = 0
    var idle = true
        private set

    /** One drawn frame, its intended vsync (ns, monotonic). False = the first frame after a pause (no interval to give). */
    fun add(vsyncNs: Long): Boolean {
        val dt = if (lastVsync == 0L) 0L else vsyncNs - lastVsync
        lastVsync = vsyncNs
        vsyncs[head] = vsyncNs
        head = (head + 1) % RING
        if (count < RING) count++
        if (dt <= 0L || dt > PAUSE_NS) return false
        if (pendingN < CAP) pending[pendingN++] = dt / 1_000_000f
        return true
    }

    /** Frames per second over the last second before [nowNs] (0 under two frames). */
    fun fps(nowNs: Long): Int {
        var n = 0
        var oldest = Long.MAX_VALUE
        var newest = 0L
        for (i in 0 until count) {
            val v = vsyncs[i]
            if (nowNs - v > 1_000_000_000L) continue
            n++
            if (v < oldest) oldest = v
            if (v > newest) newest = v
        }
        return if (n < 2) 0 else Math.round((n - 1) * 1e9 / maxOf(1_000_000L, newest - oldest)).toInt()
    }

    /**
     * The beat's message, or null = nothing to say: a sample ({fps, dts}) while frames come, {idle: true} once when
     * none came for [IDLE_NS] (home drew nothing: 0 fps is the true rate then), nothing more while idle.
     */
    fun beat(
        nowNs: Long,
        atEpoch: Long,
    ): JSONObject? {
        val quiet = lastVsync == 0L || nowNs - lastVsync > IDLE_NS
        if (quiet) {
            pendingN = 0
            if (idle) return null
            idle = true
            lastVsync = 0L
            return JSONObject().put("idle", true).put("at", atEpoch).put("src", "host")
        }
        idle = false
        val dts = JSONArray()
        for (i in 0 until pendingN) dts.put(Math.round(pending[i] * 10) / 10.0)
        pendingN = 0
        return JSONObject().put("fps", fps(nowNs)).put("dts", dts).put("at", atEpoch).put("src", "host")
    }

    companion object {
        const val RING = 256
        const val CAP = 72 // one beat of 120 Hz frames (60) with room
        const val PAUSE_NS = 500_000_000L // a gap this long is a pause, not a frame time
        const val IDLE_NS = 1_500_000_000L // as the page sampler's IDLE_MS
    }
}

object HomeFrames {
    /** The bar's meter gets a sample at most this often (it redraws only then). */
    const val BEAT_MS = 500L

    private var thread: HandlerThread? = null
    private var handler: Handler? = null
    private var window: WeakReference<Window>? = null
    private var sink: ((String) -> Unit)? = null
    private var rate = FrameRate()
    @Volatile private var beating = false

    private val metrics =
        Window.OnFrameMetricsAvailableListener { _, m, _ ->
            rate.add(m.getMetric(FrameMetrics.INTENDED_VSYNC_TIMESTAMP))
            if (!beating) {
                beating = true
                handler?.postDelayed(beat, BEAT_MS)
            }
        }

    private val beat =
        object : Runnable {
            override fun run() {
                val msg = rate.beat(System.nanoTime(), System.currentTimeMillis())
                msg?.let { sink?.invoke(it.toString()) }
                // Idle: no beat until the next frame wakes it (nothing runs while home draws nothing).
                if (rate.idle) beating = false else handler?.postDelayed(this, BEAT_MS)
            }
        }

    /** On the main thread: home's [w] frames to [send] (replacing any earlier one); says idle at once until a frame comes. */
    fun start(
        w: Window?,
        send: (String) -> Unit,
    ): Boolean {
        stop()
        w ?: return false
        val t = HandlerThread("powos-frames").apply { start() }
        thread = t
        handler = Handler(t.looper)
        rate = FrameRate()
        sink = send
        window = WeakReference(w)
        send(JSONObject().put("idle", true).put("at", System.currentTimeMillis()).put("src", "host").toString())
        return runCatching { w.addOnFrameMetricsAvailableListener(metrics, handler) }.isSuccess
    }

    /** On the main thread: no more samples. */
    fun stop() {
        window?.get()?.let { w -> runCatching { w.removeOnFrameMetricsAvailableListener(metrics) } }
        window = null
        sink = null
        beating = false
        thread?.quitSafely()
        thread = null
        handler = null
    }
}
