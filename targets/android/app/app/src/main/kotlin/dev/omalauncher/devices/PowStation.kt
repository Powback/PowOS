package dev.omalauncher.devices

import android.content.Context
import android.provider.Settings
import android.util.Log
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import dev.omalauncher.ClaudeSignIn
import dev.omalauncher.linux.Guest
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.Inet4Address
import java.net.NetworkInterface
import java.net.URL

/**
 * "Join your PowStation" - the first-run setup step and Settings' PowStation tile (shell/ui/joinscreen.tsx; the user,
 * 11-09: "proper device management and onboarding so I can use all of my devices", "we just need to give it a tenant
 * URL"). Two ways after the image installs: use PowOS on its own, or join the owner's hub.
 *
 * Joining is the realm's device flow (PowStation enroll/powos-enroll.py, RFC 8628's shape, LAN/VPN only):
 *  1. the address: `powstation.pow` (the hub's name on every PowOS LAN/VPN, "Your PowStation"), prefilled when its
 *     GET /v1/realm answers here, editable;
 *  2. POST /v1/device/code with this phone's identity (its device agent's id, DeviceAgentHost) -> the code, shown big
 *     with this phone's name, to approve on any enrolled device (the Devices app's "New device wants to join" card).
 *     No password on the phone;
 *  3. POST /v1/device/token every interval until approved -> {device_token, endpoints, ai?, owner}: kept 0600 in
 *     files/devices/enrollment.json, the owner bundle written as the owner config (files/run/owner.conf, the format
 *     lib/devices/powos-deviced owner_apply writes, [OwnerConfig]), and handed to PowOS's Linux when it's there
 *     (`powos devices adopt -`: its owner config, units.d record and, with the Claude subscription the approver picked,
 *     its AI endpoint = the hub's claude-auth - no Claude login on the phone).
 *  4. Leave: the realm revokes this phone's tokens (/v1/devices/self/unenroll), the files go, standalone again.
 *
 * The page sees no token: [json] is the state only.
 */
object PowStation {
    private const val TAG = "powstation"

    /** The hub's name on any PowOS LAN/VPN (Pi-hole record from its Traefik route; .pow is LAN/VPN-only fleet-wide). */
    const val DEFAULT_ADDRESS = "powstation.pow"

    /** "choose" (never decided), "standalone", "finding", "ready" (the address field), "asking", "code", "joined", "leaving". */
    var phase by mutableStateOf("")
        private set
    var address by mutableStateOf(DEFAULT_ADDRESS)
        private set

    /** The hub answered at [address] (GET /v1/realm): the field is prefilled with it. */
    var found by mutableStateOf(false)
        private set
    var hub by mutableStateOf("")
        private set
    var owner by mutableStateOf("")
        private set
    var code by mutableStateOf("")
        private set
    var tenant by mutableStateOf("")
        private set
    var error by mutableStateOf("")
        private set

    /**
     * The Pow account sign-in / AI fix (docs/DEVICES.md "Sign in to your Pow account"): "" none, "signing" (PowAuth open
     * in the browser), "checking" (the realm is asked), "done", "asked" (an approver was asked for Claude), "error".
     */
    var signin by mutableStateOf("")
        private set
    var signinNote by mutableStateOf("")
        private set

    /** The waiting join's device code (step 2), for the owner's sign-in to approve; "" when none is waiting. */
    @Volatile private var deviceCode = ""

    /** What PowOS's Linux said when it took the enrollment ("" = not handed over: no image yet, or not joined). */
    var linux by mutableStateOf("")
        private set

    private var app: Context? = null

    @Volatile private var run = 0

    fun json(c: Context): JSONObject {
        load(c)
        return JSONObject()
            .put("phase", phase)
            .put("address", address)
            .put("found", found)
            .put("hub", hub.ifBlank { "Your PowStation" })
            .put("owner", owner)
            .put("code", code)
            .put("name", deviceName(c))
            .put("tenant", tenant)
            .put("error", error)
            .put("linux", linux)
            .put("signin", signin)
            .put("signinNote", signinNote)
            // PowOS AI's state as ClaudeSignIn last read it ("" not read yet): the joined card offers the fix when not ok.
            .put("ai", ClaudeSignIn.status.optString("state"))
    }

    /** The saved choice, read once: joined (the enrollment file), standalone, or not decided yet. */
    private fun load(c: Context) {
        if (app != null) return
        app = c.applicationContext
        val e = enrollment(c)
        when {
            e != null -> joined(e)
            choiceFile(c).exists() -> phase = "standalone"
            else -> phase = "choose"
        }
    }

    fun act(
        c: Context,
        action: String,
        arg: String,
    ) {
        load(c)
        when (action) {
            "standalone" -> {
                cancelRun()
                runCatching { choiceFile(c).apply { parentFile?.mkdirs() }.writeText("standalone\n") }
                set("standalone")
            }
            "start", "find" -> find(c)
            "address" -> address = arg.trim()
            "ask" -> ask(c, arg.ifBlank { address })
            "cancel" -> {
                cancelRun()
                set(if (choiceFile(c).exists()) "standalone" else "choose")
            }
            "leave" -> leave(c)
            else -> account(c, action)
        }
    }

    private fun set(
        p: String,
        why: String = "",
    ) {
        phase = p
        error = why
    }

    private fun cancelRun() {
        run++
    }

    /** The address field, prefilled with the hub when it answers on this network. */
    private fun find(c: Context) {
        val mine = ++run
        set("finding")
        Thread({
            val info = realmInfo(urlOf(DEFAULT_ADDRESS))
            if (mine != run) return@Thread
            found = info != null
            if (info != null) {
                address = DEFAULT_ADDRESS
                hub = info.optString("hub")
                owner = info.optString("owner")
            }
            set("ready")
        }, "powstation-find").start()
    }

    private fun ask(
        c: Context,
        typed: String,
    ) {
        val realm = urlOf(typed)
        if (realm.isEmpty()) return set("ready", "type the address of your PowStation, like powstation.pow")
        address = typed.trim()
        val mine = ++run
        set("asking")
        Thread({
            runCatching { flow(c, realm, mine) }.onFailure {
                if (mine == run) set("ready", it.message ?: "couldn't reach $address")
            }
        }, "powstation-join").start()
    }

    /** Steps 2-3 (the class comment): the code, then poll until the realm answers once. */
    private fun flow(
        c: Context,
        realm: String,
        mine: Int,
    ) {
        realmInfo(realm)?.let {
            hub = it.optString("hub")
            owner = it.optString("owner")
        }
        val (st, r) = post("$realm/v1/device/code", request(c))
        if (st != 200) throw IllegalStateException(refusal(r, "$address didn't take the request ($st)"))
        if (mine != run) return
        code = r.optString("user_code")
        deviceCode = r.optString("device_code")
        set("code")
        poll(c, realm, r, mine)
    }

    /** Step 3: the token, every interval, until the realm answers once (or refuses, or the code runs out). */
    private fun poll(
        c: Context,
        realm: String,
        r: JSONObject,
        mine: Int,
    ) {
        interval = r.optInt("interval", 5).coerceAtLeast(1)
        val deadline = System.currentTimeMillis() + r.optInt("expires_in", 600) * 1000L
        val dc = JSONObject().put("device_code", r.optString("device_code"))
        while (System.currentTimeMillis() < deadline && mine == run) {
            Thread.sleep(interval * 1000L)
            if (!pollOnce(c, realm, dc, mine)) return
        }
        if (mine == run) set("ready", "nobody approved it in time - ask again")
    }

    /** One poll: true = keep waiting ([interval] grows on slow_down); false = done (joined, refused or cancelled). */
    private fun pollOnce(
        c: Context,
        realm: String,
        dc: JSONObject,
        mine: Int,
    ): Boolean {
        val (st, t) = runCatching { post("$realm/v1/device/token", dc) }.getOrElse { 0 to JSONObject() }
        val err = t.optString("error")
        when {
            mine != run -> return false
            st == 200 -> took(c, realm, t).let { return false }
            err == "slow_down" -> interval += 5
            err !in WAITING -> set("ready", why(err, t)).let { return false }
        }
        return true
    }

    /** Seconds between polls: the realm's interval, longer after each slow_down. */
    @Volatile private var interval = 5

    private val WAITING = setOf("authorization_pending", "slow_down", "")

    private fun why(
        err: String,
        t: JSONObject,
    ) = if (err == "access_denied") "not approved - ask again to try once more" else refusal(t, "the code ran out - ask again")

    /** The Pow account actions (sign in, ask an approver for Claude). */
    private fun account(
        c: Context,
        action: String,
    ) = when (action) {
        "signin" -> signIn(c)
        "askai" -> askAi(c)
        else -> throw IllegalArgumentException("no such action: join.$action")
    }

    /**
     * "Sign in with your Pow account": PowAuth in the browser ([PowAccount]), then the realm. Waiting to join: that
     * sign-in approves this phone (POST /v1/device/signin; the poll picks it up). Joined: its AI token moves to the
     * owner's subscription (POST /v1/device/ai) - the recovery for a phone whose AI doesn't work. No password in PowOS.
     */
    private fun signIn(c: Context) {
        val app = c.applicationContext
        val e = enrollment(c)
        val realm = e?.optString("realm") ?: urlOf(address)
        val dc = deviceCode
        if (e == null && (phase != "code" || dc.isEmpty())) return set(phase, "ask to join first, then sign in")
        signin = "signing"
        signinNote = ""
        Thread({
            runCatching {
                val info = realmInfo(realm)?.optJSONObject("signin") ?: error("${hostOf(realm)} has no Pow account sign-in")
                val token = PowAccount.signIn(app, info)
                signin = "checking"
                if (e == null) {
                    val (st, r) = post("$realm/v1/device/signin", JSONObject().put("device_code", dc).put("access_token", token))
                    check(st == 200) { refusal(r, "the hub answered $st") }
                    signinNote = "signed in - joining…"
                } else {
                    val (st, r) = post("$realm/v1/device/ai", JSONObject().put("access_token", token), e.optString("device_token"))
                    check(st == 200) { refusal(r, "the hub answered $st") }
                    tookAi(app, e, r)
                }
                signin = "done"
            }.onFailure {
                signin = "error"
                signinNote = it.message ?: "the sign-in didn't finish"
                Log.i(TAG, "signin failed: ${it.javaClass.simpleName}")
            }
        }, "powstation-signin").start()
    }

    /** "Ask an approver" for Claude: the realm tells the owner (Devices card + notification); waits for the answer. */
    private fun askAi(c: Context) {
        val app = c.applicationContext
        val e = enrollment(c) ?: return set(phase, "join first")
        val realm = e.optString("realm")
        val tok = e.optString("device_token")
        signin = "asked"
        signinNote = "asked - approve it in Devices on another device"
        Thread({
            runCatching {
                val (st, r) = post("$realm/v1/device/ai/request", JSONObject(), tok)
                check(st == 200) { refusal(r, "the hub answered $st") }
                val a = waitForAi(realm, tok)
                if (a != null) {
                    tookAi(app, e, a)
                    signin = "done"
                } else if (signin == "asked") {
                    error("nobody answered yet - ask again, or sign in")
                }
            }.onFailure {
                signin = "error"
                signinNote = it.message ?: "couldn't ask"
            }
        }, "powstation-askai").start()
    }

    /** Polls GET /v1/device/ai until an approver gave a tenant (its answer), or 15 min / the user moved on (null). */
    private fun waitForAi(
        realm: String,
        tok: String,
    ): JSONObject? {
        val deadline = System.currentTimeMillis() + 15 * 60_000L
        while (System.currentTimeMillis() < deadline && signin == "asked") {
            Thread.sleep(5000)
            val (st, a) = runCatching { http("GET", "$realm/v1/device/ai", null, tok) }.getOrElse { 0 to JSONObject() }
            val tenant = a.optString("tenant")
            if (st == 200 && !a.optBoolean("asked") && tenant.isNotBlank() && tenant != "null") return a
        }
        return null
    }

    /** The realm's AI answer: the tenant (and a new token when it issued one) kept, handed to PowOS's Linux. */
    private fun tookAi(
        c: Context,
        e: JSONObject,
        r: JSONObject,
    ) {
        val ai = r.optJSONObject("ai") ?: (e.optJSONObject("ai") ?: JSONObject()).put("tenant", r.optString("tenant"))
        e.put("ai", ai)
        writeEnrollment(c, e)
        joined(e)
        signinNote = "Claude: ${ai.optString("tenant")}"
        adopt(e)
    }

    private fun writeEnrollment(
        c: Context,
        e: JSONObject,
    ) {
        val f = enrollmentFile(c)
        f.parentFile?.mkdirs()
        f.writeText(e.toString())
        f.setReadable(false, false)
        f.setReadable(true, true)
        f.setWritable(false, false)
        f.setWritable(true, true)
    }

    /** Approved: keep it (0600), the owner config, PowOS's Linux. */
    private fun took(
        c: Context,
        realm: String,
        t: JSONObject,
    ) {
        deviceCode = ""
        val e = enrollmentOf(realm, t)
        val f = enrollmentFile(c)
        f.parentFile?.mkdirs()
        f.writeText(e.toString())
        f.setReadable(false, false)
        f.setReadable(true, true)
        f.setWritable(false, false)
        f.setWritable(true, true)
        writeOwnerConf(c, ownerBundle(e))
        runCatching { choiceFile(c).apply { parentFile?.mkdirs() }.writeText("joined\n") }
        joined(e)
        adopt(e)
        // The realm's .pow web apps on the launcher now, not at the next periodic sync.
        dev.omalauncher.shell.WebApps.syncSoon(c, 0)
    }

    private fun joined(e: JSONObject) {
        owner = e.optString("owner")
        hub = e.optString("hub")
        tenant = e.optJSONObject("ai")?.optString("tenant") ?: ""
        address = hostOf(e.optString("realm"))
        code = ""
        set("joined")
    }

    /** PowOS's Linux takes the same enrollment (powos-deviced adopt): its owner config, units.d and AI endpoint. */
    private fun adopt(e: JSONObject) {
        if (!Guest.enabled) {
            linux = ""
            return
        }
        val out = StringBuilder()
        val rc =
            runCatching {
                val p = Guest.process("exec powos devices adopt -", mergeErrors = true).start()
                p.outputStream.use { it.write(e.toString().toByteArray()) }
                p.inputStream.bufferedReader().forEachLine { out.append(it).append('\n') }
                p.waitFor()
            }.getOrElse { -1 }
        linux = if (rc == 0) "PowOS Linux joined too" else "PowOS Linux didn't take it: ${out.lines().lastOrNull { it.isNotBlank() } ?: rc}"
        Log.i(TAG, "adopt rc=$rc")
        app?.let { ClaudeSignIn.refresh(it) }
    }

    private fun leave(c: Context) {
        val e = enrollment(c) ?: return set("standalone")
        cancelRun()
        set("leaving")
        Thread({
            val (st, r) =
                runCatching {
                    post(e.optString("realm") + "/v1/devices/self/unenroll", JSONObject(), e.optString("device_token"))
                }.getOrElse { 0 to JSONObject().put("error_description", "couldn't reach ${address.ifBlank { "the hub" }}") }
            if (st != 200 && st != 401) return@Thread set("joined", "couldn't leave: ${refusal(r, "the hub answered $st")}")
            // The realm said no more (or never knew it): this Linux's copy goes too (its own call then gets 401, fine).
            if (Guest.enabled) runCatching { Guest.runOwn("exec powos devices unenroll 2>&1") }
            enrollmentFile(c).delete()
            writeOwnerConf(c, emptyMap())
            runCatching { choiceFile(c).writeText("standalone\n") }
            owner = ""
            tenant = ""
            linux = ""
            set("standalone")
            app?.let { ClaudeSignIn.refresh(it) }
        }, "powstation-leave").start()
    }

    // --- approving other devices (this phone joined as an approver)

    /**
     * The Devices app's realm calls (bridge "devices.realm", off the main thread): this phone approves and revokes with
     * its own enrollment, as powos-deviced does on a desktop (its /v1/enroll calls) - the token never reaches a page. "state"
     * -> {enrolled, approver, id}; "devices" (the account's devices, "self" on this one) and "rename" {name} (this phone's
     * name in the account) for any enrolled phone - the AI page's Devices tab; "pending" / "approve" {code, decision,
     * tenant?} / "revoke" {id} for an approver -> the realm's answer; a refusal throws with the realm's words (the bridge rejects with them).
     */
    fun realm(
        c: Context,
        op: String,
        body: JSONObject?,
    ): JSONObject {
        val e = enrollment(c)
        val approver = e?.optJSONObject("device")?.optBoolean("approver") == true
        if (op == "state") {
            val id = e?.optJSONObject("device")?.optString("id").orEmpty()
            return JSONObject().put("enrolled", e != null).put("approver", approver).put("id", id)
        }
        val call = realmCall(op, body ?: JSONObject())
        checkNotNull(e) { "this phone hasn't joined a PowStation - Settings > powstation" }
        check(approver || op in ANY_ENROLLED) { "this phone joined without the right to approve devices" }
        val realm = e.optString("realm")
        val (st, r) =
            runCatching { http(call.first, realm + call.second, call.third, e.optString("device_token")) }
                .getOrElse { throw IllegalStateException("the hub (${hostOf(realm)}) isn't reachable") }
        // a realm 401 is about this phone's enrollment (revoked or left), never a pairing
        check(st == 200) { refusal(r, "the hub answered $st") }
        val renamed = if (op == "rename") r.optJSONObject("device")?.optString("name").orEmpty() else ""
        if (renamed.isNotBlank()) {
            e.optJSONObject("device")?.put("name", renamed)
            writeEnrollment(c, e)
        }
        return r
    }

    /** Realm calls any enrolled phone may make (its own account's list, its own name); the rest need an approver. */
    private val ANY_ENROLLED = setOf("devices", "rename")

    /** [op]'s method, realm path and body (pure: PowStationTest); only the fields the realm takes are passed on. */
    fun realmCall(
        op: String,
        b: JSONObject,
    ): Triple<String, String, JSONObject?> =
        when (op) {
            "pending" -> Triple("GET", "/v1/devices/pending", null)
            "devices" -> Triple("GET", "/v1/devices", null)
            "approve" -> {
                val decision = b.optString("decision", "approve")
                require(decision == "approve" || decision == "deny") { "decision is approve or deny" }
                val code = b.optString("code").trim().take(16)
                require(code.isNotEmpty()) { "which code?" }
                val out = JSONObject().put("code", code).put("decision", decision).put("approver", b.optBoolean("approver", true))
                b.optString("tenant").takeIf { it.isNotBlank() }?.let { out.put("tenant", it.take(64)) }
                Triple("POST", "/v1/devices/approve", out)
            }
            "rename" -> {
                val name = b.optString("name").trim().take(64)
                require(name.isNotEmpty()) { "a name, please" }
                Triple("POST", "/v1/devices/self/rename", JSONObject().put("name", name))
            }
            "revoke" -> {
                val id = b.optString("id").trim().take(64)
                require(id.isNotEmpty()) { "which device?" }
                Triple("POST", "/v1/devices/revoke", JSONObject().put("id", id))
            }
            else -> throw IllegalArgumentException("no such realm call: $op")
        }

    // --- what this phone tells the realm

    private fun deviceName(c: Context) = Settings.Global.getString(c.contentResolver, Settings.Global.DEVICE_NAME) ?: android.os.Build.MODEL

    /** Its device agent's identity (DeviceAgentCore's files/deviced/identity.json), so the realm and pairing agree. */
    private fun request(c: Context): JSONObject {
        val id =
            runCatching { JSONObject(File(c.filesDir, "deviced/identity.json").readText()).optString("id") }.getOrNull()
                ?.takeIf { it.isNotBlank() } ?: ("android-" + (Settings.Secure.getString(c.contentResolver, Settings.Secure.ANDROID_ID) ?: "phone"))
        return JSONObject()
            .put("id", id)
            .put("name", deviceName(c))
            .put("kind", "phone")
            .put("platform", "android ${android.os.Build.VERSION.RELEASE} (${android.os.Build.MODEL})")
            .put("model", android.os.Build.MODEL)
            .put("caps", JSONArray(listOf("status", "screen_on", "ring")))
            .put("agent", agentUrl())
    }

    /**
     * Where this phone's device agent (DeviceAgentHost) answers now, "" when it has no address: what it enrolled with,
     * and the [AGENT_HEADER] its realm calls carry, so the realm's row follows a new IP (DHCP, home LAN vs the VPN)
     * and a desktop's Devices app finds it over the VPN (powos-enroll moved(); powos-deviced's enroll_request shape).
     */
    fun agentUrl(): String = lanAddress()?.let { "https://$it:${DeviceAgentCore.PORT}" } ?: ""

    /** The header a realm call with this device's token carries: [agentUrl], the realm keeps it current. */
    const val AGENT_HEADER = "X-Powos-Agent"

    /**
     * The address the default route uses (the VPN's tunnel address when it carries everything, else Wi-Fi's), as
     * powos-deviced lan_address picks it - not the first site-local one, which can be the Linux guest's bridge or a
     * stale interface. Connecting a UDP socket sends nothing; it only chooses the route. Else the first site-local IPv4.
     */
    private fun lanAddress(): String? =
        runCatching {
            java.net.DatagramSocket().use { s ->
                s.connect(java.net.InetAddress.getByName("192.0.2.1"), 9)
                (s.localAddress as? Inet4Address)?.takeIf { !it.isAnyLocalAddress && !it.isLoopbackAddress }?.hostAddress
            }
        }.getOrNull() ?: runCatching {
            NetworkInterface.getNetworkInterfaces().toList().filter { it.isUp && !it.isLoopback }
                .flatMap { it.inetAddresses.toList() }.firstOrNull { it is Inet4Address && it.isSiteLocalAddress }?.hostAddress
        }.getOrNull()

    /**
     * This device's realm and its own device token, for the account calls this app makes itself ([AccountSecrets]: an
     * app's secrets that follow the owner's account). null when not joined. Never handed to a page.
     */
    fun credentials(c: Context): Pair<String, String>? =
        enrollment(c)?.let { e -> e.optString("realm").takeIf { it.isNotBlank() }?.let { it to e.optString("device_token") } }

    /**
     * Where the launcher reads the fleet's web app catalog (WebApps, GET <base>/v1/apps): the joined realm, else the
     * hub's usual name on this LAN/VPN; null on a device set up standalone (the user chose PowOS on its own).
     */
    fun catalogBase(c: Context): String? {
        enrollment(c)?.optString("realm")?.takeIf { it.isNotBlank() }?.let { return it }
        val choice = runCatching { choiceFile(c).readText().trim() }.getOrNull()
        return if (choice == "standalone") null else urlOf(DEFAULT_ADDRESS)
    }

    // --- files

    private fun enrollmentFile(c: Context) = File(c.filesDir, "devices/enrollment.json")

    private fun choiceFile(c: Context) = File(c.filesDir, "devices/powstation-choice")

    private fun enrollment(c: Context): JSONObject? =
        runCatching { JSONObject(enrollmentFile(c).readText()) }.getOrNull()?.takeIf { it.optString("device_token").isNotBlank() }

    /** The launcher's owner config (the one [OwnerConfig] reads); empty removes it. */
    private fun writeOwnerConf(
        c: Context,
        keys: Map<String, String>,
    ) {
        val f = File(c.filesDir, "run/owner.conf")
        if (keys.isEmpty()) {
            f.delete()
            return
        }
        f.parentFile?.mkdirs()
        val tmp = File(f.path + ".tmp")
        tmp.writeText(ownerConfText(keys))
        tmp.renameTo(f)
    }

    // --- pure (PowStationTest)

    private val OWNER_KEY = Regex("^POWOS_[A-Z0-9_]{1,48}$")

    /** "powstation.pow", "192.168.50.100:8080", "http://x/" -> the realm's base URL; "" for nothing usable. */
    fun urlOf(text: String): String {
        val t = text.trim().removeSuffix("/")
        if (t.isEmpty() || t.any { it.isWhitespace() }) return ""
        val withScheme = if (t.startsWith("http://") || t.startsWith("https://")) t else "http://$t"
        val host = withScheme.substringAfter("://").substringBefore('/')
        return if (host.isEmpty()) "" else withScheme.substringBefore("://") + "://" + host
    }

    fun hostOf(url: String) = url.substringAfter("://").substringBefore('/')

    /** What is kept of the realm's one answer (no more than powos-deviced keeps). */
    fun enrollmentOf(
        realm: String,
        t: JSONObject,
    ): JSONObject =
        JSONObject()
            .put("realm", realm)
            .put("device", t.optJSONObject("device") ?: JSONObject())
            .put("device_token", t.optString("device_token"))
            .put("ai", t.optJSONObject("ai") ?: JSONObject.NULL)
            .put("endpoints", t.optJSONObject("endpoints") ?: JSONObject())
            .put("owner", t.optString("owner"))
            .put("hub", t.optString("hub"))
            .put("at", System.currentTimeMillis() / 1000)

    /** The realm's owner bundle (endpoints.owner): only POWOS_* keys, one line each - as owner_apply keeps it. */
    fun ownerBundle(e: JSONObject): Map<String, String> {
        val o = e.optJSONObject("endpoints")?.optJSONObject("owner") ?: return emptyMap()
        return o.keys().asSequence().filter { OWNER_KEY.matches(it) }
            .mapNotNull { k -> o.opt(k)?.toString()?.takeIf { '\n' !in it }?.let { k to it } }.toMap().toSortedMap()
    }

    fun ownerConfText(keys: Map<String, String>) =
        "# The owner's settings for this device, from its realm enrollment (PowOS setup: Join your PowStation); removed\n" +
            "# on Leave. Not a secret. PowStation.kt / lib/devices/powos-deviced owner_apply.\n" +
            keys.toSortedMap().entries.joinToString("") { "${it.key}=${it.value}\n" }

    private fun refusal(
        r: JSONObject,
        fallback: String,
    ) = r.optString("error_description").ifBlank { r.optString("error").ifBlank { fallback } }

    // --- HTTP
    // HACK: plain HTTP to powstation.pow on the LAN/VPN, as the realm itself serves it (enroll/docker-compose.yml): the
    // device token crosses the LAN/VPN leg unencrypted, and the AI token it hands PowOS's Linux is one the deployed
    // claude-auth doesn't know yet, so the authority serves it as its default subscription. Real fix: the realm CA / a
    // .pow certificate (device-ecosystem.md P4) and claude-rate-limiter's enrolled-devices map deployed.

    private fun realmInfo(realm: String): JSONObject? =
        runCatching {
            val (st, r) = http("GET", "$realm/v1/realm", null, null)
            r.takeIf { st == 200 && it.optString("powos").startsWith("realm/") }
        }.getOrNull()

    private fun post(
        url: String,
        body: JSONObject,
        token: String? = null,
    ) = http("POST", url, body, token)

    private fun http(
        method: String,
        url: String,
        body: JSONObject?,
        token: String?,
    ): Pair<Int, JSONObject> {
        // finding the hub is quick or not at all; asking it may wait on a slow LAN
        val timeout = if (method == "GET") 2500 else 10_000
        val conn = URL(url).openConnection() as HttpURLConnection
        conn.requestMethod = method
        conn.connectTimeout = timeout
        conn.readTimeout = timeout
        conn.setRequestProperty("Content-Type", "application/json")
        if (token != null) {
            conn.setRequestProperty("Authorization", "Bearer $token")
            agentUrl().takeIf { it.isNotEmpty() }?.let { conn.setRequestProperty(AGENT_HEADER, it) }
        }
        try {
            if (body != null) {
                conn.doOutput = true
                conn.outputStream.use { it.write(body.toString().toByteArray()) }
            }
            val st = conn.responseCode
            val text = (if (st < 400) conn.inputStream else conn.errorStream)?.bufferedReader()?.use { it.readText() } ?: ""
            return st to (runCatching { JSONObject(text) }.getOrNull() ?: JSONObject())
        } finally {
            conn.disconnect()
        }
    }
}
