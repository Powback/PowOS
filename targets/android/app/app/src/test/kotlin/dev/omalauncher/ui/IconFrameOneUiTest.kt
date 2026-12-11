package dev.omalauncher.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.math.abs
import kotlin.math.pow

/**
 * IconFrame on One UI's themed icons (the S25, 12-11: "the s25 still has like a border around the icons"): a squircle
 * tile (superellipse n ~2.8 - its diagonal at 0.39 of the side in the user's screenshots - body ~28,32,34, a white glyph)
 * in a translucent ring, on a plain ~39,44,50 background layer. Each must be unwrapped so that PowOS's rounded square,
 * drawn filling the returned box, lies on the tile's body all round - corners included: no plate, ring, shadow or
 * outline shows. Analysed at 192 px, as IconMask does.
 */
class IconFrameOneUiTest {
    private val n = 192
    private val plate = argb(255, 39, 44, 50)
    private val body = argb(255, 28, 32, 34)
    private val white = argb(255, 255, 255, 255)

    private fun argb(
        a: Int,
        r: Int,
        g: Int,
        b: Int,
    ) = (a shl 24) or (r shl 16) or (g shl 8) or b

    private fun canvas(fill: Int = 0) = IntArray(n * n) { fill }

    /** A superellipse |x|^e + |y|^e <= 1 of side [s], centred at ([cx], [cy]), painted [c] (alpha-blended over what is there). */
    private fun IntArray.squircle(
        s: Int,
        c: Int,
        e: Double = 2.8,
        cx: Double = n / 2.0,
        cy: Double = n / 2.0,
        replace: Boolean = false,
    ) = apply {
        val h = s / 2.0
        for (j in 0 until n) for (i in 0 until n) {
            val x = abs(i + 0.5 - cx) / h
            val y = abs(j + 0.5 - cy) / h
            if (x.pow(e) + y.pow(e) <= 1.0) this[j * n + i] = if (replace) c else over(c, this[j * n + i])
        }
    }

    /** A white glyph: a ring round the centre. */
    private fun IntArray.glyph() = apply {
        for (j in 0 until n) for (i in 0 until n) {
            val d = Math.hypot(i + 0.5 - n / 2.0, j + 0.5 - n / 2.0)
            if (d in 20.0..26.0) this[j * n + i] = white
        }
    }

    /** [top] over [under], source-over. */
    private fun over(
        top: Int,
        under: Int,
    ): Int {
        val a = (top ushr 24) / 255.0
        val ua = (under ushr 24) / 255.0
        val oa = a + ua * (1 - a)
        if (oa == 0.0) return 0
        fun ch(sh: Int) = ((((top shr sh) and 0xff) * a + ((under shr sh) and 0xff) * ua * (1 - a)) / oa).toInt()
        return argb((oa * 255).toInt(), ch(16), ch(8), ch(0))
    }

    /** PowOS's rounded square drawn filling [box] lies on [pic]'s body (opaque, ~[want]) all round, 1 px inside. */
    private fun assertOnBody(
        pic: IntArray,
        box: IconFrame.Box?,
        side: Int,
        want: Int = body,
    ) {
        assertNotNull("not unwrapped: the plate and the ring frame the tile", box)
        val r = ICON_RADIUS
        val s = box!!.side - 2f
        val off = ArrayList<String>()
        for ((cx, cy, sx, sy) in listOf(listOf(r, r, -1f, -1f), listOf(1 - r, r, 1f, -1f), listOf(r, 1 - r, -1f, 1f), listOf(1 - r, 1 - r, 1f, 1f))) {
            for (i in 0..16) {
                val a = i / 16.0 * Math.PI / 2
                val x = (box.x + 1 + (cx + sx * r * Math.cos(a)) * s).toInt()
                val y = (box.y + 1 + (cy + sy * r * Math.sin(a)) * s).toInt()
                val p = pic[y * n + x]
                val near = maxOf(abs(((p shr 16) and 0xff) - ((want shr 16) and 0xff)), abs(((p shr 8) and 0xff) - ((want shr 8) and 0xff)), abs((p and 0xff) - (want and 0xff))) <= 16
                if ((p ushr 24) < 240 || !near) off += "($x,$y)=${Integer.toHexString(p)}"
            }
        }
        assertTrue("PowOS's shape in $box leaves the body at ${off.size} points: ${off.take(4)}", off.isEmpty())
        assertTrue("cropped too far: $box of a $side px body", box.side >= 0.85f * side)
    }

    @Test
    fun `One UI themed icon - squircle in a translucent ring on a plain layer - is unwrapped onto its body`() {
        val fg = canvas().squircle(156, argb(140, 0, 0, 0)).squircle(146, body).glyph()
        assertOnBody(fg, IconFrame.wrappedLayer(fg, canvas(plate), n), 146)
    }

    @Test
    fun `an adaptive tile at 68 percent with a soft drop shadow is unwrapped`() {
        val fg = canvas()
        for ((grow, a) in listOf(10 to 30, 6 to 60, 3 to 100)) fg.squircle(130 + 2 * grow, argb(a, 0, 0, 0), cy = n / 2.0 + 3)
        fg.squircle(130, body).glyph()
        assertOnBody(fg, IconFrame.wrappedLayer(fg, canvas(plate), n), 130)
    }

    @Test
    fun `a tile in a wide clear margin with a light translucent ring is unwrapped`() {
        val fg = canvas().squircle(122, argb(100, 255, 255, 255)).squircle(110, body).glyph()
        assertOnBody(fg, IconFrame.wrappedLayer(fg, canvas(plate), n), 110)
    }

    @Test
    fun `a tile in an opaque contrasting outline is unwrapped inside the outline`() {
        val fg = canvas().squircle(152, argb(255, 154, 154, 154)).squircle(142, body).glyph()
        assertOnBody(fg, IconFrame.wrappedLayer(fg, canvas(plate), n), 142)
    }

    @Test
    fun `a flattened One UI icon - plate, ring and tile in one picture - is unwrapped onto the tile`() {
        // The ring as the screenshot shows it over the plate: 17,17,17 (black at ~65%).
        val pic = canvas().squircle(n, plate, e = 4.0).squircle(156, argb(165, 0, 0, 0)).squircle(146, body).glyph()
        assertOnBody(pic, IconFrame.framedPicture(pic, n), 146)
    }

    @Test
    fun `circles and glyphs on a plain layer stay as they are`() {
        assertNull(IconFrame.wrappedLayer(canvas().squircle(140, body, e = 2.0), canvas(plate), n))
        assertNull(IconFrame.wrappedLayer(canvas().squircle(130, argb(140, 0, 0, 0), e = 2.0).squircle(120, body, e = 2.0), canvas(plate), n))
        assertNull(IconFrame.wrappedLayer(canvas().glyph(), canvas(plate), n))
    }

    // The S25's themed icons as they really are (screenshots 12-11 18:43 and 20:27): a TRANSLUCENT tile - black ~28%
    // (28,32,36 over the 39,44,50 plate), in a ~60% black ring (16,18,20 over it) - with an opaque white glyph. Shown
    // area 192: the ring's outer edge 146 (0.76), the body 134. Glyphs as measured on the plate: Messages' bubble
    // 0.505 of the face = 0.66 of the tile (a solid blob: f85f1ada took it for the tile and blew it up to fill the face),
    // Phone's handset 0.42 = 0.55 of the tile (thin: no tile at all, so plate + ring stayed).
    private val bodyTint = argb(72, 0, 0, 0)
    private val ringTint = argb(153, 0, 0, 0)

    /** A themed tile of ring side [s] (body 92% of it) with a [blob] glyph (a solid white blob) or a thin ring glyph, both [g] of the tile. */
    private fun themed(
        s: Int,
        g: Double,
        blob: Boolean,
    ): IntArray {
        // One layer: the body's own alpha inside the ring, not the two stacked.
        val fg = canvas().squircle(s, ringTint).squircle((s * 0.918).toInt(), bodyTint, replace = true)
        if (blob) return fg.squircle((s * g).toInt(), white, e = 2.4)
        val r = s * g / 2
        for (j in 0 until n) for (i in 0 until n) {
            val d = Math.hypot(i + 0.5 - n / 2.0, j + 0.5 - n / 2.0)
            if (d in r - s * 0.04..r) fg[j * n + i] = white
        }
        return fg
    }

    private fun assertTile(
        box: IconFrame.Box?,
        what: String,
    ) {
        assertNotNull("$what: not unwrapped - the plate and the ring stay round it", box)
        assertTrue("$what: $box is the glyph, not the tile (ring 146, body 134)", box!!.side >= 110 && box.side <= 146)
    }

    @Test
    fun `One UI translucent tile with a big solid glyph (Messages) unwraps the tile, never the glyph`() {
        for (bg in listOf(canvas(), canvas(plate))) assertTile(IconFrame.wrappedLayer(themed(146, 0.66, blob = true), bg, n), "Messages")
    }

    @Test
    fun `One UI translucent tile with a thin glyph (Phone) is unwrapped too`() {
        for (bg in listOf(canvas(), canvas(plate))) assertTile(IconFrame.wrappedLayer(themed(146, 0.55, blob = false), bg, n), "Phone")
    }

    @Test
    fun `the tile is the visible extent, not the opaque glyph`() {
        assertEquals(146.0, IconFrame.wrappedTile(themed(146, 0.66, blob = true), null, n)!!.side.toDouble(), 2.0)
    }

    /** [flatten] of a themed tile drawn filling the square: one ground, no ring or plate, the glyph at its share of the tile. */
    private fun assertFlat(
        g: Double,
        blob: Boolean,
    ) {
        val out = IconFrame.flatten(themed(n, g, blob), IconFrame.BASE, n)
        assertNotNull("not grounded", out)
        val ground = argb(255, 28, 32, 36)
        var x0 = n
        var x1 = -1
        val off = ArrayList<String>()
        for (j in 0 until n) for (i in 0 until n) {
            val p = out!![j * n + i]
            val bright = ((p shr 8) and 0xff) > 128
            if (bright) {
                x0 = minOf(x0, i)
                x1 = maxOf(x1, i)
            }
            val d = maxOf(abs(((p shr 16) and 0xff) - 28), abs(((p shr 8) and 0xff) - 32), abs((p and 0xff) - 36))
            // Not the glyph or its anti-aliased edge, so the ground: the ring (16,18,20) and the plate must be gone.
            if (!bright && d > 4 && Math.hypot(i + 0.5 - n / 2.0, j + 0.5 - n / 2.0) > n * g / 2 + 3) off += "($i,$j)=${Integer.toHexString(p)}"
        }
        assertTrue("ring/plate left at ${off.size} px: ${off.take(4)}; ground ${Integer.toHexString(ground)}", off.isEmpty())
        val share = (x1 - x0 + 1).toDouble() / n
        assertTrue("glyph $share of the face: want its share of the tile (~$g), at most 0.75", share <= 0.75 && abs(share - g) < 0.05)
    }

    @Test
    fun `a flattened themed tile shows one ground and the glyph at its natural size`() {
        assertFlat(0.66, blob = true)
        assertFlat(0.55, blob = false)
    }
}
