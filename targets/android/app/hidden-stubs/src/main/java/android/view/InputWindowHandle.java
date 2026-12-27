package android.view;

import android.util.Size;

/**
 * Stub of the framework's hidden android.view.InputWindowHandle (AOSP frameworks/base, Apache-2.0), the fields a
 * {@link android.window.WindowInfosListener} is read by: one window SurfaceFlinger composes.
 */
public final class InputWindowHandle {
    private InputWindowHandle() {
        throw new RuntimeException("Stub!");
    }

    public int displayId;
    public int layoutParamsType;
    /** The buffer the window last drew, in px (Android 16 fills it height first). */
    public Size contentSize;
}
