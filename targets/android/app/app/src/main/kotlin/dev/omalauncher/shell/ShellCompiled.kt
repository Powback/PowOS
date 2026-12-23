package dev.omalauncher.shell

import java.io.InputStream
import java.util.zip.CRC32

/**
 * A shell module compiled ahead (shell/dev/compile.mjs: js-built/<path>.js), so a page start doesn't compile ~213 files
 * on the phone, six pages at once. Its head names its source's CRC-32 and it is served only for exactly that source,
 * wherever that comes from: a module changed on the phone (a push, the user, an agent) has none, and its page compiles
 * it (index.html's loader).
 */
internal object ShellCompiled {
    private const val DIR = "js-built"
    private const val HEAD = "/*crc32:"
    private const val HEAD_LEN = 18 // "/*crc32:" + 8 hex digits + "*/"

    /** [path]'s compiled code from the first of [layers] that made it from the source served (the first layer's). */
    fun of(path: String, vararg layers: (String) -> InputStream?): ByteArray? {
        if (!path.endsWith(".ts") && !path.endsWith(".tsx")) return null
        val source = layers.first()(path)?.use { it.readBytes() } ?: return null
        val want = HEAD + "%08x".format(CRC32().apply { update(source) }.value) + "*/"
        return layers.firstNotNullOfOrNull { open -> open("$DIR/$path.js")?.use { it.readBytes() }?.takeIf { madeFrom(it, want) } }
    }

    private fun madeFrom(built: ByteArray, want: String) = built.size > HEAD_LEN && String(built, 0, HEAD_LEN, Charsets.US_ASCII) == want
}
