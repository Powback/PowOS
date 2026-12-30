#!/usr/bin/env python3
"""Structural regression only (0088); does NOT run KWin. Run against src-tree.sh's patched tree.
A client's frame callback without damage must reach the window's task and be answered at frame pace, not by the 2 s
keepalive, and never while the task is not shown or a new frame is still to be drawn (render() answers then).
"""
from pathlib import Path
import sys

src = Path(sys.argv[1]) / "src"
surface = (src / "scene/surfaceitem_wayland.cpp").read_text()
body = surface[surface.index("::handleSurfaceCommitted()"):surface.index("::getOrCreateSubSurfaceItem(")]
assert "hasFrameCallbacks()" in body and "window()->frameRequested()" in body
task = (src / "backends/anland/anland_window_task.cpp").read_text()
assert "&Window::frameRequested" in task
assert task.count("&AnlandWindowTask::answerFrameRequest);") == task.count("m_keepalive.setInterval("), "a constructor without it"
answer = task[task.index("void AnlandWindowTask::answerFrameRequest()"):task.index("void AnlandWindowTask::markStale()")]
assert answer.index("State::Live || !m_newestQueued") < answer.index("framePainted(")
interval = int(task.split("s_frameRequestMs = ")[1].split(";")[0])
assert interval <= 17, interval
print("frame-request-source-test: ok")
