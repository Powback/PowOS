package andro.marchy

import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

/** A tap on a game's window opens the keyboard only when the game says one of its text fields has the focus. */
class GameTextFieldTest {
    @get:Rule val tmp = TemporaryFolder()

    @Test
    fun followsTheRunningGame() {
        val now = System.currentTimeMillis()
        assertNull(GameTextField.focused(tmp.root, now)) // no game says
        val f = File(tmp.root, "game-text-field")
        f.writeText("1\n")
        assertEquals(true, GameTextField.focused(tmp.root, now))
        f.writeText("0\n")
        assertEquals(false, GameTextField.focused(tmp.root, now))
        assertNull(GameTextField.focused(tmp.root, now + 60_000)) // its helper is gone
    }

    @Test
    fun onlyATapOnAGame() {
        val t = TapKeyboard(true)
        t.down(1000, 10f, 10f)
        assertFalse(t.gameTap(1100, 10f, 10f)) // not a game
        t.setGame(true)
        assertTrue(t.gameTap(1100, 12f, 10f))
        assertFalse(t.gameTap(1100, 200f, 10f)) // a drag
        assertFalse(t.gameTap(3000, 10f, 10f)) // a long press
    }
}
