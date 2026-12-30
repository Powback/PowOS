#!/usr/bin/env python3
"""popup-matrix-probe.py DIR [qt|gtk]: an app with every kind of sub-window, for popup-matrix.sh (run in PowOS).

Qt over Xwayland with QT_QPA_PLATFORM=xcb, else Wayland; "gtk" = GTK 3 (its menus are xdg_popups / override-redirect).
It opens one kind when DIR/cmd names it, one word a line: menu (File > Recent is a submenu), combo, tooltip, grow (an
override-redirect window mapped at 4x2 that grows to a menu 0.3 s later, as Steam's hidden menus may), modal, nonmodal,
file, dialog2 (a modal that opens a modal), splash, close, quit. Every event goes to DIR/log: "up <kind> WxH",
"gone <kind>", "pick <item>", "click x,y" (a press on the main window), "key <text>" (and where the key went).
"""
import os
import sys

DIR = sys.argv[1]
KIND = sys.argv[2] if len(sys.argv) > 2 else "qt"
LOG = open(os.path.join(DIR, "log"), "a", buffering=1)
ITEMS = ["Open", "Save", "Print", "Quit"]


def log(*a):
    print(*a, file=LOG, flush=True)


def commands():
    path = os.path.join(DIR, "cmd")
    try:
        with open(path) as f:
            words = f.read().split()
        os.unlink(path)
        return words
    except FileNotFoundError:
        return []


def run_qt():
    from PySide6.QtCore import QEvent, QObject, QPoint, Qt, QTimer
    from PySide6.QtGui import QColor, QPainter
    from PySide6.QtWidgets import (QApplication, QComboBox, QDialog, QFileDialog, QLabel, QLineEdit, QMenu,
                                   QPushButton, QSplashScreen, QToolTip, QVBoxLayout, QWidget)
    from PySide6.QtGui import QPixmap

    app = QApplication(sys.argv[:1])
    app.setQuitOnLastWindowClosed(False)
    keep = {}

    class Grow(QWidget):
        """An override-redirect window as Steam's menus are (no type, no parent)."""

        def __init__(self):
            super().__init__(None, Qt.Window | Qt.X11BypassWindowManagerHint | Qt.FramelessWindowHint)
            self.setWindowTitle("grow")

        def paintEvent(self, _):
            p = QPainter(self)
            p.fillRect(self.rect(), QColor(40, 90, 200))
            for i, name in enumerate(ITEMS):
                p.fillRect(4, 4 + i * 40, self.width() - 8, 36, QColor(230, 160 + i * 20, 40))
                p.drawText(14, 28 + i * 40, name)

        def mousePressEvent(self, e):
            log("pick", "grow", ITEMS[min(3, int(e.position().y()) // 40)])
            self.hide()

    class Main(QWidget):
        def __init__(self):
            super().__init__()
            self.setWindowTitle("PowOS popup matrix")
            self.setFocusPolicy(Qt.StrongFocus)
            self.combo = QComboBox(self)
            self.combo.addItems([f"Choice {i}" for i in range(12)])
            self.combo.setGeometry(20, 200, 220, 36)
            self.combo.activated.connect(lambda i: log("pick", self.combo.itemText(i)))
            self.resize(620, 420)

        def paintEvent(self, _):
            p = QPainter(self)
            p.fillRect(self.rect(), QColor(250, 250, 250))
            p.drawText(20, 30, "PowOS popup matrix")

        def mousePressEvent(self, e):
            log("click", int(e.position().x()), int(e.position().y()))

        def keyPressEvent(self, e):
            log("key", "main", e.key(), e.text())

    win = Main()
    win.show()

    def spy(widget, kind):
        class Spy(QObject):
            def eventFilter(self, w, e):
                if w is widget and e.type() == QEvent.Show:
                    log("up", kind, f"{w.width()}x{w.height()}", f"@{w.x()},{w.y()}")
                elif w is widget and e.type() == QEvent.Hide:
                    log("gone", kind)
                elif w is widget and e.type() == QEvent.KeyPress:
                    log("key", kind, e.key(), e.text())
                return False

        s = Spy(widget)
        widget.installEventFilter(s)
        keep[kind] = (widget, s)
        return widget

    def menu(at=QPoint(40, 60)):
        m = spy(QMenu(win), "menu")
        for name in ITEMS[:3]:
            m.addAction(name)
        sub = spy(QMenu("Recent", m), "submenu")
        for name in ("One", "Two", "Three"):
            sub.addAction(name)
        m.addMenu(sub)
        for i in range(4):
            m.addAction(f"More {i}")
        m.triggered.connect(lambda a: log("pick", a.text()))
        m.popup(win.mapToGlobal(at))

    def dialog(kind, modal, then=None):
        d = spy(QDialog(keep["dialog2"][0] if kind == "inner" else win), kind)
        d.setWindowTitle(f"PowOS {kind}")
        lay = QVBoxLayout(d)
        lay.addWidget(QLabel(f"A {kind} dialog"))
        edit = QLineEdit(d)
        edit.textEdited.connect(lambda t: log("text", kind, t))
        lay.addWidget(edit)
        ok = QPushButton("OK", d)
        ok.clicked.connect(lambda: (log("pick", kind, "OK"), d.close()))
        lay.addWidget(ok)
        d.setFixedSize(300, 180)
        d.setModal(modal)
        d.show()
        if then:
            QTimer.singleShot(1500, then)

    def grow():
        g = spy(Grow(), "grow")
        at = win.mapToGlobal(QPoint(60, 80))
        g.setGeometry(at.x(), at.y(), 4, 2)
        g.show()
        QTimer.singleShot(300, lambda: (g.resize(220, 168), log("grown", f"{g.width()}x{g.height()}")))
        QTimer.singleShot(9000, g.hide)

    def splash():
        px = QPixmap(360, 200)
        px.fill(QColor(200, 40, 120))
        s = spy(QSplashScreen(px), "splash")
        s.showMessage("Loading")
        s.show()
        QTimer.singleShot(6000, s.close)

    def file():
        f = spy(QFileDialog(win, "PowOS file"), "file")
        f.setOption(QFileDialog.DontUseNativeDialog, True)
        f.open()

    does = {
        "menu": menu,
        "edgemenu": lambda: menu(QPoint(win.width() - 30, win.height() - 30)),
        "combo": lambda: (spy(win.combo.view().window(), "combo"), win.combo.showPopup()),
        "tooltip": lambda: (QToolTip.showText(win.mapToGlobal(QPoint(60, 60)), "A tooltip of the popup matrix", win),
                            log("up", "tooltip")),
        "grow": grow,
        "modal": lambda: dialog("modal", True),
        "nonmodal": lambda: dialog("nonmodal", False),
        "dialog2": lambda: dialog("dialog2", True, lambda: dialog("inner", True)),
        "file": file,
        "splash": splash,
        "close": lambda: [w.hide() for w in app.topLevelWidgets() if w is not win and w.isVisible()],
        "quit": app.quit,
    }

    def poll():
        for word in commands():
            log("do", word)
            does[word]()

    t = QTimer()
    t.timeout.connect(poll)
    t.start(100)
    QTimer.singleShot(1_200_000, app.quit)  # never outlives the check
    log("ready", KIND, app.platformName())
    app.exec()


def run_gtk():
    import gi

    gi.require_version("Gtk", "3.0")
    from gi.repository import Gdk, GLib, Gtk

    win = Gtk.Window(title="PowOS popup matrix")
    win.set_default_size(620, 420)
    box = Gtk.VBox()
    win.add(box)
    combo = Gtk.ComboBoxText()
    for i in range(12):
        combo.append_text(f"Choice {i}")
    combo.connect("changed", lambda c: log("pick", c.get_active_text()))
    area = Gtk.EventBox()
    area.set_tooltip_text("A tooltip of the popup matrix")
    area.connect("button-press-event", lambda _, e: log("click", int(e.x), int(e.y)))
    box.pack_start(combo, False, False, 0)
    box.pack_start(area, True, True, 0)
    win.connect("key-press-event", lambda _, e: log("key", "main", e.keyval, e.string))
    win.show_all()
    keep = []

    def menu():
        m = Gtk.Menu()
        for name in ITEMS[:3] + ["Recent"] + [f"More {i}" for i in range(4)]:
            i = Gtk.MenuItem(label=name)
            i.connect("activate", lambda _, n=name: log("pick", n))
            if name == "Recent":
                sub = Gtk.Menu()
                for s in ("One", "Two", "Three"):
                    si = Gtk.MenuItem(label=s)
                    si.connect("activate", lambda _, n=s: log("pick", n))
                    sub.append(si)
                sub.connect("map", lambda _: log("up", "submenu"))
                sub.connect("unmap", lambda _: log("gone", "submenu"))
                i.set_submenu(sub)
            m.append(i)
        m.show_all()
        m.connect("map", lambda _: log("up", "menu"))
        m.connect("unmap", lambda _: log("gone", "menu"))
        m.attach_to_widget(area, None)
        rect = Gdk.Rectangle()
        rect.x, rect.y, rect.width, rect.height = 40, 20, 1, 1
        m.popup_at_rect(area.get_window(), rect, Gdk.Gravity.SOUTH_WEST, Gdk.Gravity.NORTH_WEST, None)
        keep.append(m)

    def dialog(modal):
        d = Gtk.Dialog(title="PowOS gtk dialog", transient_for=win, modal=modal)
        d.add_button("OK", 1)
        d.connect("response", lambda x, r: (log("pick", "OK"), x.destroy()))
        d.connect("destroy", lambda _: log("gone", "dialog"))
        d.set_default_size(300, 180)
        d.show_all()
        log("up", "dialog")

    def file():
        d = Gtk.FileChooserDialog(title="PowOS file", transient_for=win, modal=True)
        d.add_button("Cancel", 0)
        d.connect("response", lambda x, r: x.destroy())
        d.show_all()
        log("up", "file")

    does = {"menu": menu, "combo": lambda: combo.popup(), "modal": lambda: dialog(True), "nonmodal": lambda: dialog(False),
            "file": file, "quit": Gtk.main_quit}

    def poll():
        for word in commands():
            log("do", word)
            does[word]()
        return True

    GLib.timeout_add(100, poll)
    GLib.timeout_add_seconds(1200, Gtk.main_quit)
    log("ready", KIND)
    Gtk.main()


run_gtk() if KIND == "gtk" else run_qt()
