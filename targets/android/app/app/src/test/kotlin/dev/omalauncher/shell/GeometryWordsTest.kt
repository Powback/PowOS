package dev.omalauncher.shell

import org.junit.Assert.assertEquals
import org.junit.Test

/** ShellNative.geometryWords: the "w.f" line's rule, the same as the regex it replaced. */
class GeometryWordsTest {
    private val rule = Regex("[0-9a-fA-F.+-]+( [0-9a-fA-F.+-]+)*")

    @Test
    fun sameAsTheRule() {
        val lines =
            listOf("1 2.76 1 7 10.5 -3 2a2a37 1.0E-3", "0", "", " ", "1 ", " 1", "1  2", "1,2", "1\n2", "1\t2", "g", "1 2a2a3g", "-1 -1 +2", "<b>", "1 é")
        for (l in lines) assertEquals("\"$l\"", rule.matches(l), ShellNative.geometryWords("w.f $l", 4))
    }
}
