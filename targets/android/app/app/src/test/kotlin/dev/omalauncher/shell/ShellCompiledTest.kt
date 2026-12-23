package dev.omalauncher.shell

import java.io.InputStream
import java.util.zip.CRC32
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ShellCompiledTest {
    private fun built(source: String, code: String) = "/*crc32:%08x*/%s".format(CRC32().apply { update(source.toByteArray()) }.value, code)

    private fun layer(vararg files: Pair<String, String>): (String) -> InputStream? = { p -> files.toMap()[p]?.byteInputStream() }

    private val apk = arrayOf("ui/a.tsx" to "old", "js-built/ui/a.tsx.js" to built("old", "OLD"))

    @Test fun `the shipped file comes compiled`() {
        assertEquals(built("old", "OLD"), ShellCompiled.of("ui/a.tsx", layer(*apk))?.decodeToString())
    }

    @Test fun `a file changed on the phone is left to the page`() {
        assertNull(ShellCompiled.of("ui/a.tsx", layer("ui/a.tsx" to "new"), layer(*apk)))
    }

    @Test fun `a pushed layer's stale build never hides the APK's right one`() {
        val pushed = layer("ui/a.tsx" to "old", "js-built/ui/a.tsx.js" to built("older", "OLDER"))
        assertEquals(built("old", "OLD"), ShellCompiled.of("ui/a.tsx", pushed, layer(*apk))?.decodeToString())
    }

    @Test fun `no other file is looked at`() {
        assertNull(ShellCompiled.of("ui/shell.css", { error("read $it") }))
    }
}
