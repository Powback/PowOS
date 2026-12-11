package dev.omalauncher.ui

import android.content.Context
import android.content.pm.LauncherActivityInfo
import android.content.pm.LauncherApps
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.drawable.AdaptiveIconDrawable
import android.graphics.drawable.Drawable
import android.os.Build
import android.os.Process
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

/**
 * Settings > style > icons > "send icon diagnostics": every launcher app's icon exactly as Android hands it over, so
 * icon fixes are modelled on the real drawables, not on screenshots (the S25, 12-11: three rounds from screenshots
 * still left a plate + ring on Spotify, Settings, X, Phone, Terminal). Per app, in a zip:
 *   <app>/raw.png          info.getIcon(0) drawn whole at 108 dp (the system's own mask, for an adaptive icon)
 *   <app>/background.png, foreground.png, monochrome.png   an adaptive icon's layers, each at its full 108 dp bounds, unmasked
 *   <app>/baked.png        what PowOS bakes ([drawShapedIcon]) at the drawer's size, with its decision in the JSON
 *   <app>/shown.png        the bitmap the catalog holds for it now (badge included), when loaded
 * and icons.json: package, activity, label, profile, drawable classes, intrinsic sizes and the [drawShapedIcon] trace
 * (path, tile boxes, why it bailed). Then it is POSTed to [UPLOAD_URL]. Read only: nothing here changes how icons draw.
 */
object IconDiagnostics {
    private const val TAG = "IconDiagnostics"

    // HACK: a temporary multipart upload server on the Mac (field "f"), because the S25 has no adb and PowOS has no
    // channel that carries a file from the phone to the owner's machines. Real fix: a PowOS diagnostics upload
    // endpoint (PowStation realm, device-authenticated), then this posts there.
    const val UPLOAD_URL = "http://192.168.50.99:8765/"

    /** Renders, zips and uploads; the line the page shows ("Sent 87 icons (3.1 MB)"). Off the main thread. */
    fun run(
        context: Context,
        iconPx: Int,
        shown: Shown,
    ): String {
        val zipFile = File(context.cacheDir, "icon-diagnostics.zip")
        val count = ZipOutputStream(zipFile.outputStream().buffered()).use { writeAll(context, iconPx, shown, it) }
        val name = "powos-icons-${Build.MODEL.replace(Regex("[^A-Za-z0-9-]"), "_")}-${System.currentTimeMillis()}.zip"
        val mb = String.format("%.1f MB", zipFile.length() / 1e6)
        val status = try {
            upload(zipFile, name)
        } finally {
            zipFile.delete()
        }
        check(status in 200..299) { "upload to $UPLOAD_URL answered $status" }
        Log.i(TAG, "sent $count icons ($mb) as $name")
        return "Sent $count icons ($mb)"
    }

    /** The bitmap the catalog shows for an app (package, activity, profile serial), when it has one loaded. */
    fun interface Shown {
        fun of(
            packageName: String,
            activity: String,
            profile: Long?,
        ): Bitmap?
    }

    /** Every launcher app of every profile the launcher sees into [zip], then icons.json; how many rendered. */
    private fun writeAll(
        context: Context,
        iconPx: Int,
        shown: Shown,
        zip: ZipOutputStream,
    ): Int {
        val la = context.getSystemService(LauncherApps::class.java)
        val um = context.getSystemService(android.os.UserManager::class.java)
        val me = Process.myUserHandle()
        val density = context.resources.displayMetrics.density
        val px = Px(zip, (108 * density).toInt(), iconPx, shown)
        val apps = JSONArray()
        val profiles = listOf(me) + runCatching { la.profiles }.getOrDefault(emptyList()).filter { it != me }
        for (user in profiles) {
            val profile = if (user == me) null else um.getSerialNumberForUser(user)
            val infos = runCatching { la.getActivityList(null, user) }.getOrDefault(emptyList()).filter { it.componentName.packageName != context.packageName }
            for (info in infos) apps.put(entry(px, info, profile))
        }
        val meta = JSONObject()
            .put("device", "${Build.MANUFACTURER} ${Build.MODEL} (${Build.DEVICE})").put("sdk", Build.VERSION.SDK_INT)
            .put("density", density).put("layerPx", px.layer).put("iconPx", iconPx).put("at", System.currentTimeMillis())
            .put("apps", apps)
        zip.putNextEntry(ZipEntry("icons.json"))
        zip.write(meta.toString(1).toByteArray())
        zip.closeEntry()
        return (0 until apps.length()).count { !apps.getJSONObject(it).has("error") }
    }

    /** Where one run writes, and its sizes: an adaptive layer's full 108 dp, the drawer icon PowOS bakes. */
    private class Px(val zip: ZipOutputStream, val layer: Int, val icon: Int, val shown: Shown) {
        /** The app folders used so far (two activities of a package with one short name stay apart). */
        val seen = HashSet<String>()
    }

    /** One app's PNGs into [zip] under its own folder; its JSON record (an "error" when its icon failed). */
    private fun entry(
        px: Px,
        info: LauncherActivityInfo,
        profile: Long?,
    ): JSONObject {
        val zip = px.zip
        val cn = info.componentName
        var dir = (cn.packageName + "_" + cn.className.substringAfterLast('.') + (profile?.let { "_p$it" } ?: "")).replace(Regex("[^A-Za-z0-9._-]"), "_")
        while (!px.seen.add(dir)) dir += "_"
        val o = JSONObject().put("dir", dir).put("package", cn.packageName).put("activity", cn.className)
            .put("label", info.label?.toString()).put("profile", profile ?: JSONObject.NULL)
        runCatching {
            val d = info.getIcon(0)
            o.put("drawableClass", d.javaClass.name).put("intrinsic", size(d)).put("adaptive", d is AdaptiveIconDrawable)
            png(zip, "$dir/raw.png", draw(d, px.layer))
            (d as? AdaptiveIconDrawable)?.let { o.put("layers", layers(zip, it, dir, px.layer)) }
            val trace = JSONObject().put("size", px.icon)
            val baked = Bitmap.createBitmap(px.icon, px.icon, Bitmap.Config.ARGB_8888)
            drawShapedIcon(d, Canvas(baked), px.icon, trace)
            o.put("baked", trace)
            png(zip, "$dir/baked.png", baked)
            runCatching { px.shown.of(cn.packageName, cn.className, profile) }.getOrNull()?.let { png(zip, "$dir/shown.png", it, recycle = false) }
        }.onFailure { o.put("error", it.toString()) }
        return o
    }

    /** An adaptive icon's background, foreground and monochrome layers, each whole at [px] (unmasked) into [zip]. */
    private fun layers(
        zip: ZipOutputStream,
        adaptive: AdaptiveIconDrawable,
        dir: String,
        px: Int,
    ): JSONObject {
        val out = JSONObject()
        val mono = if (Build.VERSION.SDK_INT >= 33) adaptive.monochrome else null
        for ((name, layer) in listOf("background" to adaptive.background, "foreground" to adaptive.foreground, "monochrome" to mono)) {
            if (layer == null) {
                out.put(name, JSONObject.NULL)
                continue
            }
            out.put(name, JSONObject().put("class", layer.javaClass.name).put("intrinsic", size(layer)).put("opacity", layer.opacity))
            png(zip, "$dir/$name.png", draw(layer, px))
        }
        return out
    }

    private fun size(d: Drawable) = JSONObject().put("w", d.intrinsicWidth).put("h", d.intrinsicHeight)

    /** [d] drawn whole on a clear [px] square (an adaptive layer: its full 108 dp, nothing masked). */
    private fun draw(
        d: Drawable,
        px: Int,
    ): Bitmap {
        val bmp = Bitmap.createBitmap(px, px, Bitmap.Config.ARGB_8888)
        d.setBounds(0, 0, px, px)
        d.draw(Canvas(bmp))
        return bmp
    }

    private fun png(
        zip: ZipOutputStream,
        name: String,
        bmp: Bitmap,
        recycle: Boolean = true,
    ) {
        val out = ByteArrayOutputStream()
        bmp.compress(Bitmap.CompressFormat.PNG, 100, out)
        if (recycle) bmp.recycle()
        zip.putNextEntry(ZipEntry(name))
        zip.write(out.toByteArray())
        zip.closeEntry()
    }

    /** [file] POSTed as multipart/form-data, field "f", named [name]; the HTTP status. */
    private fun upload(
        file: File,
        name: String,
    ): Int {
        val boundary = "powos" + System.nanoTime()
        val conn = URL(UPLOAD_URL).openConnection() as HttpURLConnection
        try {
            conn.requestMethod = "POST"
            conn.doOutput = true
            conn.connectTimeout = 10_000
            conn.readTimeout = 60_000
            conn.setRequestProperty("Content-Type", "multipart/form-data; boundary=$boundary")
            val head = "--$boundary\r\nContent-Disposition: form-data; name=\"f\"; filename=\"$name\"\r\nContent-Type: application/zip\r\n\r\n".toByteArray()
            val tail = "\r\n--$boundary--\r\n".toByteArray()
            conn.setFixedLengthStreamingMode(head.size + file.length() + tail.size)
            conn.outputStream.use { os ->
                os.write(head)
                file.inputStream().use { it.copyTo(os) }
                os.write(tail)
            }
            return conn.responseCode
        } finally {
            conn.disconnect()
        }
    }
}
