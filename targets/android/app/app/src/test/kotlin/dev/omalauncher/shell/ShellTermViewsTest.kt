package dev.omalauncher.shell

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** The shell's terminals drawn by PowTerm's own terminal (ShellTermViews): its glue compiled from PowTerm's repo. */
class ShellTermViewsTest {
    @Test fun powtermsBridgeIsCompiledFromItsRepo() {
        // app/build.gradle.kts powtermJava: android-app-dev/projects/powterm's RemoteSessionBridge, not a copy here.
        val c = Class.forName("com.termux.terminal.RemoteSessionBridge")
        val methods = c.methods.map { it.name }.toSet()
        for (m in listOf("install", "readInput", "append", "close")) assert(m in methods) { "RemoteSessionBridge.$m missing" }
    }

    @Test fun theWholeSignInLinkOverItsRows() {
        // Claude Code's sign-in link, query string and all, laid over 3 rows of a 40-column terminal that only fill
        // the width (no wrap flag: tmux redraws with cursor moves) - the user 11-09: "it ends after the question mark".
        val url = "https://claude.com/cai/oauth/authorize?code=true&client_id=9d1c&redirect_uri=https%3A%2F%2Fx&state=ab#c"
        val cols = 40
        val line = "  $url"
        val rows = listOf("Browser didn't open? Use the url below:") + line.chunked(cols) + listOf("", "Paste code here if prompted >")
        val wraps = rows.map { false }
        // A tap on its first row, on its last, and on the '?'.
        assertEquals(url, ShellTermViews.linkAt(ShellTermViews.Companion.Rows(rows, wraps, cols), 1, 5))
        assertEquals(url, ShellTermViews.linkAt(ShellTermViews.Companion.Rows(rows, wraps, cols), 3, 2))
        val q = line.indexOf('?')
        assertEquals(url, ShellTermViews.linkAt(ShellTermViews.Companion.Rows(rows, wraps, cols), 1 + q / cols, q % cols))
        // Not on it: the text before, the blank margin, the prompt.
        assertNull(ShellTermViews.linkAt(ShellTermViews.Companion.Rows(rows, wraps, cols), 0, 3))
        assertNull(ShellTermViews.linkAt(ShellTermViews.Companion.Rows(rows, wraps, cols), 1, 0))
        assertNull(ShellTermViews.linkAt(ShellTermViews.Companion.Rows(rows, wraps, cols), 5, 3))
    }

    @Test fun aFullRowContinuesAndPunctuationStaysOut() {
        val rows = listOf("see https://example.com/a?b=1", "&c=2).", "next")
        val flat = listOf(false, false, false)
        // 29 columns: the first row is full, so the link goes on; 40: it ends there.
        assertEquals("https://example.com/a?b=1&c=2", ShellTermViews.linkAt(ShellTermViews.Companion.Rows(rows, flat, 29), 1, 1))
        assertEquals("https://example.com/a?b=1", ShellTermViews.linkAt(ShellTermViews.Companion.Rows(rows, flat, 40), 0, 6))
        assertNull(ShellTermViews.linkAt(ShellTermViews.Companion.Rows(rows, flat, 40), 1, 1))
        assertEquals("https://en.wikipedia.org/wiki/A_(b)", ShellTermViews.trimLink("https://en.wikipedia.org/wiki/A_(b)."))
    }

    @Test fun pageColorsToArgb() {
        assertEquals(0x80112233.toInt(), ShellTermViews.parseColor("#11223380"))
        assertEquals(0x00000000, ShellTermViews.parseColor("#00000000"))
        assertNull(ShellTermViews.parseColor("rgb(1, 2, 3)"))
        assertNull(ShellTermViews.parseColor(null))
    }

    @Test fun aFedViewsKeysWithoutTheEmulatorsReplies() {
        // A fed view's input queue: typed keys, then a feed whose emulator answered DA and the cursor position
        // between the markers (split over reads, a marker cut in two), then more keys. Only the keys reach the page.
        val f = ShellTermViews.FedInput()
        val enc = { s: String -> s.toByteArray(Charsets.UTF_8) }
        val stream = enc("hé") + ShellTermViews.FedInput.REPLIES_FROM + enc("\u001b[?64;1;2c\u001b[5;1R") + ShellTermViews.FedInput.REPLIES_TO + enc("x\r")
        val got = java.io.ByteArrayOutputStream()
        for (cut in listOf(4, 1, 6, stream.size)) {
            got.reset()
            val g = ShellTermViews.FedInput()
            stream.toList().chunked(cut).forEach { got.write(g.keys(it.toByteArray())) }
            assertEquals("cut $cut", "héx\r", got.toString("UTF-8"))
        }
        assertEquals("", String(f.keys(ShellTermViews.FedInput.REPLIES_FROM + enc("\u001b[1;1R"))))
    }
}
