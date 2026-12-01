package dev.omalauncher.system.actions

import java.net.URLEncoder
import java.text.Normalizer

/** The system actions' pure parts (no Android): spoken-name matching, intents' targets, spoken lines. Unit-tested. */
object SystemText {
    /** Lower case, accents and punctuation gone, spaces squeezed: "Ånne-Marie " -> "anne marie". */
    fun norm(s: String): String =
        Normalizer.normalize(s.lowercase(), Normalizer.Form.NFD).replace(Regex("\\p{M}+"), "")
            .replace("ø", "o").replace("æ", "ae").replace("ß", "ss")
            .replace(Regex("[^a-z0-9]+"), " ").trim()

    /**
     * How well spoken [query] names [name], 0..1: 1 the same; 0.95 every spoken word is one of its words ("anna" ->
     * "Anna Berg"); 0.85 every spoken word starts one ("ann b"); else the best edit-distance likeness of the words
     * (speech-to-text spellings: "Kristin" -> "Kristine", "jon" -> "John").
     */
    fun score(
        query: String,
        name: String,
    ): Double {
        val q = norm(query)
        val n = norm(name)
        if (q.isEmpty() || n.isEmpty()) return 0.0
        if (q == n || q.replace(" ", "") == n.replace(" ", "")) return 1.0
        val qw = q.split(' ')
        val nw = n.split(' ')
        if (qw.all { it in nw }) return 0.95
        if (qw.all { w -> nw.any { it.startsWith(w) } }) return 0.85
        val per = qw.map { w -> nw.maxOf { like(w, it) } }
        return per.average() * 0.8
    }

    /** 1 - edit distance / longer length. */
    fun like(
        a: String,
        b: String,
    ): Double {
        if (a == b) return 1.0
        val d = IntArray(b.length + 1) { it }
        for (i in 1..a.length) {
            var prev = d[0]
            d[0] = i
            for (j in 1..b.length) {
                val t = d[j]
                d[j] = minOf(d[j] + 1, d[j - 1] + 1, prev + if (a[i - 1] == b[j - 1]) 0 else 1)
                prev = t
            }
        }
        return 1.0 - d[b.length].toDouble() / maxOf(a.length, b.length)
    }

    /** The good matches of [query] among [items] by [name], best first: none under [min]. */
    fun <T> best(
        query: String,
        items: List<T>,
        min: Double = 0.6,
        name: (T) -> String,
    ): List<T> = items.map { it to score(query, name(it)) }.filter { it.second >= min }.sortedByDescending { it.second }.map { it.first }

    /** A spoken target is a phone number already ("+47 912 34 567", "112"): digits and dial symbols only. */
    fun isNumber(s: String): Boolean {
        val t = s.replace(Regex("[\\s().-]"), "")
        return t.length >= 3 && Regex("\\+?[0-9*#]+").matches(t)
    }

    /** Media apps by spoken name -> package (the "play X on Y" search intent goes to it). */
    val MEDIA_APPS =
        mapOf(
            "spotify" to "com.spotify.music",
            "youtube" to "com.google.android.youtube",
            "youtube music" to "com.google.android.apps.youtube.music",
            "tidal" to "com.aspiro.tidal",
            "soundcloud" to "com.soundcloud.android",
            "deezer" to "deezer.android.app",
            "pocket casts" to "au.com.shiftyjelly.pocketcasts",
            "audible" to "com.audible.application",
        )

    /** [app] spoken -> its package; a package name as it is; blank -> null (any player). */
    fun mediaApp(app: String): String? {
        val a = norm(app)
        if (a.isEmpty()) return null
        if (app.contains('.') && !app.contains(' ')) return app.trim()
        return MEDIA_APPS[a] ?: MEDIA_APPS.entries.firstOrNull { score(a, it.key) >= 0.85 }?.value
    }

    /** Messaging apps by spoken name -> (shown name, package); package "" = the default SMS app. */
    val MESSAGE_APPS =
        mapOf(
            "whatsapp" to ("WhatsApp" to "com.whatsapp"),
            "telegram" to ("Telegram" to "org.telegram.messenger"),
            "signal" to ("Signal" to "org.thoughtcrime.securesms"),
            "discord" to ("Discord" to "com.discord"),
            "sms" to ("Messages" to ""),
            "text" to ("Messages" to ""),
            "messages" to ("Messages" to ""),
        )

    /** [app] spoken ("WhatsApp", "whats app", "SMS") -> (shown name, package); blank = SMS; null: not a messaging app. */
    fun messageApp(app: String): Pair<String, String>? {
        val a = norm(app).replace(" ", "")
        if (a.isEmpty()) return MESSAGE_APPS.getValue("sms")
        return MESSAGE_APPS[a] ?: MESSAGE_APPS.entries.firstOrNull { score(a, it.key) >= 0.85 }?.value
    }

    /** A YouTube search page for [q] (YouTube takes no play-from-search intent). */
    fun youtubeSearch(q: String) = "https://www.youtube.com/results?search_query=" + URLEncoder.encode(q, "UTF-8")

    /** Settings pages by spoken name -> android.provider.Settings action. */
    val SETTINGS =
        mapOf(
            "settings" to "android.settings.SETTINGS",
            "wifi" to "android.settings.WIFI_SETTINGS",
            "bluetooth" to "android.settings.BLUETOOTH_SETTINGS",
            "display" to "android.settings.DISPLAY_SETTINGS",
            "sound" to "android.settings.SOUND_SETTINGS",
            "battery" to "android.intent.action.POWER_USAGE_SUMMARY",
            "notifications" to "android.settings.NOTIFICATION_SETTINGS",
            "apps" to "android.settings.APPLICATION_SETTINGS",
            "location" to "android.settings.LOCATION_SOURCE_SETTINGS",
            "security" to "android.settings.SECURITY_SETTINGS",
            "privacy" to "android.settings.PRIVACY_SETTINGS",
            "storage" to "android.settings.INTERNAL_STORAGE_SETTINGS",
            "date and time" to "android.settings.DATE_SETTINGS",
            "accessibility" to "android.settings.ACCESSIBILITY_SETTINGS",
            "developer options" to "android.settings.APPLICATION_DEVELOPMENT_SETTINGS",
            "about phone" to "android.settings.DEVICE_INFO_SETTINGS",
            "mobile data" to "android.settings.DATA_ROAMING_SETTINGS",
            "airplane mode" to "android.settings.AIRPLANE_MODE_SETTINGS",
            "nfc" to "android.settings.NFC_SETTINGS",
            "language" to "android.settings.LOCALE_SETTINGS",
            "keyboard" to "android.settings.INPUT_METHOD_SETTINGS",
            "hotspot" to "android.settings.TETHER_SETTINGS",
            "vpn" to "android.settings.VPN_SETTINGS",
        )

    /** A spoken settings page ("wi-fi settings", "the battery page") -> its action; null: not one we know. */
    fun settingsAction(what: String): String? {
        val w = norm(what).removePrefix("the ").replace(Regex("\\b(settings?|page|screen)\\b"), "").trim().ifEmpty { "settings" }
        val key = SETTINGS.keys.firstOrNull { it == w || it.replace(" ", "") == w.replace(" ", "") } ?: best(w, SETTINGS.keys.toList(), 0.8) { it }.firstOrNull()
        return key?.let { SETTINGS[it] }
    }

    /** Directions travel modes spoken -> Google Maps' (d drive, w walk, b bike, r transit). */
    fun travelMode(mode: String): String =
        when (norm(mode)) {
            "walk", "walking", "on foot" -> "walking"
            "bike", "bicycle", "cycling", "biking" -> "bicycling"
            "transit", "bus", "train", "public transport", "tram", "metro" -> "transit"
            else -> "driving"
        }

    /** A universal maps directions link (opens Google Maps, or any app that takes it, or the browser). */
    fun directionsUrl(
        to: String,
        mode: String = "",
    ): String = "https://www.google.com/maps/dir/?api=1&destination=" + URLEncoder.encode(to.trim(), "UTF-8") + "&travelmode=" + travelMode(mode)

    /** A link to a place, for sharing my location. */
    fun placeUrl(
        lat: Double,
        lng: Double,
    ): String = "https://maps.google.com/?q=%.6f,%.6f".format(java.util.Locale.ROOT, lat, lng)

    /** "3 messages: Anna on WhatsApp: on my way. Ola on Discord: lunch?" (the first [max] spoken; text cut to 120). */
    fun notificationsLine(
        rows: List<Triple<String, String, String>>,
        max: Int = 5,
    ): String {
        if (rows.isEmpty()) return "No new notifications."
        val n = rows.size
        val head = if (n == 1) "One notification" else "$n notifications"
        val said = rows.take(max).joinToString(" ") { (from, app, text) -> "$from on $app: ${cut(text, 120)}." }
        return "$head. $said" + if (n > max) " And ${n - max} more." else ""
    }

    fun cut(
        s: String,
        max: Int,
    ): String = s.trim().let { if (it.length <= max) it else it.take(max - 1).trimEnd() + "…" }

    /** What's playing, spoken: "Hey Jude by The Beatles, on Spotify, playing" / "paused". */
    fun playingLine(
        title: String,
        artist: String,
        app: String,
        playing: Boolean,
    ): String {
        if (title.isBlank()) return "Nothing is playing."
        val by = if (artist.isNotBlank()) " by $artist" else ""
        return "$title$by, on $app, ${if (playing) "playing" else "paused"}."
    }

    /** A media command spoken -> MediaController's ("skip" -> next); null: not one. */
    fun mediaCommand(cmd: String): String? =
        when (norm(cmd)) {
            "play", "resume", "continue" -> "play"
            "pause", "stop" -> "pause"
            "toggle", "play pause" -> "toggle"
            "next", "skip", "next track", "skip track", "forward" -> "next"
            "previous", "back", "previous track", "last track", "rewind" -> "previous"
            else -> null
        }

    /** What undoes [cmd] (play <-> pause, next -> previous); null: nothing does. */
    fun mediaUndo(cmd: String): String? =
        when (cmd) {
            "play" -> "pause"
            "pause" -> "play"
            "toggle" -> "toggle"
            "next" -> "previous"
            else -> null
        }
}
