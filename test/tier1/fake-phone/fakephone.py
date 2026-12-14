#!/usr/bin/env python3
"""test/tier1/fake-phone/fakephone.py - a FAKE PHONE for the phone checks' tests (test-powcheck.py): no device.

FakePhone(tmp) writes into tmp:
  adb.sh     `adb.sh shell <string>` runs <string> in a real sh (the phone's), PATH = the fake binaries below, as the
             shell uid (FAKE_UID=2000); `su -c <s>` runs <s> as root (FAKE_UID=0). Every call is logged (calls.log).
  bin/       su, id (FAKE_UID, never the host's), cmd (notification post / dreams), dumpsys (dreams, battery, notification, power, media_session), settings, input, am,
             logcat, wm - all reading/writing state.json, with the phone's real rules where checks tripped on them:
             `cmd dreams start-dreaming` is root-only and the verb is start-dreaming; a notification posted as root is
             listed under no package; Somnambulator does nothing unless state["somnambulator"] is true.
  cdp.sh     `cdp.sh eval <page> <js>`: the js run with a fake page (window.__powosHost / PowosHost bridge, localStorage,
             document) in cdp-page.js - one node per FakePhone, reached over tmp/cdp.sock, close() stops it - and printed as cdp.ts prints (JSON.stringify(v, null, 1)). The bridge's methods
             answer from state.json; args that aren't a JSON array are refused as the host refuses them
             ("cannot be converted to JSONArray"). state["cdp_fail"] = N: the next N calls are transport misses.
  on         state["on"] = [{"when": "<command prefix>", "set": {...}}]: the phone's reaction to a check's own
             action (a tap on a tile, a post): the first rule whose "when" starts the command line ("input tap 10 20",
             "cmd notification post") is merged into the state (dicts deep, None deletes) and used up - so a shade page's
             DOM (state["dom"][page][selector], elements' "children" the same) can change as the real one does.
  idle.sh    prints "idle=<state idle> screen=<state screen>".
  shot.sh    writes state["shot_png"] (a path) to the out file.
"""
import json
import os
import stat
import subprocess
import sys
import time
import weakref

HERE = os.path.dirname(os.path.abspath(__file__))


class Clock:
    """Real epoch plus skipped polling delays; subprocess I/O keeps its real timeout.

    Inject into powcheck only, never the global time module: node/adb and signal's
    watchdog still run normally. Each fake phone starts with a fresh offset.
    """
    def __init__(self):
        self.elapsed = 0.0

    def time(self):
        return time.time() + self.elapsed

    def sleep(self, seconds):
        if seconds < 0:
            raise ValueError("sleep length must be non-negative")
        self.elapsed += seconds

    def __getattr__(self, name):
        return getattr(time, name)

STATE0 = {
    "settings": {"secure": {}, "system": {}},
    "notifs": [], "next_id": 1, "dream": None, "charging": True, "somnambulator": False,
    "timers": {}, "automations": [], "local": {}, "dom": {}, "idle": 600, "screen": "Awake",
    "cdp_fail": 0, "logcat": [], "tasks": [], "size": "1116x2484", "power": "Awake", "front": "",
}

BIN = r'''#!/usr/bin/env python3
import json, os, sys, time
S = os.environ["FAKE_STATE"]
st = json.load(open(S))
def save(): json.dump(st, open(S, "w"))


def on_kb_button(a):
    """A tap on the keyboard button toggles the keyboard; one on the window's body (outside kb_button_rect, when the
    test gives it) leaves it up and bound - home's SystemIME.reclaimFocus hands the keyboard back to the window."""
    r = st.get("kb_button_rect")
    if not r: return True
    x, y = int(float(a[1])), int(float(a[2]))
    return r[0] <= x < r[0] + r[2] and r[1] <= y < r[1] + r[3]
me, a = os.path.basename(sys.argv[0]), sys.argv[1:]
def stamp(): t = time.time(); return time.strftime("%m-%d %H:%M:%S", time.localtime(t)) + f".{int(t * 1000) % 1000:03d}"
uid = int(os.environ.get("FAKE_UID", "2000"))
out = []
if me == "su":
    # `su -c <s>` = root; `su <uid> -c <s>` = that uid (powcheck's notif_post on a root adb shell: su 2000 -c).
    to = "0"
    if a[:1] and a[0] != "-c": to, a = a[0], a[1:]
    if a[:1] != ["-c"] or not to.isdigit(): sys.exit(64)
    os.environ["FAKE_UID"] = to
    os.execvp("sh", ["sh", "-c", a[1]])
elif me == "id":
    # The phone's uid, never the host's: the real `id` answered the test runner's own uid (0 in the .58 tier1
    # container), so powcheck took its root path there and the tests failed only off the Mac (12-09).
    print(uid if a[:1] == ["-u"] else f"uid={uid}")
elif me == "cmd" and a[:2] == ["notification", "post"]:
    r = a[2:]; title = ""
    if r[:1] == ["-t"]: title, r = r[1], r[2:]
    tag, text = r[0], " ".join(r[1:])
    pkg = "com.android.shell" if uid == 2000 else "android"
    if uid == 0: pkg = None  # 2f7e6f20: as root it is listed under no package the host shows
    i = st["next_id"]; st["next_id"] += 1
    if pkg: st["notifs"].append({"key": f"0|{pkg}|{i}|{tag}|{uid}", "pkg": pkg, "title": title, "text": text, "tag": tag})
    save(); out.append("Notification posted.") if pkg else None
elif me == "cmd" and a[:1] == ["dreams"]:
    if uid != 0: out.append("Security exception: Shell does not have permission"); print("\n".join(out)); sys.exit(255)
    if a[1:2] == ["start-dreaming"]:
        c = st["settings"]["secure"].get("screensaver_components")
        if c and st["charging"]: st["dream"] = c
    elif a[1:2] == ["stop-dreaming"]: st["dream"] = None
    else: out.append(f"Unknown command: {a[1:2]}")
    save()
elif me == "cmd" and a[:2] == ["notification", "unsnooze"]:
    back = [n for n in st.get("snoozed", []) if n["key"] == a[2]]
    st["snoozed"] = [n for n in st.get("snoozed", []) if n["key"] != a[2]]; st["notifs"] += back; save()
elif me == "dumpsys":
    w = a[0] if a else ""
    if w == "dreams": out.append(f"  mCurrentDream={'DreamToken' + st['dream'] if st['dream'] else 'null'}")
    elif w == "battery": out.append(f"  AC powered: {'true' if st['charging'] else 'false'}\n  USB powered: false")
    elif w == "media_session": out.append(f"    state=PlaybackState {{state={3 if st.get('playing') else 2}, position=0}}")
    elif w == "power": out.append(f"  mWakefulness={st['power']}")
    # The keyguard (st "keyguard": none | swipe | pin): Android's trust dump (deviceLocked=1 only for a secure one that
    # shows) and the policy's keyguard state.
    elif w == "trust": out.append(f" User \"Owner\" (id=0, flags=0xc13) (current): trusted=0, trustManaged=0, deviceLocked={int(st.get('keyguard') == 'pin')}, strongAuthRequired=0x0")
    elif w == "window" and not a[1:]: out.append(f"  isKeyguardShowing={'true' if st.get('keyguard', 'none') != 'none' else 'false'}")
    elif w == "window" and a[1:2] == ["policy"]:
        kg = st.get("keyguard", "none")
        out.append(f"  KeyguardServiceDelegate\n    showing={'true' if kg != 'none' else 'false'}\n    secure={'true' if kg == 'pin' else 'false'}")
    elif w == "activity": out.append(f"  mResumedActivity: ActivityRecord{{1 u0 {st['front']} t1}}" if st.get("front") else "")
    elif w == "input_method": out.append(f"  mInputShown={'true' if st.get('ime_shown') else 'false'}")
    elif w == "notification":
        out += [f"  NotificationRecord(key={n['key']}: tag={n['tag']} text={n['text']})" for n in st["notifs"]]
        out += ["  Snoozed notifications:"] + [f"    {n['key']} tag={n['tag']}" for n in st.get("snoozed", [])]
elif me == "settings":
    ns, key = a[1], a[2]
    if a[0] == "get": out.append(str(st["settings"][ns].get(key, "null")))
    elif a[0] == "put": st["settings"][ns][key] = a[3]; save()
    elif a[0] == "delete": st["settings"][ns].pop(key, None); save()
elif me == "input":
    if a[:2] == ["keyevent", "KEYCODE_BACK"]: st["dream"] = None; st["ime_shown"] = False
    if a[:1] == ["tap"] and st.get("tap_ends_dream", True): st["dream"] = None  # a dream ends on a touch
    if a[:1] == ["tap"] and st.get("kb_button") and st.get("wins") and on_kb_button(a):  # the title bar's keyboard button (toggleKeyboard)
        up = not st.get("ime_shown")
        if st["kb_button"] == "up-only": up = True
        st["ime_shown"] = up; st["ime_bound"] = up
        st["logcat"].append(stamp() + f"  1  1 I WebWindowSource: keyboard button: {'up' if up else 'down'} for a web window")
    st.setdefault("input", []).append(" ".join(a)); save()
elif me == "am":
    if a[:1] == ["start"] and "android.intent.category.HOME" in a and st.get("home_comes", True):
        st["front"] = "com.powos.app/andro.marchy.HomeShell"; save()
    elif a[:1] == ["start"] and "com.android.systemui/.Somnambulator" in a and st["somnambulator"]:
        st["dream"] = st["settings"]["secure"].get("screensaver_components"); save()
    elif a[:1] == ["start"] and "android.intent.action.SEND" in a:  # LiveTextActivity's report: its reads, logged
        for r in st.get("livetext", []): st["logcat"].append(stamp() + "  1  1 I LiveText: result " + json.dumps(r, separators=(",", ":")))
        save(); out.append("Starting: Intent { act=android.intent.action.SEND }")
    elif a[:1] == ["start"] and "-n" in a:
        comp = a[a.index("-n") + 1]; st["front"] = comp.replace("/.", "/" + comp.split("/")[0] + ".") if "/." in comp else comp; mode = a[a.index("--windowingMode") + 1] if "--windowingMode" in a else "1"
        tid = 100 + len(st["tasks"]); st["tasks"].append({"id": tid, "comp": comp, "mode": {"1": "fullscreen", "5": "freeform"}.get(mode, mode)}); save()
        out.append("Status: ok")
    elif a[:2] == ["stack", "list"]:
        out += [f"RootTask id={t['id']} bounds=[0,0][1,1] displayId=0 userId=0\n  taskId={t['id']}: {t['comp']} bounds=[0,0][1,1] userId=0 visible=true mode={t['mode']}" for t in st["tasks"]]
    elif a[:2] == ["stack", "remove"]:
        st["tasks"] = [t for t in st["tasks"] if str(t["id"]) != a[2]]; save()
elif me == "pm" and a[:1] == ["dump"]:
    out.append(st.get("pm_dump", ""))
elif me == "content":
    if a[:1] == ["query"] and st.get("media_id") and "--where" in a and st.get("pushed"): out.append(f"Row: 0 _id={st['media_id']}")
    elif a[:1] == ["delete"]: st["media_deleted"] = a[a.index("--uri") + 1]; save()
elif me == "am" and a[:1] == ["broadcast"]:
    out.append("Broadcast completed: result=0")
elif me == "logcat":
    lines = st["logcat"]
    if "-T" in a: m = a[a.index("-T") + 1]; lines = [l for l in lines if l[:18] >= m]
    if "-s" in a: tags = a[a.index("-s") + 1:]; lines = [l for l in lines if any(f" {t}:" in l for t in tags)]
    out += lines
elif me == "wm" and a[:1] == ["dismiss-keyguard"]:  # a swipe keyguard goes; a PIN one raises its pad (recorded)
    st.setdefault("input", []).append("wm dismiss-keyguard")
    if st.get("keyguard") == "swipe": st["keyguard"] = "none"
    elif st.get("keyguard") == "pin": st["pin_pad"] = True
    save()
elif me == "wm" and a[:1] == ["size"]:
    out.append(f"Physical size: {st['size']}")
elif me == "cmd" and a[:1] == ["device_state"]:
    if uid != 0: sys.exit(255)
    if not st.get("fold_works", True): sys.exit(0)
    if a[1:3] == ["state", "3"]: st["size"] = "2268x2440"
    elif a[1:3] == ["state", "0"]: st["size"] = "1116x2484"
    elif a[1:3] == ["state", "reset"]: st["size"] = st.get("size0", "1116x2484")
    save()
def merge(d, p):
    for k, v in p.items():
        if v is None: d.pop(k, None)
        elif isinstance(v, dict) and isinstance(d.get(k), dict): merge(d[k], v)
        else: d[k] = v
line = " ".join([me] + a)
for i, r in enumerate(st.get("on", [])):
    if line.startswith(r["when"]):
        st["on"].pop(i); merge(st, r.get("set", {})); save(); break
if out: print("\n".join(out))
'''

CDP = r'''// The fake page as one long-lived node per fake phone (a node start per call was ~185 ms of the suite's time, 56 calls
// in one focus-modes run): cdp.sh sends its argv over tmp/cdp.sock, gets {out, rc}. One request at a time, each with
// state.json read fresh as the per-call process read it; once answered (or its caller gone) a request saves nothing.
const fs = require("fs"), vm = require("vm"), path = require("path"), net = require("net");
const S = process.argv[2];
let busy = Promise.resolve();
net.createServer({ allowHalfOpen: true }, c => {  // cdp.sh half-closes after its argv; the answer still goes back
  let b = "", gone = false;
  c.on("error", () => gone = true);
  c.on("data", d => b += d);
  c.on("close", () => gone = true);
  c.on("end", () => { busy = busy.then(() => new Promise(r => handle(JSON.parse(b), (out, rc) => { if (!gone) c.end(JSON.stringify({ out, rc })); r(); }, () => gone))); });
}).listen(path.join(path.dirname(S), "cdp.sock"), () => console.log("ready"));
function handle(argv, reply, isGone) {
let done = false;
const end = (out, rc) => { if (!done) { done = true; reply(out, rc); } };
const st = JSON.parse(fs.readFileSync(S, "utf8"));
const save = () => { if (!done && !isGone()) fs.writeFileSync(S, JSON.stringify(st)); };
fs.appendFileSync(path.join(path.dirname(S), "cdp.log"), argv.join(" ").slice(0, 2000) + "\n");
const [cmd, page, js] = argv;
if (st.cdp_fail > 0) { st.cdp_fail--; save(); return end("cdp: adb: phone offline\n", 2); }
if (cmd !== "eval") return end("", 2);
const methods = {
  "notifications.list": () => ({ items: st.notifs.map(n => ({ key: n.key, pkg: n.pkg, title: n.title, text: n.text, time: 1, clearable: true })), snooze: st.snooze !== false }),
  "notifications.dismiss": ([k]) => { st.notifs = st.notifs.filter(n => n.key !== k); return true; },
  "system.tool": ([name, a]) => {
    // TimeTools.kt's shapes: ok(say, data) = {ok, say, data}; an unconfirmed CONFIRM action {ok:false, needs_confirm}.
    const ok = (say, data) => ({ ok: true, say, data: data || {}, action: name });
    if (name === "battery") return ok("Battery at 80 percent", { percent: 80, charging: true });
    if (name === "timer_start") {
      st.timers[a.name] = a.seconds;
      if (!st.timer_no_notif) st.notifs.push({ key: "0|com.powos.app|7|timer|10200", pkg: "com.powos.app", title: "Timer", text: a.name.replace(/^c/, "C"), tag: "timer" });
      return ok("Timer started", { name: a.name });
    }
    if (name === "timer_cancel") {
      const had = a.name in st.timers; delete st.timers[a.name];
      st.notifs = st.notifs.filter(n => n.tag !== "timer");
      return had ? { ...ok("Cancelled"), undo: { action: "timer_start", args: { name: a.name } } } : { ok: false, say: "No such timer" };
    }
    if (name === "timer_list") return ok("", { timers: Object.entries(st.timers).map(([n, s]) => ({ name: n, left_s: s - 1 })) });
    st.alarms = st.alarms || [];
    if (name === "alarm_set") { st.alarms.push({ time: a.time, label: a.label, days: [] }); if (st.alarm_twice) st.alarms.push({ time: a.time, label: a.label }); return ok("Alarm set"); }
    if (name === "alarm_list") return ok("", { alarms: st.alarms });
    if (name === "alarm_delete") {
      if (!a.confirm && !st.alarm_no_gate) return { ok: false, confirm: true, needs_confirm: true, say: "Delete it?" };
      st.alarms = st.alarms.filter(x => x.label !== a.label); return ok("Deleted");
    }
    throw "unknown tool " + name;
  },
  "automations.list": () => st.automations,
  "automations.save": ([l]) => {
    if (!Array.isArray(l)) throw "Value " + JSON.stringify(l) + " cannot be converted to JSONArray";
    // The app's exact alarm, at once: a time automation saved runs (lastRan = its minute + 1 s) and posts its text.
    for (const a of l) if (st.automations_run && a.trigger?.kind === "time" && !a.lastRan) {
      a.lastRan = fire(a.trigger.at) + 1000; a.lastResult = "notified";
      st.notifs.push({ key: "0|com.powos.app|9|null|10200", pkg: "com.powos.app", title: "PowOS", text: a.actions[0].text, tag: "null" });
    }
    st.automations = l; return l;
  },
  "automations.next": ([t]) => fire(t.at),
  "webwindows.list": () => st.wins || [],
  "webwindows.close": ([id]) => { st.wins = (st.wins || []).filter(w => w.id !== id); return true; },
  "webwindows.imeText": ([t, enter]) => {
    if (st.no_ime_text) throw "unknown method webwindows.imeText";
    if (!st.ime_shown || !st.ime_bound) return false;
    st.typed = (st.typed || "") + (st.ime_drops ? "" : t);
    st.logcat.push(stamp() + `  1  1 I WebWindowSource: keyboard text for a web window: ${t.length} chars committed` + (enter ? " + Enter" : ""));
    if (enter) { st.probe_out = st.typed; st.wins = []; if (!st.ime_sticks) { st.ime_shown = false; st.ime_bound = false; } }
    return true;
  },
  "qs.state": () => ({ dnd: !!st.dnd }),
  "qs.toggle": ([k]) => { st[k] = !st[k]; return true; },
  "lock.sensor": () => st.sensor || { kind: "side", enrolled: true },
};
function stamp() { const d = new Date(), z = (n, w = 2) => String(n).padStart(w, "0");
  return `${z(d.getMonth() + 1)}-${z(d.getDate())} ${z(d.getHours())}:${z(d.getMinutes())}:${z(d.getSeconds())}.${z(d.getMilliseconds(), 3)}`; }
function fire(at) { const [h, m] = at.split(":").map(Number), d = new Date(); d.setHours(h, m, 0, 0); if (+d <= Date.now()) d.setDate(d.getDate() + 1); return +d; }
const host = { resolve: () => {}, reject: () => {} };
const window = {
  __powosHost: host,
  PowosHost: { postMessage(s) {
    const [id, m, aj] = JSON.parse(s); let args;
    try { args = JSON.parse(aj); } catch { args = null; }
    if (st.no_answer > 0) { st.no_answer--; save(); return; }  // the bridge's own 8 s timeout says "no answer"
    setTimeout(() => {
      if (done) return;  // answered already: a per-call process had exited by now
      if (!Array.isArray(args)) return host.reject(id, "Value " + aj + " cannot be converted to JSONArray");
      if (!methods[m]) return host.reject(id, "unknown method " + m);
      try { const v = methods[m](args); save(); host.resolve(id, v); } catch (e) { host.reject(id, String(e)); }
    }, 5);
  } },
};
// One node per DOM entry (same object on every query, so contains() and === hold), its key = the selector it sits
// under; parent links for closest(). A selector matches a key when the key's base (before '[') is the selector's and
// every [attr] of the selector is in the key: '.webwindow' matches '.webwindow[data-wwid="7"]'.
const nodes = new Map();
const matches = (key, sel) => { const b = sel.split("[")[0], at = sel.slice(b.length).match(/\[[^\]]*\]/g) || [];
  return key.split("[")[0] === b && at.every(x => key.includes(x)); };
const node = (e, key, parent) => { if (nodes.has(e)) return nodes.get(e);
  const n = { textContent: e.text || "", dataset: e.dataset || {}, parentElement: parent,
    querySelectorAll: s => els(s, e.children || {}, n), querySelector: s => els(s, e.children || {}, n)[0] || null,
    getBoundingClientRect: () => { const [l, t, w, h] = e.rect || [0, 0, 0, 0]; return { left: l, top: t, width: w, height: h }; },
    closest: s => { for (let m = n; m; m = m.parentElement) if (matches(m._key, s)) return m; return null; },
    contains: o => { for (let m = o; m; m = m.parentElement) if (m === n) return true; return false; },
    scrollIntoView() {}, _key: key };
  nodes.set(e, n); return n; };
const els = (sel, from, parent) => ((from || st.dom[page] || {})[sel] || []).map(e => node(e, sel, parent || null));
// elementFromPoint: the last-listed, deepest element with a rect over (x, y) - children paint over their parent.
const elementFromPoint = (x, y, from, parent) => { let hit = null;
  for (const [k, list] of Object.entries(from || st.dom[page] || {})) for (const e of list) {
    const n = node(e, k, parent || null), [l, t, w, h] = e.rect || [0, 0, 0, 0];
    const inner = elementFromPoint(x, y, e.children || {}, n);
    if (inner) hit = inner; else if (e.rect && x >= l && x < l + w && y >= t && y < t + h) hit = n; }
  return hit; };
const ls = st.local[page] = st.local[page] || {};
// requestAnimationFrame: a frame every 16 ms - focus-modes.py's CENTER reads a box once it stood still 2 frames
// (23ae9437); without it every read was a ReferenceError and "the focus tile isn't shown".
const ctx = { window, devicePixelRatio: 1, innerWidth: 1116, innerHeight: 2484, JSON, Promise, Math, String, Array, Object, setTimeout,
  requestAnimationFrame: f => setTimeout(() => f(Date.now()), 16),
  document: { querySelector: s => els(s)[0] || null, querySelectorAll: s => els(s), elementFromPoint: (x, y) => elementFromPoint(x, y), hidden: !!st.page_hidden, visibilityState: st.page_hidden ? "hidden" : "visible" },
  localStorage: { getItem: k => (k in ls ? ls[k] : null), setItem: (k, v) => { ls[k] = String(v); save(); }, removeItem: k => { delete ls[k]; save(); } },
  btoa: s => Buffer.from(s, "binary").toString("base64"), atob: s => Buffer.from(s, "base64").toString("binary") };
Object.assign(window, ctx);
(async () => {
  let v;
  try { v = await vm.runInNewContext(js, ctx); } catch (e) { v = String(e && e.stack || e); }
  end(String(JSON.stringify(v, null, 1)) + "\n", 0);
})();
}
'''

CDP_CLIENT = r'''
import json, os, socket, sys
s = socket.socket(socket.AF_UNIX)
s.connect(os.path.join(os.path.dirname(os.path.abspath(__file__)), "cdp.sock"))
s.sendall(json.dumps(sys.argv[1:]).encode())
s.shutdown(socket.SHUT_WR)
b = b""
while d := s.recv(65536):
    b += d
r = json.loads(b)
sys.stdout.write(r["out"])
sys.exit(r["rc"])
'''

ADB = r'''#!/bin/sh
d=$(dirname "$0"); echo "CALL $*" >> "$d/calls.log"
if [ "$1" = push ]; then cp "$2" "$d/pushed.$(basename "$3")" || exit 1
  python3 -c "import json,sys;p=sys.argv[1];s=json.load(open(p));s['pushed']=s.get('pushed',[])+[sys.argv[2]];json.dump(s,open(p,'w'))" "$d/state.json" "$3"; exit 0; fi
[ "$1" = shell ] || exit 64
shift
FAKE_STATE="$d/state.json" FAKE_UID=2000 PATH="$d/bin:$PATH" exec sh -c "$*"
'''


class FakePhone:
    def __init__(self, tmp, **state):
        self.d = tmp
        os.makedirs(os.path.join(tmp, "bin"), exist_ok=True)
        self.state_path = os.path.join(tmp, "state.json")
        self.set(**{**json.loads(json.dumps(STATE0)), **state})
        for name in ("su", "id", "cmd", "dumpsys", "settings", "input", "am", "logcat", "wm", "pm", "content"):
            self._w(os.path.join("bin", name), BIN)
        self._w("adb.sh", ADB)
        self._w("cdp-page.js", CDP)
        self._w("cdp.sh", f"#!{sys.executable} -IS" + CDP_CLIENT)  # one shebang word: Linux passes "-I -S" as one argument
        self.page = subprocess.Popen(["node", self.p("cdp-page.js"), self.state_path], stdout=subprocess.PIPE, text=True)
        self._stop = weakref.finalize(self, self.page.kill)
        if self.page.stdout.readline().strip() != "ready":
            raise RuntimeError("fake page (node) did not start")
        self._w("idle.sh", '#!/usr/bin/env python3\nimport json,os\ns=json.load(open(os.path.join(os.path.dirname(__file__),"state.json")))\nprint(f"idle={s[\'idle\']} screen={s[\'screen\']}")\n')
        self._w("shot.sh", '#!/usr/bin/env python3\nimport json,os,shutil,sys\ns=json.load(open(os.path.join(os.path.dirname(__file__),"state.json")))\nshutil.copy(s["shot_png"],sys.argv[1]) if s.get("shot_png") else sys.exit(3)\nprint("saved",sys.argv[1])\n')
        self.env = {"A": self.p("adb.sh"), "POWCHECK_CDP": self.p("cdp.sh"), "POWCHECK_IDLE": self.p("idle.sh"),
                    "POWCHECK_SHOT": self.p("shot.sh"), "FAKE_STATE": self.state_path, "POWCHECK_RETRY_S": "0", "POWCHECK_PROBE_MS": "200"}

    def close(self):
        """Stop the fake page's node (also done when the FakePhone is collected)."""
        self._stop()
        self.page.wait()
        self.page.stdout.close()

    def p(self, name):
        return os.path.join(self.d, name)

    def _w(self, name, text):
        with open(self.p(name), "w") as f:
            f.write(text)
        os.chmod(self.p(name), os.stat(self.p(name)).st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)

    def state(self):
        with open(self.state_path) as f:
            return json.load(f)

    def set(self, **kv):
        s = self.state() if os.path.exists(self.state_path) else {}
        s.update(kv)
        with open(self.state_path, "w") as f:
            json.dump(s, f)

    def calls(self):
        try:
            return open(self.p("calls.log")).read().splitlines()
        except FileNotFoundError:
            return []

    def run(self, argv, env=None, **kw):
        # Explicit test runner, not a production environment switch or sitecustomize.
        if argv[0] == sys.executable:
            argv = [argv[0], os.path.abspath(__file__), *argv[1:]]
        return subprocess.run(argv, text=True, capture_output=True, env=env or {**os.environ, **self.env}, timeout=60, **kw)


if __name__ == "__main__":
    import runpy
    from pathlib import Path
    sys.path.insert(0, str(Path(HERE).parents[2] / "tools/phone/verify/lib"))
    import powcheck
    powcheck.time = Clock()
    sys.argv = sys.argv[1:]
    runpy.run_path(sys.argv[0], run_name="__main__")
