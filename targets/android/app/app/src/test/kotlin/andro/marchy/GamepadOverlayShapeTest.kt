package andro.marchy

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * G4 (board games-resize-live-to-their-container-portrait-la): the on-screen pad's layout follows the screen's shape -
 * portrait/landscape, folded/unfolded - live on a rotate or fold; an unshaped layout is fitted into a tall screen.
 */
class GamepadOverlayShapeTest {
    @Test
    fun shapesOfTheOnePlusOpenScreens() {
        assertEquals("portrait-square", GamepadOverlay.shape(2268, 2440))
        assertEquals("landscape-square", GamepadOverlay.shape(2440, 2268))
        assertEquals("portrait", GamepadOverlay.shape(1116, 2484))
        assertEquals("landscape", GamepadOverlay.shape(2484, 1116))
        assertEquals("no size yet", "", GamepadOverlay.shape(0, 0))
    }

    @Test
    fun keysMostSpecificFirst() {
        assertArrayEquals(
            arrayOf("layout:steam_app_274190@portrait", "layout:steam_app_274190", "layout@portrait", "layout"),
            GamepadOverlay.layoutKeys("steam_app_274190", "portrait"),
        )
        assertArrayEquals(arrayOf("layout@landscape", "layout", "layout@landscape", "layout"), GamepadOverlay.layoutKeys("", "landscape"))
    }

    @Test
    fun unshapedLayoutFitsATallScreensBottomBand() {
        val f = floatArrayOf(0f, 0.3f, 0.45f, 1f)
        GamepadOverlay.fitTall(f, 1000, 2000)
        assertArrayEquals(floatArrayOf(0f, 0.65f, 0.45f, 1f), f, 1e-5f)
        val top = floatArrayOf(0f, 0f, 1f, 0.1f)
        GamepadOverlay.fitTall(top, 1000, 2000)
        assertArrayEquals("the band is as high as the screen is wide", floatArrayOf(0f, 0.5f, 1f, 0.55f), top, 1e-5f)
    }

    @Test
    fun otherShapesKeepTheirZones() {
        for ((w, h) in listOf(2268 to 2440, 2440 to 2268, 2484 to 1116, 0 to 0)) {
            val f = floatArrayOf(0.1f, 0.2f, 0.3f, 0.4f)
            GamepadOverlay.fitTall(f, w, h)
            assertArrayEquals("${w}x$h", floatArrayOf(0.1f, 0.2f, 0.3f, 0.4f), f, 0f)
        }
    }
}
