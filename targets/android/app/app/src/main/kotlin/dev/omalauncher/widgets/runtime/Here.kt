package dev.omalauncher.widgets.runtime

import android.content.Context
import dev.omalauncher.system.DeviceLocation
import dev.omalauncher.widgets.lang.Null
import dev.omalauncher.widgets.lang.Num
import dev.omalauncher.widgets.lang.Obj
import dev.omalauncher.widgets.lang.Str
import dev.omalauncher.widgets.lang.Value
import dev.omalauncher.widgets.lang.bool
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map

/**
 * Where the phone is, coarsely, for `source here = android.location` ([DeviceLocation]: network location, cached, never
 * waited for). `{allowed, known, lat, lon, query, accuracy, at}`: `query` is "lat,lon" to two decimals, as wttr.in takes
 * it, "" when not known.
 */
class Here(
    private val context: Context,
) {
    fun value(): Value = value(DeviceLocation.allowed(context), DeviceLocation.current(context))

    /** Emits the cached fix at once, then each new one. */
    fun updates(): Flow<Value> =
        callbackFlow {
            val listener: (DeviceLocation.Fix) -> Unit = { trySend(Unit) }
            DeviceLocation.listeners += listener
            trySend(Unit)
            awaitClose { DeviceLocation.listeners -= listener }
        }.conflate().map { value() }.distinctUntilChanged()

    companion object {
        fun value(
            allowed: Boolean,
            fix: DeviceLocation.Fix?,
        ): Value =
            Obj(
                mapOf(
                    "allowed" to bool(allowed),
                    "known" to bool(fix != null),
                    "lat" to (fix?.let { Num(it.lat) } ?: Null),
                    "lon" to (fix?.let { Num(it.lon) } ?: Null),
                    "query" to Str(DeviceLocation.query(fix)),
                    "accuracy" to (fix?.accuracy?.let(::Num) ?: Null),
                    // Unix seconds, like clock.
                    "at" to (fix?.let { Num(Math.floor(it.at / 1000.0)) } ?: Null),
                ),
            )
    }
}
