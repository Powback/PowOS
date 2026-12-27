# Unified sleep

Things nobody is using stop costing CPU and battery, and they wake in milliseconds when somebody uses them again.
One config surface and one status command cover every kind of workload. Containers are covered by
`lib/apps/powos-autosleep` (PHONE-KERNEL-CONTAINERS §13). This page covers everything else.

| kind | who sleeps it | asleep when | wakes on | how |
|---|---|---|---|---|
| app backend (native, sandbox) | `powos-sleepd` (root, system tier) | idle for the manifest's `autosleep.idle` (default 5m): no TCP connection to its listen ports and under 1% CPU (the supervisor's measure) | a connection to its port, `powos sleep wake <id>` | cgroup v2 freezer (pause), plus MADV_PAGEOUT (hibernate), or the supervisor stopping it (stop) |
| GUI app in Plasma | `powos-sleep-gui` (session), frozen by `powos-sleepd` | no window focused for 10 min (`POWOS_SLEEP_GUI_IDLE`) | focus, raise or un-minimize (KWin), any D-Bus message addressed to it, `powos sleep wake` | cgroup v2 freezer |
| the desktop shell (plasmashell, phone) | `powos-sleep-gui`, frozen by `powos-sleepd` (that process alone, though it's session core) | PowOS off screen for 15 s (`POWOS_SLEEP_DESKTOP_IDLE`, `off` = never) | PowOS back on screen, any D-Bus message to it (asleep again a minute later), 2 s every 5 min to read its Wayland socket | cgroup v2 freezer |
| Steam and the game it runs (a GUI app with a unit) | the same | out of sight 15 s (unit `steam`: no disk I/O, Steam and the game started over 2 min ago) | its launch paths (`/usr/bin/steam`; a game's launch resumes the running game), `powos game <name> thaw`, focus, PowOS back on screen | cgroup v2 freezer, the client's whole tree (the game in it) |
| container | `powos-autosleep` | see §13 there | a connection, `powos containers wake` | freezer or stop |
| SpacetimeDB database | not slept one by one (see below) | - | - | the supervisor's whole-server idle restart |
| shell island (app widget) | the shell (`shell/apps/onscreen.ts`) | off screen | on screen | its own pause; reported to status |

## Config: `lib/apps/powos-sleep-common`

This file is shared with powos-autosleep. It is loaded as a module.

- Manifest key: `"autosleep": {"idle": "5m", "mode": "pause" | "hibernate" | "stop"}`, or `"never"`.
- The never list has three parts:
  - **Words**, matched in names and app ids: `spacetimedb`, `comms`, `agentsd`.
  - **CORE**, exact process names: the session core (KWin, plasmashell, Xwayland, ksmserver, kded, the D-Bus daemons, PipeWire and WirePlumber, portals), the PowOS shell host and supervisor, the sleepers themselves, sshd, tmux and su.
  - **The user's own list**: `powos sleep never <thing>`, stored in `/var/lib/powos/sleep/never.json`.
- The status board: each sleeper publishes `/run/powos-sleep/<provider>.json` with its items and how to wake them (a socket or a command). `powos sleep status|wake|never` reads every provider.

## How each kind works

**App backends.** Each frozen thing gets its own group, `/sys/fs/cgroup/powos/sleep/<key>`. Only processes in the root v2 cgroup are moved there, never anything in Android's `uid_*/pid_*` groups. On thaw they are moved back, so nothing is left behind. The phone's kernel is 5.15, so it has `cgroup.freeze`. SIGKILL still kills a frozen process, so the supervisor's stop never hangs.

Socket activation works without changing the app. powos-sleepd borrows the frozen backend's listening socket (`pidfd_getfd`) and epolls it. A connection queues in the kernel and makes the socket readable. The freezer is then thawed and the app accepts the connection as if nothing had happened. The borrowed copy is closed on every way out - the wake, and a sleep that fails after the borrow (a freeze with nothing movable: the backend's processes sit in Android's cgroups). A copy left open keeps the port LISTEN in powos-sleepd after the backend exits, so its next start can't bind and clients hang (App API, 2026-10-23; test/tier1/test-sleepd-listeners.py).

- **Stop mode**: the supervisor stops the backend (`/run/powos-sleep/stopped/<id>`, then SIGUSR1). powos-sleepd holds the port in the meantime and proxies the connections that arrived while it was starting. See the HACK registry entry.
- **Shell pages**: a page or widget that opens an app connects to it, which is a connection like any other. No bridge hook is needed.

**GUI apps.** A KWin script (`lib/apps/sleep/kwin`) sends each app window's `activeChanged` and `minimizedChanged` events to `powos-sleep-gui` over D-Bus. Nothing polls.

When an app's idle time is up, the watcher checks it:
- PipeWire streams (`pactl` sink-inputs and source-outputs).
- A terminal's foreground job (a non-shell in the terminal's session, or a job in the foreground group).
- 5 s of CPU and I/O: over 20% CPU or 256 KB/s means busy.
- powos-android-tasks' stand-ins (`android-*`), which are skipped.

powos-sleepd then re-checks the never list against the whole process tree and against Android's cgroups, and refuses to freeze the focused app.

While an app is frozen, a D-Bus monitor watches only its bus names (`BecomeMonitor` with `destination=` rules). That catches method calls, the tray's Activate, and a notification's targeted ActionInvoked signal. An app woken by D-Bus but still unfocused sleeps again after 60 s. If the watcher's connection drops, powos-sleepd thaws every GUI app. If powos-sleepd stops or restarts, it thaws everything it froze.

On the phone, focus also needs PowOS on screen. The PowOS app's display daemon pairs one consumer per visible surface (the desktop is surface 0, each window task its own) and logs every connect and disconnect; powos-sleep-gui watches that log with inotify. With no surface showing something - a consumer AND its producer connected - (Android's home, another app, Recents, the screen off) no window counts as focused, and the focused app comes back the moment a surface does. The producer counts since 2026-11-05: a window task whose window had closed kept its consumer with nothing on it, held PowOS "on screen" all session, and a game the user left for home was never frozen (bf-return 11:47, test/tier1/test-sleep-gui-screen.py). Reading the log is a workaround (the HACK registry row for `powos-sleep-gui`); the real fix is the daemon publishing its connected surfaces.

**Apps with a unit: Steam's instant resume.** A unit manifest with `"windowClass"` gives that app's windows its own rule (`powos-sleep-gui`'s docstring has the keys). `units/phone/steam.json`:

| key | Steam's | what it does |
|---|---|---|
| `autosleep.idle` | `15s` | out of sight for 15 s (unfocused, minimized, closed to the tray, PowOS off screen), then 5 s sampled, then frozen |
| `processes[].pidfile` | `~/.steam/steam.pid` | the app is the client's whole tree: its windows belong to `steamwebhelper`, but the freeze takes `steam` and every helper at once, and it stays tracked with no window (tray) |
| `sleepBusy.cmdline` | `SteamLaunch` | marks a game's launcher (Steam's `reaper SteamLaunch AppId=...`); without `games` a running game keeps Steam awake |
| `sleepBusy.games` | `pause` | a game sleeps with Steam: its windows count as Steam's (the game focused = Steam focused), the whole tree freezes at once (client and game share memory and IPC: never one without the other), the game's own audio stream doesn't keep it awake, and it gets the start grace from its own launcher's start (Proton's start) |
| `sleepBusy.io` | `disk` | busy = disk reads+writes over 256 KB/s (downloads, updates, installs); not `rchar/wchar`, which counts CEF's IPC |
| `sleepBusy.cpu` | `false` | its idle CPU (~20% of a core, the webhelper) is what freezing saves, so it doesn't keep it awake |
| `sleepBusy.startGrace` | `2m` | never frozen in its first 2 min, nor in a game's: updating, logging in, handing over the game it was started for, Proton starting it |
| (launch paths) | - | a launch on its way keeps the launcher awake: a process outside its tree with `://rungameid/` in its command line (/usr/bin/steam's forward waiting for the logon), and 60 s after any `Gui.Wake` (2026-11-05: Steam frozen 8 s into a launch, the forward lost) |
| (CM link) | - | frozen while a display is lit (PowOS on screen, or Android's home with the games widget; any /sys/class/backlight above 0): thawed for 1.5 s every 50 s so its overdue heartbeat reaches Steam's server (which drops a silent client 79 s into a freeze), and thawed to reconnect when the kernel's socket table shows the link closed anyway (powos-sleep-gui `link_watch`, every 5 s, no thaw to check). Before (2026-11-05 14:34, frozen 52 min): the tap waited Steam's 11 s reconnect backoff, handoff 12.7 s, tap -> frame 30.3 s. Screen off (2026-11-11): the same pulses for 15 min after the screen went dark (`POWOS_SLEEP_LINK_DARK_S`, wall clock; 0 = lit only), then none; no reconnect while dark; a pulse is a GLib timer, so it never wakes a suspended phone. Why: the screen-on reconnect ahead could not hide Steam's reconnect (backoff 7-22 s + ~2 s CM list; reconnect-ahead logged 5.0-25.6 s on 11-11), and a user wakes the phone and taps within seconds - bf-coldstart 23:28, Steam frozen 95 s in the dark: link dropped, handoff 9.6 s, tap -> frame 30.0 s vs 21.4 s with a live link. A link dropped while dark (past the window, or across a suspend) is found within 5 s of the screen coming on. `POWOS_SLEEP_LINK_PULSE_S=0` turns the pulse off. A pulse ends awake while a launch is held (Wake) or Steam is preparing one (console_log GameAction steps, no game process yet; also refuses any freeze, LAUNCH_PREP_S 600): a tap during a pulse found Steam out of its sleep cgroup, /usr/bin/steam asked no Wake, and the pulse's end refroze it - Steam then ran the launch 1.5 s per ~53 s pulse (557340 11-18 21:52: CheckShaderDepotManifest 55 s + SynchronizingCloud 54 s, launch 134 s; awake 4 s). A pulse in which Steam opens a notification lasts 10 s more, once (`POWOS_SLEEP_LINK_POPUP_MS`): refrozen in the middle of it, Steam took its web helper for hung at the next pulse and killed it, the user's Steam window with it (steamui_html.txt "Restart webhelper process", 11-14 01:58 and 12-27 21:54). /usr/bin/steam now asks Wake of any running client (an awake one is held) |

Thawing comes before showing, on every way in:
- `/usr/bin/steam` (the games widget, the launcher's Exec, `steam steam://...`): a Steam whose `/proc/<pid>/cgroup` says `powos/sleep` is woken first with `dbus-send ... dev.powos.Sleep.Gui.Wake string:steam` (`powos sleep wake <pid>` as the fallback), then the launch goes to the running Steam instead of waiting on a frozen one.
- A game's launch while it runs (`steam steam://rungameid/<appid>`: the games widget, `.desktop` entries): `/usr/bin/steam` asks the watcher's `Resume <appid>` (dbus-send), which thaws Steam and the game and raises the game's window through a one-shot KWin script; the launch is not handed to Steam. Not running (or no watcher): the launch goes to Steam as always. That is the instant start: no Proton cold start.
- `powos game <name> freeze|thaw|status` (lib/game.sh, any installed Steam game by name or appid): the watcher's `Sleep` (its focused windows minimized first, then frozen at once) and `Resume`; status = running/frozen and its tree's CPU.
- A pre-booted Wine session (pkgs/steam powos_preboot.py, off by default, 2026-11-12) has one lifecycle controller: its keeper until the game's launch claims it (ended after 90 s unclaimed), the game's ARM64 gate after (ended when the game exits). Its processes live outside Steam's tree, so they are not frozen with Steam; they idle (blocked reads/waits) while the game is frozen. Since 11-12 it can boot before the tap: powos-sleep-gui asks `powos_preboot.py early` when PowOS comes on screen with Steam running; the keeper boots the last-played game's session only with a lit display, Steam up and no game running, at most once a minute, and ends it unclaimed after 180 s, within 1 s of the screen going dark, or when Steam exits. It is not ended when Steam freezes (Steam sleeps 15 s out of sight, before nearly every tap); its processes take no CPU while they wait.
- `powos-open-task` (an app tapped in the PowOS app's launcher): the existing window's process is woken before KWin exports it as a task.
- Focus (the taskbar, a task brought back from Recents, PowOS coming back on screen) thaws it as for any GUI app.
- A thawed game's input comes with its task's focus: KWin's anland backend makes the task's window active itself (kwin 6.7.5-3.64, patch 0056). Proton's Wine 11 takes the focus through WM_TAKE_FOCUS only, ignores it during a WM_STATE change (just thawed, just un-minimized), and follows `_NET_ACTIVE_WINDOW` for its foreground: before, `_NET_ACTIVE_WINDOW` stayed on the desktop's window, the full-screen Unity game minimized itself and no touch reached it (bf-return 2026-11-05 13:07, 13:12).
- `powos sleep wake steam` thaws through powos-sleepd, which names the app to the watcher in its next reply (`"woken"`), so the watcher counts it as awake and lets it sleep again when idle.

**SpacetimeDB.** Unloading single databases is not possible in 2.12, so it is skipped:
- Databases load lazily (`get_or_launch_module_host`).
- The only unload path, `HostController::exit_module_host`, is internal. Standalone calls it only when a replica is deleted, and no HTTP route reaches it.

So per-database unloading would need a server patch: an idle reaper using the per-database `spacetime_worker_connected_clients` gauge. It would also have to keep databases that have scheduled reducers. With the three idle patches already in `targets/android/pkgs/spacetimedb`, a loaded idle database costs about 0 CPU and wakeups, so the gain would be memory only.

What exists today:
- The supervisor restarts the whole server when nobody has been connected for 5 min and RSS is over 60 MB (about 150 ms).
- `powos sleep status` lists each loaded database and its clients from `/v1/metrics`.

**Shell islands.** `shell/apps/sleepreport.ts` writes the islands' on-screen state to the shell's store (`shell-data/sleep.json`). It is debounced and written only when something changes. powos-sleepd reads that file for status.

## Limits and footprint

There are no new packages. Everything uses what the rootfs already has: python-dbus, gi, pactl, and KWin's scripting.

| unit | runs as | started by | limits (memcg / cpu quota / pids) | idle cost (measured) |
|---|---|---|---|---|
| powos-sleepd | root, system tier mount ns | `rooted/powos-start.sh` | 48 MB / 50% / 16 | 0 ms CPU per 30 s; a 10 s tick reading the supervisor's status file only while a sleepable service is awake |
| powos-sleep-gui (+ the KWin script) | powos, the session | `powos-rooted-session` | 64 MB / 50% / 16 (put there by powos-sleepd) | 0 ms CPU per 30 s, no timers while no window is waiting |

The limit groups are `/dev/memcg/powos/<unit>`, `/dev/cpuctl/powos/<unit>` and `/sys/fs/cgroup/powos/<unit>`, the same layout powos-container uses. The CPU cap is a ceiling for a runaway, not a budget. At 10%, a 50 ms `/proc` scan took 700 ms. The unit manifests are in `/etc/powos/units.d/powos-sleepd.json` and `/etc/powos/units.d/powos-sleep-gui.json`, and both say how to remove the unit.

## Measured on the OnePlus Open (2026-10-20)

| kind | freeze | thaw | the first use after sleeping |
|---|---|---|---|
| app backend, pause | 105-185 ms (one `/proc` scan) | 0.5-0.6 ms | an HTTP request: 5.5-8.8 ms, against 2-6 ms awake |
| app backend, hibernate | +MADV_PAGEOUT: RSS 23 → 12 MB (11 MB to zram) | 0.5 ms | 36 ms (page faults back) |
| app backend, stop | the supervisor's stop | start + proxy | 187 ms (python http.server cold start) |
| GUI app (kwrite, foot) | 104-200 ms | 1.0 ms; 3.1-3.2 ms with the watcher's request (focus or D-Bus) | a D-Bus call to frozen kwrite: 46 ms including qdbus's own startup |

Idle savings, measured over 30 s awake and then 30 s asleep:
- The test backend (python http.server, which polls twice a second) went from 1 wakeup/s and 10 ms CPU to 0 and 0.
- kwrite and foot were already at 0 wakeups and 0 ms idle, so freezing them saves nothing. That is the honest result for well-behaved apps.
- The gain is in apps that poll while hidden, such as browsers, Electron apps and Steam's webhelper under FEX.
- On this phone, the session's real idle costs were plasmashell (3.6% of a core, screen off, but it is session core), a terminal's fzf (a foreground job, so exempt), and powos-android-tasks' 2 s adb poll (never list). Those belong to their own fixes, not to sleep.

## The user turned away (2026-12-27)

KWin keeps the last Linux window focused while the user is on home, an Android app or another page, so the focused
app counted as in use and never slept. An open Steam window that nobody looked at cost about half a core this way.
The app now writes `running/user` in its run dir: `here` while a Linux window is in front, `away` otherwise.
powos-sleep-gui reads it and treats the focused window as left when it says `away`. Measured on the OnePlus Open:
Steam frozen 1 s after "the user left the Linux windows" (it had been focused for hours; it was using 51.7% of a core).
