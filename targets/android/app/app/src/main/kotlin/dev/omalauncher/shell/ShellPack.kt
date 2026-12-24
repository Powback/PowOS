package dev.omalauncher.shell

import org.json.JSONArray
import java.io.InputStream
import java.util.zip.CRC32

/**
 * What a page starts with, compiled ahead and in one file (shell/dev/compile.mjs: js-built/pack-<name>.txt). WebView
 * hands a page's requests to the app one by one: seven pages starting together asked for ~1,000 modules, 20-26 s of a
 * cold start (12-24). [stale] names the modules whose source served now isn't the one the pack was made from (a push,
 * the user, an agent): the page fetches those by themselves (index.html's loader), as [ShellCompiled] promises.
 */
internal class ShellPack(val bytes: ByteArray, val stale: List<String>) {
    companion object {
        private val NAME = Regex("[a-z]+")

        /** The pack [name] of the newer layer that has one. [overrides]: the shipped layer's files; [apk]: the APK's. */
        fun of(name: String, overrides: (String) -> InputStream?, apk: (String) -> InputStream?): ShellPack? {
            if (!NAME.matches(name)) return null
            val file = "js-built/pack-$name.txt"
            val shipped = overrides(file)
            val bytes = (shipped ?: apk(file))?.use { it.readBytes() } ?: return null
            val end = bytes.indexOf('\n'.code.toByte())
            if (end < 0) return null
            val index = JSONArray(String(bytes, 0, end, Charsets.UTF_8))
            val stale =
                (0 until index.length()).map(index::getJSONArray).filterNot { entry ->
                    val path = entry.getString(0)
                    val over = overrides(path)
                    // The APK's pack and the APK's source are of one build: only a file over it can differ.
                    if (over == null && shipped == null) true else crc(over ?: apk(path)) == entry.getString(1)
                }
            return ShellPack(bytes, stale.map { it.getString(0) })
        }

        private fun crc(source: InputStream?): String? = source?.use { s -> "%08x".format(CRC32().apply { update(s.readBytes()) }.value) }
    }
}
