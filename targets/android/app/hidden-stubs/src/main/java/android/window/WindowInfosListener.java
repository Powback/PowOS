package android.window;

import android.util.Pair;
import android.view.InputWindowHandle;

/**
 * Stub of the framework's hidden android.window.WindowInfosListener (AOSP frameworks/base, Apache-2.0): every window
 * SurfaceFlinger composes, told again on each change (needs ACCESS_SURFACE_FLINGER: the shell user has it).
 */
public abstract class WindowInfosListener {
    public WindowInfosListener() {
        throw new RuntimeException("Stub!");
    }

    public abstract void onWindowInfosChanged(InputWindowHandle[] windowHandles, DisplayInfo[] displayInfos);

    public Pair<InputWindowHandle[], DisplayInfo[]> register() {
        throw new RuntimeException("Stub!");
    }

    public void unregister() {
        throw new RuntimeException("Stub!");
    }

    public static final class DisplayInfo {
        private DisplayInfo() {
            throw new RuntimeException("Stub!");
        }
    }
}
