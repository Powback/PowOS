package dev.omalauncher.system

import kotlin.math.abs

/**
 * Whether PowOS's status bar strip shows: it follows Android's own status bar for the focused app (the user 12-05,
 * Jellyfin full screen: "theres still a huge titlebar"). The strip window is above SystemUI's status bar, so Android
 * gave it no status bar inset at all (insets come from the windows above a window) and [ShadeHost] read that as
 * "shown"; it now asks for insets regardless of z-order ([ShadeHost] edgeLayout) and reads them here.
 */
object StatusBarVisibility {
    /** How long a swipe from the top of a full-screen app shows the strip: SystemUI's transient bars' auto-hide + slack. */
    const val REVEAL_MS = 3000L

    /**
     * [top]: the status bar's height in the strip's insets (ignoring visibility; 0: this window is told of none - no
     * status bar on this display, or a system that still withholds it - and then the strip shows as before);
     * [visible]: the insets say the status bar shows; [revealUntil]: a top-edge swipe's transient reveal ends then.
     */
    fun shown(
        top: Int,
        visible: Boolean,
        now: Long,
        revealUntil: Long,
    ): Boolean = top == 0 || visible || now < revealUntil

    /** A finger's drag from the top edge of a full-screen app that brings Android's transient bars: down, not sideways. */
    fun swipeReveals(
        dx: Float,
        dy: Float,
        slop: Float,
    ): Boolean = dy > slop && dy >= abs(dx)
}
