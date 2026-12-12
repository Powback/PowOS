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
import org.json.JSONObject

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
 * draws only the inner tile, filling the shape: one edge, never two (the S25's "double border"). [trace] (the icon
 * diagnostics, IconDiagnostics.kt) gets which path ran, the tile boxes and why a path bailed; drawing is the same without it.
 */
fun drawShapedIcon(
    drawable: Drawable,
    canvas: Canvas,
    size: Int,
    trace: JSONObject? = null,
) {
    val adaptive = drawable as? AdaptiveIconDrawable
    if (adaptive == null) {
        // A theme frame (ThemeFrame.kt) is learned from all icons of one intrinsic size: a theme renders them alike.
        val sig = "${drawable.intrinsicWidth}x${drawable.intrinsicHeight}"
        val planR = runCatching { planPlainIcon(pixels(drawable, 0), FRAME_N, sig) }
        val plan = planR.getOrNull() ?: PlainIconPlan("plain")
        trace?.put("path", plan.path)?.put("box", box(plan.box))?.put("error", planR.exceptionOrNull()?.toString())
        plan.frame?.let { trace?.put("themeFrame", JSONObject().put("depth", it.depth).put("n", it.n).put("tile", plan.tile)) }
        drawPlain(drawable, plan, canvas, size)
        return
    }
    if (!drawFlat(adaptive, canvas, size, trace)) drawAdaptive(adaptive, canvas, size, trace)
}

/** A plain icon drawn as [plan] says: as it is, or its [PlainIconPlan.box] filling PowOS's face ([planPlainIcon]). */
private fun drawPlain(
    drawable: Drawable,
    plan: PlainIconPlan,
    canvas: Canvas,
    size: Int,
) {
    val face = plan.box
    if (face == null) {
        drawable.setBounds(0, 0, size, size)
        drawable.draw(canvas)
        return
    }
    masked(canvas, size) {
        plan.ground?.let { canvas.drawColor(it) }
        drawable.bounds = scaledBounds(face, 0, size)
        val clip = plan.clip
        if (clip != null) {
            // The plate inside the theme's outline only: the frame round it gives way to the ground.
            val b = drawable.bounds
            val k = b.width().toFloat() / FRAME_N
            canvas.save()
            canvas.clipRect(b.left + clip.x * k, b.top + clip.y * k, b.left + (clip.x + clip.w) * k, b.top + (clip.y + clip.h) * k)
            canvas.drawColor(IconFrame.BASE)
            drawable.draw(canvas)
            canvas.restore()
        } else if (plan.tile) {
            // The app's whole tile fills the face; round it (a rounder squircle's corners) its own edge colour.
            val px = IconFrame.edgeFilled(rendered(drawable, drawable.bounds, size), size, IconFrame.rimFor(size))
            canvas.drawBitmap(Bitmap.createBitmap(px, size, size, Bitmap.Config.ARGB_8888), 0f, 0f, null)
        } else {
            drawable.draw(canvas)
        }
    }
}

/** [b] as {x, y, w, h} in [FRAME_N] analysis px, or null (the icon diagnostics' trace). */
private fun box(b: IconFrame.Box?): Any = b?.let { JSONObject().put("x", it.x).put("y", it.y).put("w", it.w).put("h", it.h).put("n", FRAME_N) } ?: JSONObject.NULL

/**
 * Why [IconFrame.wrappedTile] said what it did, for the icon diagnostics (IconDiagnostics.kt): the background's ground
 * (null: not one colour), the visible (alpha > 24) and opaque (alpha > 200) tiles, and the side range it accepts.
 */
private fun tileWhy(
    fg: IntArray,
    bgPx: IntArray?,
): JSONObject {
    val n = FRAME_N
    val seen = runCatching { IconFrame.tile(BooleanArray(n * n) { (fg[it] ushr 24) > 24 }, n) }.getOrNull()
    val body = runCatching { IconFrame.tile(BooleanArray(n * n) { (fg[it] ushr 24) > 200 }, n) }.getOrNull()
    val ground = runCatching { IconFrame.groundOf(bgPx, n) }.getOrNull()
    return JSONObject()
        .put("backgroundLayer", bgPx != null)
        .put("ground", ground?.let { String.format("#%08x", it) } ?: JSONObject.NULL)
        .put("visibleTile", box(seen))
        .put("opaqueTile", box(body))
        .put("bodyCountsAsTile", body != null && seen != null && body.side >= 0.75f * seen.side)
        .put("sideRange", "${(0.45f * n).toInt()}..${(0.995f * n).toInt()}")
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
    trace: JSONObject? = null,
): Boolean {
    val (flat, why) = flatPixels(adaptive, size, trace)
    trace?.put("flat", why)
    if (flat == null) return false
    trace?.put("path", "flat")
    masked(canvas, size) { canvas.drawBitmap(Bitmap.createBitmap(flat, size, size, Bitmap.Config.ARGB_8888), 0f, 0f, null) }
    return true
}

/** [drawFlat]'s face, [size] px square ARGB, or null; and why (for [trace]: "ok", or the step that bailed). */
private fun flatPixels(
    adaptive: AdaptiveIconDrawable,
    size: Int,
    trace: JSONObject?,
): Pair<IntArray?, String> {
    val fg = adaptive.foreground ?: return null to "no foreground layer"
    val bgPx = adaptive.background?.let { runCatching { pixels(it, FRAME_N / 4) }.getOrNull() }
    val fgPx = runCatching { pixels(fg, FRAME_N / 4) }.getOrNull() ?: return null to "foreground failed to draw"
    trace?.put("tileWhy", tileWhy(fgPx, bgPx))
    val tile = runCatching { IconFrame.wrappedTile(fgPx, bgPx, FRAME_N) }.onFailure { trace?.put("wrappedTileError", it.toString()) }.getOrNull()
    trace?.put("wrappedTile", box(tile))
    tile ?: return null to "wrappedTile null: not a tile on a plain layer"
    val base = IconFrame.groundOf(bgPx, FRAME_N) ?: return null to "groundOf null: background not one colour"
    val bounds = scaledBounds(tile, FRAME_N / 4, size)
    trace?.put("tileBounds", bounds.toShortString())
    val flat = runCatching { IconFrame.flatten(rendered(fg, bounds, size), base, size) }.onFailure { trace?.put("flattenError", it.toString()) }.getOrNull()
    return flat to if (flat == null) "flatten null: ring < 8 px or the body inside the edge not one colour" else "ok"
}

/** [adaptive] in PowOS's shape: a tile on a plain layer cropped inside its ring ([IconFrame.wrappedLayer]), else its layers as they are. */
private fun drawAdaptive(
    adaptive: AdaptiveIconDrawable,
    canvas: Canvas,
    size: Int,
    trace: JSONObject? = null,
) {
    val fg = adaptive.foreground
    val bgPx = adaptive.background?.let { runCatching { pixels(it, FRAME_N / 4) }.getOrNull() }
    val wrappedR = fg?.let { runCatching { IconFrame.wrappedLayer(pixels(it, FRAME_N / 4), bgPx, FRAME_N) } }
    val wrapped = wrappedR?.getOrNull()
    val base = wrapped?.let { IconFrame.groundOf(bgPx, FRAME_N) }
    trace?.put("path", if (wrapped != null && base != null) "adaptiveCropped" else "adaptiveLayers")?.put("wrappedLayer", box(wrapped))
        ?.put("wrappedLayerError", wrappedR?.exceptionOrNull()?.toString())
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
