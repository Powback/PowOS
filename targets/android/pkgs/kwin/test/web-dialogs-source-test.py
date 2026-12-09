#!/usr/bin/env python3
"""Structural regression only (0078 + 0079); does NOT run KWin. Run against src-tree.sh's patched tree.
A web window's transient-for dialogs (Dolphin's Properties, a file picker, a confirm box) are windows of their own
once the app says "web-dialogs <id> 1" (cap "web-dialogs"): "parent <dialog> <id>" goes out before the dialog's
"open" and the parent's task no longer draws it (0013/0018's attach and windowAdded paths). A task that never said
it draws its dialogs as before. A focus on the parent brings its modal dialog's task to the front.
Device check later: a Linux web window opening Dolphin's Properties shows it as its own child web window.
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


# The cap and the message.
assert "web-dialogs\")}" in cpp and "popup-area web-dialogs" in cpp
assert 'f[0] == QLatin1String("web-dialogs")' in cpp and "task->setWebDialogs(" in cpp
assert "bool m_webDialogs = false;" in hdr

# Only a web window that said it, only managed dialogs of it (never popups: those are 0063's surfaces).
owns = body(cpp, "bool AnlandWindowTask::ownsDialog(")
assert "!m_webDialogs" in owns and "exportablePopup(window)" in owns and "exportableDialog(window)" in owns
assert "transientFor()" in owns
dlg = body(cpp, "bool AnlandWindowTasks::exportableDialog(")
assert "!window->isPopupWindow()" in dlg and "!window->isSpecialWindow()" in dlg and "transientFor()" in dlg

# Both ways a dialog reaches a task (opened later: windowAdded; already open: attach) check ownsDialog FIRST and
# export it instead of drawing it.
live = body(cpp, "void AnlandWindowTask::goLive(")
assert live.index("ownsDialog(added)") < live.index("also draws"), "windowAdded must export a web window's dialog"
assert "m_tasks->exportDialog(added, this);" in live
att = body(cpp, "void AnlandWindowTask::attach(")
assert att.index("ownsDialog(child)") < att.index("watchWindow(child)")
assert "m_tasks->exportDialog(child, this);" in att

# Turned on after the dialogs were drawn: they leave the task's buffers.
web = body(cpp, "void AnlandWindowTask::setWebDialogs(")
assert "unwatch(w.window);" in web and "exportDialog(w.window, this)" in web

# "parent" before "open", naming the task it is a dialog of, ahead of 0044's same-process guess.
show = body(cpp, "bool AnlandWindowTasks::show(Window *window, bool fullScreen)")
assert "if (!exportable(window) && !dialogOf)" in show
p = show.index('send({QStringLiteral("parent"), QString::number(id), QString::number(dialogOf->id()),')
# 0079 (T2b): with the dialog's own client size in the task's px and its modality, after the 3 fields 0044 readers use.
line = show[p:show.index(";", p)]
assert "own.width()" in line and "own.height()" in line and "isModal()" in line
assert "window->clientSize() * window->targetScale()" in show
assert p < show.index("relatedTask(window)") < show.index('QStringList open{QStringLiteral("open"), QString::number(id)')

# Modal: a focus on the parent raises its modal dialog's own task.
focus = body(cpp, "void AnlandWindowTask::focus(")
assert "findModal()" in focus and "ownsDialog(modal)" in focus and "m_tasks->show(m);" in focus

# An Xwayland dialog without its surface yet waits for it.
exp = body(cpp, "void AnlandWindowTasks::exportDialog(")
assert "surfaceChanged" in exp and "show(dialog);" in exp
print("web-dialogs-source-test: ok")
