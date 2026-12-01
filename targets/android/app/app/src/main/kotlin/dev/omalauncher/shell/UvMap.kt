package dev.omalauncher.shell

import android.graphics.Bitmap
import android.graphics.BitmapShader
import android.graphics.Shader
import android.os.SystemClock
import android.util.Log
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.exp
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sqrt

/**
 * One glass surface's lens, baked ([LiquidGlass] lens mode 3, the UV-remap lens; docs/research/glass-cost.md): for
 * each pixel of the rounded rectangle, at [SCALE] of its size, where R, G and B read the background (offsets from the
 * pixel, in px), the specular rim's brightness and the edge's coverage. The same lens as [LiquidGlass.LENS] - pulled in
 * along the rim's normal, most at the edge, the three channels at different strengths (dispersion), a specular line and
 * glow brightest facing a light at the top left - computed here once per shape instead of per pixel per frame.
 *
 * Three ARGB_8888 maps, alpha always 1 (no premultiplication to undo), each value 0..255 around 128:
 *  [a] = (R offset x, R offset y, G offset x), [b] = (G offset y, B offset x, B offset y), [c] = (specular, coverage, 0).
 * Offsets scaled by [range] (px), specular by [spec]. 8 bits over +-[range] is ~0.1 px at the default look.
 */
internal class UvMap(
    val a: BitmapShader,
    val b: BitmapShader,
    val c: BitmapShader,
    /** Map px per surface px. */
    val scale: Float,
    val range: Float,
    val spec: Float,
) {
    /** What a map depends on: the shape's size and corners (whole px), the look. Its position doesn't matter. */
    private data class Key(
        val w: Int,
        val h: Int,
        val tl: Int,
        val tr: Int,
        val br: Int,
        val bl: Int,
    ) {
        private val hw = w / 2f
        private val hh = h / 2f

        /** The rounded box's signed distance (px, negative inside) at (x, y) from its centre. */
        fun sd(
            x: Float,
            y: Float,
        ): Float {
            val r0 = (if (x < 0f) (if (y < 0f) tl else bl) else (if (y < 0f) tr else br)).toFloat()
            val r = min(r0, min(hw, hh))
            val dx = abs(x) - hw + r
            val dy = abs(y) - hh + r
            val ox = max(dx, 0f)
            val oy = max(dy, 0f)
            return sqrt(ox * ox + oy * oy) + min(max(dx, dy), 0f) - r
        }
    }

    /**
     * The maps of the shapes on screen now, kept while they're drawn: a surface that only moves (a page swipe, the
     * shade sliding) is never baked again; one that changes size is (once per new size; the oldest dropped past [MAX]).
     */
    class Cache {
        private val maps = object : LinkedHashMap<Key, UvMap>(16, 0.75f, true) {
            // Never recycled: a recorded frame may still draw them; the GC frees them once dropped.
            override fun removeEldestEntry(eldest: MutableMap.MutableEntry<Key, UvMap>?): Boolean = size > MAX
        }

        fun get(
            r: LiquidGlass.Rim,
            look: LiquidGlass.Look,
        ): UvMap? {
            val w = (r.r - r.l).toInt()
            val h = (r.b - r.t).toInt()
            if (w < 2 || h < 2) return null
            val k = Key(w, h, r.tl.toInt(), r.tr.toInt(), r.br.toInt(), r.bl.toInt())
            return maps.getOrPut(k) { bake(k, look) }
        }

        /** The look changed: every map is made again as it's next drawn. */
        fun clear() = maps.clear()
    }

    companion object {
        private const val TAG = "PowosUvMap"

        /** Map resolution: half the surface's px each way (bilinear between them; the offsets vary smoothly). */
        const val SCALE = 0.5f

        /** Shapes kept (home's surfaces, the shade's, a few sizes in between). */
        const val MAX = 48

        /** The light the specular faces (the top left), as [LiquidGlass.LENS]. */
        private const val LX = -0.5433f
        private const val LY = -0.8396f

        private fun byte(
            v: Float,
            range: Float,
        ): Int = ((v / range * 0.5f + 0.5f) * 255f + 0.5f).toInt().coerceIn(0, 255)

        private fun bake(
            k: Key,
            look: LiquidGlass.Look,
        ): UvMap {
            val t0 = SystemClock.uptimeMillis()
            val mw = ceil(k.w * SCALE).toInt() + 1
            val mh = ceil(k.h * SCALE).toInt() + 1
            val band = look.band.coerceAtLeast(1f)
            val s = look.dispersion
            val range = max(1f, look.refraction * (1f + abs(s)))
            val spec = max(1e-3f, look.rim * 1.25f)
            val hw = k.w / 2f
            val hh = k.h / 2f
            val pa = IntArray(mw * mh)
            val pb = IntArray(mw * mh)
            val pc = IntArray(mw * mh)
            for (j in 0 until mh) {
                // The map pixel's centre, in the surface's px relative to its centre.
                val y = (j + 0.5f) / SCALE - hh
                for (i in 0 until mw) {
                    val x = (i + 0.5f) / SCALE - hw
                    val d = k.sd(x, y)
                    var nx = k.sd(x + 1f, y) - k.sd(x - 1f, y)
                    var ny = k.sd(x, y + 1f) - k.sd(x, y - 1f)
                    val nl = sqrt(nx * nx + ny * ny) + 1e-5f
                    nx /= nl
                    ny /= nl
                    val depth = (-d / band).coerceIn(0f, 1f)
                    val kk = (1f - depth) * (1f - depth)
                    val ox = -nx * kk * look.refraction
                    val oy = -ny * kk * look.refraction
                    val facing = (nx * LX + ny * LY).coerceIn(0f, 1f)
                    val line = exp(-max(-d, 0f) / 1.6f)
                    val glow = exp(-max(-d, 0f) / (band * 0.35f)) * 0.25f
                    val sp = look.rim * (line + glow) * (0.35f + 0.65f * facing * facing)
                    // Coverage, antialiased over a px: smoothstep(-0.5, 0.5, d) inverted.
                    val e = (d + 0.5f).coerceIn(0f, 1f)
                    val cov = 1f - e * e * (3f - 2f * e)
                    val n = j * mw + i
                    pa[n] = argb(byte(ox * (1f + s), range), byte(oy * (1f + s), range), byte(ox, range))
                    pb[n] = argb(byte(oy, range), byte(ox * (1f - s), range), byte(oy * (1f - s), range))
                    pc[n] = argb((sp / spec * 255f + 0.5f).toInt().coerceIn(0, 255), (cov * 255f + 0.5f).toInt(), 0)
                }
            }
            val bms = listOf(pa, pb, pc).map { Bitmap.createBitmap(it, mw, mh, Bitmap.Config.ARGB_8888) }
            val shaders = bms.map { BitmapShader(it, Shader.TileMode.CLAMP, Shader.TileMode.CLAMP).apply { filterMode = BitmapShader.FILTER_MODE_LINEAR } }
            Log.i(TAG, "baked ${k.w}x${k.h} r${k.tl}/${k.tr}/${k.br}/${k.bl} -> ${mw}x$mh in ${SystemClock.uptimeMillis() - t0} ms")
            return UvMap(shaders[0], shaders[1], shaders[2], SCALE, range, spec)
        }

        private fun argb(
            r: Int,
            g: Int,
            b: Int,
        ): Int = (0xFF shl 24) or (r shl 16) or (g shl 8) or b
    }
}
