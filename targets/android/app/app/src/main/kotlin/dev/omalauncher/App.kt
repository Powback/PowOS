package dev.omalauncher

import android.app.Application
import dev.omalauncher.linux.RootedGuest
import java.io.File

class App : Application() {
    val runtime by lazy { Runtime(this) }

    override fun onCreate() {
        super.onCreate()
        // The device window check's own app (shell/WindowCheckActivity.kt) runs in its own process: nothing of PowOS's.
        if (Application.getProcessName().endsWith(dev.omalauncher.shell.WindowCheckActivity.PROCESS_SUFFIX)) return
        // The screen stays on while a dictation or a voice conversation records (ui/MicOwner.kt).
        dev.omalauncher.ui.MicScreen.app = this
        // PowOS windows (KWin's, WindowTasks) float on the unfolded home like Android apps. Set here, before the
        // session's service connects to KWin - set lazily (by Runtime) KWin's "caps" could come first and it was never
        // told to open new windows as tasks.
        // And PowOS's own updates for the Linux side (the desktop's update widget, `powos update status|now`): the
        // state in run/powos-updates.json, a run on android-request's "update". Set before the session's service
        // writes the verbs file, like the launcher's.
        if (Application.getProcessName() == packageName) {
            // The web windows' ring log (files/window-log.txt): their events outlive logcat's ~30 s (shell/WindowLog.kt).
            dev.omalauncher.shell.WindowLog.init(filesDir)
            floatingWindows()
            powosUpdates()
            // Every .pow site as a launcher app, kept in sync with PowStation's catalog (WebApps; the user 11-23).
            dev.omalauncher.shell.WebApps.start(this)
            // The wake word listens again after the app restarts, when Settings > voice has it on (docs/VOICE.md).
            dev.omalauncher.wake.WakeWordService.sync(this)
        }
        // SystemUI's binding to the recents service (and with it the gesture input) back after the process dies.
        dev.omalauncher.system.RecentsWatchdog.start(this)
        // The smart glasses: reconnect if they were connected when the app last ran; `powos glasses`'s commands. In the
        // main process only (the engine's ":restart" runs this too): one process owns the BLE link.
        if (Application.getProcessName() == packageName) dev.omalauncher.glasses.Glasses.init(this)
        // Which apps run (the dot under their icons): Android's tasks, and the PowOS session's apps where it runs.
        if (Application.getProcessName() == packageName) dev.omalauncher.system.RunningApps.start(this, File(filesDir, "run").takeIf { RootedGuest.enabled })
        // PowOS AI's agents reach the user whenever the app runs (the PowOS session keeps it alive), not only once the
        // launcher has been opened: their notifications with inline replies (AgentMail).
        // No root, the PowOS image installed: agent mail, the manager's wake and the agents' spool from the image's
        // session the same way (its XDG_RUNTIME_DIR is the same run/ dir); the rooted-only bridges below stay rooted.
        // Links from PowOS Linux (xdg-open, $BROWSER, powos-android-open) open in Android's default browser - rooted
        // (the session's /run/powos-app is files/run) and no root alike (the image's XDG_RUNTIME_DIR is files/run too):
        // the no-root Sign in to Claude's `claude auth login` opens claude.ai's login through it. Started whether or not
        // the image is installed yet (the first install's sign-in runs in this same process); an idle FileObserver.
        if (Application.getProcessName() == packageName) dev.omalauncher.linux.OpenSpool.start(this, File(filesDir, "run"))
        startEngineWatchers()
        // PowOS's keyboard: the swipe keyboard from the PowApps store, kept at its latest build and made the default once
        // (system/DefaultKeyboard.kt); rooted and not alike. It runs in the main process only: one installer.
        dev.omalauncher.system.DefaultKeyboard.start(this)
        // The device agent (docs/DEVICES.md): Desk's Devices app sees this phone's battery/screen and can wake or ring
        // it. Without root the app serves it itself; a rooted phone's system tier runs lib/devices/powos-deviced.
        if (Application.getProcessName() == packageName && !RootedGuest.enabled) dev.omalauncher.devices.DeviceAgentHost.start(this)
        // Send to my device (docs/DEVICES.md "Clipboard and Send to"): what the owner's other devices sent here, as
        // notifications, and the share sheet's "Send to <device>" targets. Rooted and not alike: the app's own realm token.
        dev.omalauncher.devices.DropInbox.start(this)
        // The user's automations (automations/Automations.kt): alarms, places and receivers armed in the app, not the page.
        dev.omalauncher.automations.Automations.startApp(this)
        if (RootedGuest.enabled) {
            AgentMail.start(this, File(filesDir, "run"))
            // Desktop mode switched while the session runs: powos-shell's roles, Plasma's panels and Meta follow at once.
            andro.marchy.WindowTasks.desktopShellHook = java.util.function.Consumer { on -> desktopShell(on) }
            // Mail for the manager runs its turn in PowOS AI's chat, the user's next message not needed.
            PowosAiChat.startWake(this, File(filesDir, "run"))
            // Which agents run and what they do (the Agents view): the spool PowOS's agentsd writes, and the notification.
            AgentsSpool.start(this, File(filesDir, "run"))
            // The Plasma session's notifications in PowOS's shade and its clipboard both ways (powos-plasma-bridge);
            // the main process only (one reader of its spool; the engine's ":restart" runs this too).
            if (Application.getProcessName() == packageName) {
                PlasmaBridge.start(this, File(filesDir, "run"))
                andro.marchy.PowosWindowActivity.focusHook = Runnable { PlasmaBridge.pushClip(this) }
            }
            // The verify queue's status pill while it tests on the phone (tools/phone/verify/queue.sh).
            dev.omalauncher.shell.VerifyRun.start(this, File(filesDir, "run"))
        }
    }

    /** The Linux side's "update" request runs PowOS's update; its state published for it (see onCreate). */
    private fun powosUpdates() {
        andro.marchy.AndroidRequests.update = java.util.function.Consumer { dev.omalauncher.upgrade.PowosUpdates.maybeRun(this, force = true) }
        dev.omalauncher.upgrade.PowosUpdates.publish(this)
    }

    /** No root, the image installed: mail, the manager's wake and the agents' spool, as rooted (see onCreate). */
    private fun startEngineWatchers() {
        dev.omalauncher.linux.EngineGuest.init(this)
        if (RootedGuest.enabled || !dev.omalauncher.linux.Guest.enabled) return
        AgentMail.start(this, File(filesDir, "run"))
        PowosAiChat.startWake(this, File(filesDir, "run"))
        AgentsSpool.start(this, File(filesDir, "run"))
    }

    /** `powos-desktop-shell desktop on|off` in the PowOS session, off the caller's thread, one at a time; logged. */
    private fun desktopShell(on: Boolean) {
        desktopShellRunner.execute {
            val arg = if (on) "on" else "off"
            val out = StringBuilder()
            val code = runCatching { RootedGuest.run("powos-desktop-shell desktop $arg") { out.appendLine(it) } }.getOrElse { -1 }
            android.util.Log.i("PowosDesktop", "powos-desktop-shell desktop $arg: exit $code ${out.toString().trim().take(400)}")
        }
    }

    private val desktopShellRunner = java.util.concurrent.Executors.newSingleThreadExecutor()

    private fun floatingWindows() {
        val windows = dev.omalauncher.system.AppWindows
        // The Linux side's "open <package>" (the AI, scripts) and a PowOS window's task: a floating window unfolded.
        andro.marchy.AndroidRequests.openOptions = java.util.function.Function { windows.bundle(it) }
        // The desktop home inside Plasma (powos-shell, mode=desktop) opening the launcher: the one launcher overlay
        // (PullHost, pull.tsx) over the Plasma app - wide unfolded, its pill above the keyboard - as from home's pill.
        andro.marchy.AndroidRequests.launcher =
            java.util.function.BiConsumer { kind, how ->
                val k = if (kind == "ai") "ai" else "apps"
                val o = runCatching { org.json.JSONObject(how) }.getOrNull()
                android.os.Handler(android.os.Looper.getMainLooper()).post {
                    val pull = dev.omalauncher.system.PullHost.current
                    if (pull == null || !pull.open(k, o)) android.util.Log.w("PowosPull", "launcher from the desktop: no overlay host")
                }
            }
        // A PowOS window's task shown again (the launcher, the dock): to the front, floating if it was full screen.
        andro.marchy.WindowTasks.raiseTask =
            java.util.function.BiPredicate { c, id ->
                // A shell text field typing: KWin's "show again" (its activation, a focus of its own) mustn't raise and
                // focus a Linux window's task over the launcher's search; it stays where it is (true: no second task).
                if (dev.omalauncher.system.FreeformTasks.typing) true
                else dev.omalauncher.system.Tasks.open(c, id, windows.taskOptions(c, id, android.app.ActivityOptions.makeBasic()))
            }
        // A floating Linux window's app went full screen by itself (KWin "fullscreen"): its task covers the screen, then floats back.
        andro.marchy.WindowTasks.fullScreenTask =
            java.util.function.BiConsumer { id, on -> dev.omalauncher.system.WindowFrames.current?.appFullScreen(id, on) }
        // A Linux window that draws its own title bar (KWin "decor 0") gets no frame bar; its own bar's drag ("move") moves its task.
        andro.marchy.WindowTasks.barChanged = Runnable { dev.omalauncher.system.WindowFrames.current?.changed() }
        andro.marchy.WindowTasks.moveTask =
            java.util.function.BiPredicate { id, e -> dev.omalauncher.system.WindowFrames.current?.appMove(id, e) ?: false }
        // Its own bar's maximize/minimize (KWin "maximize"/"minimize"): the frame's own maximise (in place, a toggle) / minimise.
        andro.marchy.WindowTasks.maximiseTask =
            java.util.function.IntConsumer { id -> dev.omalauncher.system.WindowFrames.current?.maximise(id) }
        andro.marchy.WindowTasks.minimiseTask =
            java.util.function.IntConsumer { id -> dev.omalauncher.system.WindowFrames.current?.minimise(id) }
        // KWin opens every new application window as a floating task then (WindowTasks "export-new").
        andro.marchy.WindowTasks.setFloating(this, java.util.function.Predicate { windows.floating(it) })
    }
}
