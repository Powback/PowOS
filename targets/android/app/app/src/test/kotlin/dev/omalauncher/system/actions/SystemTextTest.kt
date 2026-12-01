package dev.omalauncher.system.actions

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The communication / media / apps / navigation system actions' pure parts (SystemText). */
class SystemTextTest {
    private val people = listOf("Anna Berg", "Anne-Marie Øster", "Kristine Holm", "John Smith", "Ola Nordmann")

    @Test fun contactByFirstName() = assertEquals("Anna Berg", SystemText.best("anna", people) { it }.first())

    @Test fun contactAccentsAndHyphens() = assertEquals("Anne-Marie Øster", SystemText.best("anne marie oster", people) { it }.first())

    @Test fun contactSpeechSpelling() {
        assertEquals("Kristine Holm", SystemText.best("Kristin", people) { it }.first())
        assertEquals("John Smith", SystemText.best("jon smith", people) { it }.first())
    }

    @Test fun contactNoMatch() = assertTrue(SystemText.best("Zebedee", people) { it }.isEmpty())

    @Test fun exactBeatsPrefix() = assertEquals("Ann", SystemText.best("ann", listOf("Annabelle Lee", "Ann")) { it }.first())

    @Test fun numbers() {
        assertTrue(SystemText.isNumber("+47 912 34 567"))
        assertTrue(SystemText.isNumber("112"))
        assertFalse(SystemText.isNumber("Anna"))
        assertFalse(SystemText.isNumber("12"))
    }

    @Test fun messageApps() {
        assertEquals("WhatsApp" to "com.whatsapp", SystemText.messageApp("WhatsApp"))
        assertEquals("WhatsApp" to "com.whatsapp", SystemText.messageApp("whats app"))
        assertEquals("Telegram" to "org.telegram.messenger", SystemText.messageApp("telegram"))
        assertEquals("Messages" to "", SystemText.messageApp("SMS"))
        assertEquals("Messages" to "", SystemText.messageApp(""))
        assertEquals(null, SystemText.messageApp("carrier pigeon"))
    }

    @Test fun mediaApps() {
        assertEquals("com.spotify.music", SystemText.mediaApp("Spotify"))
        assertEquals("com.google.android.apps.youtube.music", SystemText.mediaApp("YouTube Music"))
        assertEquals("com.google.android.youtube", SystemText.mediaApp("youtube"))
        assertEquals("org.example.player", SystemText.mediaApp("org.example.player"))
        assertNull(SystemText.mediaApp(""))
    }

    @Test fun mediaCommandsAndUndo() {
        assertEquals("next", SystemText.mediaCommand("skip"))
        assertEquals("pause", SystemText.mediaCommand("Stop"))
        assertNull(SystemText.mediaCommand("dance"))
        assertEquals("play", SystemText.mediaUndo("pause"))
        assertEquals("previous", SystemText.mediaUndo("next"))
        assertNull(SystemText.mediaUndo("previous"))
    }

    @Test fun settingsPages() {
        assertEquals("android.settings.WIFI_SETTINGS", SystemText.settingsAction("Wi-Fi settings"))
        assertEquals("android.settings.BLUETOOTH_SETTINGS", SystemText.settingsAction("bluetooth"))
        assertEquals("android.intent.action.POWER_USAGE_SUMMARY", SystemText.settingsAction("the battery page"))
        assertEquals("android.settings.SETTINGS", SystemText.settingsAction("settings"))
        assertNull(SystemText.settingsAction("quantum flux"))
    }

    @Test fun directions() {
        assertEquals("https://www.google.com/maps/dir/?api=1&destination=Oslo+S&travelmode=walking", SystemText.directionsUrl("Oslo S", "on foot"))
        assertEquals("transit", SystemText.travelMode("bus"))
        assertEquals("driving", SystemText.travelMode(""))
        assertEquals("https://maps.google.com/?q=59.911000,10.750000", SystemText.placeUrl(59.911, 10.75))
    }

    @Test fun notificationsSpoken() {
        assertEquals("No new notifications.", SystemText.notificationsLine(emptyList()))
        val rows = (1..7).map { Triple("P$it", "WhatsApp", "hi $it") }
        val line = SystemText.notificationsLine(rows, max = 2)
        assertEquals("7 notifications. P1 on WhatsApp: hi 1. P2 on WhatsApp: hi 2. And 5 more.", line)
        assertEquals("One notification. Anna on Discord: late.", SystemText.notificationsLine(listOf(Triple("Anna", "Discord", "late"))))
    }

    @Test fun playingSpoken() {
        assertEquals("Nothing is playing.", SystemText.playingLine("", "", "", false))
        assertEquals("Hey Jude by The Beatles, on Spotify, playing.", SystemText.playingLine("Hey Jude", "The Beatles", "Spotify", true))
        assertEquals("Podcast, on Pocket Casts, paused.", SystemText.playingLine("Podcast", "", "Pocket Casts", false))
    }

    @Test fun cutLongText() = assertEquals("abcd…", SystemText.cut("abcdefgh", 5))
}
