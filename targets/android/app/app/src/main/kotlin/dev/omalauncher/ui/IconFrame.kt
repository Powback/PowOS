package dev.omalauncher.ui

import kotlin.math.abs
import kotlin.math.max

/**
 * Finds an icon that already wears a frame of its own inside the frame the system gave it - a "tile in a tile". PowOS
 * draws every app icon in ONE shape (IconMask.drawShapedIcon); a picture that is a plain plate with a complete,
 * rounded-square icon sitting in its middle would show two rounded edges, one inside the other (the S25 "double
 * border", 2026-11-23). Two ways such a picture arrives, both generic (no vendor check):
 *
 * - an adaptive icon whose foreground is a whole legacy icon (its own rounded square, opaque) on a plain background
 *   layer: how a system wraps a pre-Android-8 icon into the adaptive format for every caller (One UI does; OxygenOS
 *   returns the legacy icon as it is);
 * - a plain picture that is already a tile (a squircle with a plain rim) with a second, distinct tile inside it.
 *
 * Either way the inner tile is the app's real icon: [wrappedLayer]/[framedPicture] return its box so the caller draws
 * just it, scaled to fill PowOS's one shape. Pure pixel logic on ARGB arrays (n x n), so JVM tests run it.
 *
 * One UI's themed icons (the S25, 12-11: "the s25 still has like a border around the icons", unchanged by two shell
 * fixes because the shell only ever sees what this draws): an adaptive icon whose background layer is plain (~39,44,50)
 * and whose foreground is a squircle tile (~28,32,34, a white glyph) at ~0.76 of the shown part, in a translucent ring
 * (~55% black). Missed before on two counts: the squircle is rounder than a rounded square (superellipse n ~2.8, its
 * diagonal at 0.39 of the side), its rows fill ~0.86 of its box, under [SOLID]; and the ring (alpha ~140 > 128) widened
 * the box. Now the tile is the OPAQUE body (alpha > 200), a rounder tile with straight sides counts ([LOOSE],
 * [straight]), and the box returned is cropped ([fitted]) until PowOS's rounded square, corners included, lies on the
 * body: no plate, ring, shadow or outline band shows anywhere.
 */
object IconFrame {
    /** A box in analysis pixels. */
    data class Box(val x: Int, val y: Int, val w: Int, val h: Int) {
        val side get() = max(w, h)
        val cx get() = x + w / 2f
        val cy get() = y + h / 2f
    }

    /** How solid (row-span filled) a box must be to be a tile of its own: a squircle ~0.96, a rounded square more, a circle ~0.79. */
    private const val SOLID = 0.88f

    /** A rounder tile's solidity (One UI's squircle ~0.86) - counts only with straight sides ([straight]); a circle ~0.79. */
    private const val LOOSE = 0.80f

    /** Colour distance within which a pixel is a frame band's / the plate's colour when fitting ([fitted]). */
    private const val NEAR = 12

    /** The most [fitted] crops a tile's box by, a side, as a share of its side. */
    private const val CROP_MAX = 0.12f

    /** How far from square a tile may be, as a share of its longer side. */
    private const val SQUARE = 0.06f

    /**
     * The inner tile's side, as a share of the frame around it: smaller is a glyph. Up to all but a pixel: even a thin
     * plate rim round a nearly full-size tile reads as a border (the S25, 12-01: "still has like a border around all
     * icons"; 0.94 left a 3% white rim on One UI's wrapped icons).
     */
    private const val MIN_INNER = 0.45f
    private const val MAX_INNER = 0.995f

    /** Colour distance (largest channel difference) under which two pixels are the same plate. */
    private const val SAME = 28

    /** Share of a plate's pixels that must be its one colour (anti-aliasing, a faint gradient). */
    private const val PLAIN = 0.95f

    /**
     * An adaptive icon drawn [n] px square (its shown part, the layers' outer 1/6 cut off): [foreground] and
     * [background] (null: no layer) as ARGB. The foreground's box when it is a whole tile of its own on a plain (or
     * no) background - draw just that box, filling the shape -; null when the icon is a real adaptive one.
     */
    fun wrappedLayer(
        foreground: IntArray,
        background: IntArray?,
        n: Int,
    ): Box? {
        if (background != null && !plain(background, n, Box(0, 0, n, n))) return null
        val content = BooleanArray(n * n) { (foreground[it] ushr 24) > 200 }
        val inner = tile(content, n)?.takeIf { it.side in (MIN_INNER * n).toInt()..(MAX_INNER * n).toInt() } ?: return null
        return fitted(foreground, n, inner, listOfNotNull(edgeBand(foreground, n, inner, content)))
    }

    /**
     * A plain picture drawn [n] px square as ARGB: the box of the tile inside its tile, or null. The outer tile is the
     * picture's opaque box (square, solid); its rim (a band inside its edge) must be one plain colour; the inner tile
     * is what differs from that colour, itself square and solid.
     */
    fun framedPicture(
        argb: IntArray,
        n: Int,
    ): Box? {
        val outer = tile(BooleanArray(n * n) { (argb[it] ushr 24) > 200 }, n) ?: return null
        val rim = rimColour(argb, n, outer) ?: return null
        val content = BooleanArray(n * n) { i ->
            val x = i % n
            val y = i / n
            x in outer.x until outer.x + outer.w && y in outer.y until outer.y + outer.h &&
                (argb[i] ushr 24) > 200 && distance(argb[i], rim) > SAME
        }
        val inner = tile(content, n)?.takeIf { it.side.toFloat() / outer.side in MIN_INNER..MAX_INNER } ?: return null
        return fitted(argb, n, inner, listOfNotNull(rim, edgeBand(argb, n, inner, content)))
    }

    /** The box of [content] when it is a tile: about square and its rows filled edge to edge (holes inside don't count). */
    internal fun tile(
        content: BooleanArray,
        n: Int,
    ): Box? {
        val spans = (0 until n).mapNotNull { y -> span(content, n, y)?.let { (first, last) -> Triple(y, first, last) } }
        if (spans.isEmpty()) return null
        val x0 = spans.minOf { it.second }
        val x1 = spans.maxOf { it.third }
        val box = Box(x0, spans.first().first, x1 - x0 + 1, spans.last().first - spans.first().first + 1)
        val filled = spans.sumOf { (it.third - it.second + 1).toLong() }
        if (abs(box.w - box.h) > SQUARE * box.side) return null
        val area = box.w.toLong() * box.h
        if (filled >= SOLID * area) return box
        if (filled < LOOSE * area) return null
        // Rows filled edge to edge (holes inside don't count: a ring round a body of the plate's colour is a tile too).
        val rows = BooleanArray(n * n)
        for ((y, first, last) in spans) for (x in first..last) rows[y * n + x] = true
        return box.takeIf { straight(rows, n, box) }
    }

    /** Whether each side's middle half of [box] is [content] 5% in from that side: a rounded tile's flat side, not a circle's. */
    private fun straight(
        content: BooleanArray,
        n: Int,
        box: Box,
    ): Boolean {
        val d = max(1, Math.round(0.05f * box.side))
        var all = 0
        var hit = 0
        for (i in box.side / 4..box.side * 3 / 4) {
            val x = box.x + minOf(i, box.w - 1)
            val y = box.y + minOf(i, box.h - 1)
            for (o in intArrayOf((box.y + d) * n + x, (box.y + box.h - 1 - d) * n + x, y * n + box.x + d, y * n + box.x + box.w - 1 - d)) {
                all++
                if (content[o]) hit++
            }
        }
        return hit >= 0.95f * all
    }

    /**
     * The colour of a band round tile [box] - an outline or ring of its own - or null: along each side's middle half, the
     * first [content] pixel in from that side (following a squircle's curve) is of one colour, and a little deeper
     * (beyond 7% of the side) something else lies on every side. A plain ground that runs deeper is the tile itself.
     */
    internal fun edgeBand(
        argb: IntArray,
        n: Int,
        box: Box,
        content: BooleanArray,
    ): Int? {
        val sides = List(4) { ArrayList<IntArray>() }
        val reach = box.side / 4
        fun walk(s: Int, start: Int, step: Int) {
            for (t in 0 until reach) {
                val o = start + step * t
                if (content[o]) return run { sides[s] += intArrayOf(o, step) }
            }
        }
        for (i in box.side / 4 until box.side - box.side / 4) {
            val x = box.x + minOf(i, box.w - 1)
            val y = box.y + minOf(i, box.h - 1)
            walk(0, box.y * n + x, n)
            walk(1, (box.y + box.h - 1) * n + x, -n)
            walk(2, y * n + box.x, 1)
            walk(3, y * n + box.x + box.w - 1, -1)
        }
        val outer = sides.flatten().map { argb[it[0]] }
        if (outer.size < 8) return null
        val c = mean(outer)
        if (outer.count { distance(it, c) <= NEAR } < 0.9f * outer.size) return null
        val deep = max(2, Math.round(box.side * 0.07f)) + 1
        val inside = sides.all { lines -> lines.count { (o, step) -> distance(argb[o + step * deep], c) > NEAR } >= 0.5f * lines.size }
        return c.takeIf { inside }
    }

    /**
     * [box] cropped (the same on every side) by the least that puts PowOS's rounded square ([ICON_RADIUS]), drawn
     * filling it, on the tile's body all round, corners included - opaque, and none of [excluded] (a plate, a band) - so
     * a squircle rounder than PowOS's shape, or a band round it, never shows at its edge. Up to [CROP_MAX]; failing that,
     * the crop that leaves least of the outline off the body.
     */
    internal fun fitted(
        argb: IntArray,
        n: Int,
        box: Box,
        excluded: List<Int>,
    ): Box {
        fun body(p: Int) = (p ushr 24) >= 235 && excluded.none { distance(p, it) <= NEAR }
        fun misses(e: Int): Int {
            val s = box.side - 2 * e - 2f
            return OUTLINE.count { (u, v) ->
                val x = (box.x + e + 1 + u * s).toInt().coerceIn(0, n - 1)
                val y = (box.y + e + 1 + v * s).toInt().coerceIn(0, n - 1)
                !body(argb[y * n + x])
            }
        }
        var best = 0
        var least = Int.MAX_VALUE
        for (e in 0..(CROP_MAX * box.side).toInt()) {
            val m = misses(e)
            // One pixel more: the drawing resamples, and the outline is sampled, not traced.
            if (m == 0) return crop(box, if (e == 0) 0 else minOf(e + 1, (CROP_MAX * box.side).toInt()))
            if (m < least) {
                best = e
                least = m
            }
        }
        return crop(box, best)
    }

    private fun crop(
        box: Box,
        e: Int,
    ) = Box(box.x + e, box.y + e, box.w - 2 * e, box.h - 2 * e)

    /** PowOS's rounded square's outline as fractions of its side: the corners densely, where a rounder tile falls short. */
    private val OUTLINE: List<Pair<Float, Float>> =
        buildList {
            val r = ICON_RADIUS
            for ((cx, cy, sx, sy) in listOf(listOf(r, r, -1f, -1f), listOf(1 - r, r, 1f, -1f), listOf(r, 1 - r, -1f, 1f), listOf(1 - r, 1 - r, 1f, 1f))) {
                for (i in 0..24) {
                    val a = i / 24.0 * Math.PI / 2
                    add((cx + sx * r * Math.cos(a)).toFloat() to (cy + sy * r * Math.sin(a)).toFloat())
                }
            }
            for (t in listOf(0.35f, 0.5f, 0.65f)) addAll(listOf(t to 0f, t to 1f, 0f to t, 1f to t))
        }

    /** Row [y]'s first and last content pixel, or null when it has none. */
    private fun span(
        content: BooleanArray,
        n: Int,
        y: Int,
    ): Pair<Int, Int>? {
        val row = y * n
        val first = (0 until n).firstOrNull { content[row + it] } ?: return null
        return first to (n - 1 downTo first).first { content[row + it] }
    }

    /** The one colour of the band just inside [box]'s edge (corners skipped: they are the shape's curve), or null. */
    private fun rimColour(
        argb: IntArray,
        n: Int,
        box: Box,
    ): Int? {
        // Just inside the edge (3..8 px at 192): an inner tile may come close (One UI's ring at 0.81 of its plate).
        val skip = box.side / 4
        val samples = ArrayList<Int>()
        for (i in skip until box.side - skip) {
            for (d in max(1, box.side / 64) until max(2, box.side / 24)) {
                samples += argb[(box.y + d) * n + box.x + i]
                samples += argb[(box.y + box.h - 1 - d) * n + box.x + i]
                samples += argb[(box.y + i) * n + box.x + d]
                samples += argb[(box.y + i) * n + box.x + box.w - 1 - d]
            }
        }
        if (samples.isEmpty()) return null
        val c = mean(samples)
        return c.takeIf { samples.count { distance(it, c) <= SAME } >= PLAIN * samples.size }
    }

    /** Whether [box] of [argb] is one opaque colour (or fully clear: no plate at all). */
    private fun plain(
        argb: IntArray,
        n: Int,
        box: Box,
    ): Boolean {
        val px = ArrayList<Int>(box.w * box.h)
        for (y in box.y until box.y + box.h) for (x in box.x until box.x + box.w) px += argb[y * n + x]
        if (px.all { (it ushr 24) < 16 }) return true
        if (px.count { (it ushr 24) > 240 } < PLAIN * px.size) return false
        val c = mean(px)
        return px.count { distance(it, c) <= SAME } >= PLAIN * px.size
    }

    private fun mean(px: List<Int>): Int {
        var r = 0L
        var g = 0L
        var b = 0L
        for (p in px) {
            r += (p shr 16) and 0xff
            g += (p shr 8) and 0xff
            b += p and 0xff
        }
        val k = px.size
        return (0xff shl 24) or ((r / k).toInt() shl 16) or ((g / k).toInt() shl 8) or (b / k).toInt()
    }

    private fun distance(
        a: Int,
        b: Int,
    ) = maxOf(
        abs(((a shr 16) and 0xff) - ((b shr 16) and 0xff)),
        abs(((a shr 8) and 0xff) - ((b shr 8) and 0xff)),
        abs((a and 0xff) - (b and 0xff)),
    )
}
