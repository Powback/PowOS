package dev.omalauncher

import android.app.ActivityManager
import android.content.ComponentCallbacks
import android.content.Context
import android.content.res.Configuration
import android.content.Intent
import java.io.File
import android.net.Uri
import android.util.Log
import android.view.KeyEvent
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import dev.omalauncher.linux.AGENTS
import dev.omalauncher.linux.Agent
import dev.omalauncher.linux.AgentStore
import dev.omalauncher.linux.POWOS
import dev.omalauncher.linux.AudioBridge
import dev.omalauncher.linux.Bootstrap
import dev.omalauncher.linux.EngineGuest
import dev.omalauncher.linux.EngineServices
import dev.omalauncher.linux.FILES_COMMAND
import dev.omalauncher.linux.PLASMA_COMMAND
import dev.omalauncher.linux.Gpu
import dev.omalauncher.linux.LinuxApp
import dev.omalauncher.linux.OpenBridge
import dev.omalauncher.linux.Pacman
import dev.omalauncher.linux.Proot
import dev.omalauncher.linux.Guest
import dev.omalauncher.linux.RootedGuest
import dev.omalauncher.linux.LinuxState
import dev.omalauncher.linux.SystemUpdates
import dev.omalauncher.linux.TerminalFont
import dev.omalauncher.linux.bundledIcons
import dev.omalauncher.linux.defaultApps
import dev.omalauncher.linux.loadLinuxApps
import dev.omalauncher.linux.loadPowosApps
import dev.omalauncher.linux.PowosShortcuts
import dev.omalauncher.linux.matches
import dev.omalauncher.linux.resolveLinuxIcon
import dev.omalauncher.linux.run
import dev.omalauncher.linux.shellQuote
import dev.omalauncher.theme.Style
import dev.omalauncher.theme.StyleStore
import dev.omalauncher.theme.ThemeStore
import dev.omalauncher.ui.KeyboardBridge
import dev.omalauncher.ui.TerminalTiles
import dev.omalauncher.ui.WindowManager
import dev.omalauncher.ui.bitmapMask
import dev.omalauncher.ui.decodeIcon
import dev.omalauncher.upgrade.Provisioner
import dev.omalauncher.upgrade.writeAtomically
import dev.omalauncher.wayland.AndroidClipboard
import dev.omalauncher.wayland.OutputInfo
import dev.omalauncher.wayland.WaylandServer
import dev.omalauncher.wayland.XdgToplevel
import dev.omalauncher.widgets.Shortcut
import dev.omalauncher.widgets.WidgetEngine
import kotlinx.coroutines.CoroutineExceptionHandler
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.collectLatest
import dev.omalauncher.theme.SystemTheme
import dev.omalauncher.ui.IconTheme
import dev.omalauncher.ui.LauncherStyle
import dev.omalauncher.ui.Palette
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.util.concurrent.ConcurrentHashMap
import kotlin.concurrent.thread

/**
 * Process-wide state: the launcher (themes, widgets, Android apps) and the
 * optional Linux system (the rootfs, the Wayland server, the window manager).
 */
class Runtime(
    private val context: Context,
) {
    val proot = Proot(context)
    val wm = WindowManager()
    val server = WaylandServer(proot.waylandSocket.path, wm).also { wm.server = it }
    val keyboard = KeyboardBridge(wm)

    /** For what the launcher draws outside Compose (PtyTerminal: its fonts, the clipboard). */
    val appContext: Context get() = context.applicationContext
    val terminals = TerminalTiles(this)
    val style = StyleStore(context)
    val terminalFont = TerminalFont(proot, style)
    val linuxApps = mutableStateListOf<LinuxApp>()

    /** Icons of [linuxApps] by desktop id; apps without a PNG icon have no entry. */
    val linuxIcons = mutableStateMapOf<String, ImageBitmap>()

    /** Silhouettes of [linuxIcons] for the monochrome icon style. */
    val linuxMasks = mutableStateMapOf<String, ImageBitmap>()

    /** [linuxIcons] as the apps' files draw them: [linuxIcons] has them in the theme's colors when the style says so. */
    private val linuxOriginals = HashMap<String, android.graphics.Bitmap>()

    /** The palette Linux icons are themed for (AndroidAppCatalog's rule), or null for their own colors. */
    private fun linuxIconPalette() = if (LauncherStyle.themedIcons) Palette.current.named else null

    private fun linuxThemed(
        bmp: android.graphics.Bitmap,
        palette: Map<String, androidx.compose.ui.graphics.Color>?,
    ) = (if (palette == null) bmp else IconTheme.of(palette).recolor(bmp)).asImageBitmap()
    val androidApps = AndroidAppCatalog(context)
    val usage = AppUsage(context)
    val drawerPins = DrawerPins(context)
    val themes = ThemeStore(context, proot, style, isLinux = { linux }, onConfigChanged = ::syncGuest)
    private val audio = AudioBridge(proot)
    private val openBridge = OpenBridge(context, proot, onOpenFiles = ::openFiles)
    val agents = AgentStore(proot, onChanged = ::syncGuest, powosSession = { powosSession })
    val pacman = Pacman(context, proot)
    val widgets = WidgetEngine(context, proot, this)
    val updates = SystemUpdates(proot, pacman, agents)
    val gpu = Gpu(context, proot)

    /** The launcher's own provided files (default widgets, their docs); see [Provisioner]. */
    private val launcherFiles = Provisioner(proot.filesDir, LauncherData.LAUNCHER_MANIFEST, listOf(widgets::managed, style::managed))

    /** Every launcher-provided file in the guest; synced only while Linux is installed. */
    private val provisioner: Provisioner =
        Provisioner(
            proot.filesDir,
            LauncherData.GUEST_MANIFEST,
            listOf(
                { defaultApps(proot.applications) },
                { bundledIcons(context, proot.home) },
                openBridge::managed,
                pacman::managed,
                agents::managed,
                themes::managed,
                widgets::guestManaged,
            ),
        )
    val bootstrap = Bootstrap(context, proot, agents, pacman, provisioner)

    /** Its jobs write files and start the guest; one that fails (storage full) mustn't take the home screen down. */
    private val scope =
        CoroutineScope(SupervisorJob() + Dispatchers.Main + CoroutineExceptionHandler { _, e -> Log.e(TAG, "background job failed", e) })
    private var started = false
    private var prepared = false

    private val prefs = context.getSharedPreferences("launcher", Context.MODE_PRIVATE)

    /**
     * The first-run screen is done: from then on the home screen shows, with
     * or without Linux. Installs from before Linux was optional count as done.
     */
    var launcherReady by mutableStateOf(prefs.getBoolean(SETUP_DONE, false) || bootstrap.wanted)
        private set

    /** Linux is installed and its services run: guest commands (like the update check) can go. */
    private var linux = false

    /** The Linux install and removal; one at a time. */
    private var linuxJob: Job? = null

    /** Set when something that needs Linux was asked for without it; the home screen opens the install sheet and clears it. */
    var linuxWanted by mutableStateOf(false)

    init {
        // No-root PowOS: widgets' commands run in the engine's PowOS image (linux/EngineGuest.kt).
        EngineGuest.init(context)
        // Saved, so removing Linux later doesn't bring the first-run screen back.
        if (launcherReady) prefs.edit().putBoolean(SETUP_DONE, true).apply()
        themes.loadPalette()
        // An agent or the user edited style.toml; the rest of the style is read where it's drawn.
        style.onExternalChange = { old, new ->
            val changed = new.changed(old)
            if (Style.THEME.key in changed || Style.BACKGROUND.key in changed) scope.launch { themes.followStyle() }
        }
        // foot.ini follows the terminal settings, from the Style menu or the file alike.
        scope.launch {
            snapshotFlow { style.style[Style.TERMINAL_FONT] to style.style[Style.TERMINAL_TEXT] }.drop(1).collect { terminalFont.write() }
        }
        androidApps.start()
        // Linux apps' icons follow a theme or icon style change too, like Android's (Powback/PowOS#4: Bold Brew and
        // every other Linux app kept its own colors).
        scope.launch {
            snapshotFlow { linuxIconPalette() }.drop(1).collectLatest { palette ->
                for ((id, bmp) in HashMap(linuxOriginals)) {
                    val img = withContext(Dispatchers.Default) { linuxThemed(bmp, palette) }
                    if (id in linuxIcons) linuxIcons[id] = img
                }
            }
        }
        // PowOS rooted mode: the theme goes to the PowOS desktop and Android too (SystemTheme); once per change.
        if (RootedGuest.enabled) {
            scope.launch {
                snapshotFlow { if (style.style[Style.SYSTEM_THEME]) Palette.current else null }.collectLatest { palette ->
                    palette ?: return@collectLatest
                    val key = SystemTheme.key(palette).hashCode().toString()
                    if (prefs.getString(SYSTEM_THEME_KEY, null) == key) return@collectLatest
                    if (withContext(Dispatchers.IO) { SystemTheme.apply(palette) }) prefs.edit().putString(SYSTEM_THEME_KEY, key).apply()
                }
            }
        }
        // Omarchy's Super bindings inside Linux windows; the home screen handles its own (see MainActivity).
        keyboard.onShortcut = { code ->
            when (code) {
                KeyEvent.KEYCODE_ENTER -> true.also { terminal(null, "Terminal") }
                KeyEvent.KEYCODE_W -> wm.focused?.let { wm.close(it) } != null
                else -> false
            }
        }
        // A terminal shown again after the text size changed catches up, with foot's own zoom keys.
        wm.created = { window -> if (followsTerminalFont(window.appId)) terminalFont.track(window) }
        wm.focusGained = { window -> wm.zoom(window, terminalFont.catchUp(window)) }
        wm.openAppWindow = { handle ->
            // Recents uses the activity's manifest label, not the task description's; see the aliases in the manifest.
            val window = wm.windowByHandle(handle)
            val name = window?.let { displayName(it.appId, it.title) }
            val activity =
                when (name) {
                    "Terminal" -> "TerminalWindow"
                    "btop" -> "BtopWindow"
                    else -> agentOf(window?.appId.orEmpty(), name)?.windowAlias ?: "LinuxWindowActivity"
                }
            context.startActivity(
                Intent()
                    .setClassName(context, "dev.omalauncher.$activity")
                    .setData(Uri.parse("omarchy://window/$handle"))
                    .addFlags(
                        Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_NEW_DOCUMENT or
                            Intent.FLAG_ACTIVITY_MULTIPLE_TASK,
                    ),
            )
        }
    }

    /** The launcher first (it never waits for Linux), then Linux if it's installed or an install was started. */
    fun start() {
        if (started) return
        started = true
        // The lock screen's face: PowOS's, over Android's (shell/LockFace.kt).
        dev.omalauncher.shell.LockFace.start(context)
        // Every PowOS (rooted or not): a game's window task asks for its screen's fastest refresh rate while in front
        // (PowosWindowActivity.gameRefresh - ColorOS's own policy gives com.powos.app 60 Hz).
        andro.marchy.PowosWindowActivity.isGame =
            java.util.function.Predicate { id ->
                dev.omalauncher.shell.WebWindows.isGame(
                    id,
                    runCatching { dev.omalauncher.system.RunningApps.linuxAppOf(linuxApps.toList(), id)?.categories }.getOrNull(),
                )
            }
        // Rooted PowOS: a game in front gets the big cores' full clocks, a uclamp floor and the prime core for its frame
        // loop (shell/GameBoost.kt), back as it was when it leaves the front.
        if (RootedGuest.enabled) {
            // A dragged window: SurfaceFlinger on the big cores and a GPU clock floor for as long as the drag lasts.
            dev.omalauncher.shell.DisplayBoost.start(context)
            dev.omalauncher.shell.GameBoost.start(context) { id ->
                runCatching { dev.omalauncher.system.RunningApps.linuxAppOf(linuxApps.toList(), id)?.categories }.getOrNull()
            }
        }
        scope.launch {
            withContext(Dispatchers.IO) {
                LauncherData.migrate(context)
                launcherFiles.sync()
                agents.load()
            }
            themes.load()
            style.start()
            widgets.start()
            // On the first-run screen the download is the screen's job, with progress.
            if (launcherReady) scope.launch { themes.ensureRelease() }
            // Rooted PowOS: the terminal tiles' services start too (onRootedReady).
            // No root: the PowOS image the engine installed is the widgets' Linux (onEngineReady).
            if (bootstrap.wanted || RootedGuest.enabled || EngineGuest.enabled) runLinux { bootstrap.run() } else bootstrap.run()
        }
    }

    /** The first-run screen is done; the home screen shows from now on, while the rest of the themes download. */
    fun finishWelcome() {
        prefs.edit().putBoolean(SETUP_DONE, true).apply()
        launcherReady = true
        scope.launch { themes.ensureRelease() }
    }

    /** Installs Linux in the background, with [agents]; progress shows in [Bootstrap.state] and the notification. */
    fun installLinux(agents: List<Agent>) = runLinux { bootstrap.install(agents) }

    /** Continues a failed install, or a failed update of an installed system. */
    fun retryLinux() = runLinux { bootstrap.run() }

    /**
     * PowOS: re-reads whether PowOS is installed. The engine installs it in its own activity, so the home
     * screen checks again whenever it comes back (MainActivity.onResume); otherwise it keeps offering the
     * install. Only the state: Omalauncher's own Linux services (onLinuxReady: its compositor, proot
     * helpers, Linux app scan) target its proot system and stay off until they run on PowOS (phase 2).
     */
    fun refreshLinuxState() {
        if (linuxJob?.isActive == true) return
        scope.launch {
            bootstrap.run()
            // No root: the engine just installed the PowOS image - its widgets start now, not at the next app start.
            if (EngineGuest.enabled) onEngineReady()
        }
    }

    /** Runs [work] with the foreground service up, so it goes on outside the app; then starts Linux if it's installed. */
    private fun runLinux(work: suspend () -> Unit) {
        if (linuxJob?.isActive == true) return
        linuxJob =
            scope.launch {
                setService(true)
                withContext(Dispatchers.IO) {
                    if (!prepared) {
                        proot.prepare()
                        prepared = true
                    }
                }
                work()
                // PowOS: Omalauncher's own Linux services target its proot system; off until phase 2 (see refreshLinuxState).
                when {
                    bootstrap.isInstalled && !POWOS -> onLinuxReady()
                    // The engine's SessionService keeps the process alive then; no second notification.
                    RootedGuest.enabled -> onRootedReady().also { setService(false) }
                    EngineGuest.enabled -> onEngineReady().also { setService(false) }
                    else -> setService(false)
                }
            }
    }

    /**
     * Deletes Linux: its apps, agents, packages and home. Themes, widgets and
     * the home screen stay; widgets that need Linux turn back into placeholders.
     */
    fun removeLinux() {
        if (!bootstrap.isInstalled || linuxJob?.isActive == true) return
        linuxJob =
            scope.launch {
                linux = false
                widgets.linuxChanged(false)
                audio.stop()
                withContext(Dispatchers.IO) { proot.killAll() }
                bootstrap.remove()
                withContext(Dispatchers.IO) {
                    updates.forget()
                    agents.load()
                }
                gpu.turnOff()
                linuxApps.clear()
                linuxIcons.clear()
                linuxMasks.clear()
                setService(false)
            }
    }

    /** The foreground service keeps the process, and with it Linux, alive; only while Linux is installed or installing. */
    private fun setService(on: Boolean) {
        val intent = Intent(context, LinuxService::class.java)
        // Android 12+ refuses a foreground service started from the background; the work then goes on without it.
        if (on) startService(intent) else context.stopService(intent)
    }

    /**
     * A plain start while the app may (it is in front: the launcher, the install page), and the service makes itself
     * foreground in onStartCommand: startForegroundService's 5-10 s deadline killed the process when the main thread
     * was busy at the first start after `pm clear` (emulator 11-04: ForegroundServiceDidNotStartInTimeException, twice).
     * From the background a plain start throws, and the foreground start is the only one allowed.
     */
    private fun startService(intent: Intent) {
        runCatching { context.startService(intent) }
            .recoverCatching { context.startForegroundService(intent) }
            .onFailure { Log.w(TAG, "cannot start the service", it) }
    }

    /** Guest configs follow the theme and the installed agents; only while there is a guest. */
    private fun syncGuest() {
        if (linux) provisioner.sync()
    }

    /** Whether the bridges and the Wayland server are up; they run until the process ends, even if Linux is removed. */
    private var servicesStarted = false

    private suspend fun onLinuxReady() {
        if (linux) return
        if (!servicesStarted) {
            startServices()
            withContext(Dispatchers.IO) {
                proot.procShim.start()
                openBridge.start()
            }
        } else {
            // Linux installed again: its new home has no foot-font.ini yet.
            terminalFont.write()
        }
        linux = true
        // The recent apps strip on home lists Linux apps before the app list is ever opened.
        scope.launch { refreshApps() }
        // Themes picked without Linux are written into the guest now.
        themes.renderGuest()
        withContext(Dispatchers.IO) {
            provisioner.sync()
            audio.start()
            synchronized(server) { server.input.setKeymap(proot.keymap.path) }
            agents.load()
        }
        widgets.linuxChanged(true)
        refreshApps()
        withContext(Dispatchers.IO) { updates.load() }
        scope.launch {
            // Update steps that need the network; the home screen doesn't wait for them.
            bootstrap.runBacklog()
            updates.check()
        }
        // Apps render in software until the GPU passed its check on this system build.
        scope.launch { gpu.recheck() }
    }

    /** The Wayland server, its output and the clipboard; once per process (they run until it ends). */
    private suspend fun startServices() {
        if (servicesStarted) return
        servicesStarted = true
        updateOutput()
        synchronized(server) { server.selection.system = AndroidClipboard(context, server::clipboardChanged) }
        context.registerComponentCallbacks(
            object : ComponentCallbacks {
                override fun onConfigurationChanged(newConfig: Configuration) = updateOutput()

                @Deprecated("Deprecated in Java")
                override fun onLowMemory() = Unit
            },
        )
        withContext(Dispatchers.IO) {
            runCatching { server.start() }.onFailure {
                // HACK: rooted, the server's socket can't be made - a priv_app may not create sock_files in its data -
                // and nothing needs it there (PowOS's windows draw on KWin's display, terminals are PtyTerminal), so the
                // rest of the rooted start (the session's shells, every widget that runs in it) goes on without it.
                // Real fix: priv_app sock_file rules in the PowOS system module's sepolicy, or an abstract socket.
                if (!RootedGuest.enabled) throw it
                Log.w(TAG, "Wayland server not started (rooted: not needed)", it)
            }
        }
    }

    /** Terminals run in the PowOS session (rooted mode); see [RootedGuest]. */
    private var rootedTerminals by mutableStateOf(false)

    /** PowOS on a rooted phone is this launcher's Linux: its apps are [linuxApps], its sessions the terminals'. */
    val powosSession: Boolean get() = !linux && rootedTerminals

    /**
     * PowOS on a rooted phone: of Omalauncher's own Linux services only the Wayland server, for the terminal tiles,
     * whose foot runs in the PowOS desktop session (RootedGuest) - Omalauncher's proot system isn't installed, and
     * PowOS's packages and updates are PowOS's (never pacman from here).
     */
    private suspend fun onRootedReady() {
        if (rootedTerminals) return
        startServices()
        withContext(Dispatchers.IO) {
            // The keymap Wayland clients get; PowOS's xkbcommon compiles it, once.
            if (!proot.keymap.exists()) {
                val out = StringBuilder()
                if (RootedGuest.run("xkbcli compile-keymap --layout us 2>/dev/null || /usr/lib/xkbcommon/xkbcli-compile-keymap --layout us") { out.appendLine(it) } == 0) {
                    writeAtomically(proot.keymap, out.toString().toByteArray() + 0)
                }
            }
            synchronized(server) { server.input.setKeymap(proot.keymap.path) }
        }
        rootedTerminals = true
        RootedGuest.runDir = File(context.filesDir, "run")
        widgets.terminalsChanged(true)
        // Widgets' commands, streams and actions run in the PowOS session too (GuestShell, Streams): PowOS is their Linux.
        widgets.linuxChanged(true)
        // PowOS's apps in the drawer, search and Android's shortcuts.
        refreshApps()
        watchPowosApps()
    }

    /**
     * PowOS without root, its image installed: the widgets' commands, streams and actions run in it ([EngineGuest]).
     * Only that - Omalauncher's own Linux services (onLinuxReady: its Wayland server, pacman, provisioner) target its
     * proot Arch, which PowOS never installs. Before this nothing called linuxChanged on a non-rooted phone, so every
     * widget with a command stayed an empty tile.
     */
    private fun onEngineReady() {
        widgets.linuxChanged(true)
        // SpacetimeDB + the App API in the image, the APK's apps' modules published: the islands' data (EngineServices).
        EngineServices.start(context)
        if (rootedTerminals) return
        // The rest as rooted (onRootedReady), through Guest: terminal tiles and the Terminal app on a pty in the image
        // (PtyTerminal: no Wayland server needed), PowOS's apps in the drawer (powos-apps-export in the image writes
        // run/powos-apps, the same dir the rooted session does), app and game launches as tasks or on the desktop.
        rootedTerminals = true
        RootedGuest.runDir = File(context.filesDir, "run")
        widgets.terminalsChanged(true)
        scope.launch { refreshApps() }
        watchPowosApps()
    }

    private var appsWatch: android.os.FileObserver? = null

    /**
     * Rooted mode: the drawer follows the session's app list without polling. powos-apps-watch reruns powos-apps-export
     * on KSycoca's change signal; the export's last step renames icons/.icon-names into place (after apps.tsv and the
     * icons), so that rename means "a complete list": read it again, without exporting again.
     */
    private fun watchPowosApps() {
        if (appsWatch != null) return
        val icons = File(RootedGuest.runDir ?: return, "powos-apps/icons").apply { mkdirs() }
        appsWatch =
            object : android.os.FileObserver(icons, MOVED_TO) {
                override fun onEvent(
                    event: Int,
                    path: String?,
                ) {
                    if (path == ".icon-names") scope.launch { reloadPowosApps() }
                }
            }.also { it.startWatching() }
    }

    /** Turns GPU acceleration on (installing and checking the driver) or off, for Linux apps started from then on. */
    fun setGpu(on: Boolean) {
        if (!linux) return
        if (on) scope.launch { gpu.turnOn() } else gpu.turnOff()
    }

    /** Runs every pending update (packages and agents); the drawer then lists what changed. */
    fun updateSystem() {
        scope.launch {
            updates.updateAll()
            refreshApps()
        }
    }

    /**
     * Tells Wayland clients the screen's size and scale; they get it again on
     * rotation, a density change or a new Android font size, which also sizes
     * the terminal font.
     */
    private fun updateOutput() {
        val metrics = context.resources.displayMetrics
        val mmPerPx = 25.4f / metrics.xdpi
        val scale = outputScale()
        server.updateOutput(
            OutputInfo(
                metrics.widthPixels,
                metrics.heightPixels,
                scale,
                (metrics.widthPixels * mmPerPx).toInt(),
                (metrics.heightPixels * mmPerPx).toInt(),
            ),
        )
        terminalFont.update(metrics.density, context.resources.configuration.fontScale, scale, metrics.widthPixels)
    }

    /** wl_output scales are integers, so the density rounds down (2.625 -> 2); [TerminalFont] makes up the rest. */
    private fun outputScale() =
        context.resources.displayMetrics.density
            .toInt()
            .coerceIn(1, 4)

    /** Re-runs update steps that failed, e.g. offline; see [Bootstrap.updates]. */
    fun retryUpdates() {
        if (linux) scope.launch { bootstrap.runBacklog() }
    }

    /**
     * Launcher screens showing now: the home screen and Linux windows. Guest
     * helpers that only matter on screen (the /proc stand-ins) pause at zero.
     */
    private var screens = 0

    fun screenStarted() {
        if (screens++ == 0) proot.procShim.setActive(true)
        // Only checks when the last check is hours old; see SystemUpdates.
        if (linux) scope.launch { updates.check() }
        // PowOS's pull updates (no root: the app, the shell, the image's packages from the store), at most every 6 h.
        dev.omalauncher.upgrade.PowosUpdates.maybeRun(context)
    }

    fun screenStopped() {
        screens = (screens - 1).coerceAtLeast(0)
        if (screens == 0) proot.procShim.setActive(false)
    }

    /** Rescans .desktop entries; the list only changes (and recomposes) when entries do. */
    suspend fun refreshApps() = loadApps(export = true)

    /** PowOS's list was just written (watchPowosApps): read it again without exporting it again. */
    private suspend fun reloadPowosApps() = loadApps(export = false)

    private suspend fun loadApps(export: Boolean) {
        // Rooted mode: PowOS's own apps, as its menu has them (powos-apps-export writes them to the run dir).
        val powos = !linux && rootedTerminals
        if (!linux && !powos) return
        val apps = withContext(Dispatchers.IO) { readApps(powos, export) }
        if (apps != linuxApps.toList()) {
            linuxApps.clear()
            linuxApps += apps
        }
        // And as Android's own shortcuts: the most used on the PowOS icon, pinned ones kept up to date.
        if (powos) withContext(Dispatchers.IO) { PowosShortcuts.publish(context, apps) { usage.score("l:" + it.id) } }
        loadLinuxIcons(apps, powos)
    }

    /** The guest's entries (no-root Linux), or PowOS's list ([export]: written anew first). On the IO dispatcher. */
    private fun readApps(
        powos: Boolean,
        export: Boolean,
    ): List<LinuxApp> {
        if (!powos) return loadLinuxApps(proot)
        if (export) Guest.run("powos-apps-export")
        return loadPowosApps(File(RootedGuest.runDir ?: return emptyList(), "powos-apps"))
    }

    /** [apps]' icons not loaded yet, and the gone apps' ones dropped. */
    private suspend fun loadLinuxIcons(
        apps: List<LinuxApp>,
        powos: Boolean,
    ) {
        val ids = apps.mapTo(HashSet()) { it.id }
        linuxIcons.keys.retainAll(ids)
        linuxMasks.keys.retainAll(ids)
        linuxOriginals.keys.retainAll(ids)
        val missing = apps.filter { it.icon != null && it.id !in linuxIcons }
        if (missing.isEmpty()) return
        val size = (52 * context.resources.displayMetrics.density).toInt()
        val palette = linuxIconPalette()
        val loaded =
            withContext(Dispatchers.IO) {
                missing.mapNotNull { app ->
                    val file = (if (powos) File(app.icon!!).takeIf { it.isFile } else resolveLinuxIcon(proot.rootfs, app.icon!!)) ?: return@mapNotNull null
                    decodeIcon(file, size)?.let { LoadedLinuxIcon(app.id, it, linuxThemed(it, palette), bitmapMask(it).asImageBitmap()) }
                }
            }
        for (l in loaded) {
            linuxOriginals[l.id] = l.original
            linuxIcons[l.id] = l.icon
            linuxMasks[l.id] = l.mask
        }
    }

    /** A pinned app's icon as the drawer shows it, or its silhouette; null until loaded, or if it has none. */
    fun shortcutIcon(
        shortcut: Shortcut,
        mono: Boolean,
    ): ImageBitmap? {
        shortcut.component?.let { androidAppKey(it, shortcut.profile) }?.let { return if (mono) androidApps.masks[it] else androidApps.icons[it] }
        val id = shortcut.linux?.id ?: return null
        return if (mono) linuxMasks[id] else linuxIcons[id]
    }

    /** Wayland app_id -> name for windows we started, so their Android tasks get a proper label. */
    private val launchedNames = ConcurrentHashMap<String, String>()

    /** Wayland app_id -> the agent running in it, for sessions not named after their agent ("New app"). */
    private val launchedAgents = ConcurrentHashMap<String, Agent>()

    /** Whether a window's foot takes its size from foot.ini, as its own terminals, plain foot and most tiles do. */
    private fun followsTerminalFont(appId: String) =
        when {
            appId == "foot" -> true
            launchedNames.containsKey(appId) -> !terminalFont.hasOwnSize(appId)
            appId.startsWith(TerminalTiles.APP_ID_PREFIX) -> !terminals.hasOwnFont(appId)
            else -> false
        }

    /**
     * Opens [command] (or a shell) in a terminal named [name]. Each gets its own
     * foot app_id, so Recents shows "Grok" or "btop" rather than one "foot" per window.
     * An [agent] session gets the agent's logo and Recents entry whatever it's named.
     */
    fun terminal(
        command: String?,
        name: String,
        agent: Agent? = null,
    ) {
        // PowOS rooted mode: a PowOS terminal the launcher draws, as its own task (folded, the desktop isn't there).
        if (!linux && rootedTerminals) {
            PowosTerminalActivity.open(context, command, name)
            return
        }
        if (!linux) {
            linuxWanted = true
            return
        }
        // Per agent, so a Claude and a Grok "New app" don't share an app_id.
        val slug = if (agent == null || agent.name == name) name else "${agent.bin} $name"
        val appId = "omarchy." + slug.lowercase().replace(Regex("[^a-z0-9]+"), "-").trim('-')
        launchedNames[appId] = name
        if (agent != null) launchedAgents[appId] = agent
        val args = command?.let { " -e bash -c " + shellQuote(it) }.orEmpty()
        launch("foot --app-id=$appId${terminalFont.optionFor(appId, command)}$args")
    }

    /** Opens a pinned app from the home screen. A Linux one runs its current desktop entry, which an update may have changed. */
    fun open(shortcut: Shortcut) {
        shortcut.linux?.let { pinned -> launch(linuxApps.firstOrNull { it.id == pinned.id } ?: pinned) }
        shortcut.component?.let { androidApps.open(it, shortcut.profile) }
    }

    /** [onFailed]: it couldn't start (rooted: its command ended with no window, or never ran), with why, on the launch thread. [onTask]: its window opened as its own task, not in home. */
    fun launch(
        app: LinuxApp,
        onTask: () -> Unit = {},
        onFailed: (String) -> Unit = {},
    ) {
        // Our own Files app: open it directly rather than round-tripping through the guest.
        if (app.exec == FILES_COMMAND) return openFiles()
        // Plasma itself, as an app: its full desktop (the "PowOS" activity), nothing started in the session.
        if (app.exec == PLASMA_COMMAND) return showDesktop()
        if (app.terminal) return terminal(app.exec, app.name)
        // PowOS rooted mode: like a phone app, its window as its own Android task (KWin exports it), not the desktop.
        if (!linux && rootedTerminals) return openRooted(app, onTask, onFailed)
        // Like an Android icon: an app that already has a window comes back to it. Single-instance
        // apps would otherwise just exit on a second launch, showing nothing. Quickshell apps (App Finder)
        // all share the app_id org.quickshell, so their window title, which is their name, decides.
        wm.appWindows
            .firstOrNull { (it.appId.isNotEmpty() && app.matches(it.appId)) || it.title.equals(app.name, ignoreCase = true) }
            ?.let { if (bringToFront(it)) return }
        launch(app.exec)
    }

    /**
     * Rooted mode: [app] in its own Android task (RootedGuest.openAsTask) - its window if it has one, else it starts.
     * Where it can't be a task (no window tasks yet, a window KWin doesn't export), the desktop comes up to show it.
     */
    private fun openRooted(
        app: LinuxApp,
        onTask: () -> Unit,
        onFailed: (String) -> Unit,
    ) {
        Log.i(TAG, "open as task: ${app.id}")
        // Its launch window at once, where its window will be (LaunchWindows): the app's first window becomes it.
        val ids = (listOfNotNull(app.id, app.wmClass) + app.aliases).filter { it.isNotBlank() }.toTypedArray()
        // Web windows on (docs/WEB_WINDOWS.md S6): the window opens as home's web window when KWin opens it - no task.
        val web = andro.marchy.WebWindowSource.wanted()
        if (!web && !andro.marchy.WindowTasks.hasWindow(ids)) andro.marchy.LaunchWindows.open(context, app.id, ids, app.name)
        // The Plasma desktop covers home (the first install ends on it; a launch from the dock/search/bridge while it is
        // in front): home's window has no surface while stopped, so its web window had nowhere to hang ("home's surface
        // refused a child") and KWin's window fell back to a bare task over the desktop - maximized, no PowOS frame, no
        // tap keyboard (emulator 11-04, no root and rooted alike). Home comes to the front first: the window opens in it.
        if (homeFirst(web, andro.marchy.WindowTasks.desktopCoversHome())) showHome()
        thread(name = "guest-open", isDaemon = true) {
            val outcome = LaunchOutcome()
            val log: (String) -> Unit = { line ->
                Log.i(TAG, "[${app.id.take(24)}] $line")
                outcome.line(line)
            }
            val desktop = {
                andro.marchy.LaunchWindows.done(app.id)
                showDesktopFor(app.id)
            }
            val code = runCatching { Guest.openAsTask(Guest.TaskApp(app.id, app.wmClass, app.exec), desktop, log) }.getOrElse { e -> outcome.error(e); -1 }
            Log.i(TAG, "exited $code: ${app.exec}")
            outcome.failure(code)?.let { why ->
                Log.w(TAG, "launch failed: ${app.id}: $why")
                runCatching { onFailed(why) }
            }
            // Web windows on, yet its window is a task: a full-screen game covers home. Home's placeholder isn't its window.
            if (openedOutsideHome(web, code, andro.marchy.WindowTasks.hasWindow(ids))) runCatching { onTask() }
            // Its window's "open" may still be on its way from KWin: a moment, then a launch window still waiting goes.
            Thread.sleep(LAUNCH_GRACE_MS)
            andro.marchy.LaunchWindows.done(app.id)
        }
    }

    /** Moves [window]'s Android task to the front; false if it has none (yet). */
    private fun bringToFront(window: XdgToplevel): Boolean {
        val handle = wm.handleOf(window) ?: return false
        val task =
            context.getSystemService(ActivityManager::class.java).appTasks.firstOrNull {
                runCatching { it.taskInfo?.baseIntent?.data?.lastPathSegment }.getOrNull() == handle
            } ?: return false
        // The task may have gone since it was listed.
        return runCatching { task.moveToFront() }.isSuccess
    }

    /** The name to show for a Linux window: launch name, then .desktop entry, then its title. */
    fun displayName(
        appId: String,
        title: String,
    ): String {
        launchedNames[appId]?.let { return it }
        linuxApps.firstOrNull { it.matches(appId) }?.let { return it.name }
        return title.ifEmpty { appId.ifEmpty { "Linux" } }
    }

    /** The agent running in a Linux window: one started for it, or one named after it. */
    fun agentOf(
        appId: String,
        name: String?,
    ): Agent? = launchedAgents[appId] ?: AGENTS.firstOrNull { it.name == name }

    /** The drawer icon of the app called [name] (an agent's logo, say); null until loaded, or if it has none. */
    fun iconNamed(name: String): ImageBitmap? = linuxApps.firstOrNull { it.name == name }?.let { linuxIcons[it.id] }

    /** Brings PowOS home (the web shell, .HomeShell) to the front: where web windows live. */
    private fun showHome() {
        Log.i(TAG, "home to the front: the desktop covered it, the window opens as home's web window")
        runCatching {
            context.startActivity(
                // The launcher's alias itself (as ShellActivity.toHome): rooted, a package HOME intent may open the desktop's alias.
                Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_HOME)
                    .setComponent(android.content.ComponentName(context, "andro.marchy.HomeShell"))
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            )
        }.onFailure { Log.w(TAG, "home to the front failed: $it") }
    }

    /** Brings the PowOS desktop to the front, also folded (on the cover screen), to show an app just opened there. */
    fun showDesktop() = andro.marchy.MainActivity.show(context)

    /**
     * A launch of [what] that powos-open-task didn't show as its own task ("desktop": no window tasks, KWin off the
     * session bus, no window in time): the Plasma desktop comes up to show it - only where KWin's desktop is where
     * its window goes ([desktopShowsLaunch]). With web windows on, KWin exports every new window itself (its "open",
     * over the window-tasks socket, not D-Bus) and home's page makes it a web window; the desktop brought up over
     * home instead took the window ("stays on the desktop": the user 11-08, "it just opens the version on the Plasma
     * desktop instead of as an app natively" - Steam, Dolphin, Kate, Besiege, since the session bus lost KWin).
     */
    private fun showDesktopFor(what: String) {
        if (desktopShowsLaunch(andro.marchy.WebWindowSource.wanted(), andro.marchy.WindowTasks.desktopModeActive())) {
            showDesktop()
        } else {
            Log.i(TAG, "launch $what: not on the Plasma desktop - web windows take its window when KWin opens it")
        }
    }

    /** Opens the Files app, at [path] (a guest path) if given. */
    fun openFiles(path: String? = null) {
        context.startActivity(
            Intent(context, FilesActivity::class.java)
                .putExtra(FilesActivity.EXTRA_PATH, path)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
        )
    }

    /** Starts a command inside the guest; its output goes to logcat. Returns at once; [onExit] runs on the launch thread. */
    fun launch(
        command: String,
        onExit: () -> Unit = {},
    ) {
        val rooted = !linux && rootedTerminals
        if (!linux && !rooted) {
            linuxWanted = true
            onExit()
            return
        }
        Log.i(TAG, "launch: $command")
        // A Steam game (the games widget's steam://rungameid/<appid>), rooted: like the drawer, its window in its own
        // task - powos-open-task resumes a running (maybe frozen) game at once and shows its window, a cold start's
        // window when it comes; the desktop only where it can't be a task.
        val game = if (rooted) STEAM_GAME.find(command)?.groupValues?.get(1) else null
        // Rooted mode: it opens on the PowOS desktop (RootedGuest), which comes to the front to show it - unless web
        // windows take its window ([showDesktopFor]: a terminal's foot window is home's web window, not Plasma's).
        if (rooted && game == null) showDesktopFor(command.take(24))
        thread(name = "guest-launch", isDaemon = true) {
            val log: (String) -> Unit = { Log.i(TAG, "[${command.take(24)}] $it") }
            val code =
                runCatching {
                    when {
                        game != null -> Guest.openAsTask(Guest.TaskApp("steam_app_$game", null, command), { showDesktopFor("steam_app_$game") }, log)
                        rooted -> Guest.launch(command, command, log) // runs on: never the app's pipe
                        else -> proot.run("exec $command", log)
                    }
                }.getOrElse { -1 }
            Log.i(TAG, "exited $code: $command")
            onExit()
        }
    }

    /**
     * A rooted launch's output (stderr merged in), for "couldn't start: <why>": powos-open-task's "failed" status (its
     * command ended with no window: exit 3) and the command's last words - not Qt's locale notice every KDE app prints.
     */
    private class LaunchOutcome {
        private val last = ArrayDeque<String>()
        private var failed: String? = null

        fun line(line: String) {
            when {
                line.startsWith(OPEN_FAILED) -> failed = "It ${line.removePrefix(OPEN_FAILED).trimStart(':', ' ')} with no window"
                line.startsWith("powos-open-task:") || LAUNCH_NOISE.containsMatchIn(line) || line.isBlank() -> {}
                else -> {
                    last.addLast(line.trim().take(200))
                    if (last.size > 3) last.removeFirst()
                }
            }
        }

        fun error(e: Throwable) {
            failed = "It didn't run (${e.message})"
        }

        /** Why nothing will show, or null: 0/2 are powos-open-task's task/desktop; anything else is the helper's own end
         * (powos-run found no session: 1, su refused, ...). */
        fun failure(code: Int): String? {
            if (failed == null && (code == 0 || code == 2)) return null
            return listOfNotNull(failed ?: "It ended (exit $code)", last.lastOrNull()).joinToString(": ")
        }
    }

    companion object {
        private const val TAG = "runtime"
        private const val LAUNCH_GRACE_MS = 3000L

        /**
         * A PowOS launch brings home to the front first: web windows take the app's window ([webWindows]) and the
         * Plasma desktop covers home ([desktopCoversHome]; not desktop mode, where KWin's desktop holds every window).
         */
        internal fun homeFirst(
            webWindows: Boolean,
            desktopCoversHome: Boolean,
        ) = webWindows && desktopCoversHome

        /**
         * A launch home's page waits for ([webWindows]) whose window was shown (powos-open-task's exit [code] 0) as a
         * task of its own ([hasTask]): KWin exported it while a full-screen game covered home. The page's placeholder
         * has to go, or every later tap only raises it (12-23 19:07-19:39: Kate and Dolphin never started again).
         */
        internal fun openedOutsideHome(
            webWindows: Boolean,
            code: Int,
            hasTask: Boolean,
        ) = webWindows && code == 0 && hasTask

        /**
         * A launch that isn't its own task shows the Plasma desktop only where its window goes there: no web windows
         * (folded, off) or desktop mode (KWin's desktop holds every window). Web windows on: never - the window is
         * home's web window (docs/WEB_WINDOWS.md: every window lives in the PowOS web UI, Plasma is an app).
         */
        internal fun desktopShowsLaunch(
            webWindows: Boolean,
            desktopMode: Boolean,
        ) = !webWindows || desktopMode

        /** powos-open-task's status for a command that ended with no window (session/powos-open-task). */
        private const val OPEN_FAILED = "powos-open-task: failed"

        /** Output that says nothing about why a launch failed (Qt's locale notice, Solid's missing UDisks2). */
        private val LAUNCH_NOISE = Regex("""Detected locale|Qt depends on a UTF-8|reconfigure your locale|^for more information|kf\.solid\.backends""")
        private val STEAM_GAME = Regex("""steam://rungameid/(\d+)""")
        private const val SETUP_DONE = "setup_done"
        private const val SYSTEM_THEME_KEY = "system_theme_applied"
    }
}

/** A Linux app's icon as loaded: its file's own pixels, as drawn (themed or not), and its silhouette. */
private class LoadedLinuxIcon(
    val id: String,
    val original: android.graphics.Bitmap,
    val icon: ImageBitmap,
    val mask: ImageBitmap,
)
