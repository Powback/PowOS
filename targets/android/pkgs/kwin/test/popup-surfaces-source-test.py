"""Structural regression only (0062-0064, 0089); does NOT run KWin. Run against src-tree.sh's patched tree.
A web window's popups: one mapped tiny (Steam's 4x2 px menus) is asked about again as it grows; an app's splash screen is
its window's popup; "dismiss" sends an Escape per open X11 menu level and none for a tooltip; the tap that closes a
grabbing xdg_popup is no click for the window; a popup is drawn at its window's scale.
Run for real: tools/phone/verify/popup-matrix.sh (emulator with KWin, tools/emu/linux.sh check popup-matrix).
"""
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


live = body("void AnlandWindowTask::goLive(")
assert live.count("tinyPopup(") == 2 and live.count("ownWhenGrown(") == 2, "opened later and already open"
grown = body("void AnlandWindowTask::ownWhenGrown(")
assert "frameGeometryChanged" in grown and "popupOwner(popup) == this" in grown and "watchWindow(popup)" in grown

owner = body("AnlandWindowTask *AnlandWindowTasks::popupOwner(")
assert "popup->isSplash()" in owner and "isSplash()" in body("bool AnlandWindowTask::exportablePopup(")

menus = body("int AnlandWindowTask::x11Menus(")
assert "isTooltip()" in menus and "pointerGrabbed()" in menus
again = body("void AnlandWindowTask::dismissX11Menu(")
assert "x11Menus() < open" in again and "m_dismissLeft--" in again and "activeWindow() != m_window" in again

touch = body("void AnlandWindowTask::processInputEvent(")
assert touch.index("hasPopupGrab()") < touch.index("if (grabbed)") < touch.index("notifyTouchDown(")

scale = body("qreal AnlandWindowTask::scale(")
assert "m_popupOf->scale()" in scale and "targetScale" not in body("void AnlandWindowTask::tellPopup(")
print("popup-surfaces (0089): ok")
