#!/usr/bin/env python3
"""A real MPRIS2 player on the session bus, with no audio: the test double powos-shell's media.* is proved against.

This box has no playerctl and installing one would need a unit, so the player side of the protocol is served here
instead - the bus traffic is the real thing (org.mpris.MediaPlayer2 + .Player, PropertiesChanged, SetPosition).
Start one (or several, with different --name) beside dev/in-container.sh and the host's media.* has something to
report; --art names a path the SHELL must be able to read (under dev/in-container.sh that is /scratch/<file>).

    python3 mpris-fake.py [--name fakeplayer] [--title ...] [--artist ...] [--art /path.png] [--paused]

It prints every call it receives, so `powos.media.control("pause")` from the page shows up here as `-> Pause`.
"""
import argparse
import sys

import dbus
import dbus.mainloop.glib
import dbus.service
from gi.repository import GLib

PLAYER = "org.mpris.MediaPlayer2.Player"
ROOT = "org.mpris.MediaPlayer2"
PROPS = "org.freedesktop.DBus.Properties"


class Player(dbus.service.Object):
    def __init__(self, bus, args):
        super().__init__(dbus.service.BusName(f"org.mpris.MediaPlayer2.{args.name}", bus), "/org/mpris/MediaPlayer2")
        self.args = args
        self.status = "Paused" if args.paused else "Playing"
        self.position = int(args.position * 1e6)
        GLib.timeout_add_seconds(1, self.advance)

    def advance(self):
        if self.status == "Playing":
            self.position = min(self.position + 1_000_000, int(self.args.length * 1e6))
        return True

    def metadata(self):
        meta = {
            "mpris:trackid": dbus.ObjectPath("/org/mpris/MediaPlayer2/track/1"),
            "mpris:length": dbus.Int64(int(self.args.length * 1e6)),
            "xesam:title": self.args.title,
            "xesam:artist": dbus.Array([self.args.artist], signature="s"),
            "xesam:album": self.args.album,
        }
        if self.args.art:
            meta["mpris:artUrl"] = "file://" + self.args.art
        return dbus.Dictionary(meta, signature="sv")

    def props(self, interface):
        if interface == ROOT:
            return {"Identity": self.args.identity, "DesktopEntry": self.args.name, "CanRaise": True, "CanQuit": False}
        if interface == PLAYER:
            return {
                "PlaybackStatus": self.status,
                "Metadata": self.metadata(),
                "Position": dbus.Int64(self.position),
                "CanSeek": True,
                "CanGoNext": True,
                "CanGoPrevious": True,
                "CanPlay": True,
                "CanPause": True,
                "Rate": 1.0,
            }
        return {}

    @dbus.service.method(PROPS, in_signature="ss", out_signature="v")
    def Get(self, interface, name):
        return self.props(interface)[name]

    @dbus.service.method(PROPS, in_signature="s", out_signature="a{sv}")
    def GetAll(self, interface):
        return dbus.Dictionary(self.props(interface), signature="sv")

    @dbus.service.signal(PROPS, signature="sa{sv}as")
    def PropertiesChanged(self, interface, changed, invalidated):
        pass

    def say(self, **changed):
        print(f"   PropertiesChanged {list(changed)}", flush=True)
        self.PropertiesChanged(PLAYER, dbus.Dictionary(changed, signature="sv"), [])

    def set_status(self, status):
        self.status = status
        self.say(PlaybackStatus=status, Position=dbus.Int64(self.position))

    @dbus.service.method(PLAYER)
    def Play(self):
        print("-> Play", flush=True)
        self.set_status("Playing")

    @dbus.service.method(PLAYER)
    def Pause(self):
        print("-> Pause", flush=True)
        self.set_status("Paused")

    @dbus.service.method(PLAYER)
    def PlayPause(self):
        print("-> PlayPause", flush=True)
        self.set_status("Paused" if self.status == "Playing" else "Playing")

    @dbus.service.method(PLAYER)
    def Next(self):
        print("-> Next", flush=True)
        self.args.title = self.args.title + " (next)"
        self.position = 0
        self.say(Metadata=self.metadata(), Position=dbus.Int64(0))

    @dbus.service.method(PLAYER)
    def Previous(self):
        print("-> Previous", flush=True)
        self.position = 0
        self.say(Position=dbus.Int64(0))

    @dbus.service.method(PLAYER, in_signature="ox")
    def SetPosition(self, track, position):
        print(f"-> SetPosition {track} {position}", flush=True)
        self.position = int(position)
        self.say(Position=dbus.Int64(self.position))

    @dbus.service.method(ROOT)
    def Raise(self):
        print("-> Raise", flush=True)


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--name", default="fakeplayer")
    p.add_argument("--identity", default="Fake Player")
    p.add_argument("--title", default="Teardrop")
    p.add_argument("--artist", default="Massive Attack")
    p.add_argument("--album", default="Mezzanine")
    p.add_argument("--art", default="")
    p.add_argument("--length", type=float, default=330.0)
    p.add_argument("--position", type=float, default=42.0)
    p.add_argument("--paused", action="store_true")
    args = p.parse_args()
    dbus.mainloop.glib.DBusGMainLoop(set_as_default=True)
    Player(dbus.SessionBus(), args)
    print(f"mpris-fake: org.mpris.MediaPlayer2.{args.name} up ({args.title})", flush=True)
    try:
        GLib.MainLoop().run()
    except KeyboardInterrupt:
        sys.exit(0)


if __name__ == "__main__":
    main()
