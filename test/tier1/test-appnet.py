#!/usr/bin/env python3
"""lib/apps/powos-appnet (docs/APP-NETWORK.md) in network namespaces: a "phone" with Android's rule layout (a VPN over
tun0 for every app, wlan0 under it) and the "world" at the other end of both, where every packet that arrives is
looked at. A leak is a packet from the phone that isn't for the test's own proxies. Needs root in a container."""
import ctypes, importlib.machinery, importlib.util, json, os, signal, socket, struct, subprocess, sys, tempfile, threading, time

HERE = os.path.dirname(os.path.abspath(__file__))
TOOL = os.path.join(HERE, "../../lib/apps/powos-appnet")
sh = lambda c, check=True, **k: subprocess.run(c, shell=True, check=check, capture_output=True, text=True, **k)
if os.environ.get("APPNET_TEST") != "1":
    # Asked for by name only: it rewrites network rules and loads BPF into the kernel it runs on, a shared one in a container.
    print("SKIP: test-appnet runs with APPNET_TEST=1, in a privileged container on a machine that may break (docs/APP-NETWORK.md)")
    sys.exit(0)
if os.getuid() or not (os.path.exists("/.dockerenv") or os.path.exists("/run/.containerenv")) or \
        sh("command -v ip iptables-restore ip6tables setpriv && ip netns add anprobe && ip netns del anprobe", check=False).returncode:
    print("SKIP: test-appnet needs root in a privileged container with iproute2, iptables and setpriv")
    sys.exit(0)

A, B, C, D, X, PLAIN = 10201, 10202, 10203, 10204, 10205, 10206  # proxy 1, proxy 2, untouched, direct, blocked, another
PKGS = {"app.a": A, "app.b": B, "app.c": C, "app.d": D, "app.x": X, "app.plain": PLAIN, "app.sys": 1001, "app.twin": A}
WIFI, VPN, SITE, SITE6 = "10.1.0.2", "10.2.0.2", "203.0.113.5", "2001:db8:5::5"
P1, P2 = "10.9.0.1", "10.9.0.2"  # the test's proxies; each leaves from its own address
fails = []


def ok(what, good, more=""):
    print(("ok   " if good else "FAIL ") + what + (f"  [{more}]" if more != "" and not good else ""), flush=True)
    good or fails.append(what)


# --- the world: a site that says who asks, two proxies, a DNS server, a sniffer
WORLD = r'''
import socket, struct, sys, threading, base64
def serve(fam, addr, fn):
    s = socket.socket(fam); s.setsockopt(1, 2, 1); s.bind(addr); s.listen(50)
    def loop():
        while True:
            c, who = s.accept(); threading.Thread(target=fn, args=(c, who), daemon=True).start()
    threading.Thread(target=loop, daemon=True).start()
def site(c, who): c.sendall(who[0].encode()); c.close()
def join(a, b):
    def go(x, y):
        try:
            while d := x.recv(4096): y.sendall(d)
        except OSError: pass
        try: y.shutdown(1)
        except OSError: pass
    t = threading.Thread(target=go, args=(a, b)); t.start(); go(b, a); t.join(); a.close(); b.close()
def out(me, host, port):
    print("asked", me, host, port, flush=True)
    return socket.create_connection(("203.0.113.5" if not host[0].isdigit() else host, port), 5, (me, 0))
def socks(c, who):
    c.recv(1); c.recv(c.recv(1)[0]); c.sendall(b"\5\2"); c.recv(1); u = c.recv(c.recv(1)[0]); p = c.recv(c.recv(1)[0])
    if (u, p) != (b"me", b"s3cret"): c.sendall(b"\1\1"); c.close(); return
    c.sendall(b"\1\0"); k = c.recv(4)[3]
    host = socket.inet_ntoa(c.recv(4)) if k == 1 else c.recv(c.recv(1)[0]).decode()
    port = struct.unpack(">H", c.recv(2))[0]
    o = out("10.9.0.1", host, port); c.sendall(b"\5\0\0\1" + bytes(6)); join(c, o)
def http(c, who):
    h = b""
    while not h.endswith(b"\r\n\r\n"): h += c.recv(1)
    host, port = h.split()[1].decode().rsplit(":", 1)
    o = out("10.9.0.2", host, int(port)); c.sendall(b"HTTP/1.1 200 ok\r\n\r\n"); join(c, o)
serve(2, ("203.0.113.5", 443), site); serve(10, ("2001:db8:5::5", 443), site)
serve(2, ("10.9.0.1", 1080), socks); serve(2, ("10.9.0.2", 8080), http)
s = socket.socket(17, 3, socket.htons(3))
def sniff():
    while True:
        f, a = s.recvfrom(2048)
        if a[2] == 4: continue
        t = struct.unpack(">H", f[12:14])[0]
        if t == 0x800:
            src, dst, pr = socket.inet_ntoa(f[26:30]), socket.inet_ntoa(f[30:34]), f[23]; o = 14 + (f[14] & 15) * 4
        elif t == 0x86dd:
            src, dst, pr, o = socket.inet_ntop(10, f[22:38]), socket.inet_ntop(10, f[38:54]), f[20], 54
            if pr in (0, 58): continue
        else: continue
        print("pkt", a[0], src, dst, pr, struct.unpack(">H", f[o + 2:o + 4])[0], flush=True)
threading.Thread(target=sniff, daemon=True).start()
print("ready", flush=True); sys.stdin.read()
'''
APP = r'''
import socket, struct, sys
what, dev = sys.argv[1], sys.argv[2]
def dns(name, kind=1):
    s = socket.socket(2, 2); s.settimeout(.7); s.connect(("10.8.0.1", 53))
    s.send(b"\1\2\1\0\0\1\0\0\0\0\0\0" + b"".join(bytes([len(l)]) + l.encode() for l in name.split(".")) + b"\0" + struct.pack(">HH", kind, 1))
    r = s.recv(512); return socket.inet_ntoa(r[-4:]) if r[7] else None
def tcp(fam, host):
    s = socket.socket(fam); s.settimeout(2)
    if dev != "-": s.setsockopt(1, 25, dev.encode())
    s.connect((host, 443)); return s.recv(99).decode()
def udp(fam, host):
    s = socket.socket(fam, 2)
    if dev != "-": s.setsockopt(1, 25, dev.encode())
    for _ in range(2): s.sendto(b"quic", (host, 443))
    return "sent"
try:
    print({"tcp4": lambda: tcp(2, "203.0.113.5"), "tcp6": lambda: tcp(10, "2001:db8:5::5"), "udp4": lambda: udp(2, "203.0.113.5"),
           "udp6": lambda: udp(10, "2001:db8:5::5"), "name": lambda: tcp(2, dns("photos.example")), "aaaa": lambda: dns("photos.example", 28),
           "steal": lambda: tcp(2, "127.0.0.1")}[what]())
except Exception as e: print("ERR", e)
'''
tmp = tempfile.mkdtemp()
os.chmod(tmp, 0o755)
app_py = tmp + "/app.py"
open(app_py, "w").write(APP)
os.chmod(app_py, 0o644)


def app(uid, what, dev="-"):
    return sh(f"nsenter --net=/run/netns/phone setpriv --reuid {uid} --clear-groups {sys.executable} {app_py} {what} {dev}", check=False).stdout.strip()


def tool(q):
    r = sh(f"nsenter --net=/run/netns/phone {TOOL} call", input=json.dumps(q), check=False)
    return json.loads(r.stdout) if r.stdout.startswith("{") else {"error": r.stderr}


def pkgs(m=PKGS):
    os.makedirs("/data/system", exist_ok=True)
    open("/data/system/p.new", "w").write("".join(f"{p} {u} 0 /data/user/0/{p} default none 0 1 1 @null\n" for p, u in m.items()))
    os.replace("/data/system/p.new", "/data/system/packages.list")


world_lines = []


def seen(fn):
    """(fn's answer, the phone's packets that arrived meanwhile but weren't for a proxy)"""
    time.sleep(0.15)
    n = len(world_lines)
    r = fn()
    time.sleep(0.25)
    return r, [l for l in world_lines[n:] if l.startswith("pkt") and l.split()[1] != "lo" and l.split()[3] not in (P1, P2)]


def silent(uid, label, kinds=("tcp4", "tcp6", "udp4", "udp6", "name"), devs=("-", "wlan0", "tun0")):
    for k in kinds:
        for d in devs if k != "name" else ("-",):
            r, leak = seen(lambda: app(uid, k, d))
            ok(f"{label}: {k}{'' if d == '-' else ' bound to ' + d} doesn't get out", not leak and WIFI not in r and VPN not in r, (r, leak[:3]))


def snapshot():
    # (sorted: rules of one priority are for different uids, their order is when they were added)
    return "\n".join("\n".join(sorted(sh(f"nsenter --net=/run/netns/phone {c}").stdout.splitlines())) for c in ("ip rule", "ip -6 rule", "ip route show table 7010 || true", *(
        f"{i}tables -w -t {t} -S" for i in ("ip", "ip6") for t in ("raw", "filter")), "iptables -w -t nat -S"))


def until(fn, t=60):
    end = time.time() + t
    while time.time() < end:
        if fn():
            return True
        time.sleep(0.1)
    return False


def daemon():
    p = subprocess.Popen(["nsenter", "--net=/run/netns/phone", TOOL, "run"], stderr=open(tmp + "/log", "a"))
    until(lambda: "10.9.0.1" in app(A, "tcp4"))
    return p


for n in ("phone", "world"):
    sh(f"ip netns del {n}", check=False)
    sh(f"ip netns add {n}; nsenter --net=/run/netns/{n} ip link set lo up")
sh(f"rm -rf /var/lib/powos/appnet")
for dev, net in (("wlan0", 1), ("tun0", 2)):
    sh(f"nsenter --net=/run/netns/phone ip link add {dev} type veth peer name {dev} netns world")
    for n, h in (("phone", 2), ("world", 1)):
        sh(f"nsenter --net=/run/netns/{n} ip addr add 10.{net}.0.{h}/24 dev {dev}; nsenter --net=/run/netns/{n} ip addr add 2001:db8:{net}::{h}/64 dev {dev} nodad; nsenter --net=/run/netns/{n} ip link set {dev} up")
    for f, gw in (("", f"10.{net}.0.1"), ("-6 ", f"2001:db8:{net}::1")):
        sh(f"nsenter --net=/run/netns/phone ip {f}route add default via {gw} dev {dev} table 10{net}")
sh("nsenter --net=/run/netns/world ip addr add 203.0.113.5/32 dev lo; nsenter --net=/run/netns/world ip addr add 2001:db8:5::5/128 dev lo nodad")
for a in (P1, P2, "10.8.0.1"):
    sh(f"nsenter --net=/run/netns/world ip addr add {a}/32 dev lo")


def android_rules():
    for f in ("", "-6 "):
        sh(f"nsenter --net=/run/netns/phone ip {f}rule flush; nsenter --net=/run/netns/phone ip {f}rule add pref 0 lookup local", check=False)
        for r in ("pref 13000 fwmark 0x0/0x20000 iif lo uidrange 0-60000 lookup 102", "pref 16000 fwmark 0x10064/0x1ffff iif lo lookup 101",
                  "pref 28000 fwmark 0x65/0xffff lookup 101", "pref 31000 fwmark 0x0/0xffff iif lo lookup 101", "pref 32000 unreachable"):
            sh(f"nsenter --net=/run/netns/phone ip {f}rule add {r}")


android_rules()
world = subprocess.Popen(["nsenter", "--net=/run/netns/world", sys.executable, "-c", WORLD], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
threading.Thread(target=lambda: [world_lines.append(l.strip()) for l in world.stdout], daemon=True).start()
until(lambda: "ready" in world_lines)
pkgs()
before = snapshot()
run = None
try:
    ok("the test's own ground: an app goes out over the VPN", app(A, "tcp4") == VPN, app(A, "tcp4"))
    ok("the leak detector sees a plain app's UDP", bool(seen(lambda: app(A, "udp4"))[1]))

    one = tool({"op": "save", "name": "one", "type": "socks5", "host": P1, "port": 1080, "user": "me", "password": "s3cret"})
    two = tool({"op": "save", "name": "two", "type": "http", "host": P2, "port": 8080})
    ok("proxies saved, the password never given back", one.get("saved") and "s3cret" not in json.dumps(one), one)
    ok("saving a proxy changes no rule", snapshot() == before)
    ok("settings are root's only", oct(os.stat("/var/lib/powos/appnet").st_mode)[-3:] == "700" and oct(os.stat("/var/lib/powos/appnet/proxies.json").st_mode)[-3:] == "600")
    ok("a system uid is refused", "error" in tool({"op": "set", "pkg": "app.sys", "mode": "blocked"}))
    r = [tool({"op": "set", "pkg": "app.a", "mode": "proxy", "proxy": one["saved"]}), tool({"op": "set", "pkg": "app.b", "mode": "proxy", "proxy": two["saved"]}),
         tool({"op": "set", "pkg": "app.d", "mode": "direct"}), tool({"op": "set", "pkg": "app.x", "mode": "blocked"})]
    ok("four apps set", not any("error" in x for x in r), r)
    ok("a shared uid says who else it counts for", tool({"op": "get", "pkg": "app.twin"}).get("app", {}).get("mode") == "proxy" and r[0].get("shared") == ["app.twin"])
    ok("a proxy in use can't be deleted", "error" in tool({"op": "delete", "id": one["saved"]}))

    silent(A, "no forwarder yet")
    run = daemon()
    ok("app A goes through proxy 1 (SOCKS5, password)", app(A, "tcp4") == P1, app(A, "tcp4"))
    ok("app B goes through proxy 2 (HTTP CONNECT)", app(B, "tcp4") == P2, app(B, "tcp4"))
    ok("app C is untouched: the VPN, IPv6 and UDP too", app(C, "tcp4") == VPN and app(C, "tcp6") == "2001:db8:2::2" and seen(lambda: app(C, "udp4"))[1])
    ok("app D goes past the VPN, IPv4 and IPv6", (app(D, "tcp4"), app(D, "tcp6")) == (WIFI, "2001:db8:1::2"), (app(D, "tcp4"), app(D, "tcp6")))
    ok("the proxy resolves the name", app(A, "name") == P1 and any(l == f"asked {P1} photos.example 443" for l in world_lines))
    ok("no IPv6 address is given for a name", app(A, "aaaa") == "None", app(A, "aaaa"))
    for u, n in ((A, "app A"), (B, "app B")):
        silent(u, n, ("tcp6", "udp4", "udp6", "name"))
        silent(u, n, ("tcp4",), ("wlan0", "tun0"))
    silent(X, "blocked")
    silent(A + 10000, "app A's SDK sandbox", ("udp4", "tcp6"))
    r = sh(f"nsenter --net=/run/netns/phone setpriv --reuid {PLAIN} --clear-groups {sys.executable} -c \"import socket;s=socket.create_connection(('127.0.0.1',700),2);s.settimeout(2);s.send(b'x');print(s.recv(9))\"", check=False)
    ok("another app can't use the forwarder", "b''" in r.stdout or "reset" in r.stderr, r)

    # Android's resolver: a socket of uid 1051, tagged with the app it asks for (the map netd keeps)
    spec = importlib.util.spec_from_loader("appnet", importlib.machinery.SourceFileLoader("appnet", TOOL))
    an = importlib.util.module_from_spec(spec)
    sys.dont_write_bytecode = True
    spec.loader.exec_module(an)
    m = None
    if sh("mountpoint -q /sys/fs/bpf || mount -t bpf bpf /sys/fs/bpf", check=False).returncode:
        print("SKIP: no bpf filesystem here: the resolver's part not tested")
    else:
        os.makedirs("/sys/fs/bpf/netd_shared", exist_ok=True)
        sh("rm -f /sys/fs/bpf/netd_shared/*")
        try:
            m = an.bpf(0, struct.pack("<5I", 1, 8, 8, 64, 0))
        except OSError as e:
            m = None
            print(f"SKIP: no BPF for this container ({e}): the resolver's part not tested")
    if m is not None:
        path = ctypes.create_string_buffer(an.TAGS.encode())
        an.bpf(6, struct.pack("<QI", ctypes.addressof(path), m))
        os.kill(run.pid, signal.SIGHUP)
        ok("the resolver's rules are in", until(lambda: "powos_appnet_dns" in sh("nsenter --net=/run/netns/phone iptables -w -t nat -S").stdout))
        full = snapshot()
        os.kill(run.pid, signal.SIGHUP)
        time.sleep(3)
        ok("a pass with nothing to do leaves the rules as they are", snapshot() == full)
        NETD = ("import socket,struct,sys,os,ctypes\nsys.dont_write_bytecode=True\nimport importlib.machinery as im,importlib.util as iu\n"
                f"an=iu.module_from_spec(iu.spec_from_loader('a',im.SourceFileLoader('a',{TOOL!r})));an.__loader__.exec_module(an)\n"
                "p=ctypes.create_string_buffer(an.TAGS.encode());m=an.bpf(7,struct.pack('<QII',ctypes.addressof(p),0,0))\n"
                "s=socket.socket(2,2);k=ctypes.create_string_buffer(s.getsockopt(1,57,8),8);v=ctypes.create_string_buffer(struct.pack('<II',int(sys.argv[1]),0xffffff82),8)\n"
                "an.bpf(2,struct.pack('<IIQQQ',m,0,ctypes.addressof(k),ctypes.addressof(v),0));os.fchown(s.fileno(),1051,-1);s.settimeout(1)\n"
                "s.connect(('10.8.0.1',53));s.send(b'\\1\\2\\1\\0\\0\\1\\0\\0\\0\\0\\0\\0\\6photos\\7example\\0\\0\\1\\0\\1')\n"
                "try: r=s.recv(512); print('fake' if r[7] and r[-4]==198 else 'empty')\nexcept Exception as e: print('ERR',e)")
        netd = lambda u: seen(lambda: subprocess.run(["nsenter", "--net=/run/netns/phone", sys.executable, "-c", NETD, str(u)], capture_output=True, text=True).stdout.strip())
        ok("Android's resolver asking for app A: answered here, nothing sent", netd(A) == ("fake", []), netd(A))
        r = netd(C)
        ok("Android's resolver asking for app C: its usual server", r[1] and "10.8.0.1" in r[1][0], r)
        r = netd(X)
        ok("Android's resolver asking for the blocked app: nothing sent", not r[1], r)

    # a network or VPN change: Android rewrites its rules; netd starting again flushes every rule
    full = snapshot()
    android_rules()
    ok("rules back after a rewrite", until(lambda: snapshot() == full))
    ok("app A still through its proxy after it", app(A, "tcp4") == P1)
    sh("nsenter --net=/run/netns/phone ip rule del pref 13000; nsenter --net=/run/netns/phone ip -6 rule del pref 13000")
    ok("VPN off: A by its proxy, C and D on Wi-Fi", (app(A, "tcp4"), app(C, "tcp4"), app(D, "tcp4")) == (P1, WIFI, WIFI))
    silent(A, "VPN off", ("udp4", "tcp6"))
    android_rules()
    until(lambda: snapshot() == full)

    run.send_signal(signal.SIGSTOP)  # the watcher held, each layer alone
    sh("nsenter --net=/run/netns/phone ip rule del pref 500; for i in 1 2 3 4 5 6 7 8; do nsenter --net=/run/netns/phone ip rule del pref 501; nsenter --net=/run/netns/phone ip -6 rule del pref 501; done", check=False)
    silent(X, "ip rules gone, blocked")
    silent(A, "ip rules gone", ("tcp6", "udp4", "udp6"))
    for i in ("ip", "ip6"):
        sh(f"nsenter --net=/run/netns/phone {i}tables -w -t raw -F; nsenter --net=/run/netns/phone {i}tables -w -t filter -F")
    sh("nsenter --net=/run/netns/phone iptables -w -t nat -F")
    r = [seen(lambda: app(A, k))[1] for k in ("tcp4", "tcp6", "udp4", "udp6")]
    ok("CONTROL: with every closing rule gone the same test does leak", all(r), r)
    run.send_signal(signal.SIGCONT)
    os.kill(run.pid, signal.SIGHUP)
    ok("all of it back at the next pass", until(lambda: snapshot() == full))
    for i in ("ip", "ip6"):
        sh(f"nsenter --net=/run/netns/phone {i}tables -w -t raw -F; nsenter --net=/run/netns/phone {i}tables -w -t filter -F")
    sh("nsenter --net=/run/netns/phone iptables -w -t nat -F")
    silent(A, "iptables flushed, the ip rules alone", devs=("-",))
    for _ in range(12):  # flushed again and again while passes run: whatever moment it hits, it must not stay
        os.kill(run.pid, signal.SIGHUP)
        time.sleep(0.13)
        sh("nsenter --net=/run/netns/phone iptables -w -t raw -F; nsenter --net=/run/netns/phone iptables -w -t nat -F")
    os.kill(run.pid, signal.SIGHUP)
    ok("flushed in the middle of a pass: back all the same", until(lambda: snapshot() == full))
    os.kill(run.pid, signal.SIGHUP)
    until(lambda: snapshot() == full)

    sh("nsenter --net=/run/netns/world ip addr del 10.9.0.1/32 dev lo")
    silent(A, "proxy down")
    ok("B isn't bothered by A's proxy", app(B, "tcp4") == P2)
    t = tool({"op": "test", "id": one["saved"]})
    ok("Test says the proxy doesn't answer", not t["ok"] and t["error"], t)
    sh("nsenter --net=/run/netns/world ip addr add 10.9.0.1/32 dev lo")
    ok("A works again once it is back", until(lambda: app(A, "tcp4") == P1))

    pkgs(PKGS | {"app.a": 10301, "app.twin": 10301})
    ok("reinstalled with a new uid: closed", until(lambda: "10301" in sh("nsenter --net=/run/netns/phone iptables -w -t raw -S").stdout, 2))
    ok("and through its proxy", until(lambda: app(10301, "tcp4") == P1))
    silent(10301, "new uid", ("udp4", "tcp6"))
    pkgs()
    until(lambda: "10301" not in snapshot())

    run.kill()
    run.wait()
    silent(A, "forwarder killed")
    for f in ("", "-6 "):
        sh(f"nsenter --net=/run/netns/phone ip {f}rule flush; nsenter --net=/run/netns/phone ip {f}rule add pref 0 lookup local", check=False)
    for i in ("ip", "ip6"):
        for t in ("raw", "filter"):
            sh(f"nsenter --net=/run/netns/phone {i}tables -t {t} -F; nsenter --net=/run/netns/phone {i}tables -t {t} -X")
    sh("nsenter --net=/run/netns/phone iptables -w -t nat -F; nsenter --net=/run/netns/phone iptables -w -t nat -X")
    sh("nsenter --net=/run/netns/phone ip route flush table 7010", check=False)
    android_rules()
    ok("a reboot (the ground again as it was)", snapshot() == before)
    sh("nsenter --net=/run/netns/phone sh /var/lib/powos/appnet/closed.sh")
    silent(A, "boot, only the closing script")
    silent(X, "boot, only the closing script, blocked", ("tcp4", "udp6"))
    run = daemon()
    ok("then the rest: A through its proxy", app(A, "tcp4") == P1)
    ok("the same rules as before the reboot", until(lambda: snapshot() == full))

    for p in ("app.a", "app.b", "app.d", "app.x"):
        tool({"op": "set", "pkg": p, "mode": "normal"})
    ok("all back to Normal: every rule gone", until(lambda: snapshot() == before), snapshot())
    ok("and the forwarder ended by itself", until(lambda: run.poll() is not None), run.poll())
    ok("app A over the VPN as before", app(A, "tcp4") == VPN)
    ok("no password in the log", "s3cret" not in open(tmp + "/log").read())
finally:
    print(open(tmp + "/log").read()[-1500:] if os.path.exists(tmp + "/log") else "")
    if run and run.poll() is None:
        run.kill()
    world.kill()
    for n in ("phone", "world"):
        sh(f"ip netns del {n}", check=False)
    sh("rm -rf /sys/fs/bpf/netd_shared /sys/fs/bpf/powos_appnet_dns", check=False)
print(f"{len(fails)} failed" if fails else "all passed")
sys.exit(bool(fails))
