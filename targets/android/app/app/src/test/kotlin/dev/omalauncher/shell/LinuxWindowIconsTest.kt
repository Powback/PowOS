package dev.omalauncher.shell

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files

/**
 * A Linux window's switcher card has an icon when no desktop entry names it: KWin's own icon of the window (kwin 0080,
 * window-icons/<kwin>.png). The user, 12-09 19:46 ("these two windows dont rend"): Wine's vu.com console and its
 * "Activation" dialog were empty grey cards with a blank icon.
 */
class LinuxWindowIconsTest {
    private fun run(): File = Files.createTempDirectory("run").toFile()

    @Test
    fun aWindowIconKWinWroteIsServedWithItsVersion() {
        val run = run()
        assertNull(LinuxWindowIcons.url(run, 7))
        File(run, "window-icons").mkdirs()
        File(run, "window-icons/7.png").writeBytes(byteArrayOf(1, 2, 3))
        val url = LinuxWindowIcons.url(run, 7)!!
        assertTrue(url, url.startsWith("${ShellHost.ORIGIN}/_wicon/7.png?v="))
        assertEquals(File(run, "window-icons/7.png"), LinuxWindowIcons.file(run, "7.png"))
        assertNull("no window", LinuxWindowIcons.url(run, -1))
    }

    @Test
    fun anEmptyFileOrAPathIsNoIcon() {
        val run = run()
        File(run, "window-icons").mkdirs()
        File(run, "window-icons/3.png").writeBytes(ByteArray(0))
        assertNull(LinuxWindowIcons.file(run, 3))
        assertNull(LinuxWindowIcons.file(run, "../owner.conf"))
        assertNull(LinuxWindowIcons.file(run, "3/../../x.png"))
        assertNull(LinuxWindowIcons.file(run, ""))
    }

    @Test
    fun theDesktopEntrysIconFirstThenTheWindowsOwn() {
        assertEquals("app", LinuxWindowIcons.pick("app", "win", "key"))
        // Wine / Proton: no entry names "vu.com" / "steam_proton" - the window's own icon, never the 404 key icon.
        assertEquals("win", LinuxWindowIcons.pick(null, "win", "key"))
        assertEquals("key", LinuxWindowIcons.pick(null, null, "key"))
    }
}
