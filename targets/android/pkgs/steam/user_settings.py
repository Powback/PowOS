# PowOS user_settings.py - installed into each Proton by /usr/bin/steam (package steam); a user_settings.py whose first
# line isn't this one is the user's own and is left alone. Proton imports it while it sets up a session (after the
# Steam Runtime container is up, before Wine starts): its `user_settings` dict becomes environment for Wine and the game.
#
# 1. Extra settings for one check or experiment: ~/.config/powos/proton-settings.json, e.g. {"FEX_ENABLECODECACHINGWIP":
#    "1"} (bf-coldstart.sh fexcache writes and removes it). Missing or broken: nothing extra.
# 2. The install script evaluator, skipped when it has nothing to do (see below).
import hashlib
import json
import os
import sys
import time

# No xalia: Proton's accessibility/gamepad-UI helper (xalia.exe) runs beside the game for its whole session - under FEX
# it took 13-16% of a core next to ABZU (10-30 17:50) for nothing (touch and the PowOS pad drive games here). Proton
# applies this before its own default ("PROTON_USE_XALIA" not in env). proton-settings.json {"PROTON_USE_XALIA": "1"}
# turns it back on for a check.
user_settings = {"PROTON_USE_XALIA": "0"}

# HACK: black 16x4-block dashes in every Unity/DXVK frame (Broforce: 17-44 % of frames, Xwayland's copy and the screen)
# come from the game's own UBWC render targets on Adreno 740 - both FEX's x86 Turnip 26.2.0 and ours (eb3e7fd4), GMEM
# and sysmem; TU_DEBUG=flushall doesn't help (not a missing flush). TU_DEBUG=noubwc: 0 of 93 frames
# (bf-checker.sh, docs/research/broforce-black-columns.md, 2026-11-04). Costs GPU bandwidth: ABZU (GPU-bound) pays it.
# Here, not in steam-env (where it was until 11-07): Proton applies a user_settings key only when the environment
# doesn't have it, so steam-env's export made every "UBWC on" check (proton-settings.json TU_DEBUG=startup/gmem/
# syncdraw) run with noubwc anyway - UBWC was never measured on since 11-04. Now a check's or the user's TU_DEBUG wins.
# Real fix: find which UBWC path dashes (bf-checker.sh ubwc syncdraw gmem 3dload, on the steam package with this
# change) and fix it in pkgs/vulkan-freedreno-kgsl, then this line goes.
user_settings["TU_DEBUG"] = "noubwc"


# HACK: FEX's disk cache (FEX_DISKCACHE=1, Proton ARM64's arm64ec FEX) also caches ANONYMOUS code by default
# (DiskCacheAnonCaching). A Mono game's anonymous code is Mono's own JIT output, different every launch, so it never
# hits - FEX only stores it again: Broforce, 2026-11-05, ~37k stores per launch, each locking both RWCacheDB files
# through LockFileEx = 4 wineserver round trips from the FEX:DiskCache thread, for the whole session (wineserver 3.3
# core-s + that thread 3.7 core-s in the 10 s load; main thread 7.8 s CPU). Off for Mono games: wineserver 0.8 core-s,
# main thread 6.0 s, exe -> first frame 10.3 -> 9.5 s. File-backed code (the game's and Mono's own DLLs) stays cached.
# Real fix: FEX not re-storing anon blocks that already missed (or batching a store's file locks), upstream.
def _mono_game():
    import glob
    p = os.environ.get("STEAM_COMPAT_INSTALL_PATH", "")
    if not p:
        return False
    p = glob.escape(p)
    return bool(glob.glob(os.path.join(p, "*_Data/Mono/EmbedRuntime/mono*.dll"))
                or glob.glob(os.path.join(p, "MonoBleedingEdge/EmbedRuntime/mono*.dll")))


# HACK: FEX's TSO emulation (x86 store/load ordering: every guest load/store an LDAPR/STLR + barriers) off for Mono
# games. The game's frame rate under touch is set by its main thread (Broforce play 11-06: 75.9 % of the prime core at
# horae's 1.59 GHz cap, 38 fps; we never touch that cap), so its per-frame cost is the lever. Measured 2026-11-05
# (bf-pacing base, cover, same 1.6-1.7 GHz cap, fps held ~39 by the display either way): main thread per frame
# 13.2-14.4 ms with TSO (3 runs) vs 11.8-11.9 ms without (3 runs) = 15-23 % fewer cycles, no crash or hang; the
# exe -> first frame A/B was flat (compile-bound, not barrier-bound). Mono's JIT output + UnityPlayer are the main
# thread's hot code; their atomics (lock-prefixed / Interlocked) stay atomic without TSO - only plain-store ordering
# is relaxed, which box64 also runs Unity games without by default (strongmem 0). TSO is part of FEX's disk cache key:
# the first launch after this recompiles once. Per game back on: launch options `FEX_TSOENABLED=1 %command%` (Proton
# applies a user_settings key only when the environment lacks it) or proton-settings.json {"FEX_TSOENABLED": "1"}.
# Real fix: hardware TSO (none on Snapdragon 8 Gen 2) or FEX eliding barriers for thread-private memory, upstream.
def _mono_settings():
    return {"FEX_DISKCACHEANONCACHING": "0", "FEX_TSOENABLED": "0"}


try:
    if _mono_game():
        user_settings.update(_mono_settings())
except OSError:
    pass
try:
    with open(os.path.expanduser("~/.config/powos/proton-settings.json")) as _f:
        user_settings.update({str(k): str(v) for k, v in json.load(_f).items()})
except (OSError, ValueError, AttributeError):
    pass


# HACK: Steam runs the game's install script evaluator (`proton run legacycompat/iscriptevaluator.exe
# legacycompat\evaluatorscript_<appid>.vdf`, its own reaper `Install=1`) before EVERY launch, and Proton boots a whole
# Wine for it - under FEX on the phone that is 6-42 s (Broforce, 2026-10-23: ~29 s of a 82 s tap -> window), then the
# game's `waitforexitandrun` waits for that Wine's wineserver to exit and boots Wine again. The evaluator only checks
# registry keys its earlier run wrote (the redistributables' "installed" marks) and exits. So: after it exits 0, its
# input is recorded (compatdata/<appid>/powos-iscript.done: the script's bytes and the prefix's id); the next
# launch with the same input exits 0 here at once, before Wine starts. Anything changed - Steam wrote a new script, a
# new prefix, /usr/bin/steam's reg_guard restored or rebuilt the registry (it deletes the record) - and the evaluator
# runs as always. Every decision goes to compatdata/<appid>/powos-iscript.log.
# Proton's version is NOT part of the key (2026-11-11): the marks the evaluator checks live in the prefix's registry,
# which a Proton update keeps (its upgrade_pfx/wineboot -u run in the game's own launch). With the version in it, every
# Proton Experimental update (Valve's, ~weekly, in the background) re-ran the evaluator at each game's next tap: +20 s
# on Broforce/ABZU 11-11 (ARM64 Proton 04:17 update).
# The prefix's id (2026-11-13) is pfx/powos-prefix-id, a random token written the first time a key is made for that
# prefix: a deleted and recreated pfx has no such file, gets a new token and can never match an old record. Until then
# the key used pfx's inode, but ext4 hands a freed inode straight back (CI 11-13: rmtree + mkdir, same inode), so a
# rebuilt prefix matched and its evaluator - redist installs, registry marks - was skipped. Proton never deletes files
# in pfx it doesn't know (a Proton update keeps it); no dot in its name, so a `rm pfx/*` takes it along. Records from
# before (inode or version in the key) don't match: each game's evaluator runs once more, then records the new key.
# For x86 Proton (Valve's FEX compat tool layer first) the skip happens even earlier, in that layer's own Python, before
# FEX, the Steam Runtime container and Proton's Python (under FEX) start: /usr/lib/powos-steam/py/sitecustomize.py
# calls iscript_skip_early() with the same key - that container alone took 7-33 s per launch (Broforce, 2026-11-04).
# Real fix: Valve's client skipping an evaluator run whose script it already ran in this prefix (as it does on Windows,
# where it reads the registry itself), or running it inside the game's own Wine session.
def _prefix_id(pfx):
    """pfx's id token (see above), written now when it has none; None when it can't be read or written."""
    path = os.path.join(pfx, "powos-prefix-id")
    try:
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o644)
    except FileExistsError:
        fd = None  # the prefix has one
    except OSError:
        return None
    if fd is not None:
        try:
            os.write(fd, (os.urandom(16).hex() + "\n").encode())
            os.fsync(fd)
        except OSError:
            return None
        finally:
            os.close(fd)
    try:
        with open(path) as f:
            tok = f.read().strip()
        if not tok and fd is None:
            os.unlink(path)  # left empty by a launch killed mid-write: the next launch writes a fresh one
        return tok or None
    except OSError:
        return None


def _iscript_key(argv, data):
    # argv: [proton, "run", <iscriptevaluator.exe>, <script>...]
    steam = os.environ.get("STEAM_COMPAT_CLIENT_INSTALL_PATH", "")
    h = hashlib.sha256()
    found = False
    for a in argv[3:]:
        h.update(a.encode("utf-8", "surrogateescape") + b"\0")
        rel = a.replace("\\", "/")
        for p in (rel, os.path.join(steam, rel), os.path.join(os.path.dirname(argv[2]), "..", rel)):
            try:
                with open(p, "rb") as f:
                    h.update(f.read())
                found = True
                break
            except OSError:
                continue
    if not found:
        return None  # no script to compare: can't tell whether it changed
    pfx = os.path.join(data, "pfx")
    if not os.path.exists(os.path.join(pfx, "creation_sync_guard")):
        return None  # no prefix yet, or being (re)built: the evaluator has everything to do
    tok = _prefix_id(pfx)
    if not tok:
        return None
    h.update(("prefix-id:" + tok).encode())
    return h.hexdigest()


def _is_evaluator(argv):
    return len(argv) >= 4 and argv[1] == "run" and os.path.basename(argv[2]).lower() == "iscriptevaluator.exe"


def _iscript_log(data, msg):
    try:
        with open(os.path.join(data, "powos-iscript.log"), "a") as f:
            f.write("%s %s\n" % (time.strftime("%F %T"), msg))
    except OSError:
        pass


def _iscript_state(argv):
    """(compatdata dir, this run's key or None, the last good run's key or "") - argv as _iscript_key's."""
    data = os.environ.get("STEAM_COMPAT_DATA_PATH", "")
    if not data:
        return "", None, ""
    try:
        with open(os.path.join(data, "powos-iscript.done")) as f:
            last = f.read().strip()
    except OSError:
        last = ""
    return data, _iscript_key(argv, data), last


def _iscript_record(data, key):
    done = os.path.join(data, "powos-iscript.done")
    try:
        with open(done + ".tmp", "w") as f:
            f.write(key + "\n")
            f.flush()
            os.fsync(f.fileno())
        os.replace(done + ".tmp", done)
    except OSError:
        pass


def iscript_skip_early(argv, proton_dir, where):  # proton_dir: unused since 11-13, kept for callers
    """True (logged) when this evaluator run's input matches its last good run: the caller exits 0 at once, before
    the Steam Runtime container, FEX and Proton start (sitecustomize.py, in Valve's FEX compat tool). Never records -
    only a real run inside Proton does."""
    if not _is_evaluator(argv):
        return False
    data, key, last = _iscript_state(argv)
    if data and key and key == last:
        _iscript_log(data, "skipped %s: script and prefix as at its last good run (%s)" % (where, key[:12]))
        return True
    return False


def _iscript():
    argv = sys.argv
    if not _is_evaluator(argv):
        return
    data, key, last = _iscript_state(argv)
    if not data:
        return

    def log(msg):
        _iscript_log(data, msg)

    if key and key == last:
        log("skipped: script and prefix as at its last good run (%s)" % key[:12])
        sys.stdout.flush()
        os._exit(0)
    log("running it (%s)" % ("no record" if not last else "input changed" if key else "can't compare"))
    if not key:
        return
    real_exit = sys.exit

    def exit_and_record(rc=0):  # Proton's last line: sys.exit(rc) with the evaluator's exit code
        if rc in (0, None):
            _iscript_record(data, key)
        log("exited %s%s" % (rc, ", recorded" if rc in (0, None) else ""))
        real_exit(rc)

    sys.exit = exit_and_record


# The game's screen follows its Android container (fold, rotate, a floating task): Wine's display mode emulation off in
# every Proton prefix. Proton defaults EmulateModeset on (win32u add_modes): the host's modes are cut to ONE and the
# app's "current mode" is kept from the registry, so after KWin's output (Xwayland's root) changes, Wine keeps the
# LAUNCH size as the app's monitor and maps every X geometry through a scale + centre offset (an emulated mode change
# nobody asked for). Besiege 346010 (game-resize 11-18 23:43, WINEDEBUG +win,+x11drv): app monitor stuck 1116x2484;
# cover landscape -> the Win32 rect became (-2206,0)-(3322,2484) (2484x1116 x 2484/1116, centred), the portrait's
# 1116x2484 ConfigureNotify kept that x (SWP_NOMOVE) -> (-2206,0)-(-1090,2484), wholly off the virtual screen, and
# winex11 withdrew the window (WM_STATE 1 -> 0) for good. The same scale sized DXVK's swapchains 4567x5431 / 2484x5529
# / 2484x2309 (Xwayland's KGSL import refused them, "failed to import KGSL DRI3 dma-buf"; DXVK "Failed to create Vulkan
# swapchain", the game stopped drawing). WINE_DISABLE_FULLSCREEN_HACK doesn't touch this (11-18 23:51 run: same scaling).
# With "EmulateModeset"="N" (HKCU\Software\Wine\X11 Driver) Wine takes Xwayland's real mode list (the output's mode +
# Xwayland's emulated ones) and the current mode follows the root: 346010 folded-portrait / unfolded-again PASS
# (11-19 00:02). Valve turns it off itself under gamescope (a compositor that owns the screen, as KWin does here); a
# game's own ChangeDisplaySettings then goes to Xwayland's RandR emulation (viewport-scaled, per client), upstream's
# default. Written into pfx/user.reg before Wine starts (Proton imports this file first); a value already there - the
# user's own "Y" - is left alone. A prefix not made yet gets it at its next launch.
# Real fix: Wine following a host mode change when no app-set mode is in force (add_modes keeps the stale virtual
# mode), upstream.
X11_DRIVER = b"[Software\\\\Wine\\\\X11 Driver]"
FOLLOW_SCREEN = b'"EmulateModeset"="N"'


def follow_screen(reg):
    """Puts "EmulateModeset"="N" into user.reg's X11 Driver section (made if missing). Returns what it did."""
    try:
        with open(reg, "rb") as f:
            s = f.read()
    except OSError:
        return "no user.reg"
    lines = s.split(b"\n")
    at = next((i for i, l in enumerate(lines) if l.startswith(X11_DRIVER + b" ") or l == X11_DRIVER), None)
    if at is not None:
        j = at + 1
        while j < len(lines) and lines[j].strip() and not lines[j].startswith(b"["):
            if lines[j].lower().startswith(b'"emulatemodeset"='):
                return "kept " + lines[j].decode("ascii", "replace")
            j += 1
        k = at + 1
        while k < j and lines[k].startswith((b"#", b"@")):
            k += 1  # after #time= / a default value
        lines.insert(k, FOLLOW_SCREEN)
        out = b"\n".join(lines)
    else:
        body = s.rstrip(b"\n")
        out = body + b"\n\n" + X11_DRIVER + b" %d\n" % int(time.time()) + FOLLOW_SCREEN + b"\n"
    tmp = reg + ".powos-tmp"
    try:
        with open(tmp, "wb") as f:
            f.write(out)
            f.flush()
            os.fsync(f.fileno())
        try:
            os.chmod(tmp, os.stat(reg).st_mode & 0o7777)
        except OSError:
            pass
        os.replace(tmp, reg)
    except OSError as e:
        return "can't write: %s" % e
    return "set"


def _follow_screen():
    data = os.environ.get("STEAM_COMPAT_DATA_PATH", "")
    if data:
        follow_screen(os.path.join(data, "pfx", "user.reg"))


# A game that keeps the size it started at for good and can't draw an upright picture: Teardown 1167630 started on the
# folded phone made a 1064x2366 window and drew its 16:9 menu in the middle of it - a stamp on the unfolded screen
# (12-26). Its own Windows desktop of a wide size (Wine's virtual desktop, HKCU\Software\Wine\Explorer) makes every
# launch the same wide picture, which KWin scales to the screen (kwin 0085). Inside it the game's own "windowed" mode
# would show a title bar on the desktop's blue, so its options file says borderless (<mode value="2"/>, the mode its own
# menu lists with the desktop's one size). `powos game <appid> window own`: neither, and a desktop set here is taken out.
WIDE_DESKTOP = {"1167630": ("1920x1080", "drive_c/users/steamuser/AppData/Local/Teardown/options.xml")}
EXPLORER = b"[Software\\\\Wine\\\\Explorer]"
DESKTOPS = b"[Software\\\\Wine\\\\Explorer\\\\Desktops]"
DESKTOP_NAME = b"PowOS"


def _write(path, out):
    tmp = path + ".powos-tmp"
    with open(tmp, "wb") as f:
        f.write(out)
        f.flush()
        os.fsync(f.fileno())
    os.chmod(tmp, os.stat(path).st_mode & 0o7777)
    os.replace(tmp, path)


def wide_desktop(reg, size):
    """user.reg [reg] with the game's desktop at [size] ("WxH"; None: ours taken out). Returns what it did."""
    with open(reg, "rb") as f:
        s = f.read()
    out, sec, ours = [], b"", b'"Desktop"="%s"' % DESKTOP_NAME
    if b"\n" + EXPLORER in s and ours not in s:
        return "kept: the prefix has a desktop setting of its own"
    for line in s.split(b"\n"):
        if line.startswith(b"["):
            sec = line.split(b"]")[0] + b"]"
        if sec not in (EXPLORER, DESKTOPS):
            out.append(line)
    new = b"\n".join(out).rstrip(b"\n") + b"\n"
    if size:
        t = int(time.time())
        # "Default" too: the only one Wine reads the desktop's own mode from (win32u get_default_desktop_size). Without
        # it that mode is the phone's, and the borderless game put the desktop back to the upright size.
        sizes = b'"%s"="%s"\n"Default"="%s"\n' % (DESKTOP_NAME, size.encode(), size.encode())
        new += b'\n%s %d\n%s\n\n%s %d\n%s' % (EXPLORER, t, ours, DESKTOPS, t, sizes)
        if ours in s and all(l in s.split(b"\n") for l in sizes.split(b"\n")):
            return "already %s" % size
    elif ours not in s:
        return "none"
    _write(reg, new)
    return "set %s" % size if size else "taken out"


def borderless_option(path):
    """Teardown's options.xml: display mode 1 (windowed) -> 2 (borderless); any other choice is left alone."""
    try:
        with open(path, "rb") as f:
            s = f.read()
    except OSError:
        return "no options file yet"
    a = s.find(b"<display>")
    b = s.find(b"</display>", a)
    if a < 0 or b < 0 or b'<mode value="1"/>' not in s[a:b]:
        return "kept"
    _write(path, s[:a] + s[a:b].replace(b'<mode value="1"/>', b'<mode value="2"/>') + s[b:])
    return "borderless"


def _window_setting(app):
    p = os.environ.get("POWOS_STEAM_COMPAT_STATE") or os.path.join(
        os.environ.get("XDG_DATA_HOME") or os.path.expanduser("~/.local/share"), "powos/steam-compat.json")
    try:
        with open(p) as f:
            return json.load(f).get("apps", {}).get(app, {}).get("window", "")
    except (OSError, ValueError, AttributeError):
        return ""


def _wide_desktop():
    app = os.environ.get("SteamAppId") or os.environ.get("SteamGameId") or ""
    data = os.environ.get("STEAM_COMPAT_DATA_PATH", "")
    if app not in WIDE_DESKTOP or not os.path.isfile(os.path.join(data, "pfx", "user.reg")):
        return
    size, options = WIDE_DESKTOP[app]
    own = _window_setting(app) == "own"
    did = wide_desktop(os.path.join(data, "pfx", "user.reg"), None if own else size)
    opt = "left" if own else borderless_option(os.path.join(data, "pfx", options))
    sys.stderr.write("PowOS user_settings: %s's own desktop: %s; its window mode: %s\n" % (app, did, opt))


if __name__ == "user_settings":  # Proton's own import (sitecustomize.py loads it under another name, for its functions)
    try:
        _iscript()
    except Exception as e:  # never break a launch over this
        sys.stderr.write("PowOS user_settings: %s\n" % e)
    try:
        _follow_screen()
    except Exception as e:
        sys.stderr.write("PowOS user_settings: %s\n" % e)
    try:
        _wide_desktop()
    except Exception as e:
        sys.stderr.write("PowOS user_settings: %s\n" % e)
