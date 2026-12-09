package dev.omalauncher.shell

import android.util.Log
import android.webkit.WebView

/**
 * Whether a PowOS window's page is alive, for the hosts whose windows cover the screen (the shade, its banner, the lock
 * face, the assistant): a page that never ran (a shell module that didn't load - an import cycle, a syntax error) or
 * that hangs can't ask its host to put the window away, and a window left up eats every touch (2026-10-20: the shade's
 * invisible full-screen window over the lock face for 14 minutes - no swipe up, no unlock). So the host asks the page
 * itself: `window.__powosAlive`, which shell/app.tsx sets once a screen has rendered; no answer in time is no.
 */
class PageWatchdog(
    private val web: WebView,
    private val name: String,
    /** Not now (the screen is off: a page may be throttled then, its silence means nothing) - looked at again later. */
    private val skip: () -> Boolean = { false },
    /**
     * The window must stay up now even if its page is slow or down (the lock face over a locked keyguard: taking it away
     * drops the user to the system keyguard for nothing) - the page is [recover]ed instead, see [decide].
     */
    private val mustStay: () -> Boolean = { false },
    /** The page again (a reload), for a window that [mustStay]. */
    private val recover: () -> Unit = {},
    /** The page didn't answer, or answered no: the host takes its window away ([why] for the log). */
    private val dead: (why: String) -> Unit,
) {
    private var running = false
    private var serial = 0

    /** Looks in a row that weren't an alive answer (a starved main thread's late look isn't one). */
    private var misses = 0

    private val tick = Runnable { check() }

    /** Watching: the first look after [FIRST_MS], then every [EVERY_MS], until [stop]. */
    fun start() {
        if (running) return
        running = true
        serial++
        misses = 0
        web.removeCallbacks(tick)
        web.postDelayed(tick, FIRST_MS)
    }

    fun stop() {
        running = false
        serial++
        web.removeCallbacks(tick)
    }

    private fun check() {
        if (!running) return
        if (skip()) {
            web.postDelayed(tick, EVERY_MS)
            return
        }
        val mine = serial
        look(web) { state, why ->
            if (running && mine == serial) act(state, why)
        }
    }

    private fun act(
        state: State,
        why: String,
    ) {
        misses = if (state == State.ALIVE || state == State.STARVED) 0 else misses + 1
        when (decide(state, mustStay(), misses)) {
            Act.OK -> web.postDelayed(tick, EVERY_MS)
            Act.WAIT -> {
                Log.i(TAG, "$name: $why - looked at again (miss $misses)")
                web.postDelayed(tick, EVERY_MS)
            }
            Act.RECOVER -> {
                Log.w(TAG, "$name: its page isn't answering ($why, miss $misses) - the window stays, its page reloaded")
                runCatching(recover).onFailure { Log.w(TAG, "$name: reload failed", it) }
                web.postDelayed(tick, EVERY_MS)
            }
            Act.CLOSE -> {
                running = false
                Log.w(TAG, "$name: its page isn't answering ($why) - the window goes")
                dead(why)
            }
        }
    }

    /** What one look found. */
    enum class State { ALIVE, NOT_RENDERED, NO_ANSWER, STARVED, CANT_ASK }

    enum class Act { OK, WAIT, RECOVER, CLOSE }

    companion object {
        private const val TAG = "PageWatchdog"
        private const val FIRST_MS = 1_500L
        private const val EVERY_MS = 2_000L
        private const val ANSWER_MS = 1_500L

        /** The answer timer itself ran this much past [ANSWER_MS]: the main thread was starved, not the page silent. */
        private const val STARVED_SLACK_MS = 500L

        /** A window that must stay reloads its page on every this many misses in a row. */
        internal const val RECOVER_EVERY = 2

        /**
         * ... and goes only after this many (with [EVERY_MS] + [ANSWER_MS] each, ~40 s and five reloads, starved looks
         * not counted): a page that dead is hung, not slow, and a face nobody can swipe must not lock the user out.
         */
        internal const val GIVE_UP_MISSES = 12

        /**
         * The decision for one look ([misses]: this one included, in a row). A window that may go goes on the first
         * miss, as ever. One that [mustStay] (the lock face over a locked keyguard) never goes for a slow page: a
         * starved main thread's look is waited out, a miss gets another look, every [RECOVER_EVERY]th one reloads the
         * page, and only [GIVE_UP_MISSES] in a row - or a WebView that can't be asked at all - take it away.
         */
        internal fun decide(
            state: State,
            mustStay: Boolean,
            misses: Int,
        ): Act =
            when {
                state == State.ALIVE -> Act.OK
                state == State.STARVED -> Act.WAIT
                !mustStay -> Act.CLOSE
                state == State.CANT_ASK || misses >= GIVE_UP_MISSES -> Act.CLOSE
                misses % RECOVER_EVERY == 0 -> Act.RECOVER
                else -> Act.WAIT
            }

        /**
         * As [probe], for a window that has just been shown: a page still booting gets [graceMs] to render. A kept-warm
         * window's page that was reloaded while hidden (an install, a shell push) only runs once its window shows, so
         * the first pull after one found it "not rendered" and put the window straight away (2026-10-21: the shade and
         * the pull-up panel, each once after an install). It is asked again every [RETRY_MS] until then; a page that
         * never renders, or doesn't answer, still loses its window.
         */
        fun probeShown(
            web: WebView,
            graceMs: Long = SHOWN_GRACE_MS,
            result: (Boolean, String) -> Unit,
        ) {
            val until = android.os.SystemClock.uptimeMillis() + graceMs
            fun ask() {
                probe(web) { alive, why ->
                    if (!alive && why.startsWith("not rendered") && android.os.SystemClock.uptimeMillis() < until) {
                        web.postDelayed({ ask() }, RETRY_MS)
                    } else {
                        result(alive, why)
                    }
                }
            }
            ask()
        }

        private const val SHOWN_GRACE_MS = 3_000L
        private const val RETRY_MS = 150L

        /** Asks [web]'s page once: [result] (alive, and why not) within [ANSWER_MS], on the main thread. */
        fun probe(
            web: WebView,
            result: (Boolean, String) -> Unit,
        ) = look(web) { state, why -> result(state == State.ALIVE, why) }

        /**
         * As [probe], with what kept the answer away: [State.STARVED] when the answer timer itself ran late - the main
         * thread (or the whole device: the emulator's software GPU) was too busy to hear the page, which says nothing of it.
         */
        fun look(
            web: WebView,
            result: (State, String) -> Unit,
        ) {
            val once = Once(result)
            val asked = android.os.SystemClock.uptimeMillis()
            val late = Runnable { once.silent(android.os.SystemClock.uptimeMillis() - asked) }
            web.postDelayed(late, ANSWER_MS)
            runCatching {
                web.evaluateJavascript("window.__powosAlive === true") { v ->
                    web.removeCallbacks(late)
                    once(if (v == "true") State.ALIVE else State.NOT_RENDERED, "not rendered (__powosAlive is $v)")
                }
            }.onFailure {
                web.removeCallbacks(late)
                once(State.CANT_ASK, "can't ask: $it")
            }
        }
    }

    /** One look's [result], given once: the page's answer or the timer's, whichever comes first. */
    private class Once(private val result: (State, String) -> Unit) {
        private var answered = false

        operator fun invoke(
            state: State,
            why: String,
        ) {
            if (answered) return
            answered = true
            result(state, why)
        }

        /** No answer: the page's silence, or - the timer itself [waited] far past [ANSWER_MS] - a starved main thread. */
        fun silent(waited: Long) =
            if (waited > ANSWER_MS + STARVED_SLACK_MS) {
                this(State.STARVED, "main thread starved (the $ANSWER_MS ms answer timer ran after $waited ms)")
            } else {
                this(State.NO_ANSWER, "no answer in $ANSWER_MS ms")
            }
    }
}
