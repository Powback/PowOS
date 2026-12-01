package dev.omalauncher.shell

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapShader
import android.graphics.Canvas
import android.graphics.Matrix
import android.graphics.Paint
import android.graphics.RuntimeShader
import android.graphics.Shader
import android.os.Build
import android.util.Log
import android.view.View
import androidx.annotation.RequiresApi

/**
 * Liquid glass: the rim of each glass surface on home bends what's behind it, as a lens's edge does - the wallpaper
 * pulled in towards the surface's edge, its colours split a little (dispersion) - with a bright specular line along the
 * shape, lit from the top left. One AGSL shader (RuntimeShader), drawn by a plain view under the transparent WebView,
 * only over a band along each surface's edge; the inside stays clear, so the compositor's live blur ([GlassBlur]'s
 * regions) shows there, and the band fades into it.
 *
 * What it bends is the wallpaper as it is on screen, live ([WallpaperBackdrop]: the compositor's capture of a mirror of
 * the wallpaper's own surface - a still picture, or OxygenOS's video wallpaper at the frame it shows), two ways: a
 * quarter-size copy for the very edge, a tiny one (as soft as the compositor's blur) where the band meets the inside.
 *
 * Driven by the same rectangles as the blur, on the same frame: [set] invalidates this view, which draws in the frame
 * the blur's transaction rides on. Nothing is drawn while nothing moves (a view isn't drawn again unless invalidated).
 * Tuned by the theme (theme.css --liquid-*: band, refraction, rim, dispersion; the page sends them, "b.liquid"), off
 * with Style glass.liquid or a refraction and rim of 0.
 *
 * The lens ("b.lens", [lens]; docs/research/glass-cost.md method a/c, OFF by default - for measurement and review):
 * each surface drawn WHOLE by one AGSL pass ([LENS]) from one cached copy of the wallpaper ([lensFrame]: blurred once
 * at 1/8, or a plain 1/4 copy), refracted near the rim, R/G/B apart, a specular rim from a fixed light. The compositor
 * blurs nothing under these surfaces then ([GlassBlur] sends it no regions for them); the page's tint draws over it.
 *
 * The UV-remap lens (lens mode 3, Settings > style > glass "uv map"; the user 11-29 "uv remapping on color bands"):
 * the same look with no per-pixel maths per frame. Per surface shape ([UvMap]: its size, corners and the look) the
 * lens is BAKED once into three small maps - for each pixel the background offset for R, for G and for B (the colour
 * bands), the rim's specular and the edge's coverage - and each frame [UVMAP] only reads them and samples a tiny
 * (1/16) copy of the wallpaper three times: its bilinear magnification is the frost, no blur kernel anywhere.
 */
@RequiresApi(Build.VERSION_CODES.TIRAMISU)
internal class LiquidGlass(
    context: Context,
) : View(context) {
    /** A surface, in this view's pixels. */
    class Rim(
        val l: Float,
        val t: Float,
        val r: Float,
        val b: Float,
        val tl: Float,
        val tr: Float,
        val br: Float,
        val bl: Float,
        val alpha: Float,
    )

    /** In px: how wide the bent band is, how far the edge pulls the picture; rim: the line's brightness; dispersion. */
    class Look(
        val band: Float,
        val refraction: Float,
        val rim: Float,
        val dispersion: Float,
    ) {
        val off get() = band <= 0f || (refraction <= 0f && rim <= 0f)
    }

    private var rims: List<Rim> = emptyList()
    private var look = Look(0f, 0f, 0f, 0f)
    private val shader = RuntimeShader(AGSL)
    private val paint = Paint().apply { shader = this@LiquidGlass.shader }

    /** The lens: 0 off (the rims, if any), 1 the blurred 1/8 copy, 2 the sharp 1/4 one; its look (band, refraction...). */
    private var lensMode = 0
    private var lensLook = Look(0f, 0f, 0f, 0f)
    private val lensShader = RuntimeShader(LENS)
    private val lensPaint = Paint().apply { shader = this@LiquidGlass.lensShader }
    private var lensPicture: Bitmap? = null

    /** The baked maps of the UV-remap lens (mode 3), per surface shape; its per-frame shader. */
    private val uvMaps = UvMap.Cache()
    private val uvShader = RuntimeShader(UVMAP)
    private val uvPaint = Paint().apply { shader = this@LiquidGlass.uvShader }

    /** A lens picture is here: the lens draws (and the compositor's regions for these surfaces can go). */
    val hasLens get() = lensMode != 0 && lensPicture != null && !broken

    /** The wallpaper as it is now, two ways (the edge's sharper copy, the inside's soft one). */
    private var light: Bitmap? = null
    private var heavy: Bitmap? = null

    init {
        setWillNotDraw(false)
        isClickable = false
        isFocusable = false
        importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO
    }

    fun set(rims: List<Rim>) {
        if (rims.isEmpty() && this.rims.isEmpty()) return
        this.rims = rims
        invalidate()
    }

    fun look(look: Look) {
        this.look = look
        invalidate()
    }

    /** A live frame of the wallpaper ([WallpaperBackdrop]): bent from now on, stretched over this view. */
    fun frame(
        sharp: Bitmap,
        soft: Bitmap,
    ) {
        val w = width
        val h = height
        if (w <= 0 || h <= 0) return
        light = sharp
        heavy = soft
        shader.setInputShader("light", scaled(sharp, w, h))
        shader.setInputShader("heavy", scaled(soft, w, h))
        invalidate()
    }

    /** The lens on ([mode] 1 blurred, 2 sharp, 3 the UV-remap lens) or off (0: its picture dropped, the rims as before). */
    fun lens(
        mode: Int,
        look: Look,
    ) {
        if (mode != lensMode) lensPicture = null
        if (mode != 3 || look.band != lensLook.band || look.refraction != lensLook.refraction || look.rim != lensLook.rim || look.dispersion != lensLook.dispersion) uvMaps.clear()
        lensMode = mode
        lensLook = look
        invalidate()
    }

    /** The lens's picture of the wallpaper (made once per wallpaper change, [WallpaperBackdrop]), stretched over this view. */
    fun lensFrame(picture: Bitmap) {
        val w = width
        val h = height
        if (w <= 0 || h <= 0 || lensMode == 0) return
        lensPicture = picture
        if (lensMode == 3) uvShader.setInputShader("glass", scaled(picture, w, h)) else lensShader.setInputShader("glass", scaled(picture, w, h))
        invalidate()
    }

    /** Home shown again, or another screen (an unlock, a fold): the wallpaper may have changed - [WallpaperBackdrop]. */
    var onShown: (() -> Unit)? = null

    override fun onWindowVisibilityChanged(visibility: Int) {
        super.onWindowVisibilityChanged(visibility)
        if (visibility == VISIBLE) onShown?.invoke()
    }

    override fun onScreenStateChanged(screenState: Int) {
        super.onScreenStateChanged(screenState)
        if (screenState == SCREEN_STATE_ON) onShown?.invoke()
    }

    override fun onSizeChanged(
        w: Int,
        h: Int,
        oldw: Int,
        oldh: Int,
    ) {
        onShown?.invoke()
    }

    /** The shader failed once (a driver that won't take it): never drawn again - the plain blur stays. */
    private var broken = false

    override fun onDraw(canvas: Canvas) {
        if (broken || rims.isEmpty()) return
        if (lensMode != 0) return drawAnyLens(canvas)
        if (look.off || light == null || heavy == null) return
        try {
            drawRims(canvas)
        } catch (e: RuntimeException) {
            Log.w(TAG, "liquid glass failed: the plain blur stays", e)
            broken = true
        }
    }

    /** The lens (once its picture is here): the baked UV maps (mode 3) or the per-pixel lens; a failure is for good. */
    private fun drawAnyLens(canvas: Canvas) {
        if (lensPicture == null) return
        try {
            if (lensMode == 3) drawUvMap(canvas) else drawLens(canvas)
        } catch (e: RuntimeException) {
            Log.w(TAG, "lens failed: the plain blur stays", e)
            broken = true
            onBroken?.invoke()
        }
    }

    /** The shader failed: [GlassBlur] gives the compositor its regions back. */
    var onBroken: (() -> Unit)? = null

    /** Every surface whole, one pass each over its own box. */
    private fun drawLens(canvas: Canvas) {
        val l = lensLook
        lensShader.setFloatUniform("look", l.band.coerceAtLeast(1f), l.refraction, l.rim, l.dispersion)
        for (r in rims) {
            if (r.alpha < 0.01f) continue
            lensShader.setFloatUniform("box", r.l, r.t, r.r, r.b)
            lensShader.setFloatUniform("radii", r.tl, r.tr, r.br, r.bl)
            lensShader.setFloatUniform("alpha", r.alpha)
            canvas.drawRect(r.l, r.t, r.r, r.b, lensPaint)
        }
    }

    /**
     * Every surface whole from its baked maps (made here the first time its shape is seen, kept while it stays):
     * per pixel 6 texture reads, no SDF, no normals, no trig.
     */
    private fun drawUvMap(canvas: Canvas) {
        for (r in rims) {
            if (r.alpha < 0.01f) continue
            val m = uvMaps.get(r, lensLook) ?: continue
            uvShader.setInputBuffer("mapA", m.a)
            uvShader.setInputBuffer("mapB", m.b)
            uvShader.setInputBuffer("mapC", m.c)
            uvShader.setFloatUniform("origin", r.l, r.t)
            uvShader.setFloatUniform("scale", m.scale)
            uvShader.setFloatUniform("range", m.range, m.spec)
            uvShader.setFloatUniform("alpha", r.alpha)
            canvas.drawRect(r.l, r.t, r.r, r.b, uvPaint)
        }
    }

    private fun drawRims(canvas: Canvas) {
        val band = look.band
        shader.setFloatUniform("look", band, look.refraction, look.rim, look.dispersion)
        for (r in rims) {
            if (r.alpha < 0.01f) continue
            shader.setFloatUniform("box", r.l, r.t, r.r, r.b)
            shader.setFloatUniform("radii", r.tl, r.tr, r.br, r.bl)
            shader.setFloatUniform("alpha", r.alpha)
            // Only the band along the edge: four strips (the shader shapes the corners), not the whole surface.
            val bw = minOf(band, (r.r - r.l) / 2, (r.b - r.t) / 2)
            canvas.drawRect(r.l, r.t, r.r, r.t + bw, paint)
            canvas.drawRect(r.l, r.b - bw, r.r, r.b, paint)
            canvas.drawRect(r.l, r.t + bw, r.l + bw, r.b - bw, paint)
            canvas.drawRect(r.r - bw, r.t + bw, r.r, r.b - bw, paint)
        }
    }

    companion object {
        private const val TAG = "PowosLiquidGlass"

        /** [b] stretched over w x h, smoothly. */
        private fun scaled(
            b: Bitmap,
            w: Int,
            h: Int,
        ): Shader =
            BitmapShader(b, Shader.TileMode.CLAMP, Shader.TileMode.CLAMP).apply {
                filterMode = BitmapShader.FILTER_MODE_LINEAR
                setLocalMatrix(Matrix().apply { setScale(w.toFloat() / b.width, h.toFloat() / b.height) })
            }

        /**
         * Per pixel of the band: the rounded box's signed distance (negative inside), its normal; the picture sampled
         * pulled inwards by more the nearer the edge (a convex lens's rim), red and blue a little apart; lightly
         * blurred at the edge, as blurred as the inside further in; a thin bright line along the edge, brightest where
         * it faces the light (top left); faded out towards the inside, where the compositor's blur shows.
         */
        /**
         * The UV-remap lens per frame: only lookups. mapA (R offset xy, G offset x), mapB (G offset y, B offset xy),
         * mapC (specular, coverage), each channel 0..1 around 0.5 ([UvMap.bake]); read with no colour management
         * (setInputBuffer), sampled bilinearly at the map's reduced size. The background read three times at
         * p + offset: R, G and B from three places - the colour bands. Coverage antialiases the edge.
         */
        const val UVMAP = """
uniform shader glass;
uniform shader mapA;
uniform shader mapB;
uniform shader mapC;
uniform float2 origin;
uniform float scale;
uniform float2 range;  // offset range (px), specular range
uniform float alpha;

half4 main(float2 p) {
    float2 q = (p - origin) * scale;
    half4 a = mapA.eval(q);
    half4 b = mapB.eval(q);
    half4 c = mapC.eval(q);
    float2 oR = (float2(a.rg) * 2.0 - 1.0) * range.x;
    float2 oG = (float2(a.b, b.r) * 2.0 - 1.0) * range.x;
    float2 oB = (float2(b.gb) * 2.0 - 1.0) * range.x;
    half3 col = half3(glass.eval(p + oR).r, glass.eval(p + oG).g, glass.eval(p + oB).b);
    col += c.r * half(range.y);
    half k = c.g * half(alpha);
    return half4(col * k, k);
}
"""

        private const val AGSL = """
uniform shader light;
uniform shader heavy;
uniform float4 box;    // l, t, r, b
uniform float4 radii;  // tl, tr, br, bl
uniform float4 look;   // band, refraction, rim, dispersion
uniform float alpha;

float sdBox(float2 p) {
    float2 c = (box.xy + box.zw) * 0.5;
    float2 h = (box.zw - box.xy) * 0.5;
    float2 q = p - c;
    float r = q.x < 0.0 ? (q.y < 0.0 ? radii.x : radii.w) : (q.y < 0.0 ? radii.y : radii.z);
    r = min(r, min(h.x, h.y));
    float2 d = abs(q) - h + r;
    return length(max(d, 0.0)) + min(max(d.x, d.y), 0.0) - r;
}

half4 main(float2 p) {
    float d = sdBox(p);
    if (d > 0.5) return half4(0.0);
    float band = look.x;
    float depth = clamp(-d / band, 0.0, 1.0);
    float2 n = normalize(float2(sdBox(p + float2(1.0, 0.0)) - sdBox(p - float2(1.0, 0.0)),
                                sdBox(p + float2(0.0, 1.0)) - sdBox(p - float2(0.0, 1.0))) + 1e-5);
    float k = (1.0 - depth);
    k = k * k;
    float2 off = -n * k * look.y;
    float s = look.w;
    half3 sharp = half3(light.eval(p + off * (1.0 + s)).r, light.eval(p + off).g, light.eval(p + off * (1.0 - s)).b);
    half3 soft = half3(heavy.eval(p + off * (1.0 + s)).r, heavy.eval(p + off).g, heavy.eval(p + off * (1.0 - s)).b);
    half3 col = mix(sharp, soft, half(smoothstep(0.0, 0.85, depth)));
    float facing = clamp(dot(n, normalize(float2(-0.55, -0.85))), 0.0, 1.0);
    float line = exp(-max(-d, 0.0) / 1.6);
    float glow = exp(-max(-d, 0.0) / (band * 0.35)) * 0.25;
    col += half(look.z * (line + glow) * (0.35 + 0.65 * facing * facing));
    float a = (1.0 - smoothstep(0.55, 1.0, depth)) * (1.0 - smoothstep(-0.5, 0.5, d)) * alpha;
    return half4(col * half(a), half(a));
}
"""

        /**
         * The lens, per pixel of the whole surface: the rounded box's signed distance and normal; the cached picture
         * read moved along the normal - most at the rim, none in the flat middle (a convex lens's edge) - R, G and B at
         * slightly different offsets (dispersion); a thin specular line plus a soft inner glow, brightest facing a
         * fixed light at the top left; antialiased at the edge, opaque inside (the page's tint over it). 3 texture
         * reads, 5 SDF evaluations.
         */
        const val LENS = """
uniform shader glass;
uniform float4 box;    // l, t, r, b
uniform float4 radii;  // tl, tr, br, bl
uniform float4 look;   // band, refraction, rim, dispersion
uniform float alpha;

float sdBox(float2 p) {
    float2 c = (box.xy + box.zw) * 0.5;
    float2 h = (box.zw - box.xy) * 0.5;
    float2 q = p - c;
    float r = q.x < 0.0 ? (q.y < 0.0 ? radii.x : radii.w) : (q.y < 0.0 ? radii.y : radii.z);
    r = min(r, min(h.x, h.y));
    float2 d = abs(q) - h + r;
    return length(max(d, 0.0)) + min(max(d.x, d.y), 0.0) - r;
}

half4 main(float2 p) {
    float d = sdBox(p);
    if (d > 0.5) return half4(0.0);
    float depth = clamp(-d / look.x, 0.0, 1.0);
    float2 n = normalize(float2(sdBox(p + float2(1.0, 0.0)) - sdBox(p - float2(1.0, 0.0)),
                                sdBox(p + float2(0.0, 1.0)) - sdBox(p - float2(0.0, 1.0))) + 1e-5);
    float k = 1.0 - depth;
    k = k * k;
    float2 off = -n * k * look.y;
    float s = look.w;
    half3 col = half3(glass.eval(p + off * (1.0 + s)).r, glass.eval(p + off).g, glass.eval(p + off * (1.0 - s)).b);
    float facing = clamp(dot(n, normalize(float2(-0.55, -0.85))), 0.0, 1.0);
    float line = exp(-max(-d, 0.0) / 1.6);
    float glow = exp(-max(-d, 0.0) / (look.x * 0.35)) * 0.25;
    col += half(look.z * (line + glow) * (0.35 + 0.65 * facing * facing));
    float a = (1.0 - smoothstep(-0.5, 0.5, d)) * alpha;
    return half4(col * half(a), half(a));
}
"""
    }
}
