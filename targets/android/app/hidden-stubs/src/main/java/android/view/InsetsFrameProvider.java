package android.view;

/**
 * Stub of the framework's hidden android.view.InsetsFrameProvider (AOSP frameworks/base, Apache-2.0): what a system
 * window puts in WindowManager.LayoutParams.providedInsets to BE an insets source - SystemUI's status bar declares
 * itself with one of type statusBars(). The window manager then treats the window as that bar: a full-screen app that
 * hides the status bar hides every statusBars source's window with it (InsetsStateController.onBarControlTargetChanged),
 * and the system's swipe shows them all transiently. Adding such a window needs STATUS_BAR_SERVICE
 * (DisplayPolicy.validateAddingWindowLw). Signature checked on the OnePlus Open, Android 16 (framework.jar, 12-05).
 */
public class InsetsFrameProvider {
    public InsetsFrameProvider(Object owner, int index, int type) {
        throw new RuntimeException("Stub!");
    }
}
