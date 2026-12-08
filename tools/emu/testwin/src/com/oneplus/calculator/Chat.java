package com.oneplus.calculator;

import android.app.Activity;
import android.graphics.Color;
import android.os.Bundle;
import android.util.Log;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.WindowInsets;
import android.view.inputmethod.InputMethodManager;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;

/** tools/emu/testwin: a chat-shaped window - messages filling the top, a text field pinned to the bottom
 * (adjustResize),
 *  as a messenger's. The keyboard checks (ww-keyboard.sh) tap the field and assert the field's bottom is above the
 *  keyboard's top; each layout logs "PowosTestChat field <x> <y> <w> <h> root <h> ime <px> display <id>" (window px on
 *  its display) so a check can read where the app put its field without a screenshot. */
public class Chat extends Activity {
    /** The field, and whether a tap on it still waits for its keyboard (see [showWanted]). */
    private EditText field;
    private boolean wanted;

    @Override
    protected void onCreate(Bundle b) {
        super.onCreate(b);
        final LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(Color.rgb(236, 239, 244));
        TextView log = new TextView(this);
        StringBuilder s = new StringBuilder();
        for (int i = 1; i <= 40; i++) s.append("message ").append(i).append('\n');
        log.setText(s);
        log.setGravity(Gravity.BOTTOM);
        log.setPadding(32, 32, 32, 32);
        root.addView(log, new LinearLayout.LayoutParams(-1, 0, 1));
        field = new EditText(this);
        field.setHint("Message");
        field.setBackgroundColor(Color.WHITE);
        field.setPadding(32, 32, 32, 32);
        root.addView(field, new LinearLayout.LayoutParams(-1, -2));
        // ww-keyboard's "no keyboard came up": did the tap reach the field, did it get the focus, did it ask for the IME.
        // "PowosTestChat touch <action> <x> <y> display <id> focused <bool> windowFocus <bool>", "focus <bool> ...".
        field.setOnTouchListener(new View.OnTouchListener() {
            @Override
            public boolean onTouch(View v, MotionEvent e) {
                int a = e.getActionMasked();
                if (a == MotionEvent.ACTION_UP) wanted = true;
                if (a != MotionEvent.ACTION_MOVE)
                    Log.i("PowosTestChat", "touch " + MotionEvent.actionToString(a) + " " + (int) e.getX() + " " + (int) e.getY()
                            + " display " + (v.getDisplay() == null ? -1 : v.getDisplay().getDisplayId()) + " focused " + v.isFocused() + " windowFocus " + v.hasWindowFocus());
                return false;
            }
        });
        field.setOnFocusChangeListener(new View.OnFocusChangeListener() {
            @Override
            public void onFocusChange(View v, boolean has) {
                InputMethodManager imm = getSystemService(InputMethodManager.class);
                Log.i("PowosTestChat", "focus " + has + " windowFocus " + v.hasWindowFocus() + " imeActive "
                        + (imm != null && imm.isActive(v)));
                if (has) showWanted("focus");
            }
        });
        root.addOnLayoutChangeListener(new View.OnLayoutChangeListener() {
            @Override
            public void onLayoutChange(View v, int l, int t, int r, int bt, int ol, int ot, int or, int ob) {
                int[] at = new int[2];
                field.getLocationInWindow(at);
                WindowInsets w = v.getRootWindowInsets();
                int ime = w == null ? -1 : w.getInsets(WindowInsets.Type.ime()).bottom;
                int d = getDisplay() == null ? -1 : getDisplay().getDisplayId();
                Log.i("PowosTestChat", "field " + at[0] + " " + at[1] + " " + field.getWidth() + " " + field.getHeight()
                        + " root " + v.getHeight() + " ime " + ime + " display " + d);
            }
        });
        setContentView(root);
    }

    @Override
    public void onWindowFocusChanged(boolean has) {
        super.onWindowFocusChanged(has);
        Log.i("PowosTestChat", "windowFocus " + has);
        if (has) field.post(new Runnable() {
            @Override
            public void run() {
                showWanted("windowFocus");
            }
        });
    }

    /**
     * A tap on the field asked for the keyboard: asked again (once it is served) when the field or the window gets the
     * focus. A web window's app loses its window focus for a moment on every press (the real finger lands on home's
     * window on display 0 first, then the press reaches the app's display): the field's own show at that moment is
     * refused ("Ignoring showSoftInput() ... is not served", ww-keyboard 12-03 23:37) and nothing asks again, so the
     * check never got a keyboard to judge the window's fit with. A messenger re-asks the same way on regaining focus.
     */
    private void showWanted(String why) {
        if (!wanted || !field.isFocused() || !field.hasWindowFocus()) return;
        InputMethodManager imm = getSystemService(InputMethodManager.class);
        boolean sent = imm != null && imm.showSoftInput(field, 0);
        Log.i("PowosTestChat", "keyboard asked (" + why + "): " + (sent ? "sent" : "refused"));
        if (sent) wanted = false;
    }
}
