package dev.omalauncher.shell

import org.json.JSONArray
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * docs/WEB_WINDOWS.md §3.2 transients, first slice: a Linux window KWin says belongs with another ("parent <id>
 * <parent>", kwin 0044 - a dialog, Steam's "Steam Dialog", a second window of the app) whose parent is a web window
 * reaches the page with its parent's web window id, in the "webwindows.adopt" event and the snapshot's pending offer;
 * the page opens it as that window's child (shell/ui/webwindows.tsx adoptNow, gate scene "ww-transient").
 */
class WebWindowsTransientTest {
    private val src = File("src/main/kotlin/dev/omalauncher/shell/WebWindows.kt").readText()

    @Test
    fun parentIsTheWebWindowOfTheParentsKwinWindow() {
        // web window 4 = Android (no KWin window), 5 = KWin 12 (Dolphin), 6 = KWin 20 (Steam)
        val wins = listOf(4 to -1, 5 to 12, 6 to 20)
        assertEquals(5, WebWindows.parentWindow(wins, 12))
        assertEquals(6, WebWindows.parentWindow(wins, 20))
        assertEquals("no parent", -1, WebWindows.parentWindow(wins, -1))
        assertEquals("a parent that is no web window (a task)", -1, WebWindows.parentWindow(wins, 33))
    }

    @Test
    fun snapshotOfferCarriesItsParent() {
        val dialog = WebWindows.LinuxOffer("org.kde.dolphin", "Properties", "Dolphin", null)
        dialog.parentKwin = 12
        dialog.key = "l:org.kde.dolphin"
        dialog.parent = 5
        val alone = WebWindows.LinuxOffer("org.kde.kate", "Kate", "Kate", null)
        alone.key = "l:org.kde.kate"
        val p = WebWindows.snapshotJson(1, JSONArray(), linkedMapOf(13 to dialog, 14 to alone)) { _, _ -> false }.getJSONArray("pendingLinux")
        assertEquals(5, p.getJSONObject(0).getInt("parent"))
        assertFalse("no parent: no field", p.getJSONObject(1).has("parent"))
    }

    /** The wiring: the bridge reads KWin's parent at the open, linuxOpened resolves it, the adopt event carries it. */
    @Test
    fun parentIsWiredFromKwinToThePage() {
        val bridge = File("src/main/kotlin/dev/omalauncher/shell/ShellBridge.kt").readText()
        assertTrue("the bridge no longer reads KWin's parent", bridge.contains("it.parentKwin = andro.marchy.WebWindowSource.parentOf(id)"))
        val opened = src.substringAfter("fun linuxOpened(").substringBefore("\n    }\n")
        assertTrue("linuxOpened no longer offers through offerToPage", opened.contains("offerToPage(kwin, offer)"))
        val offer = src.substringAfter("private fun offerToPage(").substringBefore("\n    }\n")
        assertTrue("the offer no longer resolves its parent", offer.contains("offer.parent = parentWindow("))
        assertTrue("the adopt event no longer carries the parent", offer.contains("m.put(\"parent\", offer.parent)"))
        val engine = File("../engine/src/main/java/andro/marchy/WebWindowSource.java").readText()
        assertTrue("parentOf no longer reads kwin 0044's parents", engine.contains("WindowTasks.parents.get(id)"))
    }

    /** T2: a Linux web window asks KWin (0078) for its transient-for dialogs as windows of their own, once its consumer is up. */
    @Test
    fun linuxWebWindowAsksForItsDialogsAsWindows() {
        val start = src.substringAfter("andro.marchy.WebWindowSource.ownKeyboard(kwin, handle)").substringBefore("liveWhenDrawn(win)")
        assertTrue("the consumer start no longer asks for web-dialogs", start.contains("andro.marchy.WebWindowSource.webDialogs(kwin)"))
        val engine = File("../engine/src/main/java/andro/marchy/WebWindowSource.java").readText()
        assertTrue("webDialogs is no longer gated on KWin's cap", engine.contains("if (WindowTasks.kwinCan(\"web-dialogs\"))"))
    }
}
