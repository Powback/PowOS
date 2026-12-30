package dev.omalauncher.shell

import android.content.Context
import android.provider.Settings
import dev.omalauncher.linux.RootedGuest
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.Executors

/**
 * "apps.network": how each Android app reaches the network (shell/ui/appnet.tsx; docs/APP-NETWORK.md). One JSON request
 * to PowOS's lib/apps/powos-appnet as root, one JSON answer. Without root there is nothing to ask: { root: false }.
 */
object AppNetwork {
    private const val TOOL = "/data/powos/powos-appnet.sh"

    /** Its own threads: a proxy's Test waits up to 20 s, which mustn't hold back a pick made meanwhile. */
    val io = Executors.newFixedThreadPool(2) { r -> Thread(r, "app-network").apply { isDaemon = true } }

    fun call(
        context: Context,
        request: JSONObject,
    ): JSONObject {
        if (!RootedGuest.enabled) return JSONObject().put("root", false).put("proxies", JSONArray())
        val answer = parse(if (request.optString("op") in OWN) own(request) else shared(request))
        // Android's Private DNS: unset or "opportunistic" uses it where the network's server has it, so only "off" is no.
        return answer.put("root", true).put("privateDns", Settings.Global.getString(context.contentResolver, "private_dns_mode") != "off")
    }

    /**
     * A su of its own for a saved proxy (its password goes over stdin: never a command line, nor the shared shell's
     * input) and for Test (it runs for seconds).
     */
    private val OWN = setOf("save", "test")

    private fun own(request: JSONObject): String {
        val p = ProcessBuilder("su", "-c", "sh $TOOL call").redirectErrorStream(true).start()
        p.outputStream.use { it.write(request.toString().toByteArray()) }
        return p.inputStream.bufferedReader().use { it.readText() }.also { p.waitFor() }
    }

    private fun shared(request: JSONObject): String =
        andro.marchy.RootShell.run("printf %s ${dev.omalauncher.linux.shellQuote(request.toString())} | sh $TOOL call", null, 20_000).output

    /** The answer's line; anything else is what went wrong (the tool isn't on the phone yet, no root). */
    fun parse(output: String): JSONObject =
        output.lines().lastOrNull { it.startsWith("{") }?.let { runCatching { JSONObject(it) }.getOrNull() }
            ?: JSONObject().put("error", "PowOS's network tool didn't answer. ${output.trim().take(160)}".trim()).put("proxies", JSONArray())
}
