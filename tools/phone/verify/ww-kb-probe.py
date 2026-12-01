#!/usr/bin/env python3
"""ww-kb-probe.py OUT_FILE: an X11 text field for ww-kb-button.sh (run in PowOS with QT_QPA_PLATFORM=xcb).

One window ("wwc-kbb-check") holding one focused line edit. Enter writes the field's text to OUT_FILE and quits. A Qt
window draws no frame of its own, so KWin decorates it and the page gives it PowOS's title bar - where the keyboard
button lives - as Wine's windows get it. zenity (GTK + libadwaita) draws its own frame (_GTK_FRAME_EXTENTS: ownFrame,
no PowOS bar), which is why the 11-26 run found "no Keyboard button on w2's bar". Quits by itself after 120 s.
"""
import sys

from PySide6.QtCore import QTimer
from PySide6.QtWidgets import QApplication, QLineEdit


def main():
    out = sys.argv[1]
    app = QApplication(sys.argv[:1])
    field = QLineEdit()
    field.setWindowTitle("wwc-kbb-check")
    field.setPlaceholderText("type-here")
    field.resize(520, 120)

    def done():
        with open(out, "w") as f:
            f.write(field.text() + "\n")
        app.quit()

    field.returnPressed.connect(done)
    field.show()
    field.setFocus()
    QTimer.singleShot(120_000, app.quit)
    sys.exit(app.exec())


if __name__ == "__main__":
    main()
