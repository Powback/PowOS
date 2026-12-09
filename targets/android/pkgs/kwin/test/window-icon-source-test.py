#!/usr/bin/env python3
"""Structural regression only (0080); does NOT run KWin. Run against src-tree.sh's patched tree.
A window task's own icon (Window::icon(): X11 _NET_WM_ICON - a Wine/Proton window's PE icon -, else its desktop
file's) is written to $XDG_RUNTIME_DIR/window-icons/<id>.png before its "open", again with "icon <id>" when it
changes, and removed with the task: the app's switcher card shows it when no desktop entry names the window.
Device check later: a Wine window's switcher card shows the exe's icon.
"""
from pathlib import Path
import sys

anland = Path(sys.argv[1]) / "src/backends/anland"
cpp = (anland / "anland_window_task.cpp").read_text()
hdr = (anland / "anland_window_task.h").read_text()


def body(text, marker):
    start = text.index("{", text.index(marker))
    depth, end = 1, start + 1
    while depth:
        depth += (text[end] == "{") - (text[end] == "}")
        end += 1
    return text[start + 1:end - 1]


assert "static void writeIcon(const Window *window, uint32_t id);" in hdr and "static void dropIcon(uint32_t id);" in hdr
path = body(cpp, "static QString iconPath(uint32_t id)")
assert 'qEnvironmentVariable("XDG_RUNTIME_DIR")' in path and '"/window-icons/"' in path and '".png"' in path
write = body(cpp, "void AnlandWindowTasks::writeIcon(")
assert "window->icon()" in write and "QSaveFile" in write and "file.commit()" in write
assert "QFile::remove(path)" in write, "no icon: the old file (another session's id) goes"
assert "ReadOther" in write, "the app (another uid when rooted) reads it"

# Written before the new task's "open" (the app's first card has it), never after.
show = body(cpp, "bool AnlandWindowTasks::show(Window *window, bool fullScreen)")
w, o = show.index("writeIcon(window, id)"), show.rindex('QStringList open{QStringLiteral("open"), QString::number(id)')
assert w < o

# A change: the file again, then "icon <id>".
assert "&Window::iconChanged" in cpp
ch = cpp[cpp.index("&Window::iconChanged"):]
ch = ch[:ch.index("});")]
assert ch.index("writeIcon(m_window, m_id)") < ch.index('QStringLiteral("icon")')

# Gone with the task.
assert "dropIcon(task->id())" in body(cpp, "void AnlandWindowTasks::remove(AnlandWindowTask *task)")
print("window-icon-source-test: ok")
