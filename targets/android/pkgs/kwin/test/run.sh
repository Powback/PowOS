#!/usr/bin/env bash
# kwin anland unit tests in a throwaway gcc container, against the patched tree src-tree.sh builds (no Qt, no KWin
# build): reconnect-test.c = 0059's non-blocking try_exit_fallback(); xnativesnap-test.cpp = 0065's 1-px snap;
# task-policy-test.cpp = 0066's prompt-over-game and restore-watch decisions, 0068's own-frame vs borderless one, 0074+0076's full screen with the root (the app's and the game's own full-screen task), 0075's windows held behind a full-screen task, 0085's games with a fixed render size;
# fullscreenleave-test.cpp = 0069 + 0072: the stale-size leave refusal and its grace after a task resize;
# text-route-source-test.py = 0077: the keyboard's text to an X11 field goes as text (X11Commit), one router;
# web-dialogs-source-test.py = 0078: a web window's transient-for dialogs are windows of their own ("parent" first); 0079: with its own size and modality.
# window-icon-source-test.py = 0080: a window task's own icon file for the app (window-icons/<id>.png, "icon <id>").
# close-animation-source-test.py = 0082: no closing animation holds a closed window while the desktop has no consumer.
# own-size-source-test.py = 0090: a web window's frame follows its app's size ("own-size").
# dpms-source-test.py = 0083: a client's screen off never reaches KWin on Android (it unmapped every X11 window).
# frame-request-source-test.py = 0088: a frame callback without damage is answered at frame pace, not after 2 s.
# popup-surfaces-source-test.py = 0089: popups that grow or splash, and what a tap outside them does.
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
tree=$("$here/src-tree.sh" "${KWIN_TREE:-$here/out/src-tree}" | { grep '^/' || true; } | head -1 | cut -d' ' -f1)
# Structural only for KillPrompt; the real two-protocol hung-client gate is still mandatory.
python3 -I "$here/test/killprompt-source-test.py" "$tree"
python3 -I "$here/test/text-route-source-test.py" "$tree"
python3 -I "$here/test/web-dialogs-source-test.py" "$tree"
python3 -I "$here/test/window-icon-source-test.py" "$tree"
python3 -I "$here/test/close-animation-source-test.py" "$tree"
python3 -I "$here/test/frame-request-source-test.py" "$tree"
python3 -I "$here/test/dpms-source-test.py" "$tree"
python3 -I "$here/test/popup-surfaces-source-test.py" "$tree"
python3 -I "$here/test/own-size-source-test.py" "$tree"
docker run --rm -v "$here/test:/test:ro" -v "$tree/src/backends/anland:/anland:ro" -v "$tree/src/utils:/utils:ro" -w /tmp gcc:14 sh -c \
  'gcc -std=gnu11 -Wall -Wextra -I/anland -o r /test/reconnect-test.c /anland/display_producer.c /anland/socket_utils.c -lpthread && ./r && g++ -std=c++17 -Wall -Wextra -Werror -I/utils -o s /test/xnativesnap-test.cpp && ./s && g++ -std=c++17 -Wall -Wextra -Werror -I/anland -o t /test/task-policy-test.cpp && ./t && g++ -std=c++17 -Wall -Wextra -Werror -I/utils -o f /test/fullscreenleave-test.cpp && ./f'
