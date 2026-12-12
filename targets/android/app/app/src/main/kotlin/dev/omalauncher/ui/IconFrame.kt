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

    /** The alpha above which a foreground pixel is part of what shows: a translucent tile body or ring counts. */
    private const val LOW = 24

    /**
     * What a translucent tile is seen over when the background layer is clear: One UI's plate, as the S25 screenshots
     * show it round its themed tiles (39,44,50) - the colours the user saw those icons in.
     */
    const val BASE = 0xff272c32.toInt()

    /** Colour distance within which a pixel is a frame band's / the plate's colour when fitting ([fitted]). */
    private const val NEAR = 12

    /** The most [fitted] crops a tile's box by, a side, as a share of its side. */
    private const val CROP_MAX = 0.16f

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
     * [background] (null: no layer) as ARGB. The box of the foreground's tile when it is a whole tile of its own on a
     * plain (or no) background, cropped ([fitted]) so PowOS's shape lies inside any ring round it - the fallback draw
     * when [flatten] can't ground it -; null when the icon is a real adaptive one.
     */
    fun wrappedLayer(
        foreground: IntArray,
        background: IntArray?,
        n: Int,
    ): Box? {
        val tile = wrappedTile(foreground, background, n) ?: return null
        val base = groundOf(background, n) ?: return null
        val comp = IntArray(n * n) { over(foreground[it], base) }
        return fitted(comp, n, tile, Body(listOfNotNull(base, edgeBand(comp, n, tile, visible(foreground))), foreground))
    }

    /**
     * The foreground's tile - its VISIBLE extent (alpha > [LOW]), a translucent body and ring included, never just the
     * opaque glyph on it - when the icon is a tile on a plain (or no) background; null otherwise. One UI's themed icons
     * (the S25, 12-11 evening: "better but its super weird some work some super broken") are a TRANSLUCENT dark
     * squircle (black ~28% over the plate: 28,32,36 over 39,44,50) in a ~60% black ring with an opaque white glyph:
     * f85f1ada took alpha > 200 as the tile, i.e. the glyph - a bubble/rect glyph (Messages, WhatsApp, YouTube, Gmail,
     * Discord, Firefox, Gallery, WireGuard) was blown up to fill the face, a thin one (Phone, Settings, X, Spotify,
     * Terminal) was no tile at all and kept the plate and ring.
     */
    fun wrappedTile(
        foreground: IntArray,
        background: IntArray?,
        n: Int,
    ): Box? {
        if (background != null && !plain(background, n, Box(0, 0, n, n))) return null
        val seen = tile(visible(foreground), n) ?: return null
        // An opaque body nearly as big (a soft shadow or thin ring round it) is the tile; a smaller opaque part is a
        // glyph on a translucent tile, never the tile.
        val body = tile(BooleanArray(n * n) { (foreground[it] ushr 24) > 200 }, n)?.takeIf { it.side >= 0.75f * seen.side }
        return (body ?: seen).takeIf { it.side in (MIN_INNER * n).toInt()..(MAX_INNER * n).toInt() }
    }

    /** The opaque colour a translucent tile is seen over: the plain background layer's, else [BASE]; null: not plain. */
    fun groundOf(
        background: IntArray?,
        n: Int,
    ): Int? {
        if (background == null || background.all { (it ushr 24) < 16 }) return BASE
        return mean(background.toList()).takeIf { plain(background, n, Box(0, 0, n, n)) }
    }

    /**
     * The foreground [fg] (n x n, drawn with its tile filling the square) over [base], its tile's surround - the ring or
     * outline along its edge, and everything outside the tile - replaced by the tile's own ground (its body's colour
     * just inside the ring): one seamless tile filling PowOS's shape, the glyph at its natural size within it (its share
     * of the tile, ~1.3x what it was on the plate at 0.76). Null when the body just inside the edge is not one colour (a
     * gradient, a picture): then the caller crops instead ([wrappedLayer]).
     */
    fun flatten(
        fg: IntArray,
        base: Int,
        n: Int,
    ): IntArray? {
        val mask = visible(fg)
        val tile = tile(mask, n) ?: return null
        val comp = IntArray(n * n) { over(fg[it], base) }
        val band = edgeBand(comp, n, tile, mask)
        val depth = (band?.let { ringDepth(comp, edgeLines(n, tile, mask).flatten(), tile.side / 4, it) } ?: 0) + 1
        val inside = depthMap(mask, n)
        val ring = ArrayList<Int>()
        for (i in inside.indices) if (inside[i] in depth + 1..depth + 3) ring += comp[i]
        if (ring.size < 8) return null
        val ground = mean(ring)
        if (ring.count { distance(it, ground) <= NEAR } < PLAIN * ring.size) return null
        return IntArray(n * n) { if (inside[it] > depth) comp[it] else ground }
    }

    /**
     * [face] (n x n ARGB: an app's tile drawn with its box filling the square) with what lies round the tile - the
     * clear or translucent (alpha <= 200) area reached from the square's edge, a squircle's corners that PowOS's rounder
     * -cornered square leaves uncovered - and the tile's outermost [edge] px (its anti-aliased rim) painted with the
     * tile's own colour there: each such pixel the colour of the nearest tile pixel [edge] px in, a gradient or a
     * different colour per side carrying on as the tile has it (clamp to edge). The tile's art keeps its true size: the
     * face is the tile, never a crop into it (the S25 12-12: "some icons like wireguard seem zoomed in" - a crop inside
     * the squircle so PowOS's corners lay on its body magnified every tile ~1.19x and cut art near its edge). Opaque out.
     */
    fun edgeFilled(
        face: IntArray,
        n: Int,
        edge: Int,
    ): IntArray {
        val around = surround(face, n) ?: return face.copyOf()
        val d = depthFrom(around, n)
        val seedDepth = 3 * edge
        val seed = nearestSeeds(d, n, seedDepth)
        val filled = BooleanArray(n * n) { d[it] < seedDepth && seed[it] >= 0 }
        val out = IntArray(n * n) { if (filled[it]) face[seed[it]] or (0xff shl 24) else face[it] }
        // One 3x3 average over the painted pixels only: a nearest-seed fill leaves 1 px steps along a curve.
        return IntArray(n * n) { if (filled[it]) meanAround(out, filled, n, it) else out[it] }
    }

    /** The see-through (alpha <= 200) pixels of [face] connected to the square's edge; null when there are none. */
    private fun surround(
        face: IntArray,
        n: Int,
    ): BooleanArray? {
        val around = BooleanArray(n * n)
        val queue = IntArray(n * n)
        var tail = 0
        val reach = { i: Int ->
            if (!around[i] && (face[i] ushr 24) <= 200) {
                around[i] = true
                queue[tail++] = i
            }
        }
        for (t in 0 until n) for (i in intArrayOf(t, (n - 1) * n + t, t * n, t * n + n - 1)) reach(i)
        var head = 0
        while (head < tail) {
            val i = queue[head++]
            for (j in neighbours4(i, n)) reach(j)
        }
        return around.takeIf { tail > 0 }
    }

    /** [i]'s up-to-4 straight neighbours in an n x n square. */
    private fun neighbours4(
        i: Int,
        n: Int,
    ): List<Int> {
        val x = i % n
        return listOfNotNull((i - 1).takeIf { x > 0 }, (i + 1).takeIf { x < n - 1 }, (i - n).takeIf { i >= n }, (i + n).takeIf { i < n * n - n })
    }

    /** Each pixel's depth (x3, chamfer 3-4) from the [from] pixels; the square's own edge is not one of them. */
    private fun depthFrom(
        from: BooleanArray,
        n: Int,
    ): IntArray {
        val d = IntArray(n * n) { if (from[it]) 0 else 1 shl 20 }
        for (i in 0 until n * n) chamferStep(d, n, i, 1)
        for (i in n * n - 1 downTo 0) chamferStep(d, n, i, -1)
        return d
    }

    /** One chamfer (3-4) update of [d] at [i] from the neighbours already passed ([s] 1: forward, -1: back). */
    private fun chamferStep(
        d: IntArray,
        n: Int,
        i: Int,
        s: Int,
    ) {
        if (d[i] == 0) return
        val x = i % n
        val y = i / n
        var m = d[i]
        for ((dx, dy) in NEIGHBOURS) {
            val nx = x - s * dx
            val ny = y - s * dy
            if (nx in 0 until n && ny in 0 until n) m = minOf(m, d[ny * n + nx] + if (dx != 0 && dy != 0) 4 else 3)
        }
        d[i] = m
    }

    /** For each pixel shallower than [seedDepth] in [d], the nearest pixel at least that deep (-1: none); deep ones themselves. */
    private fun nearestSeeds(
        d: IntArray,
        n: Int,
        seedDepth: Int,
    ): IntArray {
        val seed = IntArray(n * n) { if (d[it] >= seedDepth) it else -1 }
        repeat(2) {
            // A seed's own pixel is its nearest (distance 0): no neighbour replaces it.
            for (i in 0 until n * n) seedStep(seed, n, i, 1)
            for (i in n * n - 1 downTo 0) seedStep(seed, n, i, -1)
        }
        return seed
    }

    /** [seed] at [i]: the nearest of its own and its passed neighbours' seeds ([s] 1: forward, -1: back). */
    private fun seedStep(
        seed: IntArray,
        n: Int,
        i: Int,
        s: Int,
    ) {
        val x = i % n
        val y = i / n
        for ((dx, dy) in NEIGHBOURS) {
            val nx = x - s * dx
            val ny = y - s * dy
            val c = if (nx in 0 until n && ny in 0 until n) seed[ny * n + nx] else -1
            if (c >= 0 && (seed[i] < 0 || dist2(i, c, n) < dist2(i, seed[i], n))) seed[i] = c
        }
    }

    private fun dist2(
        i: Int,
        j: Int,
        n: Int,
    ): Int {
        val dx = i % n - j % n
        val dy = i / n - j / n
        return dx * dx + dy * dy
    }

    /** The mean of [px] over [i]'s 3x3 neighbourhood, [filled] pixels only. */
    private fun meanAround(
        px: IntArray,
        filled: BooleanArray,
        n: Int,
        i: Int,
    ): Int {
        val x = i % n
        val y = i / n
        val near = (-1..1).flatMap { dy -> (-1..1).map { dx -> (x + dx) to (y + dy) } }
            .filter { (a, b) -> a in 0 until n && b in 0 until n && filled[b * n + a] }
            .map { (a, b) -> px[b * n + a] }
        return mean(near)
    }

    /** The tile rim [edgeFilled] paints over in a face [size] px square: its anti-aliased edge, ~1.5%. */
    fun rimFor(size: Int) = max(2, size / 64)

    /** The pixels a forward sweep has passed (mirrored going back): left, up-left, up, up-right. */
    private val NEIGHBOURS = listOf(1 to 0, 1 to 1, 0 to 1, -1 to 1)

    /** How deep (px) the band of colour [band] runs in from a tile's edge [lines] (up to [reach]), the median. */
    private fun ringDepth(
        comp: IntArray,
        lines: List<IntArray>,
        reach: Int,
        band: Int,
    ): Int {
        val runs = lines.map { (o, step) ->
            var d = 0
            while (d < reach && distance(comp[o + step * d], band) <= NEAR) d++
            d
        }
        return runs.sorted()[runs.size / 2]
    }

    /** The alpha of [layer]'s tile body: the median 12% in from [box]'s sides (past a ring, short of a glyph). */
    private fun bodyAlpha(
        layer: IntArray,
        n: Int,
        box: Box,
    ): Int {
        val d = Math.round(box.side * 0.12f)
        val a = edgeLines(n, box, visible(layer)).flatten().mapNotNull { (o, step) -> layer.getOrNull(o + step * d)?.let { it ushr 24 } }
        return if (a.isEmpty()) 255 else a.sorted()[a.size / 2]
    }

    /** Each pixel's depth inside [mask] (px, chamfer: 1 straight, ~1.4 diagonal; 0 outside). */
    private fun depthMap(
        mask: BooleanArray,
        n: Int,
    ): IntArray {
        val d = IntArray(n * n) { if (mask[it]) 1 shl 20 else 0 }
        chamfer(d, n, 1)
        chamfer(d, n, -1)
        return IntArray(n * n) { (d[it] + 5) / 10 }
    }

    /** One chamfer pass over [d] ([dir] 1: top-left to bottom-right, -1: back): each cell its least neighbour's + step. */
    private fun chamfer(
        d: IntArray,
        n: Int,
        dir: Int,
    ) {
        fun at(x: Int, y: Int) = if (x in 0 until n && y in 0 until n) d[y * n + x] else 0
        val order = if (dir > 0) 0 until n * n else (n * n - 1) downTo 0
        for (i in order) {
            if (d[i] == 0) continue
            val x = i % n
            val y = i / n
            d[i] = minOf(d[i], at(x - dir, y) + 10, at(x, y - dir) + 10, at(x - dir, y - dir) + 14, at(x + dir, y - dir) + 14)
        }
    }

    private fun visible(argb: IntArray) = BooleanArray(argb.size) { (argb[it] ushr 24) > LOW }

    /** [top] over the opaque [under], source-over: an opaque pixel. */
    private fun over(
        top: Int,
        under: Int,
    ): Int {
        val a = top ushr 24
        fun ch(sh: Int) = (((top shr sh) and 0xff) * a + ((under shr sh) and 0xff) * (255 - a)) / 255
        return (0xff shl 24) or (ch(16) shl 16) or (ch(8) shl 8) or ch(0)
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
        return fitted(argb, n, inner, Body(listOfNotNull(rim, edgeBand(argb, n, inner, content))))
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
        val sides = edgeLines(n, box, content)
        val outer = sides.flatten().map { argb[it[0]] }
        if (outer.size < 8) return null
        val c = mean(outer)
        if (outer.count { distance(it, c) <= NEAR } < 0.9f * outer.size) return null
        val deep = max(2, Math.round(box.side * 0.07f)) + 1
        val inside = sides.all { lines -> lines.count { (o, step) -> distance(argb[o + step * deep], c) > NEAR } >= 0.5f * lines.size }
        return c.takeIf { inside }
    }

    /**
     * Per side of [box], for lines across its middle half: the offset of the first [content] pixel in from that side and
     * the offset step one pixel further in. Lines meeting no content within a quarter of the side are left out.
     */
    private fun edgeLines(
        n: Int,
        box: Box,
        content: BooleanArray,
    ): List<List<IntArray>> {
        val sides = List(4) { ArrayList<IntArray>() }
        val reach = box.side / 4
        fun walk(s: Int, start: Int, step: Int) {
            for (t in 0 until reach) {
                val o = start + step * t
                if (o in content.indices && content[o]) return run { sides[s] += intArrayOf(o, step) }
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
        return sides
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
        body: Body,
    ): Box {
        val last = (CROP_MAX * box.side).toInt()
        val b = body.copy(alpha = body.layer?.let { bodyAlpha(it, n, box) })
        val misses = (0..last).map { e -> misses(argb, n, crop(box, e), b) }
        val first = misses.indexOf(0)
        // One pixel more: the drawing resamples, and the outline is sampled, not traced.
        if (first >= 0) return crop(box, if (first == 0) 0 else minOf(first + 1, last))
        return crop(box, misses.indexOf(misses.min()))
    }

    /**
     * What a tile's body is: not one of [excluded] (a plate, a band), and - with the [layer] the tile was drawn from - of
     * the body's own alpha: a ring, shadow or padding round it is more or less see-through than the body, whatever its
     * colour over the ground (One UI's: body ~28%, ring ~60%).
     */
    data class Body(
        val excluded: List<Int>,
        val layer: IntArray? = null,
        val alpha: Int? = null,
    )

    /** How many points of PowOS's outline, drawn filling [box] (1 px inside), are off the tile's [body]. */
    private fun misses(
        argb: IntArray,
        n: Int,
        box: Box,
        body: Body,
    ): Int {
        val alpha = body.alpha
        val s = box.side - 2f
        return OUTLINE.count { (u, v) ->
            val i = (box.y + 1 + v * s).toInt().coerceIn(0, n - 1) * n + (box.x + 1 + u * s).toInt().coerceIn(0, n - 1)
            !onBody(argb[i], body, alpha?.let { abs((body.layer!![i] ushr 24) - it) <= 24 } ?: true)
        }
    }

    private fun onBody(
        p: Int,
        body: Body,
        sameAlpha: Boolean,
    ) = sameAlpha && (p ushr 24) >= 235 && body.excluded.none { distance(p, it) <= NEAR }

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
