package dev.omalauncher.shell

import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * host.net's scope comes from the app's manifest text, wherever it is (12-01: a bundled app on a phone without root -
 * Lights on the S25 - has no files/apps copy, and reading only that one left it no network: every bridge call refused).
 */
class ShellNetDeclaredTest {
    @Test
    fun aBundledManifestsNetIsTheScope() {
        val lights = """{"id":"local.lights","net":["lan","Discovery.MeetHue.com"]}"""
        assertEquals(listOf("lan", "discovery.meethue.com"), ShellNet.netOf(lights))
    }

    @Test
    fun noManifestOrNoNetOrBrokenIsNothing() {
        assertEquals(emptyList<String>(), ShellNet.netOf(null))
        assertEquals(emptyList<String>(), ShellNet.netOf("""{"id":"local.pet"}"""))
        assertEquals(emptyList<String>(), ShellNet.netOf("{not json"))
    }
}
