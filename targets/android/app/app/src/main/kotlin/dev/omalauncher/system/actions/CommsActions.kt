package dev.omalauncher.system.actions

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.provider.ContactsContract.CommonDataKinds.Phone
import android.telephony.SmsManager
import dev.omalauncher.system.AppWindows
import dev.omalauncher.widgets.runtime.Media
import dev.omalauncher.widgets.runtime.Notifications
import org.json.JSONArray
import org.json.JSONObject

/**
 * Communication (docs/VOICE.md): read unread notifications from PowOS's notification listener, reply through a
 * notification's own reply field (RemoteInput: WhatsApp, Discord, Signal, SMS - whatever the app offers), look up a
 * contact by spoken name, call, text, start a new message in WhatsApp/Telegram/Signal/Discord/SMS (message_send: the
 * app opens on the chat with the text in it; the user's tap sends). Calls and texts are CONFIRM: the question names the contact and number. Without
 * CALL_PHONE / SEND_SMS granted they fall back to the dialer / the messaging app with everything filled in (the user's
 * own tap sends), and say so.
 */
object CommsActions {
    /** One contact phone row. */
    data class Contact(
        val name: String,
        val number: String,
        val label: String,
        val starred: Boolean,
    )

    private fun notifications(c: Context) = Notifications(c, Media(c)) { null }

    private fun granted(
        c: Context,
        p: String,
    ) = c.checkSelfPermission(p) == PackageManager.PERMISSION_GRANTED

    /** Every contact phone number (starred first), for the fuzzy match; needs READ_CONTACTS. */
    fun contacts(c: Context): List<Contact> {
        if (!granted(c, Manifest.permission.READ_CONTACTS)) throw ActionError("PowOS may not read contacts - allow Contacts for PowOS in Settings")
        val out = ArrayList<Contact>()
        c.contentResolver.query(
            Phone.CONTENT_URI,
            arrayOf(Phone.DISPLAY_NAME, Phone.NUMBER, Phone.TYPE, Phone.LABEL, Phone.STARRED),
            null,
            null,
            "${Phone.STARRED} DESC, ${Phone.IS_SUPER_PRIMARY} DESC",
        )?.use { r ->
            while (r.moveToNext() && out.size < 5000) {
                val name = r.getString(0) ?: continue
                val number = r.getString(1) ?: continue
                val label = Phone.getTypeLabel(c.resources, r.getInt(2), r.getString(3)).toString()
                out.add(Contact(name, number, label.lowercase(), r.getInt(4) == 1))
            }
        }
        return out
    }

    /** [who] spoken -> the contact rows that match, best first (a number as itself). */
    fun find(
        c: Context,
        who: String,
    ): List<Contact> {
        if (SystemText.isNumber(who)) return listOf(Contact(who.trim(), who.trim(), "number", false))
        return SystemText.best(who, contacts(c)) { it.name }
    }

    /** The one number to use: the best match's (its [label] when said: "mobile"); an [ActionError] when none. */
    fun one(
        c: Context,
        who: String,
        label: String = "",
    ): Contact {
        val m = find(c, who)
        if (m.isEmpty()) throw ActionError("I can't find $who in your contacts")
        val top = m.filter { it.name == m[0].name }
        return top.firstOrNull { label.isNotBlank() && it.label.contains(label.lowercase()) } ?: top[0]
    }

    private fun Contact.json() = JSONObject().put("name", name).put("number", number).put("label", label)

    private val read =
        object : SystemAction(
            "notifications_read", "Read the unread notifications in the shade (messages first), optionally from one app or person.", Safety.READ,
            """{"app": {"type": "string", "description": "only this app (WhatsApp, Discord...)"}, "from": {"type": "string", "description": "only from this person or chat"}}""",
        ) {
            override fun run(
                c: Context,
                args: JSONObject,
            ): Done {
                val n = notifications(c)
                if (!n.available) throw ActionError("PowOS has no notification access - allow it in Settings")
                val app = args.optString("app")
                val from = args.optString("from")
                val items =
                    n.items().filter { !it.media && (app.isBlank() || SystemText.score(app, it.app) >= 0.8) && (from.isBlank() || SystemText.score(from, it.title) >= 0.6) }
                        .sortedByDescending { if (it.conversation) 1 else 0 }
                val rows = JSONArray()
                items.forEach { i ->
                    rows.put(JSONObject().put("key", i.key).put("app", i.app).put("from", i.title).put("text", i.text).put("time", i.time).put("can_reply", i.actions.any { it.input }))
                }
                return Done(SystemText.notificationsLine(items.map { Triple(it.title, it.app, it.text) }), JSONObject().put("items", rows))
            }
        }

    private val reply =
        object : SystemAction(
            "notifications_reply", "Reply to a message notification through its own reply field (WhatsApp, Discord, SMS...). Only an existing notification; a new message = message_send. Asks first.", Safety.CONFIRM,
            """{"to": {"type": "string", "description": "who or which chat"}, "app": {"type": "string"}, "text": {"type": "string"}, "key": {"type": "string", "description": "a notification key from notifications_read"}}""",
            listOf("text"),
        ) {
            override fun ask(
                c: Context,
                args: JSONObject,
            ): Ask {
                val n = notifications(c)
                if (!n.available) throw ActionError("PowOS has no notification access - allow it in Settings")
                val key = args.optString("key")
                val to = args.optString("to")
                val app = args.optString("app")
                val can = n.items().filter { i -> i.actions.any { it.input } && (app.isBlank() || SystemText.score(app, i.app) >= 0.8) }
                val hit =
                    (if (key.isNotBlank()) can.firstOrNull { it.key == key } else if (to.isNotBlank()) SystemText.best(to, can) { it.title }.firstOrNull() else can.firstOrNull())
                        ?: throw ActionError(if (to.isBlank()) "there's no message to reply to" else "there's no message from $to to reply to")
                val index = hit.actions.indexOfFirst { it.input }
                val text = args.optString("text").trim()
                return Ask("Reply to ${hit.title} on ${hit.app}: \"$text\"?", JSONObject().put("key", hit.key).put("index", index).put("text", text).put("to", hit.title).put("app", hit.app))
            }

            override fun run(
                c: Context,
                args: JSONObject,
            ): Done {
                // Only ever the resolved target the question named (ask's args): no key, no reply.
                val key = args.optString("key").ifBlank { throw ActionError("ask first: no message chosen") }
                try {
                    notifications(c).action(key, args.optInt("index", 0), args.optString("text"))
                } catch (e: IllegalStateException) {
                    throw ActionError(e.message.orEmpty())
                }
                return Done("Sent to ${args.optString("to")}.", JSONObject().put("app", args.optString("app")))
            }
        }

    private val lookup =
        object : SystemAction(
            "contacts_find", "Find a contact by spoken name (fuzzy): their numbers.", Safety.READ,
            """{"name": {"type": "string"}}""", listOf("name"),
        ) {
            override fun run(
                c: Context,
                args: JSONObject,
            ): Done {
                val m = find(c, args.optString("name")).take(6)
                val rows = JSONArray().apply { m.forEach { put(it.json()) } }
                val say = if (m.isEmpty()) "I can't find ${args.optString("name")} in your contacts." else m.distinctBy { it.name }.take(3).joinToString("; ") { "${it.name}, ${it.label} ${it.number}" } + "."
                return Done(say, JSONObject().put("matches", rows))
            }
        }

    private val call =
        object : SystemAction(
            "phone_call", "Call a contact (spoken name) or a number. Asks first.", Safety.CONFIRM,
            """{"to": {"type": "string", "description": "name or number"}, "label": {"type": "string", "description": "mobile, work, home"}}""", listOf("to"),
        ) {
            override fun ask(
                c: Context,
                args: JSONObject,
            ): Ask {
                val k = one(c, args.optString("to"), args.optString("label"))
                val who = if (k.name == k.number) k.number else "${k.name}, ${k.label}"
                return Ask("Call $who?", JSONObject().put("to", k.name).put("number", k.number))
            }

            override fun run(
                c: Context,
                args: JSONObject,
            ): Done {
                val number = args.optString("number").ifBlank { throw ActionError("ask first: no number chosen") }
                val uri = Uri.fromParts("tel", number, null)
                val direct = granted(c, Manifest.permission.CALL_PHONE)
                AppWindows.startActivity(c, Intent(if (direct) Intent.ACTION_CALL else Intent.ACTION_DIAL, uri))
                val who = args.optString("to", number)
                return Done(if (direct) "Calling $who." else "$who's number is in the dialer - tap call.", JSONObject().put("number", number).put("dialed", direct))
            }
        }

    private val sms =
        object : SystemAction(
            "sms_send", "Send a text message (SMS) to a contact or number. Asks first.", Safety.CONFIRM,
            """{"to": {"type": "string"}, "text": {"type": "string"}}""", listOf("to", "text"),
        ) {
            override fun ask(
                c: Context,
                args: JSONObject,
            ): Ask {
                val k = one(c, args.optString("to"), "mobile")
                val text = args.optString("text").trim()
                return Ask("Text ${k.name}: \"$text\"?", JSONObject().put("to", k.name).put("number", k.number).put("text", text))
            }

            override fun run(
                c: Context,
                args: JSONObject,
            ): Done {
                val number = args.optString("number").ifBlank { throw ActionError("ask first: no number chosen") }
                val text = args.optString("text")
                val who = args.optString("to", number)
                if (granted(c, Manifest.permission.SEND_SMS)) {
                    val sm = c.getSystemService(SmsManager::class.java)
                    sm.sendMultipartTextMessage(number, null, sm.divideMessage(text), null, null)
                    return Done("Sent to $who.", JSONObject().put("number", number).put("sent", true))
                }
                AppWindows.startActivity(c, Intent(Intent.ACTION_SENDTO, Uri.parse("smsto:" + Uri.encode(number))).putExtra("sms_body", text))
                return Done("Your text to $who is ready in Messages - tap send.", JSONObject().put("number", number).put("sent", false))
            }
        }

    /** [who]'s contact, or null when there's none / no contacts access (an app's own chat picker can still find them). */
    private fun maybe(
        c: Context,
        who: String,
    ): Contact? = try { one(c, who, "mobile") } catch (e: ActionError) { null }

    private val message =
        object : SystemAction(
            "message_send",
            "Start a new message to someone in WhatsApp, Telegram, Signal, Discord or SMS (\"message Tom on WhatsApp\"): the app opens with the text in the chat, the user taps send. Asks first.",
            Safety.CONFIRM,
            """{"app": {"type": "string", "description": "WhatsApp, Telegram, Signal, Discord, SMS"}, "to": {"type": "string", "description": "contact name or number"}, "text": {"type": "string"}}""",
            listOf("app", "to", "text"),
        ) {
            override fun ask(
                c: Context,
                args: JSONObject,
            ): Ask {
                val (shown, pkg) = SystemText.messageApp(args.optString("app")) ?: throw ActionError("I can't send messages with ${args.optString("app")}")
                if (pkg.isNotEmpty() && c.packageManager.getLaunchIntentForPackage(pkg) == null) throw ActionError("$shown isn't on this phone")
                val to = args.optString("to").trim()
                // SMS needs the number; WhatsApp/Signal open the chat by number when we have it; Telegram/Discord: the app's chat picker
                val k = if (pkg.isEmpty()) one(c, to, "mobile") else if (shown == "WhatsApp" || shown == "Signal") maybe(c, to) else null
                val text = args.optString("text").trim()
                val who = k?.name ?: to
                return Ask(
                    "Start a $shown message to $who: \"$text\"?",
                    JSONObject().put("app", shown).put("package", pkg).put("to", who).put("number", k?.number.orEmpty()).put("text", text),
                )
            }

            override fun run(
                c: Context,
                args: JSONObject,
            ): Done {
                val shown = args.optString("app").ifBlank { throw ActionError("ask first: no app chosen") }
                val pkg = args.optString("package")
                val number = args.optString("number")
                val text = args.optString("text")
                val who = args.optString("to")
                val intent =
                    when {
                        pkg.isEmpty() -> Intent(Intent.ACTION_SENDTO, Uri.parse("smsto:" + Uri.encode(number))).putExtra("sms_body", text)
                        number.isNotBlank() && shown == "WhatsApp" ->
                            Intent(Intent.ACTION_VIEW, Uri.parse("https://api.whatsapp.com/send?phone=" + number.filter { it.isDigit() } + "&text=" + Uri.encode(text))).setPackage(pkg)
                        number.isNotBlank() && shown == "Signal" -> Intent(Intent.ACTION_SENDTO, Uri.parse("smsto:" + Uri.encode(number))).putExtra("sms_body", text).setPackage(pkg)
                        else -> Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, text).setPackage(pkg)
                    }
                AppWindows.startActivity(c, intent)
                val chat = pkg.isEmpty() || number.isNotBlank()
                val say = if (chat) "Your $shown message to $who is ready - tap send." else "$shown is open with your message - pick $who's chat and send."
                return Done(say, JSONObject().put("app", shown).put("chat", chat))
            }
        }

    val list: List<SystemAction> = listOf(read, reply, lookup, call, sms, message)
}
