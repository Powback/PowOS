#!/usr/bin/env python3
"""Structural regression only (0090); does NOT run KWin. Run against src-tree.sh's patched tree.
A web window's frame follows its app's size: "own-size <id> w h refused" goes out before "open" (the size the app opened
it at), when the app resizes itself, and when its size hints refuse the task's size - then it is shown whole, scaled.
Before, Steam's 1575x990 sign-in window sat in an 1135x1364 frame, cut off on the right (12-28)."""
from pathlib import Path
import sys

cpp = (Path(sys.argv[1]) / "src/backends/anland/anland_window_task.cpp").read_text()


def body(marker):
    start = cpp.index("{", cpp.index(marker))
    depth, end = 1, start + 1
    while depth:
        depth += (cpp[end] == "{") - (cpp[end] == "}")
        end += 1
    return cpp[start + 1:end - 1]


assert "screen own-size web popup-area" in cpp and 'f[0] == QLatin1String("own-size")' in cpp
show = body("bool AnlandWindowTasks::show(Window *window, bool fullScreen)")
assert show.index("task->tellOwnSize(false);") < show.rindex('QStringLiteral("open")')
assert "refusesTaskSize()" in body("bool AnlandWindowTask::fitsWindow()")
assert "targetScale()" in body("qreal AnlandWindowTask::scale()").split("return m_window ?")[0], "never blown up"
assert "tellOwnSize(true);" in body("void AnlandWindowTask::resizeTo(")
assert "tellOwnSize(true);" in body("void AnlandWindowTask::goLive(")
refit = body("void AnlandWindowTask::refit()")
assert refit.index("tellOwnSize(false);") < refit.index("\": sized back\"")
assert "!m_followsOwnSize" in body("bool AnlandWindowTask::refusesTaskSize()"), "other tasks keep what they had"
print("own-size source checks passed")
