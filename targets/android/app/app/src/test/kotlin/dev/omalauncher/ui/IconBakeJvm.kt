package dev.omalauncher.ui

import java.awt.AlphaComposite
import java.awt.Color
import java.awt.RenderingHints
import java.awt.geom.RoundRectangle2D
import java.awt.image.BufferedImage

/**
 * drawShapedIcon's plain-icon path (IconMask.kt) on the JVM, for the tests and tools/android/icon-bake-check: the same
 * decision ([planPlainIcon] on the icon drawn at the 192 px analysis size) and the same drawing (the chosen box scaled to
 * fill the face over the plan's ground, cleared outside PowOS's rounded square), with java.awt in place of
 * android.graphics. Only the drawing is re-done here; every decision is the app's own code.
 */
object IconBakeJvm {
    const val FRAME_N = 192

    /** [img] as ARGB ints. */
    fun argb(img: BufferedImage): IntArray = img.getRGB(0, 0, img.width, img.height, null, 0, img.width)

    /** [src] drawn [n] px square, filtered (as a BitmapDrawable draws into its bounds). */
    fun scaled(
        src: BufferedImage,
        n: Int,
    ): BufferedImage {
        val out = BufferedImage(n, n, BufferedImage.TYPE_INT_ARGB)
        val g = out.createGraphics()
        g.setRenderingHint(RenderingHints.KEY_INTERPOLATION, RenderingHints.VALUE_INTERPOLATION_BILINEAR)
        g.drawImage(src, 0, 0, n, n, null)
        g.dispose()
        return out
    }

    /** [src] shrunk to [n] px square by area averaging (a diagnostics raw.png, drawn at 108 dp, back to the bitmap's size). */
    fun shrunk(
        src: BufferedImage,
        n: Int,
    ): BufferedImage {
        val out = BufferedImage(n, n, BufferedImage.TYPE_INT_ARGB)
        val g = out.createGraphics()
        g.drawImage(src.getScaledInstance(n, n, java.awt.Image.SCALE_AREA_AVERAGING), 0, 0, null)
        g.dispose()
        return out
    }

    /** The plan [drawShapedIcon] makes for the plain icon [icon] (its bitmap at its intrinsic size). */
    fun plan(
        icon: BufferedImage,
        frames: ThemeFrames,
    ) = planPlainIcon(argb(scaled(icon, FRAME_N)), FRAME_N, "${icon.width}x${icon.height}", frames)

    /** [icon] baked [size] px square as [plan] says. */
    fun bake(
        icon: BufferedImage,
        plan: PlainIconPlan,
        size: Int,
    ): BufferedImage {
        val out = BufferedImage(size, size, BufferedImage.TYPE_INT_ARGB)
        val g = out.createGraphics()
        g.setRenderingHint(RenderingHints.KEY_INTERPOLATION, RenderingHints.VALUE_INTERPOLATION_BILINEAR)
        g.setRenderingHint(RenderingHints.KEY_ANTIALIASING, RenderingHints.VALUE_ANTIALIAS_ON)
        val box = plan.box
        if (box == null) {
            g.drawImage(icon, 0, 0, size, size, null)
            g.dispose()
            return out
        }
        plan.ground?.let {
            g.color = Color(it, true)
            g.fillRect(0, 0, size, size)
        }
        // IconMask.scaledBounds with inset 0: the analysis frame (FRAME_N) mapped so [box] fills the face.
        val k = size.toFloat() / box.side
        val half = size / 2f
        fun at(v: Int, c: Float) = ((v - c) * k + half).toInt()
        val l = at(0, box.cx)
        val t = at(0, box.cy)
        val w = at(FRAME_N, box.cx) - l
        plan.clip?.let { c ->
            val k = w.toDouble() / FRAME_N
            g.clip(java.awt.geom.Rectangle2D.Double(l + c.x * k, t + c.y * k, c.w * k, c.h * k))
            g.color = Color(IconFrame.BASE, true)
            g.fillRect(0, 0, size, size)
        }
        if (plan.tile) {
            // IconMask: the app's whole tile, what lies round it painted its edge colour (IconFrame.edgeFilled).
            val face = BufferedImage(size, size, BufferedImage.TYPE_INT_ARGB)
            face.createGraphics().run {
                setRenderingHint(RenderingHints.KEY_INTERPOLATION, RenderingHints.VALUE_INTERPOLATION_BILINEAR)
                drawImage(icon, l, t, w, at(FRAME_N, box.cy) - t, null)
                dispose()
            }
            val px = IconFrame.edgeFilled(argb(face), size, IconFrame.rimFor(size))
            face.setRGB(0, 0, size, size, px, 0, size)
            g.drawImage(face, 0, 0, null)
        } else {
            g.drawImage(icon, l, t, w, at(FRAME_N, box.cy) - t, null)
        }
        g.clip = null
        // Everything outside PowOS's rounded square cleared (IconMask.masked).
        val mask = BufferedImage(size, size, BufferedImage.TYPE_INT_ARGB)
        mask.createGraphics().run {
            setRenderingHint(RenderingHints.KEY_ANTIALIASING, RenderingHints.VALUE_ANTIALIAS_ON)
            color = Color.WHITE
            val r = size * ICON_RADIUS * 2
            fill(RoundRectangle2D.Float(0f, 0f, size.toFloat(), size.toFloat(), r, r))
            dispose()
        }
        g.composite = AlphaComposite.DstIn
        g.drawImage(mask, 0, 0, null)
        g.dispose()
        return out
    }

    /** The decision the code before ThemeFrame made for a plain icon: [IconFrame.framedPicture], else as it is. */
    fun oldPlan(icon: BufferedImage): PlainIconPlan {
        val framed = IconFrame.framedPicture(argb(scaled(icon, FRAME_N)), FRAME_N) ?: return PlainIconPlan("plain")
        return PlainIconPlan("framedPicture", framed)
    }

    /**
     * What is wrong at the edge of baked face [img] (empty: nothing): PowOS's rounded square [inset] px in, sampled all
     * round, must be opaque and never the theme's outline colour [outline]; a face that is the theme's plate (not a
     * tile) must be one colour all round there - the plate, no ring.
     */
    fun edgeFaults(
        img: BufferedImage,
        outline: Int,
        plate: Boolean,
        inset: Int = 3,
    ): List<String> {
        val px = edge(img, inset)
        val out = ArrayList<String>()
        for ((xy, p) in px) {
            if ((p ushr 24) < 235) out += "$xy clear ${Integer.toHexString(p)}"
            else if (distance(p, outline) <= 8) out += "$xy outline ${Integer.toHexString(p)}"
        }
        if (plate && out.isEmpty()) {
            val c = px[0].second
            for ((xy, p) in px) if (distance(p, c) > 16) out += "$xy ring ${Integer.toHexString(p)} vs ${Integer.toHexString(c)}"
        }
        return out
    }

    private fun edge(
        img: BufferedImage,
        inset: Int,
    ): List<Pair<String, Int>> {
        val s = img.width - 2f * inset
        val r = ICON_RADIUS
        val out = ArrayList<Pair<String, Int>>()
        for ((cx, cy, sx, sy) in listOf(listOf(r, r, -1f, -1f), listOf(1 - r, r, 1f, -1f), listOf(r, 1 - r, -1f, 1f), listOf(1 - r, 1 - r, 1f, 1f))) {
            for (i in 0..12) {
                val a = i / 12.0 * Math.PI / 2
                val x = (inset + (cx + sx * r * Math.cos(a)) * s).toInt().coerceIn(0, img.width - 1)
                val y = (inset + (cy + sy * r * Math.sin(a)) * s).toInt().coerceIn(0, img.height - 1)
                out += "($x,$y)" to img.getRGB(x, y)
            }
        }
        for (t in listOf(0.3f, 0.5f, 0.7f)) {
            val m = (inset + t * s).toInt()
            val e = img.width - 1 - inset
            for ((x, y) in listOf(m to inset, m to e, inset to m, e to m)) out += "($x,$y)" to img.getRGB(x, y)
        }
        return out
    }

    fun distance(
        a: Int,
        b: Int,
    ) = maxOf(
        Math.abs(((a shr 16) and 0xff) - ((b shr 16) and 0xff)),
        Math.abs(((a shr 8) and 0xff) - ((b shr 8) and 0xff)),
        Math.abs((a and 0xff) - (b and 0xff)),
    )
}
