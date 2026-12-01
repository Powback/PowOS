package dev.omalauncher.wake

import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.floor
import kotlin.math.ln1p
import kotlin.math.pow
import kotlin.math.roundToInt
import kotlin.math.sin

/**
 * TFLite Micro's audio frontend (tensorflow/lite/experimental/microfrontend, as pymicro-features builds it for
 * microWakeWord): 30 ms Hann windows every 10 ms of 16 kHz PCM -> 40 mel channels (125-7500 Hz) -> noise reduction ->
 * PCAN gain control -> log scale. The wake word models were trained on exactly these features, so this is a 1:1 port of
 * the fixed-point C (same integer steps); only the FFT is a float one scaled to kissfft's fixed-point output (X/512,
 * rounded), which moves a feature by at most a unit. Pure: unit-tested against pymicro-features (MicroFrontendTest).
 */
internal class MicroFrontend {
    companion object {
        const val RATE = 16000
        const val STEP = 160
        const val CHANNELS = 40

        /** A feature as microWakeWord feeds it (pymicro-features' FLOAT32_SCALE). */
        const val FEATURE_SCALE = 0.0390625f
        private const val SIZE = 480
        private const val FFT = 512
        private const val BINS = FFT / 2 + 1
        private const val SMOOTHING_BITS = 10
        private const val NR_BITS = 14

        /** msb(fft size) - 1 - filterbank bits / 2: the PCAN's input correction and the log's. */
        private const val CORRECTION = 3
        private const val SNR_SHIFT = 21 - CORRECTION - 12
        private val WINDOW = IntArray(SIZE) { i -> floor((0.5f - 0.5f * cos((PI.toFloat() * 2f / SIZE) * (i + 0.5f))) * 4096f + 0.5f).toInt() }
        private val EVEN = (0.025f * (1 shl NR_BITS)).toLong()
        private val ODD = (0.06f * (1 shl NR_BITS)).toLong()
        private val MIN_REMAINING = (0.05f * (1 shl NR_BITS)).toLong()
        private val BANK = Filterbank()
        private val GAIN = gainLut()
        private val COS = DoubleArray(FFT / 2) { cos(2 * PI * it / FFT) }
        private val SIN = DoubleArray(FFT / 2) { sin(2 * PI * it / FFT) }

        fun msb(n: Long): Int = 64 - java.lang.Long.numberOfLeadingZeros(n)

        private fun gainLookup(x: Long): Int {
            val g = (1 shl 21) * (x.toFloat() / (1 shl (SMOOTHING_BITS - CORRECTION)) + 80f).pow(-0.95f)
            return if (g > 32767f) 32767 else (g + 0.5f).toInt().toShort().toInt()
        }

        /** pcan_gain_control_util.c's piecewise-quadratic table (the C's "lut - 6" offset folded in). */
        private fun gainLut(): IntArray {
            val lut = IntArray(4 * 32 - 3)
            lut[0] = gainLookup(0)
            lut[1] = gainLookup(1)
            for (interval in 2..32) {
                val x0 = 1L shl (interval - 1)
                val x1 = x0 + (x0 shr 1)
                val x2 = if (interval == 32) x0 + (x0 - 1) else 2 * x0
                val y0 = gainLookup(x0)
                val a1 = 4 * (gainLookup(x1) - y0) - (gainLookup(x2) - y0)
                val a2 = (gainLookup(x2) - y0) - a1
                val at = 4 * interval - 6
                lut[at] = y0
                lut[at + 1] = a1.toShort().toInt()
                lut[at + 2] = a2.toShort().toInt()
            }
            return lut
        }
    }

    /** filterbank_util.c: each of the 41 triangle edges' first FFT bin, width and quantized weights. */
    private class Filterbank {
        val start = IntArray(CHANNELS + 1)
        val weights = Array(CHANNELS + 1) { IntArray(0) }
        val unweights = Array(CHANNELS + 1) { IntArray(0) }

        init {
            fun mel(f: Float) = 1127.0f * ln1p(f / 700.0f)
            val low = mel(125f)
            val spacing = (mel(7500f) - low) / (CHANNELS + 1).toFloat()
            val center = FloatArray(CHANNELS + 1) { low + spacing * (it + 1) }
            val hzPerBin = 0.5f * RATE / (BINS.toFloat() - 1)
            var from = (1.5f + 125f / hzPerBin).toInt()
            for (ch in 0..CHANNELS) {
                var to = from
                while (mel(to * hzPerBin) <= center[ch]) to++
                val denom = if (ch == 0) low else center[ch - 1]
                start[ch] = from
                val w = FloatArray(to - from) { j -> (center[ch] - mel((from + j) * hzPerBin)) / (center[ch] - denom) }
                weights[ch] = IntArray(w.size) { floor(w[it] * 4096f + 0.5f).toInt() }
                unweights[ch] = IntArray(w.size) { floor((1f - w[it]) * 4096f + 0.5f).toInt() }
                from = to
            }
        }
    }

    private val input = ShortArray(SIZE)
    private var used = 0
    private val estimate = LongArray(CHANNELS)
    private val re = DoubleArray(FFT)
    private val im = DoubleArray(FFT)
    private val energy = LongArray(BINS)

    /**
     * Feeds [n] samples from [off]; each finished 10 ms step's 40 features (uint16, as the C) go to [out]. Returns how
     * many it took (it stops after one feature, like FrontendProcessSamples: call again with the rest).
     */
    fun process(
        pcm: ShortArray,
        off: Int,
        n: Int,
        out: (IntArray) -> Unit,
    ): Int {
        val take = minOf(SIZE - used, n)
        System.arraycopy(pcm, off, input, used, take)
        used += take
        if (used < SIZE) return take
        out(features())
        System.arraycopy(input, STEP, input, 0, SIZE - STEP)
        used -= STEP
        return take
    }

    private fun features(): IntArray {
        val shift = window()
        fft()
        val scaled = filterbank(shift)
        for (i in 0 until CHANNELS) scaled[i] = pcan(i, noiseReduce(i, scaled[i]))
        return IntArray(CHANNELS) { log(scaled[it]) }
    }

    /** window.c + fft.c's input scaling: the windowed frame, shifted up to use int16's range; returns that shift. */
    private fun window(): Int {
        var max = 0
        val w = IntArray(SIZE) { i -> ((input[i] * WINDOW[i]) shr 12).toShort().toInt().also { max = maxOf(max, kotlin.math.abs(it)) } }
        val shift = 15 - msb(max.toShort().toLong() and 0xFFFF)
        for (i in 0 until FFT) {
            re[i] = if (i < SIZE) ((w[i] and 0xFFFF) shl shift).toShort().toDouble() else 0.0
            im[i] = 0.0
        }
        return shift
    }

    /** A float radix-2 FFT scaled to kissfft's fixed16 real FFT (X / 512, rounded to int16), then |X|^2 per bin. */
    private fun fft() {
        bitReverse()
        var len = 2
        while (len <= FFT) {
            for (s in 0 until FFT step len) butterflies(s, len)
            len = len shl 1
        }
        for (k in 0 until BINS) {
            val r = (re[k] / FFT).roundToInt().coerceIn(-32768, 32767).toLong()
            val i = (im[k] / FFT).roundToInt().coerceIn(-32768, 32767).toLong()
            // As the C: |X|^2 stored in an int32 and read back as (uint64)int32 - a loud bin past 2^31 sign-extends and
            // wraps the 64-bit sums. The models were trained on exactly that, so it's kept.
            energy[k] = (r * r + i * i).toInt().toLong()
        }
    }

    /** The input in bit-reversed order (imaginary parts are all 0 here). */
    private fun bitReverse() {
        var j = 0
        for (i in 1 until FFT) {
            var bit = FFT shr 1
            while (j and bit != 0) {
                j = j xor bit
                bit = bit shr 1
            }
            j = j xor bit
            if (i < j) re[i] = re[j].also { re[j] = re[i] }
        }
    }

    private fun butterflies(
        s: Int,
        len: Int,
    ) {
        val step = FFT / len
        for (k in 0 until len / 2) {
            val c = COS[k * step]
            val sn = -SIN[k * step]
            val a = s + k
            val b = a + len / 2
            val tr = re[b] * c - im[b] * sn
            val ti = re[b] * sn + im[b] * c
            re[b] = re[a] - tr
            im[b] = im[a] - ti
            re[a] += tr
            im[a] += ti
        }
    }

    /** filterbank.c: the triangles' weighted sums (each edge's unweighted part carries into the next), sqrt, >> shift. */
    private fun filterbank(shift: Int): LongArray {
        val work = LongArray(CHANNELS + 1)
        var weighted = 0L
        for (ch in 0..CHANNELS) {
            var unweighted = 0L
            val w = BANK.weights[ch]
            for (j in w.indices) {
                val m = energy[BANK.start[ch] + j]
                weighted += w[j] * m
                unweighted += BANK.unweights[ch][j] * m
            }
            work[ch] = weighted
            weighted = unweighted
        }
        return LongArray(CHANNELS) { sqrt64(work[it + 1]) shr shift }
    }

    /** noise_reduction.c: a per-channel running noise estimate (even/odd smoothing), subtracted, floored. */
    private fun noiseReduce(
        i: Int,
        signal: Long,
    ): Long {
        val smoothing = if (i and 1 == 0) EVEN else ODD
        val up = (signal shl SMOOTHING_BITS) and 0xFFFFFFFFL
        var est = ((up * smoothing + estimate[i] * ((1L shl NR_BITS) - smoothing)) ushr NR_BITS) and 0xFFFFFFFFL
        estimate[i] = est
        if (est > up) est = up
        val floor = (signal * MIN_REMAINING) ushr NR_BITS
        val sub = (up - est) ushr SMOOTHING_BITS
        return maxOf(sub, floor)
    }

    /** pcan_gain_control.c: the gain the noise estimate gives (wide-dynamic function), then the SNR's shrink. */
    private fun pcan(
        i: Int,
        signal: Long,
    ): Long {
        val gain = wideDynamic(estimate[i]).toLong() and 0xFFFFFFFFL
        val snr = ((signal * gain) ushr SNR_SHIFT) and 0xFFFFFFFFL
        return if (snr < (2L shl 12)) (snr * snr) ushr (2 + 24 - 6) else (snr ushr 6) - 64
    }

    private fun wideDynamic(x: Long): Int {
        if (x <= 2) return GAIN[x.toInt()]
        val interval = msb(x)
        val at = 4 * interval - 6
        val frac = (if (interval < 11) (x shl (11 - interval)) else (x ushr (interval - 11))).toInt() and 0x3FF
        var r = (GAIN[at + 2] * frac) shr 5
        r += GAIN[at + 1] shl 5
        r *= frac
        r = (r + (1 shl 14)) shr 15
        r += GAIN[at]
        return r.toShort().toInt()
    }

    /** log_scale.c: ln(x << correction) in fixed point, scaled by 2^6, capped at uint16. */
    private fun log(signal: Long): Int {
        val v = (signal shl CORRECTION) and 0xFFFFFFFFL
        if (v <= 1) return 0
        val integer = msb(v) - 1
        var frac = (v - (1L shl integer)).toInt()
        frac = if (integer < 16) frac shl (16 - integer) else frac shr (integer - 16)
        val seg = frac shr 9
        val c0 = LOG_LUT[seg]
        val rel = ((LOG_LUT[seg + 1] - c0) * (frac - 512 * seg)) shr 16
        val log2 = ((integer.toLong() shl 16) + frac + c0 + rel) and 0xFFFFFFFFL
        val loge = (45426L * log2 + 32768) ushr 16
        val scaled = ((loge shl 6) + 32768) ushr 16
        return minOf(scaled, 65535L).toInt()
    }
}

/**
 * filterbank.c Sqrt64 on a uint64 (in a Long): the integer square root, rounded up when the remainder exceeds the
 * root, returned as the C's uint32 (Sqrt32's own cap of 0xFFFF under 2^32).
 */
internal fun sqrt64(n: Long): Long {
    if (n == 0L) return 0
    var num = n
    var res = 0L
    val max = (64 - MicroFrontend.msb(num)) or 1
    var bit = 1L shl (63 - max)
    var iterations = (63 - max) / 2 + 1
    while (iterations-- > 0) {
        if (java.lang.Long.compareUnsigned(num, res + bit) >= 0) {
            num -= res + bit
            res = (res ushr 1) + bit
        } else {
            res = res ushr 1
        }
        bit = bit ushr 2
    }
    val cap = if (n ushr 32 == 0L) 0xFFFFL else 0xFFFFFFFFL
    if (java.lang.Long.compareUnsigned(num, res) > 0 && res != cap) res++
    return res and 0xFFFFFFFFL
}

/** log_lut.c: log2(1 + x) - x on 128 segments of [0, 1), in 1/65536ths. */
private val LOG_LUT =
    intArrayOf(
        0, 224, 442, 654, 861, 1063, 1259, 1450, 1636, 1817, 1992, 2163, 2329, 2490, 2646, 2797, 2944, 3087, 3224, 3358, 3487,
        3611, 3732, 3848, 3960, 4068, 4172, 4272, 4368, 4460, 4549, 4633, 4714, 4791, 4864, 4934, 5001, 5063, 5123, 5178, 5231,
        5280, 5326, 5368, 5408, 5444, 5477, 5507, 5533, 5557, 5578, 5595, 5610, 5622, 5631, 5637, 5640, 5641, 5638, 5633, 5626,
        5615, 5602, 5586, 5568, 5547, 5524, 5498, 5470, 5439, 5406, 5370, 5332, 5291, 5249, 5203, 5156, 5106, 5054, 5000, 4944,
        4885, 4825, 4762, 4697, 4630, 4561, 4490, 4416, 4341, 4264, 4184, 4103, 4020, 3935, 3848, 3759, 3668, 3575, 3481, 3384,
        3286, 3186, 3084, 2981, 2875, 2768, 2659, 2549, 2437, 2323, 2207, 2090, 1971, 1851, 1729, 1605, 1480, 1353, 1224, 1094,
        963, 830, 695, 559, 421, 282, 142, 0, 0,
    )
