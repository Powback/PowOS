#!/usr/bin/env python3
"""powos-ime-bridge (targets/android/session): the Android keyboard's text for an X11 text field arrives from KWin
as the org.powos.Keyboard X11Commit signal (kwin patch 0077) and goes to IBus's focused input context as TEXT
(the panel's commit_text) - never as key events, so @ and æøå reach Wine/X11 apps whatever their layout.
Runs the real script against a stub gi (no IBus, no D-Bus)."""
import importlib.machinery
import importlib.util
import sys
import types
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[2] / "targets/android/session/powos-ime-bridge"
subs, committed = [], []


class Session:
    def signal_subscribe(self, sender, iface, member, path, arg0, flags, cb):
        subs.append((sender, iface, member, path, cb))

    def call(self, *a):
        pass


class Text:
    @staticmethod
    def new_from_string(s):
        return ("IBusText", s)


class Panel:
    def __init__(self, **kw):
        pass

    def connect(self, *a):
        pass

    def commit_text(self, text):
        committed.append(text)


class Variant:
    def __init__(self, sig, val):
        self.val = val

    def unpack(self):
        return self.val


Gio = types.SimpleNamespace(bus_get_sync=lambda *a: Session(), BusType=types.SimpleNamespace(SESSION=0),
                            DBusSignalFlags=types.SimpleNamespace(NONE=0),
                            DBusCallFlags=types.SimpleNamespace(NO_AUTO_START=0))
IBus = types.SimpleNamespace(Text=Text, PanelService=Panel, PATH_PANEL="/p", SERVICE_PANEL="s",
                             BusNameFlag=types.SimpleNamespace(REPLACE_EXISTING=0), get_address=lambda: "a")
gi = types.ModuleType("gi")
gi.require_version = lambda *a: None
repo = types.ModuleType("gi.repository")
repo.Gio, repo.GLib, repo.IBus = Gio, types.SimpleNamespace(Variant=Variant), IBus
sys.modules.update({"gi": gi, "gi.repository": repo})

loader = importlib.machinery.SourceFileLoader("bridge", str(SCRIPT))
spec = importlib.util.spec_from_loader("bridge", loader)
mod = importlib.util.module_from_spec(spec)
loader.exec_module(mod)

# The focused X11 window's class, and what was typed as key presses: no real xdotool.
focus, typed = [""], []


def xdotool(*args):
    if args[0] == "type":
        typed.append(args[-1])
        return ""
    return focus[0]


mod.xdotool = xdotool
b = mod.Bridge()
b.listen_kwin()
assert len(subs) == 1, subs
sender, iface, member, path, cb = subs[0]
assert (sender, iface, member, path) == ("org.kde.KWin", "org.powos.Keyboard", "X11Commit", "/org/powos/Keyboard")

cb(None, ":1.5", path, iface, member, Variant("(s)", ("@",)))
assert committed == [], "no panel yet (IBus not connected): nothing to commit to"

b.connected(types.SimpleNamespace(get_connection=lambda: None, request_name=lambda *a: None))
for text in ("@", "æøå", "\"", "€😀"):
    cb(None, ":1.5", path, iface, member, Variant("(s)", (text,)))
assert committed == [("IBusText", t) for t in ("@", "æøå", "\"", "€😀")], committed
print("ok - X11Commit text goes to IBus's focused context as text (@, æøå, \", emoji)")

assert typed == [], "an app's field gets text, never key presses"

# A Proton game reads keys only (VU's login, 12-23): key presses, and IBus for what no key has.
committed.clear()
focus[0] = "steam_app_0"
cb(None, ":1.5", path, iface, member, Variant("(s)", ("Pøw@2",)))
assert typed == ["P", "w@2"] and committed == [("IBusText", "ø")], (typed, committed)
print("ok - a game's window gets key presses, the rest as text")
