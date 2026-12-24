package dev.omalauncher.viewer

import android.content.Context
import android.content.Intent
import android.database.Cursor
import android.net.Uri
import android.provider.OpenableColumns
import android.util.Log
import android.webkit.MimeTypeMap
import org.json.JSONArray
import org.json.JSONObject

/** The file on show. Its name is what says what it is: apps hand .md over as octet-stream or text/plain. */
internal class ViewedFile(
    val uri: Uri,
    val name: String,
    val mime: String,
    val size: Long,
) {
    companion object {
        fun of(
            context: Context,
            uri: Uri,
            given: String?,
        ): ViewedFile {
            val (name, size) = if (uri.scheme == "content") nameAndSize(context, uri) else null to -1L
            val shown = name ?: uri.lastPathSegment?.substringAfterLast('/') ?: "file"
            return ViewedFile(uri, shown, mimeFor(shown, typeByUri(context, uri), given), size)
        }

        private fun nameAndSize(
            context: Context,
            uri: Uri,
        ): Pair<String?, Long> =
            try {
                context.contentResolver
                    .query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)
                    ?.use { if (it.moveToFirst()) row(it) else null }
            } catch (e: RuntimeException) { // whatever the other app's provider throws
                Log.w("viewer", "$uri: no name", e)
                null
            } ?: (null to -1L)

        private fun row(c: Cursor): Pair<String?, Long> = c.getString(0) to (if (c.isNull(1)) -1L else c.getLong(1))

        private fun typeByUri(
            context: Context,
            uri: Uri,
        ) = runCatching { context.contentResolver.getType(uri) }.getOrNull()

        /** The first type that says something: the provider's, the caller's, the name's. */
        fun mimeFor(
            name: String,
            provider: String?,
            given: String?,
        ): String =
            listOf(provider, given).firstOrNull { it != null && '*' !in it && it != "application/octet-stream" }
                ?: MimeTypeMap.getSingleton().getMimeTypeFromExtension(name.substringAfterLast('.', "").lowercase())
                ?: "application/octet-stream"
    }
}

/** The files picked in Viewer, newest first; files other apps sent aren't kept (their access ends with the visit). */
internal object ViewerRecents {
    class Recent(
        val uri: Uri,
        val name: String,
    )

    private const val MAX = 12

    private fun prefs(c: Context) = c.getSharedPreferences("viewer", Context.MODE_PRIVATE)

    fun list(c: Context): List<Recent> {
        val a = JSONArray(prefs(c).getString("recent", "[]"))
        return (0 until a.length()).map { a.getJSONObject(it) }.map { Recent(Uri.parse(it.getString("uri")), it.getString("name")) }
    }

    fun keep(
        c: Context,
        uri: Uri,
    ) {
        try {
            c.contentResolver.takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
        } catch (e: SecurityException) {
            Log.i("viewer", "$uri: access isn't lasting, not in recents ($e)")
            return
        }
        val all = listOf(Recent(uri, ViewedFile.of(c, uri, null).name)) + list(c).filter { it.uri != uri }
        all.drop(MAX).forEach { old -> runCatching { c.contentResolver.releasePersistableUriPermission(old.uri, Intent.FLAG_GRANT_READ_URI_PERMISSION) } }
        val a = JSONArray()
        all.take(MAX).forEach { a.put(JSONObject().put("uri", it.uri.toString()).put("name", it.name)) }
        prefs(c).edit().putString("recent", a.toString()).apply()
    }
}
