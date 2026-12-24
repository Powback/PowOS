#!/usr/bin/env python3
"""Structural regression only (0083); does NOT run KWin. Run against src-tree.sh's patched tree.
Android owns the panel: a client's "screen off" (PowerDevil's idle timeout) must not reach the workspace, which unmaps
every X11 window for it. Device check: verify/linux-win-screen-off.sh.
"""
from pathlib import Path
import sys

src = Path(sys.argv[1]) / "src"
text = (src / "wayland/dpms.cpp").read_text()
body = text[text.index("::org_kde_kwin_dpms_set("):text.index("::sendSupported()")]
guard = body.index("BackendOutput::Capability::Dpms")
assert guard < body.index("DpmsState::Off;") < body.index("requestDpmsState(dpms)")
assert "Capability::Dpms" not in (src / "backends/anland/anland_output.cpp").read_text()
print("dpms-source-test: ok")
