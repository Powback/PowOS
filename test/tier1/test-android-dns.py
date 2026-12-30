#!/usr/bin/env python3
"""test-android-dns.py - the phone's /etc/resolv.conf follows the DNS of Android's current network.

Runs the real targets/android/session/android-nm (D-Bus stubbed) on a fake $XDG_RUNTIME_DIR/dns, and powos-start.sh's
own resolv.conf lines on a fake root. Usage: python3 test/tier1/test-android-dns.py
"""
import os
import re
import subprocess
import sys
import tempfile
import types
from unittest import mock

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
fails = 0


def check(what, got, want):
    global fails
    ok = got == want
    fails += not ok
    print(("PASS: " if ok else "FAIL: ") + what + ("" if ok else f"\n  got  {got!r}\n  want {want!r}"))


def servers(text):
    return re.findall(r"^nameserver (\S+)$", text, re.M)


def read(path):
    with open(path) as f:
        return f.read()


def write(path, text):
    with open(path, "w") as f:
        f.write(text)


with tempfile.TemporaryDirectory() as tmp:
    dns, resolv = os.path.join(tmp, "dns"), os.path.join(tmp, "etc", "resolv.conf")
    os.mkdir(os.path.dirname(resolv))

    # Before a session: powos-start.sh's block.
    start = read(f"{ROOT}/targets/android/rooted/powos-start.sh")
    block = re.search(r"^# DNS.*?\n\n", start, re.M | re.S).group(0)

    def boot():
        subprocess.run(["sh", "-c", "getprop() { :; }\n" + block], env={"PATH": os.environ["PATH"], "R": tmp}, check=True)

    write(resolv, "nameserver 192.168.50.100\nnameserver 1.1.1.1\n")  # what every phone has from before
    boot()
    check("first start: a 1 s timeout", "options timeout:1\n" in read(resolv), True)
    check("first start: the Pi-hole, a public server last", servers(read(resolv)), ["192.168.50.100", "1.1.1.1"])

    # The session's android-nm, its paths moved into tmp.
    os.environ["XDG_RUNTIME_DIR"] = tmp
    write(dns, "172.30.0.100\n")
    gi = mock.MagicMock()
    src = read(f"{ROOT}/targets/android/session/android-nm").replace('"/etc/resolv.conf"', repr(resolv))
    src = src.replace('"/proc/self/comm"', repr(os.path.join(tmp, "comm")))
    nm = types.ModuleType("android_nm")
    inode = os.stat(resolv).st_ino
    with mock.patch.dict(sys.modules, {"gi": gi, "gi.repository": gi.repository}):
        exec(compile(src, "android-nm", "exec"), nm.__dict__)
    nm.conn = mock.MagicMock()
    check("session start: the VPN's DNS", servers(read(resolv)), ["172.30.0.100", "1.1.1.1"])
    boot()
    check("powos-start.sh again (a session start, a deploy): kept", servers(read(resolv)), ["172.30.0.100", "1.1.1.1"])

    bound = open(resolv)  # a running sandbox's bind mount: the same inode
    for what, line, want in (
            ("VPN down, on Wi-Fi", "192.168.1.1", ["192.168.1.1", "1.1.1.1"]),
            ("IPv6 with a scope", "fe80::1%wlan0 10.0.0.1 10.0.0.2", ["fe80::1%wlan0", "10.0.0.1", "1.1.1.1"]),
            ("a public server the network itself names", "1.1.1.1", ["1.1.1.1"]),
            ("no network: the last one stays", "", ["1.1.1.1"]),
            ("not addresses: ignored", "10.0.0.3 nonsense", ["10.0.0.3", "1.1.1.1"]),
            ("VPN up again", "172.30.0.100", ["172.30.0.100", "1.1.1.1"])):
        write(dns, line + "\n")
        nm.update()
        check(what, servers(read(resolv)), want)
    check("still a 1 s timeout", "options timeout:1\n" in read(resolv), True)
    check("the same file, so running sandboxes see it", (os.stat(resolv).st_ino, servers(bound.read())),
          (inode, ["172.30.0.100", "1.1.1.1"]))
    bound.close()
    write(resolv, "nameserver 9.9.9.9\n")
    nm.update()
    check("overwritten by something else: put back", servers(read(resolv)), ["172.30.0.100", "1.1.1.1"])

sys.exit(1 if fails else 0)
