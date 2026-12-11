package dev.omalauncher.system

import android.Manifest
import android.app.Activity
import android.content.Context
import android.content.pm.PackageManager
import android.location.Location
import android.location.LocationManager
import android.os.Build
import android.os.CancellationSignal
import android.os.Handler
import android.os.Looper
import android.util.Log
import org.json.JSONObject
import java.io.File
import java.util.Locale
import java.util.concurrent.CopyOnWriteArraySet
import java.util.concurrent.Executors

/**
 * Where the phone is, coarsely, for "the weather where you are" (the today widget's `android.location`, the lock
 * glance). The phone's public IP says nothing about that: with the full-tunnel VPN home it is always Zürich.
 *
 * Network / fused coarse location only (ACCESS_COARSE_LOCATION, asked once - [LocationPermission]): the newest last
 * known fix, and when that is older than [REFRESH_MS] one low-power current-location request (never GPS, never
 * continuous). The fix is kept in memory and on disk, so a cold start answers at once and never waits for a fix.
 */
object DeviceLocation {
    data class Fix(
        val lat: Double,
        val lon: Double,
        /** Metres, when the provider says. */
        val accuracy: Double?,
        /** When it was taken, ms since the epoch. */
        val at: Long,
    )

    /** A fix older than this is asked again (once, low power) when something reads it. */
    const val REFRESH_MS = 30 * 60 * 1000L

    /** How long one current-location request may take before it's given up. */
    private const val FIX_TIMEOUT_MS = 30_000L

    /** Two decimals (~1 km): what a forecast needs, no more - and the same place reads the same, so it isn't fetched again. */
    fun query(fix: Fix?): String = fix?.let { String.format(Locale.ROOT, "%.2f,%.2f", it.lat, it.lon) }.orEmpty()

    /** Which of two fixes to keep: the newer one. */
    fun newer(
        a: Fix?,
        b: Fix?,
    ): Fix? = if (a == null) b else if (b == null || a.at >= b.at) a else b

    fun stale(
        fix: Fix?,
        now: Long,
    ) = fix == null || now - fix.at > REFRESH_MS

    fun toJson(fix: Fix): String =
        JSONObject().put("lat", fix.lat).put("lon", fix.lon).put("accuracy", fix.accuracy ?: JSONObject.NULL).put("at", fix.at).toString()

    /** The cached fix, or null for none / an unreadable or impossible one. */
    fun fromJson(text: String?): Fix? =
        runCatching {
            val o = JSONObject(text ?: return null)
            val lat = o.getDouble("lat")
            val lon = o.getDouble("lon")
            if (lat.isNaN() || lon.isNaN() || lat !in -90.0..90.0 || lon !in -180.0..180.0) return null
            Fix(lat, lon, if (o.isNull("accuracy")) null else o.optDouble("accuracy"), o.getLong("at"))
        }.getOrNull()

    /** Where a forecast is asked for: what the user typed, else the phone's location, else (empty) wttr.in by IP. */
    enum class Basis { CITY, DEVICE, NETWORK }

    data class Place(
        /** wttr.in's path: a percent-encoded city, "lat,lon", or "" (by IP). */
        val query: String,
        val basis: Basis,
    )

    /** [city] is the typed city, already percent-encoded ("" for none); [fix] null when there's none or no permission. */
    fun place(
        city: String,
        fix: Fix?,
    ): Place =
        when {
            city.isNotEmpty() -> Place(city, Basis.CITY)
            fix != null -> Place(query(fix), Basis.DEVICE)
            else -> Place("", Basis.NETWORK)
        }

    // --- on the phone

    private const val TAG = "DeviceLocation"
    private val io = Executors.newSingleThreadExecutor()
    private val main = Handler(Looper.getMainLooper())

    @Volatile private var cached: Fix? = null

    @Volatile private var loaded = false

    @Volatile private var askedAt = 0L

    /** At most one ask of the phone this often, however many readers there are. */
    private const val ASK_GAP_MS = 5 * 60 * 1000L

    /** Something wants the location (a widget reads it, the lock glance has no city): home may ask for the permission. */
    @Volatile var wanted = false
        private set

    /** Told every new fix (on the location thread). */
    val listeners = CopyOnWriteArraySet<(Fix) -> Unit>()

    fun allowed(context: Context) =
        listOf(Manifest.permission.ACCESS_COARSE_LOCATION, Manifest.permission.ACCESS_FINE_LOCATION).any {
            context.checkSelfPermission(it) == PackageManager.PERMISSION_GRANTED
        }

    private fun file(context: Context) = File(context.filesDir, "device-location.json")

    /**
     * The fix now, without waiting: the cached one (memory, else disk), null without the permission. A stale or missing
     * one is asked again in the background; [listeners] hear the new one.
     */
    fun current(context: Context): Fix? {
        val app = context.applicationContext
        wanted = true
        if (!allowed(app)) return null
        if (!loaded) {
            loaded = true
            cached = newer(cached, fromJson(runCatching { file(app).readText() }.getOrNull()))
        }
        if (stale(cached, System.currentTimeMillis())) refresh(app)
        return cached
    }

    /**
     * Asks the phone again: the newest last-known fix, and if that's stale too, one current coarse fix. At most once per
     * [ASK_GAP_MS] unless [now] (the permission was just granted).
     */
    @Suppress("MissingPermission")
    fun refresh(
        context: Context,
        now: Boolean = false,
    ) {
        val app = context.applicationContext
        val t = System.currentTimeMillis()
        if (!allowed(app) || (!now && t - askedAt < ASK_GAP_MS)) return
        askedAt = t
        io.execute {
            try {
                val lm = app.getSystemService(LocationManager::class.java) ?: return@execute
                if (!lm.isLocationEnabled) return@execute
                val providers = lm.getProviders(true)
                val last = providers.mapNotNull { runCatching { lm.getLastKnownLocation(it) }.getOrNull() }.maxByOrNull { it.time }
                last?.let { store(app, it) }
                if (!stale(cached, System.currentTimeMillis()) || Build.VERSION.SDK_INT < 30) return@execute
                // Network-based only: fused (which needs no GPS for a coarse answer) or the network provider.
                val provider = listOf("fused", LocationManager.NETWORK_PROVIDER).firstOrNull { it in providers } ?: return@execute
                val cancel = CancellationSignal()
                main.postDelayed({ cancel.cancel() }, FIX_TIMEOUT_MS)
                lm.getCurrentLocation(provider, cancel, io) { loc -> loc?.let { store(app, it) } }
            } catch (e: Exception) {
                Log.i(TAG, "location: ${e.message}")
            }
        }
    }

    private fun store(
        context: Context,
        loc: Location,
    ) {
        val fix = Fix(loc.latitude, loc.longitude, if (loc.hasAccuracy()) loc.accuracy.toDouble() else null, loc.time)
        if (newer(cached, fix) !== fix || fix == cached) return
        cached = fix
        runCatching { file(context).writeText(toJson(fix)) }
        listeners.forEach { runCatching { it(fix) } }
    }
}

/**
 * The coarse location the weather where you are needs, asked the PowOS way (as [StatusPermission]): once, and only
 * when something wants it ([DeviceLocation.wanted]: a widget reads `android.location`, the lock glance has no city).
 * Rooted, PowOS grants it to itself; not rooted, home asks (Android's "precise / approximate" dialog); a "no" is kept
 * and the weather goes by the network (IP), saying so.
 */
object LocationPermission {
    const val REQUEST = 48
    private const val PREFS = "location-permission"
    private const val ASKED = "asked-coarse-location"

    /** True if it asked now (one permission dialog at a time: the caller asks nothing else this time). */
    fun askOnce(activity: Activity): Boolean {
        if (!DeviceLocation.wanted || DeviceLocation.allowed(activity)) return false
        val prefs = activity.getSharedPreferences(PREFS, Activity.MODE_PRIVATE)
        if (prefs.getBoolean(ASKED, false)) return false
        prefs.edit().putBoolean(ASKED, true).apply()
        if (andro.marchy.RootMode.enabled()) {
            val app = activity.applicationContext
            Executors.newSingleThreadExecutor().execute {
                val r = andro.marchy.RootShell.run("pm grant ${app.packageName} ${Manifest.permission.ACCESS_COARSE_LOCATION}")
                Log.i("DeviceLocation", "pm grant ACCESS_COARSE_LOCATION: ${if (r.code == 0) "ok" else r.output}")
                if (r.code == 0) DeviceLocation.refresh(app, now = true)
            }
            return false
        }
        activity.requestPermissions(arrayOf(Manifest.permission.ACCESS_COARSE_LOCATION), REQUEST)
        return true
    }

    /** The answer ([Activity.onRequestPermissionsResult]): granted, the phone is asked where it is. */
    fun answered(
        context: Context,
        granted: Boolean,
    ) {
        if (granted) DeviceLocation.refresh(context, now = true)
    }
}
