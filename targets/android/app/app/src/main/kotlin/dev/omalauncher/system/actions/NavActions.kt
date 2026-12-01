package dev.omalauncher.system.actions

import android.content.Context
import android.content.Intent
import android.net.Uri
import dev.omalauncher.devices.FindMy
import dev.omalauncher.system.AppWindows
import org.json.JSONObject

/**
 * Navigation (docs/VOICE.md): directions (and the ETA the maps app shows) through the universal maps link, and "share
 * my location" - a fresh fix (FindMy.locate, the same as Find my device) shared as a maps link through the share sheet,
 * so the person picks who gets it. Nothing here keeps or sends a location by itself.
 */
object NavActions {
    private val directions =
        object : SystemAction(
            "maps.directions", "Directions (with the travel time) to a place or address, by car, walking, bike or transit, in the maps app.", Safety.WRITE,
            """{"to": {"type": "string"}, "mode": {"type": "string", "enum": ["driving", "walking", "bicycling", "transit"]}}""", listOf("to"),
        ) {
            override fun run(
                c: Context,
                args: JSONObject,
            ): Done {
                val to = args.optString("to")
                val url = SystemText.directionsUrl(to, args.optString("mode"))
                AppWindows.startActivity(c, Intent(Intent.ACTION_VIEW, Uri.parse(url)))
                return Done("Here are directions to $to.", JSONObject().put("url", url).put("mode", SystemText.travelMode(args.optString("mode"))))
            }
        }

    private val share =
        object : SystemAction("location.share", "Share where I am now as a maps link (the share sheet: the user picks who gets it).", Safety.WRITE) {
            override fun run(
                c: Context,
                args: JSONObject,
            ): Done {
                val p = runCatching { FindMy.locate(c) }.getOrElse { throw ActionError(it.message ?: "no location") }
                val url = SystemText.placeUrl(p.getDouble("lat"), p.getDouble("lon"))
                val send = Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, "I'm here: $url")
                AppWindows.startActivity(c, Intent.createChooser(send, "Share my location"))
                return Done("Pick who gets your location.", JSONObject().put("url", url))
            }
        }

    val list: List<SystemAction> = listOf(directions, share)
}
