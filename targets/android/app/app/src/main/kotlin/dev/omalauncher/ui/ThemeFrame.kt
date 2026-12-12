package dev.omalauncher.ui

import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.max

/**
 * An icon theme's frame: the outline + plate a vendor theme draws round EVERY app's icon, learned from the launcher's
 * icons themselves rather than guessed per icon. The S25 (One UI with a Samsung icon theme, the device's own "send icon
 * diagnostics" 12-12): every launcher icon is a 144 px BitmapDrawable, pre-rendered by the theme - transparent outside,
 * an opaque near-black squircle outline (18,18,18), a translucent black plate (17,17,17 at ~45%), and in its inner ~2/3
 * the app's own picture (a full squircle-masked icon, or a system app's white glyph). Per-icon frame detection
 * ([IconFrame.framedPicture]) found the inner icon for 200 of 250 and missed it wherever the icon's edge is near the
 * plate's colour - Spotify's black tile, X, Termux - or there is no inner tile at all (Settings, Phone: a glyph on the
 * plate): those kept the plate and outline inside PowOS's shape (the user: "spotify and settings and x and phone still
 * has the issue and a bunch of others").
 *
 * A frame every icon shares is the theme's, not any app's. [learn] takes several icons drawn [n] px square and walks
 * square rings in from the edge while (nearly) every ring pixel is the same in (nearly) every icon; the depth where that
 * stops is the frame's. It is a theme frame only when it is a real ring - an opaque outline outside a visible plate
 * that runs to the frame's inner edge - so icons that merely share a clear margin (OxygenOS, the emulator, any
 * unthemed launcher) learn nothing and draw as before. Pure pixel logic on ARGB arrays: JVM tests run it on the real
 * S25 icons (src/test/resources/icons/s25).
 */
class ThemeFrame internal constructor(
    val n: Int,
    /** How deep (px, from each side) the frame runs: its inner box starts here. */
    val depth: Int,
    /** The frame's pixels (each one's median over the icons it was learned from), valid where [depthOf] < [depth]. */
    private val ref: IntArray,
) {
    /** The frame's inside: where the app's own picture is. */
    val inner get() = IconFrame.Box(depth, depth, n - 2 * depth, n - 2 * depth)

    /** Whether [argb] (n x n) wears this frame: nearly all its frame pixels are the frame's. */
    fun matches(argb: IntArray): Boolean {
        if (argb.size != n * n) return false
        var total = 0
        var same = 0
        for (d in 0 until depth) {
            ring(n, d) { i ->
                total++
                if (near(argb[i], ref[i])) same++
            }
        }
        return same >= MATCH * total
    }

    /**
     * What of [argb] (an icon wearing this frame) fills PowOS's face: the app's own tile when its picture is one (an
     * opaque tile filling the frame's inside) - its whole box, edge to edge, the art at its true proportion; the corners
     * its squircle leaves uncovered are the drawer's to paint with the tile's edge colour ([IconFrame.edgeFilled]; a crop
     * inside the tile, 8aa015c6, magnified every tile ~1.19x: the S25 12-12 "some icons like wireguard seem zoomed in");
     * else a glyph on the theme's plate - the frame's inside ([Face.clip]) at [PLATE_SHARE] of the
     * face, the glyph keeping its share of the plate, on the plate's colour ([Face.ground]) out to the face's edge, never
     * the outline.
     */
    fun face(argb: IntArray): Face {
        val box = inner
        val content = BooleanArray(n * n) { i ->
            val x = i % n
            val y = i / n
            x >= box.x && x < box.x + box.w && y >= box.y && y < box.y + box.h && (argb[i] ushr 24) > 200
        }
        val tile = IconFrame.tile(content, n)?.takeIf { it.side >= TILE * box.side }
        if (tile != null) return Face(tile, true, IconFrame.BASE, null)
        val side = Math.round(box.side / PLATE_SHARE)
        val face = IconFrame.Box(box.x + box.w / 2 - side / 2, box.y + box.h / 2 - side / 2, side, side)
        // Round the clip the plate's colour as it reads inside it (over BASE): one plate out to the face's edge. This
        // icon's own plate pixel, a little outside the inside's edge (the innermost frame ring can hold other icons' edges).
        return Face(face, false, over(argb[(depth - inset) * n + n / 2], IconFrame.BASE), box)
    }

    /** How far out from the frame's inner edge its plate is sampled: past the ring where icons' own edges begin. */
    private val inset get() = max(2, depth / 8)

    /** The plate's colour: the frame's pixel at the top side's middle, [inset] out from its inner edge. */
    val plate get() = ref[(depth - inset) * n + n / 2]

    /**
     * The part of an icon that fills PowOS's face ([box], analysis px), drawn over [ground] (opaque) and - when [clip] is
     * set - only within [clip], over [IconFrame.BASE] there (the plate is translucent: drawn over [ground], which is
     * already the plate's colour, it would read darker than round it); [tile]: it is the app's own tile, [box] its whole
     * box: drawn with what lies round it painted the tile's edge colour ([IconFrame.edgeFilled]).
     */
    data class Face(
        val box: IconFrame.Box,
        val tile: Boolean,
        val ground: Int,
        val clip: IconFrame.Box?,
    )

    companion object {
        /** Colour + alpha distance (largest channel difference) within which two pixels are the same. */
        private const val NEAR = 12

        /** The share of icons a pixel must agree in to be the frame's (a few unthemed icons among them are fine). */
        private const val COMMON = 0.85f

        /** The share of a ring's pixels that must be common for the ring to be the frame's. */
        private const val RING = 0.97f

        /** The share of an icon's frame pixels that must be the frame's for it to wear the frame. */
        private const val MATCH = 0.95f

        /** The least frame depth, a share of the side: thinner is an icon's own anti-aliased edge, not a frame. */
        private const val MIN_DEPTH = 0.06f

        /**
         * A glyph-on-plate face: the frame's inside at this share of PowOS's face. The plate inside One UI's outline is
         * ~0.9 of the icon and its glyphs ~0.6 of it, so they keep ~2/3 of the face (0.77..0.94 of the inside, 0.58..0.7).
         */
        private const val PLATE_SHARE = 0.75f

        /** [top] over the opaque [under], source-over: an opaque pixel. */
        private fun over(
            top: Int,
            under: Int,
        ): Int {
            val a = top ushr 24
            fun ch(sh: Int) = (((top shr sh) and 0xff) * a + ((under shr sh) and 0xff) * (255 - a)) / 255
            return (0xff shl 24) or (ch(16) shl 16) or (ch(8) shl 8) or ch(0)
        }

        /** The app's own tile fills the frame's inside: at least this share of it (One UI's: 0.95; system glyphs <= 0.94 and not tiles). */
        private const val TILE = 0.88f

        /** The frame [samples] (each n x n ARGB) share, when they share a theme frame; null otherwise. */
        fun learn(
            samples: List<IntArray>,
            n: Int,
        ): ThemeFrame? {
            if (samples.size < 2 || samples.any { it.size != n * n }) return null
            val ref = IntArray(n * n)
            val depth = commonDepth(samples, n, ref)
            if (depth < MIN_DEPTH * n || depth >= n / 4) return null
            return ThemeFrame(n, depth, ref).takeIf { it.isRing() }
        }

        /**
         * How many square rings in from the edge (up to n/4) are each [RING] common: [COMMON] of [samples] agree with
         * their median there; each ring's medians into [ref].
         */
        private fun commonDepth(
            samples: List<IntArray>,
            n: Int,
            ref: IntArray,
        ): Int {
            val need = ceil(COMMON * samples.size).toInt()
            val chan = IntArray(samples.size)
            var depth = 0
            while (depth < n / 4) {
                var total = 0
                var common = 0
                ring(n, depth) { i ->
                    val m = median(samples, i, chan)
                    ref[i] = m
                    total++
                    if (samples.count { near(it[i], m) } >= need) common++
                }
                if (common < RING * total) break
                depth++
            }
            return depth
        }

        /** Pixel [i]'s per-channel median over [samples] ([chan]: scratch, one slot per sample). */
        private fun median(
            samples: List<IntArray>,
            i: Int,
            chan: IntArray,
        ): Int {
            var out = 0
            for (sh in intArrayOf(24, 16, 8, 0)) {
                for (k in samples.indices) chan[k] = (samples[k][i] ushr sh) and 0xff
                chan.sort()
                out = out or (chan[chan.size / 2] shl sh)
            }
            return out
        }

        /** Calls [each] with the index of every pixel [d] px in from the square's edge (its ring). */
        private inline fun ring(
            n: Int,
            d: Int,
            each: (Int) -> Unit,
        ) {
            val last = n - 1 - d
            if (last < d) return
            for (x in d..last) {
                each(d * n + x)
                if (last != d) each(last * n + x)
            }
            for (y in d + 1 until last) {
                each(y * n + d)
                each(y * n + last)
            }
        }

        private fun near(
            a: Int,
            b: Int,
        ) = maxOf(
            abs((a ushr 24) - (b ushr 24)),
            abs(((a shr 16) and 0xff) - ((b shr 16) and 0xff)),
            abs(((a shr 8) and 0xff) - ((b shr 8) and 0xff)),
            abs((a and 0xff) - (b and 0xff)),
        ) <= NEAR
    }

    /**
     * Whether this is a real theme frame, not a shared clear margin: along each side's middle, going in, an opaque run
     * (the outline) and then, up to the frame's inner edge, a visible run of another colour or alpha (the plate).
     */
    private fun isRing(): Boolean {
        val mid = n / 2
        val sides = listOf(
            { d: Int -> d * n + mid },
            { d: Int -> (n - 1 - d) * n + mid },
            { d: Int -> mid * n + d },
            { d: Int -> mid * n + n - 1 - d },
        )
        return sides.all { at ->
            val px = (0 until depth).map { ref[at(it)] }
            val outline = px.indexOfFirst { (it ushr 24) >= 200 }
            if (outline < 0) return@all false
            val plate = px.last()
            (plate ushr 24) >= 40 && px.drop(outline).any { !near(it, plate) } &&
                // The plate runs to the inner edge: its last few pixels are one.
                px.takeLast(max(2, depth / 8)).all { near(it, plate) } && !near(px[outline], plate)
        }
    }
}

/**
 * The theme frames seen so far, by signature (an icon's intrinsic size: a theme renders all its icons at one size).
 * [offer] each plain (non-adaptive) icon as it is drawn: the frame it wears, once one is learned. Unframed icons are
 * kept (the last [keep]) and every [every]-th of them a frame is learned from those, so a theme change (or the first
 * icons of a run) learns its frame after [every] icons; [generation] counts frames learned, so the caller re-bakes the
 * icons it drew before ([AndroidApps] does once a load's icons are drawn).
 */
class ThemeFrames(
    private val every: Int = 8,
    private val keep: Int = 32,
) {
    private class State {
        var frame: ThemeFrame? = null
        val pool = ArrayDeque<IntArray>()
        var misses = 0
    }

    private val states = HashMap<String, State>()

    @Volatile
    var generation = 0
        private set

    /** The theme frame [argb] (n x n) wears, or null (none learned yet, or it wears none). */
    @Synchronized
    fun offer(
        signature: String,
        argb: IntArray,
        n: Int,
    ): ThemeFrame? {
        val s = states.getOrPut("$signature@$n") { State() }
        s.frame?.let { if (it.matches(argb)) return it }
        s.pool.addLast(argb)
        if (s.pool.size > keep) s.pool.removeFirst()
        if (++s.misses % every != 0) return null
        val learned = ThemeFrame.learn(s.pool.toList(), n) ?: return null
        s.frame = learned
        s.pool.clear()
        generation++
        return learned.takeIf { it.matches(argb) }
    }

    companion object {
        /** The process's one set: every icon PowOS bakes ([drawShapedIcon]) teaches it and reads it. */
        val shared = ThemeFrames()
    }
}

/**
 * How [drawShapedIcon] draws a plain (non-adaptive) icon, decided on its pixels [argb] (n x n): [path] "themeFrame" (a
 * learned theme frame's inside, [ThemeFrame.face]: draw [box] filling the face over [ground], only within [clip] when set), "framedPicture" (a tile
 * inside its own tile, [IconFrame.framedPicture]: draw [box] filling the face) or "plain" (as it is). Pure, so the JVM
 * tests and tools/android/icon-bake-check decide exactly as the phone does.
 */
data class PlainIconPlan(
    val path: String,
    val box: IconFrame.Box? = null,
    val ground: Int? = null,
    val frame: ThemeFrame? = null,
    /** [box] is the app's own tile, edge to edge: drawn with what lies round the tile painted its edge colour ([IconFrame.edgeFilled]). */
    val tile: Boolean = false,
    /**
     * Draw the icon only within this box (analysis px), over [IconFrame.BASE] there, when set: a themed glyph's plate
     * without the theme's outline.
     */
    val clip: IconFrame.Box? = null,
)

fun planPlainIcon(
    argb: IntArray,
    n: Int,
    signature: String,
    frames: ThemeFrames = ThemeFrames.shared,
): PlainIconPlan {
    val frame = frames.offer(signature, argb, n)
    if (frame != null) {
        val face = frame.face(argb)
        return PlainIconPlan("themeFrame", face.box, face.ground, frame, face.tile, face.clip)
    }
    val framed = IconFrame.framedPicture(argb, n) ?: return PlainIconPlan("plain")
    return PlainIconPlan("framedPicture", framed)
}
