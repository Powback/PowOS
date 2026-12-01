package dev.omalauncher.shell

import android.graphics.Bitmap
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import android.view.SurfaceControl
import androidx.annotation.RequiresApi
import dev.omalauncher.system.HiddenApi

/**
 * What's behind home, live: the wallpaper's own frames, for the liquid glass to bend ([LiquidGlass]). The window
 * manager gives a privileged holder of READ_FRAME_BUFFER (PowOS: the recents role grants it) a mirror of the wallpaper
 * window's surface ([mirrorWallpaperSurface]: a layer showing exactly the wallpaper's buffers, whatever draws them - a
 * still picture, OxygenOS's video wallpapers, any live one); the compositor renders that layer into a buffer on request
 * ([captureLayers], scaled down: it's bent and blurred anyway) - the wallpaper only, never our own window over it.
 *
 * Captured in bursts, not per frame: a wallpaper changes when it's set, when home comes back (an unlock, a fold - when
 * OxygenOS's video wallpapers play), when the screen changes; [burst] captures at up to [FPS] for a while then stops.
 * While home is still, or while only the page's surfaces move over an unchanged wallpaper, nothing is captured.
 *
 * HACK: IWindowManager.mirrorWallpaperSurface / captureDisplay and ScreenCapture.captureLayers are hidden (the system
 * UI's calls; the permission they check, READ_FRAME_BUFFER, PowOS holds legitimately), reflected ([HiddenApi]). Real
 * fix: a public wallpaper-backdrop API (none: apps can't sample what's behind their window), or the frames handed over
 * by PowOS's system module (a platform-signed hook) through a HardwareBuffer.
 */
@RequiresApi(Build.VERSION_CODES.TIRAMISU)
internal class WallpaperBackdrop(
    /** The display home is on. */
    private val display: () -> Int,
    /** Home's window surface: left out of a display capture. */
    private val window: () -> SurfaceControl?,
    /** The screen's size in px: the mirror's crop (a mirror has no bounds of its own). */
    private val size: () -> android.graphics.Rect,
    /** A new frame (main thread): the wallpaper at [SHARP] and [SOFT] of its size. */
    private val frame: (sharp: Bitmap, soft: Bitmap) -> Unit,
    /** It can't (no permission, no such call, nothing comes back): the liquid glass goes. */
    private val failed: () -> Unit,
    /** The lens's picture (main thread): made once per wallpaper change - [lens]. */
    private val lensFrame: (Bitmap) -> Unit = {},
) {
    /** The liquid rims want their two copies ([frame]): only while they're on. */
    @Volatile var rims = true

    /**
     * The lens (docs/research/glass-cost.md): 0 none; 1 one copy at [LENS_BLUR_SCALE] blurred once on the CPU
     * ([LENS_BLUR_R]); 2 one plain copy at [LENS_SHARP_SCALE]; 3 (the UV-remap lens, [UvMap]) one tiny plain copy at
     * [LENS_TINY_SCALE] - its bilinear magnification is the frost, no blur at all. Captured at [LENS_FPS] within a burst, and handed on
     * only when its pixels differ from the last one's: a still wallpaper is blurred once per change, never per frame.
     * (PowOS sets no wallpaper scroll offsets - home's pages don't move the wallpaper - so no offset to follow.)
     */
    @Volatile var lens = 0
        set(v) {
            if (v != field) lastLens = 0L
            field = v
        }

    /** The last lens picture's fingerprint (its size, mode and pixels): the same picture is not made again. */
    private var lastLens = 0L

    private val thread = HandlerThread("powos-backdrop").apply { start() }
    private val worker = Handler(thread.looper)
    private val main = Handler(Looper.getMainLooper())
    private var mirror: SurfaceControl? = null
    private var mirrorDisplay = -1

    @Volatile private var until = 0L
    private var running = false

    @Volatile private var dead = false
    private var logged = false

    /** Captures for [ms] from now (at most [FPS] a second), then stops. */
    fun burst(ms: Long = BURST_MS) {
        if (dead) return
        val end = SystemClock.uptimeMillis() + ms
        if (end > until) until = end
        worker.post {
            if (running) return@post
            running = true
            loop.run()
        }
    }

    private val loop: Runnable =
        object : Runnable {
            override fun run() {
                if (dead || SystemClock.uptimeMillis() > until) {
                    running = false
                    return
                }
                val t0 = SystemClock.uptimeMillis()
                backoff = 0
                capture()
                val fps = if (rims) FPS else LENS_FPS
                val wait = maxOf(backoff, 1000L / fps - (SystemClock.uptimeMillis() - t0))
                worker.postDelayed(this, wait.coerceAtLeast(0))
            }
        }

    /**
     * How it's captured. MIRROR: the wallpaper's own surface, mirrored (exactly the wallpaper). DISPLAY: the display
     * without home's window (the window manager's captureDisplay, our window excluded) - the wallpaper, and the
     * system bars over it - where the mirror can't be captured. Picked once: the first that gives a frame.
     */
    private enum class Way { MIRROR, DISPLAY }

    @Volatile private var way = Way.MIRROR

    /** The frames have the system bars in them (the display's capture): no rims over the bars. */
    val barsInFrames get() = way == Way.DISPLAY

    /** On the worker. */
    private fun capture() {
        try {
            val m = methods ?: error("no capture calls")
            val id = display()
            if (rims) captureRims(m, id)
            val mode = lens
            if (mode != 0) captureLens(m, id, mode)
        } catch (e: Throwable) {
            give(e.toString(), e)
        }
    }

    /** The lens's one picture, made only when the wallpaper differs from the last one's. On the worker. */
    private fun captureLens(
        m: Methods,
        id: Int,
        mode: Int,
    ) {
        val pic = lensShot(m, id, mode) ?: return
        val px = IntArray(pic.width * pic.height)
        pic.getPixels(px, 0, pic.width, 0, 0, pic.width, pic.height)
        val print = (px.contentHashCode().toLong() shl 20) xor (pic.width.toLong() shl 8) xor (pic.height.toLong() shl 2) xor mode.toLong()
        if (print == lastLens) return
        lastLens = print
        val t0 = SystemClock.uptimeMillis()
        if (mode == 1) {
            boxBlur(px, pic.width, pic.height, LENS_BLUR_R)
            pic.setPixels(px, 0, pic.width, 0, 0, pic.width, pic.height)
        }
        Log.i(TAG, "lens picture ($way, ${when (mode) { 1 -> "blurred"; 3 -> "tiny"; else -> "sharp" }}): ${pic.width}x${pic.height} in ${SystemClock.uptimeMillis() - t0} ms")
        main.post { if (lens == mode) lensFrame(pic) }
    }

    /** The wallpaper at the lens's size, as a plain bitmap, the bars painted out; null: none this time. */
    private fun lensShot(
        m: Methods,
        id: Int,
        mode: Int,
    ): Bitmap? {
        val scale = when (mode) { 1 -> LENS_BLUR_SCALE; 3 -> LENS_TINY_SCALE; else -> LENS_SHARP_SCALE }
        val raw = shot(m, id, scale) ?: return null
        val pic = raw.copy(Bitmap.Config.ARGB_8888, true)
        raw.recycle()
        if (way == Way.MIRROR && black(pic)) {
            Log.w(TAG, "the wallpaper's mirror came back black: capturing the display without home instead")
            mirror?.release()
            mirror = null
            way = Way.DISPLAY
            return null
        }
        // The display's capture has the bars in it: painted over, the lens never bends the status icons into a surface.
        if (way == Way.DISPLAY) fillBars(pic, scale)
        return pic
    }

    /** The liquid rims' two copies. On the worker. */
    private fun captureRims(
        m: Methods,
        id: Int,
    ) {
        val sharp = shot(m, id, SHARP) ?: return
        val soft = shot(m, id, SOFT) ?: return
        // The mirror can come back all black (OxygenOS 16: the wallpaper's mirror renders nothing): the display then.
        if (way == Way.MIRROR && black(soft.copy(Bitmap.Config.ARGB_8888, false))) {
            Log.w(TAG, "the wallpaper's mirror came back black: capturing the display without home instead")
            mirror?.release()
            mirror = null
            way = Way.DISPLAY
            return
        }
        if (!logged) {
            logged = true
            Log.i(TAG, "live wallpaper backdrop ($way): ${sharp.width}x${sharp.height} (+${soft.width}x${soft.height}), display $id")
        }
        main.post { frame(sharp, soft) }
    }

    private fun give(
        why: String,
        e: Throwable? = null,
    ) {
        Log.w(TAG, "no live wallpaper backdrop ($why): the liquid glass goes", e)
        dead = true
        until = 0
        main.post(failed)
    }

    /** One frame at [scale], the way that works ([way]; the mirror falls back to the display once); null: none now. */
    private fun shot(
        m: Methods,
        id: Int,
        scale: Float,
    ): Bitmap? {
        if (way == Way.MIRROR) {
            val (buffer, status) = mirrorShot(m, id, scale)
            if (buffer != null) return bitmap(m, buffer)
            Log.w(TAG, "the wallpaper's mirror gave no frame (status $status): capturing the display without home instead")
            mirror?.release()
            mirror = null
            way = Way.DISPLAY
        }
        val (buffer, status) = displayShot(m, id, scale)
        if (buffer != null) {
            misses = 0
            return bitmap(m, buffer)
        }
        // Permission or not supported: for good. Anything else (no answer in time - the compositor busy, a
        // transition, a secure layer up for a moment; home's window not there yet): this frame is skipped and the
        // next one waits a little longer; only a long run of them gives up.
        if (status == PERMISSION_DENIED || status == INVALID_OPERATION) {
            give("display capture status $status")
            return null
        }
        misses++
        Log.w(TAG, "no frame this time (status $status, $misses in a row): trying again")
        if (misses >= MAX_MISSES) give("$misses captures in a row without a frame, the last status $status")
        backoff = (BACKOFF_MS shl (misses - 1).coerceAtMost(4)).coerceAtMost(1_000)
        return null
    }

    /** Captures in a row that gave nothing, and how long the next waits for it. */
    private var misses = 0
    @Volatile private var backoff = 0L

    private fun mirrorShot(
        m: Methods,
        id: Int,
        scale: Float,
    ): Pair<Any?, Int> {
        val mir =
            mirror?.takeIf { mirrorDisplay == id && it.isValid } ?: run {
                mirror?.release()
                (m.mirror.invoke(m.wm, id) as SurfaceControl?).also {
                    mirror = it
                    mirrorDisplay = id
                } ?: return null to NO_MIRROR
            }
        val args = m.layerArgs.newInstance(mir)
        m.setScale.invoke(args, scale)
        // A mirror is boundless: without a crop the compositor answers BAD_VALUE (-22, seen on OxygenOS 16).
        m.setCrop.invoke(args, size())
        return await { listener -> m.captureLayers.invoke(null, m.layerBuild.invoke(args), listener) as Int }
    }

    private fun displayShot(
        m: Methods,
        id: Int,
        scale: Float,
    ): Pair<Any?, Int> {
        val home = window() ?: return null to NO_WINDOW
        val args = m.argsBuilder.newInstance()
        m.setScale.invoke(args, scale)
        m.exclude.invoke(args, arrayOf(home))
        return await { listener ->
            m.captureDisplay.invoke(m.wm, id, m.argsBuild.invoke(args), listener)
            0
        }
    }

    /** Asks with a listener and waits (at most [WAIT_MS]) for its buffer and status ([NO_ANSWER] if none came). */
    private fun await(ask: (Any) -> Int): Pair<Any?, Int> {
        val m = methods!!
        val done = java.util.concurrent.CountDownLatch(1)
        val late = java.util.concurrent.atomic.AtomicBoolean(false)
        var got: Any? = null
        var status = 0
        val listener =
            m.listener.newInstance(
                java.util.function.ObjIntConsumer<Any?> { buffer, s ->
                    // An answer after we stopped waiting: its buffer is nobody's - freed here.
                    if (late.get()) {
                        buffer?.let { b -> runCatching { (m.hardwareBuffer.invoke(b) as android.hardware.HardwareBuffer).close() } }
                        return@ObjIntConsumer
                    }
                    got = buffer
                    status = s
                    done.countDown()
                },
            )
        val asked = ask(listener)
        if (asked != 0) return null to asked
        if (!done.await(WAIT_MS, java.util.concurrent.TimeUnit.MILLISECONDS)) {
            late.set(true)
            return null to NO_ANSWER
        }
        return (if (status == 0) got else null) to status
    }

    private fun bitmap(
        m: Methods,
        buffer: Any,
    ): Bitmap? {
        val bitmap = m.asBitmap.invoke(buffer) as Bitmap? ?: return null
        // The bitmap holds the buffer now; our own reference goes.
        runCatching { (m.hardwareBuffer.invoke(buffer) as android.hardware.HardwareBuffer).close() }
        return bitmap
    }

    fun close() {
        dead = true
        worker.post {
            mirror?.release()
            mirror = null
            thread.quitSafely()
        }
    }

    private class Methods(
        val wm: Any,
        val mirror: java.lang.reflect.Method,
        val listener: java.lang.reflect.Constructor<*>,
        val layerArgs: java.lang.reflect.Constructor<*>,
        val layerBuild: java.lang.reflect.Method,
        val captureLayers: java.lang.reflect.Method,
        val argsBuilder: java.lang.reflect.Constructor<*>,
        val argsBuild: java.lang.reflect.Method,
        val setScale: java.lang.reflect.Method,
        val setCrop: java.lang.reflect.Method,
        val exclude: java.lang.reflect.Method,
        val captureDisplay: java.lang.reflect.Method,
        val asBitmap: java.lang.reflect.Method,
        val hardwareBuffer: java.lang.reflect.Method,
    )

    companion object {
        private const val TAG = "PowosBackdrop"
        const val FPS = 30
        const val BURST_MS = 3_000L
        const val WAIT_MS = 500L
        const val BACKOFF_MS = 50L
        const val MAX_MISSES = 40

        /** The compositor's answers (status_t): the ones that won't change by asking again. */
        const val PERMISSION_DENIED = -1
        const val INVALID_OPERATION = -38

        /** Ours: no answer within [WAIT_MS], no mirror to capture, no window of home's to leave out. */
        const val NO_ANSWER = -1001
        const val NO_MIRROR = -1002
        const val NO_WINDOW = -1003

        /** The lens's copies (1/8 blurred, 1/4 sharp), its blur (box radius in the copy's px, 3 passes ~ a Gaussian), its rate. */
        const val LENS_BLUR_SCALE = 1f / 8f
        const val LENS_SHARP_SCALE = 1f / 4f
        /** The UV-remap lens's copy: 1/16 (~140 x 150 on the Open's inner screen), magnified bilinearly = frosted. */
        const val LENS_TINY_SCALE = 1f / 16f
        const val LENS_BLUR_R = 6
        const val LENS_FPS = 4

        /**
         * [px] (w x h, ARGB) blurred in place: three box passes each way of radius [r] (clamped at the edges), close to
         * a Gaussian of sigma ~ r. Once per wallpaper change, on a 1/8 copy (~300 x 300): a few ms.
         */
        fun boxBlur(
            px: IntArray,
            w: Int,
            h: Int,
            r: Int,
        ) {
            if (r < 1 || w < 2 || h < 2) return
            val tmp = IntArray(px.size)
            // Each pass blurs along rows and writes its result transposed: two passes are one blur each way.
            val across = BoxPass(w, h, r)
            val down = BoxPass(h, w, r)
            repeat(3) {
                across.run(px, tmp)
                down.run(tmp, px)
            }
        }

        /** One box pass of radius [r] along the rows of a [w] x [h] picture, written transposed (h x w). */
        private class BoxPass(
            val w: Int,
            val h: Int,
            val r: Int,
        ) {
            fun run(
                src: IntArray,
                dst: IntArray,
            ) {
                for (y in 0 until h) row(src, dst, y)
            }

            private fun row(
                src: IntArray,
                dst: IntArray,
                y: Int,
            ) {
                val div = 2 * r + 1
                val base = y * w
                val sum = IntArray(4)
                for (i in -r..r) add(sum, src[base + i.coerceIn(0, w - 1)], 1)
                for (x in 0 until w) {
                    dst[x * h + y] = (sum[0] / div shl 24) or (sum[1] / div shl 16) or (sum[2] / div shl 8) or (sum[3] / div)
                    add(sum, src[base + (x - r).coerceIn(0, w - 1)], -1)
                    add(sum, src[base + (x + r + 1).coerceIn(0, w - 1)], 1)
                }
            }

            private fun add(
                sum: IntArray,
                c: Int,
                sign: Int,
            ) {
                sum[0] += sign * (c ushr 24)
                sum[1] += sign * (c shr 16 and 0xff)
                sum[2] += sign * (c shr 8 and 0xff)
                sum[3] += sign * (c and 0xff)
            }
        }

        /** The two sizes captured: lightly blurred by the scaling (the edge's), and as soft as the inside's blur. */
        const val SHARP = 0.25f
        const val SOFT = 1f / 32f

        /**
         * The wallpaper as it is on screen now, once (ShellWallpaper's picture of a live wallpaper - the exact frame,
         * never the system's stale screenshot of it): its mirror captured at [scale] within [crop], copied into a plain
         * bitmap. Blocks up to [WAIT_MS]: not on the main thread. Null: it can't (no permission, no wallpaper surface).
         */
        /** Home's window surface, while home is up (ShellActivity sets it): left out of a display capture. */
        @Volatile var homeWindow: (() -> SurfaceControl?)? = null

        /** The system bars' heights over home, px (top, bottom): painted over in a display capture's picture. */
        @Volatile var homeBars: (() -> Pair<Int, Int>)? = null

        /**
         * The status and navigation bars in a display capture painted over with the wallpaper's pixels just inside
         * them (each bar strip filled with the row next to it): a page drawing this picture under itself must not
         * draw a second, blurred copy of the bars.
         */
        private fun fillBars(
            b: Bitmap,
            scale: Float,
        ) {
            val (top, bottom) = homeBars?.invoke() ?: return
            val t = kotlin.math.ceil(top * scale).toInt().coerceIn(0, b.height / 3)
            val u = kotlin.math.ceil(bottom * scale).toInt().coerceIn(0, b.height / 3)
            val row = IntArray(b.width)
            if (t > 0) {
                b.getPixels(row, 0, b.width, 0, t, b.width, 1)
                for (y in 0 until t) b.setPixels(row, 0, b.width, 0, y, b.width, 1)
            }
            if (u > 0) {
                b.getPixels(row, 0, b.width, 0, b.height - u - 1, b.width, 1)
                for (y in b.height - u until b.height) b.setPixels(row, 0, b.width, 0, y, b.width, 1)
            }
        }

        /** All but black: a 16 x 16 grid of its pixels darker than 8 in every channel. */
        fun black(b: Bitmap): Boolean {
            for (y in 0 until 16) for (x in 0 until 16) {
                val c = b.getPixel(x * (b.width - 1) / 15, y * (b.height - 1) / 15)
                if ((c shr 16 and 0xff) > 8 || (c shr 8 and 0xff) > 8 || (c and 0xff) > 8) return false
            }
            return true
        }

        /**
         * The wallpaper as it is on screen now, once: its mirror; if that comes back black (as on OxygenOS 16), the
         * display with home's window left out ([homeWindow]) - the wallpaper and the system bars over it.
         */
        fun still(
            displayId: Int,
            crop: android.graphics.Rect,
            scale: Float,
        ): Bitmap? {
            mirrorStill(displayId, crop, scale)?.let { if (!black(it)) return it else it.recycle() }
            return displayStill(displayId, scale)
        }

        private fun displayStill(
            displayId: Int,
            scale: Float,
        ): Bitmap? {
            val m = methods ?: return null
            val home = homeWindow?.invoke() ?: return null.also { Log.w(TAG, "no still: home's window isn't up") }
            try {
                val args = m.argsBuilder.newInstance()
                m.setScale.invoke(args, scale)
                m.exclude.invoke(args, arrayOf(home))
                val done = java.util.concurrent.CountDownLatch(1)
                var got: Any? = null
                var status = -1
                val listener =
                    m.listener.newInstance(
                        java.util.function.ObjIntConsumer<Any?> { b, st ->
                            got = b
                            status = st
                            done.countDown()
                        },
                    )
                m.captureDisplay.invoke(m.wm, displayId, m.argsBuild.invoke(args), listener)
                if (!done.await(WAIT_MS, java.util.concurrent.TimeUnit.MILLISECONDS) || status != 0 || got == null) {
                    Log.w(TAG, "no still of the display: status $status")
                    return null
                }
                val buffer = got!!
                val hw = m.asBitmap.invoke(buffer) as Bitmap? ?: return null
                runCatching { (m.hardwareBuffer.invoke(buffer) as android.hardware.HardwareBuffer).close() }
                return hw.copy(Bitmap.Config.ARGB_8888, true).also {
                    hw.recycle()
                    fillBars(it, scale)
                }
            } catch (e: Throwable) {
                Log.w(TAG, "no still of the display", e)
                return null
            }
        }

        /**
         * [layer]'s tree (an offscreen one too) rendered by the compositor within [crop] at [scale], once, as a hardware
         * bitmap ([RestGlass]'s probe: its blur regions drawn by SurfaceFlinger's own blur). Blocks up to [WAIT_MS]: not
         * on the main thread. Null: it can't.
         */
        fun layerShot(
            layer: SurfaceControl,
            crop: android.graphics.Rect,
            scale: Float,
        ): Bitmap? {
            val m = methods ?: return null
            try {
                val args = m.layerArgs.newInstance(layer)
                m.setScale.invoke(args, scale)
                m.setCrop.invoke(args, crop)
                val done = java.util.concurrent.CountDownLatch(1)
                var got: Any? = null
                var status = -1
                val listener =
                    m.listener.newInstance(
                        java.util.function.ObjIntConsumer<Any?> { b, st ->
                            got = b
                            status = st
                            done.countDown()
                        },
                    )
                val asked = m.captureLayers.invoke(null, m.layerBuild.invoke(args), listener) as Int
                if (asked != 0 || !done.await(WAIT_MS, java.util.concurrent.TimeUnit.MILLISECONDS) || status != 0 || got == null) {
                    Log.w(TAG, "no shot of a layer: asked $asked, status $status")
                    return null
                }
                val buffer = got ?: return null
                val hw = m.asBitmap.invoke(buffer) as Bitmap? ?: return null
                runCatching { (m.hardwareBuffer.invoke(buffer) as android.hardware.HardwareBuffer).close() }
                return hw
            } catch (e: Throwable) {
                Log.w(TAG, "no shot of a layer", e)
                return null
            }
        }

        private fun mirrorStill(
            displayId: Int,
            crop: android.graphics.Rect,
            scale: Float,
        ): Bitmap? {
            val m = methods ?: return null
            val mir =
                runCatching { m.mirror.invoke(m.wm, displayId) as SurfaceControl? }.onFailure { Log.w(TAG, "no wallpaper mirror", it) }.getOrNull()
                    ?: return null
            try {
                val args = m.layerArgs.newInstance(mir)
                m.setScale.invoke(args, scale)
                m.setCrop.invoke(args, crop)
                val done = java.util.concurrent.CountDownLatch(1)
                var got: Any? = null
                var status = -1
                val listener =
                    m.listener.newInstance(
                        java.util.function.ObjIntConsumer<Any?> { b, st ->
                            got = b
                            status = st
                            done.countDown()
                        },
                    )
                val asked = m.captureLayers.invoke(null, m.layerBuild.invoke(args), listener) as Int
                val answered = asked == 0 && done.await(WAIT_MS, java.util.concurrent.TimeUnit.MILLISECONDS)
                if (!answered || status != 0 || got == null) {
                    Log.w(TAG, "no still of the wallpaper: asked $asked, answered $answered, status $status (the screen off: nothing drawn)")
                    return null
                }
                val buffer = got ?: return null
                val hw = m.asBitmap.invoke(buffer) as Bitmap? ?: return null
                runCatching { (m.hardwareBuffer.invoke(buffer) as android.hardware.HardwareBuffer).close() }
                return hw.copy(Bitmap.Config.ARGB_8888, false).also { hw.recycle() }
            } catch (e: Throwable) {
                Log.w(TAG, "no still of the wallpaper", e)
                return null
            } finally {
                mir.release()
            }
        }

        private val methods: Methods? by lazy {
            runCatching {
                HiddenApi.allow()
                val wmg = Class.forName("android.view.WindowManagerGlobal")
                val wm = wmg.getMethod("getWindowManagerService").invoke(null) ?: error("no window manager")
                val iwm = Class.forName("android.view.IWindowManager")
                val sc = Class.forName("android.window.ScreenCapture")
                val listener = Class.forName("android.window.ScreenCapture\$ScreenCaptureListener")
                val args = Class.forName("android.window.ScreenCapture\$CaptureArgs")
                val argsBuilder = Class.forName("android.window.ScreenCapture\$CaptureArgs\$Builder")
                val layerArgs = Class.forName("android.window.ScreenCapture\$LayerCaptureArgs")
                val layerBuilder = Class.forName("android.window.ScreenCapture\$LayerCaptureArgs\$Builder")
                val shb = Class.forName("android.window.ScreenCapture\$ScreenshotHardwareBuffer")
                Methods(
                    wm,
                    iwm.getMethod("mirrorWallpaperSurface", Int::class.javaPrimitiveType),
                    listener.getDeclaredConstructor(java.util.function.ObjIntConsumer::class.java).apply { isAccessible = true },
                    layerBuilder.getConstructor(SurfaceControl::class.java),
                    layerBuilder.getMethod("build"),
                    sc.getMethod("captureLayers", layerArgs, listener),
                    argsBuilder.getConstructor(),
                    argsBuilder.getMethod("build"),
                    argsBuilder.getMethod("setFrameScale", Float::class.javaPrimitiveType),
                    argsBuilder.getMethod("setSourceCrop", android.graphics.Rect::class.java),
                    argsBuilder.getMethod("setExcludeLayers", Array<SurfaceControl>::class.java),
                    iwm.getMethod("captureDisplay", Int::class.javaPrimitiveType, args, listener),
                    shb.getMethod("asBitmap"),
                    shb.getMethod("getHardwareBuffer"),
                )
            }.onFailure { Log.w(TAG, "no wallpaper capture calls on this Android", it) }.getOrNull()
        }
    }
}
