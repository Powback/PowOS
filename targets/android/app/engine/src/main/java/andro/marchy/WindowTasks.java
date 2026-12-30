package andro.marchy;

import android.content.Context;
import android.content.Intent;
import android.net.LocalSocket;
import android.net.Uri;
import android.util.Log;

import java.io.DataInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/**
 * PowOS: the app's end of the window control channel - PowOS windows KWin shows as their own Android tasks
 * (docs/powos-window-tasks.md). A connection to the display daemon in the control role ("app"); the daemon relays
 * one-line messages to and from KWin: {@code open <id> <app id> <caption> [fullscreen]}, {@code title <id> <caption>},
 * {@code close <id>}, {@code android <package>}, {@code caps <words>}, {@code session <uuid> <id,id,...>},
 * {@code decor <id> 1|0} (KWin's title bar or the window's own, kwin 0026), {@code move <id>} (its own bar dragged) from KWin;
 * {@code closed <id>}, {@code focus <id>}, {@code hello 1}, {@code nodecor <id>} (KWin's border off, kwin 0038) to it
 * (tab-separated).
 *
 * Runs for the session's life (SessionService), reconnecting while the daemon or KWin restart.
 */
public final class WindowTasks {
    /**
     * Tells the running PowOS session the desktop mode changed (`powos-desktop-shell desktop on|off`, as the session
     * user - the app sets it, RootedGuest). FoldWatcher calls it once per settled change, on its own thread; it must
     * not block.
     */
    public static volatile java.util.function.Consumer<Boolean> desktopShellHook;

    private static final String TAG = "WindowTasks";
    // protocol.h
    private static final int CTRL_MSG_CONTROL_HELLO = 20;
    private static final int CTRL_MSG_CONTROL = 21;
    private static final int CONTROL_ROLE_APP = 1;
    private static final int CONTROL_MAX_PAYLOAD = 4096;

    private static volatile OutputStream out;
    /** What KWin said it understands ("caps": " size export-new "); empty for an older KWin, or not connected. */
    private static volatile String caps = "";
    /**
     * The running KWin's session ("session": a uuid per KWin process, kwin 0023), null while not told or for an older
     * KWin. Window ids restart at 1 with each KWin: a window task belongs to the session in its intent's data
     * (powos-window://id?session=uuid), and one of another session is finished, never shown or raised again.
     */
    static volatile String session;
    /** The "export-new" state KWin has (null: not told on this connection). */
    private static volatile Boolean exportNewSent;
    /**
     * The desktop's activities on screen (MainActivity and its home alias HomeDesktop, started..stopped): the Plasma
     * app is showing KWin's desktop, so windows belong there - KDE windows with KDE's decoration, opened from Kickoff,
     * maximized the KDE way. KWin is told ("desktop 1|0", kwin 0025); an older KWin gets "export-new 0" meanwhile.
     */
    private static int desktopStarted;
    /** The "desktop" state KWin has (null: not told on this connection). */
    private static volatile Boolean desktopSent;

    /** The screen size last told KWin ("screen"), "WxH"; null = not told on this connection. */
    private static volatile String screenSent;

    /** Rotations and folds re-tell the screen ([tellScreen]), registered once. */
    private static volatile boolean screenWatched;

    /**
     * Whether apps float now (the app module's AppWindows.floating, set by App through setFloating: the unfolded home). KWin is told
     * ("export-new"), so every new application window opens as its own task - a floating window - not on the desktop
     * nothing shows then.
     */
    public static volatile java.util.function.Predicate<Context> floating = null;
    private static Thread thread;
    /** The window tasks on screen, by surface id: KWin's "close" and "title" reach them here. */
    static final Map<Integer, PowosWindowActivity> tasks = new ConcurrentHashMap<>();
    /**
     * The windows an "open" is making a task for (startActivity, or a launch window's become posted to its UI thread)
     * until that task registers ([register]): KWin's second "open" for the same window ~50-80 ms later then finds it
     * here, not nothing - it started a second task for Kate (2026-10-24: the launch window became window 2 and a
     * fresh task 2970 opened for it too; one of the two stayed black). Reader thread puts, any thread removes.
     */
    private static final Map<Integer, Long> opening = new ConcurrentHashMap<>();
    /** An "open" whose task never registered (startActivity refused, the app died) stops holding its window after this. */
    private static final long OPENING_MS = 5000;
    /** Windows KWin said "close" for while their task was [opening]: that task goes as soon as it registers. */
    private static final java.util.Set<Integer> closedOpening = ConcurrentHashMap.newKeySet();

    /**
     * [a] shows window [id] now: false when another live task shows it already - then [a] must go (one task per KWin
     * window, always). Every registration comes here (onCreate, a launch window's become).
     */
    static boolean register(int id, PowosWindowActivity a) {
        // KWin closed the window's task before this activity came up (kwin 0034: a task that never went live, the
        // desktop on screen again): nothing will ever feed it - it goes, like a second task.
        if (opening.remove(id) != null && closedOpening.remove(id)) {
            Log.i(TAG, "window " + id + ": KWin closed its task before it came up");
            return false;
        }
        PowosWindowActivity prev = tasks.putIfAbsent(id, a);
        if (prev == null || prev == a)
            return true;
        boolean live = prev.live() && !prev.isDestroyed();
        // A full-screen task's window floating again on the unfolded home ([open]: not reusable) moves to [a]'s task.
        boolean refloat = fullScreen(prev) && !fullScreen(a);
        if (live && !refloat)
            return false;
        tasks.put(id, a);
        if (live)
            prev.replaced(); // never left behind black
        return true;
    }

    private static boolean fullScreen(PowosWindowActivity a) {
        return a.getIntent().getBooleanExtra(PowosWindowActivity.EXTRA_FULLSCREEN, false);
    }
    /**
     * Who draws each window's title bar, by surface id ("decor", kwin 0026): true KWin's decoration (which a task
     * doesn't show - PowOS's frame adds its bar), false the window's own (client-side: Steam, GTK header bars - no
     * second bar). Told before "open"; none for an older KWin (a bar, as before).
     */
    static final Map<Integer, Boolean> kwinBar = new ConcurrentHashMap<>();
    /**
     * The windows that draw their own complete frame - title bar, buttons, edges: KWin's "decor <id> 0 own" (kwin 0046:
     * an undecorated normal window or dialog with client-side decorations - Brave, Chrome, Steam, a GTK header bar).
     * They get no PowOS bar over theirs (one bar, never two); their own move/resize/maximize/minimize drive PowOS's.
     */
    static final java.util.Set<Integer> ownFrame = ConcurrentHashMap.newKeySet();
    /**
     * A new window's parent, by surface id ("parent <id> <parent id>", kwin 0044, told before its "open"): another
     * window of its application (same process) that has a task or a web window - Steam's "Steam Dialog" and
     * "Authorization" have no transient-for, so KWin can't draw them into Steam's task. [open] shows the new one with
     * its parent and in front of it: a task over a task, a web window over a web window.
     */
    static final Map<Integer, Integer> parents = new ConcurrentHashMap<>();
    /**
     * kwin 0079: a web window's dialog's own size and modality, by its surface id ("parent <id> <parent> <w> <h> <modal>",
     * the 0078 dialog line with its client size in the task's px and 1 = modal): the page frames the dialog at that size
     * centred over its parent, and a tap on the parent while a modal one is up raises the dialog (docs/WEB_WINDOWS.md
     * §3.2 T2b). {w, h, modal}; none from an older KWin (the page guesses the size, no modal).
     */
    static final Map<Integer, int[]> dialogs = new ConcurrentHashMap<>();
    /** The size each window's app gave it, px of its task {w, h} (kwin 0090 "own-size", first told before its "open"). */
    static final Map<Integer, int[]> ownSizes = new ConcurrentHashMap<>();
    /** A window's "decor" changed for a task that may be framed already (the app's frames refresh). */
    public static volatile Runnable barChanged = null;
    /**
     * The rest of a touch on a window's own title bar moves its task [taskId] ("move", kwin 0026): the app's frames
     * (WindowFrames.appMove) get each event, the first one as the drag's start; false = no frame to move it.
     */
    public static volatile java.util.function.BiPredicate<Integer, android.view.MotionEvent> moveTask = null;
    /**
     * A window's own title bar's maximize (button or double click) or minimize ("maximize"/"minimize", kwin 0036):
     * Android task [taskId] maximized in place - a toggle, the next one restores it (WindowFrames.maximise) - or into
     * the dock (WindowFrames.minimise). Set by the app module; null = nothing happens.
     */
    public static volatile java.util.function.IntConsumer maximiseTask = null;
    public static volatile java.util.function.IntConsumer minimiseTask = null;

    private WindowTasks() {}

    static synchronized void start(Context context) {
        if (thread != null)
            return;
        Context app = context.getApplicationContext();
        String socket = SessionService.daemonSocket(app);
        // Folded and unfolded: KWin told whether new windows float.
        app.registerComponentCallbacks(new android.content.ComponentCallbacks() {
            @Override
            public void onConfigurationChanged(android.content.res.Configuration c) {
                tellExportNew(app);
            }

            @Override
            public void onLowMemory() {}
        });
        thread = new Thread(() -> run(app, socket), "window-tasks");
        thread.setDaemon(true);
        thread.start();
    }

    /** Sets [floating] and tells KWin at once (it may have said "caps" before the app module was up). */
    public static void setFloating(Context context, java.util.function.Predicate<Context> f) {
        floating = f;
        tellExportNew(context.getApplicationContext());
    }

    /** Whether KWin understands [cap] (its "caps" line on this connection). */
    static boolean kwinCan(String cap) {
        return caps.contains(" " + cap + " ");
    }

    /** The desktop's activity [started] (true) or stopped (false): KWin told whether the desktop is on screen. */
    static void desktopShown(Context context, boolean started) {
        synchronized (WindowTasks.class) {
            desktopStarted = Math.max(0, desktopStarted + (started ? 1 : -1));
        }
        Context app = context.getApplicationContext();
        tellDesktop();
        tellExportNew(app);
    }

    /** Whether the desktop (the Plasma app) is on screen now. */
    public static boolean desktopOnScreen() {
        synchronized (WindowTasks.class) {
            return desktopStarted > 0;
        }
    }

    /**
     * The Plasma app is on screen over home outside desktop mode: a PowOS launch (home's dock, search, drawer) whose
     * window opens as home's web window brings home to the front first (Runtime.openRooted) - home's window has no
     * surface while the desktop covers it. Desktop mode: KWin's desktop holds every window, nothing moves.
     */
    public static boolean desktopCoversHome() {
        return desktopOnScreen() && !FoldWatcher.desktopModeActive();
    }

    /** Desktop mode now ([FoldWatcher.desktopModeActive]): KWin's desktop holds every Linux window, new ones too. */
    public static boolean desktopModeActive() {
        return FoldWatcher.desktopModeActive();
    }

    /**
     * Desktop mode (FoldWatcher.desktopModeActive: the setting on, the phone open): KWin's desktop holds every Linux
     * window for the whole mode - "desktop 1" whether or not the Plasma app is started, and "export-new 0" - so a
     * window opened from anywhere (the launcher, a terminal, Steam) stays a KWin window. Folded, its windows stay the
     * desktop's (kwin 0025 never exports them by themselves) and new ones are full-screen tasks as before.
     */
    static void modeChanged(Context context) {
        tellDesktop();
        tellExportNew(context.getApplicationContext());
    }

    /** KWin told whether the desktop is on screen ("desktop 1/0", kwin 0025), when it changed or KWin hasn't been told. */
    static void tellDesktop() {
        if (!kwinCan("desktop"))
            return;
        boolean on = desktopOnScreen() || FoldWatcher.desktopModeActive();
        if (Boolean.valueOf(on).equals(desktopSent))
            return;
        desktopSent = on;
        sendLine("desktop\t" + (on ? 1 : 0));
        Log.i(TAG, "desktop " + (on ? 1 : 0) + (out == null ? ": channel down, dropped" : ""));
    }

    /**
     * KWin told the Android screen's size now, in its orientation ("screen 0 W H", kwin 0061): its output - Xwayland's
     * root, the monitor Wine and Unity size a full-screen game to - follows it. Before, the output followed the window
     * tasks' buffers, which are the screen's size at their open and never change: the root stayed 2268x2440 through
     * every rotation and fold (bf-resize.sh 11-07), a rotated game got 2268x2268, and Wine took a window that no
     * longer covered its monitor out of full screen (Besiege). Said before the windows' new sizes on a configuration
     * change (WebWindows), and by a display listener for everything else. Any thread; deduplicated.
     */
    public static void tellScreen(Context context) {
        if (context == null || !kwinCan("screen"))
            return;
        Context app = context.getApplicationContext();
        watchScreen(app);
        android.hardware.display.DisplayManager dm = app.getSystemService(android.hardware.display.DisplayManager.class);
        android.view.Display d = dm != null ? dm.getDisplay(android.view.Display.DEFAULT_DISPLAY) : null;
        if (d == null)
            return;
        android.graphics.Point p = new android.graphics.Point();
        d.getRealSize(p);
        if (p.x <= 0 || p.y <= 0)
            return;
        String size = p.x + "\t" + p.y;
        if (size.equals(screenSent))
            return;
        screenSent = size;
        sendLine("screen\t0\t" + size);
        Log.i(TAG, "screen " + p.x + "x" + p.y + (out == null ? ": channel down, dropped" : ""));
    }

    private static void watchScreen(Context app) {
        if (screenWatched)
            return;
        screenWatched = true;
        android.hardware.display.DisplayManager dm = app.getSystemService(android.hardware.display.DisplayManager.class);
        if (dm == null)
            return;
        dm.registerDisplayListener(new android.hardware.display.DisplayManager.DisplayListener() {
            @Override public void onDisplayAdded(int id) {}
            @Override public void onDisplayRemoved(int id) {}
            @Override public void onDisplayChanged(int id) {
                if (id == android.view.Display.DEFAULT_DISPLAY)
                    tellScreen(app);
            }
        }, new android.os.Handler(android.os.Looper.getMainLooper()));
    }

    /** KWin told whether apps float now ("export-new 1/0"), when it changed or KWin hasn't been told. */
    static void tellExportNew(Context context) {
        java.util.function.Predicate<Context> f = floating;
        boolean mode = FoldWatcher.desktopModeActive();
        if (!kwinCan("export-new") || (f == null && !mode))
            return;
        // A KWin without "desktop" (before 0025) would take new windows out of the Plasma app into floating tasks: it
        // gets "export-new 0" while the desktop is on screen. Desktop mode: never ([modeChanged]).
        boolean on = !mode && f.test(context) && (kwinCan("desktop") || !desktopOnScreen());
        if (Boolean.valueOf(on).equals(exportNewSent))
            return;
        exportNewSent = on;
        sendLine("export-new\t" + (on ? 1 : 0));
        Log.i(TAG, "export-new " + (on ? 1 : 0) + (out == null ? ": channel down, dropped" : ""));
    }

    /**
     * Task [id] closed for good (its card swiped, its title bar's close). KWin closes the window only while it has
     * "export-new 1" (the unfolded home: nothing shows the desktop), else it puts the window back on the desktop. KWin's
     * state is re-told first, unconditionally, on the same channel: a stale "0" there left Dolphin running on the
     * hidden desktop after its card closed (linux-dock.sh, 2026-10-23).
     */
    static void closed(Context context, int id) {
        exportNewSent = null;
        tellExportNew(context.getApplicationContext());
        send("closed", id);
        Log.i(TAG, "closed " + id + " (caps:" + caps + "export-new " + exportNewSent + ")" + (out == null ? ": channel down, dropped" : ""));
    }

    /**
     * Task [taskId] is being closed by the user - its card swiped away in the switcher, its frame's close button
     * (Tasks.remove, before it finishes the task): if it shows a Linux window, the application goes with it, not only
     * the task ([quit]). False for any other task (an Android app's: as before). Any thread.
     */
    public static boolean quitting(int taskId) {
        for (PowosWindowActivity a : tasks.values())
            if (a.getTaskId() == taskId) {
                a.quit = true;
                Log.i(TAG, "task " + taskId + " (window " + a.windowId() + "): closed by the user, its app goes too");
                return true;
            }
        return false;
    }

    /**
     * Window [id]'s task was closed by the user ([quitting]): KWin closes the window as its own close button would
     * (WM_DELETE_WINDOW / xdg close) and, if the app hasn't exited ~3 s later, ends its process tree - a Steam game's
     * whole launch chain, never Steam itself (kwin 0041 "quit" -> powos-app-quit). An older KWin: "closed", as before.
     */
    static void quit(Context context, int id) {
        if (!kwinCan("quit")) {
            Log.i(TAG, "quit " + id + ": KWin can't (caps:" + caps + "), closed instead");
            closed(context, id);
            return;
        }
        send("quit", id);
        Log.i(TAG, "quit " + id + ": KWin closes the window, then ends the app" + (out == null ? ": channel down, dropped" : ""));
    }

    /** The control channel reached the display daemon. */
    static boolean connected() {
        return out != null;
    }

    private static void run(Context context, String socket) {
        while (true) {
            try (LocalSocket s = new LocalSocket()) {
                s.connect(SessionService.localAddress(socket));
                if (!SessionService.trustedPeer(s, socket))
                    throw new IOException("display socket " + socket + " is not this app's daemon");
                OutputStream o = s.getOutputStream();
                o.write(frame(CTRL_MSG_CONTROL_HELLO, le32(CONTROL_ROLE_APP)));
                caps = "";
                session = null;
                exportNewSent = null;
                desktopSent = null;
                screenSent = null;
                out = o;
                // KWin says "caps" + "session" when it connects; if it came first, the daemon dropped them: ask again
                // (an older KWin ignores it).
                sendLine("hello\t1");
                Log.i(TAG, "control channel up");
                read(context, s.getInputStream());
            } catch (IOException e) {
                // the daemon isn't there (yet / any more): retry
            } finally {
                out = null;
            }
            try {
                Thread.sleep(1000);
            } catch (InterruptedException e) {
                return;
            }
        }
    }

    private static void read(Context context, InputStream in) throws IOException {
        DataInputStream d = new DataInputStream(in);
        byte[] header = new byte[8];
        while (true) {
            d.readFully(header);
            ByteBuffer h = ByteBuffer.wrap(header).order(ByteOrder.LITTLE_ENDIAN);
            int type = h.getInt();
            int size = h.getInt();
            if (size < 0 || size > CONTROL_MAX_PAYLOAD)
                throw new IOException("bad control message size " + size);
            byte[] payload = new byte[size];
            d.readFully(payload);
            if (type == CTRL_MSG_CONTROL)
                handle(context, new String(payload, StandardCharsets.UTF_8));
        }
    }

    private static void handle(Context context, String line) {
        String[] f = line.split("\t", -1);
        if (f[0].equals("android") && f.length > 1) {
            showAndroidApp(context, f[1]);
            return;
        }
        if (f[0].equals("caps")) {
            // KWin's first line on a connection: what it understands (an older one says nothing).
            caps = f.length > 1 ? " " + f[1] + " " : "";
            Log.i(TAG, "KWin caps:" + caps);
            exportNewSent = null;
            desktopSent = null;
            screenSent = null;
            tellDesktop();
            tellExportNew(context);
            tellScreen(context);
            return;
        }
        if (f[0].equals("session") && f.length > 1) {
            session = f[1];
            java.util.Set<Integer> live = liveIds(f);
            Log.i(TAG, "KWin session " + session + ", its tasks " + live);
            kwinBar.keySet().retainAll(live);
            ownFrame.retainAll(live);
            parents.keySet().retainAll(live);
            dialogs.keySet().retainAll(live);
            ownSizes.keySet().retainAll(live);
            finishStale(context, session, live);
            WebWindowSource.session(live);
            return;
        }
        int id;
        try {
            id = Integer.parseInt(f.length > 1 ? f[1] : "");
        } catch (NumberFormatException e) {
            Log.w(TAG, "bad control message: " + line);
            return;
        }
        if (f[0].equals("parent")) {
            try {
                parents.put(id, Integer.parseInt(f.length > 2 ? f[2] : ""));
                if (f.length > 5)
                    dialogs.put(id, new int[] {Integer.parseInt(f[3]), Integer.parseInt(f[4]), Integer.parseInt(f[5])});
            } catch (NumberFormatException e) {
                Log.w(TAG, "bad control message: " + line);
            }
            return;
        }
        if (f[0].equals("popup") || f[0].equals("popup-gone")) {
            // kwin 0063: "popup <id> <popup-id> x y w h" / "popup-gone <id> <popup-id>" - a popup of web window <id>
            // as a surface of its own (WebWindowSource.webPopups); its "popup-gone" may come after the window's close.
            onPopupLine(id, f);
            return;
        }
        if (f[0].equals("own-size")) {
            onOwnSize(id, f, line);
            return;
        }
        if (f[0].equals("close")) {
            parents.remove(id);
            ownSizes.remove(id);
            dialogs.remove(id);
        }
        if (f[0].equals("open"))
            open(context, id, f, true);
        else if (WebWindowSource.isWeb(id))
            onWebWindow(id, f);
        else
            onWindow(id, f);
    }

    /** kwin 0090: "own-size <id> <w> <h> <refused>" - the size window [id]'s app gives it; an open web window's page follows. */
    private static void onOwnSize(int id, String[] f, String line) {
        try {
            int w = Integer.parseInt(f[2]);
            int h = Integer.parseInt(f[3]);
            ownSizes.put(id, new int[] {w, h});
            WebWindowSource.ownSized(id, w, h, f.length > 4 && f[4].equals("1"));
        } catch (NumberFormatException | ArrayIndexOutOfBoundsException e) {
            Log.w(TAG, "bad control message: " + line);
        }
    }

    /** The ids in a "session" line's third field. */
    private static java.util.Set<Integer> liveIds(String[] f) {
        java.util.Set<Integer> live = new java.util.HashSet<>();
        for (String s : (f.length > 2 ? f[2] : "").split(",")) {
            try {
                live.add(Integer.parseInt(s));
            } catch (NumberFormatException e) {
                // empty: no tasks
            }
        }
        return live;
    }

    /**
     * Window [id] as its own task after all ([WebWindowSource.fallback]: home showed no web window for it) - the "open"
     * KWin sent, without offering it to web windows again.
     */
    static void openAsTask(Context context, int id, String appId, String title) {
        open(context, id, new String[] {"open", String.valueOf(id), appId, title}, false);
    }

    /**
     * KWin's "open <id> <app id> <caption> [fullscreen]": the window in a task of its own, or back in the one it has -
     * or, [web] and home's web windows want it, a web window of home (WebWindowSource; docs/WEB_WINDOWS.md S6).
     */
    private static void open(Context context, int id, String[] f, boolean web) {
        // A document task per surface id: its own card in Recents, split screen, floating window.
        boolean fullScreen = f.length > 4 && f[4].equals("fullscreen");
        String appId = f.length > 2 ? f[2] : "";
        String title = f.length > 3 ? f[3] : "";
        // A web window already, or a new window with web windows on: home's (a window that has a task moves into one,
        // [moveTaskToWeb]; a full-screen application - a game - stays a full-screen task until web windows have a full screen of their own).
        // A window of an app whose other window is a task, or a full-screen web window (which covers every other web
        // window): a task too, so it opens IN FRONT of that window with the focus. As a web window of home it was
        // under Steam's task, unseen (the user, 10-30 20:29: "Steam got a dialog window which I couldn't see").
        Integer parent = parents.get(id);
        boolean withTask = parent != null && !WebWindowSource.isWeb(parent) && (tasks.containsKey(parent) || opening.containsKey(parent));
        boolean overFull = parent != null && WebWindowSource.isWeb(parent) && WebWindowSource.coversScreen(parent);
        PowosWindowActivity had = tasks.get(id);
        if (web && (withTask || overFull) && !WebWindowSource.isWeb(id))
            Log.i(TAG, "open " + id + " (" + appId + ", \"" + title + "\"): a task, in front of window " + parent
                    + (withTask ? "'s task" : ", a full-screen web window"));
        // A window that got a task while web windows didn't take windows (folded, or home's page not up yet after the
        // app restarted: KWin's "new windows as tasks: forgotten until the app says again") and is shown again now that
        // they do: it moves into a web window, its task goes. Kept as a task it was raised behind the unfolded home -
        // Steam's main window (window 10, 11-07 16:25): a tap on Steam showed its task "live", then "in the background"
        // at once, no web window in 161 s (ww-popups.sh "no viewable Steam main window").
        else if (moveTaskToWeb(web, had != null, WebWindowSource.isWeb(id), fullScreen, had != null && fullScreen(had),
                LaunchWindows.claims(appId), WebWindowSource.wanted()) && WebWindowSource.offer(id, appId, title)) {
            tasks.remove(id, had);
            opening.remove(id);
            Log.i(TAG, "open " + id + " (" + appId + "): its task " + had.getTaskId() + " moved into a web window");
            had.replaced();
            return;
        }
        // SL1: a game's launch window waiting for it (opened folded, then unfolded mid-launch) takes it, not a web window.
        else if (web && (WebWindowSource.isWeb(id) || (!fullScreen && !tasks.containsKey(id) && !opening.containsKey(id)
                && !LaunchWindows.claims(appId))) && WebWindowSource.offer(id, appId, title))
            return;
        // One task per KWin window: a window that has one already (KWin's show again - the launcher, the
        // dock, a window activated the desktop way) brings that one back, never a second activity; one that
        // is full screen floats then on the unfolded home (it opened folded, or before apps floated).
        PowosWindowActivity existing = tasks.get(id);
        boolean reusable = existing != null && reusable(existing.live(), fullScreen(existing), fullScreen);
        // Already the front task (KWin shows a window again right after it opened in its launch window): nothing to
        // raise. A raise is startActivityFromRecents, which sent every other floating task to the back (TO_BACK in
        // the TO_FRONT transition): opening Kate after Dolphin minimised Dolphin.
        if (reusable && existing.inFront()) {
            Log.i(TAG, "open " + id + " (" + appId + "): its task " + existing.getTaskId() + " is in front already");
            return;
        }
        if (reusable && raise(context, existing.getTaskId())) {
            Log.i(TAG, "open " + id + " (" + appId + "): its task " + existing.getTaskId() + " back");
            return;
        }
        // A task for this window is on its way already (KWin's repeat "open" before it registered): no second one.
        Long since = opening.get(id);
        long now = android.os.SystemClock.uptimeMillis();
        if (existing == null && since != null && now - since < OPENING_MS) {
            Log.i(TAG, "open " + id + " (" + appId + "): its task is opening already");
            return;
        }
        opening.put(id, now);
        closedOpening.remove(id);
        Uri data = windowData(id);
        // The launch window of its app (LaunchWindows: opened at the tap) becomes this window: same task, same place.
        Runnable orElse = () -> {
            opening.remove(id);
            open(context, id, f, false);
        };
        if (LaunchWindows.adopt(appId, title, fullScreen, a -> a.runOnUiThread(() -> a.become(id, data, appId, title, orElse)))) {
            Log.i(TAG, "open " + id + " (" + appId + "): in its launch window");
            return;
        }
        // SL1: a game's window got a task of its own: a launch placeholder waiting for it elsewhere (home's page) goes.
        java.util.function.Consumer<String> to = taskOpened;
        if (to != null)
            to.accept(appId);
        android.os.Bundle options = fullScreen ? null : floatingOptions(context);
        Log.i(TAG, "open " + id + " (" + appId + "): " + (fullScreen ? "full screen (the app's own)" : options != null ? "floating" : "full screen"));
        Intent i = new Intent(context, PowosWindowActivity.class)
                .setData(data)
                .putExtra(PowosWindowActivity.EXTRA_APP_ID, appId)
                .putExtra(PowosWindowActivity.EXTRA_TITLE, title)
                // The application went full screen (a game, Steam Big Picture): an immersive task.
                .putExtra(PowosWindowActivity.EXTRA_FULLSCREEN, fullScreen)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_NEW_DOCUMENT);
        Log.i("PowosDock", "window task for " + id + " (" + appId + ") started over the " + (desktopOnScreen() ? "Plasma desktop" : "home"));
        context.startActivity(i, options);
    }

    /**
     * Android task [taskId] (a Linux window's task) moved into a web window of home, as [open] does on KWin's show
     * again ([moveTaskToWeb]), for a launch that would only raise that task (ShellBridge.launchLinux: home's tap,
     * apps.launch). That raise sends KWin nothing, so no "open" came back: a task left from an app restart (Kate's
     * 2828, Steam's 2815/2816, 11-08 00:58-01:39) stayed a task floating over home - ww-glue/ww-popups never got their
     * web window (timeouts, "no viewable Steam main window"), and Kate's task over home took the e2e's and
     * window-bench's close-button taps. False: not a Linux window's task, or it stays one (web windows not wanted -
     * folded, off -, full screen, a game's launch window claims its app).
     */
    public static boolean moveToWeb(int taskId) {
        for (Map.Entry<Integer, PowosWindowActivity> e : tasks.entrySet()) {
            PowosWindowActivity a = e.getValue();
            if (a.getTaskId() != taskId)
                continue;
            int id = e.getKey();
            String appId = a.getIntent().getStringExtra(PowosWindowActivity.EXTRA_APP_ID);
            String title = a.getIntent().getStringExtra(PowosWindowActivity.EXTRA_TITLE);
            appId = appId == null ? "" : appId;
            if (!moveTaskToWeb(true, true, WebWindowSource.isWeb(id), false, fullScreen(a), LaunchWindows.claims(appId),
                    WebWindowSource.wanted()) || !WebWindowSource.offer(id, appId, title == null ? "" : title))
                return false;
            tasks.remove(id, a);
            opening.remove(id);
            Log.i(TAG, "launch of window " + id + " (" + appId + "): its task " + taskId + " moved into a web window");
            a.replaced();
            return true;
        }
        return false;
    }

    /**
     * [open]'s rule for a KWin "open" (show again) of a window that has a task ([hasTask]) and isn't a web window: it
     * moves into a web window when web windows take windows now ([wanted], [web]), unless it is full screen (a game:
     * its immersive task, now or as its task was made) or a game's launch window claims its app ([claimed]).
     */
    public static boolean moveTaskToWeb(boolean web, boolean hasTask, boolean isWeb, boolean fullScreen, boolean taskFullScreen,
            boolean claimed, boolean wanted) {
        return web && hasTask && !isWeb && !fullScreen && !taskFullScreen && !claimed && wanted;
    }

    /**
     * [open]'s rule for a window that has a task: that task comes back ([live]), unless it is full screen
     * ([taskFullScreen]) and the window isn't any more ([fullScreen], KWin's "open"): then it floats in a new one.
     * A game still full screen keeps its task: a second one would find the window taken and go again, uncovering
     * whatever was in front - Steam's store over Broforce, which then never drew (12-25 18:55:48).
     */
    public static boolean reusable(boolean live, boolean taskFullScreen, boolean fullScreen) {
        return live && (!taskFullScreen || fullScreen);
    }

    /** Window [id]'s task data: the session in it too, so a new KWin's window 1 is a new task, not the old one's. */
    private static Uri windowData(int id) {
        String s = session;
        return Uri.parse("powos-window://" + id + (s != null ? "?session=" + Uri.encode(s) : ""));
    }

    /**
     * KWin's lines about a web window's [id] (WebWindowSource): its caption and its close go to home's web windows.
     * "fullscreen" goes to the host (WebWindowSource.fullScreened). Not yet for web windows (logged): "move" /
     * "maximize" / "minimize" from a window's own client-side title bar (Steam), "decor" is answered as for a task.
     */
    private static void onWebWindow(int id, String[] f) {
        switch (f[0]) {
            case "title":
                if (f.length > 2)
                    WebWindowSource.title(id, f[2]);
                break;
            case "close":
                kwinBar.remove(id);
                ownFrame.remove(id);
                WebWindowSource.closed(id);
                break;
            case "decor":
                onWindow(id, f);
                WebWindowSource.ownFrame(id, ownFrame.contains(id));
                break;
            case "moveresize":
                // Its own frame dragged (kwin 0046: xdg_toplevel.move/resize, _NET_WM_MOVERESIZE): the web window's
                // frame follows the rest of that touch - "move" or the edges ("n", "se", ...).
                if (f.length > 2)
                    WebWindowSource.moveResize(id, f[2]);
                break;
            case "maximize":
            case "minimize":
                // Its own frame's maximize (a button, a double click on its tab strip) = PowOS full screen (the user's
                // rule: max = full screen); its minimize = PowOS's.
                WebWindowSource.control(id, f[0]);
                break;
            case "move":
                break; // an older app's task drag; "moveresize" is the web window's
            case "icon":
                // kwin 0080: its icon file (run/window-icons/<id>.png) was rewritten; the switcher's next list reads it.
                Log.i(TAG, "web window " + id + ": its icon changed");
                break;
            case "fullscreen":
                // The window full screen or back (kwin 0043's answer to the app's request, or its own F11/video).
                if (f.length > 2)
                    WebWindowSource.fullScreened(id, f[2].equals("1"));
                break;
            default:
                Log.i(TAG, "web window " + id + ": " + String.join(" ", f) + " (not yet for web windows)");
        }
    }

    /** "popup"/"popup-gone" for web window [parent] (kwin 0063); a malformed one is logged and dropped. */
    static void onPopupLine(int parent, String[] f) {
        try {
            int popup = Integer.parseInt(f[2]);
            if (f[0].equals("popup-gone")) {
                WebWindowSource.popupGone(parent, popup);
                return;
            }
            WebWindowSource.popup(parent, popup, Integer.parseInt(f[3]), Integer.parseInt(f[4]), Integer.parseInt(f[5]),
                    Integer.parseInt(f[6]));
        } catch (NumberFormatException | ArrayIndexOutOfBoundsException e) {
            Log.w(TAG, "bad popup line: " + String.join(" ", f));
        }
    }

    /** KWin's lines about window [id] other than "open". */
    private static void onWindow(int id, String[] f) {
        switch (f[0]) {
            case "decor": {
                boolean kwin = !(f.length > 2 && f[2].equals("0"));
                boolean own = !kwin && f.length > 3 && f[3].equals("own");
                boolean wasOwn = own ? !ownFrame.add(id) : ownFrame.remove(id);
                Boolean was = kwinBar.put(id, kwin);
                Log.i(TAG, "decor " + id + ": " + (kwin ? "KWin's title bar (the frame's bar)" : "its own title bar (no frame bar)"));
                // Every desktop window uses PowOS's bar: a server-side decorated one has KWin's Breeze border taken off
                // while it's a task (kwin 0038, which then keeps saying "decor 1"). Client-side ones (Steam) untouched.
                if (kwin && kwinCan("nodecor"))
                    send("nodecor", id);
                Runnable r = barChanged;
                if (r != null && ((was != null && was != kwin) || wasOwn != own))
                    r.run();
                break;
            }
            case "moveresize":
                break; // a task's drag comes as "move" (its frame's grip resizes)
            case "move": {
                PowosWindowActivity a = tasks.get(id);
                Log.i(TAG, "move " + id + ": its own title bar dragged" + (a == null ? " (no task)" : ""));
                if (a != null)
                    a.runOnUiThread(a::appMove);
                break;
            }
            case "maximize":
            case "minimize": {
                PowosWindowActivity a = tasks.get(id);
                java.util.function.IntConsumer to = f[0].equals("maximize") ? maximiseTask : minimiseTask;
                Log.i(TAG, f[0] + " " + id + ": its own title bar's button" + (a == null ? " (no task)" : to == null ? " (no frames)" : ""));
                if (a != null && to != null)
                    a.runOnUiThread(() -> to.accept(a.getTaskId()));
                break;
            }
            case "title": {
                PowosWindowActivity a = tasks.get(id);
                if (a != null && f.length > 2)
                    a.runOnUiThread(() -> a.setTitleText(f[2]));
                break;
            }
            case "close": {
                kwinBar.remove(id);
                ownFrame.remove(id);
                PowosWindowActivity a = tasks.get(id);
                if (a != null)
                    a.runOnUiThread(a::closedByKWin);
                else if (opening.containsKey(id))
                    closedOpening.add(id);
                break;
            }
            case "fullscreen": {
                // A floating window's application went full screen by itself (a game, a video, F11) - "1" - or left
                // it ("0", KWin patch 0021): the same task covers the whole screen, then floats again where it was.
                PowosWindowActivity a = tasks.get(id);
                boolean on = f.length > 2 && f[2].equals("1");
                Log.i(TAG, "fullscreen " + id + ": " + (on ? "on" : "off") + (a == null ? " (no task)" : ""));
                if (a != null)
                    a.runOnUiThread(() -> a.appFullScreen(on));
                break;
            }
            case "icon":
                break; // kwin 0080: a task's icon file changed (only web windows' cards read it)
            default:
                Log.w(TAG, "unknown control message: " + String.join("\t", f));
        }
    }

    /**
     * Android task [taskId] shows a Linux window that draws its own complete frame (KWin's "decor <id> 0 own", kwin
     * 0046): its frame adds no bar - one bar, never two. An undecorated window without a frame of its own (a splash) and
     * every window of an older KWin (no "own") get PowOS's bar: before 0046 "decor 0" also meant "no bar at all", and
     * such a window lost its only title bar (the user, 10-30 20:30: "Steam is missing its title bar").
     */
    public static boolean drawsOwnBar(int taskId) {
        for (PowosWindowActivity a : tasks.values())
            if (a.getTaskId() == taskId && a.live())
                return ownFrame.contains(a.windowId());
        return false;
    }

    /** KWin window [id] draws its own complete frame (see [ownFrame]). */
    public static boolean drawsOwnFrame(int id) {
        return ownFrame.contains(id);
    }

    /**
     * On the unfolded home (the PowOS desktop) a PowOS window's task floats like an Android app's - the same launch
     * options (AppWindows: freeform, cascaded, above home's bar), so it gets PowOS's frame, the dock, the home pages and
     * the running dot too. Every way one opens comes here: the launcher and dock (powos-open-task -> KWin's show),
     * `android-request`, a window KWin exports. Folded, or a full-screen application (a game): null, full screen.
     */
    private static android.os.Bundle floatingOptions(Context context) {
        java.util.function.Function<Context, android.os.Bundle> options = AndroidRequests.openOptions;
        return options != null ? options.apply(context) : null;
    }

    /**
     * Brings Android task [taskId] (a PowOS window's) to the front: the app module's (AppWindows.taskOptions through
     * Tasks.open, set by App) - floating on the unfolded home even when it is full screen now. False: not set or failed.
     */
    public static volatile java.util.function.BiPredicate<Context, Integer> raiseTask = null;

    /**
     * Android task [taskId] (a PowOS window's) covering the whole screen (true) or floating again at its bounds before
     * (false): the app module's (WindowFrames.appFullScreen, set by App). Null: the task stays as it is.
     */
    public static volatile java.util.function.BiConsumer<Integer, Boolean> fullScreenTask = null;

    /**
     * SL1: KWin's window of app id [appId] opens as a task (not a web window): the app module's (SteamLaunchTasks) - home's
     * page closes a Steam launch's placeholder waiting for it. Null: nothing to tell.
     */
    public static volatile java.util.function.Consumer<String> taskOpened = null;

    /** A launch window's task [taskId] to the front again (LaunchWindows.asking). */
    static boolean raiseLaunch(Context context, int taskId) {
        return raise(context, taskId);
    }

    private static boolean raise(Context context, int taskId) {
        java.util.function.BiPredicate<Context, Integer> r = raiseTask;
        return r != null && taskId > 0 && r.test(context, taskId);
    }

    /**
     * Every window task that isn't one of KWin [current]'s [live] tasks finished and removed (a session restart: KWin's
     * ids start at 1 again, so the old tasks would take the new windows' place - a launcher tap on Kate raised the old,
     * dead Kate task). Covers the tasks Android kept without an activity (an app restart) as well as live activities;
     * nothing is sent to KWin for them (their ids are this KWin's other windows' now).
     */
    private static void finishStale(Context context, String current, java.util.Set<Integer> live) {
        for (PowosWindowActivity a : tasks.values()) {
            if (!a.ofSession(current) || !live.contains(a.windowId())) {
                tasks.remove(a.windowId(), a);
                a.staleSession();
            }
        }
        android.app.ActivityManager am = context.getSystemService(android.app.ActivityManager.class);
        if (am == null)
            return;
        // A launch window's task keeps its launch data after it became a window (LaunchWindows): its activity says.
        java.util.Set<Integer> kept = new java.util.HashSet<>(LaunchWindows.taskIds());
        for (PowosWindowActivity a : tasks.values())
            kept.add(a.getTaskId());
        java.util.Set<Integer> seen = new java.util.HashSet<>();
        for (android.app.ActivityManager.AppTask t : am.getAppTasks()) {
            android.app.ActivityManager.RecentTaskInfo info;
            try {
                info = t.getTaskInfo();
            } catch (IllegalArgumentException e) {
                continue; // gone meanwhile
            }
            Intent base = info.baseIntent;
            Uri data = base != null ? base.getData() : null;
            if (data == null || !"powos-window".equals(data.getScheme()) || kept.contains(info.taskId))
                continue;
            int id = PowosWindowActivity.idOf(data);
            // One task per live window: a second (a duplicate "open" before this fix, kept by Recents) goes too.
            boolean dup = tasks.containsKey(id) || !seen.add(id);
            if (current.equals(PowosWindowActivity.sessionOf(data)) && live.contains(id) && !dup)
                continue;
            Log.i(TAG, "task " + info.taskId + " (window " + id + " of session " + PowosWindowActivity.sessionOf(data) + "): not this KWin's, finished");
            t.finishAndRemoveTask();
        }
    }

    /** One of the app ids [ids] has a window task now (a launch brings that back: no launch window). */
    public static boolean hasWindow(String[] ids) {
        for (PowosWindowActivity a : tasks.values())
            if (a.live() && LaunchWindows.matches(ids, a.getIntent().getStringExtra(PowosWindowActivity.EXTRA_APP_ID)))
                return true;
        return false;
    }

    /** The PowOS app id (desktop id / app id KWin gave "open") of the window shown in Android task [taskId], or null. */
    public static String appIdOfTask(int taskId) {
        for (PowosWindowActivity a : tasks.values())
            // HACK: no a.live() here (added by 1437a4b5): this names the app a window SHOWS (the dock's listing), not
            // whether the launcher may reuse it; a task that failed live() lost its app key, so dockTap's front filter
            // (desktops.ts) dropped a front Kate and the tap launched instead of minimising. Real fix: prove why live()
            // is false for a shown window (f240 evidence in e2e-desktop.sh put_away).
            if (a.getTaskId() == taskId)
                return a.getIntent().getStringExtra(PowosWindowActivity.EXTRA_APP_ID);
        return null;
    }

    /**
     * An Android app the user maximized in its PowOS window (powos-android-app): KWin closed that window, which handed
     * the app back to the phone's screen; bring it to the front there - the app itself, full screen.
     */
    private static void showAndroidApp(Context context, String pkg) {
        Intent launch = context.getPackageManager().getLaunchIntentForPackage(pkg);
        if (launch == null) {
            Log.w(TAG, "no launcher activity for " + pkg);
            return;
        }
        launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        android.app.ActivityOptions options = android.app.ActivityOptions.makeBasic()
                .setLaunchDisplayId(android.view.Display.DEFAULT_DISPLAY);
        try {
            context.startActivity(launch, options.toBundle());
        } catch (RuntimeException e) {
            Log.w(TAG, "could not bring " + pkg + " to the front: " + e.getMessage());
        }
    }

    /** Sends {@code <verb>\t<id>} to KWin; dropped while the channel is down (KWin knows nothing to act on then). */
    static void send(String verb, int id) {
        sendLine(verb + "\t" + id);
    }

    /** Sends one control line (tab-separated fields) to KWin; dropped while the channel is down. */
    static void sendLine(String text) {
        OutputStream o = out;
        if (o == null)
            return;
        byte[] line = text.getBytes(StandardCharsets.UTF_8);
        try {
            synchronized (WindowTasks.class) {
                o.write(frame(CTRL_MSG_CONTROL, line));
            }
        } catch (IOException e) {
            Log.w(TAG, "control send failed: " + e.getMessage());
        }
    }

    private static byte[] frame(int type, byte[] payload) {
        return ByteBuffer.allocate(8 + payload.length).order(ByteOrder.LITTLE_ENDIAN)
                .putInt(type).putInt(payload.length).put(payload).array();
    }

    private static byte[] le32(int v) {
        return ByteBuffer.allocate(4).order(ByteOrder.LITTLE_ENDIAN).putInt(v).array();
    }
}
