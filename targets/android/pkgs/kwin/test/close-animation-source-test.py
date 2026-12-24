#!/usr/bin/env python3
"""Structural regression only (0082); does NOT run KWin. Run against src-tree.sh's patched tree.
With no desktop consumer, or one that takes no frames (the screen off), the render loop stands still: a closing animation would never end and would keep the closed
window's buffer. So the backend turns closing animations off for every window then (and back on for exactly those),
and each default-on effect that can hold a closed window honours it - also when its opening animation still runs.
Device check: verify/kwin-idle-popups.sh.
"""
from pathlib import Path
import sys

src = Path(sys.argv[1]) / "src"


def body(path, marker):
    text = (src / path).read_text()
    start = text.index("{", text.index(marker))
    depth, end = 1, start + 1
    while depth:
        depth += (text[end] == "{") - (text[end] == "}")
        end += 1
    return text[start + 1:end - 1]


B = "backends/anland/anland_backend.cpp"
O = "backends/anland/anland_output.cpp"
fallback = body(B, "void AnlandBackend::enterFallback()")
assert fallback.index("m_inFallback = true;") < fallback.index("updateCloseAnimations()")
back = body(B, "void AnlandBackend::onReconnectTimer()")
assert back.index("resumeRendering()") < back.index("updateCloseAnimations()")
# Unseen is both: no consumer, or a connected one that hasn't taken the frame in flight (the screen off).
assert "m_inFallback || m_outputs[0]->isUnseen()" in body(B, "bool AnlandBackend::desktopUnseen() const")
assert "skipCloseAnimations(desktopUnseen())" in body(B, "void AnlandBackend::updateCloseAnimations()")
assert "m_unseenTimer->start()" in body(O, "bool AnlandOutput::present(")
for taken in ("void AnlandOutput::onConsumerReady()", "void AnlandOutput::stopRendering()", "void AnlandOutput::resize("):
    assert "setUnseen(false)" in body(O, taken), taken
every = body(B, "void AnlandBackend::skipCloseAnimations(bool skip)")
assert "m_closeSkipped.clear()" in every and "if (!workspace())" in every
assert "if (!window->skipsCloseAnimation())" in body(B, "void AnlandBackend::skipCloseAnimation(Window *window)")
# KWin makes its Workspace after the backend: connected any earlier, the hook is on nothing (3.89 and 3.90: no effect).
text = (src / B).read_text()
assert text.index("&Application::workspaceCreated") < text.index("&Workspace::windowAdded")
assert "connect(workspace(), &Workspace::windowAdded" in body(B, "&Application::workspaceCreated, this, [this]()")

closed = body("plugins/slidingnotifications/slidingnotifications.cpp", "::onWindowClosed(EffectWindow *window)")
assert closed.index("skipsCloseAnimation()") < closed.index("hasActiveFullScreenEffect()") and "m_animations.erase(window)" in closed
closed = body("plugins/slidingpopups/slidingpopups.cpp", "::slotWindowClosed(EffectWindow *w)")
assert closed.index("skipsCloseAnimation()") < closed.index("slideOut(w)") and "m_animations.erase(w)" in closed
assert "keepAlive && !w->skipsCloseAnimation()" in body("effect/animationeffect.cpp", "::_windowClosed(EffectWindow *w)")
print("close-animation-source-test: ok")
