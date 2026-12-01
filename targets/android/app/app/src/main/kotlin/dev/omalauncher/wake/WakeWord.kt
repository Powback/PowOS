package dev.omalauncher.wake

import android.content.Context
import org.tensorflow.lite.Interpreter
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.roundToInt

/**
 * The on-device wake word (docs/VOICE.md "Wake word and headsets"): microWakeWord's streaming models (Apache-2.0,
 * esphome/micro-wake-word-models v2, ~55 KB each, bundled in assets/wake/) over [MicroFrontend]'s features. Audio lives
 * only in [AudioRing] (RAM): never written, never sent, never transcribed until a hit.
 */
internal object WakeModels {
    /** A phrase Settings > voice offers: its model file and the probability its sliding window must reach. */
    data class Model(
        val id: String,
        val phrase: String,
        val cutoff: Float,
        val window: Int = 5,
    )

    // The cutoffs and windows are the models' own JSON (micro.probability_cutoff / sliding_window_size).
    val ALL =
        listOf(
            Model("hey_jarvis", "Hey Jarvis", 0.97f),
            Model("okay_nabu", "Okay Nabu", 0.97f),
            Model("hey_mycroft", "Hey Mycroft", 0.95f),
        )

    fun of(id: String?): Model = ALL.firstOrNull { it.id == id } ?: ALL[0]
}

/** The last [seconds] of 16 kHz PCM, overwritten in place: the pre-roll a hit hands to the conversation. RAM only. */
internal class AudioRing(
    seconds: Float = 1.5f,
) {
    private val buf = ShortArray((MicroFrontend.RATE * seconds).toInt())
    private var at = 0
    private var filled = 0

    fun write(
        pcm: ShortArray,
        n: Int,
    ) {
        for (i in 0 until n) {
            buf[at] = pcm[i]
            at = (at + 1) % buf.size
        }
        filled = minOf(buf.size, filled + n)
    }

    /** The newest [ms] (or all there is), oldest first, as little-endian bytes (the voice socket's PCM). */
    fun last(ms: Int): ByteArray {
        val n = minOf(filled, MicroFrontend.RATE / 1000 * ms)
        val out = ByteBuffer.allocate(n * 2).order(ByteOrder.LITTLE_ENDIAN)
        for (i in 0 until n) out.putShort(buf[(at - n + i + buf.size) % buf.size])
        return out.array()
    }

    fun clear() {
        filled = 0
        at = 0
        buf.fill(0)
    }
}

/**
 * The hit decision, as ESPHome's micro_wake_word: the mean of the last [window] probabilities over [cutoff], none
 * counted until the model has seen [warmup] steps since a reset (its streaming state is still filling).
 */
internal class WakeScore(
    private val cutoff: Float,
    private val window: Int,
    private val warmup: Int = 20,
) {
    private val last = ArrayDeque<Float>()
    private var seen = 0

    fun add(p: Float): Boolean {
        seen++
        last.addLast(p)
        if (last.size > window) last.removeFirst()
        return seen > warmup && last.size == window && last.average() > cutoff
    }

    fun reset() {
        last.clear()
        seen = 0
    }
}

/**
 * One model running on the features: every 3 feature steps (30 ms) one streaming inference ([1, 3, 40] int8 in,
 * uint8 probability out). [feed] takes 10 ms chunks of PCM and says whether the phrase was just heard.
 */
internal class WakeDetector(
    private val model: ByteBuffer,
    private val spec: WakeModels.Model,
) {
    companion object {
        fun load(
            c: Context,
            spec: WakeModels.Model,
        ): WakeDetector {
            val bytes = c.assets.open("wake/${spec.id}.tflite").use { it.readBytes() }
            val buf = ByteBuffer.allocateDirect(bytes.size).order(ByteOrder.nativeOrder())
            buf.put(bytes).rewind()
            return WakeDetector(buf, spec)
        }
    }

    private var tflite = Interpreter(model, Interpreter.Options().setNumThreads(1))
    private val stride = tflite.getInputTensor(0).shape()[1]
    private val scale = tflite.getInputTensor(0).quantizationParams().scale
    private val zero = tflite.getInputTensor(0).quantizationParams().zeroPoint
    private val outScale = tflite.getOutputTensor(0).quantizationParams().scale.takeIf { it > 0f } ?: (1f / 256f)
    private val frontend = MicroFrontend()
    private val input = ByteBuffer.allocateDirect(stride * MicroFrontend.CHANNELS).order(ByteOrder.nativeOrder())
    private val output = ByteBuffer.allocateDirect(1).order(ByteOrder.nativeOrder())
    private var rows = 0
    private val score = WakeScore(spec.cutoff, spec.window)
    private var hit = false

    /** Steps through [n] samples of [pcm]; true when the phrase ended in them. */
    fun feed(
        pcm: ShortArray,
        n: Int,
    ): Boolean {
        hit = false
        var off = 0
        while (off < n) off += frontend.process(pcm, off, n - off, ::features)
        return hit
    }

    private fun features(f: IntArray) {
        for (v in f) input.put((v * MicroFrontend.FEATURE_SCALE / scale + zero).roundToInt().coerceIn(-128, 127).toByte())
        if (++rows < stride) return
        rows = 0
        input.rewind()
        output.rewind()
        tflite.run(input, output)
        input.rewind()
        if (score.add((output.get(0).toInt() and 0xFF) * outScale)) hit = true
    }

    /** After a hit (or a pause): fresh streaming state, so the same words aren't heard twice. */
    fun reset() {
        tflite.close()
        tflite = Interpreter(model, Interpreter.Options().setNumThreads(1))
        score.reset()
        rows = 0
        input.rewind()
    }

    fun close() = tflite.close()
}
