package andro.marchy;

import android.app.Activity;
import android.content.Context;
import android.util.Log;
import android.view.MotionEvent;
import android.view.Surface;
import android.view.ViewGroup;

import java.lang.ref.WeakReference;

import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;

/**
 * PowOS: a Linux (KWin) window as a WEB WINDOW of home - the same window component as an Android app's
 * (docs/WEB_WINDOWS.md S6, the app module's shell/WebWindows.kt) - instead of a PowosWindowActivity task of its own.
 *
 * KWin exports each toplevel as a per-window buffer stream (the display daemon's surface [id], kwin 0013): today it
 * goes to a PowosWindowActivity's SurfaceView. With a [Host] (home, web windows on, unfolded) KWin's "open" goes to the
 * host instead ([offer]); the host makes a SurfaceControl in the window's container and starts the same consumer on
 * a Surface of it ([start]): pixels, input ([touch]), size ([size]), focus and quit go over the existing calls, so a
 * KWin of any version that exports windows works unchanged. No host, or the host declines: the task path, as before.
 *
 * The control channel's thread calls [offer], [title], [closed], [session]; the host answers on its own thread.
 */
public final class WebWindowSource {
    private static final String TAG = "WebWindowSource";

    static {
        // The consumer's natives (Native.*): loaded by MainActivity / PowosWindowActivity too, idempotent.
        System.loadLibrary("andromarchy_consumer");
    }

    /** Home's web windows: where KWin's windows go while it [wants] them. */
    public interface Host {
        /** Web windows take Linux windows now (the setting on, the unfolded home showing). Any thread, fast. */
        boolean wants();

        /** KWin opened (or showed again) window [id] of app [appId], caption [title]. Called only when [wants]. */
        void open(int id, String appId, String title);

        /** Window [id]'s caption changed. */
        void title(int id, String title);

        /** KWin closed window [id] (the app closed it, or it exited). */
        void closed(int id);

        /**
         * Window [id] is full screen now ([on]) or not: KWin's "fullscreen <id> 1|0" - the answer to [fullScreen], or
         * the window's own (F11, a video). Control channel's thread.
         */
        default void fullScreen(int id, boolean on) {}

        /** Window [id] draws its own complete frame ([own]: no PowOS bar over it) or not (kwin 0046 "decor ... own"). */
        default void ownFrame(int id, boolean own) {}

        /**
         * Window [id]'s app gave it another size than its web window's body ([w] x [h] px, kwin 0090): the frame follows.
         * [refused]: its size hints allow nothing nearer the body's size. Control channel's thread.
         */
        default void ownSize(int id, int w, int h, boolean refused) {}

        /**
         * Window [id]'s own frame was dragged (kwin 0046 "moveresize"): [edges] "move" or the edges its resize drags
         * ("n", "se", ...). The touch that did it goes on moving the web window's frame. Control channel's thread.
         */
        default void moveResize(int id, String edges) {}

        /** Window [id]'s own frame's "maximize" or "minimize" button (or its double click). Control channel's thread. */
        default void control(int id, String action) {}

        /**
         * kwin 0063 (docs/WEB_WINDOWS.md N3): popup [popup] of window [parent] (a menu, an xdg_popup, an X11
         * override-redirect window: Steam's menus) is a surface of its own at ([x], [y]) [w] x [h] - parent buffer px
         * against the window's top left (negative / past it: the popup reaches out of the window), its own px. Said
         * again when it moves or resizes. Its buffers come on the daemon's surface [popup] like a window's. Control
         * channel's thread.
         */
        default void popup(int parent, int popup, int x, int y, int w, int h) {}

        /** Popup [popup] of window [parent] closed (or its window stopped drawing / went): its surface is gone. */
        default void popupGone(int parent, int popup) {}
    }

    /** Set by home's bridge (ShellBridge) while it lives; null = every Linux window is a task (as before). */
    public static volatile Host host;

    /** The KWin window ids that are web windows now ([offer] .. [closed] / [fallback]). */
    private static final Set<Integer> ids = ConcurrentHashMap.newKeySet();

    private WebWindowSource() {}

    /** Web windows want Linux windows now: a launcher tap opens no launch window task (Runtime.openRooted). */
    public static boolean wanted() {
        Host h = host;
        // A KWin without "size" (before kwin 0018) lays a window out at its buffers' size (the screen's): no web window.
        return h != null && WindowTasks.kwinCan("size") && h.wants();
    }

    static void ownSized(int id, int w, int h, boolean refused) {
        Host h0 = host;
        if (h0 != null && ids.contains(id))
            h0.ownSize(id, w, h, refused);
    }

    /** The size window [id]'s app opened it at, px {w, h} (kwin 0090, told before its "open"), or null: an older KWin. */
    public static int[] ownSizeOf(int id) {
        int[] s = WindowTasks.ownSizes.get(id);
        return s != null && s[0] > 0 && s[1] > 0 ? s.clone() : null;
    }

    /** kwin 0090: web window [id]'s frame follows its app's size: KWin tells it instead of sizing the window back. */
    public static void followOwnSize(int id) {
        if (WindowTasks.kwinCan("own-size"))
            WindowTasks.sendLine("own-size\t" + id + "\t1");
    }

    static void ownFrame(int id, boolean own) {
        Host h = host;
        if (h != null && ids.contains(id))
            h.ownFrame(id, own);
    }

    static void moveResize(int id, String edges) {
        Host h = host;
        if (h != null && ids.contains(id))
            h.moveResize(id, edges);
    }

    static void popup(int parent, int popup, int x, int y, int w, int h) {
        Host h2 = host;
        if (h2 != null && ids.contains(parent))
            h2.popup(parent, popup, x, y, w, h);
    }

    static void popupGone(int parent, int popup) {
        Host h = host;
        if (h != null)
            h.popupGone(parent, popup); // also after the parent's close: the host forgets the popup either way
    }

    /**
     * kwin 0063 ("web" cap): window [id] is a web window of home, its popups as surfaces of their own - [mode] 1 also
     * exported (still drawn into the window: the host records them, N3a), 2 only exported (the host shows them, N3b).
     * An older KWin: nothing (its popups stay inside the window's buffers).
     */
    public static void webPopups(int id, int mode) {
        if (WindowTasks.kwinCan("web"))
            WindowTasks.sendLine("web\t" + id + "\t" + mode);
    }

    /**
     * kwin 0078 ("web-dialogs" cap): window [id] is a web window whose page opens a "parent"-tied window as its child
     * (docs/WEB_WINDOWS.md §3.2 T1) - KWin exports its transient-for dialogs (Dolphin's Properties, a file picker, a
     * confirm box) as windows of their own, "parent <dialog> <id>" before their "open", instead of drawing them into
     * this window's buffers. An older KWin: nothing (its dialogs stay inside the window).
     */
    public static void webDialogs(int id) {
        if (WindowTasks.kwinCan("web-dialogs"))
            WindowTasks.sendLine("web-dialogs\t" + id + "\t1");
    }

    /**
     * kwin 0064 ("popup-area" cap): KWin takes a web window's popup area and "dismiss", so the host shows its popups
     * as layers of their own (mode 2, WebWindowPopups); without it they stay inside the window (mode 1, recorded only).
     */
    public static boolean popupLayers() {
        return WindowTasks.kwinCan("popup-area");
    }

    /** Window [id]'s popups' mode for this KWin: 2 (the host shows them), 1 (recorded only), 0 (an older KWin). */
    public static int popupMode() {
        return popupLayers() ? 2 : WindowTasks.kwinCan("web") ? 1 : 0;
    }

    /** kwin 0064: where window [id]'s popups can show - the screen, in its task px against its top left. */
    public static void popupArea(int id, int l, int t, int r, int b) {
        if (popupLayers())
            WindowTasks.sendLine("popup-area\t" + id + "\t" + l + "\t" + t + "\t" + r + "\t" + b);
    }

    /** kwin 0064: a tap on home outside window [id] and its popups - KWin closes them. */
    public static void dismissPopups(int id) {
        if (popupLayers())
            WindowTasks.sendLine("dismiss\t" + id);
    }

    static void control(int id, String action) {
        Host h = host;
        if (h != null && ids.contains(id))
            h.control(id, action);
    }

    /** Window [id] draws its own complete frame (KWin's "decor <id> 0 own"; told before its "open"). */
    public static boolean ownFrame(int id) {
        return WindowTasks.drawsOwnFrame(id);
    }

    /**
     * Window [id]'s parent when that is a web window: KWin's "parent <id> <parent>" (kwin 0044, told before its "open"),
     * another toplevel of its application - a dialog, a second window - that the page opens over its parent as a child
     * window (docs/WEB_WINDOWS.md §3.2 transients); -1 = none, or the parent is no web window.
     */
    public static int parentOf(int id) {
        Integer p = WindowTasks.parents.get(id);
        return p != null && p != id && ids.contains(p) ? p : -1;
    }

    /**
     * Window [id]'s own size and modality as a web window's dialog (kwin 0079: "parent <id> <parent> <w> <h> <modal>",
     * px of its task, docs/WEB_WINDOWS.md §3.2 T2b): {w, h, modal 1|0}, or null - no dialog, or an older KWin.
     */
    public static int[] dialogOf(int id) {
        int[] d = WindowTasks.dialogs.get(id);
        return d != null && d[0] > 0 && d[1] > 0 ? d.clone() : null;
    }

    /** KWin's "open" for window [id]: true = the host took it (no task). Control channel's thread. */
    static boolean offer(int id, String appId, String title) {
        Host h = host;
        if (h == null || !WindowTasks.kwinCan("size") || !h.wants())
            return false;
        ids.add(id);
        Log.i(TAG, "open " + id + " (" + appId + "): a web window");
        h.open(id, appId, title);
        return true;
    }

    /** The web windows' ids shown full screen now ([shownFullScreen]): they cover every other web window. */
    private static final Set<Integer> full = ConcurrentHashMap.newKeySet();

    /** The host shows window [id] full screen ([on]) or not: a new window of its app opens as a task over it. */
    public static void shownFullScreen(int id, boolean on) {
        if (on)
            full.add(id);
        else
            full.remove(id);
    }

    /** Window [id] is a web window shown full screen (over every other web window). */
    static boolean coversScreen(int id) {
        return ids.contains(id) && full.contains(id);
    }

    /**
     * Web windows quit ([quit]) whose KWin "close" hasn't come yet: it still goes to the host ([closed]) when it does -
     * the ship gate's hidden Linux check waits for it (kwin 0050; before, the id was forgotten at the quit and the close
     * went nowhere: "KWin window 19 wasn't closed after the quit").
     */
    private static final Set<Integer> quitting = ConcurrentHashMap.newKeySet();

    /** Window [id] is a web window's (its control lines go to the host), or one quit and not closed yet. */
    static boolean isWeb(int id) {
        return ids.contains(id) || quitting.contains(id);
    }

    static void title(int id, String title) {
        Host h = host;
        if (h != null && ids.contains(id))
            h.title(id, title);
    }

    /** KWin's "close" for a web window's [id]. */
    static void closed(int id) {
        ids.remove(id);
        quitting.remove(id);
        full.remove(id);
        Host h = host;
        if (h != null)
            h.closed(id);
    }

    /** A new KWin ([live]: its windows): every web window of another is gone. */
    static void session(Set<Integer> live) {
        quitting.retainAll(live);
        for (Integer id : ids.toArray(new Integer[0]))
            if (!live.contains(id)) {
                Log.i(TAG, "window " + id + ": not the running KWin's, its web window goes");
                closed(id);
            }
    }

    /**
     * The host could not show window [id] after all (no page took it, home went): it opens as its own task, the way it
     * would have without web windows. Any thread.
     */
    public static void fallback(Context context, int id, String appId, String title) {
        ids.remove(id);
        full.remove(id);
        Log.i(TAG, "window " + id + " (" + appId + "): no web window for it, a task instead");
        WindowTasks.openAsTask(context.getApplicationContext(), id, appId, title);
    }

    /** The consumer's daemon connection (also when the desktop never opened in this process). */
    public static void configure(Context context) {
        MainActivity.configureConsumer(context);
    }

    /**
     * The consumer for window [id] on [surface], buffers [buffersW] x [buffersH] (the screen's: a resize needs no new
     * ones). The handle, 0 = failed. Blocks (a daemon connect): never on the main thread.
     */
    public static long start(Surface surface, int id, int buffersW, int buffersH) {
        long handle = Native.nativeStartWindow(surface, id, buffersW, buffersH);
        if (handle != 0) {
            synchronized (IME_LOCK) {
                liveHandles.add(handle);
            }
        }
        return handle;
    }

    /** Window [id]'s frames its consumer showed since it started (queued buffers); 0 = none yet, or no consumer. Any thread. */
    public static long presented(int id) {
        long[] p = Native.nativeWindowPresents(id);
        return p == null ? 0 : p[0];
    }

    /** The part of the buffers shown: the window's body size (KWin draws the window from their top left). */
    public static void crop(long handle, int width, int height) {
        if (handle != 0)
            Native.nativeSetWindowCrop(handle, width, height);
    }

    public static void refreshRate(long handle, float hz) {
        if (handle != 0 && hz > 0)
            Native.nativeSetWindowRefreshRate(handle, hz);
    }

    /** Joins the consumer's thread: never on the main thread. */
    public static void stop(long handle) {
        if (handle == 0)
            return;
        // The keyboard bound to it lets go first: no text is sent to a freed consumer.
        releaseKeyboard(handle);
        Native.nativeStopWindow(handle);
    }

    /** Consumer [handle] is going: the keyboard typing into it lets go, its taps and its task host are forgotten. */
    private static void releaseKeyboard(long handle) {
        boolean bound;
        synchronized (IME_LOCK) {
            liveHandles.remove(handle);
            taps.remove(handle);
            bound = imeHandle == handle;
            if (bound)
                imeHandle = 0;
        }
        WeakReference<Activity> task = taskHosts.remove(handle);
        Activity host = task == null ? null : task.get();
        if (bound || host != null)
            onUi(() -> {
                SystemIME i = ime;
                if (bound && i != null && i.keyboardIsOurs())
                    i.hideKeyboard();
                // The task's own input goes with its consumer (a later show makes it again): no stale activity kept.
                if (host != null && imeActivity == host)
                    dropIme();
            });
    }

    // ---- Window tasks' keyboard (Powback/PowOS#12) ----

    /**
     * Window tasks (PowosWindowActivity: a Linux window as its own Android task) whose consumer hosts its window's
     * keyboard: consumer handle -> that activity. Home's hidden input can't raise the keyboard while a task is in front
     * (Android shows it for the focused window only), and before this a task's window never asked KWin for its own
     * keyboard, so KWin sent the show to the desktop, which had no consumer on screen: no keyboard (Dolphin, 11-09).
     */
    private static final java.util.Map<Long, WeakReference<Activity>> taskHosts = new ConcurrentHashMap<>();

    /**
     * Window task [task]'s consumer [handle] for window [id] is live: KWin (cap window-ime) gives the window's
     * keyboard to it, and [task] hosts the Android keyboard for it - shown on KWin's show after a tap, typing into
     * the window's own connection, as web windows do ([ownKeyboard]). Older KWin: nothing (the desktop's path).
     */
    public static void ownTaskKeyboard(Activity task, int id, long handle) {
        if (handle == 0 || !WindowTasks.kwinCan("window-ime"))
            return;
        synchronized (IME_LOCK) {
            liveHandles.add(handle);
        }
        taskHosts.put(handle, new WeakReference<>(task));
        WindowTasks.sendLine("ime\t" + id + "\t1");
    }

    /** The task's consumer [handle] stopped (PowosWindowActivity stops it itself): its keyboard lets go. Main thread. */
    public static void releaseTaskKeyboard(long handle) {
        if (handle != 0)
            releaseKeyboard(handle);
    }

    /** A user's touch on window task consumer [handle] (PowosWindowActivity's own touch path): lets KWin's show raise it. */
    public static void taskTouch(long handle, MotionEvent e) {
        if (handle != 0 && taskHosts.containsKey(handle))
            userTouch(handle, e.getActionMasked(), e);
    }

    /** The activity hosting [handle]'s keyboard: its window task's, else home's. */
    private static Activity hostOf(long handle) {
        WeakReference<Activity> task = taskHosts.get(handle);
        Activity a = task == null ? null : task.get();
        if (a != null && !a.isDestroyed())
            return a;
        WeakReference<Activity> ref = imeHome;
        return ref == null ? null : ref.get();
    }

    /** The keyboard's hidden input off its activity (main thread). */
    private static void dropIme() {
        SystemIME i = ime;
        if (i != null) {
            android.view.View v = i.getInputView();
            if (v.getParent() instanceof ViewGroup)
                ((ViewGroup) v.getParent()).removeView(v);
        }
        ime = null;
        imeActivity = null;
    }

    /**
     * KWin (cap window-ime, kwin 0043) gives window [id]'s keyboard to its consumer [handle]: show/hide arrive on it
     * ([nativeKeyboard]) and home's keyboard types into it. After [start]; older KWin: nothing, the desktop's path.
     */
    public static void ownKeyboard(int id, long handle) {
        if (handle != 0 && WindowTasks.kwinCan("window-ime"))
            WindowTasks.sendLine("ime\t" + id + "\t1");
    }

    // ---- The Android keyboard for Linux web windows (kwin 0043, docs/WEB_WINDOWS.md 3.1) ----

    private static final Object IME_LOCK = new Object();
    /** Home's activity, hosting the keyboard (ShellBridge, home only). */
    private static volatile WeakReference<Activity> imeHome;
    /** The keyboard's hidden input in home (made on the first show, main thread only). */
    private static SystemIME ime;
    private static Activity imeActivity;
    /** The consumer the keyboard types into now (0: none). Guarded by IME_LOCK for sends vs [stop]. */
    private static long imeHandle;
    /** Consumers between [start] and [stop] (IME_LOCK): a show that arrives late never binds a stopped one. */
    private static final Set<Long> liveHandles = new java.util.HashSet<>();

    /** The user's last press while the keyboard types into a window was on home or another window: main thread. */
    private static boolean homePressed;
    /** Home's page view refused the focus by [keepsFocus]: it gets it when the user presses home ([pressed]). */
    private static WeakReference<android.view.View> refused;

    /**
     * Main thread: the keyboard types into a Linux window, so home's WebView may not take the view focus
     * ([page], HomeWebView.requestFocus). Chromium asks for it on every tap, and the keyboard would then type into the
     * page. A press on home or a field of its own lifts it ([pressed], [homeTypes]).
     */
    public static boolean keepsFocus(android.view.View page) {
        boolean bound;
        synchronized (IME_LOCK) {
            bound = imeHandle != 0;
        }
        SystemIME i = ime;
        boolean keep = i != null && SystemIME.keepsFocus(bound, i.ownsKeyboard(), homePressed);
        if (keep)
            refused = new WeakReference<>(page);
        return keep;
    }

    /** Main thread: [v] is the hidden input the keyboard types into a Linux window through, and one is bound now. */
    public static boolean isWindowInput(android.view.View v) {
        SystemIME i = ime;
        synchronized (IME_LOCK) {
            return i != null && imeHandle != 0 && v == i.getInputView();
        }
    }

    /** Any thread: the user pressed the window of consumer [handle] (0: home, or no Linux window). */
    public static void pressed(long handle) {
        MAIN.post(() -> {
            synchronized (IME_LOCK) {
                homePressed = imeHandle != handle;
            }
            android.view.View page = refused == null ? null : refused.get();
            refused = null;
            // A tap on a field of the page asked before this press was known. No field: [reclaimFocus] takes it back.
            if (homePressed && page != null)
                page.requestFocus();
        });
    }

    /** Main thread: a text field of home's own page asks for the keyboard - its WebView may take the focus. */
    public static void homeTypes() {
        homePressed = true;
    }

    /** Home's bridge: [home] hosts Linux web windows' keyboard ([nativeKeyboard]). null when it goes. */
    public static void hostIme(Activity home) {
        imeHome = home == null ? null : new WeakReference<>(home);
    }

    /** [home]'s bridge went: it hosts the keyboard no more (a newer home's registration is kept). */
    public static void unhostIme(Activity home) {
        WeakReference<Activity> ref = imeHome;
        if (ref != null && ref.get() == home)
            imeHome = null;
    }

    /** Text and keys of home's keyboard: to the bound window's consumer, on its own connection. */
    private static final SystemIME.Sink WINDOW_SINK = new SystemIME.Sink() {
        @Override
        public void text(byte[] utf8) {
            synchronized (IME_LOCK) {
                if (imeHandle != 0)
                    Native.nativeSendWindowTextInput(imeHandle, utf8);
            }
        }

        @Override
        public void key(int action, int evdevCode) {
            synchronized (IME_LOCK) {
                if (imeHandle != 0)
                    Native.nativeSendWindowKey(imeHandle, action, evdevCode);
            }
        }
    };

    /**
     * The keyboard's text with no desktop connection (SystemIME.DESKTOP: MainActivity's surface is gone, home is the
     * launcher): on the bound window's connection, else any live one - KWin (kwin 0043/0077 AnlandBackend::commitText)
     * commits a window connection's text to the focused text field exactly as the desktop's. False: no window either.
     */
    static boolean textToWindow(byte[] utf8) {
        synchronized (IME_LOCK) {
            long h = imeHandle;
            if (h == 0 && !liveHandles.isEmpty())
                h = liveHandles.iterator().next();
            if (h == 0)
                return false;
            Native.nativeSendWindowTextInput(h, utf8);
            return true;
        }
    }

    /**
     * A check's typing (ShellBridge "webwindows.imeText", tools/phone/verify/ww-kb-button.py): [text] committed through
     * the keyboard input's own InputConnection exactly as an IME commits it (commitText -> WINDOW_SINK.text ->
     * nativeSendWindowTextInput), then Enter as the IME's key event when [enter]. `input text` never took this path: its
     * key events skip the InputConnection (SystemIME's dispatchKeyEvent), so a PASS said nothing of the user's typing.
     * False: the keyboard types into no web window now. Any thread.
     */
    public static boolean imeText(String text, boolean enter) {
        synchronized (IME_LOCK) {
            if (ime == null || imeHandle == 0)
                return false;
        }
        MAIN.post(() -> {
            SystemIME i = ime;
            if (i == null)
                return;
            // The view IMM serves now, as the IME sees it: after a touch on home's page that may be the WebView, whose
            // connection takes the text away from the window (the bug this judges) - then nothing is committed.
            android.view.View served = i.servedView();
            if (served != i.getInputView()) {
                Log.w(TAG, "keyboard text for a web window: the keyboard serves "
                    + (served == null ? "no view" : served.getClass().getSimpleName()) + ", not the window's input ("
                    + i.focusNote() + ")");
                return;
            }
            android.view.inputmethod.InputConnection ic = served.onCreateInputConnection(new android.view.inputmethod.EditorInfo());
            if (ic == null) {
                Log.w(TAG, "keyboard text for a web window: no input connection");
                return;
            }
            ic.commitText(text, 1);
            if (enter) {
                ic.sendKeyEvent(new android.view.KeyEvent(android.view.KeyEvent.ACTION_DOWN, android.view.KeyEvent.KEYCODE_ENTER));
                ic.sendKeyEvent(new android.view.KeyEvent(android.view.KeyEvent.ACTION_UP, android.view.KeyEvent.KEYCODE_ENTER));
            }
            Log.i(TAG, "keyboard text for a web window: " + text.length() + " chars committed" + (enter ? " + Enter" : ""));
        });
        return true;
    }

    private static void onUi(Runnable r) {
        MAIN.post(r);
    }

    /**
     * Called by native_consumer.c's window event thread: KWin's OUTPUT_TYPE_KEYBOARD on window consumer [handle] (a
     * Linux text field in that web window gained / lost the focus). Name and signature are fixed by the JNI side.
     */
    static void nativeKeyboard(long handle, boolean visible) {
        Activity a = hostOf(handle);
        if (a == null) {
            Log.w(TAG, "keyboard " + (visible ? "show" : "hide") + " for a web window: no home to host it");
            return;
        }
        a.runOnUiThread(() -> keyboard(a, handle, visible));
    }

    /** Each window consumer's keyboard asks vs the user's touches ([TapKeyboard]): main thread. */
    private static final java.util.Map<Long, TapKeyboard> taps = new ConcurrentHashMap<>();
    private static final android.os.Handler MAIN = new android.os.Handler(android.os.Looper.getMainLooper());
    /** A held ask's tap raises the keyboard this long after the up, unless KWin's hide (the tap moved the focus) came. */
    private static final long TAP_RAISE_DELAY_MS = 250;
    /** The hidden input's lost focus is taken back this long after (see [imeFor]): a page field's editor state is known. */
    private static final long FOCUS_RECLAIM_DELAY_MS = 150;

    private static TapKeyboard tapsOf(long handle) {
        return taps.computeIfAbsent(handle, h -> new TapKeyboard(WindowTasks.kwinCan("keyboard-live")));
    }

    /** Window consumer [handle] shows a game ([TapKeyboard.setGame]): KWin's keyboard asks and touches on it raise nothing. */
    public static void gameKeyboard(long handle, boolean game) {
        if (handle != 0)
            tapsOf(handle).setGame(game);
    }

    /**
     * Main thread: the user's keyboard button on window consumer [handle]'s title bar (ui/webwindows.tsx Controls) - the
     * keyboard down if it is up for this window, else up typing into it, KWin's ask or not and a game's too. The one sure
     * path for an X11 text field: Wine/Proton keep IBus's XIM focus on the whole window (no per-field signal), so a game
     * window's asks are held ([TapKeyboard.setGame]) and the EA app's code field never raised it (11-26). True: up now.
     */
    public static boolean toggleKeyboard(long handle) {
        if (handle == 0)
            return false;
        Activity a = hostOf(handle);
        if (a == null) {
            Log.w(TAG, "keyboard button for a web window: no home to host it");
            return false;
        }
        SystemIME up = ime;
        boolean bound;
        synchronized (IME_LOCK) {
            bound = imeHandle == handle;
        }
        if (bound && up != null && up.keyboardIsOurs() && up.isImeVisible()) {
            Log.i(TAG, "keyboard button: down for a web window");
            lower(handle);
            return false;
        }
        Log.i(TAG, "keyboard button: up for a web window");
        raise(a, handle);
        return true;
    }

    /** Main thread: [nativeKeyboard]'s show or hide. */
    private static void keyboard(Activity a, long handle, boolean visible) {
        TapKeyboard t = tapsOf(handle);
        if (!visible) {
            t.hide();
            lower(handle);
        } else if (t.show(android.os.SystemClock.uptimeMillis())) {
            raise(a, handle);
        } else {
            Log.i(TAG, "keyboard asked for a web window with no touch behind it (or a game's): held");
        }
    }

    /** Main thread: the keyboard up, typing into window consumer [handle]. */
    private static void raise(Activity a, long handle) {
        SystemIME i = imeFor(a);
        if (i == null)
            return;
        synchronized (IME_LOCK) {
            if (!liveHandles.contains(handle))
                return;
            imeHandle = handle;
        }
        homePressed = false;
        Log.i(TAG, "keyboard up for a web window (its consumer types)");
        i.showKeyboard();
    }

    /** Main thread: the keyboard down if it types into [handle]. */
    private static void lower(long handle) {
        boolean bound;
        synchronized (IME_LOCK) {
            bound = imeHandle == handle;
            if (bound)
                imeHandle = 0;
        }
        SystemIME i = ime;
        // Only ours: home's own page may have the keyboard now (the user tapped the launcher's search).
        if (bound && i != null && i.keyboardIsOurs()) {
            Log.i(TAG, "keyboard down for a web window");
            i.hideKeyboard();
        }
    }

    /** Home's keyboard input, made once per activity: a 1x1 hidden view on its decor (as MainActivity's). */
    private static SystemIME imeFor(Activity a) {
        if (ime != null && imeActivity == a)
            return ime;
        if (ime != null) {
            android.view.View old = ime.getInputView();
            if (old.getParent() instanceof ViewGroup)
                ((ViewGroup) old.getParent()).removeView(old);
        }
        android.view.View decor = a.getWindow() == null ? null : a.getWindow().getDecorView();
        if (!(decor instanceof ViewGroup)) {
            Log.w(TAG, "home has no decor view for the keyboard's input");
            return null;
        }
        SystemIME i = new SystemIME(a, new SystemIME.Host() {
            @Override
            public ExtraKeysBar getExtraKeysBar() {
                return null;
            }

            @Override
            public void onImeVisibilityChanged(boolean visible) {}
        }, WINDOW_SINK);
        ((ViewGroup) decor).addView(i.getInputView(), new ViewGroup.LayoutParams(1, 1));
        // The focus taken off the hidden input while it types into a window, by anything but a text field of home's
        // page: back to it. A touch's reclaim ([userTouch]) runs right after the up, but the WebView (Chromium) takes the
        // view focus again later, from its renderer's answer to the tap - IMM then served the WebView with no connection
        // and the window got no text (ww-kb-button 12-04: "the keyboard serves no view" 5 s after the reclaim). After a
        // short delay, so a field of the page the tap focused is already a text editor and keeps the keyboard.
        i.getInputView().setOnFocusChangeListener((v, has) -> {
            if (has)
                return;
            long h;
            synchronized (IME_LOCK) {
                h = imeHandle;
            }
            if (h != 0)
                MAIN.postDelayed(() -> reclaimFocus(h), FOCUS_RECLAIM_DELAY_MS);
        });
        // Home's WINDOW focus going while the keyboard types into a window takes the keyboard with it (Android hides the
        // IME of a window that loses the focus): said in the log, so a check can tell that from the keyboard's own state
        // machine. ww-kb-button 12-12 11:37: "window focus false" after a tap that went to the user's full-screen app
        // (FF2: an Android window's press makes home non-focusable) read as the keyboard closing by itself.
        i.getInputView().getViewTreeObserver().addOnWindowFocusChangeListener(has -> {
            long h;
            synchronized (IME_LOCK) {
                h = imeHandle;
            }
            if (h != 0)
                Log.i(TAG, "keyboard for a web window: home's window " + (has ? "has the focus again" : "lost the focus")
                    + " (" + i.focusNote() + ")");
        });
        ime = i;
        imeActivity = a;
        return i;
    }

    // ---- Full screen for Linux web windows (kwin 0043 "fullscreen-request") ----

    /** KWin puts a web window's window itself full screen on request ([fullScreen]). */
    public static boolean canFullScreen() {
        return WindowTasks.kwinCan("fullscreen-request");
    }

    /** Window [id] full screen ([on]) or back: KWin calls setFullScreen; its "fullscreen <id> 1|0" answers. */
    public static void fullScreen(int id, boolean on) {
        if (canFullScreen())
            WindowTasks.sendLine("fullscreen\t" + id + "\t" + (on ? 1 : 0));
    }

    /** KWin's "fullscreen <id> 1|0" for a web window's [id]. Control channel's thread. */
    static void fullScreened(int id, boolean on) {
        Host h = host;
        if (h != null && ids.contains(id))
            h.fullScreen(id, on);
    }

    /** KWin resizes window [id] to [width] x [height] px (its client: PowOS draws the bar). Older KWin: nothing. */
    public static void size(int id, int width, int height) {
        if (WindowTasks.kwinCan("size"))
            WindowTasks.sendLine("size\t" + id + "\t" + width + "\t" + height);
    }

    /** Window [id] has the focus (a touch on it): KWin activates it; the clipboard goes to the session. */
    public static void focus(int id) {
        WindowTasks.send("focus", id);
        Runnable hook = PowosWindowActivity.focusHook;
        if (hook != null)
            hook.run();
    }

    /** Its close button: KWin closes the window, then ends the app if it stays (kwin 0041 "quit"; older: "closed"). */
    public static void quit(Context context, int id) {
        ids.remove(id);
        quitting.add(id);
        full.remove(id);
        WindowTasks.quit(context.getApplicationContext(), id);
    }

    private static final int MAX_POINTERS = 10;

    /**
     * Every pointer of [e] to window [handle] (protocol.h DOWN 0 / UP 1 / MOVE 2, then a frame), as PowosWindowActivity
     * sends a task's: pointer i at ((getX(i) + dx) / scale, (getY(i) + dy) / scale) - the body's own px.
     */
    public static void touch(long handle, MotionEvent e, float dx, float dy, float scale) {
        if (handle == 0)
            return;
        int masked = e.getActionMasked();
        int index = e.getActionIndex();
        for (int i = 0; i < e.getPointerCount(); i++) {
            int action;
            if (masked == MotionEvent.ACTION_MOVE)
                action = 2;
            else if (masked == MotionEvent.ACTION_CANCEL)
                action = 1;
            else if (i != index)
                continue;
            else if (masked == MotionEvent.ACTION_DOWN || masked == MotionEvent.ACTION_POINTER_DOWN)
                action = 0;
            else if (masked == MotionEvent.ACTION_UP || masked == MotionEvent.ACTION_POINTER_UP)
                action = 1;
            else
                continue;
            int id = e.getPointerId(i);
            if (id >= MAX_POINTERS)
                continue;
            Native.nativeSendWindowTouch(handle, action, (e.getX(i) + dx) / scale, (e.getY(i) + dy) / scale, id);
        }
        Native.nativeSendWindowTouchFrame(handle);
        userTouch(handle, masked, e);
    }

    /**
     * Main thread, after a touch on window [handle] ends: the keyboard typing into it keeps the focus on its hidden input.
     * The touch reached home's WebView, which takes the view focus on its up - and with it IMM's connection, so the
     * keyboard stayed up but the next letters went to the page, not the window ([SystemIME.reclaimFocus]).
     */
    private static void reclaimFocus(long handle) {
        boolean bound;
        synchronized (IME_LOCK) {
            bound = imeHandle == handle;
        }
        SystemIME i = ime;
        if (bound && i != null && i.reclaimFocus())
            Log.i(TAG, "keyboard focus back on the web window's input");
    }

    /** Main thread, after a tap on a game's window: the keyboard follows the game's own text field, if it says ([GameTextField]). */
    private static void gameTap(long handle) {
        Activity a = hostOf(handle);
        if (a == null)
            return;
        Boolean field = GameTextField.focused(new java.io.File(a.getFilesDir(), "run"), System.currentTimeMillis());
        if (field == null)
            return;
        SystemIME i = ime;
        boolean up;
        synchronized (IME_LOCK) {
            up = imeHandle == handle && i != null && i.keyboardIsOurs() && i.isImeVisible();
        }
        if (field == up)
            return;
        Log.i(TAG, "keyboard for a game's text field: " + (field ? "up" : "down"));
        if (field)
            raise(a, handle);
        else
            lower(handle);
    }

    /** The user's touch on window [handle]: what lets KWin's keyboard ask raise the keyboard ([TapKeyboard]). */
    private static void userTouch(long handle, int masked, MotionEvent e) {
        TapKeyboard t = tapsOf(handle);
        long now = e.getEventTime();
        if (masked == MotionEvent.ACTION_UP || masked == MotionEvent.ACTION_CANCEL)
            MAIN.post(() -> reclaimFocus(handle));
        if (masked == MotionEvent.ACTION_DOWN) {
            pressed(handle);
            t.down(now, e.getX(), e.getY());
        } else if (masked == MotionEvent.ACTION_UP && t.gameTap(now, e.getX(), e.getY())) {
            MAIN.postDelayed(() -> gameTap(handle), TAP_RAISE_DELAY_MS);
        } else if (masked == MotionEvent.ACTION_UP && t.up(now, e.getX(), e.getY())) {
            MAIN.postDelayed(() -> {
                Activity a = hostOf(handle);
                if (a == null || !t.held() || taps.get(handle) != t)
                    return;
                t.shown();
                SystemIME up = ime;
                boolean bound;
                synchronized (IME_LOCK) {
                    bound = imeHandle == handle;
                }
                if (bound && up != null && up.ownsKeyboard() && up.isImeVisible())
                    return; // already up for this window: the tap only typed into it
                Log.i(TAG, "keyboard ask for a web window: raised by the user's tap");
                raise(a, handle);
            }, TAP_RAISE_DELAY_MS);
        }
    }
}
