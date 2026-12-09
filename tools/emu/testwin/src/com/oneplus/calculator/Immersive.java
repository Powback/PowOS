package com.oneplus.calculator;

import android.app.Activity;
import android.graphics.Color;
import android.os.Bundle;
import android.util.Log;
import android.view.Gravity;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.widget.TextView;

/** tools/emu/testwin: a full-screen-video-shaped app - a tap anywhere hides the system bars (as a video player's full
 *  screen does: WindowInsetsController.hide(systemBars), bars back on a swipe as transients), the next tap shows them
 *  again. titlebar-autohide.sh's own app on the PHONE (build.sh immersive -> testimmersive.apk), so the title-bar check
 *  never needs the user's Chrome (12-04..12-09: 16 tries SKIPped "Chrome runs (the user's)"). Each change logs
 *  "PowosTestImmersive immersive 1|0" so a check reads the app's own state without a screenshot. */
public class Immersive extends Activity {
    private boolean on;
    private TextView label;

    @Override
    protected void onCreate(Bundle b) {
        super.onCreate(b);
        label = new TextView(this);
        label.setGravity(Gravity.CENTER);
        label.setTextSize(28);
        label.setTextColor(Color.WHITE);
        label.setBackgroundColor(Color.rgb(20, 24, 32));
        label.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                set(!on);
            }
        });
        setContentView(label);
        set(false);
    }

    private void set(boolean full) {
        on = full;
        WindowInsetsController c = getWindow().getInsetsController();
        if (c != null) {
            c.setSystemBarsBehavior(WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
            if (full) c.hide(WindowInsets.Type.systemBars());
            else c.show(WindowInsets.Type.systemBars());
        }
        label.setText(full ? "full screen - tap to leave" : "tap for full screen");
        Log.i("PowosTestImmersive", "immersive " + (full ? 1 : 0));
    }
}
