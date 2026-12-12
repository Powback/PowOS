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
        "com.google.android.apps.maps", "com.discord", "com.instagram.android", "com.Slack", "com.anthropic.claude", "com.samsung.android.calendar")

    private fun icon(name: String): BufferedImage = ImageIO.read(javaClass.getResource("/icons/s25/$name.png")!!)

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
