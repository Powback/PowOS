package dev.omalauncher.shell

import android.content.Context
import android.os.Handler
import android.os.HandlerThread
import android.os.Process
import android.os.SystemClock
import android.system.Os
import android.util.Log
import java.io.File
import java.io.FileOutputStream

/**
 * Rooted PowOS: while a web window is dragged (resized or moved), SurfaceFlinger's threads stay on the big cores and the
 * GPU keeps a floor under its clock, so each display frame is composited in time (assets/display-boost.sh has the
 * numbers and what it sets). A root holder started once with the app waits on a pipe; a drag is one line written to it,
 * not a root command: the app's one root shell may be busy for longer than the drag lasts.
 */
object DisplayBoost {
    private const val TAG = "PowosDisplayBoost"

    /** A drag still on is said again this often; the holder puts everything back 3 s after the last (its LEASE_S). */
    const val RENEW_MS = 1000L

    /** What the holder must hear, from what each page frame says. */
    class Lease {
        private var on = false
        private var at = 0L

        /** The line to send for a frame at [now] with a drag on or not ([drag]); null: nothing new. */
        fun step(
            drag: Boolean,
            now: Long,
        ): String? {
            if (drag == on && (!drag || now - at < RENEW_MS)) return null
            on = drag
            at = now
            return if (drag) "1" else "0"
        }
    }

    private val lease = Lease()
    private var handler: Handler? = null
    private var pipe: FileOutputStream? = null

    /** Starts the holder (once; rooted PowOS only). */
    @Synchronized
    fun start(context: Context) {
        if (handler != null) return
        val app = context.applicationContext
        val h = Handler(HandlerThread(TAG, Process.THREAD_PRIORITY_DISPLAY).apply { start() }.looper)
        handler = h
        h.post { runCatching { open(app) }.onFailure { Log.w(TAG, "no display boost: $it") } }
    }

    private fun open(app: Context) {
        val script = File(app.filesDir, "display-boost.sh")
        val fifo = File(app.filesDir, "display-boost.pipe")
        script.writeBytes(app.assets.open("display-boost.sh").use { it.readBytes() })
        // A new pipe each start: an older app process's holder keeps the old one, reads its end and puts its values back.
        fifo.delete()
        Os.mkfifo(fifo.path, 384) // 0600
        val state = File(app.filesDir, "display-boost.state")
        val r = andro.marchy.RootShell.run("setsid sh '${script.path}' '${fifo.path}' '${state.path}' </dev/null >/dev/null 2>&1 &", null, 10_000)
        check(r.code == 0) { "holder not started: ${r.code} ${r.output}" }
        // Waits for the holder to open its end.
        pipe = FileOutputStream(fifo)
        Log.i(TAG, "holder ready")
    }

    /** Every page frame, main thread: whether a window is being dragged. */
    fun frame(drag: Boolean) {
        val h = handler ?: return
        val line = lease.step(drag, SystemClock.uptimeMillis()) ?: return
        h.post {
            val p = pipe ?: return@post
            runCatching { p.write("$line\n".toByteArray()) }.onFailure {
                Log.w(TAG, "holder gone: $it")
                pipe = null
            }
        }
    }
}
