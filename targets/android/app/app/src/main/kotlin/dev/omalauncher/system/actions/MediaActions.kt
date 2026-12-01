package dev.omalauncher.system.actions

import android.app.SearchManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.media.MediaMetadata
import android.media.session.MediaController
import android.media.session.MediaSessionManager
import android.media.session.PlaybackState
import android.net.Uri
import android.provider.MediaStore
import dev.omalauncher.system.AppWindows
import dev.omalauncher.widgets.runtime.Media
import dev.omalauncher.widgets.runtime.MediaListener
import org.json.JSONObject

/**
 * Media (docs/VOICE.md): what's playing and play/pause/skip on the phone's media sessions (through PowOS's notification
 * listener, as the control center's media card), and "play X on Spotify / YouTube" with the media search intent.
 */
object MediaActions {
    private fun sessions(c: Context): List<MediaController> {
        val m = Media(c)
        if (!m.granted) throw ActionError("PowOS has no notification access, which media control needs - allow it in Settings")
        return c.getSystemService(MediaSessionManager::class.java).getActiveSessions(ComponentName(c, MediaListener::class.java))
    }

    private fun playing(s: MediaController) =
        s.playbackState?.state.let { it == PlaybackState.STATE_PLAYING || it == PlaybackState.STATE_BUFFERING }

    private fun label(
        c: Context,
        pkg: String,
    ) = runCatching { c.packageManager.getApplicationLabel(c.packageManager.getApplicationInfo(pkg, 0)).toString() }.getOrDefault(pkg)

    private val now =
        object : SystemAction("media_now", "What's playing: title, artist, app, playing or paused.", Safety.READ) {
            override fun run(
                c: Context,
                args: JSONObject,
            ): Done {
                val all = sessions(c)
                val s = all.firstOrNull(::playing) ?: all.firstOrNull { it.metadata != null }
                val md = s?.metadata
                val title = md?.getString(MediaMetadata.METADATA_KEY_TITLE).orEmpty()
                val artist = (md?.getString(MediaMetadata.METADATA_KEY_ARTIST) ?: md?.getString(MediaMetadata.METADATA_KEY_ALBUM_ARTIST)).orEmpty()
                val app = s?.let { label(c, it.packageName) }.orEmpty()
                val on = s?.let(::playing) == true
                val data = JSONObject().put("title", title).put("artist", artist).put("album", md?.getString(MediaMetadata.METADATA_KEY_ALBUM).orEmpty())
                    .put("app", app).put("package", s?.packageName.orEmpty()).put("playing", on)
                return Done(SystemText.playingLine(title, artist, app, on), data)
            }
        }

    private val control =
        object : SystemAction(
            "media_control", "Play (resume), pause, skip to the next or previous track on what's playing (or one app's player).", Safety.WRITE,
            """{"command": {"type": "string", "enum": ["play", "pause", "toggle", "next", "previous"], "description": "resume/continue = play, skip = next"}, "app": {"type": "string"}}""", listOf("command"),
        ) {
            override fun run(
                c: Context,
                args: JSONObject,
            ): Done {
                val cmd = SystemText.mediaCommand(args.optString("command")) ?: throw ActionError("I can't ${args.optString("command")} music")
                val all = sessions(c)
                if (all.isEmpty()) throw ActionError("Nothing is playing.")
                val pkg = SystemText.mediaApp(args.optString("app"))
                if (pkg != null && all.none { it.packageName == pkg }) throw ActionError("${args.optString("app")} isn't playing anything")
                Media(c).control(cmd, pkg)
                val say = mapOf("play" to "Playing.", "pause" to "Paused.", "toggle" to "Done.", "next" to "Next track.", "previous" to "Previous track.")[cmd]!!
                return Done(say, JSONObject().put("command", cmd), SystemText.mediaUndo(cmd)?.let { "media_control" to JSONObject().put("command", it).put("app", args.optString("app")) })
            }
        }

    private val play =
        object : SystemAction(
            "media_play", "Play a song, artist, album, playlist or podcast by name, in an app (Spotify, YouTube, YouTube Music...) or the default player.", Safety.WRITE,
            """{"query": {"type": "string"}, "app": {"type": "string"}}""", listOf("query"),
        ) {
            override fun run(
                c: Context,
                args: JSONObject,
            ): Done {
                val q = args.optString("query").trim()
                val pkg = SystemText.mediaApp(args.optString("app"))
                if (pkg != null && c.packageManager.getLaunchIntentForPackage(pkg) == null) throw ActionError("${args.optString("app")} isn't installed")
                val app = pkg?.let { label(c, it) } ?: "your player"
                if (pkg == "com.google.android.youtube") {
                    AppWindows.startActivity(c, Intent(Intent.ACTION_VIEW, Uri.parse(SystemText.youtubeSearch(q))).setPackage(pkg))
                    return Done("Searching YouTube for $q.", JSONObject().put("package", pkg))
                }
                val i = Intent(MediaStore.INTENT_ACTION_MEDIA_PLAY_FROM_SEARCH).putExtra(SearchManager.QUERY, q).putExtra(MediaStore.EXTRA_MEDIA_FOCUS, "vnd.android.cursor.item/*")
                pkg?.let(i::setPackage)
                if (i.resolveActivity(c.packageManager) == null) throw ActionError("$app can't play by name")
                AppWindows.startActivity(c, i)
                return Done("Playing $q on $app.", JSONObject().put("package", pkg.orEmpty()), "media_control" to JSONObject().put("command", "pause"))
            }
        }

    val list: List<SystemAction> = listOf(now, control, play)
}
