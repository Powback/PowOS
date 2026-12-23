package andro.marchy;

import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;

/**
 * Whether a text field inside a running game has the focus, for games that can say so: a helper beside the game writes
 * 1 or 0 to run/game-text-field (lib/mods/vu-textfield.py for Venice Unleashed). Wine itself reports a whole
 * game window as one text field, which says nothing ([TapKeyboard.setGame]).
 */
final class GameTextField {
    /** The helper writes at least every 5 s: an older file is one it left behind when it was killed. */
    static final long STALE_MS = 15_000;

    private GameTextField() {}

    /** True / false: a field has the focus or not. null: no running game says. */
    static Boolean focused(File run, long nowMs) {
        File file = new File(run, "game-text-field");
        if (nowMs - file.lastModified() > STALE_MS)
            return null;
        try {
            return "1".equals(new String(Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8).trim());
        } catch (IOException e) {
            return null;
        }
    }
}
