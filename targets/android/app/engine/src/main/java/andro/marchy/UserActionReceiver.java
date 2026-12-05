package andro.marchy;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

public class UserActionReceiver extends BroadcastReceiver {
    static final String EXTRA_RESPONSE = "response";
    /** Text committed as the Android keyboard commits it (SystemIME's sink: the desktop's text input) - the verify
     *  check kbd-text-x11.sh types through it (the receiver isn't exported: root or the app only). */
    static final String EXTRA_TEXT = "text";

    @Override
    public void onReceive(Context context, Intent intent) {
        String text = intent.getStringExtra(EXTRA_TEXT);
        if (text != null) {
            SystemIME.DESKTOP.text(text.getBytes(java.nio.charset.StandardCharsets.UTF_8));
            return;
        }
        MainActivity activity = MainActivity.sInstance;
        if (activity != null && !activity.isFinishing())
            activity.performUserAction(intent.getStringExtra(EXTRA_RESPONSE));
    }
}
