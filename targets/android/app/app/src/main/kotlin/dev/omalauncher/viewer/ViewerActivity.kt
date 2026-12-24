package dev.omalauncher.viewer

import android.annotation.SuppressLint
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.util.Log
import android.view.ViewGroup
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toArgb
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import dev.omalauncher.ui.Palette
import dev.omalauncher.ui.applySystemBars
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.InputStream

/**
 * Viewer: shows a file from any app ("Open with", the share sheet), from Files, or picked here - Markdown, PDF, Word,
 * Excel, CSV, code, pictures, video. Works without the Linux side, so on every phone. The page (assets/viewer) draws
 * it; it is served from an origin that exists only in this WebView, with no network until the user loads a document's
 * web images, and a document's own scripts never run.
 */
class ViewerActivity : ComponentActivity() {
    private lateinit var web: WebView

    /** The file as the page's background threads read it. */
    @Volatile private var file: ViewedFile? = null

    @Volatile private var images = false
    private var found: ((String) -> Unit)? = null
    private var lastQuery = ""

    private val picker =
        registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
            if (uri != null) {
                ViewerRecents.keep(this, uri)
                show(uri)
            }
        }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        applySystemBars(this, Palette.isLight)
        web = WebView(this)
        web.setBackgroundColor(Palette.background.toArgb())
        web.settings.apply {
            javaScriptEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            blockNetworkLoads = true
            builtInZoomControls = true
            displayZoomControls = false
        }
        web.webViewClient = Client()
        web.setFindListener { at, count, done -> if (done) found?.invoke(if (count == 0) "none" else "${at + 1}/$count") }
        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            WebViewCompat.addWebMessageListener(web, "powosViewer", setOf(ORIGIN)) { _, message, _, mainFrame, reply ->
                if (mainFrame) message.data?.let { command(JSONObject(it)) { text -> reply.postMessage(text) } }
            }
        }
        val frame = FrameLayout(this)
        frame.setBackgroundColor(Palette.background.toArgb())
        frame.addView(web, ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        ViewCompat.setOnApplyWindowInsetsListener(frame) { v, insets ->
            val i = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime())
            v.setPadding(i.left, i.top, i.right, i.bottom)
            WindowInsetsCompat.CONSUMED
        }
        setContentView(frame)
        onBackPressedDispatcher.addCallback(
            this,
            object : OnBackPressedCallback(true) {
                override fun handleOnBackPressed() = finish()
            },
        )
        show(uriOf(intent), intent.type)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        show(uriOf(intent), intent.type)
    }

    override fun onDestroy() {
        (web.parent as? ViewGroup)?.removeView(web)
        web.destroy()
        super.onDestroy()
    }

    @Suppress("DEPRECATION") // the typed getParcelableExtra is API 33
    private fun uriOf(i: Intent): Uri? = i.data ?: i.getParcelableExtra(Intent.EXTRA_STREAM)

    /** [type]: what the app that sent the file calls it. */
    private fun show(
        uri: Uri?,
        type: String? = null,
    ) {
        images = false
        web.settings.blockNetworkLoads = true
        file = uri?.let { ViewedFile.of(this, it, type) }
        title = file?.name ?: "Viewer"
        web.loadUrl("$ORIGIN/index.html")
    }

    private fun command(
        m: JSONObject,
        reply: (String) -> Unit,
    ) {
        when (m.optString("do")) {
            "open" -> picker.launch(arrayOf("*/*"))
            "recent" -> show(Uri.parse(m.getString("uri")))
            "share" -> hand(Intent.ACTION_SEND)
            "other" -> hand(Intent.ACTION_VIEW)
            "link" -> start(Intent(Intent.ACTION_VIEW, Uri.parse(m.getString("url"))))
            "images" -> {
                images = true
                web.settings.blockNetworkLoads = false
                web.reload()
            }
            "find" -> find(m.optString("q"), m.optInt("step", 1), reply)
        }
    }

    private fun find(
        q: String,
        step: Int,
        reply: (String) -> Unit,
    ) {
        found = reply
        when {
            q.isEmpty() -> {
                web.clearMatches()
                reply("")
            }
            q == lastQuery -> web.findNext(step > 0)
            else -> web.findAllAsync(q)
        }
        lastQuery = q
    }

    private fun hand(action: String) {
        val f = file ?: return
        val i = Intent(action).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        if (action == Intent.ACTION_SEND) i.setType(f.mime).putExtra(Intent.EXTRA_STREAM, f.uri) else i.setDataAndType(f.uri, f.mime)
        start(Intent.createChooser(i, f.name).putExtra(Intent.EXTRA_EXCLUDE_COMPONENTS, arrayOf(componentName)))
    }

    private fun start(i: Intent) {
        try {
            startActivity(i)
        } catch (e: ActivityNotFoundException) {
            Toast.makeText(this, "No app for this", Toast.LENGTH_SHORT).show()
        } catch (e: SecurityException) {
            Log.w(TAG, "can't hand on $i", e)
            Toast.makeText(this, "The app it came from doesn't allow that", Toast.LENGTH_SHORT).show()
        }
    }

    private fun info(): String {
        val f = file
        val recent = JSONArray()
        if (f == null) ViewerRecents.list(this).forEach { recent.put(JSONObject().put("name", it.name).put("uri", it.uri.toString())) }
        val colors =
            JSONObject()
                .put("bg", css(Palette.background))
                .put("fg", css(Palette.foreground))
                .put("soft", css(Palette.surface))
                .put("accent", css(Palette.accent))
        return JSONObject()
            .put("name", f?.name ?: "")
            .put("mime", f?.mime ?: "")
            .put("size", f?.size ?: -1L)
            .put("dark", !Palette.isLight)
            .put("images", images)
            .put("colors", colors)
            .put("recent", recent)
            .toString()
    }

    private fun css(c: Color): String = "#%06x%02x".format(c.toArgb() and 0xffffff, (c.alpha * 255).toInt())

    /** Answers the page's requests from the app's assets and the file; the origin has no server behind it. */
    private inner class Client : WebViewClient() {
        override fun shouldOverrideUrlLoading(
            view: WebView,
            request: WebResourceRequest,
        ) = request.url.toString() != "$ORIGIN/index.html" // nothing in a document moves the page

        override fun shouldInterceptRequest(
            view: WebView,
            request: WebResourceRequest,
        ): WebResourceResponse? {
            val url = request.url
            if ("${url.scheme}://${url.host}" != ORIGIN) return if (images && url.scheme == "https") null else gone()
            return try {
                served(url.path.orEmpty().trimStart('/'), request.requestHeaders)
            } catch (e: java.io.IOException) {
                Log.w(TAG, "$url: $e")
                gone()
            } catch (e: SecurityException) {
                Log.w(TAG, "$url: the access has ended", e)
                gone()
            }
        }
    }

    private fun served(
        path: String,
        headers: Map<String, String>,
    ) = when (path) {
        "file" -> file?.let { fileResponse(it, headers["Range"] ?: headers["range"]) } ?: gone()
        "info.json" -> answer("application/json", ByteArrayInputStream(info().toByteArray()))
        else -> answer(typeOf(path), assets.open("viewer/$path"))
    }

    /** Video seeks by asking for a part of the file. */
    private fun fileResponse(
        f: ViewedFile,
        range: String?,
    ): WebResourceResponse {
        val input = contentResolver.openInputStream(f.uri) ?: return gone()
        val from = range?.removePrefix("bytes=")?.substringBefore('-')?.toLongOrNull()
        if (from == null || f.size <= 0 || from >= f.size) return answer(f.mime, input)
        var left = from
        while (left > 0) {
            val n = input.skip(left)
            if (n <= 0) break
            left -= n
        }
        val headers = mapOf("Content-Range" to "bytes $from-${f.size - 1}/${f.size}", "Accept-Ranges" to "bytes", "Content-Length" to "${f.size - from}")
        return WebResourceResponse(f.mime, null, 206, "Partial Content", headers, input)
    }

    private fun answer(
        type: String,
        body: InputStream,
    ): WebResourceResponse {
        val images = if (images) "https:" else ""
        val csp =
            "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; " +
                "img-src 'self' data: blob: $images; font-src 'self' data: blob:; media-src 'self'; worker-src 'self'; form-action 'none'"
        return WebResourceResponse(type, if (type.startsWith("text/")) "utf-8" else null, 200, "OK", mapOf("Content-Security-Policy" to csp, "Cache-Control" to "no-store"), body)
    }

    private fun gone() = WebResourceResponse("text/plain", "utf-8", 404, "Not Found", emptyMap(), ByteArrayInputStream(ByteArray(0)))

    private fun typeOf(path: String) =
        when (path.substringAfterLast('.')) {
            "html" -> "text/html"
            "css" -> "text/css"
            "js", "mjs" -> "text/javascript"
            "wasm" -> "application/wasm"
            else -> "application/octet-stream"
        }

    companion object {
        private const val TAG = "viewer"
        private const val ORIGIN = "https://viewer.powos.invalid"

        /** Shows [uri] (this app's own FileProvider's, from Files). */
        fun open(
            context: Context,
            uri: Uri,
            mime: String?,
        ) = context.startActivity(
            Intent(Intent.ACTION_VIEW)
                .setClass(context, ViewerActivity::class.java)
                .setDataAndType(uri, mime)
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK),
        )
    }
}
