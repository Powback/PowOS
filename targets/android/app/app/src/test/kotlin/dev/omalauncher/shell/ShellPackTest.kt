package dev.omalauncher.shell

import java.io.InputStream
import java.util.zip.CRC32
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ShellPackTest {
    private fun crc(source: String) = "%08x".format(CRC32().apply { update(source.toByteArray()) }.value)

    private fun layer(vararg files: Pair<String, String>): (String) -> InputStream? = { p -> files.toMap()[p]?.byteInputStream() }

    /** A pack of these sources, each compiled to its upper case. */
    private fun pack(vararg files: Pair<String, String>) =
        "js-built/pack-app.txt" to
            files.joinToString(",", "[", "]\n") { (p, s) -> """["$p","${crc(s)}",${s.length}]""" } + files.joinToString("") { it.second.uppercase() }

    private val apk = arrayOf("a.ts" to "one", "b.ts" to "two", pack("a.ts" to "one", "b.ts" to "two"))

    @Test fun `the APK's own pack is whole`() {
        val got = ShellPack.of("app", layer(), layer(*apk))!!
        assertEquals(emptyList<String>(), got.stale)
        assertEquals("ONETWO", got.bytes.decodeToString().substringAfter('\n'))
    }

    @Test fun `a file changed on the phone is left to the page`() {
        assertEquals(listOf("b.ts"), ShellPack.of("app", layer("a.ts" to "one", "b.ts" to "mine"), layer(*apk))!!.stale)
    }

    @Test fun `a shipped pack is checked against what is served, the APK's files under it too`() {
        val shipped = layer("a.ts" to "new", pack("a.ts" to "new", "b.ts" to "newer"))
        assertEquals(listOf("b.ts"), ShellPack.of("app", shipped, layer(*apk))!!.stale)
    }

    @Test fun `no pack, no answer`() {
        assertNull(ShellPack.of("app", layer(), layer("a.ts" to "one")))
        assertNull(ShellPack.of("../app", { error("read $it") }, { error("read $it") }))
    }
}
