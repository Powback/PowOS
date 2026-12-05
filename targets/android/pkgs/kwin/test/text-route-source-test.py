#!/usr/bin/env python3
"""Structural regression only (0077); does NOT run KWin. Run against src-tree.sh's patched tree.
The Android keyboard's committed text (the desktop's consumer and a window task's) goes through ONE router,
AnlandBackend::commitText: to an X11 text field as text (the X11Commit D-Bus signal -> powos-ime-bridge -> IBus),
never through KWin's key-event fallback, which typed keycodes of KWin's own layout (@ came out as " in Wine,
æøå never arrived). The device check is tools/phone/verify/kbd-text-x11.sh.
"""
from pathlib import Path
import re
import sys

anland = Path(sys.argv[1]) / "src/backends/anland"
cpp = (anland / "anland_backend.cpp").read_text()
hdr = (anland / "anland_backend.h").read_text()
task = (anland / "anland_window_task.cpp").read_text()


def body(text, marker):
    start = text.index("{", text.index(marker))
    depth, end = 1, start + 1
    while depth:
        depth += (text[end] == "{") - (text[end] == "}")
        end += 1
    return text[start + 1:end - 1]


route = body(cpp, "void AnlandBackend::commitText(")
# An X11 field first: the signal, and nothing else for that text.
x11 = route.index("if (x11TextFocused())")
assert route.index("Q_EMIT X11Commit(text);", x11) < route.index("return;", route.index("Q_EMIT X11Commit"))
assert route.index("Q_EMIT X11Commit") < route.index("im->commitText(text)")
focus = body(cpp, "bool AnlandBackend::x11TextFocused()")
assert "m_x11TextFocus" in focus and "xWaylandConnection()" in focus
# Both text paths use the router; nothing in the backend hands keyboard text to KWin's InputMethod past it.
assert "commitText(QString::fromUtf8(text));" in body(cpp, "void AnlandBackend::sendTextInputToKWin(")
assert "m_tasks->backend()->commitText(QString::fromUtf8(text));" in task
assert len(re.findall(r"im->commitText\(", cpp + task)) == 1, "keyboard text must go through AnlandBackend::commitText"
# The signal is on the bus the bridge listens to.
assert "Q_SCRIPTABLE void X11Commit(const QString &text);" in hdr
assert "QDBusConnection::ExportScriptableSignals" in cpp
print("text-route-source-test: ok")
