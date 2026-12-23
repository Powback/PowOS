package dev.omalauncher.shell

import dev.omalauncher.shell.GameBoost.Action
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * The game CPU boost (board broforce-games-black-noise-flicker-artifacts-ove): a game in front -> boost, the same game
 * -> the lease renewed, it leaves the front / closes / the screen turns off -> everything restored; one game at a time.
 */
class GameBoostTest {
    private val bf = "steam_app_274190"

    @Test
    fun focusBoostsBlurRestores() {
        val m = GameBoost.Machine()
        assertEquals(Action.Idle, m.step(null, true))
        assertEquals(Action.Engage(bf), m.step(bf, true))
        assertEquals(Action.Renew, m.step(bf, true))
        assertEquals(Action.Restore("no game in front"), m.step(null, true))
        assertNull(m.engaged)
        assertEquals(Action.Idle, m.step(null, true))
    }

    @Test
    fun homesPageQuietOnlyUnderAGamesFullScreen() {
        assertTrue("a game's full screen covers the page", GameBoost.pageQuiet(gameFull = true, switcher = false, edge = false))
        assertEquals("no game full screen: the page runs", false, GameBoost.pageQuiet(gameFull = false, switcher = false, edge = false))
        assertEquals("the switcher is home's page", false, GameBoost.pageQuiet(gameFull = true, switcher = true, edge = false))
        assertEquals("an edge gesture reaches the page", false, GameBoost.pageQuiet(gameFull = true, switcher = false, edge = true))
    }

    @Test
    fun screenOffRestoresAndScreenOnBoostsAgain() {
        val m = GameBoost.Machine()
        m.step(bf, true)
        assertEquals(Action.Restore("screen off"), m.step(bf, false))
        assertEquals("nothing boosted while off", Action.Idle, m.step(bf, false))
        assertEquals(Action.Engage(bf), m.step(bf, true))
    }

    @Test
    fun anotherGameTakesItsPlace() {
        val m = GameBoost.Machine()
        m.step(bf, true)
        assertEquals(Action.Engage("supertuxkart"), m.step("supertuxkart", true))
        assertEquals("supertuxkart", m.engaged)
    }

    @Test
    fun aWebWindowGameIsInFrontWhenFullScreenOrLastPressed() {
        val game = GameBoost.WebWin(3, bf, game = true, closed = false, minimised = false, full = false)
        val kate = GameBoost.WebWin(4, "org.kde.kate", game = false, closed = false, minimised = false, full = true)
        assertEquals(bf, GameBoost.webFront(true, listOf(game, kate), focused = 3))
        assertNull("pressed elsewhere: not the one played", GameBoost.webFront(true, listOf(game, kate), focused = 4))
        assertEquals(bf, GameBoost.webFront(true, listOf(game.copy(full = true)), focused = -1))
        assertNull("home not in front (another app over it)", GameBoost.webFront(false, listOf(game.copy(full = true)), 3))
        assertNull("minimised", GameBoost.webFront(true, listOf(game.copy(minimised = true)), 3))
        assertNull("closed", GameBoost.webFront(true, listOf(game.copy(closed = true, full = true)), 3))
    }

    @Test
    fun aWindowTaskIsAGameByItsClassOrCategories() {
        val cats = mapOf("supertuxkart" to "Game;ArcadeGame;", "steam" to "Network;Game;", "org.kde.kate" to "Utility;")
        assertEquals(bf, GameBoost.front(null, bf) { cats[it] })
        assertEquals("supertuxkart", GameBoost.front(null, "supertuxkart") { cats[it] })
        assertNull("Steam itself is a launcher", GameBoost.front(null, "steam") { cats[it] })
        assertNull(GameBoost.front(null, "org.kde.kate") { cats[it] })
        assertNull(GameBoost.front(null, null) { cats[it] })
        assertEquals("the web window's game first", bf, GameBoost.front(bf, "supertuxkart") { cats[it] })
    }

    @Test
    fun aGameIsBoostedFromItsTapBeforeItsWindowIsInFront() {
        val cats = mapOf("supertuxkart" to "Game;ArcadeGame;", "org.kde.kate" to "Utility;")
        val now = 1_000_000L
        val fresh = listOf(bf to now - 5_000, "org.kde.kate" to now - 1_000)
        assertEquals("a game's fresh mark, not a non-game's newer one", bf, GameBoost.launching(fresh, now) { cats[it] })
        assertNull("aged out", GameBoost.launching(listOf(bf to now - GameBoost.LAUNCH_S * 1000 - 1), now) { cats[it] })
        assertNull("only a non-game launching", GameBoost.launching(listOf("org.kde.kate" to now), now) { cats[it] })
        assertEquals("newest game first", "supertuxkart", GameBoost.launching(listOf(bf to now - 9_000, "supertuxkart" to now - 2_000), now) { cats[it] })
        assertEquals("home in front while it loads", bf, GameBoost.front(null, null, bf) { cats[it] })
        assertEquals("a non-game task in front: the launch still", bf, GameBoost.front(null, "org.kde.kate", bf) { cats[it] })
        assertEquals("the game task in front wins", "supertuxkart", GameBoost.front(null, "supertuxkart", bf) { cats[it] })
        val m = GameBoost.Machine()
        assertEquals("tap: engaged before the window", Action.Engage(bf), m.step(GameBoost.front(null, null, bf) { cats[it] }, true))
        assertEquals("its window task then takes over without a gap", Action.Renew, m.step(GameBoost.front(null, bf, bf) { cats[it] }, true))
    }

    /**
     * 11-11 (docs/research/game-launch-time.md): the boost released before the game's first frame - window 12.7 s,
     * frame 21.4 s after the tap - so Unity's FEX-compiled load ran unboosted. The launch now holds from the tap to its
     * first frame (presents rising on FRAME_TICKS ticks), whatever the mark or the front task say meanwhile.
     */
    @Test
    fun aLaunchIsBoostedToItsFirstFrameNotItsWindow() {
        val cats = mapOf("org.kde.kate" to "Utility;")
        val c: (String) -> String? = { cats[it] }
        val tap = 1_000_000L
        val mark = bf to tap
        val hold = GameBoost.LaunchHold()
        val m = GameBoost.Machine()
        fun tick(
            s: Int,
            mk: Pair<String, Long>?,
            task: String?,
            presents: Long?,
        ) = m.step(GameBoost.tickFront(hold, GameBoost.Seen(mk, null, task, presents, tap + s * 1000L), c), true)
        assertEquals("the tap", Action.Engage(bf), tick(0, mark, null, null))
        for (s in 1..12) assertEquals("loading, no window ($s s)", Action.Renew, tick(s, mark, null, null))
        // The window (13 s): Wine maps it, one present; then Unity's load draws nothing for ~9 s. The launch's mark is
        // gone (powos-open-task's, or aged out), the front task reads the window's id, or nothing while it re-creates.
        assertEquals("window up", Action.Renew, tick(13, null, bf, 1))
        assertEquals("window re-created: no front task", Action.Renew, tick(14, null, null, null))
        for (s in 15..21) assertEquals("window -> first frame ($s s): still boosted", Action.Renew, tick(s, null, "org.kde.kate", 0))
        assertEquals("the hold stands without a task too", bf, hold.app)
        // The first frame: presents rise tick after tick - the hold ends, the front rules alone from here.
        assertEquals(Action.Renew, tick(22, null, bf, 3))
        assertEquals(Action.Renew, tick(23, null, bf, 60))
        assertNull("released at the first frame", hold.app)
        assertEquals("its first frame", hold.released)
        assertEquals("the game's window task holds it now", Action.Renew, tick(24, null, bf, 120))
        assertEquals("then the window task alone: it left the front", Action.Restore("no game in front"), tick(25, null, null, null))
        assertNull("a released launch never holds again", hold.step(GameBoost.Seen(mark, null, null, null, tap + 26_000)))
    }

    @Test
    fun aLaunchHoldEndsAtItsCaps() {
        val tap = 1_000_000L
        val noFrame = GameBoost.LaunchHold()
        assertEquals(bf, noFrame.step(GameBoost.Seen(bf to tap, null, null, null, tap)))
        assertEquals(bf, noFrame.step(GameBoost.Seen(null, null, bf, 5, tap + 10_000)))
        assertEquals("a static window: held to the cap", bf, noFrame.step(GameBoost.Seen(null, null, bf, 5, tap + 10_000 + GameBoost.FRAME_CAP_S * 1000)))
        assertNull(noFrame.step(GameBoost.Seen(null, null, bf, 5, tap + 10_001 + GameBoost.FRAME_CAP_S * 1000)))
        assertEquals("no first frame ${GameBoost.FRAME_CAP_S} s after its window", noFrame.released)
        val noWindow = GameBoost.LaunchHold()
        assertEquals(bf, noWindow.step(GameBoost.Seen(bf to tap, null, null, null, tap + GameBoost.LAUNCH_S * 1000)))
        assertNull("no window: LAUNCH_S from the tap", noWindow.step(GameBoost.Seen(null, null, null, null, tap + GameBoost.LAUNCH_S * 1000 + 1)))
        val oneOff = GameBoost.LaunchHold()
        oneOff.step(GameBoost.Seen(bf to tap, null, bf, 0, tap))
        oneOff.step(GameBoost.Seen(null, null, bf, 1, tap + 1000))
        oneOff.step(GameBoost.Seen(null, null, bf, 1, tap + 2000))
        assertEquals("one map/clear present is no first frame", bf, oneOff.step(GameBoost.Seen(null, null, bf, 2, tap + 3000)))
        val next = GameBoost.LaunchHold()
        next.step(GameBoost.Seen(bf to tap, null, null, null, tap))
        assertEquals("a new tap holds its own game", "supertuxkart", next.step(GameBoost.Seen("supertuxkart" to tap + 5000, null, null, null, tap + 5000)))
    }

    @Test
    fun onlyEngageAndRestoreCallRoot() {
        val s = "/data/user/0/com.powos.app/files/game-boost.sh"
        val l = "/data/user/0/com.powos.app/files/game-boost.lease"
        assertEquals("sh $s engage '$bf' $l", GameBoost.command(s, l, Action.Engage(bf)))
        assertEquals("sh $s engage 'a'\\''b' $l", GameBoost.command(s, l, Action.Engage("a'b")))
        assertEquals("sh $s restore", GameBoost.command(s, l, Action.Restore("screen off")))
        assertNull(GameBoost.command(s, l, Action.Renew))
        assertNull(GameBoost.command(s, l, Action.Idle))
    }

    @Test
    fun theScriptRestoresOnEveryWayOutAndKeepsThermalAlone() {
        val sh = File("src/main/assets/game-boost.sh").readText()
        assertTrue("SIGTERM restores", sh.contains("trap 'log \"\$APP: restore asked\"; restore_all; exit 0' TERM INT HUP"))
        assertTrue("a stale lease restores", sh.contains("the app's lease is"))
        assertTrue("the game gone restores", sh.contains("the game's processes are gone"))
        assertTrue("the lease age matches", sh.contains("LEASE_S=\${LEASE_S:-${GameBoost.LEASE_S}}"))
        assertTrue("a killed holder's originals are kept", sh.contains("[ -s \"\$S/freqs\" ] && return"))
        assertTrue("a top-level uclamp group", sh.contains("CPUCTL=\${GAME_BOOST_CPUCTL:-/dev/cpuctl}\nCG=\$CPUCTL/powos-game"))
        assertTrue("a thermal controller is found by name or a write fd, never a reader (oiface)", sh.contains("pidof horae > /dev/null 2>&1 && { echo horae; return; }") && sh.contains("grep -Eq \"^l.w.* -> "))
        assertTrue("its max lifted once at the hold's start only", sh.contains("[ -n \"\$THERMAL\" ] && freqs_unstale"))
        assertTrue("its cap is kept, only the min held up to it", sh.contains("[ \"\$lo\" -gt \"\$cap\" ] && lo=\$cap") && sh.contains("- kept\""))
        assertTrue("restore never writes a stale max under it", sh.contains("if [ -n \"\$th\" ]; then cap=\$(cat \$P/\$p/scaling_max_freq)"))
        val body = sh.substringAfter("mkdir -p \"\$S\"")
        assertTrue("never a cooling device or thermal-engine", !Regex("cooling_device|thermal-engine").containsMatchIn(body))
        // The skin sensor is only read (the cap lines' context, play-cpu-cap): never a write into a thermal zone.
        assertTrue("thermal zones are only read", !Regex(""">>?\s*\S*thermal_zone""").containsMatchIn(body))
    }

    /**
     * The vendor's game class lives exactly as long as the boost: set when a holder boosts under the vendor's thermal
     * controller, cleared in restore_all (the one exit every way out takes: SIGTERM, a stale lease, the game gone, a
     * killed holder's next engage/restore); the hook reads the same key, answers the game type for com.powos.app only.
     */
    @Test
    fun theVendorGameClassFollowsTheBoost() {
        val sh = File("src/main/assets/game-boost.sh").readText()
        assertTrue("the key matches", sh.contains("VENDOR_GAME_KEY=${GameBoost.VENDOR_GAME_KEY}\n"))
        val hold = sh.substringAfter("\nhold() {").substringBefore("\n}\n")
        assertTrue("on with the boost, under a thermal controller only", hold.contains("[ -n \"\$THERMAL\" ] && vendor_game_class \"\$APP\""))
        assertTrue("every way out of hold restores", hold.contains("restore_all; exit 0' TERM") && hold.trimEnd().endsWith("restore_all"))
        val restore = sh.substringAfter("\nrestore_all() {").substringBefore("\n}\n")
        assertTrue("off on every restore", restore.contains("vendor_game_class \"\""))
        val engage = sh.substringAfter("\n  engage)").substringBefore(";;")
        assertTrue("a killed holder's class is cleared before the next", engage.indexOf("restore_all") in 0 until engage.indexOf("setsid"))
        val off = sh.substringAfter("vendor_game_class() {").substringBefore("\n}\n")
        assertTrue("off: PowOS's own class", off.contains("put global \$VENDOR_GAME_KEY \$UI_CLASS"))
        assertTrue("the same class", sh.contains("UI_CLASS=${GameBoost.UI_CLASS}\n"))

        val hook = File("../../oplus-hook/app/src/main/java/powos/oplushook/Hook.java").readText()
        assertTrue("the hook reads the same key", hook.contains("VENDOR_GAME_KEY = \"${GameBoost.VENDOR_GAME_KEY}\""))
        assertTrue("the vendor's game type", hook.contains("APP_TYPE_GAME = ${GameBoost.VENDOR_APP_TYPE_GAME};"))
        val body = hook.substringAfter("private static void gameClassWhileBoosted").substringBefore("private static void log(")
        assertTrue("only com.powos.app", body.contains("if (!POWOS.equals(param.args[0])"))
        assertTrue("only while the key is set, never re-classing a classed app", body.contains("game != null && !game.isEmpty() && (Integer) param.getResult() <= 0"))
        assertTrue("scoped to com.oplus.battery", File("../../oplus-hook/app/src/main/res/values/arrays.xml").readText().contains("<item>com.oplus.battery</item>"))
    }
}
