package dev.omalauncher.system.actions

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import dev.omalauncher.devices.Drops
import dev.omalauncher.livetext.LiveTextActivity
import dev.omalauncher.shell.SearchSources
import dev.omalauncher.system.AppWindows
import org.json.JSONArray
import org.json.JSONObject

/**
 * Apps & content (docs/VOICE.md): open an app / a settings page / a link, search the phone (apps, contacts, files - the
 * launcher search's own sources, SearchSources), Live Text, the clipboard, and "send this to my PC" (a Drop to one of
 * the account's devices, Drops.kt). Home (Hue lights and scenes) is the "hue" App API app's own actions, not here.
 */
object AppsActions {
    /** Launcher apps: (label, package). */
    private fun apps(c: Context): List<Pair<String, String>> {
        val pm = c.packageManager
        return pm.queryIntentActivities(Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER), 0)
            .map { it.loadLabel(pm).toString() to it.activityInfo.packageName }.distinctBy { it.second }
    }

    private val open =
        object : SystemAction(
            "apps.open", "Open an app by name, a settings page (wifi, bluetooth, battery, display...) or a link.", Safety.WRITE,
            """{"app": {"type": "string"}, "setting": {"type": "string"}, "url": {"type": "string"}}""",
        ) {
            override fun run(
                c: Context,
                args: JSONObject,
            ): Done {
                val url = args.optString("url")
                val setting = args.optString("setting")
                val app = args.optString("app")
                return when {
                    url.isNotBlank() -> {
                        AppWindows.startActivity(c, Intent(Intent.ACTION_VIEW, Uri.parse(if (url.contains("://")) url else "https://$url")))
                        Done("Opening $url.")
                    }
                    setting.isNotBlank() -> {
                        val action = SystemText.settingsAction(setting) ?: throw ActionError("I don't know a $setting settings page")
                        AppWindows.startActivity(c, Intent(action))
                        Done("Opening $setting settings.", JSONObject().put("action", action))
                    }
                    app.isNotBlank() -> {
                        val (label, pkg) = SystemText.best(app, apps(c)) { it.first }.firstOrNull() ?: throw ActionError("I can't find an app called $app")
                        AppWindows.startActivity(c, c.packageManager.getLaunchIntentForPackage(pkg) ?: throw ActionError("$label can't be opened"))
                        Done("Opening $label.", JSONObject().put("package", pkg))
                    }
                    else -> throw ActionError("open what? an app, a setting or a link")
                }
            }
        }

    private val search =
        object : SystemAction(
            "phone.search", "Search the phone: apps, contacts and files by name.", Safety.READ,
            """{"query": {"type": "string"}}""", listOf("query"),
        ) {
            override fun run(
                c: Context,
                args: JSONObject,
            ): Done {
                val q = args.optString("query")
                val hits = SystemText.best(q, apps(c)) { it.first }.take(5)
                val appRows = JSONArray().apply { hits.forEach { put(JSONObject().put("name", it.first).put("package", it.second)) } }
                val contacts = SearchSources.contacts(c, q)
                val files = SearchSources.files(c, q)
                val n = hits.size + contacts.length() + files.length()
                val parts = listOfNotNull(
                    hits.takeIf { it.isNotEmpty() }?.let { "apps: " + it.joinToString { a -> a.first } },
                    contacts.length().takeIf { it > 0 }?.let { "$it contacts" },
                    files.length().takeIf { it > 0 }?.let { "$it files" },
                )
                val say = if (n == 0) "Nothing on the phone matches $q." else "Found " + parts.joinToString(", ") + "."
                return Done(say, JSONObject().put("apps", appRows).put("contacts", contacts).put("files", files))
            }
        }

    private val liveText =
        object : SystemAction("livetext.open", "Open Live Text: pick text out of the camera view (or an image link) to copy, search or translate.", Safety.WRITE,
            """{"image": {"type": "string", "description": "a content:// image to read instead of the camera"}}""") {
            override fun run(
                c: Context,
                args: JSONObject,
            ): Done {
                val i = Intent(c, LiveTextActivity::class.java)
                args.optString("image").takeIf { it.isNotBlank() }?.let { i.putExtra(Intent.EXTRA_STREAM, Uri.parse(it)) }
                AppWindows.startActivity(c, i)
                return Done("Live Text is open.")
            }
        }

    private fun clip(c: Context) = c.getSystemService(ClipboardManager::class.java)

    private fun clipText(c: Context): String =
        clip(c).primaryClip?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.coerceToText(c)?.toString().orEmpty()

    private val clipGet =
        object : SystemAction("clipboard.get", "What's on the clipboard.", Safety.READ) {
            override fun run(
                c: Context,
                args: JSONObject,
            ): Done {
                val t = clipText(c)
                return Done(if (t.isBlank()) "The clipboard is empty." else "The clipboard has: ${SystemText.cut(t, 200)}", JSONObject().put("text", t))
            }
        }

    private val clipSet =
        object : SystemAction("clipboard.set", "Copy text to the clipboard.", Safety.WRITE, """{"text": {"type": "string"}}""", listOf("text")) {
            override fun run(
                c: Context,
                args: JSONObject,
            ): Done {
                val before = clipText(c)
                clip(c).setPrimaryClip(ClipData.newPlainText("PowOS", args.optString("text")))
                return Done("Copied.", undo = "clipboard.set" to JSONObject().put("text", before))
            }
        }

    private val sendTo =
        object : SystemAction(
            "drops.send", "Send text or a link to another of my devices (my PC, my laptop...): it waits there until opened.", Safety.WRITE,
            """{"text": {"type": "string", "description": "the text or link; blank: the clipboard"}, "to": {"type": "string", "description": "device name; blank: the only other one"}}""",
        ) {
            override fun run(
                c: Context,
                args: JSONObject,
            ): Done {
                val text = args.optString("text").ifBlank { clipText(c) }.ifBlank { throw ActionError("there's nothing to send") }
                val devices = Drops.devices(c) ?: throw ActionError("PowStation isn't reachable, or this phone hasn't joined one")
                val to = args.optString("to")
                val target =
                    (if (to.isBlank()) devices.singleOrNull() else SystemText.best(to.replace(Regex("(?i)\\bmy\\b"), ""), devices) { it.second }.firstOrNull())
                        ?: throw ActionError(if (to.isBlank()) "which device? " + devices.joinToString { it.second } else "no device called $to")
                return when (val r = Drops.put(c, "send", target.first, Drops.Item.ofText(text))) {
                    is Drops.Sent.Ok -> Done("Sent to ${target.second}.", JSONObject().put("id", r.id).put("to", target.second))
                    is Drops.Sent.No -> throw ActionError(r.why)
                }
            }
        }

    val list: List<SystemAction> = listOf(open, search, liveText, clipGet, clipSet, sendTo)
}
