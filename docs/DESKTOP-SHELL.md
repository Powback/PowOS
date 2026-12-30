# The desktop shell: the phone's shell/ on Plasma

> **Resumed by the user, 2026-10-26:** PC desktop development and Plasma-on-Android integration are both in scope.
> The separate Plasma host (powos-shell) remains disabled on the phone until explicitly enabled. Android's unfolded
> home and Plasma keep the independent window ownership described in `docs/DESKTOP-NATIVE.md`.
>
> **UI direction, 2026-10-26:** the user wants the web version only, including the top status bar, title bars and
> window controls. The host-owned bars described below are the current implementation, not the requested end state.
> Android now uses the shared web chrome described below. The separate Plasma host still needs its chrome integration.


Goal: one codebase for a widget or a PowOS app on the phone and on the desktop. The desktop runs the same `shell/`
(theme tokens, glass, widgets, PowOS apps' islands, PowOS AI's chat, the pet) as a native Plasma surface, not a
browser tab. It is added to Plasma and can be switched off; it replaces nothing. The research behind it, and the
longer road (replacing plasmashell), is `docs/DESKTOP-WEB-SHELL.md`.

## Shared system chrome

`shell/ui/chrome.tsx` draws status, title and resize controls. `entry.ts` loads the small `chrome.tsx` entry for
`statusbar`, `windowbar` and `windowgrip`, avoiding the home/widget boot in each small window. The same components
and theme loader run in a browser or either embedded web engine. `chrome.state`, `chrome.changed`, `chrome.ready`,
`chrome.action` and `chrome.regions` are the host contract; this is scoped to the owning chrome surface on Android.

Android's `StatusChrome` supplies clock format, battery, network, notification count and cutout spacing. `ShadeHost`
embeds that page above the stock bar, hides the stock clock/icons only after the web page renders, and restores
SystemUI on lock, when lending its panel, or if the page stops responding. SystemUI retains underlying services and
privacy indicators. Clock and indicator taps open PowOS's existing shared shade. `FrameChrome` replaces the native
Canvas titlebar and grip; DOM rectangles define button hit targets while `WindowFrame` retains raw continuous drag
input and task operations. The bars use the shell's frost tokens with small-label contrast, SVG marks and no font
symbols for system controls.

Browser gates exercise all titlebar actions, restore state, status actions and cutout spacing. Chrome render scenes
cover narrow/wide windows, a long title, the grip and folded/unfolded status bars. The Qt/Plasma host does not yet
create these chrome surfaces: desktop browser component checks do not establish native PC window integration.

## Host: powos-shell (Qt 6 + QtWebEngine + LayerShellQt)

`sources/powos-shell/` is a small C++ process. Each role is a `QWebEngineView` that LayerShellQt turns into a
`zwlr_layer_shell_v1` surface, one per screen. It serves `shell/` on `powos://shell/`, with the user's overrides in
`~/.config/powos/shell/` (hot reload).

- **Why QtWebEngine**: it is Chromium, the engine family of the phone's WebView, so the CSS and JS render the same
  in both places. It is also Qt, so LayerShellQt, KF6, QWebChannel and KWindowEffects come with it. WebKitGTK would
  be a second engine to test against. Measured on the phone (2026-10-21): QtWebEngine 6.11 runs fine against
  Qt 6.12, with ~250 MB RSS for the host, 230 MB for the renderer and ~145 MB for the zygotes, the GPU in-process.
- **home** role (the default): index.html?mode=desktop on the **bottom** layer, anchored to every edge, exclusive
  zone 0. It sits over plasmashell's desktop window and its wallpaper, under every window, inside Plasma's panel.
  KWin puts the *background* layer in the same stacking layer as plasmashell's desktop window, so a background
  surface could end up under it. Its scope is `dock`, which KWin treats as a special window: it is not in the task
  list, it is not made into an Android task on the phone, and KWin blurs behind it. The keyboard goes to it only
  when you click into it.
- **panel** role (phase 0, not started by default): a bar that replaces Plasma's panel, for later.
- **Switch**: `powos-desktop-shell start|stop|status` (installed next to the binary). When it stops, Plasma's desktop
  is back as it was. On the phone: `sources/powos-shell/dev/phone.sh build|start|stop|status|shot NAME`.

## One bridge, two hosts

The page talks to `powos.*` (types.ts `Bridge`) over the transport the phone already uses: `PowosHost.call(id,
method, argsJson)`, answered through `window.__powosHost.resolve/reject/emit`. On the desktop that runs over
QWebChannel. Glass also runs over the phone's native port (`PowosNative` with a MessagePort, `apps/native.ts`). The
Android bridge is untouched. bridge.ts picks `desktop(native(host))` when `PowosHost.name === "powos"`.

| area | desktop host | where |
|---|---|---|
| apps.list / launch | `.desktop` files over KSycoca; `KIO::ApplicationLauncherJob` (app scope, xdg-activation) | C++ |
| usage.recent | the apps launched from home, kept in the store | page (hosts/desktop.ts) |
| home.* (layout) | the same layout code as the browser mock, kept in the store (`desktop-home`) | page (hosts/layout.ts) |
| store.get / set | `~/.local/share/powos/shell-data/<name>.json`: the same names and contents as the phone | C++ |
| theme.get / theme.changed | Omarchy's `~/.local/state/omarchy/current/theme/colors.toml`, mapped the way the phone maps it, watched | C++ |
| ai.chat / send / ai.changed | `powos manager --once-stdin --json-events`, one turn per ask, streamed into the chat items | C++ |
| glass (`b.hello`, `b.r`) | KWin blur behind the rects the page reports (`KWindowEffects::enableBlurBehind`, which KWin 6.7 serves as `ext_background_effect_v1`; its capability arrives ~0.5 s late, so a "no" is asked again, a `HACK:`) | C++ |
| host.net (islands' devices: `n.req` fetch/events/mdns/secret/forget) | QtNetwork as ShellNet.kt: the manifest's `net` scope, LAN certificates pinned on first use, secrets kept in `~/.local/share/powos/net` (0600), mDNS through avahi-browse. Its secrets are the desktop's own (a Hue key captured on the phone's Android side isn't here) | C++ |
| islands (SpacetimeDB) | the page's own WebSocket to `ws://127.0.0.1:3410`; apps' UIs on `powos://shell/_app/<id>/` | page + C++ |
| windows.* | TasksModel (the panel's) | C++ |
| `_font/symbols` | the terminals' Nerd Font symbols, through fontconfig | C++ |
| system.battery / battery.changed | UPower's composite `DisplayDevice` (percentage, state, watts, time to full), watched - no polling. A tower answers `level: null`, which every consumer already hides on | C++ (`src/power.cpp`) |
| power.profile / setProfile | `net.hadess.PowerProfiles` (tuned-ppd here): the active profile, the ones offered, and `PerformanceDegraded`'s reason. A refusal carries the daemon's own words | C++ (`src/power.cpp`) |
| system.status / "system.status" | the status row's icons: NetworkManager (Wi-Fi bars, hotspot, connectivity), rfkill (airplane), BlueZ (adapter, connected device, its battery), `org.freedesktop.Notifications.Inhibited` (DnD), PowerProfiles (power saver), GeoClue2 (location). Pushed on change, never polled | C++ (`src/status.cpp`) |
| keyboard, widget screens, speech | no-ops for now: the desktop has a hardware keyboard and no OWL engine; dictation comes in round 2 | page |

## Shared and host-specific

- **Shared: all of home.** `mode=desktop` renders `ui/home.tsx`'s `Home` - the same component the phone renders,
  whole: the grid and its pages, PowOS AI's page beside home, the pill, the launcher and the chat (one
  conversation), the dock and its tray, the pet, the switcher, the app menu, the edit and widget sheets, the
  screens. Anything that lands on home is on the desktop the same day, and a fix here is a fix there.
  Until 2026-12-30 `ui/desktop.tsx` held a second, hand-written copy of Home's tree with most of those parts left
  out, and it drifted: that is what made the desktop so much worse than the phone (the user: "it should use the
  same fucking shit"). A desktop edition of a component the phone has is not wanted. What belongs where it differs:
  CSS under `html[data-mode="desktop"]`, a capability check, or - only for what the phone has no equivalent of -
  new code.
- **Desktop-only, small**: `ui/desktop.tsx` (now just the wallpaper under home, home's pages as KWin's virtual
  desktops, and the keyboard and KWin launcher gesture), `ui/desktop.css` (the pill and the launcher as a centred
  column, no mic, and a darker fill under the launcher's text: tint + 42%, measured to reach 4.5:1), and
  `hosts/desktop.ts`.
- **Not on the desktop yet**: OWL widgets. They need the OWL engine's Kotlin Multiplatform JS port
  (`shell/DESIGN.md`). Until then the desktop's catalogue is the shell's own panels plus the PowOS apps' islands.
  Android's widgets will not come to the desktop.

## Perf and checks

- Shared chrome review, 2026-10-26: Android emulator checks pass for live clock/battery updates, notification and
  control-panel taps, stock-status fallback on page failure and recovery on reload, maximise/restore (9 assertions),
  live resize, minimise/close through title-bar taps, desktop switching/persistence and touch isolation. Browser
  chrome checks and dark/light visual scenes pass; native screenshots show one title bar and readable status pills.
  Maximise now waits for the start transaction's compositor commit before finishing the transition, preventing an
  app surface from being stranded offscreen. Frame WebViews no longer allocate duplicate page blur, and the native
  blur capability probe clears its test rectangle. The drag snapshot now follows the resized window width with
  unscaled web-rendered controls; `chrome-1026-0609` captures were inspected during and after resizing, followed by
  passing minimise/close taps. Software-emulator motion remains slow (roughly 8–15 fps and 150–230 ms median touch
  latency); these checks do not establish physical-device performance or Qt/Plasma integration.
- Desktop browser visual review, 2026-10-26: the recent-app row clipped its first icons off the left edge when no
  apps were pinned. `desktop.css` now sizes that row to its content with a viewport minimum and safe centering.
  Screenshots at 558x1198 and 1280x800 show all six recent icons centered and visible. Type checking and the two
  desktop startup tests pass. The isolated renderer has no SpacetimeDB service, so Lights and Shopping show connection
  errors; these renders do not validate their live integration or the pending web status/window bars.
- Emulator review, 2026-10-26: page switching previously ignored the final touch/mouse release coordinates when
  WebView coalesced moves. `gesture.ts` now uses that position before settling; the `desktops` browser regression
  fails against the previous implementation for both input types. Android also cancelled the DOM swipe when an
  incoming task took window focus, even though native touch delivery continued. `HomeWebView` defers that focus-loss
  notification until release or cancellation; `float-desktops.sh` requires a real `touchend`, so an accidental flick
  on cancellation cannot count as a pass. Device checks cover desktop ownership and
  restart persistence (`float-desktops.sh`), touch isolation (`float-touch.sh`), live resizing (`window-chrome.sh`),
  and notification expansion (`shade-overpull.sh`). The touch-isolation and shade checks now account for the emulator's
  lack of OnePlus hinge states and the wide shade's side-by-side layout, respectively.
- Emulator setup repairs `/system/xbin` traversal on old snapshots and applies the existing caption overlay through
  adb root. The app's own root helper remains unreliable on this non-Magisk image; `run-as ... su` succeeding is not
  proof of app-process root access. Captures after the overlay show one title bar. This does not validate the rooted
  Linux/Plasma session or replace native PC testing. The PC shell's browser gate, type checking and startup tests pass.
- To check unlanded emulator setup changes, run queued checks with `QUEUE_NO_TREE=1 EMU_COMMIT=$(git rev-parse HEAD) tools/phone/verify/queue.sh run-emu`; the default runner uses origin's setup scripts even when a local APK commit is selected.
- `cd shell && npm run test:desktop` (Node 22.18+) checks the native host's asynchronous startup without a device:
  early resizes must preserve the saved layout, and early launches must preserve recent-app history.
- 0 frames at rest, the same rule as the phone. Measured on the phone over 60 s once settled: host 3 ticks,
  renderer 0, zygotes 0, no running animations, glass measured only at start. Check it with
  `powos-desktop-shell status` (CPU ticks per process) and `dev/phone.sh cdp`.
- `shell/dev/gate.sh` boots `mode=desktop` with the rest (its idle check included). `gate.sh --shots DIR` renders
  `desktop`, `desktop-launcher` and `desktop-chat` at the phone's Plasma size (558x1198) and at 1280x800.
- Captures on the phone: `dev/phone.sh page NAME` is Chromium's render of the page (no compositor), and
  `dev/phone.sh shot NAME` is KWin's own (spectacle). While the "PowOS" activity is not in front, the session is
  frozen and KWin's capture shows its last painted frame, not the desktop as it is now.

## Every surface home mounts, walked on the desktop (2026-12-30)

Since `f2a73d26` the desktop renders `ui/home.tsx`'s `Home` whole, so every layer the phone mounts is mounted here
too. Mounted is not working, so each one was opened in an offscreen instance (`sources/powos-shell/dev/offscreen.sh
9402 <worktree>`, 2560x1440) and judged. Shots: `~/.local/src/powos-desktop-work/shots/mounts/`.

**SEEN working, no console error on open or close**: PowOS AI's page (page −1, two panes), the app menu, folders
(open centred, their apps laid out, Escape closes), the stack sheet, the widget detail sheet (after the fix below),
edit mode, HDMI in (full screen, "Looking for the capture dongle…"), the remote screen, the glasses screen, the
agents screen, the settings screens, the session screen, the terminal picker, the dock-out ghost, the app library.
`launch("p:hdmi-in")` → `openHdmiIn()` → `<HdmiInScreen/>` now lands; the baseline's dead click is gone. The Pow
folder goes through the same `folder.value` as any folder, so it comes with them (not seen: no `.pow` app was
installed in the render instance).

**A column is not a floor.** `ui/widgetsheet.tsx`'s `room()` read `.home .dock` as the foot of the screen. On the
desktop the dock is a 64x1324 **column** at x=0, so the floor collapsed to y=−8, no anchor had room under or over
it, and every widget detail sheet was placed at `top: -77px` — off the top of the screen, on a surface whose whole
job is to appear next to the widget you held. `room()` now treats a piece of furniture as a floor only when it lies
*across* the foot (`width > height`) and as a side **wall** otherwise, and the sheet's width and left are clamped to
those walls. Measured, same anchor: before `(62, −77)`, after `(574, 113)`. On the phone, where the dock and pill
are bottom strips spanning the width, the arithmetic is unchanged — verified on `?mode=home` at 1080x2400, sheet at
`(310, 1139)` under its anchor. The phone's cover screen turned sideways has a side dock too, so this fixes both.

**A host call that is missing must be quiet.** Edit mode threw two unhandled rejections on every open —
`powos.theme.list()` and `powos.agents.default()` at `ui/editsheet.tsx:278`/`:280`, the only two of the three calls
there without a rejection handler. Both now fall back (`themes = []`, `agent = null`). With no themes the **theme
button is no longer drawn at all**: a button whose popover would hold nothing but "browse…" (into a themes screen
that waits forever on `screens.watch`) is a dead click. Seen both ways: with powos-shell's bridge the bar reads
`+ widget · + app · done`; with `theme.list` answering two themes it reads `+ widget · + app · theme · done` and the
strip shows both swatches and "browse…". So this is the host's own feature detection, not a desktop fork — when
`bridge.cpp` grows `theme.list`, the button comes back by itself.

**Still throwing, in files this pass did not own** (each is one `.catch(() => {})`):

| call | site | surface that triggers it |
|---|---|---|
| `ai.sessions` | `shell/ui/terms.tsx:38`, `shell/ui/termpicker.tsx:70` | the agents screen, the terminal picker |
| `screens.unwatch` | `shell/screens.ts:72` (`useScreen` cleanup) | **closing** any settings screen |
| `term.style` | `shell/ui/terminal.tsx:107` | the session screen |
| `widgets.watch` | `shell/ui/owl.tsx:706` | the widget screen panel |

**Not reachable here, and that is correct for now** — neither is a dead click, both were checked:

- **The switcher.** `ui/recents.tsx` is driven entirely by the host's `recents.begin/drag/end` and
  `switcher.toggle`; powos-shell emits none of them and `recents.state` is unsupported, so the layer never opens.
  Closed it is `visibility: hidden; pointer-events: none` over the whole screen and takes no clicks (checked with
  `elementFromPoint`). A desktop task switcher is window-management's to build, over KWin's window list, not this
  layer's to be forced open.
- **The search spot menu.** `openSpotMenu` already returns false unless `dockMode` is `mobile` or `unfolded`; the
  desktop's dock mode is neither, so the menu is deliberately off. (`ui/home.tsx`'s `pillMenu` still calls
  `preventDefault()` on that right-click, so the pill eats a right-click and shows nothing — one line for whoever
  owns `home.tsx`.)
- **The dock tray.** `home.tsx` mounts it only when `wideHome` is true, and `hosts/wide.ts` sets `isHome` false for
  any page with a `?mode=`, so it is false on the desktop by design. The desktop's equivalent is the taskbar, not
  the unfolded phone's tray.

### How to walk them again

`PORT=9402 MODE=desktop python3 sources/powos-shell/dev/cdp-eval.py 'JS'` with `importShim("powos://shell/state.ts")`
(the page is loaded through es-module-shims, so a bare `import()` cannot resolve `@preact/signals`). Every surface
has a signal: `page = -1`, `editing`, `menu`, `folder`, `screens.ts openScreen`, `apps/sheet.ts detailSheet`,
`ui/stacks.tsx editStack`, `ui/termpicker.tsx openTermPicker`, `state.ts openSession` / `launch`, `remote.ts
openRemote`, `agents.ts openAgents`, `glasses/open.ts openGlasses`, `ui/dockout.tsx outAim`. Count
`window.__powosBoot.errors` before and after each open **and each close** — `screens.unwatch` only shows on close.

## Round 2

A global hotkey (KGlobalAccel, Meta+Space), dictation (the GPU box's STT), the phone's theme copied into the rooted
session (the Android app writes Omarchy's `current/theme` there as it does for proot), a desktop-sized widget picker,
the agents' mail into the page, x86 Plasma (the same build, `image-build.sh`), and autostart as a user unit with
`powos-desktop-shell` as its switch.

## Desktop sizes: the grid, the dock, the launcher, the library (2026-12-30)

The complaint this answers: the desktop was "a phone screenshot pasted onto a wallpaper" - a 720 px column for the
launcher, the chat and the search, a 76 px app cell, a 48 px dock rail and one 276x182 widget in a corner of
5 megapixels. Two files carry the answer, and nothing else was touched: `shell/ui/desktop.css` (every rule scoped to
`html[data-mode="desktop"]`, which only `ui/desktop.tsx` ever loads) and `shell/hosts/desktop.ts` (the grid and the
first home). **No shared component was changed, so the phone cannot have moved**: the rules live in a stylesheet the
phone's pages never fetch, and the host file is the desktop bridge.

### What is where, and why those numbers

- **The grid is 180 px a cell** (`hosts/desktop.ts` `CELL`), not ~100. SEEN: the ultrawide is 28 columns by 7 rows,
  the portrait screen 8 by 14, and a widget that used to be 276x182 is 1427x760. One constant, no per-screen table.
- **`fit()` keeps a tile's SHARE of the grid** when the column count changes, instead of nulling any cell past the
  edge and letting `arrange()` re-place it. SEEN, and this one cost an hour: a carefully centred first home came back
  packed into the top-left corner (`{x:0,w:8}`, `{x:8,w:6}` in the saved `desktop-home`), because the host's surface
  is narrow for a moment while it sizes its window, every cell overflowed, and `arrange` fills from (0, 0) and never
  undoes it. Proportional re-placing also means the same widget is a third of the width on the ultrawide and a third
  of the width on the portrait screen beside it.
- **The first home is centred, and a tile with nothing to show is not shipped.** `STARTERS` carries a `has()` per
  tile; `recents` is skipped when `usage.recent` is empty. SEEN: on a fresh store that leaves ONE agents tile,
  1427x760 in the middle of the ultrawide (shots/layout/after-uw-01-home.png) and 658x700 in the middle of the
  portrait screen. REASONED, not seen: on a machine that has been used it is agents + recents side by side.
- **The dock rail is 92 px with 64 px slots and 56 px icons, centred down its edge.** SEEN: `.dock-page` at y=549 of
  a 1362 px rail on the ultrawide, y=1109 of 2482 in portrait - `ui/dockalign.ts`'s `dock-end` (thumb reach) is
  overridden with `justify-content: center` on `.dock-pages`, for the desktop surface only.
- **The launcher is `min(1800px, screen - edges - rail)`**, the pill and the search results `min(1040px, ...)`.
  SEEN at 5120x1440: 15 app columns with full labels, A-L on screen without scrolling (before: 6 columns, names cut);
  at 1440x2560 the whole alphabet A-W in one screen. 3200 px was tried first and is wrong - an A-Z list left-aligns
  every section, so most letters ended as five icons and three metres of nothing.
- **Searching narrows back to the pill's column** (`.launcher:has(.launcher-search-results)` redefines
  `--desk-launcher`) and a result tile is a flat 132 px (`--w`), not one of home's 28 columns shared across a phone
  column. SEEN: the results sit right over the field, no 720x1130 pane of empty frost anywhere (after-uw-09-search).
- **The library's wide cards span two 340 px columns, fill with 72 px icons, and size to their own height.** SEEN:
  nine category cards across the ultrawide, "Other (38)" seven icons across and five rows down. Before: full-width
  strips with five icons and ~2100 px of empty card. `align-items: start` matters as much as the columns - stretched
  to the row, a one-row category was as tall as the 38-app one beside it.

### The four rules that are a copy, and how to delete them

`html[data-mode="desktop"] .drawer{...}` in `desktop.css` mirrors `shell.css`'s `.home.wide .drawer` block - the
phone's own "use the width, more columns" answer for the unfolded screen, down to the `12ch` columns that stop a name
being cut. The desktop cannot simply wear that class: `wide` comes from `hosts/wide.ts`, whose bridge wrapper ALSO
re-pages home into wide pages over a folded host layout, and the desktop host keeps a grid of its own. Widening those
selectors to `:is(.home.wide, html[data-mode="desktop"] .home)` would delete all four and leave one rule; that is a
change in `shell.css`, which this wave did not own.

### Traps met while doing it

- **The page's modules cannot be `import()`ed from `cdp-eval.py`.** `import("./state.ts")` fails on `@preact/signals`
  (the page runs through es-module-shims); use `importShim(...)`, or drive the DOM - `dispatchEvent(new
  KeyboardEvent("keydown", {key: "/"}))` opens the launcher, and setting the pill's `<textarea>` through the native
  value setter plus an `input` event runs a real search.
- **The app library page cannot be reached on the desktop** (a swipe does nothing; `followDesktops` never sets `page`
  past `pages.length`). To look at it, set `--track-x: calc(-100% + 0px)` on `.page-track`: the page is already laid
  out at full width off-screen, so the geometry in the shot is real. Reaching it for a user is window-management's.
- **The offscreen host reads its store once at process start.** Seeding `$XDG_DATA_HOME/powos/shell-data/<key>.json`
  and reloading the PAGE changes nothing - restart the instance, or the file is ignored.
- **`readyMs` was 16 s on a loaded box.** Measure after `window.__powosBoot.ready` is true, not after a fixed sleep,
  or the first `querySelectorAll` returns an empty home and you "find" a bug that is your own impatience.

## Quick settings that switch real things: `qs.*` and `audio.*` (2026-12-30)

Before this, `powos.qs.state()` rejected with `unsupported: qs.state` and the control center's grid held the two
tiles the PAGE owns (focus, fps) over two dead sliders at zero
(`shots/qs-desk/01-before-qs-unsupported.png`). Now the SAME `ui/control.tsx` - the phone's own component, not a
desk copy - draws wi-fi with its SSID, bluetooth, do-not-disturb, airplane, power saver and night colour, with
brightness and volume that move the box (`shots/qs-desk/02-after-real-tiles.png`). Nothing in `ui/` was touched:
the whole change is `sources/powos-shell/src/quick.{h,cpp}` and `src/audio.{h,cpp}`, six lines of dispatch in
`bridge.cpp`, and the contract in `shell/types.ts`.

### Every backend is DBus, and that was a choice

`quick.cpp` talks to NetworkManager, BlueZ and power-profiles-daemon on the system bus and to KWin's night light,
PowerDevil's `org.kde.ScreenBrightness` and the notification server on the session bus - with plain QtDBus, which
was already linked for `org.powos.Shell`. The map's plan was NetworkManagerQt + BluezQt + PulseAudioQt; those are
three more `-devel` packages in `source.conf`, three more sonames pinned to the image's KF6 beside libtaskmanager,
and a rebuild of `dev/Containerfile`'s image for everyone - to ask about nine properties between them. **No new
build dependency was added, and `source.conf` is unchanged.** If per-app streams land (the audio-panel item),
PulseAudioQt is worth reconsidering: it already has the model that work needs.

Audio is the exception with no DBus at all: `audio.cpp` runs `pactl -f json` (15 ms on this box, so the reads are
synchronous) and keeps one `pactl subscribe` alive only while `qs.listening(true)` - nothing polls.

### Hide, don't fake, in two layers

- A control this box cannot do is **not in `tiles`**. There is no torch, no mobile data, no auto-rotate; the Wi-Fi
  and airplane tiles only exist when NetworkManager actually knows a Wi-Fi device (`GetAllDevices`, `DeviceType`
  == 2). `WirelessHardwareEnabled` alone is true on an ethernet-only box and would have drawn a dead switch.
- `qs.caps()` (new, `QuickCaps` in types.ts) answers for the things that are not tiles: the sliders and the icon
  beside each. On this box: `{brightness: true, autoBrightness: false, volume: true, mute: true, ringer: false,
  outputs: true, torch: false, destinations: true}`. `autoBrightness` is false because a PC has no ambient-light
  sensor, and `ringer` is false because silent/vibrate/ring means nothing here - `qs.set("mute", 0|1)` is the
  desktop's answer, and it is in the contract now.

### What I SAW, against the real host

Driven on the offscreen instance (port 9414) running the binary `dev/build.sh` produced - see the trap below for how:

- `qs.state()` → the six tiles above with real values; `wifi.detail` "not connected" matching `nmcli` (wlp8s0 is
  disconnected), `battery.detail` "performance" matching `net.hadess.PowerProfiles ActiveProfile`.
- `qs.toggle("dnd")` → `org.freedesktop.Notifications Inhibited` went `false → true → false` on the bus. This is
  the freedesktop inhibition, held by the shell's own connection: no config of the user's is written and it lifts
  by itself if the shell goes. Someone else's inhibition reads as on and is not ours to lift.
- `qs.toggle("wifi")` → `nmcli radio wifi` went `enabled → disabled → enabled`.
- **Live, with no reload**: `nmcli radio wifi off` typed in a terminal reached the page as `qs.changed` inside
  1.5 s, and `on` again after it. Every bus signal lands on one 50 ms-coalesced emit, as `Windows::changed` does.
- `qs.set("brightness", 0.95)` → `org.kde.ScreenBrightness/display2 Brightness` 10000 → 9500 → 10000.
- `qs.set("volume", 0.9)` → `wpctl get-volume @DEFAULT_AUDIO_SINK@` 1.00 → 0.90 → 1.00.
- `audio.outputs()` → six sinks with the G935 headset marked active, matching `pactl get-default-sink`.

REASONED, not seen: `night` writes kwinrc `[NightColor] Active` and calls `org.kde.KWin.reconfigure()` - night
light has no writable property and no setter on the bus, only inhibit/uninhibit, which merely suspend a schedule
that is already on. The offscreen host runs with a scratch `XDG_CONFIG_HOME`, so the write landed in ITS kwinrc
(confirmed: `[NightColor] Active=true` in the scratch dir, the user's kwinrc untouched) and KWin, reading the real
one, did not move. The `battery` tile's write (`ActiveProfile`) was not flipped either - throttling a box at load 55
that five other agents are building on is not a proof worth having.

### Traps met while doing it

- **`QVariant::toStringList()` silently answers an empty list for a DBus `ao`.** NetworkManager's `GetAllDevices`
  and `ActiveConnections` are arrays of object paths; a property carries one as a `QDBusArgument` and a method reply
  as `QList<QDBusObjectPath>`, and neither converts. No error, no warning - this box, which has a Wi-Fi card, simply
  had no Wi-Fi tile. `quick.cpp`'s `paths()` handles both shapes.
- **A `dev/build.sh` binary cannot run on this box, and `offscreen.sh` falls back to the installed one** - which
  has none of your C++, so every `qs.*` still rejects and you conclude your code is broken. The container is Qt
  6.12.1, the box 6.11.2 (`version 'Qt_6.12' not found`). What works is running the binary INSIDE that container
  with the host's two DBus sockets and `--net=host` for DevTools:
  `shots/qs-desk/run-container-host.sh PORT WORKTREE`. The backends are then the real NetworkManager, BlueZ, KWin
  and PipeWire. Two things are not real in there: `pactl` is not in the build image (add it to a throwaway layer, or
  `caps().volume` reads false), and `systemsettings` is not either (so `caps().destinations` reads false).
- **There is nowhere on the desktop to SEE a control center yet** - that is the control-surface item, and
  `desktop.tsx` mounts no `ControlCenter`, so `document.querySelectorAll("[class*=cc-]")` is 0. Both shots above are
  `index.html?mode=shade` in the same host, opened by emitting the host's own events into the page:
  `window.__powosHost.emit("shade.drag", {q: 1})` then `("shade.settle", {open: true})`. The tiles in them are the
  real ones; the surface they sit on is not the desktop's final one.

## A control center that is a desktop's, not a OnePlus's (2026-12-30)

`qs.*` landing (above) gave the desktop six real tiles. The page then drew them as a PHONE: the card was the whole
5120 px wide, the power profile read "saver" on a box set to performance, night colour had the generic apps-grid
icon, the brightness slider carried an auto-brightness "A" for an ambient-light sensor no PC has, and the volume
slider said "volume · ring" and cycled silent / vibrate / ring into a host that answers mute
(`shots/control-center/before-02-phonecc-2560-card.png`, and the same at 5120 in `before-03-*`). This change is the
curation and the sizing for that same component - `ui/control.tsx` is still ONE control center for both hosts.

**Nothing was copied.** The whole item is 2 new leaf modules + 1 stylesheet + gated lines in 3 shared files:

| file | what it is |
|---|---|
| `shell/ui/controldesk.ts` (new) | the desktop's tables - `DESK_QUICK`, `DESK_SECTIONS`, its words, its icons, what is never on a desktop - plus `deskHost` and the `qs.caps()` signal behind `can()` |
| `shell/ui/audiopanel.tsx` (new) | the sound-output picker: the one genuinely desktop-only control (a phone picks its output inside the media card), drawn with the existing `cc-pick` / `cc-chip` card the remote-input and focus pickers use |
| `shell/ui/controldesk.css` (new) | `.cc.desk`: layout only |
| `ui/control.tsx` | picks the tables by host, consults `can()`, and gets a right click; every edit is `deskHost ? … : <the phone's expression, unchanged>` |
| `ui/ccexpand.ts` | the desktop opens expanded |
| `ui/quickpage.tsx` | **unchanged** - see below |

### The curation

`DESK_SECTIONS` is network / devices / display & focus / session / tools, with tools last because `Controls()` puts
anything no section names into the LAST one; a tile the host adds tomorrow still appears. The tables already name
ids the host does not serve yet (`vpn`, `audio`, `displays`, `screenshot`, `screenrecord`, `powstream`, `lock`,
`suspend`, `logout`) - a table only says where a tile goes and what it is called IF it arrives, which is cheap, and
the alternative is the next tile landing under Tools called "Lock screen". `battery`'s word is its profile
("performance", "balanced", "saver"), because "saver: off" is not what a desktop user wants to read. `DESK_LEFT_OUT`
drops the phone's hardware tiles and PowOS's phone-only ones (the controller overlay, the phone checks) whatever a
host reports.

### Hide, don't fake, proven live

`qs.caps()` is read once a page into a signal; `can(k)` is `caps?.[k] ?? true`, so a host that answers no caps - the
phone - keeps everything exactly as it was. The desktop's card then shows no auto-brightness "A", no
silent/vibrate/ring (the volume icon is a mute switch: `qs.set("mute", 0|1)`), and the volume slider says which sink
it is feeding instead of a ringer mode. `usePress` also refuses to open a settings page where `destinations` is
false, so a box without `systemsettings` opens nothing instead of logging a rejection.

What I SAW, driving the REAL host (the qs agent's `dev/build.sh` binary, run in its container with the host's two
DBus sockets - `shots/control-center/run-real-host.sh`, a copy of `shots/qs-desk/run-container-host.sh` with
`POWOS_DESKTOP_MODE=0`, because this item needs no `desktops.*` and desktop mode would switch the user's virtual
desktop on load):

- the real `qs.state()` six tiles render as wi-fi, bluetooth, night, dnd, airplane, (focus), performance, (fps);
- inside the build image there is no `pactl` and no `systemsettings`, so the real `qs.caps()` answered
  `volume/mute/outputs/destinations: false` - and **the volume row is simply not in the card**
  (`shots/control-center/after-04-realhost-nocaps-2560-card.png`). That is the capability map doing its job against
  a host that genuinely cannot, not a mock;
- with those four caps put back to what this box really has, the whole card draws
  (`after-05-realhost-full-2560-card.png`): brightness, volume · G935 Gaming Headset, the output chevron;
- a right click on the wi-fi tile calls `qs.open("wifi")` exactly once (the host maps it to
  `kcm_networkmanagement`), and the left click after it still toggles - the hold guard is not armed by a context
  menu, which it would have been if `open()` had been reused as-is;
- the volume icon calls `qs.set("mute", 1)`.

REASONED, not seen: the phone is unchanged. Every edit in `control.tsx` is a `deskHost ? x : <the original
expression>`, `expandedByDefault()` is `deskHost || desktopScreen()`, `<AudioPanel/>` is behind `deskHost`, and
`controldesk.css` is only appended to `<head>` when `deskHost`. The browser gate (`shell/dev/gate.sh`) runs its
scenes on the job machine and was not run from here - the box was at load 135 with six other agents on it.

### Sizing: a control center is a card, not a wall

`.cc.desk` is 560 px wide, centred, `grid-template-columns: repeat(auto-fill, minmax(100px, 1fr))` (five columns at
that width, so "bluetooth" and "screenshot" fit under their chips), 52 px chips, 44 px sliders, and a hover state
under `@media (hover: hover)` - the phone's markup has no "this is clickable" before the click because a finger is
already on the tile. Two traps worth writing down:

- **`.cc` fills its surface** (`flex: 1`) and `:root[data-align-control="bottom"]` puts `margin-top: auto` on its
  body, because a phone shade IS the screen. On a 2560x1440 surface that made a 560x1261 card with 900 px of empty
  glass over six toggles. `.cc.v3.desk` pins `flex: 0 1 auto` and zeroes those auto margins: the card is as tall as
  its controls and the SURFACE decides where it sits.
- **The phone's unfolded two-column shade body is not the desktop's.** `.panel-body.two` (shell.css) puts the
  sliders upright beside the grid inside a size container - right for a folded-open phone, absurd at 5120 px
  (`shots/control-center/before-01-asis-2560.png`: two tiles adrift, two 40 px vertical bars in the corner). This
  file does NOT try to undo it, because the desktop's control surface mounts `ControlCenter` on its own. **Handoff:
  whoever lands that surface must not render `NotificationPanel`'s `two` body on the desktop.**

### Two things that are NOT here

- **`ui/quickpage.tsx` needed no change.** The map expected a KCM table there; `quick.cpp`'s `kcmOf()` already maps
  tile ids to KCMs inside `qs.open`, so the page only has to not reach for Android's quick pages first - one
  `deskHost ? undefined : TILE_PAGES[t.id]` in `control.tsx`.
- **Per-app volume is absent, not stubbed.** powos-shell serves `audio.outputs` / `audio.setOutput` and no
  per-stream area; a row per playing app needs `audio.streams` (id, app, volume, muted) on the host first.
- **The media card is mounted and dark**: `MediaCards` is in `Controls()` already and `media.state` still answers
  `unsupported`, so no card draws. Nothing to do on the page the day the MPRIS item lands.

### Seeing it yourself

`dev/offscreen.sh` + `cdp-eval.py` cannot show a control center on `mode=desktop` (nothing mounts one yet), so both
probes open `index.html?mode=shade` and set `panel = "control"`:
`shots/control-center/../../tools/cc-desk-probe.js` (installed host + a stand-in for `qs.*`) and `cc-real-probe.js`
(the real host, nothing stubbed). One trap in there cost a shot: **`cdp-eval.py --shot` overrides the device
metrics, which fires a `resize`**, and `align.ts`'s resize listener put `wideShade` - and with it the phone's
two-column body - straight back before the frame was taken. The probes pin the signal with
`Object.defineProperty`, not an assignment.

## Notifications: the session's own, in the page (2026-12-30)

`notifications.list / open / action / dismiss / clearAll / access` and the `notifications.changed` event are served
by `sources/powos-shell/src/notifications.{h,cpp}`. Nothing in `shell/` changed: the contract in `types.ts` already
described all of it, so the phone's own `ui/notifications.tsx` - `Card`, `Stack`, `grouped()` - draws Linux
notifications with no branch of its own. That was the whole point of the item; a desktop copy of the card would have
been the failure.

**PowOS does not own `org.freedesktop.Notifications`, and must not.** plasmashell owns it; a second owner does not
"also" get notifications, it takes the name and the other side goes dark. The route is Plasma's own watcher
extension - `org.kde.NotificationManager.RegisterWatcher`, the same one KDE Connect uses and the same one
`targets/android/session/powos-plasma-bridge` has been using on the phone. We export `/NotificationWatcher`
(`org.kde.NotificationWatcher`, `Notify(ususssasa{sv}i)` + `CloseNotification(u)`), Plasma calls us for every
notification it takes, and the page acts through `org.kde.NotificationManager.InvokeAction` and
`org.freedesktop.Notifications.CloseNotification`. Plasma keeps its history and its applet; we only read and act, so
nothing is lost by us being here, and a `kill -9` of powos-shell leaves the session exactly as it was.

**No double banners, today or later.** This item adds a data source, not a surface: the desktop shell still mounts no
shade and no heads-up banner, so the only popup on screen is Plasma's, as before. We deliberately do NOT call
`Inhibit` - that belongs with the surface that replaces the popup (the separate "one banner, not two" item), and
inhibiting before there is anything to show would leave the user with no banner at all. `Inhibited` is still `b
false` with our watcher registered (SEEN).

### What was measured on this box, against Plasma 6.8.4 (all SEEN)

- The id a watcher gets in `Notify` **is** the id the sending app got back, so it is the id `InvokeAction` and
  `CloseNotification` take. (An earlier probe seemed to show a 32000 offset; that was `tr -dc '0-9'` eating the "32"
  out of gdbus's `uint32`. Parse the reply, do not strip it.)
- **A popup that merely times out does not reach the watcher at all.** A 3 s notification's popup went and no
  `CloseNotification` followed, 9 s later it was still a card. That is exactly right - Plasma keeps it in its history
  - and it means the `BecomeMonitor` connection the Python bridge needs (to read `NotificationClosed`'s *reason*, a
  signal Plasma unicasts to the sending app only) is **not** needed here. The map's approach called for one; the
  measurement says the watcher's own `CloseNotification` already means "gone for good". One connection, no monitor.
- `notify-send -i foo` arrives as the **`image-path` hint**, not as `app_icon`, and it is an icon NAME, not a path.
  `powos://icon/` takes either, so the card's icon is `desktop-entry`'s own app icon first, then `app_icon`, then
  `image-path`.
- `notify-send` sends no `desktop-entry`; real apps do. Without it a card has no `pkg`, which is why grouping falls
  back to the app name (see the grouping item).
- The big picture (`image-data`, `(iiibiiay)`) goes to the page as a **`data:` URL**, scaled into 640 px and dropped
  past 512 KB - no new route in `server.cpp`, which another agent owns this wave.

### The trap that cost an hour, twice

- **`QDBusArgument` demarshalling only works on a CONST one.** `QDBusArgument arg = v.value<QDBusArgument>(); arg
  .beginStructure();` compiles, then libdbus **aborts the process**: `QDBusArgument: write from a read-only object`
  followed by `type struct 114 not a basic type`. Non-const `beginStructure()` is the *marshalling* one.
  `desktops.cpp` gets this right; copy it (`const QDBusArgument arg = ...`).
- **A dev-container powos-shell has no session bus unless the container runs `--userns=keep-id`.** libdbus's EXTERNAL
  auth sends the uid the container sees (root), the bus sees host uid 1000, the mismatch is refused and the `Hello`
  times out - which Qt reports as the useless `"Did not receive a reply"` on the *next* call, e.g. "`/NotificationWatcher`
  not exported". `busctl` inside the same container works fine (sd-bus), so the bus looks reachable and it is not.
  `--userns=keep-id` fixes it outright (SEEN: `connected: false` -> `connected: true` on a 12-line QtDBus test).
  Any container harness for powos-shell wants that flag, and `QT_FORCE_STDERR_LOGGING=1` with it: QtWebEngine
  otherwise swallows every `qWarning` the host prints, so a failing host start says nothing at all.
- The binary `dev/build.sh` makes still cannot run on this box (container Qt 6.12 vs the image's), so `dev/offscreen.sh`
  falls back to `/usr/bin/powos-shell` and your C++ is NOT in the page it shows. Running the built binary *inside*
  the build container, on `--net host` with the session bus bind-mounted and `--userns=keep-id`, is the way to drive
  your own host over CDP.

### What is not here yet

Snooze (`list.snooze` is `false`: Plasma's server has none, and a timer of our own would hide a card its applet still
shows), inline reply (Plasma advertises the `inline-reply` capability but exposes no DBus method that carries the
typed text to it - `types.ts`'s `action(key, index, text)` takes the text and drops it), grouping keys, focus modes,
and the shade surface that would make any of this visible to a user. Each is its own item in
`maps/map-notifications.json`.
## The system row: battery, power profile, network, status icons (2026-12-30)

The desktop had no clock, battery, network or volume because `bridge.cpp` answered 17 methods and
`system.status`, `system.battery` and anything power-shaped were not among them (the baseline capture under
`~/.local/src/powos-desktop-work/baseline/`). Three of those are now answered, by **plain QtDBus** -
`Qt6::DBus` was already linked, so the host gained **no new build dependency**: NetworkManagerQt, BluezQt and
PulseAudioQt would each have pinned powos-shell to another slice of the image's Plasma ABI, the way
libtaskmanager already does, for state that is four property reads.

New files, both small and both only read state: `src/power.{h,cpp}` (`Power`: UPower + PowerProfiles) and
`src/status.{h,cpp}` (`SystemState`: the SystemStatus shape). `src/dbus.h` is the two calls they share.

**The page side is the phone's, unchanged.** `ui/statusicons.tsx` asks `system.status` once and then follows the
`system.status` event; `ui/charge.ts`, `ui/pet.tsx`, `ui/lock.tsx` and `ui/standby.tsx` take `Battery` as it is.
Nothing in `shell/ui` was forked or branched per host. The only contract addition is `power?:`
(`PowerProfiles` in types.ts) - the phone has no power profile, so it is optional and every caller checks.

### Rules these services follow, and why

- **Absent is a normal answer, never a rejection.** No UPower, no BlueZ, no power-profiles-daemon, no battery:
  every field answers its neutral value (`level: null`, `bluetooth: "off"`, `active: null`). A page on an older
  host that has none of this still boots - `system.status` simply rejects "unsupported" and `statusicons.tsx`
  falls back to ChromeState, which is what it already does on an older APK.
- **Never activate a service by reading it.** `dbus.h`'s `dbusUp()` checks the name is on the bus first. A
  property Get on a merely activatable name *starts* that daemon - GeoClue2 is the one that bites: reading
  "InUse" without this would launch the location stack on a machine that has never used it.
- **No polling.** Every source is watched (`PropertiesChanged`, BlueZ's `InterfacesAdded/Removed`) and coalesced:
  200 ms for the battery, 500 ms for the status row, whose single read walks every NetworkManager device and asks
  BlueZ for its whole object tree. An identical status is not re-sent - the `Theme` service's lesson (re-sending
  the same value put 66 errors a minute into the page's log).
- **A `HID++` battery is not the system battery.** This box reports `hidpp_battery_1` and `_3` (a mouse, a
  headset); UPower's composite `DisplayDevice` filters them out with `PowerSupply`, which is why the composite is
  read and not the device list.
- **Airplane mode is rfkill, not NetworkManager.** `WirelessEnabled` is only the Wi-Fi half; KDE's airplane
  toggle soft-blocks every radio, so `/sys/class/rfkill/*/soft` all set is the honest reading.
- **The network kind comes from the devices, not `PrimaryConnectionType`.** With a VPN up that property is the
  VPN's own type ("wireguard" on this box) and says nothing about what carries it. `SystemState::network()` walks
  the activated devices; `SystemState::vpn()` is a separate answer. Neither has a page-facing call yet - they are
  for `ChromeState` (the status strip's own item), ready to be called from C++.

### What was SEEN, and on what

Against the host built from this tree (`dev/build.sh`), on this box's real daemons, driven over CDP:

- `powos.system.status()` → `{bluetooth: "on", wifi: null, airplane: false, dnd: false, location: false,
  batterySaver: false, cells: [], ...}` - each field checked against `busctl` / `nmcli` / `rfkill`: the adapter is
  powered with nothing connected, `wlp8s0` is disconnected, nothing is soft-blocked.
- `powos.system.battery()` → `{level: null, charging: false}` (this tower's DisplayDevice: power supply no).
- `powos.power.profile()` → `{active: "performance", profiles: ["power-saver", "balanced", "performance"],
  degraded: null}`, matching `busctl get-property net.hadess.PowerProfiles ... ActiveProfile`.
- **The push works**: with a 2 s do-not-disturb inhibition held on the session's notification server, the page
  received two `system.status` events, `dnd: true` then `dnd: false`, 2 s apart (the inhibition is tied to the
  caller's connection, so it cannot be left on).
- **The shared row draws it**: `?mode=statusbar` with a hand-fed ChromeState renders `ui/statusicons.tsx` with the
  host's own Bluetooth mark, no gaps and no overflow dot
  (`~/.local/src/powos-desktop-work/shots/deskpower/02-statusbar-crop.png`). The ChromeState in that shot is a
  fake - the strip has no host state on this box yet, which is the status strip's item, not this one.
- `powos.power.setProfile("not-a-profile")` rejects with the daemon's own words, *Invalid profile
  'not-a-profile'*, so a tile can show the refusal instead of snapping back silently.

NOT seen, and said plainly: **`setProfile` has never completed a real switch here.** From the test host it timed
out after 2 s with "Did not receive a reply" - polkit, with no agent reachable. In the user's own session it may
well just work; it may equally need a polkit rule. Either way the page gets an error inside 2 s and the box's
profile was never changed. Also not seen: a charging laptop (watts → `speed`, `fullInMs`), a connected Bluetooth
device's battery, a hotspot, and airplane mode - all reasoned from the daemons' documented properties only.

### Traps met while doing it

- **`dev/offscreen.sh` cannot show a C++ change on this box.** The container's binary is built against Fedora's
  Qt and will not start here, so offscreen.sh falls back to `/usr/bin/powos-shell` and says so - the page then has
  none of your work in it. The way around it, which worked: run the binary **inside the dev container**, with
  `--network host` (so DevTools on 127.0.0.1 is reachable), the two bus sockets bind-mounted
  (`/run/dbus/system_bus_socket`, `/run/user/1000/bus`), `QT_QPA_PLATFORM=offscreen` and
  `QTWEBENGINE_DISABLE_SANDBOX=1`. Then `cdp-eval.py` drives the real thing.
- **`--userns=keep-id` is not optional for that.** As container uid 0 (rootless podman maps it to the host user)
  Qt's libdbus loses the system-bus handshake - `QDBusConnection::systemBus().isConnected()` is false with "Did
  not receive a reply", while `busctl` in the same container works, because sd-bus authenticates differently. Every
  read then answers its neutral value and the host looks *correct but empty*: `bluetooth: "off"` on a box whose
  adapter is powered. An hour went into believing that. With `--userns=keep-id` (container uid = host uid) it all
  connects.
- **Demarshalling BlueZ's `GetManagedObjects` by hand segfaults the process.** `a{oa{sa{sv}}}` walked with
  `beginMap()` / `beginMapEntry()` / `>>` crashed the shell on its first status read - and only once a real BlueZ
  was on the bus, so it never showed up in the uid-0 run above. Register the types
  (`qDBusRegisterMetaType<QMap<QDBusObjectPath, QMap<QString, QVariantMap>>>()`) and take a `QDBusReply` of them.
  Verified with a standalone probe (`~/.local/src/powos-desktop-work/tools/deskpower-probe/`, which builds
  `power.cpp` and `status.cpp` against the real buses and prints each step before it runs - the fastest way to find
  where a host call dies, since a crash inside QtWebEngine only gives you exit 139).
- **`QDBusConnection::connect` is not const**, so a service handle passed to a watch helper has to be a value or a
  non-const reference - the compile error is "passing 'const QDBusConnection' as 'this' argument".

## The three calls that threw or came back empty: agents.*, theme.*, the app menu's rows (2026-12-30)

The baseline's two unhandled rejections (`unsupported: theme.list`, `unsupported: agents.default`) and the Agents
widget's "No agent working" were all one thing: `bridge.cpp` answered 17 method names and the page's own components
were asking for more. This wave adds the host side only - `src/agents.{h,cpp}` (new), `Apps` and `Theme` in
`src/services.{h,cpp}`, and the dispatch lines. **No shared component changed**, which is the point: the phone's
`ui/agents.tsx`, `ui/editsheet.tsx` and `ui/apps.tsx` already draw all of this and were simply dark here.

### agents.*: powos-agentsd's spool, read in Qt

`src/agents.cpp` is the Qt port of `AgentsSpool.kt` (581 lines of Kotlin, ~360 of C++): the same three sources
(`state.json`, `messages.json`, `events/<agent>.json`, plus `mirror/<host>.json`), the same merge by agent id, the
same "a delta names only the rows whose JSON changed". The spool directory follows powos-agentsd's own
`spool_dir()` three-way choice (`POWOS_AGENTS_DIR`, `$XDG_RUNTIME_DIR/agents`, `$TMPDIR|/tmp/powos-agents-$USER`) -
pick anything else and the service watches an empty folder for ever.

- **Subscription is per page, and the subscriber is the `Bridge`.** `agents.snapshot(this)` adds it to a set and
  connects its `destroyed()`; with the set empty the `QFileSystemWatcher` paths are removed and nothing is read.
  That is the "0 frames at rest" rule applied to file watching: a desktop nobody is looking at costs nothing.
- SEEN, against the box's real `/run/user/1000/agents`: `agents.snapshot()` answered one live session
  (`devops / working / "show comms settings and list inboxes…"`) with the comms feed behind it.
- SEEN, against a fixture spool: the Agents widget's head line became **"1 working · 1 needs you"** with the ask row
  (`Wants to run a command … allow`) and the working helper under it, where the baseline had the idle line
  (`shots/deskhostwire/02-agents-widget-live.png`, `03-edit-theme-strip.png`).
- SEEN: changing ONE field of ONE row in `state.json` produced exactly `{"agents":[{…"step":"landing the commit"}]}` -
  no `full`, no other agent, no tasks.
- SEEN: `agents.events(<id>)` emitted `{eventsOf, events, convo}`, and `agents.answer("ask-…","deny","…")` wrote
  `{"answer":"deny","by":"user","reason":"…"}` into `<spool>/asks/` - the exact file `powos-agent-ask` waits on.
- **The widget can read "0 working" while an agent IS working, and that is not a host bug.** `fleet.ts`
  `projectOfDir` calls an agent whose `cwd` is a bare folder name ("deskhome") another project, and `workingNow()`
  shows PowOS's own unless "other projects" is on. The phone behaves identically. Check `agents.snapshot()` before
  believing the widget.
- `agents.default()` answers "PowOS AI" when `powos` is on PATH, which on a PowOS box it is (`/usr/bin/powos`) -
  the same answer `Agents.kt` gives inside the PowOS session. `newWidget`/`newApp` then start a turn of the
  manager's own chat (`Ai::send`), so edit mode's two chips do something instead of rejecting.
- `agents.takeOpen()` answers false on purpose: the agents' notification here is Plasma's, not this shell's, so
  nothing of ours was ever tapped to open.

### theme.*: Plasma's colours are a theme, and this box has no Omarchy

`Theme::get()` returned null on every PC in the fleet, because it only ever read
`~/.local/state/omarchy/current/theme/colors.toml` and **no PowOS desktop has Omarchy installed**. Null meant
`ui/theme.ts` returned at line 11, so `html[data-light]` was never set at all - the switch every light/dark and
frost rule in the tree reads - and the page kept theme.css's kanagawa `#1f1f28` over a BreezeDark desktop.

The fallback is KDE's own: `kdeglobals` holds the **applied** scheme's `[Colors:*]` groups, so that is the colours
in use with no guessing, mapped into the same `ThemeColors` shape Omarchy's toml is mapped to. `theme.list()` then
enumerates `share/color-schemes/*.colors` into `ThemeChoice`, and `theme.pick()` runs `plasma-apply-colorscheme`,
which recolours *the whole desktop*, not just this shell - one theme, as on the phone.

- SEEN: `theme.get()` → `{name: "BreezeDark", light: false, css: {background: "#202326", accent: "#3daee9", …}}`;
  the page's `html[data-light]` is `"false"` and `--color-background` is `#202326` where it used to be `#1f1f28`.
- SEEN: edit mode's **theme** button is no longer a dead click - 8 swatches in their own colours with
  `.swatch.on` on *breeze dark* (`shots/deskhostwire/03-edit-theme-strip.png`), and `window.__powosBoot.errors` is
  now `[]` where the baseline had two unhandled rejections.
- SEEN: writing another scheme's `[Colors:*]` into the instance's own `kdeglobals` recoloured the live page -
  `data-light` flipped to `"true"`, `--color-background` to `#eff0f1`, the whole shell in light mode
  (`shots/deskhostwire/04-theme-light-live-recolour.png`). The watcher follows `kdeglobals` exactly as it follows
  `omarchy-theme-set`.
- **Name the scheme by its FILE, not its `ColorScheme` key.** `Vapor.colors` says `ColorScheme=Breeze Dark` and
  `VGUI.colors` says `BreezeDark`; a name that `plasma-apply-colorscheme` cannot take is not a name.
- **Match the applied scheme on more than one colour.** This box's `kdeglobals` has only `ColorSchemeHash` (a
  look-and-feel package set it), so the name comes from matching colours - and BreezeClassic and BreezeLight share
  their window AND selection colours. Matching those two framed the wrong swatch; the fingerprint is six keys.
- NOT run, on purpose: `theme.pick()` itself. It exists at `/usr/bin/plasma-apply-colorscheme`, but running it
  would recolour the user's live desktop, and this wave's instance is not theirs to spend.

### The app menu's rows

- `apps.list()` now carries **`categories`** (the `.desktop` Categories line) - SEEN:
  `"Qt;KDE;Utility;Archiving;Compression;X-KDE-Utilities-File"` on Ark, so `library.tsx categoryOf` has real data
  instead of guessing folders from app names - and **`system: true`** for everything that is not a Flatpak, which is
  the field `apps.tsx menuItems` already uses to decide whether "uninstall" may be offered.
- `apps.shortcuts` / `startShortcut` are the `.desktop` **Actions**. SEEN: Spectacle's nine ("Capture Entire
  Desktop", "Start/Stop Region Recording", …) and Bazaar's "New Window". **KSycoca's copy of an app carries no
  Actions**: `KService::serviceByDesktopName(...)->actions()` is empty however many the file declares, and the file
  has to be read again (`new KService(entryPath)`) - that cost a build cycle and an empty list that looked like a
  bug in the page.
- `apps.running()` folds the window list into `{appKey: "running"}` and is re-emitted as `"apps.running"` on every
  `Windows::changed`, so the run marks under the icons and the app menu's close/minimise/window rows light up with
  no page change at all. NOT SEEN working with real windows: the only instance this box can run the new binary in is
  a container with no Wayland window-management socket, so `windows.list()` is empty there and `apps.running()`
  correctly answered `{}`. The fold itself is three lines over `Windows::list()`.
- `apps.info` opens Plasma Discover and `apps.uninstall` runs `flatpak uninstall --user` for a `.desktop` under a
  Flatpak exports dir. **Both answer false on this box rather than pretending**: there is no `plasma-discover` on a
  bootc image (SEEN: `apps.info("l:org.kde.konsole")` → `false`), and an app from the image cannot be removed one by
  one. That is the honest scope the map asked for, not a stub.

### Seeing a C++ change on this box at all

`dev/build.sh` builds against the container's Qt 6.12 and this box has an older one, so `dev/offscreen.sh` falls
back to `/usr/bin/powos-shell` and says so - **your C++ is then not in the page you are looking at**, and every
probe you run is of the installed host. The way round it, used for everything marked SEEN above: let
`offscreen.sh` do its compile step and make its scratch profile, kill it, then run YOUR binary inside
`localhost/powos-shell-build:f45` with `--net=host` and that same scratch dir, DevTools on your own port
(`-v <worktree>:<worktree>:ro -v <build out>:<build out>:ro -v $T:$T`, plus `/usr/share/icons`,
`/usr/share/applications`, `/usr/share/color-schemes` and the spool, `HOME=$T`, `XDG_CONFIG_HOME=$T/config`,
`QTWEBENGINE_CHROMIUM_FLAGS="--disable-gpu --no-sandbox"`). Two things to know about it: the container's
`XDG_CONFIG_HOME` is a scratch dir, so **copy the box's `kdeglobals` into it** or `theme.get()` honestly answers
null; and `plasma-discover`, `plasma-apply-colorscheme` and the Wayland window list are not in there, so those
calls answer false in the container and only there.

Two traps in the drivers themselves:

- **`window.powos` does not exist in the page** - only a host sets it, and `bridge.ts` keeps it module-local - so
  probing a host call from `cdp-eval.py` means wrapping `window.__powosHost.resolve/reject` and calling
  `window.PowosHost.call(id, method, argsJson)` yourself. Re-install the wrapper before EVERY eval: `bridge.ts`
  reassigns those handlers, and a stale wrapper makes every call hang for ever with no error.
- **`cdp-eval.py --shot` used to die with `KeyError: 'result'`** when `Page.captureScreenshot`'s
  `captureBeyondViewport` failed (seen over an open edit-mode popover). It now reports the CDP error and retries
  the plain capture, which works - so a failed shot says why instead of printing a traceback over a perfectly
  capturable page.
## Windows and virtual desktops: what the host answers now (2026-12-30)

`windows.*` and `desktops.*` are the host's half of "home's pages ARE workspaces". This wave made them true on a PC;
the dock, the switcher and the page adoption that CONSUME them are separate work (`shell/ui/`).

### `desktops.*` had never read anything, on any box

`Desktops::fetch()` and `current()` asked KWin over `property("desktops")`. `Desktops` is a `QObject`, so inside its
own methods that name binds to **`QObject::property()`** - the member hides the file-local D-Bus helper, and Qt
answers an invalid `QVariant` for a name it does not know. No bus traffic at all: `dbus-monitor` on the session bus
shows not one `Properties.Get` while `desktops.list` is being dispatched. Every list was empty, every current was
`""`, and `ensure(count)` therefore read "KWin has 0 desktops" and created `Page 1` at position 0 - once per shell
start, pushing the user's own desktops to the end of the list. That is where this box's **25 virtual desktops, 23 of
them named "Page 1"**, came from (`busctl --user get-property org.kde.KWin /VirtualDesktopManager
org.kde.KWin.VirtualDesktopManager desktops`). The helper is now `kwinProperty()`; a free function a `QObject` method
calls unqualified must never share a name with a `QObject` member.

Two more things that look like that bug and are not:
- KWin's **introspection lies about the type**: the XML says `a(iss)` and the wire carries `a(uss)` (checked with
  `busctl` on this box and on a nested KWin). Read it as `uint`, as the struct has it. Reading `int` to match the
  introspection gives an empty list back, which is the same symptom with a different cause.
- An **offscreen** instance (`dev/offscreen.sh`) has no Wayland connection, so `TasksModel` is empty and
  `windows.list` is `[]` there however well it works. A window list can only be seen against a real compositor.

### The gate is now on WRITES, not on the whole area

`POWOS_DESKTOP_MODE` rejected every `desktops.*` call. Reading KWin's desktops harms nobody and is how home shows
which page a window is on and follows the user's own desktop switches, so `desktops.list` and the `desktops.current` /
`desktops.changed` events answer on any KWin session. Changing them stays desktop mode's: `setCurrent` rejects with
`unsupported: desktops.setCurrent (desktop mode off)` and `ensure` grows nothing, it just reports KWin's list - which
keeps `followDesktops()` started (it treats a rejected `ensure` as "no desktops here" and gives up entirely). Desktop
mode is `POWOS_DESKTOP_MODE=1` **or** `~/.config/powos/desktop-mode`, the file `powos-desktop-shell desktop on|off`
already writes, read per call - so flipping the switch reaches a shell the session started with `0`.

`ensure()` never removes a desktop now, at any count: a desktop the user made, or one holding a window, is not the
page count's to delete. It also never creates from an empty read - KWin always has at least one desktop, so an empty
list means KWin did not answer, and creating against that is the "Page 1" bug above.

### `DesktopWindow` carries its screen and its page

`windows.list` adds `screen` (the `QScreen` name, matched from `ScreenGeometry` - exact rect first, then the screen
holding its centre, because a fractional scale leaves the two a pixel apart), `desktop` (the index of its virtual
desktop = its home page, `-1` for on-all-desktops or unknown) and `onAllDesktops`. A surface knows its own screen from
`index.html?screen=<name>`, so a panel filters its screen's windows with no new call. Windows that set `SkipTaskbar`
are left out - that flag is the window asking not to be in a task bar. `windows.move(id, index)` sends a window to
another page over `requestVirtualDesktops`. The desktop index map is read once per `list()`, not once per window.

### Seeing any of this work

An offscreen instance cannot (no Wayland, no windows). `dev/nested.sh`'s bench can, with two fixes it still needs:
its X11 backend is dead - `kwin_wayland --x11-display` needs **DRI3 1.2+**, which Xvfb has never had, and it exits 1
with an empty log - and `--virtual` wants a render node, so the container needs `--device /dev/dri`. What worked:

```sh
podman build --target bench -t localhost/powos-shell-bench:f45 sources/powos-shell/dev
podman run -d --init --name bench --security-opt label=disable --device /dev/dri -v "$PWD":/src:ro \
    localhost/powos-shell-bench:f45 sleep infinity
# in it: dbus-daemon --session --fork --print-address=1 > /tmp/dbus.env, then
#   kwin_wayland --virtual --width 1280 --height 800 --socket wayland-powos
#   cmake -S /src/sources/powos-shell -B /build -G Ninja -DCMAKE_INSTALL_PREFIX=/usr -DPOWOS_SHELL_WEB=/src/shell
#   QT_QPA_PLATFORM=wayland QTWEBENGINE_DISABLE_SANDBOX=1 POWOS_DESKTOP_MODE=1 powos-shell home
```

That is a real KWin with its own D-Bus and real windows (`konsole`, `kwrite`), so `ensure`, `setCurrent` and `move`
can be run destructively without touching the user's session - which matters, because in desktop mode a `mode=desktop`
page SWITCHES THE USER'S VIRTUAL DESKTOP the moment it loads (`followDesktops` sends `setCurrent` for home's page).
`dev/offscreen.sh` now keeps a `POWOS_DESKTOP_MODE=0` from the environment for exactly that reason.

Seen there, with this build: `desktops.list` → `[{index:0,name:"Desktop 1",current:true}]`; `ensure(4)` → 4 desktops
(`Desktop 1`, `Page 2..4`), then `ensure(1)` → still those 4; `setCurrent(2)` → KWin's current is `Page 3`;
`windows.list` → both windows with `screen:"Virtual-0"`, `desktop:0`; `move(konsole, 3)` → `konsole@3`, `move(…, 99)`
→ false; `minimize` then `activate` on a window parked on page 3 brought KWin to `Page 4` with it; one coalesced
`desktops.changed` per change, and `desktops.current` when the desktop was switched from outside. Not seen, only
reasoned about: the two-screen case (`screen` was matched against one virtual output), and Android stand-in windows.

## PowOS's own status strip on the desktop: the page side (2026-12-30)

The user's direction is "the web version only, including the top status bar, title bars and window controls".
`shell/ui/chrome.tsx` has drawn that bar for Android since the beginning; on the PC it had never been mounted, so
Plasma's panel was the only clock on the machine. This round makes **the same component** right for a desktop
surface and proves it offscreen. The surface itself - a `status` role, a top layer, the exclusive zone that keeps
maximised windows below it - is still the host's to build; nothing here needs it to be written first.

**No desktop copy of anything.** The strip the desktop draws is `StatusBar` from `ui/chrome.tsx`, with the phone's
`ui/statusicons.tsx` drawing the icon cluster and the phone's `FpsMeter`, `RecordingRing` and `LiveIsland` still in
it. Everything added is either layout (`.status-chrome.desk` in `ui/chrome.css`) or wiring (host calls the phone's
host makes for it). The one piece of new UI is the focused window's caption and its controls - a PC has windows and a
phone does not, which is the only kind of desktop-only concept this area is allowed.

### What the page now does on `powos.host === "powos"`

- **The strip reads the desktop itself.** `bridge.cpp` serves no `chrome.*` at all, so there is no ChromeState to
  push: `useDeskChrome` fills the same ChromeState fields from `system.battery` + `battery.changed` and
  `notifications.list` + `notifications.changed`, and `ui/statusicons.tsx` keeps reading `system.status` as it does
  on the phone. **A desktop status bar therefore needs no `chrome.*` API - only a surface.** That is the cheapest
  path to the strip being real, and it is why the `chrome.*` dispatch item is not a blocker for it.
- **Every source is feature-detected and every failure is silent.** On the installed host (which predates
  `system.status`, `system.battery` and `notifications.list`) the strip still draws: the clock, the date, and the
  phone's own "Controls" fallback where the icons would be. No rejection reaches the host's error log.
- **The date sits beside the clock.** A phone has the date on its lock screen and in its shade; a monitor has
  neither, so the desktop strip carries `Wed, Dec 30` after the time (page-side, no host call).
- **The focused window is in the middle of the strip**: `windows.list` + `windows.changed`, the window's icon and
  title (a click raises it), then minimise and close over the same `windows.*` calls `ui/panel.tsx`'s taskbar makes.
- **Full screen / maximise is deliberately absent.** No host serves `windows.maximize` and `DesktopWindow` carries
  no `maximized` flag, so the button is not drawn - the baseline's complaint about dead clicks is the reason.
  `ControlButtons` takes the names it should draw, so the day the host answers it, it is a one-word change.
- **The count of what is waiting** appears beside the clock where the host counts notifications but sends no per-app
  icons (Plasma owns the list; `system.status.notifications` is `[]` on this host). Host-agnostic, not desktop-only.

### Layout: what a desktop surface changes, and what it does not

`.status-chrome.desk` (`ui/chrome.css`) is the whole of it: a **32 px** strip, **13 px** type, 12 px side margins
instead of the phone's 8 (a monitor has no cutout to clear but a pointer wants the edge), hover and `:focus-visible`
states - which the phone's bar deliberately strips, because a finger has neither - and the caption's ellipsis.

Two things differ because of what the surface *is*, not because it is a desktop:

- **It paints its own ground.** Android blurs behind the bar; a LayerShellQt surface has nothing blurred behind it
  yet, so the strip carries the frost small chrome already uses over arbitrary app content (`.chrome-surface`'s
  `--frost-fill`, ~82% of the theme's glass tone) plus `--lift-edge`. Over a white document it stays legible. When
  the host sets a blur region on the surface, drop the fill and this is the phone's bar exactly.
- **Its height is capped** (`max-height`), so the page is right whether the surface is 32 px or - as when it is
  checked offscreen in a full-screen window - 1440.

`shell/chrome.tsx` (the small entry) no longer dies on a host without `chrome.*`: `chrome.state` is allowed to
reject, the mode's own empty state is drawn instead, and `chrome.regions` / `chrome.ready` are only called on a host
that answered. **Before this the page's first `await` rejected and the surface was blank** - which is what any host
would have got the first time it pointed a surface at `index.html?mode=statusbar`.

### What I SAW, and what I did not

Seen, in an offscreen `powos-shell` (`dev/offscreen.sh 9422`, role `home`, the view navigated to
`index.html?mode=statusbar`), at **2560x1440 and at this box's real 5120x1440**, shots in
`~/.local/src/powos-desktop-work/shots/status-chrome/`:

- the page boots at `?mode=statusbar` on the desktop host and draws a **32 px** strip across the whole width;
- the clock, the date, the notification count, the focused window's icon + title + minimise/close, and the full
  stock icon cluster (Wi-Fi bars, Bluetooth with a headset's battery, DND, alarm, cast, location, battery in its
  saver amber with the charging bolt) - all drawn by the shared components;
- with the host answering none of `system.status` / `system.battery` / `notifications.list`, the strip still draws
  (clock + date + the "Controls" fallback) and logs no uncaught rejection.

**Not seen, and why.** The *data* in those shots was replayed into the live page as host events
(`~/.local/src/powos-desktop-work/tools/status-chrome-fake-host.js`: the exact shapes `status.cpp`, `power.cpp`,
`windows`/`notifications.cpp` emit). The only runnable binary on this box is the installed
`/usr/bin/powos-shell`, which predates those services, and a `dev/build.sh` binary does not start here (built
against the container's newer Qt). So the *components* and the *wiring* are proven; the C++ answering them is
proven in the sections above, not here. Also not seen: the strip over a real window (no layer surface exists yet),
a click on the clock or the control cluster doing anything (see below), and the browser gate's chrome scenes - the
gate's container host (`pow58`) was not answering.

### What the host must create for this to be a real surface

1. A **`status` role**: one top-layer LayerShellQt surface per screen, anchored top/left/right, 32 px tall at the
   screen's scale, loading `index.html?mode=statusbar`, with an exclusive zone of its own height so maximised
   windows stop below it, and `keyboard-interactivity: none`.
2. A **blur region** on that surface (`KWindowEffects::enableBlurBehind` / the layer-shell blur protocol). Then the
   strip's own fill can go and it is the phone's bar exactly.
3. A **route for the strip's taps**. `data-action="notifications"` and `data-action="controls"` are on the clock
   and the icon cluster; on the desktop they reach `chrome.action`, which no host answers. The shade and the
   control center live in the *home* surface, so the host has to carry the action across: either serve `chrome.*`
   and emit an event into the home view, or re-use the `org.powos.Shell /Launcher` pattern with a `/Shade` object.
   Until then those two taps only warn in the log - they are not wired to anything that could mislead.
4. `windows.maximize(id)` + `maximized` on `DesktopWindow`, which lights up the strip's third control.
5. Nothing else. No `chrome.state`, no `chrome.regions`: a layer surface's input region is its own window, and the
   page's state is its own.
## A PowOS app gets a window, not the whole screen (2026-12-30)

The baseline (`~/.local/src/powos-desktop-work/baseline/README.md` #12) had `p:local.lights` take all 2560x1440 for a
phone-shaped column with ~1250 px of blur under it, with home blanked behind it. On the desktop a PowOS app now opens
as a **window**: a frame of its own size, dragged by its bar, resized by its grip, full screen and back, folded to its
bar, closed - and home stays where it is behind it.

### The frame reuses the chrome; it does not re-implement a window

`ui/appwindow.tsx` (desktop only) is the frame, and everything inside it is already-shared code:

- the title bar is `ui/chrome.tsx`'s **`WindowBar`** - THE bar Android's `FrameChrome` draws over a web window - fed
  the same `ChromeState` (`kind:"window"`, title, icon, maximised) and answering its same three actions. Its
  "maximise" mark becomes "restore" by itself because that logic already lives in the component;
- the corner is its **`WindowGrip`**;
- the page inside is `ui/appscreen.tsx`'s own surface, unchanged: the same module, props, hot reload, SpacetimeDB
  connection and open/close motion. `appscreen.tsx` gained ~10 lines (which style object, which classes, and the
  frame round it when `mode=desktop`), nothing else;
- the work area and the "a third of the bar stays in reach" rule come from `ui/webwindows.tsx` (`maxArea()`, its DB1
  clamp), so a maximised app stops at the side dock and the pill exactly where a phone window does.

**`ui/webwindows.tsx` itself could not be the frame**, and that is not a style call: it manages NATIVE windows - the
app's pixels are the host's buffers in a layer *under* home's surface, its body is deliberately a transparent hole,
and its whole model arrives over `webwindows.list` and the geometry channel (`apps/port.ts`), none of which
powos-shell has. A PowOS app's page is DOM in this very page. What was reusable from it - the chrome and the geometry
rules - is reused.

### Three traps, all of them seen

1. **`document.documentElement.dataset.mode` is "home" at module time.** `app.tsx` sets `data-mode` in its own body,
   but it imports `ui/home.tsx` (and so `appscreen.tsx`, and so anything they import) at the top of the file - module
   bodies run first. A module-level `dataset.mode === "desktop"` is therefore false on the desktop too; the first run
   of this frame rendered nothing and the page looked unchanged. Read `new URLSearchParams(location.search)` instead,
   as `app.tsx`, `chrome.tsx` and `ui/glass.ts` do. Anything read during render (`ui/grid.tsx`, `ui/agents.tsx`) is
   fine with `dataset.mode`.
2. **`.sheet` is "hide home behind me".** `shell.css`'s `html:has(.sheet:not(.pop))` steps the stage, bar and dock out
   under a page-sized sheet, which is right for a phone's full-screen app page and wrong for a window. The shell
   already has the word for this: `.pop` - "a small popover leaves home in place and blurs what is under it itself"
   (`theme.css`). The windowed app page carries `app-screen tile sheet pop`, so every frost rule still applies and
   home stays. No new material was invented.
3. **A `.window-chrome` paints nothing by itself.** `chrome.css` has `html:root .window-chrome { background: none }`;
   the strip's glass is the inset `.window-glass` element, inset 8 px because in the native hosts that is the drop
   shadow's room. Hiding it (my first pass) left the caption floating over whatever was behind the window - the home
   widget behind it read straight through. The frame pulls that same element to `inset: 0` with the frame's top
   corners instead.

### What I SAW, on the offscreen instance (port 9426, this worktree, `/usr/bin/powos-shell`)

Shots in `~/.local/src/powos-desktop-work/shots/app-windows/`. Driven with real pointer events
(`Input.dispatchMouseEvent` through `tools/cdp-drive.py`, which now takes `{"drag":[x0,y0,x1,y1]}` and
`{"mouse":"down|move|up"}` steps), not synthesised DOM events - so the input path is proven, not just the handler.

| | seen |
|---|---|
| opens windowed, 2560x1440 | 1280x900 at (686, 235) - centred in the work area, clear of the 92 px dock rail (`after-01`) |
| opens windowed, 5120x1440 | the same 1280x900, at (1966, 235) - a window on an ultrawide, not a 5 Mpx takeover (`after-06`) |
| dragged by its bar | +600,+450 exactly, home untouched behind it (`after-02`) |
| resized by its grip | 1280x900 → 661x471, floor 420x280 (`after-03`) |
| full screen | (92, 0) 2468x1370 - stops at the dock rail and above the pill; the bar's button became "Restore" (`after-04`) |
| folded (minimise) | the bar alone, 661x34, page kept mounted; a second press restored it exactly (`after-05`) |
| remembered | closed and reopened at 661x471 (500, 160); `store.set("app-windows")` wrote `{"local.lights":{...}}` |

Not seen, only reasoned about: more than one app window at once (`appView` holds one app, so there is nothing to
stack yet), and the backdrop-filter cost of `.pop` at window size on the real GPU - the capture ran `--disable-gpu`.

### What the host still needs for a REAL window

This frame is still inside home's layer surface, which KWin keeps under every real window (`LayerBottom`,
`src/home.cpp`), so an app window cannot be raised over a Konsole, is not in Alt-Tab and is not in any task list.
Nothing the page can do changes that. What would:

- an **`app` role** in `src/main.cpp`: a plain top-level `QWebEngineView` (NOT a LayerShellQt window - it must be
  created after the layer-shell env HACK at `main.cpp:38-52` is unset) loading `index.html?mode=app&app=<id>`, with
  `shell/app.tsx` rendering `AppScreen` alone;
- **`apps.openWindow(id)`** on the bridge, which the desktop's `launch()` would route `p:<id>` to instead of
  `appView`;
- then `ui/appwindow.tsx` stops drawing the frame for that app and `WindowBar` moves onto the toplevel, where its
  three actions become real window operations. The frame's geometry (`{x, y, w, h}` per app in the shell's store) is
  already in the shape such a window would open at.

Until then "raise over windows" means: above home's own grid, dock and pill (z 15), which it is.
## The shade and the toasts on a desktop screen: the page side (2026-12-30)

The data arrived with `src/notifications.cpp` (above); this is the surface that shows it. **No component was
written.** `shell/ui/shade.tsx` and `ui/notifications.tsx` are the phone's, and a desktop now gets the same
`NotificationPanel`, the same `Card` / `Stack` / `grouped()`, the same actions, reply, snooze menu and clear-all.
What changed is the layout they are given and the input they answer to:

- **One narrow column in a corner, never the phone's sheet blown up.** `align.ts wideShade` is `innerWidth >= 700`,
  so every desktop took the *unfolded* two-column layout: on this box's 2560 px screen the notifications were a
  992 px-wide list of stretched cards and the control center's four tiles sat alone in the 1550 px beside them
  (`shots/notif-ui/before-01-shade-2560.png`). `NotificationPanel` now takes `two = wideShade && !deskShade`, so the
  desktop renders the **folded** layout - the control center's card over the notification list, one column - and
  `notifications.css`'s `.desk` rules put it at `right: var(--edge)`, `width: min(420px, …)`, from the top inset to
  the foot. The phone's folded panel was designed for exactly that shape; nothing had to be redrawn. SEEN: the panel
  is 420 px wide at both 2560x1440 and 5120x1440, anchored to the right edge (`after-01`, `after-06-*-5120.png`).
- **`deskShade` is `powos.host === "powos"`, not a width.** A width test is what produced the stretched layout in the
  first place, and the host is what actually differs: a mouse, a keyboard, windows, no thumb.
- **Toasts.** `shade.tsx`'s `Peek` is unchanged as a card; what is new is `Peeks`, the fixed container it now sits
  in, so more than one can stack (`MAX_PEEKS` is 1 on the phone - SystemUI shows one - and 3 on a desktop, with what
  falls off counted on a `+N more` line that opens the shade). `.peek` itself is no longer `position: fixed`: the
  container carries the geometry, which is also what `shade.peekHeight` now measures, so the phone's banner lands at
  exactly the same place (SEEN: with `.desk` removed, the container is `x 16, y 6, w 1048` on a 1080 px screen - the
  old `.peek` box to the pixel). A pointer resting on a toast holds it (SEEN: alive after 7.5 s with a `pointerenter`
  on it, gone 6 s after `pointerleave`); drag, tap-to-open and drag-down-to-expand are the phone's own code.
- **Mouse and keyboard.** `ui/notifkeys.ts` (new, ~80 lines, desktop only) gives the panel a roving tabindex:
  ArrowUp/Down/Home/End walk the cards, Enter opens, Delete dismisses, Escape shuts. It adds nothing to the cards but
  a `tabindex` - the one thing it needed from the shared component is `data-key` on the tile. A hover (or focus) x
  dismisses with the mouse, since a mouse has no "slide the card away"; right-click opens the snooze choices **when
  the host offers snooze** - Plasma's server has none (`list.snooze` false), so today it only swallows QtWebEngine's
  own menu, and the day the host grows a snooze timer the menu appears with no page change.
- **Nothing shows at all without the service.** `notifSupported` goes true the first time `notifications.list()`
  resolves or a `notifications.changed` arrives; `DeskShade` renders `null` until then. SEEN on an offscreen
  `/usr/bin/powos-shell` (which predates `notifications.cpp`): no panel in the DOM, no empty glass over the wallpaper.
- **Every `shade.*` call is now guarded** (`shadeCall`). `shade.closed/expand/peekHeight` were called with no
  `.catch` and this host serves none of them, so merely rendering the shade here threw unhandled rejections into the
  host's error log on every banner and every close. On a host without a shade window, a banner's "expand" opens the
  panel in the page instead (`notif.value = true`).

### What is still missing, and whose it is

- **There is no shade surface in `powos-shell` yet** (no `shade` role in `src/main.cpp`), so the page's own
  `?mode=shade` has nothing to run in, and `DeskShade` - the same two components with no `.home` wrapper - is
  exported for `ui/desktop.tsx` to mount in one line. That is a mount on the *bottom* layer: good enough to see your
  notifications over the wallpaper, not good enough for a toast over a full-screen window. The real answer is the
  overlay-layer shade role (`maps/map-notifications.json` item 0).
- **Nothing opens the shade yet on a desktop.** It needs the bell in `ui/panel.tsx`, a KGlobalAccel shortcut or a
  D-Bus verb (item 5). `notif.value = true` is all any of them has to do.
- **No blur behind it.** The column leans on the shared glass machinery (`ui/glass.ts SURFACES` already lists
  `.notif-panel`, and the desktop home page reports its surfaces to KWin over `b.r`), so on the home surface the
  panel frosts itself; a shade surface of its own will need `KWindowEffects::enableBlurBehind` the way `home.cpp`
  does it (item 16). The page deliberately adds **no** `backdrop-filter` of its own - `shade-design-check.js` SD1.
- **`shade.peek` carries no urgency or timeout.** A critical notification should never expire and a server-supplied
  timeout should win; the page can only tell an alarm or a call from its `category` today.

## The panel is a taskbar: the phone's dock, this screen's windows, a clock and the status cluster (2026-12-30)

`index.html?mode=panel` (one layer surface per screen, `src/panel.cpp`) was a launcher button, a hand-rolled strip
of `AppCell`s and a window list. It is now a desktop bar:

```
[launcher] [the phone's Dock] [this screen's windows] [now playing · notifications · system icons · battery · volume · clock]
```

**Nothing in it is a desktop copy of a phone component.** The pins are `ui/home.tsx`'s exported `<Dock/>` - the same
component `ui/desktop.tsx` mounts - with `<AppMenu/>` beside it, so drag-to-reorder, drop-to-pin, the recent apps,
the running/minimised marks and the long-press menu are the dock's own and arrive here the day
`windows`/`apps.running` reach the page (the dock-data item). The cluster is `ui/statusicons.tsx`'s `SystemIcons` /
`NotificationIcons` over `system.status`, `ui/chrome.tsx`'s `Mark` for the charging bolt, `ui/control.tsx`'s `Tile`
and `Slider` over the same `quick` signal Quick Tools composes, `ui/notifications.tsx`'s `Card` and `ui/media.tsx`'s
`MediaCard`. The whole cluster is wrapped in `.status-chrome`, so `ui/chrome.css` - loaded by `ui/panel.tsx` the way
`ui/desktop.tsx` loads its own - draws it here exactly as it draws the phone's status bar.

The one new component is `ui/panelcal.tsx`, a month calendar: the phone's shell has no calendar anywhere, so there
was nothing to reuse. It takes no panel state, so home or a widget can render it as it is.

`ui/panelstatus.tsx` owns the cluster and the panes. Every piece probes its own host call once and renders **nothing**
until it answers: on a host with no notifications there is no bell, not a dead button showing 0. The panes (calendar,
control, notifications, now playing, launcher) all open in the room the launcher already used - `panel.height` grows
the surface before the pane draws and a `ResizeObserver` hands back what the pane does not use, so three
notifications get a 300 px surface, not 620.

### Two CSS traps that make a shared component vanish or shrink in a bar

Both were **seen** on the offscreen panel, and both are about a component written for a phone's full-width strip
being asked to size itself by its contents:

- **`container-type: inline-size` zeroes a component's intrinsic width.** `shell.css` makes `.dock-pages` a size
  container so the recent apps can be six to the dock's width (`100cqw`). A size container contributes nothing to
  its own intrinsic width, so inside a bar - where the dock is sized by its contents, not by the screen - the whole
  dock measured **0 px wide** and the bar showed no pins at all. `.panel-dock .dock-pages { container-type: normal }`,
  with a fixed slot per cell, is the fix. `width: max-content` is not: with the container still in place it also
  resolves to 0.
- **`margin-inline: auto` means "do not stretch".** `.drawer` is capped at 600 px and centred that way. In the
  panel's pane that made the whole drawer **255 px wide** - two columns of apps in a 720 px panel. `width: 100%;
  max-width: none; margin-inline: 0` under `html[data-mode="panel"]` gives it the pane, and the drawer's own
  `repeat(auto-fill, …)` grid then lays out eight columns by itself. A flex item also needs `min-height: 0` in the
  room, or the drawer's 2449 px of apps grow the pane out of the top of the surface instead of scrolling.

### Per-screen windows

`DesktopWindow.screen` (landed with the windows/desktops work) against the surface's own `index.html?screen=` name:
each bar lists its own screen's windows, and a bar whose host names neither lists everything, which is what a single
monitor wants. **Seen**: six windows injected through the host's own event path, one of them on `DP-4`, five buttons
on the `render` bar.

### How this was looked at, and what is NOT proven

`sources/powos-shell/dev/offscreen.sh 9421 <worktree> panel` renders the panel role offscreen on the installed
binary - the role needs no change for that (`panel.cpp`'s `applyLayer` was already safe here). Shots, before and
after, at 2560x1440 and at the user's 5120x1440:
`~/.local/src/powos-desktop-work/shots/panel-taskbar/`.

What the pictures show was driven through `window.__powosHost.emit`, the same path `bridge.cpp` uses, with the probe
calls patched to resolve (`shots/panel-taskbar/drive/services.js`): the C++ services for `system.status`,
`system.battery`, `notifications.list`, `qs.state` and `media.state` landed on main the same day, but the **installed**
`/usr/bin/powos-shell` is older, and a binary built in the dev container will not start on this box (Qt ABI). So:
**seen** - the bar's layout, the dock in it, the per-screen filter, every pane opening and sizing itself, the cluster
drawing real `SystemStatus`/`Battery`/`QuickState`/`MediaState`/`NotificationList` shapes. **Reasoned only** - that
the same shapes arrive from the new host binary without a page change (they are the same events and the same types),
and the bar on real hardware with three monitors, where only a running `powos-desktop-shell taskbar on` can show it.

The desktop's **status strip** (`shell/chrome.tsx`, `.status-chrome.desk`) and this **panel cluster** are not the
same surface and must not become two answers to one question: the strip is a window's own chrome (caption, minimise,
close) at the top of a focused window; the bar's cluster is the screen's. Both are `ui/statusicons.tsx` underneath -
keep it that way.
## PowOS AI on the desktop: the phone's page, given room (2026-12-30)

The complaint it answers: PowOS AI's page was "a 720 px phone column in the middle of a 2560 px screen", the pill
sat under the wrong column, and the agents' rows read `2.` where they meant `2/6`. None of that was a missing
feature - since `f2a73d26` the desktop mounts `ui/home.tsx`'s `PowAiPage`, the phone's own, whole. It was all
width.

So the work is layout and one breakpoint, not a desktop edition of anything. There is no new chat, no new agents
list, no new board: `ui/aidesk.css` says how wide the phone's own panes are here, and `powai.tsx` gains a third
column for a thing the phone has no screen for.

### `ui/aidesk.css` - the AI surface's own stylesheet

`ui/powai.tsx` appends it (via `ui/aidesk.ts`, as `ui/desktop.tsx` appends `ui/desktop.css`) rather than
`index.html` listing it, so it follows the page wherever it is mounted - the phone's, the desktop's, the launcher's
AI panel. Everything in it is scoped to `html[data-mode="desktop"]` except one rule (below).

Three tokens carry the whole layout:

| token | what it is |
|---|---|
| `--ai-chat-w` | `clamp(480px, 32vw, 840px)` - the conversation's column. 840 px of 14 px text is ~90 characters. |
| `--ai-pane-w` | `clamp(520px, 42vw, 1180px)` - a pane of lists (the status column, the work board). |
| `--ai-pane-read` | `960px` - how wide a **row inside** such a pane may get. Past it a row is a title at one edge and its count a metre away, which is what the baseline's agent rows and library cards looked like. |

The panel is centred, and `--ai-row-w` (the sum, one or two list panes wide) is published on `html` so the one
shared bar can find the chat's column **in CSS alone**: `.home > .bar` is a sibling of `.ai-screen`, nothing
measures it, and `ui/desktop.css` centres it on home's own 1040 px column - which on the AI page put the pill under
the *status* column. The bar's `margin-right` is `max(gutter + 12px, half the slack + gutter + 12px)`: exact when
the panel fits with room to spare, and exact again when it fills the screen and the list panes shrink, because the
chat column is `flex: 0 0` and never gives its measure up. Measured at 5120x1440: chat `3644..4484`, pill
`3656..4472`.

### The third column (`powai.tsx` `BoardPane`, `WIDE3_PX = 2000`)

`useWide()` had two states (`wide`, `rail`); it has a third, `three`, at 2000 CSS px of page width. An unfolded
phone never reaches it. Three columns are **board | status | chat** (the board takes `order: -1` so the chat stays
beside the pill in both layouts, and the DOM still reads status -> chat -> board). The board pane is the Progress
tab's own screen (`aimenu.tsx MenuScreen`), not a second board, so while it shows, `AiSegs` drops its Progress
segment and `aiScreen` is pushed back to `chat` - a tab that opens what is already on screen is a dead tab. That is
the only genuinely desktop-only idea here: the chat never has to disappear to show the board, which is the one
thing a phone with one column cannot do.

`AiSegs` therefore takes `hide?: ReadonlySet<AiScreen>`, and its counts are now looked up by screen rather than by
place in the row, so hiding a segment cannot shift the others' numbers. `TabHead` takes `back = false` for a pane
that never closes.

### Two smaller things, both seen

- **Code in an answer.** `.ai-screen.panes *` forces the UI's proportional font on everything, which turns a shell
  command or a diff into prose. On the desktop, where most answers are code, `pre`/`code`/`.tl-in`/`.tl-out` get
  `var(--font)` back at the body size. Desktop-only on purpose: the proportional pane font is the phone's own
  decision, not a bug.
- **`.ag-row-state` was clipped at every width** - the one rule here that is *not* desktop-scoped. A working
  agent's row draws its plan bar, so it is `.ag-row-line.two`, a grid; `.ag-row-state`'s `max-width: 45%`
  (shell.css, written for the flex row) then resolves against its own `auto` track instead of the row. **Seen**, by
  deleting the fix from the live page at 1080x2400 in `?mode=home`: `2/6` came out `8px` wide where it needs `17`,
  i.e. `2.`. With the fix, 17 px on both hosts.

### `ai.open` from the launcher's chat

`chat.tsx`'s "open ↗" called `powos.ai.open()`, which is `Unsupported` on every host but the phone's, and the
rejection went nowhere - a button that did nothing. It now falls back to this shell's own page: close the launcher,
`page.value = -1`.

### What was seen, and what was not

Seen in `dev/offscreen.sh` on port 9425 against this worktree, with a sample conversation, fleet and work board
driven in over CDP (the scripts are kept beside the shots): 2560x1440 and 5120x1440 three columns, 1600x1200 two
columns, 1080x2400 in `?mode=home` unchanged, the launcher's AI panel, the Agents tab, `scrollWidth == innerWidth`
at every size, and no new console errors. Before/after in
`~/.local/src/powos-desktop-work/shots/ai-surface/`.

**Not seen, only reasoned about:** any of it on the live compositor (an offscreen instance has no KWin blur, so the
glass reads flat and the wallpaper is absent from every shot - the slack at the panel's edges is wallpaper there);
and the portrait screen (1440x2560), which lands in the two-column case by width.

### Still wrong, and not mine to fix

- `ui/desktop.css`'s `.home.chatting .launcher` **never matches**: `chatting` is a signal, not a class on home
  (checked in the page). So the launcher's AI panel kept the full screen's height with the conversation at its
  foot. `aidesk.css` carries that rule under `.home:has(.ai-panel)` for now; it belongs back in `desktop.css`, with
  the launcher.
- The launcher's frost (`.stage > .launcher-frame`) is still the whole screen behind a 1040 px panel. shell.css's
  own comment says "the desktop keeps the frost inside the launcher" - that stopped being true when `desktop.tsx`
  started rendering `home.tsx` whole.
## The launcher takes a keyboard and a right button (2026-12-30)

The user named "the menu" first. On the desktop the launcher was still a touch surface: no way to pick a result
without the mouse, a 420 ms hold to reach an app's menu or to drag it, and a menu whose three rows (pin / quick
launch / home) could not open the app it was over. None of that needed a desktop copy of the launcher - every change
below is in the shared components, so the phone gets the same launcher with a keyboard attached to it.

### The highlight is read from the list, not worked out twice

`ui/searchpick.ts` is the whole of the keyboard's state: one signal holding the highlighted row's id, and the row
order **read out of the DOM** - each section of `.launcher-search-results`, reversed when the list reads bottom-up
(`data-order`, align.ts), each section's own rows left as they are. So index 0 is always the best match, the row a
plain Enter already opened, and a section added to the results needs nothing here. Enter **clicks the row** rather
than opening the result a second way, so a setting's quick page, an app and the web row all open exactly as the
mouse opens them.

- The first arrow key lands on the best match whichever arrow it is (so the first press picks what Enter would have
  opened anyway); after that the arrow that walks away from the pill is **Up** where the results read bottom-up and
  Down where they read top-down - the arrow follows the list as it looks. Home / End jump to the ends; it wraps.
- The mark is set on the element (`[data-sel]`, shell.css: `--soft-fill` with the `--frame` accent ring, §2's one
  selection mark). A row is memoised on what it shows (`drawer.tsx sameRow`), so a pick is no reason to render it
  again - `markPick()` runs after every render of the list instead, which is also why a source answering late
  (contacts, files) brings its rows in **without** taking the highlight off the row the keyboard is standing on.
- The pick resets when the query changes, never when the results merely change.
- The keys are listened for on the window while the launcher is open, not on the pill: it opens from KWin's gesture
  and from `/` with the focus still on the wallpaper, and a click on a result takes the focus off the field. Any
  single character typed anywhere goes into the pill and narrows the list from there.

### Right-click, and a mouse that does not wait

`usePress` (apps.tsx) is the one press handler behind every launcher tile, every search result row and the dock, so
both of these landed in one place:

- `onContextMenu` opens the app menu in the frame the button goes down, at the pointer - the rect handed to the menu
  is `DOMRect(clientX, clientY, MENU_W, 0)`, which puts the card's left edge under the cursor through the same
  placement the long press uses (and it still flips above the pointer when there is no room below).
- A move past the slop with `pointerType === "mouse"` starts the drag at once; a finger still has to hold first.
  `moveVerdict()` is that decision, split out of `onPointerMove` to keep it under the complexity gate.

### The menu's rows

`open` and `open new window` are new and desktop-only (`powos.host === "powos"`): on the phone the menu is reached
by holding the icon that a tap would already have opened. **A second launch IS a second window on this host** -
`apps.launch` starts an instance through KIO rather than fronting the one that runs - so `open new window` shows
once the app has a window. `uninstall` and the `.desktop` Actions are no longer gated on `kind === "android"` but on
`INSTALLED` (android or linux) plus the host's own `system` flag, which powos-shell sets for everything that is not
a Flatpak. There is still **no `properties` row**: on this box `apps.info` has nowhere to go (no `plasma-discover`),
and a row that does nothing is the thing the baseline complains about.

### SEEN, on an offscreen instance of the installed host (port 9423, `dev/offscreen.sh`, this worktree's shell)

`shell/dev/desktop-launcher-check.js` - five checks, all green at **2560x1440 and at the user's 5120x1440**:
the arrows/Home/End walk and mark the rows, Enter opens the third one rather than the best match, a right-click
opens the menu with its left edge on the pointer, a mouse drag carries the app with no hold, a key typed outside the
pill narrows the launcher, and the launcher closes when the page loses the focus. Shots (before = the baseline's
`03-app-menu.png`): `/home/powos/.local/src/powos-desktop-work/shots/launcher-keyboard/`. The menu over a running
Spotify reads *open / open new window / close / pin to dock / add to quick launch / add to home / uninstall*.

NOT SEEN with the real host behind them: the `.desktop` Actions rows (the installed `/usr/bin/powos-shell` still
answers `unsupported: apps.shortcuts` - the binary carrying services.cpp's Actions is not installed yet), so the
check **stubs that one call** and proves the page's half; and `open new window`, which needs `apps.running` from a
host that can see windows - the running map was stubbed to see the row.

### Two traps

- `importShim` caches a module for the life of the page: re-running an edited `dev/*-check.js` over `cdp-eval.py`
  runs **the version you loaded first**, with no sign that it is stale. Import it as `./dev/x.js?v=2`.
- `cdp-eval.py` evaluates the expression bare, so top-level `await` / `importShim` is a SyntaxError. Wrap the whole
  thing: `(async () => { ... })()`.
## Search that is worth typing into: windows, System Settings, the browser, the panel's height (2026-12-30)

The baseline's worst-looking surface was the launcher's search: a 720x1130 slab of glass holding two app tiles, with
no window, no system setting, a calculator row whose tap did nothing and a "Search the web" that opened no browser.
Everything below is in `shell/search.ts`, `shell/searchsources.ts` and two new sources beside them. **No component was
forked**: the rows are ordinary `SearchResult`s going through the one provider registry, so `ui/drawer.tsx` draws a
window exactly as it already draws an Android setting - a list under its app's icon. The only new UI anywhere is one
CSS rule, and it is written down below as a thing to delete.

### Open windows are a search source (`shell/searchwindows.ts`)

In desktop mode powos-shell **is** the desktop, so there is no Plasma task bar left to find a buried window in. The
provider is synchronous over a cached list - `windows.list` once, then `windows.changed` - because window titles
change on every tab switch and a per-keystroke host call would be both slow and already stale. The row's label is the
title, its keywords carry the app's name (so "konsole" finds `~ : bash`) and the word "window", its detail is where it
is ("Minimised · Page 2 · DP-3", from the `screen`/`desktop` fields the host grew in the section above), and opening
it is `windows.activate`.

Two small changes in `search.ts` the window rows needed, both narrow enough not to move anything else:
- the dedup key is the window's own id, never `group + label + detail` - **two windows of one app usually have the
  same title** (two empty Konsoles are both `~`), and the generic key hid one of them;
- `tier()` puts a window above the settings pages and below the apps: after the apps themselves, a running window is
  the thing most often being reached for.

### The desktop's settings are the desktop's (`shell/searchsettings.ts`)

`settingDestinations` is ~50 PowOS screens with no host filter, so a PC was offered Android settings, the phone's lock
screen and nine edge-gesture rows per side, and the one row that was actually its own ("desktop dock position") sat
under two that were not. Each destination now carries a **required** `where: "both" | "phone" | "desktop"` - required,
not optional, so a new destination cannot silently vanish from one of the two shells - and the provider filters on
`powos.host === "powos"`.

What a PC gains instead is KDE's own modules. **No new host call was needed**: `Apps::launch` resolves any `.desktop`
name through `KService`, so `apps.launch("l:kcm_kscreen")` already opens Display and monitor today. What the host
cannot do is *list* them - every `kcm_*.desktop` sets `NoDisplay=true` and `Apps::list` filters exactly that - so the
41 modules are written out in `searchsettings.ts` with their own keywords, and a module an image does not ship falls
back to opening System Settings itself. **Handoff, not a design**: the honest end state is a host call that lists the
KCMs with their own translated names and icons (`KApplicationTrader` over the `KCModule` service type).

### The web row, and an address typed into the bar

`window.open` is **dropped without an error** in this host: `view.cpp` overrides `acceptNavigationRequest` and never
implements `createWindow`, so the row looked dead with nothing in the log. It goes through `openLink()` now - the
native port's `open <url>`, which `bridge.cpp` hands to `QDesktopServices` behind an http/https/mailto allow-list, and
which the rest of the shell already opens links with. The phone's own `search.web` is still asked first everywhere
except powos-shell, which has no web search of its own.

`asUrl()` also reads the text as an address when it is one ("github.com", "localhost:3000", "http://10.0.0.5:8080"),
and the row becomes "Open github.com". That needed one more change: text that finds nothing switches the launcher to
chat, and the switch took the web row with it - so an address was being swallowed by the very row that could open it.
`nothingFound()` now counts an address as found. This one is **shared, not desktop-gated**: a bare domain is an
address on a phone too.

### The calculator row: `clipboard.write`, and two browser paths that are both shut

`searchmath.ts` was already good ("12*7", "15% of 80", "5 km in miles", "100 f to c", "1gb in mb", "50 kg to lb" all
answer); the only broken thing was the tap, which copies. Measured in the offscreen instance:
`document.execCommand("copy")` returns **false** (QtWebEngine's `JavascriptCanAccessClipboard` is off), and
`navigator.clipboard.writeText` **never settles at all** - the promise just hangs, so awaiting it wedges the caller.
Do not reach for either from this shell. `bridge.cpp` grew `clipboard.read`/`clipboard.write` over
`QGuiApplication::clipboard()` (text only), and `copyValue()` in `searchsources.ts` catches a rejection so a host
without one does nothing rather than hang.

### The panel that was 95% empty

Measured with three results up on the offscreen instance at 2560x1440: `.launcher` **1040x1430**,
`.launcher-search-results` **1040x315**. The launcher's frosted column is the screen's height whatever is in it. The
chat already answers this for itself in `ui/desktop.css` ("as tall as its conversation, from the pill up"); giving the
searching launcher the same `top: auto; max-height: 100%` takes it to **1040x212** for a two-row answer.

That rule lives in `shell/searchdesk.css`, loaded by `shell/searchdesk.ts`, **only because `ui/desktop.css` had an
owner this round**. It is one rule and it belongs there: fold it into `ui/desktop.css` next to the `.home.chatting
.launcher` block, then delete both files and the import in `search.ts`.

### What was SEEN, and what was not

SEEN, offscreen instance on :9424 serving this worktree, 2560x1440 and the user's real 5120x1440, shots in
`~/.local/src/powos-desktop-work/shots/search/`: "konsole" → the app tile plus two Konsole windows under a Konsole
group with "Minimised · Page 2 · DP-3"; "display" → "Display and monitor" and "Login screen" under a System settings
group with the real `powos://icon/systemsettings` icon, where before it found **nothing and fell through to a chat**;
"fire" → Firefox, Firewall and the Firefox window; "github.com" → "Open github.com" instead of becoming a chat;
"12*7" → 84; the panel 1040x1430 → 1040x212.

NOT seen, reasoned about only, and each says why:
- **the window rows against real windows.** An offscreen instance has no Wayland connection, so `TasksModel` is empty
  and `windows.list` is `[]` there however well it works (the section above found the same). The list was seeded into
  `openWindows` for the shots; everything downstream of the signal is real.
- **`clipboard.write` running.** `dev/build.sh` compiles and links it, but that binary is built against another Qt and
  `dev/offscreen.sh` falls back to `/usr/bin/powos-shell`, which still rejects the call. The nested-KWin bench in the
  section above is where it can be run.
- **the phone's own search checks** (`dev/search-check.js`, `dev/search-sources-check.js`). They need the gate's
  browser job, and `pow58` did not answer while this was written. Both were read line by line against the change
  instead: the mock host's name is `"mock"`, so it keeps the phone's `search.web` path and all three
  "dock position" rows; the chat case's text has no dot, so `asUrl` leaves it a chat.
## Terminals that behave like a desktop terminal (2026-12-30)

`shell/ui/terminal.tsx` is ONE component for both hosts, and that is how it stays: nothing here is a desktop copy of
it. What changed is which parts of it run where (`data-mode="desktop"`), plus one tab strip, which is a thing the
phone has no equivalent of. Files: `ui/terminal.tsx`, `ui/terminal.css`, `ui/termpicker.tsx`, `ui/terms.tsx`.

### The host has no ptys at all, and the page said the opposite

`sources/powos-shell/src/bridge.cpp` answers `unsupported` to **every** `term.*` call, so on the desktop a session
screen opened, showed black, and said **"exited · tap to restart"** - a lie: nothing had ever started. Worse, two
calls rejected into nobody's hands. Measured on the offscreen instance (port 9430, 13 s, picker and one session
open): **5 unhandled rejections before, 0 after** -

| call | who asked | what it did |
|---|---|---|
| `term.style` | `Session.show()` awaited it | one unhandled rejection per terminal, **and** `show()` never finished: xterm kept its own 15 px default, took no pad and never asked for the terminal face |
| `ai.sessions` | `terms.tsx useSessions` | re-asked **every 5 s** for as long as any surface listing sessions was open, each one unhandled |

Now: `styleFor` falls back to `DESK_STYLE` (14 px, 12 px pad, system monospace) when the host has no `term.style`;
`useSessions` asks once and stops on `unsupported`, and the picker says *"this host cannot list sessions yet ·
unsupported: ai.sessions"* instead of *"no sessions yet"*; and a terminal whose `term.open` was rejected says
**"no terminal service on this host yet (term.open)"** instead of pretending a shell died. All four are SEEN.

### The phone's keyboard chrome is an answer to a problem a desktop does not have

Everything the phone's terminal does on focus - mounting the two keycap rows (`ExtraKeys.kt`'s), lifting the home
screen clear of the keyboard, and `html.term-focus :is(.bar, .dock, .launcher, .launcher-frame) { visibility:
hidden }` - exists because a soft keyboard eats half the screen. On the desktop it only blanked the shell's own pill
and dock for a keyboard that never comes. `mountExtraKeys()`, `powos.keyboard.show` and `lift()` are now gated on
`softKeys()` (= not `data-mode="desktop"`), and the three CSS rules are scoped `:not([data-mode="desktop"])`.
SEEN, one build, both modes: desktop → `.term-extra-host` absent, `.bar`/`.dock` `visible` while typing;
`?mode=home` → 16 keycaps mounted, `.bar` `hidden`. In its place a focused desktop terminal answers Konsole's and
GNOME Terminal's keys, taken in xterm's `attachCustomKeyEventHandler` so they never reach the shell:
`Ctrl+Shift+C/V`, `Shift+Insert`, `Shift+PgUp/PgDn`, `Shift+Home/End`, `Ctrl+=` / `Ctrl+-` / `Ctrl+0`. `Ctrl+C` is
deliberately NOT bound - it still interrupts.

### There is no clipboard on this host, by three separate routes

All three measured on the offscreen instance, 2026-12-30: `powos.clipboard.read/write` → `unsupported`;
`navigator.clipboard.writeText` **and** `readText` → never settle (the permission request has no handler in the
host - a bare `await` on either hangs the keystroke forever, so every call here is raced with a 400 ms timeout);
`document.execCommand("copy")` → `false` (QtWebEngine's `JavaScriptCanAccessClipboard` is off). Until the host grows
one, the page keeps its own last copy (`pageClip`, also fed by every mouse selection, as a primary selection would
be): copy in one terminal and paste in another works, the paste picker shows that text, and the moment
`clipboard.read/write` lands on the bridge all of it goes through the host instead, with no change here.

### Tabs, and the one bug they turned up

`termpicker.tsx` grew the desktop's own strip: the terminals open in the page, over the session screen. A tab switch
is **the same `SessionScreen` showing another session** - nothing is re-implemented, and the terminal left behind
keeps its pty and its scrollback, because `terminal.tsx` keys sessions by id and only the id prop changes.
Ctrl+Alt+T (and Ctrl+Shift+T) opens the picker from anywhere, Ctrl+Tab / Alt+1..9 pick a tab, Ctrl+Shift+W closes
one; the keys are taken in the capture phase so a focused xterm does not swallow them.

Two traps, both SEEN:

- **A module-scope `data-mode` check is always wrong.** `app.tsx` sets `document.documentElement.dataset.mode` in
  its own body, which runs *after* every module it imports. A `if (desktop()) addEventListener(...)` at module scope
  armed nothing. Ask inside the handler.
- **Two xterms in one box.** Changing a `<TerminalView>`'s `id` keeps the component and its elements, so the old
  session's holder stayed in the same `.term-screen` and both terminals drew over each other, letter on letter (the
  first tab-switch shot). The view's cleanup now removes its own holder. This is a shared fix - the phone hits it
  too whenever one session is opened over another.

### Looks, and what is still missing

`ui/desktop.css` takes every scrollbar away in desktop mode, which left a terminal with no cue to where the
scrollback is; `.term-holder .xterm-viewport` gets a thin one back, and `Session.show()` stops pulling the holder
past the view by the fit addon's 14 px scrollbar reserve on this host (the phone still does: a drag scrolls there).
The picker was a 2528 px-wide bottom sheet across the ultrawide; on the desktop it is a 640 px dialog in the middle.
Shots, before and after, 2560x1440 and 5120x1440: `~/.local/src/powos-desktop-work/shots/terminals/`.

Not done here, and not fakeable from the page: the pty service itself (`term.open/write/resize/close/style`),
`clipboard.read/write`, `ai.sessions/hosts/newSession`, and `_font/terminal/<family>` - all host-side. The terminal
content in the "after" shots was drawn by stubbing `term.open` **in the page** over CDP to prove the layout, the
keys and the tabs; nothing in the tree stubs anything. `tmux-control.ts` needed no change at all: control mode is
already what a session opens with wherever xterm draws (`session.tsx control()`), so it starts working the day the
ptys do. Also not done: `Ctrl+Shift+F` (xterm's search addon is not vendored) and a terminal tile on the home grid.
## Widgets you can actually add (2026-12-30)

The desktop's `+ widget` picker used to offer four things and mean one. On `powos-shell` the **terminal** card,
**widget store** and **AUR app store** chips all went through `screens.*`, which the host rejects, so they did
nothing at all; the **new widget / new app with an agent** chips went through `agents.*`, same; and the last line
of the sheet read **"no widgets"** because `appWidgets.providers()` had rejected into an empty list. Two things
worked: the search bar and the recent apps. That is the picker in `shots/widgets-desktop/before-02-picker-2560.png`.

### The picker now asks the host before it draws a card

`shell/ui/hostcaps.ts` probes one area at a time - a single harmless READ per area (`system.status`,
`system.battery`, `power.profile`, `media.state`, `agents.default`, `screens.watch`+`unwatch`,
`appWidgets.providers`) - caches the answer for the life of the page, and `useHostCaps([...])` gives the picker a
set. A card whose area rejects is not drawn.

Probing beats a static "powos-shell cannot do X" list for one reason that is specific to this host: `bridge.cpp`
grows a service at a time, and `hosts/desktop.ts` passes the native calls straight through, so a method being
**present on the bridge object** says nothing about whether the host behind it answers. Measured on the installed
`/usr/bin/powos-shell` on 2026-12-30: `system.status`, `system.battery`, `power.profile`, `media.state`,
`qs.state`, `notifications.list`, `agents.snapshot`, `theme.list`, `screens.watch`, `appWidgets.providers` all
reject with `unsupported: …`; only `windows.list` answers. The same page, with those answers injected, offers ten
cards. The catalogue grows by itself as each host service lands - nobody has to come back and edit a list.

The terminal card is gated on `screens`, not on `term.*`: what the card *does* is `screens.act("store",
"terminal")`. Gating it on `powos.term?.view` would have hidden it in the gate's mock too (`term.view` only exists
there with `?termfeed`), and `dev/gate.mjs searchDefaultCheck` requires it.

### The desktop's own panels

`shell/ui/deskpanels.tsx` adds five shell panels - `clock`, `status`, `power`, `media`, `fleet` - dispatched from
`grid.tsx PanelFace` (two lines there). **None of them draws anything of its own.** Each is a frame that gives a
component the phone already has the room a desktop tile has instead of a status bar's 24 px:

| panel | is | from |
|---|---|---|
| clock | the lock face's time and date, in the user's own clock style, with its glance chips | `ui/time.ts useMinuteClock`, `.lock-time`/`.lock-date`, `ui/lockstyle.ts clockVars`, `ui/lockglance.tsx` |
| status | the status bar's icon set, with `statusWords` as its line | `ui/statusicons.tsx useSystemStatus + SystemIcons + statusWords` |
| power | the stock lock screen's charging words, and the machine's power profiles | `ui/charge.ts chargeLine`, `ui/scrkit.tsx Segmented`, `power.profile` / `power.setProfile` |
| media | the control centre's media card, one per session | `ui/media.tsx MediaCard + askMedia + sessionsOf` |
| fleet | the AI page's units view, whole - its own STDB subscription, host cards and empty line | `ui/units.tsx Units` |

The only genuinely new code is the frames, the "this host does not report X yet" line, and `ui/deskpanels.css`,
which is sizing: a panel is a size container (`container-type: size`) and its type comes from the tile in `cqmin`,
the way `ui/agents.tsx`'s does. The cards are offered **on the desktop only** (`data-mode="desktop"`): the phone
already shows all of this in its status bar, its control centre and PowOS AI's pages. The faces are host-agnostic,
so a layout that carries one anywhere still draws.

`SystemIcons` needed one thing to work off the status bar page: every rule its icons need is written against
`.status-chrome` in `ui/chrome.css`, which only `chrome.tsx`'s own entry page loads. So `deskpanels.tsx` appends
that stylesheet as well, and the panel's icon row carries `class="desk-status-icons status-chrome"`. Without it the
row renders and is invisible - no width, no stroke (seen: the Network tile drew its words and nothing else).

### Sizes

`hosts/desktop.ts` is ~180 px a cell, so a 2560-wide screen is a 14x7 grid and the ultrawide 28x7. Each card states
its tile in cells and lands there: clock 4x2, network 3x2, power 3x2, now playing 5x1, fleet 5x4, agents 5x3 - and
its phone size separately. A media card keeps the height the control centre gives it and a taller tile shows more
**sessions**, not a taller card: stretched to a 2-row desktop tile the card is one small row of controls over
250 px of empty glass. In the picker itself a card was 140 px wide with a 96 px preview in a 5088 px sheet; on the
desktop it is 232 px with a 132 px preview and the row wraps instead of scrolling sideways, which no mouse finds.

### What I saw, and what I only reasoned about

**Seen** on `dev/offscreen.sh` port 9429 at 2560x1440 and 5120x1440, shots in
`~/.local/src/powos-desktop-work/shots/widgets-desktop/`: the catalogue with the installed host (clock, fleet,
search ×2, recents, the Lights island - no dead card, no "no widgets" line); the catalogue with the host's answers
injected (ten cards); all five panels placed and drawing, including the power profile segmented control, the status
icons, the lock clock in the user's clock style and the media card; the same at the ultrawide; and `?mode=home` on
the same instance showing the phone path unchanged apart from the gating.

**Injected, not real**: `system.status`, `system.battery`, `power.profile` and `media.state` were answered from a
`PowosHost.call` shim in the page, because the installed binary predates every one of those services. The code path
is the real one (`__powosHost.resolve`, the same promise the host resolves); the numbers are made up. Re-check on a
machine whose image carries `68323535` / the MPRIS work.

**Not seen**: the fleet panel with rows - the offscreen instance cannot reach SpacetimeDB on 127.0.0.1:3410
(`ERR_NETWORK_ACCESS_DENIED`), and nothing publishes `powos units publish` on this box anyway, so it drew its own
"No host has published yet" line. The phone's picker with Android's widget row, and the agent/store chips, which
need a host that answers `agents.*` and `screens.*`.

## Did anyone fork the phone? (the 2026-12-30 audit)

The rule for the whole desktop effort was the user's: *"it should reuse the mobile stuff"*. Someone has to check,
so this is that check, over every commit from `f2a73d26` to `ae2f416c`. The long form, with the per-item merges, is
`~/.local/src/powos-desktop-work/FORKS.md`; what belongs here is the part that is about this shell.

**Nobody forked a component.** Every `shell/ui/*.tsx` the wave added is a frame around phone components
(`panel.tsx` takes `Dock` from `home.tsx` and `AppList` from `drawer.tsx`; `panelstatus.tsx` takes `SystemIcons`,
`Tile`, `Slider`, `Card`, `MediaCard`; `deskpanels.tsx` takes the lock clock, `chargeLine`, `Segmented`, `Units`;
`appwindow.tsx` takes `WindowBar`/`WindowGrip`) or a table of desktop-only data (`controldesk.ts`). Two commits
deleted desk-copies that were already there. The failures are the two *next to* forking, and both are worth
remembering because they will happen again.

### The first failure: reuse that nothing mounts

`ui/shade.tsx` exports `DeskShade` - the phone's `NotificationPanel` and its banner stack, laid out for a screen
corner, not one card re-written - and its own doc names the mount: "ui/desktop.tsx: `<DeskShade />`, one line". That
line is not in `ui/desktop.tsx`. Measured on the running desktop surface: `.notif-panel` → false, `.peeks` → false.
So the desktop has no notification panel and no toast, and every line of that work is unreachable.

The trap is structural, not careless: `ui/desktop.tsx` is the one file every desktop surface has to be mounted in,
and it is the file that was being rewritten under everyone at the same time. **If your work needs a line in
`desktop.tsx`, grep for that line on `origin/main` after you land, not before.** The same goes for the status strip:
`ui/chrome.tsx`'s `.desk` branch is written for `index.html?mode=statusbar`, and powos-shell creates exactly two
surfaces, `home.cpp` (`desktop`) and `panel.cpp` (`panel`). A page mode nothing serves is not a surface.

### The second failure: a shared file edited for this host, reaching the phone

`shell/` is one codebase. Three of these landed, all now fixed:

- `shade.tsx` counted a *replaced* heads-up banner as stack overflow, so the phone - which shows one banner, as
  SystemUI does - drew a "+1 more" line under every second notification. Only a stack overflows: `MAX_PEEKS > 1`.
- `apps.tsx` gave `usePress` an ungated `onContextMenu`. The desktop needs it (a mouse has no 420 ms hold); the
  phone's WebView *also* fires `contextmenu` for a long press, ~80 ms after the hold timer has already opened the
  menu on the icon, which would move the open menu to the finger. Gated on `powos.host === "android"`, the test
  `bridge.ts` already uses for `termViews` and `clipHistory`.
- `apps.tsx` widened "an app the host can uninstall" from android to android+linux with no host test. On the phone
  `ShellBridge.kt` resolves an android key and nothing else, so a Linux app's menu got an "uninstall" row that
  silently did nothing. `installedHere()`: android anywhere, linux only on `powos.host === "powos"`.

The pattern in all three: a *widening* reads as harmless because the desktop is what you are looking at. Ask what
the phone's host answers for the case you just let through - `targets/android/.../ShellBridge.kt` is the list, and
an unresolved key there is a silent no-op, never an error you would see.

### Stylesheets: one link per sheet, not one per module

Six modules in the wave each append their own `<link>` (`controldesk.ts`, `deskpanels.tsx`, `appwindow.tsx`,
`aidesk.ts`, `panel.tsx`, and the deleted `searchdesk.ts`), copying the snippet from `desktop.tsx`. Only `aidesk.ts`
checked for an existing link, so the desktop home loaded `ui/chrome.css` **twice** (measured: two entries in
`document.querySelectorAll("link[rel=stylesheet]")`). The two loops now skip a href that is already linked; the
proper merge, one `loadCss(href)` in `ui/hot.ts`, is listed in FORKS.md. If you add a stylesheet from a module,
check first - another surface's module probably wants the same one.

`shell/searchdesk.{ts,css}` is gone: 32 lines across two files to carry **one** CSS rule, written there because
`ui/desktop.css` "has an owner this round". Its selector was already in `desktop.css:35` with other properties. The
rule is now in that block. A file that exists because another file has an owner is a fork with a note on it - say so
in a handoff instead, the way that file's header did, and whoever audits will land it.

### Seen, versus reasoned about

**Seen**, offscreen instance on port 9361 serving `~/pw/forkaudit` at 2560x1440 (`POWOS_DESKTOP_MODE=0`, so the
user's virtual desktop was never switched): the shade not mounted; `chrome.css` linked twice before and once after;
the searching launcher at `.launcher` 1040x228 around 1040x148 of results after the CSS merge
(`~/.local/src/powos-desktop-work/shots/forkaudit/01-launcher-search-after-merge.png`); and
`dev/desktop-launcher-check.js` green after the `apps.tsx` edits - right-click menu at the pointer with its `open`
and `uninstall` rows, `.desktop` Actions, keyboard walk, mouse drag, `"failures": []`.

**Reasoned about, not seen**: the three phone regressions above. There is no phone on this box. The Android WebView
firing `contextmenu` on a long press is documented behaviour, not something measured here; the other two are read
from `ShellBridge.kt` and from `MAX_PEEKS`. All three fixes are "the phone keeps exactly what it had before the
wave", so the risk of the fix is lower than the risk of the finding - but someone with the phone should still look
at the app menu and at a second notification.

**Not resolved**: whether the desktop wants both a `mode=statusbar` strip and the taskbar's own status cluster. They
were built in parallel by two agents and duplicate the clock's date format, the battery chip and the battery
subscription (and `deskpanels.tsx` has a third subscription, `lock.tsx` a fourth). That is a decision, not a merge.
## Verification pass over the 2026-12-30 wave: what was built but not reachable

A check of the eighteen desktop commits between `f2a73d26` and `ae2f416c` against what a desktop page actually does.
Most of the wave holds up - the host services are real (2401 lines of new QtDBus code, no stubs), the merged C++
compiles and links, `tsc` and all three lints are green on `main`, and the reuse rule was kept: `ui/panelstatus.tsx`,
`ui/deskpanels.tsx` and `ui/appwindow.tsx` import and mount the phone's own `Card`, `MediaCard`, `SystemIcons`,
`LockGlance`, `Units`, `WindowBar` rather than redrawing them. The one new component, `ui/panelcal.tsx` (70 lines,
a month calendar), is a thing the phone's shell genuinely has none of.

**The gap that mattered: four landings were invisible.** `ui/shade.tsx`'s `DeskShade` carried a doc comment saying
it was "for the home surface to mount (`ui/desktop.tsx`: `<DeskShade />`, one line)" - and nothing in the tree ever
imported it. `ui/desktop.tsx` came out of the wave byte-identical to `f2a73d26`, still mounting `<Home />` and
nothing else. SEEN on an offscreen instance at 2560x1440: `document.querySelectorAll` found **0** notification
panels, **0** control-centre elements and **0** status-chrome elements on the desktop home. So the shade (`82f88ece`),
the control centre inside it (`ae2f416c`), and the notification watcher's live cards (`d91f2cde`) were all finished,
correct and unreachable. Mounting `<DeskShade />` is the whole fix, and it is now in `ui/desktop.tsx`.

It is safe on a host that has none of this, which is why the line can land ahead of the image: `deskShade` is
`powos.host === "powos"` and `notifSupported` starts false until `notifications.list` resolves, so on the installed
binary the component returns `null` - SEEN, 0 elements, and `document.elementFromPoint` at the screen's centre still
returns the agents tile. Opened with real cards it is a 420x1408 column at x=2124 on a 2560 screen, the control
centre's sliders and tiles above the list, exactly the corner shape `notifications.css`'s `.desk` rules describe.

**Still not reachable, and not one line.** There is no `statusbar` role: `main.cpp` takes `home` and `panel` only, so
`06081e5e`'s status strip has no surface to live on. `media.*` never landed at all - `media.state` answers
`unsupported`, so `ui/deskpanels.tsx`'s media panel can only ever draw its "no media sessions yet" line.

**A handoff that names the wrong line.** The notifications work was handed off as "`apps/notifdots.ts:27` excludes
pkgs starting with `linux:`, which never matches `l:` - so no desktop icon will carry a dot until that line is
widened". The conclusion is right and the diagnosis is not. Line 27 is the *inclusion* test, and `l:` passes it, so
desktop notifications are counted into the map fine. They are never read back out: `notifCountOf` opens with
`if (!key?.startsWith("a:")) return 0`, and a desktop app's key is `l:<id>`. SEEN:
`notifCountOf("l:org.kde.konsole")` is 0 after feeding two `l:` notifications through `takeNotifications`. Widening
line 27 changes nothing; `notifCountOf` is the line to change.

**Uncaught host calls, three of them, now caught.** `screens.ts`'s `useScreen` cleanup, `ui/owl.tsx`'s
`widgets.watch`/`unwatch` and `ui/termpicker.tsx`'s `ai.sessions` all rejected into the log on this host (SEEN:
each answers `unsupported: ...`). They are one `.catch` each and improve both hosts, since every one of them goes
through `bridge.ts`'s `call()` and is already a promise on Android.

**`shell/dev/desktop-host-test.mjs` fails on `main`** (`npm run test:desktop`; it is in no tier-1 runner, so CI is
not red from it). Its first case asserts `columns === 8` and `items[0].cell === null` for an 800 px screen, which
encoded `CELL = 100`; `6ff7e219` moved it to 180, so the real values are 4 and `{x:3,y:0,w:1,h:2}`. The test's own
intent - the saved agents panel is not replaced by an empty desktop during startup - still holds. It was left
unfixed here on purpose: its second half asserts a store write after a resize to 600 px, and a probe of the same
path recorded **no write at all**, which may be a real behaviour change rather than a stale number. That belongs
with the grid's owner, with the expectations recomputed from `columnsFor`, not hand-edited to green.

## Walking the whole desktop afterwards: what is true, and the two things that hide it (2026-12-30)

A verification pass over the day's eighteen desktop commits, driven with real pointer and keyboard events on one
offscreen instance at the user's own 5120x1440 (`dev/offscreen.sh 9450 ~/pw/verify`, role `home` and then `panel`;
the live shell and DevTools 9222 untouched). Shots: `~/.local/src/powos-desktop-work/shots/verify/`. The full work
list that came out of it is `~/.local/src/powos-desktop-work/NEXT.md`.

### Two traps that make all of this look like it did not happen

**The installed binary is not the repo.** `strings /usr/bin/powos-shell | grep -x notifications.list` → 0, while
`windows.list` → 1: the binary on this box predates every service that landed today. The host only ships through
`Containerfile:251-259, 811-812`, so **nothing** of `9182648d`, `d91f2cde`, `68323535`, `c846ac67` or `2c548203`
is running here, and every section above that says "not seen, only reasoned about" stays that way until an image
build. When you read a surface saying "this host does not report its status yet", check the binary before the code.

**The user's override dir shadows the shipped tree, file by file, forever.** `server.cpp shellRoots()` serves
`$XDG_CONFIG_HOME/powos/shell` over `/usr/share/powos/shell`. On this box that dir holds seven files from
2026-12-24, three of which differ from main - and one of them is `hosts/desktop.ts`, whose line 31 is still
`const starters: [string, number][] = [["agents", 2]]`: the single corner tile that is the whole of "super super
trash". Ship the new image and the user still boots the old first home. `dev/offscreen.sh` already closes this for
agents (its own empty `XDG_CONFIG_HOME`); nothing closes it for the user. `server.cpp` should log one line per
shadowed file at start - a silent override that wins over an image is not a safe default.

### SEEN working, at 5120x1440, on the page as the user would drive it

Page -1 renders (the AI page's three columns); HDMI in mounts instead of being a dead click; `__powosBoot.errors`
is `[]` even on a host that still rejects `theme.list` and `agents.default`; the dock is vertically centred
(`.dock-page` 92x280 at y=549); the app menu has five rows; the library is content-sized cards, not full-width
strips; the search panel fits its results, and `display` finds System settings rows while `2+2` gives `4`; the page
dots draw; all five desk panels render and feature-detect in words rather than going blank.

### SEEN broken, and none of it is the old binary's fault

- **`DeskShade` had no caller** - fixed in this same commit, and left here because the shape of the mistake is
  worth keeping. `ui/shade.tsx:323` named its own mount ("`ui/desktop.tsx`: `<DeskShade />`, one line") and
  `grep -rn DeskShade shell/` found only the definition, so the desktop home had no shade, no toasts and no
  control centre. What is still true after the mount: **nothing opens it**. There is no bell, no shortcut and no
  D-Bus verb that sets `notif.value = true` on the desktop, and the shade still rides the home surface's bottom
  layer, so a toast cannot appear over a full-screen window until the overlay `shade` role exists
  (`maps/map-notifications.json` items 0 and 5).
- **Right-click on the wallpaper does nothing.** No `onContextMenu` on the home's empty area (`grep -rn
  onContextMenu shell/` has app tiles, control tiles, notification cards, terminals and the pill - not the wall),
  and `ui/desktop.tsx:96-105` binds only `Escape`, `/` and `Ctrl+Space`. Edit mode is the only door to widgets,
  wallpaper and themes, and a mouse cannot open it.
- **Pages move only by dragging the wallpaper.** `ui/pagedots.tsx` (47 lines) has no handler of any kind, a `wheel`
  on `.desk-wall` moves nothing, and page -1 and the library are deliberately not virtual desktops
  (`ui/desktop.tsx:47`), so KWin's own switching cannot reach them. A synthesized pointer drag does page - the
  phone's swipe is the whole navigation model on a box with no touchscreen.
- **`windows.list` never reaches the home surface.** Its consumers are `ui/chrome.tsx:170`, `ui/panel.tsx:72` and
  `shell/searchwindows.ts:33`. With the taskbar off there is no window list anywhere on the desktop.
- **The first home is still one tile.** `hosts/desktop.ts:41` `STARTERS` is `agents` plus `recents` (skipped when
  the store has none), so a fresh desktop is one tile - now stretched to 8x4, which reads worse than the small card
  did. The five panels in `ui/deskpanels.tsx:44` are in the catalogue and in no starter.

### How to repeat it

`SIZE=5120x1440 sources/powos-shell/dev/offscreen.sh <port> <worktree>`, then drive with real events, not signals:
`new PointerEvent("pointerdown"/"pointermove"/"pointerup", {pointerId:1, pointerType:"mouse"})` across
`.desk-wall` pages home; `new KeyboardEvent("keydown",{key:"/"})` opens the launcher; typing goes through
`Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set` on `.pill textarea` plus an `input`
event. To ask the host anything directly, swap `window.__powosHost` for a shim that routes your own ids and calls
`window.PowosHost.call(id, method, argsJson)` - that is how the "unsupported" table was produced
(`~/.local/src/powos-desktop-work/tools/probe-bridge.js`). The page declares 310 methods in `shell/bridge.ts`; the
host dispatches 60. Keep that ratio in mind before believing any surface is "wired".

## The bridge surface, written down: 310 declared, 60 dispatched, 20 installed (2026-12-30)

The "which host calls answer `unsupported`" list had been rediscovered by hand twice in one day. It is a file now -
`shell/dev/desktop-bridge.json` - and `test/tier1/test-desktop-bridge.sh` fails when it and
`sources/powos-shell/src/bridge.cpp` drift apart in either direction, or when a new area is left unsupported with no
line saying what the desktop loses by it. The check reads two files: no browser, no compositor, no shell running.

    node --test shell/dev/desktop-bridge-check.mjs             the check
    node shell/dev/desktop-bridge-check.mjs --update           rewrite the ledger from bridge.cpp
    node shell/dev/desktop-bridge-check.mjs --report           the implemented / stub / unsupported table

The three numbers, measured on 12-30 at `ae2f416c`: the page declares **310** wire methods (every `call("x.y")` in
`shell/bridge.ts`), `Bridge::dispatch` answers **60** of them, and `/usr/bin/powos-shell` - the binary this box has
installed - answers **20**. The full table, with what each gap costs, is in
`~/.local/src/powos-desktop-work/BRIDGE.md`.

**SEEN, and it is the thing to know before trusting any C++ work from this wave: `dev/offscreen.sh` on this box runs
the OLD host.** `dev/build.sh` compiles against the container's Qt **6.12.1**; the box has **6.11.2**, so the built
binary dies at exec (`libQt6Core.so.6: version 'Qt_6.12' not found`) and `offscreen.sh` falls back to
`/usr/bin/powos-shell` - printing the reason, which is easy to scroll past. That installed binary dispatches 20
methods: `strings` finds no `notifications.*`, no `qs.*`, no `system.status`, no `power.*`, no `theme.list`, no
`agents.*`, no `clipboard.*`, no `audio.*`, no `apps.shortcuts`, no `windows.move` in it. A probe of all 266
non-destructive declared methods against it answered 9 and rejected 257. So a page served by `offscreen.sh` cannot
show notifications, quick settings, the status row or the theme list working here, however good the C++ is.

**What does run it:** the build container, which has the Qt the binary wants. `podman run -d --rm --net host
--userns=keep-id --security-opt label=disable -v <worktree>:/src:ro -v <build-out>:/bin-out:ro ... -e
QT_QPA_PLATFORM=offscreen:configfile=... -e QTWEBENGINE_REMOTE_DEBUGGING=127.0.0.1:<port>
localhost/powos-shell-build:f45 /bin-out/powos-shell home` (full line in BRIDGE.md). Run that way, all 60 dispatch
and the 25 safe ones answer real data - KWin's desktops, `available: true` notifications, the real power profiles,
Plasma's colours - and the desktop page boots with `__powosBoot.errors` **empty**, so the baseline's two unhandled
rejections (`theme.list`, `agents.default`) are gone. The source parse and the running binary agreed on all 60, in
both directions, which is why the tier-1 check is allowed to read the file instead of starting an instance.

`--userns=keep-id` is not optional. Without it the D-Bus EXTERNAL handshake offers the container's uid 0, the
user's bus rejects it, and **every D-Bus-backed area answers a neutral empty value instead of an error**:
`notifications.list` said `available: false`, `power.profile` had no profiles, `desktops.list` was `[]`, `qs.state`
had no tiles. Those areas are deliberately written to answer neutrally on a machine that has no such service
(`notifications.cpp:147`), so a dead connection and an absent service look identical from the page. Two stay empty
even with the bus, and both are the harness, not the host: `windows.list` is `[]` because libtaskmanager needs the
Wayland window-management protocol and `QT_QPA_PLATFORM=offscreen` binds no display (**`windows.list` cannot be
measured offscreen at all** - it needs a real session or `dev/nested.sh`), and `audio.outputs` is `[]` because
`audio.cpp` shells out to `pactl`, which the container has not got.

**Also fixed here, because it had been producing false findings:** `offscreen.sh` pointed `XDG_CONFIG_HOME` and
`XDG_STATE_HOME` at a scratch dir, so `kdeglobals` (which `Theme::get()` reads) and Plasma's
`plasma-org.kde.plasma.desktop-appletsrc` (which `desktopWallpaper()` reads) were not there - every capture came
back with no wallpaper and no theme, and the page fell back to `theme.css`'s kanagawa defaults. It now copies those
two read-only inputs in (`SEED=0` opts out). Same instance, same tree, one line of difference: the shot goes from a
flat near-black page to the user's wallpaper behind the real tiles
(`~/.local/src/powos-desktop-work/shots/bridge/02-offscreen-with-wallpaper-seeded.png`). The *emptiness* of the
desktop layout in the baseline pictures is real; the *blackness* of them was the tool.

**And the shell tree is as old as the binary.** `/usr/share/powos/shell/ui/desktop.tsx` is 150 lines and does not
import `ui/home` at all (the pre-`f2a73d26` desktop), and there is no `ui/deskpanels.tsx` in it. So the user's live
desktop today is the pre-wave *page* on the pre-wave *host*: nothing this wave landed is on their screen until the
image is rebuilt. Worth saying plainly in any report, so "it still looks like the baseline" is not read as "the work
did not land". Checked and found innocent while here: the seven files in `~/.config/powos/shell` (dated 12-24) that
the live shell serves over the installed tree break nothing - an offscreen instance given exactly that override set,
the installed base and the installed binary boots with `__powosBoot.errors` empty and renders home and the dock.

Two things the table makes clear and a reader keeps getting wrong. `windows.area/desktop/maximise/minimise/restore/
slide` are the **phone's** web-desktop calls (`types.ts:1686`), not six missing window controls - the desktop's UI
calls `windows.minimize/activate/close/move`, all implemented, and `minimize` and `minimise` are different wire
methods. And `home.*` is unsupported here **by design**: `hosts/desktop.ts` keeps the desktop's layout in
`store.get/set("desktop-home")`. The one area that is genuinely missing and expected to land is `media.*` - four
methods, still unimplemented on `main` on 12-30, so there is no now-playing anywhere in the desktop shell.

## The gate's own verdict on this round (2026-12-30, verification)

`shell/dev/gate.sh --head --all` was run on `ae2f416c` (the end of the build waves) and the same scenes on
`cc7b8255` (the commit before `f2a73d26`, this round's foundation), so every failure below is this round's and not
something that was already broken.

**`ae2f416c`: 479 PASS, 3 FAIL.** All three reproduce alone and all three pass at `cc7b8255`. Each was attributed by
running that single scene (`GATE_ONLY='^<scene>$'`) at a commit and at its parent, not by reading the diff:

| scene | passes at | fails from | what breaks |
|---|---|---|---|
| `app-shortcuts` | `36cf830b` | `d44038fe` | the PHONE: a Linux app's menu reads and shows Android shortcuts (fixed in `78de8a5e`) |
| `dock-position-desktop-left` / `-right` | `d9d0481b` | `6ff7e219` | the desktop's side dock, below - **still failing on main** |

### The desktop side dock: a 56 px pitch the rail no longer has

`6ff7e219` gave the desktop rail its own size - `--side-dock: 92px`, cells `flex: 0 0 64px; height: 64px`,
`justify-content: center` - which is right, and is desktop-scoped CSS. But `ui/dockdrop.ts slotAt` works out which
pin a drop lands on from a **hard-coded pitch**:

```ts
return Math.max(0, Math.min(n - 1, slotPast(Math.floor((point.y - top) / 56), n)));
```

56 px is the phone's side-dock cell. With 64 px cells plus their gap, the centre of the third pin is ~176 px down
the column, and `floor(176 / 56)` is 3: **dragging an app onto the third pin of the desktop's rail inserts it in the
fourth slot**, and every pin after it is off by one more. The scene's other line, `dock is not vertical inside
viewport`, is `gate.mjs:158`'s `rect.width <= 80` - written for the phone's 64 px rail and now tripped by the
deliberate 92 px one.

So the fix is two parts, and neither is the CSS: `slotAt` should MEASURE the first cell's pitch
(`.dock-page .app` box + the row gap) instead of naming 56, and `gate.mjs:158`'s width bound has to allow the
desktop rail's own width. Measuring also removes a constant that nothing keeps in step with `theme.css`.

### Host calls the phone now makes and did not before

Not regressions a gate can see - no render moves - but each is a real round trip on a phone, found by reading the
diff for calls that are not behind `powos.host`:

- `ui/controldesk.ts askCaps()` runs at import. Its guard is `!powos.qs.caps`, but `bridge.ts` defines `qs.caps` on
  **every** native host, so the phone makes the call, is rejected, and logs `[cc] qs.caps rejected:` once. `can()`
  defaults to true, so no slider or tile moves - the warning is the whole effect.
- `ui/control.tsx` calls `askOutputs()` unconditionally when the control center opens; the phone rejects
  `audio.outputs` and logs `[cc] audio.outputs rejected:` once. `deskHost` is right there in the same file.
- `ui/hostcaps.ts probeScreens()` is `screens.watch("store")` - and the phone ANSWERS it, because
  `ShellScreens.watch` serves any name. `ShellScreens.opened()` then runs `runtime.widgets.market.refresh()` for
  `STORE`: **opening the phone's `+ widget` sheet now fetches the widget market** once a page, as a side effect of a
  capability probe. A probe has to be a read with no `opened()` behind it - `screens.state("store")` would do.

### Phone-visible changes that are intended

Recorded so nobody re-finds them as bugs. Each was read in the diff and is deliberate:

- `ui/drawer.tsx useLauncherKeys` adds a **global `keydown` listener** whenever the launcher is open, on every host,
  so a keyboard on the phone (a dock, a Bluetooth one) walks the same rows. `typeIntoPill` only fires for a
  one-character key whose target is not already a field, so the soft keyboard is untouched.
- `searchsources.ts asUrl`: typing `github.com` in the phone's launcher no longer runs a web SEARCH through the
  phone's search app - the row reads "Open github.com" and opens it - and `nothingFound` no longer flips to a chat
  while an address is being typed.
- `ui/widgetsheet.tsx room()` now treats a dock taller than it is wide as a **wall**, not a floor. That is the
  desktop's rail and also the phone's cover screen turned sideways, where a sheet used to lose its ceiling.
- `ui/aidesk.css` is appended on every host (`powai.tsx` imports `ui/aidesk.ts`). Every rule but one is under
  `html[data-mode="desktop"]`; the exception (`.ag-row-line.two` `max-width: none`) is a fix at every width.
- `ui/shell.css`: the web-window launch progress bar went from a 45% to an 85% foreground mix, on both hosts.
- `ui/chrome.tsx Notifs` shows a bold **count** where the host counts notifications but sends no per-app icons. On
  the phone `useSystemStatus()` starts null, so the status bar can show that numeral for a beat at boot before the
  icons arrive. Cosmetic, not fixed.
- Roughly a dozen `.catch(() => {})` were added to host calls in `recents.tsx`, `stacks.tsx`, `screens.tsx` and
  `shade.tsx` so the desktop host's rejections stop filling the error log. They also swallow the phone's real
  failures silently.

### What this round could NOT check

The gate's Chromium is a desktop browser, so it cannot say what Android's WebView does with the `onContextMenu`
handler `d44038fe` added to `ui/apps.tsx usePress`. `78de8a5e` gated it on `powos.host === "android"` for exactly
that reason; **neither the bug nor the fix has been seen on a device**. It wants a `tools/phone/verify/` run.

`47ab7b04` and `87d2b4cb` rewrote `ui/webwindows.tsx` and the Linux popup path inside this window. Those are phone
surfaces too. They pass every `ww-*` scene including the new `dev/ww-size-check.js`, but no device run was done.

### The gate could not run on this box at all, and said nothing

`gate.sh` ended **rc 1 with no reason printed**, right after `gate: browser runs on default`, whenever the gate job
fell back to the hub. `tools/jobs/job.sh job_capacity` reads the hub's load with `sysctl -n vm.loadavg | awk ...`,
a Mac call: on Linux `sysctl` exits 1, `pipefail` fails the pipeline, the assignment is the last command of a `||`
list, and `set -e` IN THE CALLER ended `gate.sh` inside the function - before `gate.sh` had armed the trap that
prints a verdict for every exit. Every figure there is now read with `|| true` and the function returns 0. Until
this, nobody on a PowOS box could get a browser verdict out of the gate while `pow58` was down, which is how three
failing scenes reached main.
## Verification: what is actually on the user's screen, against the baseline (2026-12-30)

A pass over `origin/main` at `ae2f416c` with one question: of everything this day's waves landed, what can the
user see? Shot-for-shot report and pictures in `~/.local/src/powos-desktop-work/AFTER.md` and `.../after/`.

### The one thing to know: two hosts answer, and only one of them is installed

`dev/offscreen.sh` builds nothing; it serves your `shell/` through a binary. The binary `dev/build.sh` makes is
compiled against Fedora's Qt 6.12 and the image has 6.11.2, so it will not start on this box and `offscreen.sh`
**falls back to `/usr/bin/powos-shell`** - the image's, which predates every `src/*.cpp` landed today. Measured
against that binary, with today's `shell/`, the baseline's table of failing calls comes back **unchanged**:
`unsupported: system.status`, `unsupported: notifications.list`, `unsupported: qs.open`,
`unsupported: media.state`, `theme.get` → `null`, `windows.list` → `[]`.

So a desktop change splits in two, and the split decides what can be demonstrated:

* **`shell/` (page)** - seen immediately in an offscreen instance, and on the user's screen through the image
  (`/usr/share/powos/shell`) or their override dir.
* **`sources/powos-shell/` (host)** - `powos-shell` ships in the bootc image (`Containerfile:256`). It reaches
  the user after an image build, `powos update` and a reboot. There is no faster path, and no amount of
  reloading the page produces one.

Also worth saying out loud, because several sections above read as if it were otherwise: the user's session runs
`/usr/bin/powos-shell home` with `POWOS_DESKTOP_MODE=0`. **The `panel` role is not running**, so the taskbar, the
clock, the status cluster, the notification popover and the control centre have no door on their machine today -
they live on a surface nothing starts.

### Seeing the host half at all: in-container.sh, and the bus it is missing

The only way to run a freshly built host on this box is inside the dev container, where its Qt is at home:
`sources/powos-shell/dev/in-container.sh PORT WORKTREE [role]` (session bus bind-mounted, `--userns=keep-id`,
`--net=host`). **That script is not on main** - it exists untracked in a worktree. It should be landed; without
it nobody can look at a host change.

Two things it needs before it tells the truth:

* **the system bus.** NetworkManager, BlueZ and UPower are not on the session bus. Without
  `-v /run/dbus/system_bus_socket:/run/dbus/system_bus_socket` the control centre comes back with 2 tiles
  (`dnd`, `night`) instead of 6 and `system.status` reads `bluetooth: "off"` - a bug that is not there.
* **the host's `.desktop` files** (`-v /usr/share/applications:...:ro`), or `apps.list` is the container's own
  two entries.

A working variant is kept at `~/.local/src/powos-desktop-work/tools/verify-container.sh`.

What it still cannot give you: **PipeWire** (so `audio.outputs()` is `[]` and the panel's volume reads `0%`
while the box is at 100% - a capture artifact, never file it) and **Wayland** (so `windows.list` is `[]` and the
taskbar's window strip cannot be seen at all). `dev/nested.sh` is the documented way to get a KWin; on this box
`kwin_wayland` exits at once with an empty log, so it is not an option here either.

### `<DeskShade />` - found unmounted, fixed by someone else an hour later

Worth recording because two passes found it independently within the hour, from opposite ends. At `ae2f416c`,
which is what my pictures are of, `grep -rn DeskShade shell/` found only the definition: `ui/desktop.tsx`
rendered `.desk-wall` and `<Home/>` and nothing else, so the desktop **home** surface had no notifications, no
toasts and - since `<ControlCenter/>` is only ever mounted inside `NotificationPanel`
(`ui/notifications.tsx:953/961/984`) - no control centre either. `b13d24e6` mounted it. **Every picture in
`AFTER.md` predates that commit**: the notification and control-centre shots there are of the *panel* surface
(`ui/panelstatus.tsx`), which was the only door at the time.

The lesson for a verifier, not the bug: a report is a photograph of one commit. Say which one at the top and
re-read `git log` before you publish, because an hour of a build wave is enough to make a finding false.

### The 23 "Page 1" virtual desktops are still on this box

`src/desktops.cpp:25` explains how they got there and `2c548203` stopped it. Nobody cleared them: KWin still
reports **25** desktops, `~/.config/kwinrc` has `Number=25` and 25 `Id_` lines, and the user's own "Desktop 1"
and "Desktop 2" are at indices 23 and 24. It is persisted, so it survives a reboot. Clearing it is the user's
call - windows are assigned to those desktops - but it should be put to them rather than left.

Related, for anyone running an instance here: `dev/offscreen.sh` isolates `XDG_CONFIG_HOME` but **inherits the
session bus**, and defaults `POWOS_DESKTOP_MODE=1`. A `mode=desktop` page then talks to the user's real KWin.
With today's `desktops.cpp` that is safe (`ensure()` refuses to create against an empty list, `setCurrent` needs
desktop mode) - with an older host it was exactly how the 23 appeared. For a capture that does not need KWin's
desktops, pass `POWOS_DESKTOP_MODE=0`.

### What I saw, and what I only reasoned about

**Seen**, offscreen on port 9471 (installed host, this worktree's `shell/`) at 2560x1440 and 5120x1440, and in
the container on 9472 (host built from `ae2f416c`, session + system bus): the AI page rendering instead of bare
wallpaper; a PowOS app in a 1280x900 window with a title bar and a resize grip; the widget catalogue; the search
panel shrinking to its results, with a calculator row and a System-settings row; `HdmiInScreen` mounting; the
app menu's `open` / `uninstall` rows; `__powosBoot.errors` empty. In the container: three real
`org.freedesktop.Notifications` messages arriving through the watcher and drawing as cards over a panel that
grew 48px → 345px; the six-tile control centre with its two sliders; the calendar; the status cluster.

**Not seen, and not claimed**: the taskbar's window strip (no Wayland), the Pow folder (no `.pow` app in this
profile, so `powFolder` is `null`), and the panel's media card - `media.state` is still `unsupported` on main,
because the MPRIS host code (`src/media.cpp`, `src/media.h`) exists only as uncommitted files in a worktree and
never landed. `theme.get` answered `null` for me on both hosts too, but do **not** read that as a product bug:
the scratch `XDG_CONFIG_HOME` both harnesses use hides the real `kdeglobals` that `Theme::get()` reads (the
section above has the detail and the fix).

**Plausible, unconfirmed**: `apps.shortcuts("l:org.kde.konsole")` answered `[]` against the new host with
`/usr/share/applications` bound in, although that file carries `[Desktop Action NewWindow]` and
`[Desktop Action NewTab]`. `Apps::shortcuts` (`src/services.cpp:125`) and the menu's rows
(`ui/apps.tsx:367`, `:416`) both look right, so this may be `withActions()` (`src/services.cpp:51`) failing to
re-resolve an entry path inside a container - the same class of harness lie as `audio.outputs` and `theme.get`.
Check it on a real session before calling `.desktop` Actions done.

## Does main still build and pass its gates? (2026-12-30, verification)

Run on `89221ca4`, the tip after the build waves and the two verification rounds before this one. Every figure below
is something a command printed here, not a reading of the diff.

**Everything that gates a landing passes.**

| gate | verdict at `89221ca4` |
|---|---|
| `shell/node_modules/.bin/tsc --noEmit -p shell` | ok, 3 s |
| `shell/dev/lint-style.sh` / `lint-complexity.sh` / `lint-design.sh` | ok (design's app-radius count is report-only: 15, unchanged) |
| `tools/lint/changed-lints.sh` over all 132 files the round changed (`LINT_BASE=f2a73d26`) | ok - complexity, Kotlin complexity, style, design, shellcheck ratchet, shell pitfalls, hack registry |
| `sources/powos-shell/dev/build.sh` (Qt6/KF6 container) | links, 18 objects, 8 s |
| the 54 tier-1 suites that name `shell/` or `sources/powos-shell` | 54 pass, 0 fail |
| `shell/dev/gate.sh --tree --all` | **exit 0** - 482 PASS, 0 FAIL, 5 flaky (see below) |

Two notes on those rows. The host **compile** covers `89221ca4` even though it was run at `ae2f416c`:
`git diff --name-only ae2f416c..89221ca4 -- sources/powos-shell/` is `dev/offscreen.sh` alone, so no C++ of the round
is untested. And `net.cpp:236` warns (`converting to 'QTimer' from initializer list would use explicit constructor`)
- that is `924c7282`'s, from before this round, not a new one.

### The two scenes the previous round handed over are fixed

`dock-position-desktop-left` and `-right` failed on `main` from `6ff7e219` and still failed at `89221ca4`; I
reproduced both alone before touching anything
(`shots/gatecheck/gate-dock-before.log`: *0 PASS, 2 FAIL*, each failing again on its rerun). Both lines are fixed:

- **`ui/dockdrop.ts slotAt` worked the drop slot out from a hard-coded 56 px pitch** - the phone's 48 px icon plus
  its 8 px gap. The desktop's rail is 64 px cells in a 92 px column on purpose, so `floor(176 / 56)` is 3 and
  dragging an app onto the **third** pin of the desktop rail inserted it in the **fourth** slot, every pin after it
  one further out. It now measures the column it is actually over: one cell's box plus that row's computed
  `row-gap`, falling back to 56 only if there is no cell to measure. Shared code, both hosts - which is why the
  phone's own side-dock scenes are the proof that the measurement is right, and they pass.
- **`dev/gate.mjs`'s `rect.width <= 80`** was the phone's rail with room to spare, and failed the desktop's rail for
  being the 92 px it was designed to be. The bound now follows `data-mode`, and the message prints the measured box
  - four clauses shared one line of output, so a run told you nothing about which one broke.

`GATE_ONLY='^dock-'` after the fix: **47 PASS, 0 FAIL** (`shots/gatecheck/gate-dock-after.log`), every
`dock-position-*` scene for cover, inner and desktop, left/right/bottom, home and launcher.

### What the full gate says, and the three scenes that only fail under load

`--tree --all` was run twice with the fix in, and the difference between the two runs is the whole point:

| run | verdict |
|---|---|
| first, box at load 9+ (`gate-full-after.log`) | 484 PASS, **1 FAIL (`home`)**, 2 flaky, browser 370 s |
| second, box at load ~5 (`gate-full-confirm.log`) | **482 PASS, 0 FAIL**, 5 flaky, browser 485 s, **exit 0** |

Not one of the six scenes involved is a real failure, and the set of them changes run to run: `restyle-edges`,
`restyle-edges-shade`, `assist-draw-folded`, `assist-draw-unfolded` and `drawer-order` each passed 2/2 alone on the
gate's own rerun and went in its flake ledger. `home` ("not idle: 18 layer paints in 2 s after settling") is the one
that reached FAIL, because it failed its first rerun too - and it **passes alone at the same commit on a quieter
box**: `GATE_ONLY='^home$'` at `89221ca4` in a detached worktree, *1 PASS, 0 FAIL*
(`shots/gatecheck/home-89221ca4.log`), and again in the second full run. The gate itself had scaled concurrency from
18 scenes down to 9 at load 9+ while the first run went. **What I did not do**: find out which paint is the slow
one, or why the idle check in particular gives way first. If `home` fails on a quiet box, that is new and real.

Both full runs used the working tree, so both include my two lines; the dock scenes are the only ones they touch.

### CI has not had a verdict on any of this

`gh run list --branch main` over the last 60 runs: **31 of them cancelled**. A push cancels the run in flight, and
this round landed ~40 commits in about three hours, so most runs were killed by the next landing - while a full run
that succeeds takes **70-85 minutes**, longer than the gap between landings for the whole round.

Read that listing twice, an hour apart, and it says two different things - which is the trap. At 07:40Z the newest
run with a conclusion was `d9d0481b` (success, started 05:02Z, the sixth commit of the round) and `a46bbfc6`'s was
still `in_progress`, so "CI has verified nothing since the sixth commit" looked true. By 08:40Z `a46bbfc6` had
**succeeded** (06:07Z -> 07:27Z), and it is 20 commits further up. So:

- CI *has* built and tested `main` through **`a46bbfc6`** - most of the round, including every desktop surface
  commit up to the control center.
- The **20 commits above it have no CI verdict at all**, `35898353`'s run (07:00Z) being the one in flight; a
  failure usually shows at 19-33 min and that one passed 27 min, which is suggestive and is not a verdict.
- `f2a73d26` and `751e8d5d` each *failed* CI; both are below `d9d0481b`'s and `a46bbfc6`'s successes, so whatever
  they were is gone.

The lesson for the next agent is the reading, not the number: an `in_progress` row is not a missing verdict, and a
wall of `cancelled` rows says runs were superseded, not that anything broke. Check `conclusion` per commit, oldest
unverified first - and do not wait on a run, because the next landing is likely to cancel it. That is the whole
reason the local gate had to be made to work on a PowOS box (`35898353`).

### What this round did NOT verify

- **Nothing was run on the user's live shell**, by design: no file was put in `~/.config/powos/shell`,
  `powos-shell` was never restarted, and no offscreen instance was started at all here - every verdict above comes
  from `gate.sh`'s headless Chromium and the container compile. So *"the page renders and the host answers"* is
  still only as true as the previous rounds' own offscreen runs say.
- The tier-1 run is the 54 suites that name the shell or the host, not all 305. `test-resize-state.py` skips
  (no `mksh` on this box) and `test-open-task-kwin-off-bus.py` skips (the user's own `kwin_wayland` is running and
  it cannot tell its fake apart from it) - both pass in CI, which has neither problem.
- `GATE_WIDGETS=0` throughout: the widget sweep (`dev/preview.sh`) did not run.

## What plays: `media.*` over MPRIS2 (2026-12-30)

The baseline's line was `media.state` → `unsupported`, so the desktop had no now-playing anywhere.
`sources/powos-shell/src/media.{h,cpp}` is the service behind it: every `org.mpris.MediaPlayer2.*` on the session bus
- a browser tab, a music player, a phone over Bluetooth through `mpris-proxy` - mapped onto `MediaState`
(`shell/types.ts`) and answered to `media.state` / `media.control` / `media.seek` / `media.output`, with
`"media.changed"` as things move. **No page change was needed and none was made**: `shell/bridge.ts` already calls
those four methods on any native host, so the phone's own `ui/media.tsx` `MediaCard` is what lights up - the same
component, nothing forked. Four lines of dispatch in `bridge.cpp`, one route in `server.cpp`, one line in
`CMakeLists.txt`; everything else is in the two new files.

The mapping, for whoever extends it: `xesam:title` / `xesam:artist` (an array, joined) / `xesam:album`,
`mpris:length` and `Position` ÷ 1e6 for seconds, `CanSeek` / `CanGoNext` / `CanGoPrevious`, `Identity` as `app` and
the bus name's suffix as `package` (what a control names). `actions` is always empty and `output` always null: MPRIS
has no custom actions and says nothing about devices. Players are ordered playing-first, then whichever played last
- Plasma's pick - and the first one's fields are copied on top of `sessions[]` so the older single-session shape
still reads.

**What I saw working** (the binary I compiled, driven through DevTools, against real players on the real bus):
`media.state` returning two sessions with art, title, artist, position and duration; `media.control("pause")`
reaching the player (its own log says `-> Pause`) and the state coming back with `playing: false`; `media.seek`
arriving as `SetPosition` with the right track id; a player appearing and vanishing mid-session, with the card
appearing and going without a reload; `/_media/<id>` serving the cover (`image/png`, 200) and an id nobody handed out
404ing; and the phone's `MediaCard`, unchanged, drawing both sessions -
`/home/powos/.local/src/powos-desktop-work/shots/media-mpris/01-shade-two-sessions.png`.

**What I did not see, and nobody should claim yet**: anything on the desktop's own home. `ui/desktop.tsx` renders
`Home`, and `MediaCards` lives in the shade (`ui/control.tsx`), which no desktop surface mounts - the shot above is
the throwaway instance navigated to `?mode=shade`. Until the panel's status cluster or the control popover lands,
this service is a contract with no face on the desktop. Remote (`http(s)`) cover art is fetched once into the cache
and announced with a second `"media.changed"`; I saw the `file://` path, not that one.

Traps, all of them paid for:

- **The bus daemon is not at the player's object path.** `ListNames` and `GetNameOwner` go to
  `/org/freedesktop/DBus`; a helper that hardcoded `/org/mpris/MediaPlayer2` for every call returned nothing, no
  error, and the shell looked at a bus with players on it and reported `available: false`.
- **`mpris:trackid` is an object path, not a string.** `QVariant::toString()` on it is empty, so `SetPosition` went
  to `.../TrackList/NoTrack` - which a strict player ignores. Read it as `QDBusObjectPath`.
- **A control with no package must use the list's own order.** `media.control("pause")` picked whichever player the
  bus happened to name first until `find()` and `state()` shared one comparator; it paused the player the user was
  not looking at.
- **The 1 s `Position` poll must be earned.** MPRIS never sends Position, so a playing session is read once a second
  - but only after a page has asked for the state once, and never while nothing plays, so a desktop with no media
  surface open makes no bus calls at all.

### Looking at a C++ change at all on this box (`dev/in-container.sh`)

`dev/build.sh` compiles against Fedora's Qt (6.12), the image has 6.11.2, and the fresh binary will not start here:
`dev/offscreen.sh` says so and falls back to the installed `/usr/bin/powos-shell`, which has none of your C++. So a
host change could not be looked at, only compiled. `sources/powos-shell/dev/in-container.sh PORT [worktree]` runs
**your** binary inside the build container with the session bus bind-mounted and DevTools on your port, which is
enough for any host service that talks DBus or the filesystem (media, notifications, power, the store). It is not
enough for anything that needs a surface: offscreen QPA, no layer shell, no GPU.

The trap inside it: **`--userns=keep-id` is not optional.** The session bus checks the uid a client claims against
the socket's peer credentials; a container root claiming 0 while the kernel reports 1000 fails the EXTERNAL
handshake, every DBus call quietly answers nothing, and the whole bus looks empty - which reads exactly like a bug
in your own service. That cost a build.

`sources/powos-shell/dev/mpris-fake.py` is the player side: a real MPRIS2 service with no audio (this box has no
`playerctl`, and installing one would need a unit). Several at once with different `--name` give you the
multi-session ordering, and it prints every call it receives, so a transport button pressed in the page shows up
there as `-> Pause`.
