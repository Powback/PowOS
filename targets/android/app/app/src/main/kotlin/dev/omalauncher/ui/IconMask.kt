package dev.omalauncher.ui

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Path
import android.graphics.PorterDuff
import android.graphics.PorterDuffXfermode
import android.graphics.Rect
import android.graphics.drawable.AdaptiveIconDrawable
import android.graphics.drawable.Drawable
import android.os.Build

/**
 * An app icon as an alpha-only silhouette, for tinting in one color (monochrome icons).
 * Prefers the adaptive icon's monochrome layer (Android's themed icons), then its
 * foreground layer (the logo without its backdrop), then the whole icon.
 */
fun iconMask(
    drawable: Drawable,
    size: Int,
): Bitmap {
    val bmp = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888)
    val canvas = Canvas(bmp)
    val adaptive = drawable as? AdaptiveIconDrawable
    val mono = if (Build.VERSION.SDK_INT >= 33) adaptive?.monochrome else null
    val layer = mono ?: adaptive?.foreground
    if (layer != null) {
        // Adaptive layers are 108dp with a 72dp safe zone; scale so the safe zone fills the bitmap.
        val inset = size / 4
        layer.setBounds(-inset, -inset, size + inset, size + inset)
        layer.draw(canvas)
    } else {
        drawable.setBounds(0, 0, size, size)
        drawable.draw(canvas)
    }
    // The monochrome layer is already a mask; anything else keeps its detail as brightness.
    if (mono == null) brightnessToAlpha(bmp)
    return bmp.extractAlpha().also { bmp.recycle() }
}

/** PowOS's one icon shape: a rounded square, its corners this much of the edge (the shell's --icon-radius). */
const val ICON_RADIUS = 0.22f

/**
 * [drawable] drawn [size] px square on [canvas]. An adaptive icon draws its own layers (background, foreground) in
 * PowOS's one shape ([ICON_RADIUS]) rather than the system's mask, so every app's icon has the same silhouette on every
 * surface (the shell's ui/iconshape.ts fits the rest to it); any other drawable as it is. A tile inside a tile (a legacy
 * icon the system wrapped on a plain plate, or a picture with a second rounded square inside its own - [IconFrame])
 * draws only the inner tile, filling the shape: one edge, never two (the S25's "double border").
 */
fun drawShapedIcon(
    drawable: Drawable,
    canvas: Canvas,
    size: Int,
) {
    val adaptive = drawable as? AdaptiveIconDrawable
    if (adaptive == null) {
        val framed = runCatching { IconFrame.framedPicture(pixels(drawable, 0), FRAME_N) }.getOrNull()
        if (framed == null) {
            drawable.setBounds(0, 0, size, size)
            drawable.draw(canvas)
        } else {
            masked(canvas, size) {
                drawable.bounds = scaledBounds(framed, 0, size)
                drawable.draw(canvas)
            }
        }
        return
    }
    if (!drawFlat(adaptive, canvas, size)) drawAdaptive(adaptive, canvas, size)
}

/**
 * A tile on a plain layer (One UI's themed icons, a wrapped legacy icon): the tile alone, filling the shape, its
 * ring/outline and what is round it given the tile's own ground ([IconFrame.flatten]). False when it isn't one, or its
 * ground isn't one colour.
 */
private fun drawFlat(
    adaptive: AdaptiveIconDrawable,
    canvas: Canvas,
    size: Int,
): Boolean {
    val fg = adaptive.foreground ?: return false
    val bgPx = adaptive.background?.let { runCatching { pixels(it, FRAME_N / 4) }.getOrNull() }
    val tile = runCatching { IconFrame.wrappedTile(pixels(fg, FRAME_N / 4), bgPx, FRAME_N) }.getOrNull() ?: return false
    val base = IconFrame.groundOf(bgPx, FRAME_N) ?: return false
    val flat = runCatching { IconFrame.flatten(rendered(fg, scaledBounds(tile, FRAME_N / 4, size), size), base, size) }.getOrNull() ?: return false
    masked(canvas, size) { canvas.drawBitmap(Bitmap.createBitmap(flat, size, size, Bitmap.Config.ARGB_8888), 0f, 0f, null) }
    return true
}

/** [adaptive] in PowOS's shape: a tile on a plain layer cropped inside its ring ([IconFrame.wrappedLayer]), else its layers as they are. */
private fun drawAdaptive(
    adaptive: AdaptiveIconDrawable,
    canvas: Canvas,
    size: Int,
) {
    val fg = adaptive.foreground
    val bgPx = adaptive.background?.let { runCatching { pixels(it, FRAME_N / 4) }.getOrNull() }
    val wrapped = fg?.let { runCatching { IconFrame.wrappedLayer(pixels(it, FRAME_N / 4), bgPx, FRAME_N) }.getOrNull() }
    val base = wrapped?.let { IconFrame.groundOf(bgPx, FRAME_N) }
    masked(canvas, size) {
        if (wrapped != null && base != null) {
            canvas.drawColor(base)
            fg.bounds = scaledBounds(wrapped, FRAME_N / 4, size)
            fg.draw(canvas)
        } else {
            // Layers are 108dp with the 72dp shown: scaled so the shown part fills the square.
            val inset = size / 4
            for (layer in listOfNotNull(adaptive.background, adaptive.foreground)) {
                layer.setBounds(-inset, -inset, size + inset, size + inset)
                layer.draw(canvas)
            }
        }
    }
}

/** [d] drawn at [bounds] on a clear [size] px square, as ARGB. */
private fun rendered(
    d: Drawable,
    bounds: Rect,
    size: Int,
): IntArray {
    val bmp = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888)
    d.bounds = bounds
    d.draw(Canvas(bmp))
    return IntArray(size * size).also {
        bmp.getPixels(it, 0, size, 0, 0, size, size)
        bmp.recycle()
    }
}

/** The analysis size for [IconFrame]: a frame's edge to ~0.5%, a thin ring or outline (~2% on One UI) >= 3 px. */
private const val FRAME_N = 192

/** [draw] on [canvas], then everything outside PowOS's rounded square cleared (anti-aliased; a clipPath is jagged). */
private inline fun masked(
    canvas: Canvas,
    size: Int,
    draw: () -> Unit,
) {
    val s = size.toFloat()
    canvas.saveLayer(0f, 0f, s, s, null)
    draw()
    val outside = Path().apply {
        addRoundRect(0f, 0f, s, s, s * ICON_RADIUS, s * ICON_RADIUS, Path.Direction.CW)
        fillType = Path.FillType.INVERSE_WINDING
    }
    canvas.drawPath(outside, Paint(Paint.ANTI_ALIAS_FLAG).apply { xfermode = PorterDuffXfermode(PorterDuff.Mode.CLEAR) })
    canvas.restore()
}

/** [d] drawn [FRAME_N] px square as ARGB, overflowing by [inset] on each side (an adaptive layer's hidden 1/6). */
private fun pixels(
    d: Drawable,
    inset: Int,
): IntArray {
    val bmp = Bitmap.createBitmap(FRAME_N, FRAME_N, Bitmap.Config.ARGB_8888)
    d.setBounds(-inset, -inset, FRAME_N + inset, FRAME_N + inset)
    d.draw(Canvas(bmp))
    return IntArray(FRAME_N * FRAME_N).also {
        bmp.getPixels(it, 0, FRAME_N, 0, 0, FRAME_N, FRAME_N)
        bmp.recycle()
    }
}

/** Bounds that draw [box] (in [pixels]' frame, the drawable overflowing it by [inset]) filling [size] px square. */
private fun scaledBounds(
    box: IconFrame.Box,
    inset: Int,
    size: Int,
): Rect {
    val k = size.toFloat() / box.side
    val half = size / 2f
    fun at(v: Int, c: Float) = ((v - c) * k + half).toInt()
    return Rect(at(-inset, box.cx), at(-inset, box.cy), at(FRAME_N + inset, box.cx), at(FRAME_N + inset, box.cy))
}

/** Silhouette of a plain bitmap (Linux icons). */
fun bitmapMask(source: Bitmap): Bitmap {
    val bmp = source.copy(Bitmap.Config.ARGB_8888, true)
    brightnessToAlpha(bmp)
    return bmp.extractAlpha().also { bmp.recycle() }
}

/**
 * Bright pixels become opaque, dark ones transparent, scaled so the brightest part
 * is fully opaque: dark logos stay visible, and details survive as shades.
 */
private fun brightnessToAlpha(bmp: Bitmap) {
    val w = bmp.width
    val h = bmp.height
    val pixels = IntArray(w * h)
    bmp.getPixels(pixels, 0, w, 0, 0, w, h)
    var max = 1
    for (i in pixels.indices) {
        val p = pixels[i]
        val lum = (0.3 * ((p shr 16) and 0xff) + 0.59 * ((p shr 8) and 0xff) + 0.11 * (p and 0xff)).toInt()
        val v = (p ushr 24) * lum / 255
        pixels[i] = v
        if (v > max) max = v
    }
    for (i in pixels.indices) pixels[i] = ((pixels[i] * 255 / max) shl 24) or 0xffffff
    bmp.setPixels(pixels, 0, w, 0, 0, w, h)
}
