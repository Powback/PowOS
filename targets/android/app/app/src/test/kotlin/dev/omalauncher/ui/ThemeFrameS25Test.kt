package dev.omalauncher.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.awt.image.BufferedImage
import javax.imageio.ImageIO

/**
 * The S25's themed icons, real ones (src/test/resources/icons/s25: the device's own "send icon diagnostics", 12-12,
 * each app's getIcon(0) - a 144 px BitmapDrawable One UI's icon theme pre-rendered: outline, translucent plate, the app's
 * picture inside). The user, 12-12: "spotify and settings and x and phone still has the issue and a bunch of others,
 * but some are ok" - per-icon frame detection left the theme's plate + outline inside PowOS's shape on those. Every
 * baked face must have no outline or plate ring at its edge; the ones that failed take the learned theme frame.
 */
class ThemeFrameS25Test {
    /** The theme's outline colour, measured on all 250 S25 icons (18,18,18 opaque). */
    private val outline = 0xff121212.toInt()

    private val broken = listOf("com.spotify.music", "com.android.settings", "com.twitter.android", "com.samsung.android.dialer", "com.termux",
        "com.sec.android.app.camera", "com.netflix.mediaclient", "com.sec.android.app.clockpackage")
    private val good = listOf("com.whatsapp", "com.google.android.youtube", "com.google.android.gm", "com.android.chrome",
        "com.google.android.apps.maps", "com.discord", "com.instagram.android", "com.Slack", "com.anthropic.claude", "com.samsung.android.calendar",
        "com.wireguard.android")

    /** A fixture at the bitmap's own 144 px (a diagnostics raw.png, drawn at 108 dp, shrunk as icon-bake-check does). */
    private fun icon(name: String): BufferedImage =
        ImageIO.read(javaClass.getResource("/icons/s25/$name.png")!!).let { if (it.width == 144) it else IconBakeJvm.shrunk(it, 144) }

    /** Every fixture, the broken ones interleaved (the order icons arrive in is the drawer's, alphabetical). */
    private val all = (broken + good).sortedBy { it.lowercase() }

    private fun learned(): ThemeFrames = ThemeFrames().also { f -> all.forEach { IconBakeJvm.plan(icon(it), f) } }

    @Test
    fun `the theme frame is learned from the icons and every one of them wears it`() {
        val frames = learned()
        assertEquals("one frame learned", 1, frames.generation)
        for (name in all) {
            val plan = IconBakeJvm.plan(icon(name), frames)
            assertEquals("$name's path", "themeFrame", plan.path)
            // The frame: outline + plate, ~1/6 of the side (24 of 144) - measured on all 250.
            val depth = plan.frame!!.depth
            assertTrue("$name: frame depth $depth of ${IconBakeJvm.FRAME_N}", depth in 28..36)
        }
    }

    @Test
    fun `no baked face keeps the theme's outline or a plate ring at its edge`() {
        val frames = learned()
        val faults = all.mapNotNull { name ->
            val img = icon(name)
            val plan = IconBakeJvm.plan(img, frames)
            IconBakeJvm.edgeFaults(IconBakeJvm.bake(img, plan, 195), outline, plate = !plan.tile).takeIf { it.isNotEmpty() }?.let { "$name (${plan.path}, tile ${plan.tile}): ${it.take(3)}" }
        }
        assertTrue("faces with the frame at their edge:\n" + faults.joinToString("\n"), faults.isEmpty())
    }

    @Test
    fun `apps whose picture is a tile fill the face with it, system glyphs sit on the plate`() {
        val frames = learned()
        for (name in listOf("com.spotify.music", "com.twitter.android", "com.termux", "com.whatsapp", "com.google.android.youtube", "com.discord")) {
            assertTrue("$name fills the face with its own tile", IconBakeJvm.plan(icon(name), frames).tile)
        }
        for (name in listOf("com.android.settings", "com.samsung.android.dialer")) {
            assertTrue("$name is a glyph on the plate", !IconBakeJvm.plan(icon(name), frames).tile)
        }
    }

    /** [img] ([IconBakeJvm.FRAME_N] square) cut to [b] and drawn [size] square: the tile at its true proportion. */
    private fun tileAt(
        img: BufferedImage,
        b: IconFrame.Box,
        size: Int,
    ): BufferedImage {
        val out = BufferedImage(size, size, BufferedImage.TYPE_INT_ARGB)
        val g = out.createGraphics()
        // Over the ground the bake draws it on (a translucent tile reads over it).
        g.color = java.awt.Color(IconFrame.BASE, true)
        g.fillRect(0, 0, size, size)
        g.setRenderingHint(java.awt.RenderingHints.KEY_INTERPOLATION, java.awt.RenderingHints.VALUE_INTERPOLATION_BILINEAR)
        g.drawImage(img, 0, 0, size, size, b.x, b.y, b.x + b.w, b.y + b.h, null)
        g.dispose()
        return out
    }

    /** The app's tile in [icon]: the opaque part of the frame's inside (measured here, not taken from the plan). */
    private fun tileBox(
        icon: BufferedImage,
        frame: ThemeFrame,
    ): IconFrame.Box {
        val n = IconBakeJvm.FRAME_N
        val px = IconBakeJvm.argb(IconBakeJvm.scaled(icon, n))
        val inner = frame.inner
        var x0 = n
        var y0 = n
        var x1 = -1
        var y1 = -1
        for (y in inner.y until inner.y + inner.h) for (x in inner.x until inner.x + inner.w) {
            if ((px[y * n + x] ushr 24) > 200) {
                x0 = minOf(x0, x)
                y0 = minOf(y0, y)
                x1 = maxOf(x1, x)
                y1 = maxOf(y1, y)
            }
        }
        return IconFrame.Box(x0, y0, x1 - x0 + 1, y1 - y0 + 1)
    }

    @Test
    fun `a tile icon keeps its art at its true size - wireguard's dragon is not zoomed or cut`() {
        // The user 12-12 (after 8aa015c6): "some icons like wireguard seem zoomed in" - the crop inside the squircle
        // magnified every tile ~1.19x and cut the dragon's head off.
        val frames = learned()
        val img = icon("com.wireguard.android")
        val plan = IconBakeJvm.plan(img, frames)
        assertTrue("wireguard is a tile", plan.tile)
        val size = 195
        val baked = IconBakeJvm.bake(img, plan, size)
        val truth = tileAt(IconBakeJvm.scaled(img, IconBakeJvm.FRAME_N), tileBox(img, plan.frame!!), size)
        // The dragon (white, opaque): its extent as a share of the face vs of the tile.
        fun art(i: BufferedImage): FloatArray {
            var x0 = size
            var y0 = size
            var x1 = -1
            var y1 = -1
            for (y in 0 until size) for (x in 0 until size) {
                val p = i.getRGB(x, y)
                if ((p ushr 24) > 200 && ((p shr 16) and 0xff) > 200 && ((p shr 8) and 0xff) > 200 && (p and 0xff) > 200) {
                    x0 = minOf(x0, x)
                    y0 = minOf(y0, y)
                    x1 = maxOf(x1, x)
                    y1 = maxOf(y1, y)
                }
            }
            return floatArrayOf(x0.toFloat(), y0.toFloat(), (x1 - x0 + 1).toFloat(), (y1 - y0 + 1).toFloat())
        }
        val a = art(baked)
        val t = art(truth)
        assertTrue("the dragon is inside the face, not cut: ${a.toList()}", a[1] >= 3 && a[0] >= 3)
        assertEquals("dragon width scale vs the raw tile (${a.toList()} vs ${t.toList()})", 1f, a[2] / t[2], 0.03f)
        assertEquals("dragon height scale vs the raw tile (${a.toList()} vs ${t.toList()})", 1f, a[3] / t[3], 0.03f)
        // The tile's corners (its squircle rounder than PowOS's square) are the tile's red, not the theme's plate.
        val red = truth.getRGB(7, size / 4)
        // Just inside PowOS's rounded corner, on the diagonal: where the squircle's own corner leaves the plate.
        val c = Math.round(size * ICON_RADIUS * (1 - 0.7071f)) + 4
        for ((x, y) in listOf(c to c, size - 1 - c to c, c to size - 1 - c, size - 1 - c to size - 1 - c)) {
            val p = baked.getRGB(x, y)
            assertTrue("corner ($x,$y) ${Integer.toHexString(p)} is the tile's edge ${Integer.toHexString(red)}",
                (p ushr 24) > 235 && IconBakeJvm.distance(p, red) <= 24)
        }
    }

    @Test
    fun `every tile face is its tile at true scale - no crop into it`() {
        val frames = learned()
        val size = 195
        val off = all.mapNotNull { name ->
            val img = icon(name)
            val plan = IconBakeJvm.plan(img, frames)
            if (!plan.tile) return@mapNotNull null
            val baked = IconBakeJvm.bake(img, plan, size)
            val truth = tileAt(IconBakeJvm.scaled(img, IconBakeJvm.FRAME_N), tileBox(img, plan.frame!!), size)
            // The middle (away from the painted corners): the same picture, pixel for pixel, give or take resampling.
            var sum = 0L
            var k = 0
            for (y in size / 6 until size - size / 6) for (x in size / 6 until size - size / 6) {
                sum += IconBakeJvm.distance(baked.getRGB(x, y), truth.getRGB(x, y))
                k++
            }
            val mean = sum.toFloat() / k
            // New: 1.1..5.1 (Instagram's busy gradient resamples worst); the 8aa015c6 crop: 15.9..87.9.
            "$name: mean difference $mean".takeIf { mean > 8f }
        }
        assertTrue("tile faces not at the tile's own scale:\n" + off.joinToString("\n"), off.isEmpty())
    }

    @Test
    fun `the old per-icon decision fails the edge check on the broken icons - the check sees the bug`() {
        for (name in listOf("com.spotify.music", "com.android.settings", "com.twitter.android", "com.samsung.android.dialer", "com.termux")) {
            val img = icon(name)
            val old = IconBakeJvm.oldPlan(img)
            assertEquals("$name took the plain path before", "plain", old.path)
            assertTrue("$name: old bake passes the edge check", IconBakeJvm.edgeFaults(IconBakeJvm.bake(img, old, 195), outline, plate = true).isNotEmpty())
        }
    }

    @Test
    fun `icons that share only a clear margin learn no frame`() {
        // Unthemed legacy icons (OxygenOS, the emulator): different pictures in the same clear margin.
        val frames = ThemeFrames()
        val n = IconBakeJvm.FRAME_N
        for (k in 0 until 24) {
            val px = IntArray(n * n)
            val c = (0xff shl 24) or ((k * 37 % 256) shl 16) or ((k * 91 % 256) shl 8) or (k * 53 % 256)
            for (y in 30 until n - 30) for (x in 30 until n - 30) if ((x + y + k) % 7 != 0) px[y * n + x] = c
            assertNull(frames.offer("144x144", px, n))
        }
        assertEquals(0, frames.generation)
    }

    @Test
    fun `a frame is learned only from a real ring, and a new theme relearns`() {
        val frames = learned()
        assertNotNull(frames.offer("144x144", IconBakeJvm.argb(IconBakeJvm.scaled(icon("com.whatsapp"), IconBakeJvm.FRAME_N)), IconBakeJvm.FRAME_N))
        // Another theme: the same icons with their frame recoloured (outline white): no longer this frame; relearnt after 8.
        val recoloured = all.map { name ->
            val px = IconBakeJvm.argb(IconBakeJvm.scaled(icon(name), IconBakeJvm.FRAME_N))
            IntArray(px.size) { i -> if ((px[i] ushr 24) >= 200 && IconBakeJvm.distance(px[i], outline) <= 10) 0xffe0e0e0.toInt() else px[i] }
        }
        val seen = recoloured.map { frames.offer("144x144", it, IconBakeJvm.FRAME_N) }
        assertNull("the old frame doesn't fit the new theme", seen.first())
        assertEquals("the new theme's frame learned", 2, frames.generation)
        assertNotNull(frames.offer("144x144", recoloured.first(), IconBakeJvm.FRAME_N))
    }
}
