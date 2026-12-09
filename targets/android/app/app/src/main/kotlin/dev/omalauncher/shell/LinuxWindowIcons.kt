package dev.omalauncher.shell

import java.io.File

/**
 * A Linux window's own icon, for its switcher card: KWin (0080) writes each window task's icon (Window::icon(): X11
 * _NET_WM_ICON - a Wine or Proton window's PE icon -, else its desktop file's, else KWin's generic one) to the session's
 * run dir, window-icons/<kwin id>.png (the app's files/run), before the window's "open" and again on a change. A window
 * no desktop entry names (Wine's "vu.com", Proton's "steam_proton") had no icon at all: an empty grey card with a blank
 * icon (the user, 12-09 19:46: "these two windows dont rend"). Served at [ROUTE] (ShellHost).
 */
object LinuxWindowIcons {
    const val ROUTE = "_wicon/"

    /** KWin window [kwin]'s icon file under [run], or null (none written: an older KWin, or a window without one). */
    fun file(
        run: File,
        kwin: Int,
    ): File? = if (kwin < 0) null else File(run, "window-icons/$kwin.png").takeIf { it.isFile && it.length() > 0 }

    /** [file] for a [ROUTE] path's rest ("<kwin>.png" or "<kwin>"): only a number, never a path. */
    fun file(
        run: File,
        rest: String,
    ): File? = rest.removeSuffix(".png").takeIf { it.isNotEmpty() && it.all(Char::isDigit) }?.toIntOrNull()?.let { file(run, it) }

    /** The page's URL of [kwin]'s icon, its version the file's time (a changed icon is fetched again), or null. */
    fun url(
        run: File,
        kwin: Int,
    ): String? = file(run, kwin)?.let { "${ShellHost.ORIGIN}/$ROUTE$kwin.png?v=${it.lastModified()}" }

    /** A Linux card's icon: its desktop entry's, else the window's own, else [fallback] (its key's: may not exist). */
    fun pick(
        app: String?,
        window: String?,
        fallback: String?,
    ): String? = app ?: window ?: fallback
}
