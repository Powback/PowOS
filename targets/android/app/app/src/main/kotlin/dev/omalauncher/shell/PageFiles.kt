package dev.omalauncher.shell

import android.app.Activity
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.MediaStore
import android.util.Base64
import android.util.Log
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import java.io.File

/**
 * Files in and out of the shell's page for PowOS apps (a quick video editor's "pick videos" and "save to gallery"):
 * an `<input type="file">` opens Android's own picker ([choose], the answer through ShellActivity.onActivityResult to
 * [answered]), and a finished video goes into the gallery (Movies/PowOS) in chunks ([save]: base64 over the bridge,
 * appended to a cache file, published to MediaStore on the last one).
 */
object PageFiles {
    private const val TAG = "PageFiles"
    const val REQUEST = 47

    private var pending: ValueCallback<Array<Uri>>? = null

    /** The page asked for files: Android's picker over home ([activity] null: a host with no screen of its own, refused). */
    fun choose(
        activity: Activity?,
        callback: ValueCallback<Array<Uri>>,
        params: WebChromeClient.FileChooserParams,
    ): Boolean {
        // false: the callback isn't ours (WebView cancels the input itself).
        if (activity == null) return false
        pending?.onReceiveValue(null)
        pending = callback
        val intent = mediaPicker(params) ?: params.createIntent().putExtra(Intent.EXTRA_ALLOW_MULTIPLE, multiple(params))
        @Suppress("DEPRECATION")
        return runCatching { activity.startActivityForResult(intent, REQUEST) }.onFailure {
            Log.w(TAG, "no file picker: ${it.message}")
            pending = null
        }.isSuccess
    }

    private fun multiple(params: WebChromeClient.FileChooserParams) = params.mode == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE

    /**
     * An input that takes only photos/videos (an accept of video or image types only): the system photo picker. GET_CONTENT went to the
     * Files app on the OnePlus (DocumentsUI, priority 120 over the photo picker): its Recent/cloud entries are documents
     * that may never load as a video (12-05, PowCut: "picked one -> processing -> nothing"). The photo picker answers
     * local media URIs readable at once, and is the one the emulator used. Null: any other accept (Files, as before).
     */
    private fun mediaPicker(params: WebChromeClient.FileChooserParams): Intent? {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return null
        val types = params.acceptTypes.flatMap { it.split(',') }.map { it.trim().lowercase() }.filter { it.isNotEmpty() }
        if (types.isEmpty() || !types.all { it.startsWith("image/") || it.startsWith("video/") }) return null
        val intent = Intent(MediaStore.ACTION_PICK_IMAGES)
        if (types.all { it.startsWith("video/") }) intent.type = "video/*" else if (types.all { it.startsWith("image/") }) intent.type = "image/*"
        if (multiple(params)) intent.putExtra(MediaStore.EXTRA_PICK_IMAGES_MAX, MediaStore.getPickImagesMaxLimit())
        return intent
    }

    /** The picker answered: one file ([Intent.getData]) or several ([Intent.getClipData]); cancelled: none. */
    fun answered(
        resultCode: Int,
        data: Intent?,
    ) {
        val callback = pending ?: return
        pending = null
        if (resultCode != Activity.RESULT_OK || data == null) return callback.onReceiveValue(null)
        val clip = data.clipData
        val uris = if (clip != null) Array(clip.itemCount) { clip.getItemAt(it).uri } else listOfNotNull(data.data).toTypedArray()
        callback.onReceiveValue(uris)
    }

    private fun part(
        context: Context,
        id: String,
    ): File {
        require(id.matches(Regex("[A-Za-z0-9_-]{1,64}"))) { "bad save id" }
        return File(context.cacheDir, "page-save/$id.part").also { it.parentFile?.mkdirs() }
    }

    /**
     * One chunk of a video the page saves ("gallery.save": {id, data: base64, first, name: on the last one only,
     * mime}); the last one publishes it to the gallery and answers its content URI.
     */
    fun save(
        context: Context,
        part: org.json.JSONObject,
    ): String? {
        val file = part(context, part.getString("id"))
        if (part.optBoolean("first")) file.delete()
        file.appendBytes(Base64.decode(part.getString("data"), Base64.DEFAULT))
        val name = part.optString("name").takeIf { !part.isNull("name") && it.isNotEmpty() } ?: return null
        return try {
            publish(context, file, name, part.optString("mime", "video/mp4")).toString()
        } finally {
            file.delete()
        }
    }

    private fun publish(
        context: Context,
        file: File,
        name: String,
        mime: String,
    ): Uri {
        val resolver = context.contentResolver
        val values =
            ContentValues().apply {
                put(MediaStore.Video.Media.DISPLAY_NAME, name.replace(Regex("[/\\\\]"), "_"))
                put(MediaStore.Video.Media.MIME_TYPE, mime)
                put(MediaStore.Video.Media.RELATIVE_PATH, "Movies/PowOS/")
                put(MediaStore.Video.Media.IS_PENDING, 1)
            }
        val uri = resolver.insert(MediaStore.Video.Media.EXTERNAL_CONTENT_URI, values) ?: error("no MediaStore entry")
        resolver.openOutputStream(uri)?.use { out -> file.inputStream().use { it.copyTo(out) } } ?: error("can't write $uri")
        resolver.update(uri, ContentValues().apply { put(MediaStore.Video.Media.IS_PENDING, 0) }, null, null)
        return uri
    }
}
