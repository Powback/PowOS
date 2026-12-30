# Web windows: THE window architecture (Android + Linux, desktop mode)

Status: **design, 2026-10-30; on by default since 2026-11-01** (`powos_web_windows` = 0 turns it off). Docs only; no code changed with this note. Phone: OnePlus Open CPH2551,
SM8550, SDK 36, OxygenOS 16.

The user, 2026-10-30: **"the whole way we integrate windows is still hacky, it needs to be handled properly fully
inside the PowOS web UI"**, and **"native window handling so that we get as little latency between the real window and
the HTML rendering of it, ideally zero copy, and native window movement and native window rendering so tooltips and
other windows render like they would in Plasma."**

Manager spec (mail 63bf5ca241b5 W1-W3, b3b13ff3dc85 Z1-Z4): home's TypeScript owns every window, for Android and Linux
apps. Each window is a DOM element (page, position, size, z-order, PowOS title bar). Its content is the app's own
buffer, which the **system compositor (SurfaceFlinger)** composites as a child surface placed at that element.

| | hard constraint | where this note meets it |
|---|---|---|
| Z1 | zero copy: the app's own buffer composited at its DOM element, frame-synced, ready in the frame the app commits | §1, §2 |
| Z2 | native move/resize: one transaction per frame, the content is never re-rendered, DOM chrome moves in the same frame | §2 |
| Z3 | popups/menus/tooltips/transients are their own surfaces, not clipped to the parent, above it, below PowOS system UI | §3.2 |
| Z4 | input goes straight to the surface, never re-injected by JS, IME on the real window | §3.1 |

**What this note replaces.** It replaces the window integration in desktop mode: the overlay/task-surface path
(§0.2) and, for windows, the KWin-composites-everything plan of `docs/DESKTOP-KWIN-NATIVE.md` (decided 2026-10-28).
KWin stays the Wayland/X server and window logic for Linux clients (focus, xdg protocol, popup placement, Xwayland). It
becomes a **producer of one buffer per toplevel**. It no longer composites the screen that the user sees. **Open
decision for the manager:** confirm that this overrides DESKTOP-KWIN-NATIVE.md §5 phases 1-5. Folded mode is out of
scope here, and `powos_desktop_mode` stays as it is (unchanged).

---

## Web app permissions (2026-11-25)

The user, 11-25: "the apps added automatically dont have microphone permissions etc". A `.pow` web app (WebApps.kt,
synced from PowStation's catalog) runs in `WebAppActivity`, one WebView per site. What it does now:

- **Asks**: `onPermissionRequest` (getUserMedia's mic/camera, Web MIDI sysex) and `onGeolocationPermissionsShowPrompt`.
  Each maps to a kind (WebPermissions.kt: microphone -> RECORD_AUDIO, camera -> CAMERA, location -> FINE or COARSE,
  midi -> nothing). A kind the site isn't allowed yet: PowOS's own dialog ("Allow <app> to use your microphone?"),
  then Android's dialog for what PowOS itself doesn't hold - never silently. DRM ids and unknown resources: refused.
- **Who**: only a frame whose origin is the app's own `.pow` host (or a host under it); anything embedded from
  elsewhere, non-`.pow`, an address: refused without asking.
- **Remembered** per site (key = the app id, the host; launcher key `w:<host>`) in files/webapp-permissions.json
  (WebAppPermissions.kt). The app's long-press menu lists them as "revoke <kind>" (bridge `apps.permissions` /
  `apps.revoke`; gate `webAppGrantsCheck`, shot `web-app-menu-perms`); removing the app from the launcher forgets them.
  Geolocation is answered with retain=false so a revoke applies on the next load.
- Also: file uploads (`onShowFileChooser` -> Android's picker), full-screen video (`onShowCustomView`), autoplay
  (`mediaPlaybackRequiresUserGesture=false`, already).

**Secure context (the decision).** getUserMedia and geolocation exist only in a secure context, and `.pow` is plain
HTTP. Android's WebView has no API to mark an origin trustworthy (Chromium's `unsafely-treat-insecure-origin-as-secure`
is a command-line flag a release WebView reads only when the app/device is debuggable) - not a product path. PowStation
already has the fleet answer: its local CA (`PowStation/bin/pow-local-cert`, name-constrained to `.pow`, leaf certs per
host, served on `websecure` with `local-only@docker`). So:

- PowOS carries the CA's public cert (`res/raw/pow_ca.pem`) and trusts it **only** in WebAppActivity, **only** for the
  app's own `.pow` host, **only** for an unknown-issuer error, and only when the leaf is signed by it, valid now, not a
  CA and names the host (PowCa.trusts, `onReceivedSslError`). Every other host, error kind and the rest of the app keep
  Android's normal TLS checks; nothing is relaxed globally (no network-security-config change).
- WebAppTls opens the app on `https://` when its host answers a HEAD over TLS with such a cert (2xx/3xx/401; Traefik's
  404 = a cert but no websecure router -> stays http), remembered per host and re-checked in the background each open.
  The rest stay on http (no mic there). Moving a site to https changes its origin: its localStorage starts fresh once.
- A site that needs the mic/camera gets `bin/pow-local-cert <host>` + a websecure router. Done for `voiceagent.pow`
  (PowStation 2a67b0d); powmap/mao/powpass/senditt had it already. If the CA is ever rotated, update `pow_ca.pem`.
- HACK (PowStation): Traefik's file watch misses edits made on the Mac (VirtioFS carries no inotify into the VM);
  pow-local-cert now touches the config from inside the VM.

## The host snapshot: the contract (WINDOWS_FIX_PLAN.md phase 2, 2026-11-11)

The host (`WebWindows.kt`) owns which windows exist and their state; the page (`ui/webwindows.tsx`) owns layout. All
the page needs to rebuild its windows lives in ONE host snapshot, so the page can reload at any moment and lose
nothing.

**Read:** `webwindows.list(true)` returns the snapshot object; the page reads only that since plan 2.4 (11-11).
`webwindows.list()` / `list(false)` still answers the bare `windows` array, and the page takes an array answer (a host
from before 2.2, the gate's RL1/GH1 hosts) as "add what's missing" only - no removal, no generation.

```
{
  generation: number,        // bumped on every change below; never goes back within one app process
  windows: [{                // every live web window, Android and Linux
    id, key, label,          // window id; drawer key ("a:..", "l:..", "q:..", "w:..") and name
    display, task,           // its virtual display and app task (-1 = none yet)
    state,                   // "floating" | "minimised" | "pip" | "full"
    live,                    // the app's content shows (placeholder dropped)
    zoom?,                   // content zoom when not 1
    kwin?, ownFrame?,        // Linux windows: KWin's window id; draws its own frame (no PowOS bar)
    failed?,                 // Linux windows: why it is shown as not responding ("webwindows.failed")
    frame?, body?, maximised?, // once the page placed it: CSS px
    layout?                  // the page's own record as it wrote it (a JSON string; plan 2.3, below)
  }],
  pendingLinux: [{           // KWin windows offered to the page ("webwindows.adopt") and not opened yet
    kwin, key, label, ownFrame, alts
  }],
  pages: { [page]: string }  // the page's own record per home page with a tiling or a tab group (plan 2.3)
}
```

**Layout records (plan 2.3):** the page writes them, the host stores them as strings and never parses them.
`webwindows.layout(id, json|null)` sets window `id`'s record (gone with the window); `webwindows.pageLayout(page,
json|null)` sets a home page's. Writing one is not a state change: no generation, no event. The page
(`ui/webwindows.tsx` "plan 2.3") writes only what changed, `LAYOUT_QUIET` (400 ms) after the last change to
`webWins`/`tilings`/`stacks` - a drag or resize writes once, at its end. Window record (`WindowLayout`, `v: 1`):
`page`, `frame {x,y,w,h}`, `restore?` (maximised: the frame to go back to), `untiled?` (tiled: its floating frame),
`scale?`, `minimised?`, `tile? {layout, slot}` (slot = index in its page's tiling), `tab? {ids, active}`. Page record
(`PageLayout`, `v: 1`): `tiling?` (the page's `Tiling`), `tabs` (the tab groups whose shown tab is on it). Records are
in memory only: an app restart starts empty (window ids restart too; keyed records across restarts wait for 2.8).
Since 2.4 the page reads them for the windows a sync ADDS (a reload): the window record's page, frame, `restore`,
`untiled` and `scale`, then each page record's tiling and tab groups whose windows came back (a page that has a tiling
now keeps it). Host-owned state (minimised, full, PiP) comes from the snapshot's `state`, never from the record.

**Change:** `webwindows.changed <generation>` says the snapshot moved on. A change is anything a per-fact event
reports today (`adopt`, `closed`, `failed`, `frame`, `full`, `live`, `pip`, `show`, `state`, `control`), a window
opened or dropped, an offer made or taken. `alive` is no change (it restates the ids every 2 s heartbeat; opens and
drops bumped already). The host emits it (2.4, 11-11) through `WebWindows.ChangedSignal`: every bump queues ONE event
on the main looper (a burst of bumps in one turn = one event), carrying the generation as it is when it goes out, sent
AFTER the per-fact event of the same bump. Never for `moveresize`/`resend`.

**The page's sync (plan 2.4, `ui/webwindows.tsx` `rebuildFromHost`):** the one sync, run on load, on every `changed`
newer than the applied generation, and when the `native` port reconnects (events sent while it was down are lost).
One runs at a time; a trigger meanwhile runs it once more after. A snapshot whose generation is older than the last
applied is ignored. It:
- removes each page window (id >= 0, not a launch placeholder) the snapshot doesn't list - unless the host gave it to
  the page after the snapshot was asked for (an open racing the read);
- applies host facts - `state` (via the `full`/`pip`/`state` events' own handlers), `live` (true only), `failed`,
  `ownFrame`, `task` - only where the fact CHANGED since the previous snapshot and the page differs. So the snapshot
  does exactly what the lost event would have done; a fact the host kept is never re-applied over the page's own
  change still on its way to the host (a minimise just tapped), and a late per-fact event after the snapshot is a
  no-op (both write the same value). Zoom is the page's own call's (no event): never taken back from the snapshot;
- adds the windows it lacks (the layout records above, else the host's last frame on the page on screen);
- adopts each `pendingLinux` offer the page isn't adopting already (a lost `adopt`; the event's and the snapshot's
  adoption share one in-flight guard per KWin id, and a late copy gets "not offered" (-1) from the host).
The per-fact events stay until 2.5 retires them one at a time.

**Real-time events stay events** (no generation, no snapshot): `webwindows.moveresize`, `webwindows.resend` and input.
They are per-frame or per-gesture traffic, not state.

---

## Native-glued windows (2026-11-07): audit, design, phases

The user, 2026-11-07 03:3x: **"windows need to work fucking flawlessly on both android and linux apps and games. like I
should be able to resize it flawlessly with no perf drop and no rendering issues ever, the pages should have the windows
absolutely glued to them like totally a part of their page system not an overlay so that page switching etc works
instantly and 100% natively no race condition in updating window positions or whatever, as native powos web as
possible"**, and **"like idk we had issues with steam menus"**. Board task `native-windows`.

### Audit: every path that moves or resizes a window (evidence, 11-07 03:39-03:50, APK on the phone, read-only)

The model is the Element model below: the page measures each body every frame it changes and sends `w.f`; the host
(`WebWindows.kt` via `FrameSync.next`) moves the app's SurfaceControl on the first window draw after receipt. Host
counters on the phone at f1567 (`PowosWebWindows: w.f ... lag= pf= rx=`):

| counter | value | reads as |
|---|---|---|
| `lag` (window draws between receipt and apply) | 1530 / 34 / 1 / 0 | 97.7 % applied on the next draw after receipt |
| `pf` (window draws between the page frame and the apply) | 1349 / 173 / 34 / 9 of 1565 | **86.2 % on the draw of their page frame, 11.1 % one draw late, 2.2 % two, 0.6 % 3+** |
| `rx` | 6.3 ms (page 3.4 + hop 2.7) | rAF to host receipt |

| path | what moves it | thread of the motion | glued? |
|---|---|---|---|
| page swipe under a finger | gesture.ts `applyTrack` per touch move (`.page-track.dragging`, no transition) | main | yes when the draw after receipt shows that commit (pf0: 86 %) |
| **page settle after release, dock/keyboard page switch** | `.page-track` CSS `transform` transition (`--spring`, ~410 ms) | **compositor** | **no, by construction: the compositor ticks the transform at the draw, a frame after the rAF measured it; the layer trails its page by one frame's travel on every frame of every switch (~60 px mid-slide at 120 Hz)** - fixed by N1 |
| page glass under the tiles | `.page-glass-img` transform transition | compositor | (not a window; must share the track's clock or the glass wobbles) - N1 |
| slide to the PowOS AI page and back | `.home` / `.ai-screen` transform transition, the bar's counter `translate` | compositor | no (same 1-frame trail) - N1b |
| title-bar drag, app's own move (CSD) | DOM state per pointer move | main | as the finger swipe |
| edge resize | DOM frame per move; the app's size paced (RS1: >= 3 frames and 40 ms apart), host `resizeContent` | main | frame yes; content = the app's last buffer anchored top-left until it draws at the new size |
| tile / maximise / restore reflow | `.ww-reflow` left/top/width/height transitions | main | as above |
| open / close | placeholder until live (`liveWhenDrawn`, HACK +250 ms), `webwindows.open/close` | main | - |
| fold / rotate / viewport resize | `resize` -> markDirty; host re-makes layers -> `webwindows.resend` | main | one frame of old geometry possible on the re-make |
| Android popups, menus, dialogs | windows on the app's own VirtualDisplay | - | inside the window by design (§3.2) |
| **Linux popups (xdg_popup, transient X11 menus)** | KWin draws them into the toplevel's buffers (0013), confined to it (0027) | KWin | yes (same buffer), but clipped to the window (Z3 open) |
| **Steam's menus** (Steam / View / Friends / Games) | X11 **override-redirect** `_NET_WM_WINDOW_TYPE_POPUP_MENU`, **no `WM_TRANSIENT_FOR`**, root coordinates next to the button (xprop: 11 such windows, e.g. `312x445+151+148` under "Steam" at `+0+0`) | KWin | **not drawn at all: a task drew only its toplevel's transient tree, an unmanaged window has no transientFor** ("don't appear on click") - fixed by kwin 0062 |
| full-screen games | a real full-screen task on display 0; KWin's direct scanout (0058) | SurfaceFlinger | not a page window (no page to glue to) |
| windowed games (Proton/Wine, native) | a Linux web window like any other | as Linux | as Linux; Wine's menus are untyped override-redirect windows (0062 takes them too) |

### Design options

| option | how | verdict |
|---|---|---|
| A. per-frame JS geometry, apply on the next draw (today) | `w.f` from rAF, `FrameSync.next` | exact for main-thread motion when the commit activates before the next draw (86 %); never exact for compositor-run motion |
| B. bind to `postVisualStateCallback` | apply on the draw the callback names | exact pairing, but the request reaches the renderer after the commit it measured: always >= 1 frame late (10-30: 888 of 932) |
| C. frame-ahead geometry + visual-state bind (N2) | the page sends frame k+1's geometry from rAF k (an animation is a function of time: exact; a finger: applied one frame later), the host posts the visual-state request at receipt, it rides commit k+1 and fires right before the draw that shows it | **exact by construction**, independent of raster/activation time; costs one frame of finger latency on drags |
| D. native drives the page transform | the page hands the track's curve to the host once per gesture | rejected: the WebView still draws the DOM track on its own clock - two clocks again |
| E. the app's buffer inside the WebView's compositor | a video/SurfaceTexture-style import | rejected: no WebView API to import a foreign buffer; a GPU copy and a frame of content latency per window; no direct scanout |
| F. the layer under home's surface (today) | `powos-webwindows` at layer -1 under home's buffer, positioned by transactions merged into home's draw (`applyTransactionOnDraw`) | kept: the right structure; only WHEN each transaction lands is the question |

**Chosen: A with N1 now, then C (N2).** (12-09: C was built, measured worse on the phone, and removed - A with N1
is what runs; see N2 below.) The race on page switching is not the bridge: it is that the page switch runs on
the compositor thread while the window's geometry is measured on the main thread. N1 puts every motion that carries a
window on the main thread, so the measured frame IS the committed frame and the existing next-draw binding holds for
page switches too. N2 then removes the remaining activation-timing misses (pf 1-3: 13.8 %) by construction.

Risks: a main-thread slide stutters when home's main thread is busy (a widget render) where the compositor slide did
not - N1 applies only while a window exists, the tick is cheap (`__ww.tickMs`), and the phone check reads gfxinfo.
The registered properties restyle one element per frame (non-inherited): negligible. N2's frame-ahead finger costs one
frame of drag latency; measure it before turning it on for drags (animations first).

### Phases

- [x] **N1 - page switches on the main thread** (`agent/native-windows`): `html.ww-glued` while any window is on home
  (`ui/webwindows.tsx`); the track and its glass take their place from registered properties `--track-x` / `--glass-x`
  (`shell.css`, `gesture.ts applyTrack`). Without windows the compositor still runs the slide (transform); with one, the
  property itself transitions on the main thread. Audit built in: each sent frame checks `document.getAnimations()` for
  a compositor-run transform/translate/scale/rotate on a window or an ancestor (`__ww.glue`, logcat
  `ww glue: N frames, M off-thread`). Gate `desktops` -> `webWindowGlueCheck`: 0 off-thread frames over a switch and
  back with a window, the body x stepping every frame, the transform path unchanged without one, and a control (glue
  off) that counts the off-thread frames. Phone: `tools/phone/verify/ww-glue.sh` (swipes on an empty spot, the glue
  lines, the host's pf over the run, gfxinfo over an edge drag: <= 5 % janky).
  - [x] **N1 main thread kept to the slide (12-09, landed 12-24)**: every frame a transition carried
    a window (~50 a switch at 120 Hz) bumped `windowFrame`, and home re-reported its pull regions (`home.tsx`: a rAF,
    a task, the windows' rects and two bridge calls, `shade.homePull` + `pull.homePull`) - on the main thread the glued
    slide needs for its own frames. Now `webwindows.tsx windowsGliding` (a running CSS transition on a window or an
    ancestor; never an endless animation inside one) holds the report to once at the motion's end; a finger's drag
    keeps its own settle. Gate `desktops` -> `webWindowGlueCheck`: 10 reports over a switch there and back (41 over
    44 frames without it; the check allows 12). Phone: `ww-glue.sh`'s rAF missed vsyncs over the swipes against 11-11's 210 / 899 (owed).
- [x] **Steam menus - kwin 0062 (pkgrel 3.70)**: `AnlandWindowTasks::popupOwner`: an override-redirect popup (menu,
  dropdown, combo, tooltip, or untyped - Wine's) goes to its application's task (same pid, else X11 class; the active
  window's task it opens over first) and is drawn over the window at its place, takes touches (`touchTarget`), leaves
  when X unmaps it. Log `window task N also draws override-redirect ... at RectF(...)`.
- [x] **N1b - the PowOS AI slide on the main thread**: `.home` / `.ai-screen` take their place from a registered
  `--slide-x` (gesture.ts applyTrack), the bar's counter is also its own registered `--bar-counter` (set beside home's
  inherited `--track-counter`, which docksearch/bar still read; `startCountered` seeds it for a bar mounted mid-slide).
  With `html.ww-glued` both transition on the main thread; without windows the compositor runs transform/translate as
  before. Gate `desktops` -> `webWindowGlueAiCheck`: page -1 and back with a window, home on `--slide-x`, the bar never
  on `translate`, 0 off-thread frames, the bar within 2 px on screen every frame.
- [x] **N2 - exact binding (option C)**: while only main-thread transitions move windows (N1's glued slides; no pointer
  down, no resize drag) the page also sends the geometry of its NEXT frame (`ui/webwindows.tsx sendAhead`: each running
  window-carrying transition's `currentTime` + the rAF period, measured, put back) as `w.f ... <page ms> <sent ms> 1`,
  only after the host said `w.ahead 1` (ShellNative, after `w.key`). The host binds it with `FrameSync.ahead`: the
  visual-state request is posted while frame k still commits, so it rides commit k+1 and its callback runs right before
  the draw that shows it - exact whatever the raster time; newest id wins against `next`; 50 ms fallback. The next
  frame's own measure, equal to the prediction, sends nothing; different (a finger came), it goes as a normal `w.f` and
  wins. Host log `ahead=a0/a1/a2/a3`. Gate `desktops` -> `webWindowAheadCheck`: >= 10 predictions over a switch and
  back, median miss (net of the frame's own lateness) < 1 px and <= a quarter of a frame's step. JVM
  `WebWindowsAheadTest`. Phone: `ww-glue.sh` fails under 99 % a0 when 20+ ran (and now also slides to PowOS AI's page).
  - [x] **N2 on the phone, 11-07 (`agent/windows-device-fixes`)**: `ahead: 4 frame-ahead applies, a0..3 = 0/1/2/1` -
    the page sent 341 predictions but its own measure of each predicted frame came out different (120 Hz: rAF dt
    16.7/33/50 ms on busy frames against the 8.3 ms the prediction assumed; median miss 0.32 px), went as a plain newer
    `w.f`, `FrameSync.next` applied it at once and the waiting prediction was dropped as older. Now that measure is the
    prediction's CORRECTION (third stamp `2`, `FrameSync.correct`): it takes the pending prediction's place on the draw
    its visual-state request names (only one whose draw already went falls back to `next`). Host log adds
    `aheadfix=on-draw/late aheadlost= aheadlead= aheadfire=` (ms from the request to its frame's vsync, and from that
    vsync to the callback): the next phone run says whether the request reaches the renderer before commit k+1 at
    120 Hz (rx 8.6 ms ~ one period) - if lead <= 0, predict two frames ahead. Gate `webWindowAheadCheck` counts the
    corrections; JVM `WebWindowsAheadTest`.
  Finger-driven motion still binds with `next` (pf0 86 %): N2b = finger frames one frame ahead (the touch's own
  prediction) once a0 is proven on the phone.
  - [x] **N2 removed, 12-09 (`docs/WINDOWS_FIX_PLAN.md` 1.3)**: the 11-10 A/B on the phone (`ww-glue.sh` on vs off)
    showed prediction OFF is better - missed vsyncs 502 off vs 1554 on, and 0.6 % of predictions hit their draw. Deleted:
    `sendAhead`/`sampleAhead`/`scoreAhead` and `__ww.ahead`/`__ww.aheadOn` (page), `geometryChannel.ahead` and the
    `w.ahead 1` offer (`apps/port.ts`, ShellNative), `FrameSync.ahead`/`correct`/`aheadLag` and the third `w.f` stamp
    (`WebWindows.aheadKind`, `debug.powos.ww_ahead`), the host log's `ahead=`/`aheadfix=` fields, gate
    `webWindowAheadCheck`, JVM `WebWindowsAheadTest`, `ww-glue.sh`'s `WW_AHEAD` A/B and `ahead` verdict. The glued path
    is exactly the prediction-off path: every `w.f` goes to `FrameSync.next`. N2b is dropped with it.
- [x] **N3 - Linux popups as their own surfaces (S7)** (12-27 on the phone: ww-popups, ww-popup-x11 PASS): popups and override-redirect windows of a web window exported
  as their own surface ids, layers under the window's container (not its crop) with a positive layer, placed against
  the screen: a Steam menu longer than the window is no longer cut.
  - [x] **N3a - KWin exports them, the app records them** (kwin 0063, pkgrel 3.71, `agent/native-windows-n3a`): the app
    says `web <id> <mode>` (cap `web`) from each Linux web window's consumer start (`WebWindows.startConsumer` ->
    `WebWindowSource.webPopups(kwin, 1)`). Mode 1: every popup the task draws (`isPopupWindow()` - xdg_popup, X11
    menus/tooltips/combos - or 0062's override-redirect windows; never a dialog) is ALSO a surface of its own: KWin says
    `popup <id> <popup-id> x y w h` (task buffer px against the task's viewport top left, so the app places it at its
    body + (x, y); the popup's own px; again on every move/resize of it or its window) and `popup-gone <id> <popup-id>`
    (closed, the task stopped drawing, or went). The popup's buffers come like a window's: the consumer says hello on
    the daemon with `<popup-id>`, KWin draws only the popup into them (clear around it, never direct scanout). The task
    still draws it, so nothing on screen changes. Mode 2 (N3b): exported only, the task leaves them out. A popup surface
    is an `AnlandWindowTask` of its own kind (its parent's child: no desktop move, decoration, resize, shown flag); its
    input is dropped (HACK, N3b). App: `PopupLog` (log-only consumer: offscreen ImageReader, logcat `PowosPopups`:
    `popup P N at X,Y WxH (#k)`, `popup N buffer #b ...`, `popup-gone P N: ...`, `popup N insane: ...`), JVM
    `PopupBookTest`. Phone: `tools/phone/verify/ww-popups.sh` (queue; opens Steam's menus by X clicks on its menu bar,
    asserts KWin's `exports popup N`, the popup line's size/place against the X window's x the window's scale, a buffer,
    and `popup-gone` after Escape). Daemon limit: `MAX_PAIRS 16` surfaces (andromarchy.c) - a menu takes one while open.
  - [x] **N3b - the app shows them** (kwin 0064, pkgrel 3.72; `WebWindowPopups.kt`): with a KWin that has cap
    `popup-area` the app says `web <id> 2` (KWin no longer draws them into the window) and each `popup` is a buffer
    layer of its own on home's surface ABOVE home's buffer (`LAYER` = FULL_LAYER + 1: over the page and a full-screen
    window) - not under the window's container: that is cropped to the body and sits under home's buffer, so the page
    would hide a menu's part outside the window. Placed at body + (x, y) x the body's scale in the SAME transaction as
    its window (`WebWindows.place` / `fillScreen` -> `popups.place`), so it moves with its window and page on the frame
    that moves them (N2's binding); cropped to the screen only; hidden with its window; re-attached with home's surface
    (`fullAgain`); re-made when it grows past its buffers. KWin places xdg_popups in the screen around the window
    (`popup-area <id> l t r b`, task px, sent when the window's place changes, at most every 100 ms + the last one)
    instead of the task's area (0027). Input: a DOWN on a popup layer is its window's whole gesture (`popupGesture` ->
    `linuxClaim`, the page never sees it; KWin's task finds the popup under the finger, outside the window too); a DOWN
    elsewhere with popups open says `dismiss <id>` for each window not under the finger (KWin: popup_done for
    xdg_popups, Escape for an X11 menu) and the page keeps the touch; a touch on the window's body is KWin's own
    dismissal (it now walks the exported popups too). Touch only: the phone has no hover pointer on this path. JVM
    `WebWindowPopupsTest` (placement past the window, screen crop, scale, the area, its throttle, the wiring);
    `ww-popups.sh` with kwin 3.72+: each menu's layer up and KWin's surface live, then Steam's window made short (edge
    drag, put back) so a menu is taller than it - its part below the window changed on screen (>= 40 % of samples), a
    swipe from that part is the window's (host log), a tap on an empty spot of the page closes it.
  - [x] **N3c - below PowOS's own surfaces, 12-09** (§3.2 "popups stay below every PowOS system UI"): the popup
    layers hang ABOVE home's buffer, so the switcher (home's own page) could not paint over them as it does over a
    window's body - an open Steam menu stayed over the switcher's cards, since `WebWindows.rootShown` hid the root and
    the full-screen containers but not the popups. Now `rootShown` holds them in the same transaction
    (`WebWindowPopups.hold` -> `PopupPlace.visible`) and says `dismiss` to each window that had one open (focus left,
    as in Plasma). JVM `WebWindowPopupsTest.heldPopupsHideUnderTheSwitcherAndClose`. Phone check owed (no device run
    yet): `ww-popups.sh` with a Steam menu open, swipe up to the switcher - no popup layer shown over the cards (dumpsys
    SurfaceFlinger `powos-ww-popup-*` hidden) and KWin logs the popup gone; back on home the menu stays closed.
  - [x] **N3d - in-DOM overlays over windows, 12-09**: a panel/menu home's page draws over a window (tile menu, long-press
    menu, sheets) opened by a touch was safe (the DOWN off the popups already says `dismiss`), but one opened without a
    touch on home (a key, a voice/AI or system event) stayed under an open popup layer. Now the page has ONE overlay
    state (`state.ts overlayOpen`: the same list Back closes - presentation, session, PowOS app, settings screens,
    notification panel, menu, folder, tile edit, edit mode, PowOS AI's page, the drawer) and sends `w.o 1|0` over the
    native port on each change (and again to a new port); the host (`WebWindows.overlayCommand`) holds the popups with
    the switcher's `WebWindowPopups.hold` - now per holder (`PopupHolds`: `switcher`, `page`; shown again when the last
    lets go, `dismiss` only as the first holds) - and a page reload releases the page's hold. Gate scene
    `ww-overlay-hold` (each open/close path sends exactly one `w.o 1` / `w.o 0`, none on a hand-over), JVM
    `WebWindowPopupsTest.aPageOverlayHoldsAndDismissesPopupsAsTheSwitcherDoes`. Phone check owed: `ww-popups.sh` with a
    Steam menu open, then open the notification panel / settings by a key or `screens.open` (no touch) - host log
    "its popups hidden under a page overlay: dismiss", `powos-ww-popup-*` hidden in SurfaceFlinger, KWin logs the
    popup gone. Not covered: windows of their own over home (shade, launcher overlay, lock face) are above home's
    surface already. Next: transients as web windows of their own (§3.2) and Android popups (R8, research).
- [x] **N4 - resize with no drop** (12-27 on the phone, shell 74d77aa8d, 5 rounds an app: median 0-4 missed vsyncs a way for kate, dolphin and calc against 5; one 50 ms gap in 76 drags): the frame follows the finger every frame (today); Android: VD resize paced as RS1,
  last buffer anchored; Linux: screen-sized buffers (no allocation per step). Gate the frame stats: gfxinfo janky <= 5 %
  over `ww-glue.sh`'s edge drag, KWin's `window task N frames` commits ~= drawn during it.
  Bench + gate: `tools/phone/verify/ww-resize.sh` (Kate, Dolphin, Calculator; edge and corner drags; shell missed
  vsyncs from SurfaceFlinger latency = 0, no blank frame in a screenrecord of the body, KWin commits = drawn, host
  relayouts, KWin's configure->commit; and no layer of a closed Linux window left).
  Found 11-07: a closed Linux window's BLAST layer (`[BBQ] powos-ww-N-linux`) stayed alive for good - its consumer's
  stop joined an event thread stuck in `recvfrom` (`poll_output_event`: blocking peek + `recv_all` of this side's event
  size, and a window consumer never read past a clipboard event's text, so the stream lost its framing). Fixed in
  `display_consumer.c` (non-blocking, whole messages by the header's size) and `native_consumer.c` (window consumers
  read past the clipboard text); native test `engine/src/test/native` case 6.
  Bench validity, 11-08 16:51 run (the tip with RS5b): its stats lines measured the wrong window. Steam's window (z
  top after the first press) covered Kate's, Dolphin's and Calculator's east zones - RZ7 passes a zone press over
  another window's frame on to that window, so every "edge" drag raised/scrolled Steam (kate 3 shell frames, "1
  missed"), and "kate corner" (112 frames, 44 missed) was STEAM resized from its bottom edge (host: "window 1: resize:
  15 relayouts"). The "~1 s hitches" (max 884-1251 ms) were idle gaps (>100 ms, nothing to draw) in the max column, not
  hitches. ww-resize.sh now places the window under test at the work area's bottom right, checks a press on the zone
  is its resize (RZ7's own test), starts the way back where the zone IS, FAILs a drag that didn't resize, and prints
  the longest gap IN motion. Steam (FEX) resizing at 44/112 missed vs Calculator 9/121 is the next lead: the Linux
  client's relayout CPU against home's renderer.
  Attribution, 11-09 (from the 16:51 run's own SF --latency columns: queued, presented, GPU-done): of its 76 missed
  shell vsyncs, 60 had home's buffer GPU-done >= 2 ms before the vsync it missed ("held": kate corner 28/44, dolphin
  corner 18/18, calc corner 9/9, calc edge 5/5) - the shell's layout/paint/render was NOT the late layer; its frames
  waited 20-52 ms queue->present (3-6 vsyncs, growing through the drag = SF taking fewer than it was given). The 16
  "late" ones are the gesture's first/last frames. An older window trace (window-core 10-27 calc+glass) shows SF
  GPU-composites 360/361 display frames with a window open. ww-resize.sh now splits each way's misses into late/held
  and records each way under perfetto; `resize-trace.py` prints SF's own per-frame jank types for home's layer and
  the display frames (App Deadline Missed vs SurfaceFlinger GPU/CPU vs Display HAL), the GPU-composited count, SF/
  RenderEngine slices and CPU per process over the drag, and one verdict. The fix waits for that verdict on a valid
  run (the 16:51 one measured Steam; every rerun since SKIPped folded/dozing).
  11-10: no traced run yet - job 20261109-111820 (all three apps, 300 s) has not had a phone window. The untraced 16:51
  run already took ~300 s for three apps; a perfetto trace per way adds to that, so the traced run goes per app
  (`env WWR_APPS=kate|dolphin|calc ww-resize.sh`, one job each) to get a verdict, not a timeout. Leads to check
  against the verdict before changing anything: window layers carry `setCornerRadius` (WebWindows.cornerRadius) and
  home carries blur regions (GlassBlur) - both force SF client (GPU) composition on most HWCs, matching the 360/361
  GPU-composited frames of 10-27; and `linuxResize` sets the content layer's buffer size per relayout.
  12-09 attribution (no device run; the first VALID traced Kate run, 12-01 09:44 on c9402916, `kate-edge-in.pftrace`
  read with trace_processor): 87 missed over the edge drag (44 in, 43 out; 29+25 "held", 15+18 "late"). The shell's
  renderer main thread is over a 120 Hz frame on most frames: `ProxyMain::BeginMainFrame` median 9.4 ms, 51 of 96 over
  8.3 ms, max 35 ms. Per frame: rAF callbacks (`ExecuteFrameCallbacks`) ~2 ms avg, up to 10 ms; ~108 forced layouts
  (`Document::UpdateStyleAndLayout` 10390 calls, cheap each - the gate's glass pass shows the same 100 reads a move);
  ResizeObservers ~1.4 ms (2 rounds a frame); paint 1.3-2 ms, up to 17.5 ms (re-raster each frame: 204 RasterTasks).
  Home's RenderThread `WebViewFunctor::drawGl` avg 5 ms, max 38-54 ms with `GPU completion waitForever` 509 ms over the
  1.8 s drag: the GPU is shared by home's draw, SF's client composition (106/106 display frames GPU-composited) and
  Kate/KWin's relayout. So both leads hold: the page's per-move work is ~4x the gate's desktop numbers (workP50 2-3 ms
  there) and does not fit 8.3 ms on the phone, and SF GPU-composites every frame. Next: (1) a phone trace with V8
  sampling (`v8.cpu_profiler`) to name the rAF callbacks beyond `tick` (glass measure, reachSoon); (2) A/B the window
  layer's `setCornerRadius` 0 during a resize (does SF go back to HWC?). The 12-05 run is not evidence: an external
  display (LG TV) was attached and the drags didn't resize. The 12-03 emulator "kate: no web window within 30 s" was
  the emulator having no Linux session (ww-resize is `lanes: phone`, `needs: kwin`; it ran as a --try-emu trial) -
  ww-resize.py now reports a device without KWin as not judged instead of a 30 s FAIL.
  RS9 (12-09, page side of that trace): a resize move reads no layout. The ~100 reads a frame were nativeglass.ts's
  measure, run every frame of the drag although RJ2's pause sends no region: paused, the glass loop stopped (until
  12-25: RJ2 is gone, the glass stays on through a drag - WINDOWS_FIX_PLAN). The other 11 were the handler's clamp/work area (`renderLayout`, `clampPlace`): the
  page's layout is read once at the drag's start and held to its end (`holdLayout`; a screen resize re-reads it). Gate
  `ww-resize-cost`: reads a move 11 / 100 (glass) -> 0 / 0, now asserted (RS5_READS 0, both passes); script a frame
  1.13 -> 0.81 ms with the glass. Still per move: the window tick's own reads in its rAF (pace's offsetWidth,
  geometry's rects) - on the phone input comes before rAF, so those are the one forced layout a frame left; the title
  bar (110x) and size label (120x) repaint (small layers, 4% / 1%).
  RS10 (12-09): the window tick's reads run after layout through a resize drag - `pace` and `geometry` in a
  ResizeObserver callback (webwindows.tsx `measureAfterLayout`, as nativeglass.ts measures), the "w.f" still this
  frame's. Gate `ww-resize-cost` now dispatches each move in a task BEFORE its frame (the phone's order; the old order -
  the move inside a rAF after the tick's - hid the tick's forced layout) and counts forced layouts with a probe at the
  document's start (`rs10Probe`: every layout read, forced when a MutationObserver saw a write since the last layout);
  asserts 0 forced over the drag and the glass measured 0 times (RS9). The probe found one more: home.tsx's full
  pull-region walk (~1000 style reads), set off by the drag's start (its shadow slices reshape home), ran in a timer
  task after the next move's writes - home's `afterLayout` now runs in a ResizeObserver callback too (was rAF + a task),
  and the reshape timer and the scroller top-crossing report go through it. Gate: forced 2-3 a drag -> 0. The size
  label's text is written only when its number changes. Left: the title bar's repaint a move (its width changes: compositor-only needs a bar sized once for
  the drag, clipped, controls translated) and the label's one repaint a move its number changes.
  TB3 (12-09): the title bar is compositor-only through a resize drag. At the drag's start (webwindows.tsx `barHold`)
  the bar's surface moves to its `::before` at one fixed width (the work area's, `--ww-bar-w`) under the bar's own
  overflow clip; the bar paints nothing itself, its label keeps its start width, label and controls are layers of their
  own (the controls follow the frame's edge by layer offset). A `clip-path` on the bar was tried first and measured: a
  clip-path change repaints its element every move (113x), an ancestor's overflow clip does not. Lifted bars only (the
  solid surface; LH1), which is every resize of the top window. The size label is a fixed box (`contain: strict`,
  tabular digits): its own 1% layer, once a move its number changes. Gate `ww-resize-cost` asserts both (TB3: bar layers
  <= 6 paints a drag - 113 -> 7 over two drags; label <= moves + edges and <= 2% of the page).
  WG1 (12-12, ww-glue.sh on b9de1bdc, the first run with RS9/RS10/TB3: "11.71% janky frames (want <= 5)", 39 of 333,
  p90 16 ms; the same task's 11:36 FAIL was ww-popup-x11, a popup check, not this drag). Down from 24% (12-01, before
  RS9-TB3) but not attributable: the check printed one process-wide gfxinfo line (home's window together with the
  status bar, edge handle and verify pill windows) and no trace was taken. Ruled out offline: the 9-slice pieces
  (gate: 5 paints a pass, all at snap toggles - a longer-sliced, only-shrinking strip changed nothing) and SF
  composition (the 11-10 RJ3 A/B: square corners gave nothing; the OEM wallpaper is CLIENT anyway). Now ww-glue.sh
  drags the focused window (was the last in the DOM, not its z), measures each way alone, judges home's own "Window:"
  block, saves framestats and splits late frames by stage (`gfx-stages.py`: start/ui/sync/render/swap/gpu) and prints
  the host's LH1 lift / relayout lines - the next FAIL names the stage to fix.
  Page side, 11-08 (RS5, gate `ww-resize-cost`, four windows, the top one's corner dragged; `GATE_PROFILE=1` prints the
  trace's self ms and style invalidations a move): renders read no layout per window (79 -> 11 reads a move); the
  windows under the dragged one no longer re-render for their masks (WebWindowsOn's `cutAll` writes them after the
  render); `[style*=...]` selectors are gone from shell.css (one made every inline style write - the frame and shadow
  each move - restyle every `.tile` under it: the window bars, home's widgets; restyle 4.6 -> 1.8 ms a move at 4x
  CPU); the glass reads each window's rect once a measure, not per surface (its measure 1.7 -> 0.5 ms); the tick reads
  shared ancestors once for all windows. Host side: the app's relayouts were already paced (RS1: >= 3 frames, 40 ms;
  the final one on release) - the frame follows per move, the app's size at most 25 times a second.
  RS5c (11-08): a resize move renders nothing (`resizeLive`): the dragged WebWin takes its frame in place (no webWins
  write, so neither page's PageUnder/WebWindowsOn nor the window's tree re-render), and the move writes the frame's and
  shadow's boxes, the outline's size text and the masks (lower windows', the page content's) to the DOM; the drag's end
  commits one render. LH1 (11-11): the masks no longer follow - for the drag the top window's app layer is lifted
  over home's buffer (`WebWindows.lift`, the "w.f" <resizing> word 2/3), its hole leaves the masks once at the start
  and comes back exact once at the end; the bar is solid and the size label in the bar meanwhile (WINDOWS_FIX_PLAN 0.5).
  Renders a move 16 -> 0 (a snap change still renders the window: its outline class); gate trace
  at 4x CPU: AsyncTask Run (Preact's render task) 50.8 -> 10.9 ms, restyled elements 20 -> 6 a move. Maximised frames
  and zone heights near the system strips take the old path (a render).
  SH1 (11-23, the user: "The shadow is not positioned correctly when I'm resizing a window"): RS6's 9-slice pieces are
  placed from the shadow element's box at the drag's start, but any render mid-drag (a snap, the grips' fade, and every
  move whose zone heights change near a system strip, which takes the render path) wrote the LIVE box onto that element
  (pieces shifted by the drag so far on an n/w drag, for the rest of the drag) and a rendering move never moved the
  pieces at all (the shadow stayed where it was, e.g. the bottom row a strip-reach below the frame). Now WindowShadow
  renders the slice's box and "sliced" class while sliced, a rendering move moves the pieces too, a remounted element
  or a box too small for the corners gets the whole shadow, and a drag's start drops any stale slice. Gate
  `ww-shadow-track`: real touches on all 8 zones, out / into a strip's reach / in to the smallest window / out, with
  forced renders mid-drag; every move each piece's box and its caster's edges against the frame (1 px).
  SH2 (12-05, the user: "When I resize a window, the shadow ... goes like a little bit outside the window"; 12:53
  screenshot over Steam): SH1's geometry was right - the PIXELS weren't. `.ww-shadow > div` styled the whole shadow's
  caster and ALSO each 9-slice piece, and `.ww-shadow.focused > div { box-shadow: --lift-window-focused }` (0,3,1) beat
  the pieces' `box-shadow: none` (0,2,0): through a resize (always the focused window) every piece cast its own full
  shadow round its own square - a tiled box of hard-edged tints one SHADOW_PAD wide around the frame (on the phone's
  bright wallpaper it read as a lighter box past the window; measured: its edges exactly frame + 64 CSS px at dpr
  2.7625, its inner seam the corner piece's). Found by holding a resize on the emulator over a flat grey page and
  reading the pieces' computed style. Now the caster has its own class (`.ww-shadow-cast`) and the piece rules can't
  meet it. Gate `ww-shadow-track` also asserts each piece casts nothing of its own; it only compared boxes before.
  RZ8 (ww-shadow.sh 11-23 on f785d92e: n and s resized the Calculator, w, se and nw did not): Chrome lay under the
  Calculator's west zones and RZ7 passed every zone press over another window's frame on to it - w and nw raised
  Chrome. Now RZ7 passes on only a press on another window's BAR (its buttons, a bar tap's switch: the cascade case);
  over a lower window's body the zone is the top window's (a drag resizes it, a tap still raises the one below). Gate
  `ww-handles-unfolded`: all 8 zones by a real touch (CDP), out and in, alone and over a lower window under the west
  zones (failed on the old code: w/nw over it). The check's s drag went past the screen's bottom (its way back began
  off-screen and typed into the app): its finger now stays on the screen, and each drag logs what the grab point hits.
  se's failure there did not reproduce in the gate (passes alone and over the lower window): the requeued check's hit
  line says what its grab point lay on.
- [x] **N5 - games** (menus: ww-popup-x11 12-27; six Steam games resize in their window: game-resize 12-25..12-27; their frame rates are the games' own board tasks): windowed games are Linux windows (N1-N4 apply); full screen stays the direct-scanout task. Check:
  a windowed Proton game's menu (untyped override-redirect) shows (0062), fps x/120 unchanged by N1.

---

## 0. What exists (verified in code, worktree base `debd259f`)

### 0.1 Web windows v0 (ee5f776d, behind `Settings.Global powos_web_windows`, default 0)

- `shell/ui/webwindows.tsx`. `webWins` signal, listed bottom first (`:28-29`). `openWebWindow` runs only on the wide home
  for `a:` (Android) keys (`:45-57`) and is called from `state.ts:411-415`. Windows render inside their page's element
  (`grid.tsx:1183`, `WebWindowsOn`), so they slide with the page. The title bar drag goes through DOM state
  (`:131-171`). z = `20 + index` (`:203-218`).
- Geometry: each element runs a rAF loop that sends its body rect over the **async `call` bridge** whenever the rect
  changes (`:90-115` → `bridge.ts:283` → `ShellBridge.kt:244`). This is **not frame-synced**.
- `WebWindows.kt`: one `VirtualDisplay` per window (`:220-221`, flags `PUBLIC|OWN_CONTENT_ONLY|DESTROY_CONTENT_ON_REMOVAL`,
  `:336-337`). Its output surface belongs to a **`SurfaceView` added behind the home WebView** (`:117`), and the DOM body
  is an unpainted hole. `place()` sets `view.x/y` and calls `display.resize(w,h,dpi)` on every size change
  (`:127-153`). Launch: `ActivityOptions.setLaunchDisplayId`, falling back to root `am start --display` (`:249-266`).
- Input v0: the DOM `Body` forwards pointer events from JS (`webwindows.tsx:173-201`) to `input()`. That calls
  `InputManager.injectInputEvent` through reflection and falls back to **root `input` with one process per event**
  (`WebWindows.kt:164-188, 303-323`). PowOS does not hold INJECT_EVENTS (`EdgeGestures.kt:49-51`), so expect the root
  path. Only single-pointer events are sent: `MotionEvent.obtain` with one pointer, `:174`.
- IME v0: `setDisplayImePolicy(displayId, FALLBACK_DISPLAY)` through reflection (`:269-277`). The result is logged and
  not yet confirmed on the device.
- Known HACKs in the class note (`:48-53`): input is coarse; z-order has only two levels (`setZOrderMediaOverlay`,
  `:156-160`); there is no "closed" signal when the app finishes its own task.
- Linux apps are not supported in v0.

### 0.2 The overlay / task-surface path (frozen per W1; retired after §4 passes)

- `WindowFrames.kt`: PowOS title bars are `TYPE_APPLICATION_OVERLAY` windows over Android freeform tasks (`:25, :58`),
  kept on the task by a task-stack listener.
- `FreeformTasks.kt`: reflected `resizeTask` and the task-stack listener (`:9-12`). Off-page windows are hidden in WM
  through `away()` → `TaskLeash.setHidden` and are not focusable (`:282-296`; `TaskLeash.kt:349-363`;
  `PageSlide.kt:368`).
- `TaskSurfaces.kt`: task leashes taken from WM Shell transitions, hidden and shown per page (`:26-70`).
- Linux floating windows run as `PowosWindowActivity` tasks plus kwin patches 0013-0039
  (`targets/android/docs/powos-window-tasks.md`).
- This path has two window worlds (WM for Android tasks, our DOM for chrome), and the bug classes come from that.
  Examples: off-page minimising (the Broforce incident on 10-30, mail f3753779ed30), title bars drifting, popups
  confined to tasks.

### 0.3 Native glass: the frame-sync mechanism to reuse

- The page measures its regions and tags each set with a frame id: `b.f <id> <regions>` over the native port
  (`nativeglass.ts:494-503`).
- The host waits for `WebView.postVisualStateCallback(id)`, which fires once the next draw contains that DOM state. It
  then puts the transaction on that draw with `AttachedSurfaceControl.applyTransactionOnDraw`
  (`GlassBlur.kt:270-322, 410-424`).
- Result: the compositor-side change and the page's pixels land on the same frame.

### 0.4 Linux toplevels reaching Android today

- The display daemon (`engine/native/andromarchy/andromarchy.c`) pairs one consumer with one producer per **surface id**.
- The Android side **dequeues gralloc buffers from an Android `Surface`, dups their dmabuf fds and sends them to KWin**
  (`native_consumer.c:114-170`, `collect_dmabufs`). KWin renders into those buffers and Android queues them.
- `PowosWindowActivity` gives its `SurfaceView` surface to `Native.nativeStartWindow(surface, id, bufW, bufH)`
  (`PowosWindowActivity.java:481`).
- Buffers can be larger than the window, and `nativeSetWindowCrop` shows only part of them. This allows a live resize
  without allocating new buffers (`Native.java:40-48`).
- Touch and keys go to KWin natively, never through JS: `nativeSendWindowTouch/TouchFrame/Key`
  (`PowosWindowActivity.java:611-656`). KWin delivers them to the surface under the point
  (`SeatInterface::notifyTouchDown`, powos-window-tasks.md).
- KWin side, kwin 0013 `AnlandWindowTask` (`anland_window_task.cpp`):
  - Renders the window **and its popups** into the offered buffer with `ItemRenderer::renderItem` (patch line ~686).
  - Sends `framePainted` (~700).
  - Keeps rendering while offscreen through `refOffscreenRendering` (~486).
  - Moves exported windows to a hidden "Android tasks" desktop, so the KDE desktop neither paints them nor sends them input.
- kwin 0027 confines popups to the task area (`Workspace::setPopupAreaHandler`).
- The control channel is `WindowTasks.java:19-27`: `open/close/title/decor/move` from KWin, `closed/focus/hello` to it.
- Text input: `SystemIME.java` (a 1x1 EditText whose ForwardingInputConnection sends text to KWin) plus kwin
  0010/0012/0016 (the Android keyboard follows text focus).
- Keyboard button (11-26): a Linux window's bar (and its full-screen bar, TB2) has a keyboard button
  (`kbfit.ts hasKeyboardButton`, `webwindows.keyboard` -> `WebWindowSource.toggleKeyboard`): Android's keyboard up
  typing into that window's consumer, or down, whatever KWin asked. X11/Wine fields give no per-field focus: Wine keeps
  IBus's XIM focus on the whole window, so a game window's asks are held (`TapKeyboard.setGame`) and the EA app's code
  field (Proton, `steam_app_<id>`) raised nothing. The button is the sure path; auto-show stays where a signal exists.
- `sources/powos-shell/src/desktops.cpp` maps KWin's VirtualDesktopManager over D-Bus (`:11-37`). That is the
  powos-shell (KWin desktop) host and is **not on this path**.

**A launch never routes into Plasma (2026-11-08).** With web windows on, a Linux launch that powos-open-task didn't
show as a task (status `desktop`) does not bring the Plasma desktop up (`Runtime.showDesktopFor` /
`desktopShowsLaunch`: only with web windows off or in desktop mode): KWin exports every new window over the
window-tasks socket itself and home's page makes it a web window. Before, the desktop came up over home and KWin kept
the new window on it ("stays on the desktop") - the user: "it just opens the version on the Plasma desktop instead of
as an app natively". Trigger on the phone: the session D-Bus was restarted under a running KWin (16:10, a manual
`setsid dbus-daemon`), so `org.kde.KWin` was gone from the bus and every launch said `desktop`; powos-open-task now
detects that (KWin running > 30 s, no `org.kde.KWin` owner) and starts the command at once instead of waiting 30 s.
Real fix of the trigger: the session restarts KWin with its bus (or never restarts the bus alone).

**A drawer tap opens full screen (2026-12-01, board apps-tapped-in-the-drawer-open-as-a-small-window).** The user
11-30: "Apps tapped in the drawer open as a small window, not full screen". Every unfolded launch was a web window
(DW1), the launcher drawer's taps too: in-page `state.ts launch -> openAsWebWindow`, from the launcher overlay
`ShellBridge.launch -> launchOnHome -> "webwindows.launch"`. Now a launch while the apps panel is up
(`state.ts drawerFullScreen`: cells, A-Z lift, folders, search rows) asks `fullScreen` for Android (`a:`) and web
(`w:`) apps with no web window yet: `apps.launch {fullScreen}` -> `ShellBridge.launch` skips `launchOnHome`
(`hasWebWindow`) -> `AndroidApps.open` with `Tasks.fullScreenOptions` + `FullScreenLaunch.mark` (WindowFrames' adopt
leaves it full screen). An app with a window comes back in it; Linux apps keep their placeholder window (KWin's
toplevel); a window comes from dragging the app out. Dock/home launches stay windows (DW1). Check: gate `desktops` DF1.

**Plasma dragged out = Plasma in a web window (2026-11-26, board dragging-plasma-out-of-the-launcher-opens-it-in).**
Plasma (`l:org.powos.plasma`, `App.desktop`) carried out of the launcher or the dock onto unfolded home took over the
whole screen ("desktop 1", home stopped): the drop went `dockout.tsx dropOut -> openWindowAt -> linuxWindow ->
linuxPlaceholder -> apps.launch`, and `Runtime.launch` opens `PLASMA_COMMAND` as `showDesktop()` (MainActivity full
screen). Now a drop opens it like an Android app: `dockout.tsx openDesktopPlaced -> openWindowAt(.., desktop) ->
desktopWindow -> openHost` -> host `webwindows.open` for Plasma's key (no KWin id) -> `WebWindows.openDesktop`:
MainActivity on the window's display (its running task moved in, else launched there; one desktop window, a second drop
fronts it). KWin's output follows MainActivity's surface (`surfaceChanged -> startNative`), so a resize re-lays Plasma
out at the window's size. MainActivity off display 0 does not count as "the desktop on screen"
(`MainActivity.countShown`): KWin stays at `desktop 0` / `export-new 1`, so windows opened from home - or from Kickoff
inside that window - become home's web windows, and launches don't bring home in front of it (`Runtime.homeFirst`). A
tap still opens Plasma full screen (`state.ts openAsWebWindow` declines `App.desktop`); folded / setting off a drop
opens it as the tap does. Check: gate `dock-dragout-plasma`.

**Key reuse:** the Linux producer already writes one toplevel into Android-owned buffers with no CPU copy. Web
windows only change *whose* Surface that is: a child of home's surface instead of an activity's own.

---

## 1. Surfaces in

All window content becomes **`SurfaceControl` children of home's window surface**. Nothing is a View.

**Tree.** For each window, a bufferless *container* SurfaceControl hangs under home's root, created with the public
`SurfaceControl.Builder().setParent(...)` and parented through `View.getRootSurfaceControl()`/`buildReparentTransaction`
(public, API 33). Under each container:
- a *content* SC, cropped to the DOM body;
- one SC per popup (§3.2), without that crop.

Content sits below home's own buffer (negative layer, the same way SurfaceView does it), so DOM painted over a window
covers it. The hole stays unpainted.

### 1.1 Android apps (one VirtualDisplay per window)

| step | status | API |
|---|---|---|
| VD per window, app launched on it | **exists** (`WebWindows.kt:220, 249-266`) | `DisplayManager.createVirtualDisplay`, `ActivityOptions.setLaunchDisplayId` |
| VD output = `Surface(contentSc)` instead of a SurfaceView | missing (S1) | `Surface(SurfaceControl)` (public, API 29) |
| **Zero copy:** show the VD's own layer tree, not its composited output. A mirror of the display reparented under the container: SurfaceFlinger then composites the **app's own buffers** at the element, in the same frame the app commits | missing (S3) | `IWindowManager.mirrorDisplay(displayId, outSc)`, hidden, checks READ_FRAME_BUFFER. PowOS holds that permission through the recents role (`AndroidManifest.xml:44`) and already uses its sibling `mirrorWallpaperSurface` the same way (`WallpaperBackdrop.kt:15-27, 172-177`) |
| 120 Hz on the VD | missing | `VirtualDisplayConfig.Builder.setRequestedRefreshRate` (API 34) |
| closing when the app finishes its own task | missing (`WebWindows.kt:52-53`) | task-stack listener on the VD ids (FreeformTasks already registers one) |

Without the mirror (S1-S2), SurfaceFlinger composites the app into the VD's buffer (one GPU pass) and that buffer is
latched in the next frame. That costs one GPU copy plus up to one frame. S3 removes both. **Unknown U1:** whether
apps keep drawing on a VD whose output surface is null or tiny while it is mirrored. AOSP ties the VD's display state
to having a surface. See R1 for the de-risk and fallback.

### 1.2 Linux apps (one buffer per toplevel from KWin)

| step | status | API |
|---|---|---|
| KWin renders one toplevel into Android gralloc buffers (dmabuf fds over the daemon socket) | **exists** (kwin 0013, `native_consumer.c:114-170`) | anland protocol |
| consumer Surface = `Surface(contentSc)` under home, not `PowosWindowActivity` | missing (S6) | `Native.nativeStartWindow(Surface(contentSc), id, screenW, screenH)` unchanged |
| KWin told the window is a **web window**: client area only (PowOS title bar), popups not confined (0027 off for it), popups exported separately (§3.2) | missing (S6/S7) | new control word `web <id> 1` in `caps`/`open` (WindowTasks protocol) |
| client's own dmabuf handed straight to SurfaceFlinger (true passthrough) | **research, not in the slice** | no public dmabuf→AHardwareBuffer import (`AHardwareBuffer_createFromHandle` is LL-NDK/vendor only; libui `GraphicBuffer` is private, and its handle layout is specific to QTI gralloc). Unknown U5 |

**Honest Z1 status for Linux.** KWin does one GPU render pass of the client's buffer into the Android buffer, with no
CPU copy. Plasma pays the same one composite per window when it draws a window to its output. SurfaceFlinger then
places that buffer (as an HWC overlay or through GPU composition). Latency: client commit → KWin render (~1-2 ms GPU)
→ queue → SurfaceFlinger latches it in the next vsync. That matches Plasma, but it is not literally "the app's own
buffer". Full passthrough is S10 (research).

---

## 2. Geometry, clip and z-order from the DOM, frame-synced (Z1, Z2)

One packet per page frame, on the same channel and with the same binding as the glass. **The async `call` bridge is
no longer used for geometry:**

```
page:  w.f <frameId> <id> <x> <y> <w> <h> <radius> <visible> <z> [<id> ...]     (screen px, after transforms)
host:  postVisualStateCallback(frameId) -> one SurfaceControl.Transaction -> root.applyTransactionOnDraw(t)
       per window: setPosition(container), setCrop(content, body), setCornerRadius, setVisibility, setLayer(z)
```

- **Same transaction as the glass.** When both change on one frame, glass regions and window geometry go in one `b.f`
  + `w.f` callback, so they cannot be a frame apart. GlassBlur's frame id / "newest wins" logic (`GlassBlur.kt:270-322`)
  is shared: either extract it into one `FrameSync` helper or make the packet one message.
- **Z2, drag and resize.** The title-bar drag updates DOM state, and the next frame carries the new rect. The content
  is never redrawn; only `setPosition` changes. The chrome and the surface move in the same composited frame because
  both ride the draw that shows that DOM state.
- **Clip.** The body rect is clipped by its page element and the screen (a page sliding off the edge). SurfaceFlinger's
  `setCrop` handles rectangles and `setCornerRadius` handles the corners (both in the verified list in NATIVE-GLASS.md
  "Evidence").
- **Z-order = DOM order.**
  - `webWins` order maps to `setLayer` on the containers. All of them sit under home's buffer, so every DOM element in
    home (drawer, panels, AI pill) is above every window.
  - PowOS system UI windows (status bar, shade, launcher overlay, Quick Tools, IME) are separate windows above home and
    are therefore always above.
  - One case DOM cannot express by itself is a lower window's DOM chrome showing through a higher window's
    transparent body. For that, the page gives each window's chrome a `clip-path` that excludes the bodies of windows
    above it. This is computed from the same rects, in the same frame.
  - This removes the two-level `setZOrderMediaOverlay` HACK (`WebWindows.kt:156-160`).
- **Off page = not visible.** The window's page is not on screen, so its surface gets `setVisibility(false)`. The app
  keeps its buffers, and there is no WM minimise/`setHidden`, so the Broforce class of bugs cannot happen. Input is
  routed only to visible bodies (§3.1), so a swipe where a hidden window sat goes to the page.

---

## 3. Input, IME, child surfaces, resize, pages, maximise

### 3.1 Input and IME (Z4)

**Input is intercepted natively in home, before the WebView sees it.**
- `ShellActivity` (or a FrameLayout wrapping the WebView) checks each `ACTION_DOWN` against the *hit regions*: the
  visible body rects from the last applied `w.f`, minus the chrome clip.
- A down inside a body belongs to that window for the whole gesture, including every pointer (multi-touch), and the
  WebView never gets it. JS sends nothing, and the `Body` pointer handlers (`webwindows.tsx:173-201`) are deleted.
- Raise and focus are reported to the page as an event (`webwindows.focus <id>`), and the page reorders `webWins`.

| | touch / mouse / stylus | hardware keys | IME |
|---|---|---|---|
| Android | the whole MotionEvent (all pointers, history), offset to the body and `setDisplayId(vd)`, sent to a **root-side injector**: a persistent `app_process` helper running as shell/root that holds INJECT_EVENTS (the scrcpy/Shizuku pattern), reached over a local socket. Root `input` per event is removed | `KeyEvent` to the focused window's VD through the same injector | `setDisplayImePolicy(vd, FALLBACK_DISPLAY)` (exists, `WebWindows.kt:269-277`): the phone's real keyboard serves the app's own InputConnection on its VD, so it is the real window's IME (as in DeX). Unknown U3: does the top-focused display follow the injected touch? |
| Linux | `Native.nativeSendWindowTouch/TouchFrame` to KWin (exists, `PowosWindowActivity.java:611-641`). KWin delivers to the surface or popup under the point | `nativeSendWindowKey` (`:656`) | `SystemIME` hosted by home for the focused Linux web window. KWin's text-input focus shows and hides it (kwin 0010/0012/0016), exactly as in `PowosWindowActivity` today |

**Linux IME and full screen as built (kwin 0043, pkg 3.50).** KWin's caps add `window-ime` and `fullscreen-request`.
When a web window's consumer is up, the app sends `ime <id> 1`. From then on, KWin sends `OUTPUT_TYPE_KEYBOARD` for
the active window (or its dialog) to that task's own connection instead of surface 0, and it takes
`INPUT_TYPE_TEXT_INPUT` there (InputMethod::commitText). The window consumer's event thread
(native_consumer.c `window_events`) calls `WebWindowSource.nativeKeyboard(handle, visible)`. Home then hosts one
`SystemIME` with a sink bound to that handle (`hostIme`, from ShellBridge), so the text goes to KWin for that toplevel.
An older KWin sends no cap, so the app sends no `ime` and the desktop path stays. An older app never sends `ime`, so
KWin keeps the desktop path. The full-screen button sends `fullscreen <id> 1`; KWin calls `setFullScreen`, and its
`fullscreen <id> 1|0` confirms or reverts the window. The host lays the container over the whole screen, with no bar.
"Back to window" (`toWindow`) or the app's own F11/Esc brings the window back.
A window that goes full screen by itself (an unrequested `fullscreen <id> 1`) covers the screen only when it is the
user's window: the one last pressed or opened, or the newest open window while home has the user
(`WebWindows.selfFullScreenNow`). If it is not, the host holds it (`fullHeld`) until the user presses that window.
This was added on 11-03 after e2e round 213. Broforce (Proton) re-asserted full screen in the background when Kate
opened, covered the screen, and took the dock taps.

Keyboard cover (KB1, built 11-23, `shell/ui/kbfit.ts`): an Android app on its virtual display never gets IME insets
(the keyboard is on display 0 through the FALLBACK policy, and Android insets a window only on the IME's display), so
its adjustResize did nothing and its field stayed under the keyboard - the user, 11-23: "it doesn't resize the
content so I don't see where I'm typing". Home's own insets (`system.insets` keyboard) do see it, so while the keyboard
shows, the window it types into (a focused field in a window's DOM names that window; else the top window of the page
on screen, which a body press raised; never while home's own field types, never a full-screen/PiP window) is shown
ending at the keyboard's top (`fitted()` in webwindows.tsx: the frame, its shadow, masks; a low floating window moves
up to keep MIN_H). The body is the app's size in `w.f`, so the host resizes the virtual display / KWin window to the
room left and the app relayouts there. The stored frame is untouched: keyboard down, the old size is back. Gate
`ww-keyboard-fit`, device check `tools/phone/verify/ww-keyboard.sh` (emu: tools/emu/testwin's Chat).
Audit 12-08 (code, no device run): the fit reaches the app by the same pipe as a resize drag - `fitted()` -> the body's
layout size in the `w.f` entry (`sizeOf`, asserted by the gate) -> `Geo.appSize` -> `resizeContent` -> the helper's
`VirtualDisplay.resize` / KWin's `size`; no step drops it. Every ww-keyboard run up to 12-03 SKIPped before judging it:
the check's own chat was there, but the keyboard never came for the tap - the real press lands on home's window first,
the app's window loses its focus for a moment and its field's show is refused ("Ignoring showSoftInput() ... is not
served") with nothing asking again. The chat now re-asks on regaining focus (as a messenger does), the SKIP names the
tap -> keyboard path, and a FAIL names its stage: the page never fitted (home got no keyboard inset) or the host never
resized the display.
FF2 (12-08, the root of that SKIP): home's window is FLAG_NOT_FOCUSABLE (was FLAG_ALT_FOCUSABLE_IM) from an Android
window's launch or a press on its body until a gesture on home that is not one (at its DOWN when the finger is on no
Android body, else at its UP), and then home's task is given the top focus back (the helper's `focus 0 <task>`). A
focusable, unfocused home made every body press a "pointer down outside focus": display 0 took the top focus, the app
lost its window focus and got it back (FF1's injected DOWN) 0.3-1.2 s later through SurfaceFlinger, after its field's
own show was refused. A NOT_FOCUSABLE window takes no focus from a tap, so the app keeps its focus, served view and IME
across its presses - every app's own tap-to-keyboard works the first time, no re-ask anywhere (the test chat's re-ask
of d9daac8b is gone: it hid this). `WebWindows.homeIme`.

Home stays put (KB2, 11-26; the user: "it just bugs the page, it doesn't deal with actual windows, it's like scrolling
the wrong thing"): `--inset-keyboard` (home's bar/dock lift, its stage and pages shortened) went to home on every
keyboard, so typing into a window also shrank home's stage by the keyboard's height under it (767 -> 447 px, tiles
re-laid out). `shell/ui/kbhome.ts` now sets it only while home itself types; while a window is typed into it is 0 and
only that window fits. The gate scene asserts home's stage, pages, dock, bar and tiles keep their rects.

### 3.2 Child surfaces: popups, menus, tooltips, transients (Z3)

- **Linux** (new KWin work, S7). For a web window, KWin stops rendering popups into the toplevel's buffer and stops
  confining them (0027 off). Each `xdg_popup`, and each Xwayland override-redirect window whose transient-for or
  pointer parent is a web window, is exported as **its own surface id**: `popup <id> <parent> <x> <y> <w> <h>`, with
  coordinates relative to the parent's client area.
  - Android places a popup SC under the parent's **container**, not under its content. It is therefore not cut by the
    parent's crop, follows every move of the parent in the same transaction, and uses a **positive** layer, above
    home's buffer. This matches Plasma, where popups sit above all normal windows.
  - Popups stay below every PowOS system UI window. While home opens an in-DOM overlay, such as a panel, it hides
    popups, and they also close because focus leaves.
  - Placement stays KWin's (xdg_positioner flipping and sliding against the **screen** area, as in Plasma).
  - **Transient toplevels** (dialogs, Dolphin's Properties) become **web windows of their own**: DOM chrome, movable,
    grouped in z just above their parent.
- **Android.** `PopupWindow`s, menus and dialogs are windows on the app's own VD and therefore inside its bounds. This
  is Android's own freeform/DeX behaviour, and it is a **known limitation**: Z3 holds for Linux apps, but Android
  popups cannot go beyond their window. Lifting them out would mean mirroring individual window layers of the VD and
  then routing their input, which is unknown and not in the slice.

- **What a sub-window does (12-30, measured on the emulator with KWin; check `popup-matrix.sh`).** "Shown" is not "works":
  `ww-popups` and `ww-popup-x11` passed 12-27 while no tap on any menu reached its app (the DOWN went to `linuxClaim`
  before `onTouch` kept the gesture). Judge by what the app got.
  - A tap on a popup is the app's from its DOWN. The tap that closes a popup does nothing else (on home: `DismissTap`, its
    UP becomes a CANCEL, a swipe goes on; on the window: kwin 0089)). Not yet: that tap on ANOTHER Linux window
    still clicks in it. Popups close when their window leaves the screen.
  - kwin 0089 (3.99): a menu mapped at 4x2 px that grows gets its owner then; a splash screen of an app with a window is
    that window's popup; one Escape per open X11 menu level, none for a tooltip; popups at their window's scale.
  - A dialog is minimised, brought back and moved to a page with its window; the dimmed parent's mask is cut in the
    dialog's rounded shape.
  - State 12-30: the check FAILS on the emulator with KWin 3.95 and the APK of 12-27 (no pick, the menu back after a
    minimise), as it should; the fixed app and KWin 3.99 have not run anywhere yet.
  - Open: a GTK 3 dialog on Wayland opens too short (its button cut off) and its parent isn't dimmed (GTK 3 says "modal"
    only through gtk-shell, which KWin doesn't have). A real Wine program and Steam's own menus: taps not checked.

### 3.3 Resize = the app's real resolution

- **Android:** `VirtualDisplay.resize(w, h, densityDpi)` with the device's dpi, so the app lays out at its real pixel
  size (as `:143` does). During a drag, at most one resize is outstanding. The crop follows the DOM every frame,
  showing the last frame anchored top-left on the window background until the app draws at the new size. This is
  KWin's behaviour in Plasma.
- **Linux:** buffers are allocated at screen size once, and `nativeSetWindowCrop` follows the window (`Native.java:43-47`).
  KWin `moveResize`s the client (kwin 0018/0032), so a live resize allocates nothing.

#### WS1-WS3: a window has the size of what is in it (2026-12-30)

The user: "The loading indicator for Steam is bugged on the window. The window is not following the resolution of the
relevant windows." The window log of 12-28 20:31 showed why: Steam starts through a logo (1.4 s), an updater (3.2 s) and
a 1575x990 px sign-in window, and each got the same default 1135x1364 frame, with 0.9 s of nothing between the first two.

- **WS1, own size (kwin 0090, cap `own-size`).** KWin says `own-size <id> <w> <h> <refused>` before a window's `open`
  (the offer's `own`, for every Linux window that is not a game; `size` stays a dialog's), when its app resizes itself, and when its size
  hints refuse the body's size (`refused` 1). The host passes it on as `webwindows.ownsize` {id, width, height, refused}
  (CSS px of the body; real-time, no generation). The page frames the window at it inside the work area; a refused size
  too large for the screen keeps its aspect and KWin scales the app down into it. A tile, a maximised or full-screen
  window and a frame being resized keep theirs (the resize's end applies the last size told). KWin only does this for a
  web window the host said `own-size <id> 1` for; an older KWin never tells and the default frame stays.
- **WS2, between windows.** A launch's window its app closes within 10 s of opening, untouched, becomes the launch's
  placeholder again in the same frame; the next window takes it. None within 20 s: it goes.
- **WS3, a fold.** On a screen of another width a floating window is put whole inside the work area, smaller where it
  must; back on the first screen it gets its own frame back unless it was moved meanwhile.

Checks: `shell/dev/ww-size-check.js` (gate run `ww-size`), `targets/android/pkgs/kwin/test/own-size-source-test.py`.

### 3.4 Pages = desktops, maximise → full screen

- **Pages.**
  - `WebWin.page` (`webwindows.tsx:20`) is the only source of truth. A window renders inside its page element and
    moves with the swipe, and the surface follows through `w.f`.
  - Off page = `setVisibility(false)` (§2). The app is not paused, and KWin stops frame callbacks
    (`unrefOffscreenRendering`) for a Linux window that is not shown.
  - Persisting the page across a home restart: windows are re-adopted from the VD list and KWin's `session` message
    (WindowTasks.java). Detail for S8.
- **Maximise.** The element fills its page minus the status bar, and the chrome becomes an auto-hiding strip. The
  content is resized to that size (§3.3). An app's own full-screen request (Linux: `open ... fullscreen` / xdg
  `set_fullscreen`; Android: immersive on its VD) makes the element cover the whole screen. **Unknown U4:** whether an
  Android app's immersive request on a VD is observable (no system bars there). The fallback is a title-bar
  full-screen button.

---

### Title bar: native parity (TB1/TB2, 2026-11-14)

Verification delivery (11-15): the 03:20 titlebar run displayed Chrome `ERR_EMPTY_RESPONSE` before cleanup;
its native hide/reveal failures do **not** establish an immersive fault. `adb reverse` through powos-vadb
terminates in the adb container namespace, not Mac loopback. `titlebar-autohide.sh` now serves a unique document
on phone loopback from PowOS's chroot (like `window-max.sh`), with a bounded server and owned cleanup. Read-only
Chrome CDP (not home's WebView) must confirm the visible, loaded document before input, then real
`document.fullscreenElement` plus fullscreen events/promise outcomes before native assertions and after exit.
Delivery/navigation diagnostics are saved beside the screenshots. Device-free regressions cover these preconditions;
the native behavior still needs a queued phone run. No native implementation changed for this delivery fix.

The owner, 11-14: **"the titlebar isnt acting like the native one, with autohide on fullscreen apps etc, slide to
reveal"**.

**How the native caption behaves** (AOSP `frameworks/base` main, WM Shell; read 11-14):

- `windowdecor/DesktopModeWindowDecoration.java` `updateRelayoutParams`: with `enableFullyImmersiveInDesktop`, a desktop
  task **in full immersive** shows its header only while the status bar shows
  (`showCaption = isStatusBarVisible && !isKeyguardVisibleAndOccluded`). Otherwise a freeform task **always** shows its
  header (`taskInfo.isFreeform() || statusBarVisible`), whatever its app asks. A full-screen task's app handle follows
  the status bar too, so an immersive full-screen app has no handle until a swipe.
- In full immersive the header is **not an inset source** (`mIsInsetSource = isAppHeader && !inFullImmersiveMode`): it
  overlays the app, which keeps its size. It is padded under the status bar (`mCaptionTopPadding` = the system bars'
  top inset) and cannot be dragged or resized there.
- `desktopmode/DesktopImmersiveController.kt`: full immersive = the freeform task at the whole display's bounds
  (`setBounds(Rect())`), the header transient "below the status bar like in fullscreen immersive mode". The header's
  maximise menu offers *Immersive* while `TaskInfo.requestingImmersive`
  (`windowdecor/extension/TaskInfo.kt`: `requestedVisibleTypes and statusBars() == 0`, the app hid its status bar).
  `DesktopTasksController.onTaskInfoChanged` leaves full immersive by itself when the app stops asking
  (`ExitReason.APP_NOT_IMMERSIVE`).
- The reveal is the system's transient bars: an immersive window (`BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE`) gets the
  status bar for a moment on a swipe in from the top, and the header comes with it. SystemUI's `AutoHideController`
  hides them `AUTO_HIDE_TIMEOUT_MS` = 2250 ms after the last touch on them and `USER_AUTO_HIDE_TIMEOUT_MS` = 350 ms
  after a touch on the app. The app still gets the swipe's touches.
- OxygenOS 16 (the phone) keeps this model. Its full-screen caption handle (`FullscreenCaptionHandleMenu`, see "An app
  into a desktop window" below) is shown with the status bar and is hidden in immersive apps.

**What PowOS did before (base `48bb8185`, before TB1)**:

- The bar is DOM (`shell/ui/webwindows.tsx:3365 TitleBar`) and is always in the layout above the body
  (`AppWindowEl`, `:4096`). Maximised, it merges into the status bar strip (`mergeOf`, `:2481`). An Android app going
  immersive inside its web window (a video player's full screen on its virtual display) was not observed at all
  (§3.4 U4), so the bar stayed and the app never got its room.
- The bar's full-screen button and double tap (`fullScreen`, `:3201`; `DOUBLE_TAP_MS`, `:3155`): an Android app becomes
  a real full-screen task on display 0 (`WebWindows.kt:3559 fullScreen`). Android's own caption handle and transient
  bars then apply, so that path was already native.
- A Linux full screen (`WebWindows.kt:3757 fullLayer`) covers the screen above home's buffer with no bar at all. A pull
  in from its top edge (`:2723 edgePull`) **left full screen** outright. There was no slide-in and no transient bar.

**The bar's features, kept** (rewrites keep every feature): drag to move (clamped, DB1), let go at an edge or corner to
snap or tile, drag onto another bar to make tabs (WT1-WT3), a park at a side, double tap for full screen, the buttons
(tile menu, minimise, full screen or restore, close), a pinch on the bar or an edge to scale (SC1) or content-zoom a
tile (TS1), the merged maximised bar (TB1/TB2 of 10-31) and the own-frame (CSD) hand-off. All of them stay the same
`TitleBar`. An auto-hidden bar is that element, out of the layout.

**What changed (TB1: Android windows; TB2: Linux full screen)**:

| | native | PowOS now |
|---|---|---|
| when it hides | full-immersive desktop task (app hid its status bar) | a **maximised** window whose app asks its status bar hidden (`barAutoHidden`). FS1 (the user, 12-04: "The title bar still shows when a full screen video whatever is showing"): a floating or tiled window whose app goes immersive is maximised for it (`immersiveChanged`, `immersiveMax`) so its bar hides too, and goes back to its frame when the app leaves immersive (one the user dragged out meanwhile stays where it is). A Linux full screen has none (as before) |
| detection | `TaskInfo.requestedVisibleTypes` via the task organizer | the same field, read from `getRunningTasks` every 300 ms while an Android window is on home (floating, tiled or maximised: FS1) (`WebWindows.immersiveScan`). HACK: launchers get no task-info callback. Real fix: PowOS as a WM Shell organizer. Sent as `"webwindows.immersive" {id, on}` |
| content takes the space | task at display bounds, status bar hidden | the bar leaves the layout (`.ww-bar-auto`: the body is the whole frame), and the page's maximised word `2` (the window in front) makes the host hide home's status bar (`immersiveBars`, `BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE`). home's `system.insets` keeps the status bar's room while it is hidden (`ShellBridge.insets` keepStatusRoom), so home never relays out |
| reveal | swipe in from the top: transient status bar + header, overlaying | a pull down (24 px) from the body's top edge (`ui/barreveal.ts edgeDown/edgeMove`) slides the bar in **over** the app (absolute, `transform` only; the body's rect is unchanged) under the status bar's room. The app gets the touches too. Linux full screen: a top-edge pull now calls `revealFull`: the host crops the full-screen layer's top under the bar (the app keeps its size), routes touches on the bar to the page (`revealTouch`), and the page shows `FullBar` (the app, *Back to window*, *Close*). The bottom-edge pull still leaves full screen (FL3) |
| auto-hide | 2250 ms after the last touch on it, 350 ms after a touch on the app | the same timeouts (`BAR_REVEAL`, `WebWindows.BAR_REVEAL_MS`/`BAR_USER_HIDE_MS`); kept while pressed or while its tile menu is open |
| leaving | app stops asking: back to normal | `"webwindows.immersive"` off (or not maximised any more): the bar is back in the layout, the status bar shows. Dragging the slid-in bar un-maximises the window, so its bar is back |

Checks: gate `ww-bar-autohide` (control: a maximised bar in the layout; FS1: a floating immersive window is maximised with its bar hidden, back at its frame after; a
press lower down never reveals). JVM `WebWindowsBarAutoHideTest`. Device: `tools/phone/verify/titlebar-autohide.sh` (and `titlebar-autohide.sh floating`: FS1).
Both screens and all rotations use the same code path: the bar is placed from the frame and `--inset-top`, never
from fixed sizes.

## 4. First slice (W3): Chrome (Android) + Dolphin (Linux), behind `powos_web_windows`

Order: de-risk first, then build. Each step is checked on the phone (unfolded, flag on), with a screenshot or trace
as evidence. The estimates are agent working time plus the coordinator's build and deploy.

| # | step | acceptance test on the phone | size |
|---|---|---|---|
| S0 | **De-risk spikes** (throwaway, not landed): (a) U1, mirror a VD under home and check whether Chrome keeps drawing with a null or 1x1 VD surface; (b) U2, a root `app_process` injector, measuring `inject → dispatch` latency and multi-touch; (c) U3, the IME on the VD with FALLBACK policy; (d) the glass-stall bisect (R6). | (a) `dumpsys SurfaceFlinger --list` shows a mirror of Chrome's layer under home and the page scrolls; (b) p95 < 2 ms in `dumpsys input` timestamps, pinch zoom works; (c) tapping the URL bar opens the OnePlus keyboard and text appears in Chrome; (d) stalls are present or absent with the glass off | 1 day total; each result decides a fallback (R1-R3, R6) |
| S1 | Surfaces as SC children of home (container + content, `Surface(contentSc)` for the VD), replacing the SurfaceView | Chrome opens in a web window; SF list shows `powos-ww-<id>` under home's layer; the drawer opened over it covers it | ~150 lines Kotlin, 0.5 day |
| S2 | `w.f` frame-synced geometry, shared with the glass's FrameSync: crop, radius, visibility, z = DOM order, chrome clip-path | Fast title-bar drag recorded with `screenrecord` at 120 Hz: on every frame, chrome and content are in the same place (step through the frames). Two overlapping windows: raising either one stacks it correctly, title bars included. A Perfetto async slice "ww f<id>" ends on the same vsync as the draw | ~250 lines (Kotlin + TS), 1 day |
| S3 | Zero copy for Android: `mirrorDisplay` under the container (if S0a passes). If it fails, keep S1 and record the Z1 gap in this note | `dumpsys SurfaceFlinger`: the virtual display does no composition per frame, and Chrome's own buffer layer is composited at the element. A tap-to-pixel camera test at 240 fps, compared with Chrome full screen: ≤ 1 frame apart | ~120 lines, 0.5-1 day |
| S4 | Native input: intercept in home, hit regions from `w.f`, the injector (Android), the existing Native calls (Linux); keys; JS forwarding deleted | Chrome: smooth fling scroll, long-press text selection, pinch zoom. A touch on a chrome-covered part of the body goes to the chrome. No `input` processes in `ps` | ~300 lines + helper ~150, 1-1.5 days |
| S5 | IME: Chrome through FALLBACK policy; Linux through home-hosted SystemIME; lift above the keyboard | Type a URL in Chrome and a filename in Dolphin (F2 rename) with the phone keyboard; the focused window is not covered by the IME | ~150 lines, 0.5-1 day |
| S6 | Dolphin as a web window: `web` control word, KWin client-area export into home's content SC, launched from the launcher when the flag is on | Dolphin opens on the current page with the PowOS title bar, moves, live-resizes (no reallocation), and closes from the title bar (KWin gets `closed`) | ~300 lines app + ~150 KWin patch, 1.5-2 days |
| S7 | Z3 for Linux: popups exported as their own surfaces above home's buffer, 0027 off for web windows, transients as their own web windows | Dolphin's hamburger menu, opened near the window's bottom edge, extends **past** the window and is not clipped. A tooltip over another window. File > Properties opens as its own movable window above Dolphin | ~400 lines KWin + ~150 app, 2-3 days, **riskiest** |
| S8 | Resize = real resolution, maximise → full screen, page pinning + re-adoption | Resize Chrome to 800x600: `dumpsys display` shows the VD at 800x600 and Chrome re-lays out. Maximise: no chrome, fills the page. Swipe away and back: the window is there at once, no reload, no minimise | ~200 lines, 1 day |
| S9 | Shown to the user on the phone, then default-on; then retire §0.2 step by step (each removal checked: folded Linux tasks still open, type and close) | the user's OK on the rendered phone | follow-up |
| S10 | (research) Linux client-buffer passthrough (U5) | — | unknown; not in the slice |

Total S0-S8: about **9-12 working days** of agent time. S7 and S0's unknowns carry the most variance. S1-S5 make
Chrome usable alone, so the user can see Chrome as a web window after about 4-5 days, before Dolphin.

---

## 5. Risks and unknowns (each with how to de-risk it first)

| # | risk / unknown | de-risk first | fallback |
|---|---|---|---|
| R1 / U1 | **A mirrored VD may stop drawing** without a real output surface (AOSP ties a VD's display state to its surface). `mirrorDisplay`'s permission check is unverified on OxygenOS (it was seen for `mirrorWallpaperSurface` only) | S0a: 1-2 h spike, logs + SF dump | keep an output surface at the window size (one SF pass per frame, S1 path); try a surface that is never latched (an ImageReader with `maxImages` 1 and no reads) to stop SF composing; else accept the copy and report the gap |
| R2 / U2 | **No INJECT_EVENTS** for an app (it is signature level, so a privapp allow-list does not grant it, contrary to the `WebWindows.kt:48-49` note). Without it Android touches cannot reach a VD | S0b: root `app_process` helper (as scrcpy does), measuring latency and checking that SELinux allows it from Magisk's `su` context | a platform-signed system module in the PowOS image; until then the helper |
| R3 / U3 | IME focus on an untrusted VD: phones do not have per-display focus (`config_perDisplayFocusEnabled` false), so does the injected touch move the top focused display to the VD, and does the IME bind to the app's editor? | S0c: tap Chrome's URL bar with the flag on and read the logged "IME policy" line plus `dumpsys input_method` | create a trusted VD (`VIRTUAL_DISPLAY_FLAG_TRUSTED`, which needs ADD_TRUSTED_DISPLAY) from the root helper, which also gives system decorations and IME on the VD |
| R4 | Hidden APIs and OEM changes: `mirrorDisplay` and the BlurRegion precedent (OxygenOS has 31 floats where AOSP has 10, `GlassBlur.kt:28-34`) | probe each hidden call once at start through `HiddenApi`, logging and falling back as GlassBlur does | the SurfaceView/S1 path, which uses public APIs only |
| R5 | SELinux / sandbox: dmabuf fds from the chroot already cross today (anland); the root injector and any trusted VD are new | S0b runs under the real enforcing policy | Magisk sepolicy rule in the image, declared in the unit registry (no unmanaged system deps) |
| R6 | **Frame-sync stalls:** home shows 160-340 ms stalls (mail 9e58153c0442, 348e1db90c23), suspected to be either `applyTransactionOnDraw`/visual-state waits or ART JIT after an install. Web windows lean on the same mechanism, and a stall would freeze window moves | S0d: the bisect with the glass flag off, plus a Perfetto trace of `glass f<id>` receipt→apply | apply geometry right away (`t.apply()`) while a visual-state callback is late (> 1 vsync): chrome and content may be up to a frame apart, but nothing freezes |
| R7 | Apps on VDs: FLAG_SECURE content is blank on a non-secure VD; some apps refuse a secondary display (DESKTOP-KWIN-NATIVE.md §3). Chrome is resizable and expected to work | the slice uses Chrome; a list of apps tried, logged as they are found | secure VD from the root helper; otherwise the app opens full screen on the phone's own display |
| R8 | Android popups stay inside their window (§3.2): Z3 is only partly met for Android | none in the slice; stated plainly to the user | research: per-layer mirrors of the VD's popup windows |
| R9 / U5 | Linux zero copy is one KWin GPU pass, not passthrough (§1.2) | S10 spike: wrap a client dmabuf as a gralloc buffer on QTI (private handle layout) | stays at the one-pass path, which is Plasma-equivalent |
| R10 | HWC overlay planes are limited (SM8550 count unknown). Beyond them SF falls back to GPU composition: no extra app copy, but more GPU and power | `dumpsys SurfaceFlinger` composition types with 1/3/6 windows | none needed for correctness; measure power |
| R11 | Architecture conflict with DESKTOP-KWIN-NATIVE.md (KWin composites in desktop mode). Two plans in flight would double the window code | the manager confirms this note supersedes it for windows | — |
| R12 | Memory: one VD per Android window plus screen-sized Linux buffers (about 22 MB each at 2268x2440 RGBA, times 3) | PSS with 4 windows open | Linux buffers sized to the window plus a margin, reallocated past it |

---

## S0 results (measured)

Measured 2026-10-30 on the OnePlus Open (SDK 36, SELinux enforcing), spike code in
`targets/android/spikes/webwindows-s0/` (`S0.java`, `build.sh`, `run.sh`; runs as `shell` through `app_process`).
Setup: Chrome on a 720x800 VD **A**; a second VD **B** (output = ImageReader) stands in for home's display; a root
container layer on B's layer stack stands in for home's window. Under it: the **mirror** of A
(`IWindowManager.mirrorDisplay`, x=0) and a **copy** layer whose `Surface(sc)` is A's output (x=800, the S1 path). The
page paints its rAF counter as 8 black/white blocks, so every B frame says which Chrome frame each path shows.
Note: most runs had the phone's own screen off (dozing). A VD in the default display group follows display 0 to
OFF, so those runs added `TRUSTED|OWN_DISPLAY_GROUP|ALWAYS_UNLOCKED` (`0x1c00`, shell may set them) to A and B.

Cleanup note (2026-10-30): the S0 runs opened the test page (`http://127.0.0.1:8765/`) as an ordinary Chrome tab,
and that tab stayed in the user's Chrome ("This site can't be reached"). S0.java now opens the page as a session-less
Custom Tab: it has its own task, the task ends with display A, and the page never enters Chrome's tab list. This is
not yet verified on the phone. Every spike must close what it opens. P1 (S1) launches nothing.

### (a) Mirror (U1 / R1)

- `mirrorDisplay(A)` **works as shell** (READ_FRAME_BUFFER) and returns a `MirrorRoot` layer; reparented under the host
  it shows Chrome's live content (`dumpsys SurfaceFlinger --list`: `MirrorRoot#2441 parentId=<s0-host>`). It returns
  `false` if called before WM has added the display (~100 ms after `createVirtualDisplay`): wait for
  `dumpsys window displays` / a display listener first.
- **Latency** (A surface on, 10.2 s, Chrome 59.6 frames/s, SF at 120 Hz → B composed 1125 times): the mirror shows each
  Chrome frame in the **same composition** in which SF composites it into A; the copy shows it **one composition
  later** (lag histogram mirror−copy: `{0: 519, 1: 606}` B frames, never more than 1). So S1 costs one SF frame
  (8.3 ms at 120 Hz) plus one GPU pass; the mirror removes both.
- **Extra copy:** while A has any output surface, SF composites A with **client (GPU) composition every frame**
  (`usesClientComposition=true` in the A section of `dumpsys SurfaceFlinger`), mirrored or not. A also carries
  display 0's colour transform (`colorTransformMatrix` diag `1, .923, .788`, night light), so the S1 copy path gets
  night light applied **twice** (once into A's buffer, again on display 0). The mirror path does not.
- **Output surface and lifecycle** (Chrome frames per second seen through the mirror):

  | A's output | display A state | Chrome | frames/s via mirror |
  |---|---|---|---|
  | `Surface(copy)` shown | ON | RESUMED, visible | 59.6 |
  | `setSurface(null)` | **OFF** | **STOPPED**, `mVisible=false` within ~40 ms (last mirror frame 42 ms later); still STOPPED after 65 s | 0 |
  | unread ImageReader, `maxImages` 1 | ON | RESUMED | 59.3 (SF still GPU-composites A, into a buffer nobody reads) |
  | 1x1 ImageReader (read) | ON | RESUMED | 59.8 (the GPU pass now writes 1 pixel) |
  | `Surface(copy)`, copy layer **hidden** | ON | RESUMED | 59.8 |
  | copy shown, **mirror hidden** | ON | RESUMED | copy 59.7 |

  So the AOSP tie is real: **null surface = display OFF = app stopped.** Hiding the layer that shows A's output does not
  stop anything; only the VD's surface (and its display group's power state) matters.
- **Untrusted VD + Chrome's launcher intent lands on display 0.** With the WebWindows.kt flags
  (`PUBLIC|OWN_CONTENT_ONLY|DESTROY_CONTENT_ON_REMOVAL`, untrusted), `am start --display A ... com.android.chrome`
  started `ChromeLauncherActivity` on A, and its trampoline then put `ChromeTabbedActivity` (task) on **display 0**
  (seen twice: screen off and screen on). With the trusted own-group flags it stayed on A. Not yet split into which
  flag fixes it, nor tried with `setLaunchDisplayId` + the explicit component.
- `DESTROY_CONTENT_ON_REMOVAL` finishes Chrome's activity when A is released but **leaves its task in recents**:
  the window close path must also remove the task (`removeTask`).

### (c) Keyboard (U3 / R3)

Trusted own-group VD A, `setDisplayImePolicy(A, FALLBACK_DISPLAY)` (accepted from shell), one `input -d A tap` on the
page's text field:
- WM **moved the top focused display to A** (`mTopFocusedDisplayId=26`, `imeInputTarget in display# 26 ChromeTabbedActivity`):
  a touch on the VD takes global focus even without per-display focus.
- The IME **bound to Chrome** (`mCurClient ... mUid=10194 (Chrome) mSelfReportedDisplayId=26`) and **showed on
  display 0** (`mCurTokenDisplayId=0`, `mInputShown=true`, the `InputMethod` window `mDisplayId=0 isVisibleRequested=true`).
- A tap that misses an editor still moves focus to A but shows no IME; the IME client stays Chrome.
- After A was released, focus went back to display 0 (`mTopFocusedDisplayId=0`, `mInputShown=false`).
- Not measured: text committed by the IME into Chrome (that needs a touch on the keyboard on the user's display), the
  untrusted VD (Chrome did not stay on it, see above), and LOCAL policy.

### What it means for S1-S3, S5

- **S1:** `Surface(contentSc)` as the VD output works and keeps the app resumed even when that layer is hidden. Never set
  the VD's surface to null for a minimised/hidden window (it stops the app); hide the layer instead. The copy path is
  one frame late and double-applies night light. Wait for WM to know the VD before launching or mirroring. Check that
  Chrome actually lands on the VD with the production flags; if not, the VD must be trusted (needs
  ADD_TRUSTED_DISPLAY, which shell has: create it from the root/shell helper of S4) or Chrome launched by component.
  Remove the task on close.
- **S2:** unchanged; geometry on the mirror/content layer is ordinary SC transactions (crop/position worked).
- **S3: passes.** `mirrorDisplay` gives zero-latency content (same composition as the app's commit). For the remaining
  GPU pass on A, give A a **1x1 ImageReader** surface once the mirror is in place: display stays ON, Chrome stays at 60
  frames/s, and SF's per-frame A composition shrinks to 1 pixel (still one tiny client composition; A's size must then
  come from `VirtualDisplay.resize`, not the surface). Not yet checked through `mirrorDisplay` from the PowOS app's own
  uid (recents role) rather than shell, and with home's real window as parent.
- **S5:** FALLBACK works as designed: tap on the VD → top focus moves to the VD → the phone keyboard on display 0 serves
  Chrome's editor. S5 must handle the focus side effect: while a web window has focus, home (display 0) is not the
  top focused display, so home's own inputs/IME need focus handed back (a tap on home's area does that today).

---

## S1-S3 (built 2026-10-30, behind `powos_web_windows`, not yet run on the phone)

### Probe results (measured, `targets/android/spikes/webwindows-s1/P1.java`, run as the real uids under Magisk `su <uid>`)

| question | result |
|---|---|
| `mirrorDisplay` from **PowOS's uid** (10359, READ_FRAME_BUFFER granted) | **works**: `true`, valid layer, reparented under a PowOS-made SurfaceControl. Also on a VD that **another uid** (shell) created. Returned `false` for the first ~20-90 ms (one retry) |
| VD flags PowOS's uid may set | `PUBLIC\|OWN_CONTENT_ONLY\|DESTROY_CONTENT_ON_REMOVAL` ok; `+TRUSTED` → `SecurityException: Requires ADD_TRUSTED_DISPLAY permission to create a trusted virtual display`; `+OWN_DISPLAY_GROUP` → `Requires ADD_TRUSTED_DISPLAY ... not in the default DisplayGroup`; `+ALWAYS_UNLOCKED` accepted. ADD_TRUSTED_DISPLAY is `signature\|role` on this phone (no privapp allow-list can grant it); shell (2000) has it |
| why Chrome escaped to display 0 | `ActivityManager.isActivityStartAllowedOnDisplay` (the same `canPlaceEntityOnDisplay` ActivityStarter uses before moving a launch to the default display): on an **untrusted** VD owned by PowOS, PowOS's uid → `true` for any Chrome activity, **Chrome's uid → `false`** (its trampoline `ChromeLauncherActivity` → `ChromeTabbedActivity` is Chrome's own launch). On a **TRUSTED** VD (shell-made, `0x409` or `0x509`) Chrome's uid → `true`, PowOS's → `true` |
| the minimal fix | **TRUSTED alone** (`1<<10`). OWN_DISPLAY_GROUP / ALWAYS_UNLOCKED are not needed (the S0 runs needed them only because the screen was off). Launching by component would not do it: every later launch Chrome makes itself (a new window, its settings) would still escape |

### What was built

- `WebWindowsHost.kt`: a shell-uid helper (`su 2000 -c "CLASSPATH=<apk> app_process /system/bin dev.omalauncher.shell.WebWindowsHost"`,
  started at the first window, stdin/stdout line protocol). It creates each window's VD with
  `PUBLIC|OWN_CONTENT_ONLY|DESTROY_CONTENT_ON_REMOVAL|TRUSTED` and a **1x1 ImageReader** output (read and dropped), resizes it
  (`VirtualDisplay.resize`), releases it. Its stdin closing (home gone) releases everything. HACK: real fix is the
  platform-signed system module; the S4 injector will live in the same helper.
- `WebWindows.kt`: per window a container SC `powos-ww-<id>` under one `powos-webwindows` SC, a child of home's window
  surface (`buildReparentTransaction`) at layer -1 (below home's buffer, above the page's surface tiles at -2). The
  content is the VD's **mirror** (`mirrorDisplay` from the app, retried every 16 ms up to 2 s until WM knows the
  display); only then the app is launched on it. Container: position = DOM frame, crop = frame, corner radius, layer = DOM
  order, visibility; mirror: offset = body, crop = body. Hidden = layer hidden, never a null surface. Body size change →
  helper resize (coalesced). Close: tasks on the display removed (`getAllRootTaskInfosOnDisplay` + `removeTask`), then
  the VD released.
- Frame sync: `FrameSync.kt` is GlassBlur's `postVisualStateCallback` → `applyTransactionOnDraw` binding, extracted;
  GlassBlur and WebWindows both use it. One page frame id counter (`apps/port.ts nextFrameId`) for `b.f` and `w.f`, so
  both channels of one page frame ride the same draw.
- Page: `ui/webwindows.tsx` measures every window each frame while any exist and sends
  `w.f <frame> <dpr> <n> [<id> <frame x y w h> <body x y w h> <radius> <visible>]*n` (bottom first) when it changed.
  The async `webwindows.place` / `raise` bridge calls are gone. Input stays v0 (S4).

### The d41c991b rollback (2026-10-30 15:45)

The APK installed while a web window (Calculator, display 37) held the phone's top focus. The update killed home and
the old process, and with the process its helper, so display 37 went away
(`15:45:59.479 Changing focus from Window{... Calculator} to null,diplayid=37`). Android never ran
`startHomeOnDisplay` for display 0 again. There is none between 15:45:59 and the rollback at 15:48:23. Home never
started and the boot check timed out. The rollback booted because no web window existed by then. The app's own logs of
that run were lost (main log buffer 256 KiB, overwritten from 15:48), so no home crash can be ruled in or out from
logs. The system log shows home was never launched at all. Fix: `WebWindows.homeAfterRestart`, called at SystemUI's
connect (`PowosRecentsService.onInitialize`). With the flag on, it starts home on display 0 when no home task runs
4 s after the restart. It runs off the main thread and never starts a second home. Real fix (S5): hand the top focus
back to display 0 whenever a web window's display goes. The browser gate cannot catch this (no native host, no
displays).

### First phone test (2026-10-30 15:15) and fixes

Worked: helper ready, trusted display 35, mirrored after 27 ms from PowOS's uid, Chrome launched on display 35,
w.f followed drags. The user: "works but the old titlebars etc interfere", "when i try to move the window it moves the
whole page", and the widgets painted over Chrome's body.

- **One switch.** `AppWindows.floating()` is false while `powos_web_windows` = 1, as it is folded. That stands the whole
  old path down: freeform launch options, WindowFrames' overlay bars and grips (and adopting full-screen apps),
  TaskSurfaces' dressing, PageSlide/TaskLeash, PanelLift, and the host's window list, so `ui/desktops.ts` gets
  nothing either. `FreeformTasks.list` also skips tasks on other displays while the flag is on. With the flag at 0
  nothing changes.
- **Z-order (Z1 kept).** The window layer stays under home's buffer, where it is still the zero-copy mirror and every
  DOM element over it (its own title bar, the dock and bar, the drawer, panels, popovers) stays above it with no
  second layer. What was wrong was the page painting into the hole. The page element (`.page`) is now **masked over
  the window bodies** (`ui/webwindows.tsx pageMask`, CSS `mask-composite`). The holes are built bottom window up as
  H = (H ∩ not-title-bar(i)) ∪ body(i), so a higher window's title bar stays over a lower app. The page = all minus H.
  It is computed from the windows' state in the same render as their DOM, so it moves in the same frame as their
  `w.f`. The dock, bar, drawer and panels live outside `.page` and are never cut. The compositor glass leaves the
  bodies out as well (`GlassBlur.holes` + `WebWindows.bodies`): a blur region over a body would blur over the app.
  Rejected alternatives: windows above home's buffer, which needs a second top layer (another window or WebView) for
  the dock, chrome and popovers and adds a third sync path; per-window crop-outs, which a rectangle crop can't express
  for an L-shaped overlap.
- **Gestures.** `gesture.ts startGesture` never starts a home swipe or pull from inside `.webwindow`, and home.tsx
  reports every web window as a claim-free region to the host's pulls. Gate check: `desktops` scene →
  `webWindowCheck` drags the title bar and swipes the body sideways, asserts the page didn't turn, and asserts that a
  control swipe at the same spot without a window does turn it. Before the fix it failed with "turned the page (0 -> 1)".

---

## Element model (2026-10-30, branch ww-element)

The user, 2026-10-30: **"the whole way we integrate windows is still hacky, it needs to be handled properly fully
inside the powos web ui"** and **"The apps were supposed to be working directly in the webview."** Manager W1: position,
clip, z-order, page membership, transforms during swipes and animations, and hit-testing are decided by the web layer
every frame; shell elements sit above or below a window by DOM order; zero copy (Z1) stays. This section **replaces**
"Native frame and move" (windows above home, `WebWindowChrome.kt`, `HomeWebView.touchHook` taking the bar, the
invisible page model) and the native dividers, snap hint and tile menu of "Tiles" (`WebWindowTiles.kt`). What that
caused: windows did not follow page swipes, showed over the PowOS AI page, popups and menus over them got no taps,
the title bar's input was dead and full screen regressed.

### Design as built (the SurfaceView model)

| part | where | what |
|---|---|---|
| content layer | `WebWindows.kt root()` | `powos-webwindows` is a child of home's surface at layer **-1** (under home's buffer, as a SurfaceView); one container `powos-ww-<id>` per window, the Android VD mirror or the Linux content layer in it at 0,0 |
| per-frame measure | `ui/webwindows.tsx entry()/shown()/geometry()/tick()` | each rAF while windows exist: the **body element's** `getBoundingClientRect` (after every transform: page track, the `.screens` slide to PowOS AI, the drawer zoom, the window's scale), intersected with every ancestor that clips (overflow, and always its own `.page`: PS2) and the screen; visibility = non-empty clip, ancestors' opacity > 0.01, no full-screen overlay (`.folder-view.open`); alpha = the ancestors' opacity product; z = DOM order |
| message | same | `w.f <frame> <dpr> <n> [<id> <frame x y w h> <body x y w h> <clip l t r b> <radius> <visible> <alpha> <scale> <maximised> <titleEnd> <controls>]*n`, tagged with `nextFrameId()` (`apps/port.ts`), the glass's id counter |
| same draw | `WebWindows.frameCommand/apply` | `FrameSync` (postVisualStateCallback → `applyTransactionOnDraw`), the glass's binding: the layer and the page's pixels change in one draw |
| layer from geometry | `WebWindows.frameAt/place` | container at the body's place, `setScale` = the element's scale, crop = the clip in the body's own px (extended `radius` up under the bar so only the bottom corners round), `setAlpha`, `setLayer(z)`, visibility; mirror at 0,0 cropped to the body's size; a new body size resizes the display / KWin window (`resizeContent`) on every change: tile, divider let go, maximise, restore, resize |
| transparent body | `ui/shell.css` "Web windows" | the live body paints nothing; the page's own content is in `.page-under` (`grid.tsx`), masked over the page's windows, bar and body (`underWindows`); a lower window's element is masked over higher windows (`holes`) - otherwise DOM under the app's layer would paint over it, or show crisp through a bar's glass (the compositor blurs only what is under home's surface) |
| placeholder (LW1) | `Body` + `.ww-placeholder` | until `webwindows.live`: the theme's surface, the app's icon, a quiet progress line - never a hole. HACK: live = a task on the display (Linux: the consumer up) + 250 ms (`WebWindows.liveWhenDrawn`); real fix: the mirror's first-buffer callback |
| Steam launch placeholder (SL1) | `steamLaunches` + `.ww-phase` | a game Steam launches from its own UI (or PowOS's tap) gets the placeholder from its first step, filling the work area, with Steam's phase (Syncing saves, Starting Proton, Loading): powos-sleep-gui `SteamLaunches` reads Steam's console_log -> `$XDG_RUNTIME_DIR/running/launches.json` -> `RunningApps.launches` -> `apps.launching`. The game's KWin window takes it; ended before it: "couldn't start" with why; Steam asking: minimised until it goes on. 180 s clock (`STEAM_START`). A tap's own Linux placeholder (LW3) has no clock: "Starting - N s" while the launch's process tree runs (powos-open-task stays past WAIT_S: `slow_start`), "couldn't start" only when the tree ends with no window (`apps.launchfailed`, the user 12-05: slow FEX apps "shown as FAILED while still starting"); `LINUX_START` (20 s) bounds only an offered window's first frame. Folded (or web windows off): `SteamLaunchTasks` opens the game's own full-screen launch task at once (`LaunchWindows` game mode: icon, name, phase line, failure + Close, steps back while Steam asks) and the game's X window becomes that task; a fold mid-launch opens the task and the page's placeholder goes (`task` in `apps.launching`); an unfold keeps the task, which claims the window before a web window. |
| title bar | `TitleBar` | DOM, the widget glass (`.tile`: the same CSS fill/veil and compositor blur as the widgets, region = the bar strip only, so the old `blurs = false` HACK is gone with the native bar). Drag moves (clamped, DB1), double tap maximises, let go at a screen edge/corner tiles (24 px / 120 px) |
| buttons | `Controls` | tile (opens the DOM tile menu), minimise, full screen (`powos.webwindows.fullScreen`: moveTask to display 0, 82d7b688, unchanged in `WebWindows.fullScreen`), close |
| resize | `Edge` | 8 DOM grabs; the top edge stops at the status bar (DB1) |
| tile menu | `TileMenu` | DOM sheet over the window's body: it takes its taps by DOM order (gate-checked) |
| dividers | `DividerEl` | DOM handle; the drag goes to the edges, let go: `dividerRatio` (only `MIN_TILE` limits it, a light pull to the half) or, within `DROP_PX` of an edge, the squeezed side to the dock (`divided`) |
| maximised bar | `maxArea` | a maximised window starts below the status bar, its own title bar under the clock and icons (the user, 12-26: full size must not go over the bar; until then the two shared one row). Its app hiding the status bar itself (a full-screen video: `barAutoHidden`) gets the whole screen. `titleEnd`/`controls` are always `-1` |
| glass under windows | `nativeglass.ts cutOut` | a blur region is shrunk off a window above it that spans a side, else dropped (HACK: one rounded rect per region) - a widget under a window never blurs the app |
| input | `Body` → `webwindows.input` → `WebWindows.input/forward` | the DOM hit test decides (anything above the body wins). One call site: Android = v0 injection on its display; Linux = `linuxClaim`: the gesture's DOWN replayed from the watched gesture, then every native event of the gesture (all pointers) to KWin (`linuxInput`). HACK: moves between the DOWN and the page's answer (~1 frame) aren't replayed. A gesture that ended before the page's answer (a quick tap, adb `input tap`) is kept 500 ms (`LATE_CLAIM_MS`) and replayed as down + up - before 11-10 such taps reached nothing (ww-popups: 15 gestures logged, 0 XI2 touches) |
| raise / focus | `Body`/`TitleBar` pointerdown → `raise` | one implementation for both kinds: the window goes last in `webWins` = top in the DOM = top layer (z in the same `w.f`), and the press is forwarded (Android: the injected touch moves the top focused display to the window's VD, S0c; Linux: KWin `focus`) |
| work area | `workArea()` | the `.pages` box (PS1: a side dock's column is not a page's), above the dock and bar |
| DB1 | `clampPlace` | a floating window's bar never above the status bar's bottom (`--inset-top`), at least a third of it on screen sideways and above the work area's bottom; drag, top-edge resize and restore |

The touch hook stays as a **watcher** (`WebWindows.onTouch` returns false): it keeps the current gesture for the Linux
claim and never takes a touch. ww-linux2 owns Linux input delivery: its change goes into `linuxInput` / `linuxClaim`,
the forwarding call site stays `forward`.

### Measured lag

The app's layer must move on the same displayed frame as its DOM frame. 2026-10-30 (APK c68a9eb7, user: "the windows are
disconnected from their contents, like it's lagging behind"): `FrameSync.bind` put each "w.f" on the draw its
`postVisualStateCallback` fired on, and 888 of 932 applies had 1-4 newer page frames already received (`behind=` in the
`w.f f<id>` log line). Cause: the page sends "w.f" from its rAF and then commits that frame; the visual-state request
reaches the renderer after that commit, so it rides the NEXT commit - always a frame or more late. Home's WebView is a
synchronous compositor (it draws the renderer's newest active frame inside the window's draw), so the first window draw
after the receipt is the one that shows the measured frame: `FrameSync.next` applies the geometry on the main thread
ahead of that draw (an async handler, so a pending traversal's sync barrier doesn't push it a frame later) and asks for no
draw itself (an invalidate could draw before the commit is ready: content a frame ahead). The log's `lag=a/b/c/d`
counts applies by window draws between receipt and apply (0 = the draw that shows that page frame).

Left: a CSS transition the compositor runs (the page track's 280 ms snap after a swipe's release) is ticked with the
draw's frame time, the page's rAF measured it at the previous one: during that snap the DOM leads the content by about a
frame. Finger-driven moves (drag, resize, swipe while held) are main-thread and exact.

### Removed

- `WebWindowChrome.kt` (native bar, background, glass), the native tile menu/dividers/snap hint of
  `WebWindowTiles.kt` (only `splitEntryPoints`, OnePlus's split settings, stays: now an `object`).
- In `WebWindows.kt`: the native drag/resize/zoom/divider/menu touch code (`Drag`, `down`, `hit`, `follow`,
  `endDrag`, `held`, `dividerDown..dividerUp`, `snapSlot`, ~700 lines), `w.area` / `w.theme` (and their plumbing in
  `ShellNative`, `ShellBridge`, `ShellHost`), the `webwindows.moved/raise/tile/divider` events.
- Two-finger zoom of a window (it was the native bar's). The model's `scale` is still honoured (CSS transform, measured).

### Proof

- Gate (`dev/gate.mjs webWindowMaskCheck`, desktops scene): page content and a lower window masked over bodies, a live
  body transparent, a new body a placeholder, the bar a `.tile`, a tap on the DOM tile menu over a body hits the menu
  and tiles; **`w.f` on a page swipe**: with the page track at -200 px the body's x in the last `w.f` equals its
  `getBoundingClientRect` and is 200 px left of before, still visible; swiped a page away, PowOS AI side, a folder
  open → `visible 0`; a window hanging past its page's right edge is clipped at it (PS2); maximise/restore.
  `webWindowCheck`: bar drag moves the window and never turns the page; dragged up it stops at the status bar (DB1).
- Shots: `webwindows` (two windows, one live = stand-in stripes, one placeholder), `ww-menu` (tile menu over a body),
  `ww-swipe` (mid swipe: the windows go with their page), `ww-tiles-2/3/4`.

### Phone check (read-only; the coordinator ships)

Unfolded, `powos_web_windows` = 1, Chrome open as a window:
- `dumpsys SurfaceFlinger --list | grep powos-ww`: `powos-webwindows` under home's layer **below** its buffer
  (layer -1), `powos-ww-<id>` with the mirror; no `-bar`/`-back` layers, no `powos-ww-divider`.
- swipe pages slowly: Chrome's content stays inside its DOM frame mid-swipe; logcat `PowosWebWindows: w.f f<id>
  behind=0 ... clip ...` once a second; on the PowOS AI page and with a folder open the window is `hidden`.
- tap the tile button → the DOM menu over Chrome takes the tap (Left half tiles it); Calculator tiled left/right/
  quarter lays out at the tile's size (`helper resize` lines per settle).
- drag the bar (moves, stops at the status bar), an edge (resizes), double tap (maximise: up to the status bar's
  bottom, never over it), full screen (a real full-screen task on display 0: `window N: its app (task T) is a full-screen app`).

### Not yet

- During a live edge/divider drag the app's display resizes every frame (coalesced in the helper); the app's last
  frame shows anchored top-left (cropped, never stretched), the rest of a bigger body shows home under it until the
  app draws. No cover-scaling yet (it was the native divider's).
- Android body input is still v0 (single pointer, injected); the S4 injector replaces `forward`'s Android branch.
- Linux popups (S7) and the switcher's Linux cards are unchanged.

---

## Tiles: PowOS's own split screen (2026-10-30, branch ww-tiles)

The user, 2026-10-30: **"lets take full control and replace that too so we can unlock our own splitscreen
capabilities maybe with like 3 of 4 apps at once"**. Android's split (WM Shell) holds 2 apps and paints a veil while its
divider moves (`SplitDecorManager`: a layer in the app's TaskDescription background colour, white for most apps). With
`powos_web_windows` = 1 PowOS tiles its own web windows instead. Folded is unaffected (no web windows there).

### Model (page: `shell/ui/webwindows.tsx`, section "tiles")

- A **tiling** is a state of one home page's windows: `tilings[page] = {layout, ids, rx, ry}`. A window listed in
  `ids` is *tiled*, every other window floats as before. Never an empty tile (TG1, 10-31): `setTiling` closes a tiling
  up to its windows (`compact`: 2 fill the whole area, 3 = one big + two, 4 = 2x2), a tiling of one is none (SC1:
  `lastOfSplit`), and a lone window snapped to a half or corner just goes there, floating (`snapAlone`).
- Layouts: `2h` left | right, `2v` top / bottom, `3` one big left plus two stacked right, `4` a 2x2 grid. Two apps
  split left | right unless the tile area is clearly portrait (h > 1.3 w). The unfolded screen is portrait by a hair, and
  the user asked for left | right there on 10-29, so top/bottom applies only to a truly tall area.
- Tiles fill the **tile area**: the work area below the status bar (`--inset-top`; a bar under the status bar could
  not be grabbed) and 8 CSS px above the dock (`tileArea`). There are 8 px gaps between tiles (`TILE_GAP`), and home
  shows through them.
- A tiled window's frame is simply its tile's rect (x/y/w/h, scale 1, not maximised). The host places it like any
  window (`w.f`), and a new body size resizes its display (`VirtualDisplay.resize` via the helper), so the app lays out
  at the real tile size.
- Leaving a tiling (`untile`): **float** (back to the floating frame it had before, `untiled`), **minimise**
  (dock), **keep** (dragged out by its bar: it stays where it was let go), or **gone** (closed). The rest close up: 2-3
  windows get the layout for their count, and a 2-split keeps its direction and ratio. A last window alone fills the work
  area (maximised, with restore = its floating frame), as Android's split ending gives the other app the screen.
  The bar's double tap (the work-area maximise) or minimise on a tiled window takes it out of the tiling first. Its
  *full screen* button (a real full-screen app, "Full screen = a full-screen app") does too: on `webwindows.full {on}`
  the window leaves its tile as **float** (back in a window later, it floats at its old frame) and the others close
  up; the host drops any divider drag or tile menu on it. Closing a tiled window (its bar, or a swipe away in the
  switcher: `Tasks.remove` → `closeForTask` → the same `drop`) frees its tile (`webwindows.closed` → **gone**).
  The switcher's split picking an app that is a full-screen app now brings it back into its window first
  (`webwindows.toWindow`), then tiles it.
  With the switcher up (`WebWindows.switcherOpen` hides the windows' root) the dividers, the snap hint and the tile
  menu hide with it - they are children of that root; a divider drag in progress is let go as cancelled and the menu
  and hint close (`tilesUnderSwitcher`), and no divider takes a touch until the switcher is down. The card menu keeps
  both *Split screen* (2-4 apps tiled) and the new *Back to window* / *Floating window* item.

### Dividers (superseded: DOM handles now, see "Element model"; the rules below are unchanged)

- The page sends the dividers in `w.f` after the windows: `<n> [<page:axis> <x|y> <pos> <from> <len> <lo> <hi>
  <before ids> <after ids>]`, measured from invisible `.webwindow.ww-divider` elements in the page. They therefore move
  with a page swipe, and home's swipes and pulls leave them alone (`gesture.ts` / `home.tsx` already skip `.webwindow`).
- The host draws one handle layer per divider (a 5 dp pill in the page's foreground colour with a surface-coloured rim)
  under `powos-webwindows`, above every window (layer 10000). Touch target: 44 dp across, the divider's whole length.
  It is hit before any window's bar or edge.
- **Drag: native and live.** Each MOVE is one transaction: the before side's far edge and the after side's near edge
  follow the finger (`dividerFrames`). Each app's **last frame** is cropped where its tile shrank and **scaled up to cover**
  where it grew (`Geo.cover` → mirror `setScale` + crop in `frameAt`), so there is never a background, veil or white. A
  tile stops 48 dp from the span's ends.
- **Release:** the divider snaps to the nearest of **1/3, 1/2, 2/3** right away (one transaction). The layers are held
  there (`heldByDivider`) until the page's next `w.f` has those frames (2 px) or 1 s passes. The page takes the ratio
  (`webwindows.divider {key, ratio}`), and its frame resizes each display.
- **To an edge** (within 12 % of the span): the squeezed side's window(s) **go to the dock** (minimised, still running; a
  tap on the dock icon brings them back floating), and the rest close up (`webwindows.divider {key, ratio, drop:
  [ids]}`). Decided this way because closing would lose the app's state, and floating it on top would cover the tile the
  user just widened. The user asked the same of Android's split on 10-29 ("putting it inside of a drawer or something"
  instead of closing).

### Entry points

- **Title bar:** a 4th button, *tile* (two panes), left of minimise (the bar, right to left: close, full screen,
  minimise, tile). It opens a native menu under it (layer 10002):
  left, right, top, bottom, grid, and float when the window is tiled. Pick = `webwindows.tile {id, slot}` →
  `tile()`. A half makes a 2-split; the page's other tiled windows keep a tile, and an empty half takes the page's
  topmost floating window (two windows, one split). Grid tiles the window with the page's other windows (2-4, layout
  by count, this one first). A corner makes the 2x2 grid; empty corners stay empty until a window opens.
- **Drag to an edge:** moving a window by its bar (one finger) with the finger within 24 dp of the work area's
  left/right edge shows a translucent snap hint (layer 10001) of the half. Within 120 dp of the top/bottom there, it
  shows the quarter. Letting go there puts the window into that tile at once (its last frame covering the tile), then
  the page tiles it. A tiled window dragged elsewhere by its bar floats again.
- **Switcher:** "Split screen" with web windows on: pick the first app, then 1-3 more. A banner counts them and has a
  **Split** button; the 4th pick tiles at once (`ui/recents.tsx splitTiles` → `tileApps`). The apps open as web
  windows on the home page on screen, tiled in pick order. With web windows off, it stays Android's split (second pick).
- **OnePlus's own split entry points** are off while web windows are on: `Settings.Secure
  double_finger_split_screen_enable` and `Settings.System recommender_split_screen_enable` (both 1 on the phone,
  read 2026-10-30). They are set to 0 at SystemUI's connect, and the old values are restored when the setting goes off
  (`WebWindowTiles.splitEntryPoints`, HACK: OxygenOS private keys).

### Fallback: Android's split

- `WebWindows.open` refuses an activity with `resizeMode` UNRESIZEABLE and targetSdk < 36 (Android 16 ignores the flag
  on large screens from 36). Log: `fallback: <pkg> keeps Android's own window/split, not a web window: not resizeable
  ...`. The launcher then launches it as before; the switcher's split uses `tasks.split` (Android's) for the first
  two picks.
- After every launch on a window's display: no task on that display 3 s later (the app refused it, or its launch
  escaped) → the window goes and the app opens as Android's own window. Log: `fallback: <pkg> has no task on display N
  3000 ms after its launch`.

### Shots

`shell/dev/shots.mjs` scenes `ww-tiles-2/3/4` (unfolded, unfolded-land): the page's tile rects painted with stand-ins
for the native frame, bar and handles (`TILE_PAINT`; on the phone those are layers). Run:
`shell/dev/shot.sh OUT 'ww-tiles'`.

### Phone check

With the APK shipped and the user idle, open two apps from the launcher (web windows), then:
- tap the *tile* button on one bar → menu; pick left → `window N: tile left (its tile menu)`, page console
  `[tiles] page P: 2h [N,M] (left for window N)`;
- drag the divider → `divider P:x: K live moves in T ms (last frames scaled/cropped, no veil), 0.41 -> snapped 0.33`;
  then helper resizes for both displays; no white flashes while dragging;
- drag a divider to the edge → `... let go at 0.05: windows N leave the tiles (to the dock)`;
- drag a window by its bar to the left edge → hint shows, `window N: snapped to tile left ...`;
- switcher → card menu → Split screen, pick 2-4 → `[tiles] page P: 3 [..] (split screen)`;
- `dumpsys SurfaceFlinger --list | grep powos-ww-divider` shows the handle layers;
- `settings get secure double_finger_split_screen_enable` → 0 while web windows are on.

### Not yet

- Touch routing into the app is still v0 (the page forwards body touches).
- In a 2x2 grid the two handles cross at the centre. The vertical divider wins a press there; there is no 2-D drag of
  both at once.
- Divider handles sit above floating windows that overlap a tiling.
- No swap of two tiles by dragging one onto the other; no per-tile resize from the outer edges (dividers only).
- The snap hint is a plain rectangle (no corner radius: the layer is scaled from 8x8).

---

## A split pair is one app everywhere (2026-11-09, branch agent/split-apps)

User ask 2026-10-31: "a split pair is ONE app entry everywhere (switcher, recents, ...)". Behaviours asked for, and status:

- [x] Switcher: Android's split is one card (d985ffbd, bf8ba934: `ShellBridge.splitCard`), tap restores it, swipe closes both.
- [x] Dock: Android's split is one group cell (`ui/dockgroups.tsx` `DockGroup.native`, from `ui/splitpair.ts` `livePair`),
  as a web window tiling already was (DG1); a tap brings the split back (`tasks.openSplit`), never one app alone.
- [x] Recents (dock recents page, recents widget): a pair used lately (Android's split, a 2-4 window tiling) is ONE entry
  (`ui/pairs.tsx` `recentEntries`, `PairCell`); its apps get no entry of their own. Kept across restarts (store `pairs`,
  6 at most); an app opened alone ends its pair (`state.ts launch` -> `forgetPairOf`).
- [x] Launched together: a recent pair's tap -> the split back while it stands; web windows on -> tiled again
  (`tileApps`); else `tasks.launchPair` (host): WM Shell's split of their tasks with the recents role, otherwise
  Android's public `FLAG_ACTIVITY_LAUNCH_ADJACENT` in one `startActivities` (`Tasks.launchAdjacent`) - the non-root path.
- [x] Closed together: the switcher's swipe removes both tasks (existing).
- [ ] Switcher: a web window tiling as ONE card (today each tiled window has its own card).
- [ ] Non-root: a way to MAKE a pair without the recents role (an app menu's "Split with..." -> `launchPair`); a non-root
  install can't see WM Shell's split (`livePair` stays null), so its pairs come only from PowOS's own launches.
- [ ] A pair pinned to the dock (a saved app pair, as Launcher3's).
- Device check: `tools/phone/verify/board-look-windows.sh pair-entity` (dock cell, dock tap, recent pair, pair launch).

## An app into a desktop window (2026-10-30)

One path makes a running app a web window: `ShellBridge.toWebWindow(task)`. A web window's full-screen app goes back
into its window; a web window already is shown; any other app gets a new window on home's current page holding its
existing task (`webwindows.adopt` -> `adoptWebWindow` -> `webwindows.open(key, rect, task)` -> `WebWindows.adoptNow`
moves the task onto the window's trusted display), at its freeform bounds, else its last place by hand
(`WindowPlaces`), else a centred default. Callers: the switcher card's "PowOS desktop window" and "Back to window", and
the system's "..." app-handle menu.

That menu is OnePlus' `FullscreenCaptionHandleMenu` (Split screen / Floating window / Close), not AOSP's desktop handle
menu: its items are fixed, and AOSP's menu (with its Desktop button) only exists when `config_isDesktopModeSupported`
(false here) swaps in `DesktopModeWindowDecorViewModel` for every task. So `SystemFloat` relabels the menu's "Floating
window" (`com.android.systemui:string/caption_menu_text_zoom`) to "Desktop window" with a fabricated overlay
(`com.android.shell:PowosDesktopWindowItem`) while `powos_web_windows` is 1, and converts a task that goes from full
screen to floating (OnePlus' zoom mode 100, or freeform) without PowOS's hand (`FreeformTasks.markOwnFloat`). Setting
off: the overlay is disabled, nothing converted.

With tiles (above): the adopted window joins home's current page like any window opened there. If that page has a
tiling with an empty tile, it fills that tile (`fillEmptyTile`, the same rule as `openWindow`; its adopted frame is kept
as `untiled`, so a float out puts it back where the app was). Otherwise it floats at that frame, on top, and a full
tiling stays untouched. Chosen this way because an empty tile only exists to wait for the next window, and an adopted
app is that next window, so it gets no exception. Pushing a tiled window out to make room would rearrange what the user
set up. Full screen, close, minimise and the tile menu then behave as for any web window (a tiled one leaves its tile
as in "Leaving a tiling"). An app whose activity can't be a web window (`unresizeable`) returns -1 from `open` and
keeps its task where it is.

---

### Display 0's rotation after a move (2026-11-11, board inner-screen-stays-landscape-after-an-app-moves)
An app adopted from full screen (the camera at 11-11 21:45) can turn display 0 (rot 0 -> 1) before it moves into its
window. Home asks UNSPECIFIED, and with auto-rotate on WM gives UNSPECIFIED the sensor's proposal - none while the
phone lies flat - else the LAST rotation: the inner screen and home stayed landscape. Home's rotation at its pause is
kept (shell/HomeRotation.kt); WebWindows.moveTask, taking a task off display 0, has home ask that rotation for a moment
(NOSENSOR for 0) and give it up once display 0 is there (logcat PowosHomeRotation). Check: verify/inner-rotation-back.sh.

## S6: Linux windows as web windows (2026-10-30, branch ww-linux; first slice, not yet run on the phone)

The user, 2026-10-30: **"The Linux windows are not launching like the other Android Windows with like the web OS
window"** and **"Linux apps still use the old launcher."** Before this, with `powos_web_windows` = 1, Dolphin still
opened as a `PowosWindowActivity` freeform task with the old `WindowFrames` overlay bar (plain "Dolphin", no icon,
another bar and glass): shots `screen-1793381345898.jpg`, `screen-1793382050699.jpg` in the phone's powos-ai-shared.
Manager spec X1-X3: Linux windows open through the same web-window component (bar, glass, shadow, move, resize,
two-finger scale, z-order, tiles); the content fills its frame exactly; nothing draws outside its frame.

### Design: one window model, two sources

A web window (`WebWindows.Win`) has a container, the native frame (`WebWindowChrome`), geometry from the page (`w.f`)
and the finger, and a **content layer** in the mirror's place (`Win.mirror`). The source is either an Android
app's VirtualDisplay mirror (S1-S3) or, new, a **KWin toplevel** (`Win.linux: LinuxSource`). Everything that places,
crops, rounds, orders, hides, hit-tests and moves a window is the same code for both; only the source-specific steps
branch on `linux` (size, input, close).

| step | Android app (S1-S3) | Linux window (S6) |
|---|---|---|
| opens | page `openWindow` → `webwindows.open(key, rect)` → helper VD + mirror → launch | KWin `open <id> <app> <caption>` → `WindowTasks.open` → `WebWindowSource.offer` (instead of a `PowosWindowActivity` task) → ShellBridge's host → `WebWindows.linuxOpened` → page `webwindows.adopt {kwin, key, label}` → `adoptWebWindow` → `webwindows.open(key, rect, -1, kwin)` → `WebWindows.openLinux` |
| content | `mirrorDisplay` layer tree | a buffer layer `powos-ww-<id>-linux` in the container; `Surface(content)` given to the **same consumer** (`Native.nativeStartWindow`, native_consumer.c, pre-rotated buffers of kwin 0041) PowosWindowActivity's SurfaceView used |
| size | `VirtualDisplay.resize` (helper) | `size <id> <w> <h>` to KWin + the consumer's crop + the buffer queue's size (`Transaction.setBufferSize`, applied at once) |
| body touches | page forwards (v0) | **native**: `onTouch` → `linuxBodyAt` → the whole gesture (every pointer) to KWin with `nativeSendWindowTouch/TouchFrame`, mapped to body px through the frame's place and scale; `focus <id>` to KWin on the first touch of another window |
| close (bar) | tasks removed, VD released | `quit <id>` (KWin closes the window, then ends the app, kwin 0041) |
| KWin closes it | — | `close <id>` → `linuxClosed` → the window goes, nothing told back |
| full screen button | a real full-screen app on display 0 | (not yet) the work area's maximise |

**X2 (no crop, no offset).** The buffers are the screen's size (as PowosWindowActivity's `buffersFor`); KWin draws the
window from their top left at the size it was told (`size` = the body's px); the consumer's crop and the content
layer's buffer-queue size are that same body size, so a buffer shows 1:1 at the body's top left. A resize allocates
nothing; until KWin lays out at the new size the last frame stays anchored top-left (a queued frame of the old size
is dropped by the queue, never stretched). On the shots, Dolphin's Places panel is whole while its compact view's
first column is cut and its own horizontal scroll bar shows: that cut is inside Dolphin's view (scrolled), not the
Android crop, which would cut the Places panel first. To recheck on the phone with the new path.

**X3.** The container is cropped to the frame and the work area, the content to the body (`frameAt`, unchanged).
Popups still render inside the toplevel's buffer (kwin 0013) and are confined to it (0027), so nothing of a Linux
window draws outside its frame - the price is Z3 (S7 below).

**Fallbacks (the old path stays).** Web windows off, folded, no home bridge, a KWin without `size`, a full-screen
application (`open ... fullscreen`: a game stays a full-screen task), or a window whose parent is a task: a
`PowosWindowActivity` task exactly as before. A window offered to the page and not taken within 3 s
(`LINUX_ADOPT_MS`: no page, a page from before S6), or `openLinux` without a surface: `WebWindowSource.fallback` →
`WindowTasks.openAsTask`. Home's bridge closing (`closeAll`: the activity destroyed, a fold) hands every Linux web
window back as a task (`handBack`), never quits the app. Such a task is not kept for good: KWin's next `open` (show
again: a launch, a tap on the app) of a window that has a task, while web windows take windows, moves it into a web
window and finishes its task without telling KWin (`WindowTasks.moveTaskToWeb`, then `replaced()`); full-screen ones
(games) and a game's launch window keep theirs. Before (11-07 16:25), Steam's main window, handed back as a task by an
app restart, was raised as that task behind the unfolded home on every tap: "live", then "in the background" at once,
no web window in 161 s. A launch never waits for that show again: the raise of a task (`ShellBridge.launchLinux` ->
`restoreLinux`, home's tap and `apps.launch`) sends KWin nothing, so 11-08 00:58-01:39 Kate's task 2828 and Steam's
2815/2816 (from the 22:50 APK restart) stayed tasks floating over home - ww-glue/ww-resize/window-bench timed out,
ww-popups found no Steam main window, and Kate's task took the e2e's close-button taps. `launchLinux` now moves the
app's tasks into web windows first (`moveLinuxToWeb` -> `WindowTasks.moveToWeb(taskId)`, the same rule, offer before
`replaced()`); home's placeholder for the launch takes the window's `webwindows.adopt`. Launch windows (LaunchWindows' splash tasks) are not opened
while web windows want Linux windows (`Runtime.openRooted`); a launcher tap on a Linux app that has a web window
brings it to the page (`ui/webwindows.tsx linuxWindow`), as an Android app's does.

No KWin change: the slice uses only what KWin 6.7.5-3.49 (installed) already says (`caps`: `size`, `quit`, `nodecor`,
pre-rotation). Install order: any. An older APK keeps the task path; the new APK with an older KWin without `size`
keeps it too.

Files: `engine/.../WebWindowSource.java` (new: the host interface, the consumer and control calls for the app module),
`WindowTasks.java` (`open(..., web)`, `openAsTask`, `onWebWindow`, `session`), `shell/WebWindows.kt` (`LinuxSource`,
`linuxOpened`, `openLinux`, `linuxClosed`, `dropLinux`, `linuxBodyAt/linuxDown/linuxInput`, the Linux branch of
`place`, `fullScreen`), `shell/ShellBridge.kt` (`linuxWindows` host: app id → `l:<desktop id>` key, name, icon;
`webwindows.open` with a KWin id), `Runtime.kt` (no launch window), page `ui/webwindows.tsx` (`adoptWebWindow` with
`kwin`, `linuxWindow`), `state.ts`, `bridge.ts`, `types.ts`.

### Phone check

With the APK installed, unfolded, `powos_web_windows` = 1 and the user idle: open Dolphin from the launcher.
- logcat `WebWindowSource: open N (org.kde.dolphin): a web window`, `PowosWebWindows: KWin window N ... offered to the
  page as l:org.kde.dolphin`, `window W: KWin window N ... as a web window, WxH`, `consumer up, buffers ...`; no
  `PowosWindow` / `LaunchWindows` lines for it, no `fallback:`.
- `dumpsys SurfaceFlinger --list | grep powos-ww-W` shows `powos-ww-W`, `powos-ww-W-linux`, `-bar`, `-back`;
  `dumpsys activity recents` has no `powos-window://N` task.
- the shot: Dolphin with the same bar as Chrome's (icon, "Dolphin", tile/min/full/close), its Places panel at the
  body's left edge, nothing outside the frame; drag the bar (moves), an edge (resizes: then
  `size N w h` and Dolphin re-lays out), two fingers on the bar (scales); tap a folder (opens: touches reach it); the
  close button → `quit N` and Dolphin's process gone a few s later.

### Next steps (not in this slice)

- **Z3 / S7, popups as their own surfaces:** KWin control word `web <id> 1` (new kwin patch): popups not rendered into
  the toplevel's buffer and not confined (0027 off for it), each exported as its own surface id
  (`popup <id> <parent> x y w h`), placed by the host under the window's container above the content (not cut by its
  crop). Until then Dolphin's menus stay inside its window.
- **Transient toplevels** (File > Properties) already arrive as their own KWin windows, so they open as their own web
  windows; grouping them in z above their parent is not done.
  - **T1 (2026-12-09, done):** a window KWin ties to a web window ("parent <id> <parent>", kwin 0044: same process,
    no transient-for - Steam's "Steam Dialog", an app's second window) reaches the page with its parent's web window
    id (`WebWindowSource.parentOf` -> `LinuxOffer.parentKwin/parent` -> "webwindows.adopt" / the snapshot's
    `pendingLinux[].parent`). The page opens it as that window's **child** (`WebWin.parent`): on the parent's page,
    centred over it (`transientPlace`, at most 80% of it), never a launch's placeholder; `raise` brings a window up
    with its children just above it; `forget` closes its children when the user closed it, and lets them go on alone when its app did (Steam's sign-in window). Gate scene `ww-transient`, JVM
    `WebWindowsTransientTest`.
  - **T2a (2026-12-09, landed, kwin 0078 / pkgrel 3.85, not on the phone yet):** a web window's real transient-for
    dialogs (Dolphin's Properties, a file picker, a confirm box) are windows of their own. The app says "web-dialogs
    <id> 1" (cap `web-dialogs`, `WebWindowSource.webDialogs`, sent at the consumer's start next to "web"); KWin then
    exports each managed transient-for window of that task (dialog type, or a normal window with a parent - never a
    popup/menu, those stay 0063's) as its own window task with "parent <dialog> <id>" before its "open"
    (`AnlandWindowTasks::exportDialog`/`dialogOwner`, ahead of 0044's same-process guess) and no longer draws it into
    the parent (`ownsDialog` checked first in goLive's windowAdded and `attach`; ones already drawn move out when the
    app says it, `setWebDialogs` -> `unwatch`). An Xwayland dialog waits for its surface. A focus on the parent brings
    its modal dialog's task to the front (`focus()`: `findModal()` -> "open"). Tasks that never said it: unchanged.
    Tests: `pkgs/kwin/test/web-dialogs-source-test.py` (in `test/run.sh`), JVM `WebWindowsTransientTest`.
  - **T2b (2026-12-09, landed, kwin 0079 / pkgrel 3.86, not built or on the phone yet):** the page side of dialogs.
    (1) **Size:** 0078's "parent <dialog> <id>" line carries the dialog's own client size in the task's px and its
    modality, "parent <dialog> <id> <w> <h> <modal>" (`clientSize() * targetScale()`, `isModal()`; 0044 readers use the
    first 3 fields). `WindowTasks.dialogs` -> `WebWindowSource.dialogOf` -> `LinuxOffer.dialog`; `offerToPage` turns it
    into CSS px and `WebWindows.dialogFields` puts `size` {width, height} (the body) and `modal` on the adopt event and
    the snapshot's pending offer. `transientPlace` frames the dialog at that size (+ the bar), centred over its direct
    parent, clamped into the work area; no size (an older KWin): the old guess (80% of the parent). (2) **Modal:**
    `WebWin.modal`; a press on a window's body while a modal descendant is up (`modalOver`) raises the parent group and
    the modal at once and focuses it (`pressToModal`, no wait for KWin's "open"); the parent's app gets none of the
    press. (3) **Chain:** a dialog of a dialog is that dialog's child (KWin's `dialogOwner` = the nearest task), placed
    over it, raised as one chain, and closing a window closes every descendant (`forget`). Gate scene `ww-dialogs`
    (`dev/ww-dialogs-check.js`), JVM `WebWindowsTransientTest.dialogCarriesItsSizeAndModal`, kwin
    `test/web-dialogs-source-test.py`. Phone check (after kwin 3.86 is built + installed): Dolphin > File > Properties
    opens as a child web window at its own size centred over Dolphin, Dolphin's buffer shows no dialog, a tap on Dolphin
    while a modal (e.g. a delete confirm) is up raises the confirm and Dolphin does not react; KWin log "is a dialog of
    window task". (4) **Modal parent (2026-12-09, page only, landed, not on the phone yet):** while its modal dialog
    is up the parent behaves as a desktop modal parent - its frame (bar and body) is dimmed by `.ww-modal-scrim`, a
    page element over the frame (the app's buffer is not touched); it has no resize edges; a press on its bar or any of
    its buttons (close included: the close asks the dialog first) raises and focuses the dialog instead
    (`pressToModal` in `Controls`/`TitleBar`/tab close). **Picked:** a drag of the parent's bar moves the dialog with
    it by the same step (KWin's/GNOME's attached modals; `moveGroup`) - no tile drop, tab join or full screen during
    it, and a tiled/maximised parent doesn't move. The modal closed: the scrim goes (`modalPairs` computed) and the
    parent gets the host focus back (`forget` -> `focusWin(parent, true)`). Every other gesture on the parent's frame
    (a pinch, two-finger scroll/zoom, a tab press, a long press's menu, a double tap) goes through `modalGate`, the
    frame's capture-phase entry (usePinch's down): stopped, it raises the dialog; only the bar's first finger goes on
    (the group drag). Gate `ww-dialogs` part (4), pinch included. Left: KWin may still act on the parent's own
    keys/focus until 0078's focus hand-off.
- **Tiles:** a Linux web window is in the page's model like any window, so the tile menu, dividers and snap use it
  unchanged (a divider's live cover scale uses its body size); not yet tried on the phone.
- **Switcher card:** a Linux web window has no Android task, so no card; it needs a card from the host
  (`contentShot` of its content layer) in `recents.tasks`, and the dock's running state for `l:` keys.
  - **Cards of windows no desktop entry names (2026-12-09, kwin 0080 / 3.87):** the user 19:46, "these two windows
    dont rend": Wine's vu.com console and its "Activation" dialog were empty grey cards with a blank icon. Two causes.
    (1) No icon: the card's icon is its key's (`l:<appId>`), and Wine's "vu.com" / Proton's "steam_proton" name no
    .desktop file, so `/_icon/l:vu.com` was a 404. KWin now writes each window task's own icon (`Window::icon()`: X11
    `_NET_WM_ICON` - Wine/Proton set it from the exe's PE icon -, else the desktop file's, else KWin's generic one) to
    `$XDG_RUNTIME_DIR/window-icons/<id>.png` (the app's `files/run`) before "open", again with `icon <id>` when it
    changes, removed with the task; `ShellBridge.linuxCards` uses the desktop entry's icon, else that file
    (`LinuxWindowIcons`, served at `/_wicon/<id>.png?v=<mtime>`). (2) No picture: `ThumbCache`'s blank check decoded
    the 720 px card at 1/16 (45 px), averaging a dark console's text and a dialog's labels away, so the real capture
    was judged blank and never served; it now keeps >= 160 px (`sampleFor`). A Linux card's last good picture is kept
    per window (`<key>#w<window>`), never another Proton window's. Phone check `switcher-x11-cards.sh` (two xterms
    shaped like the Wine windows, no desktop entry); JVM `LinuxWindowIconsTest`, `ThumbCacheTest`; kwin
    `test/window-icon-source-test.py`. Left: the web window's own bar icon (`LinuxOffer.icon`) still only the desktop
    entry's.
- **Keyboard:** `SystemIME` hosted by home for the focused Linux web window (kwin 0010/0012/0016 text focus), and
  hardware keys (`nativeSendWindowKey`) from home's key dispatch while a Linux web window has focus (S5).
- **Title updates** (`title <id>`): the bar shows the app's name; a caption change is ignored (WebWindowChrome is being
  reworked by bar-merge).
- **Full screen:** an app going full screen (`fullscreen <id> 1`) stays in its window; the bar's full-screen button is
  the work-area maximise. A Linux full-screen app as a real full-screen surface is open.
- **Client-side frames (CSD, kwin 0046 / 3.53, 2026-10-30):** KWin says `decor <id> 0 own` for an undecorated normal
  window or dialog that draws its own frame (Wayland: kept client-side decorations; X11: `_MOTIF_WM_HINTS` no
  decorations or `_GTK_FRAME_EXTENTS`). The page shows no PowOS bar over it (`WebWin.ownFrame`, adopt payload +
  `webwindows.frame`); the task path's `WindowTasks.drawsOwnBar` follows the same rule (an older KWin: PowOS's bar). Its
  own drag/resize (`xdg_toplevel.move/resize`, `_NET_WM_MOVERESIZE`) is cancelled in KWin and sent as
  `moveresize <id> move|<edges>`: `WebWindows.linuxMoveResize` cancels the touch to KWin, the page's Body drives the
  frame with the same pointer (`appDragMove`: moves/untiles/snaps like the bar, resizes like an edge; held still 500 ms:
  the tile menu). Its maximize (button or double click on its tab strip) = PowOS full screen, minimize = the dock.
- **Borderless is not a frame (kwin 0068 / 3.76, 2026-11-09):** of the windows without KWin's title bar, one that asked
  for full screen has no frame at all (immersive/full screen), one that bypasses the WM (X11 override-redirect) is never
  a window (a popup drawn into its app's task, 0062), and an undecorated one is `own` only with proof it draws a frame:
  `_GTK_FRAME_EXTENTS`, an xdg toplevel's CSD, or it started its own move/resize. `_MOTIF_WM_HINTS` "no decorations"
  alone (Steam's CEF window, and every game's borderless window: Wine `WS_POPUP`, Unity `-popupwindow`, SDL borderless)
  counts only while the window is resizable and did not open at its output's size, so a game's window keeps PowOS's bar
  (close, full screen, resize) by what it is, for every game (`AnlandTaskPolicy::drawsOwnFrame`; the user 11-08,
  Broforce "without a title bar, so there's no way to resize it or make it fullscreen"). The app's
  `WebWindows.pageOwnFrame` keeps a known game's (`isGame`) bar too, for a resizable borderless game.
- **Content = the visible frame (kwin 0046):** an undecorated window is shown and sized by KWin's `frameGeometry` (the
  X11 client geometry includes `_GTK_FRAME_EXTENTS`, the shadow): before, Brave's frame sat ~16 logical px inside the
  body with a dark gutter left/right/bottom and KWin's refit loop ("took 543x628 itself, the task is 504x606").
- **Frame pacing (kwin 0046):** `window task N frames: last 5 s C commits, D drawn (fps); commit -> drawn median/p90/max`
  in KWin's log (`/run/powos-app/hyprland.log`) every 5 s while the window draws: commits > drawn or a long
  commit -> drawn = the per-toplevel path holds frames; commits ~= drawn at low fps = the client (Xwayland/Brave).
- **KWin's screen = the windows' screen (kwin 0048 / 3.55, 2026-10-31):** with web windows no desktop consumer
  connects, so KWin's only output kept the size of the screen KWin started on (the folded cover: 1116x2484 px =
  496x1104 logical) while the windows sat on the 2268x2440 inner screen. Qt clamps a QMenu to its QScreen: Dolphin's
  hamburger menu (312 logical wide) opened at x 184 = 496 - 312, far left of its button (log "also draws ... popup,
  312x400+184+251"). Now a window task's buffers (made at the Android screen's size) resize the output while no
  desktop consumer is connected (log "no desktop consumer: the output follows the window tasks' screen"); a live
  desktop consumer still decides. Popup placement itself was right: drawn relative to the toplevel's client area.
- **Home restart:** windows are handed back as tasks; re-adopting them as web windows when home returns (KWin's
  `session` list) is open.
- **App restart / KWin restart (kwin 0060, 2026-11-06):** an app restart (APK install, force-stop, crash) takes the
  display daemon down and every window task goes back to KWin's desktop ("lost the display daemon"). KWin kept the old
  app's `export-new 1`, so the new app's `export-new 1` was a no-op and no sweep ran: every Linux window stayed on the
  hidden desktop (no task, no web window, no `powos-ww-*-linux` layer) until a session restart. KWin now forgets the
  app's `export-new` when its daemon goes and on its `hello`, so the re-told one sweeps the windows out again (each is
  offered to home's web windows). A window shown as a task also drops its desktop mark (0025/0034): Dolphin, marked
  during a moment the Plasma app was on screen, skipped every later sweep. A new KWin starts with `export-new` off and
  sweeps the Qt clients that reconnect. Check: `tools/phone/verify/kwin-restart-windows.sh` (both restarts, Kate +
  Dolphin back live with their layers within 20 s, Dolphin's body not a flat fill).

---

## `.pow` web apps in web windows (issue #8, 2026-11-09)

The fleet's `.pow` services open as PowOS apps in web windows. **Every `.pow` site is an app, automatically (the user,
2026-11-23):** "I want all .pow stuff as apps automatically even when new ones gets added or removed maybe with some
indicator of whether its pwa or whatever". This reverses the owner decision of 11-09 ("Nothing is added on pairing:
only what the user installs").

- **Sync** (`WebApps.kt`, pure rules in `WebAppSync.kt`, `WebAppSyncTest`): at app start, on every default-network
  change (Wi-Fi, mobile, a VPN coming up or going) and every 15 min, the launcher fetches the catalog from the joined
  realm (else `powstation.pow`; nothing on a device set up standalone). New hosts are added, hosts the catalog no
  longer lists are removed - only after a successful, non-empty fetch; a failed fetch changes nothing. Ids stay
  `w:<host>`, so dock/quick-launch places, the icon PNG and the site's WebView data survive syncs; an icon is read
  again only when its URL changed or its file is missing, never a sleeping service's favicon before it was opened.
  An app the user removes ("remove from launcher", PowApps' Remove) stays out (`files/webapps-removed.json`) until
  PowApps installs it again.
- **Indicator**: `apps.list` gives each web app `web` (`pwa` = has a manifest, `page`, `sleeps` = behind autosleep:
  wakes on open, the first open is slower), `webCategory` and `offline` (the catalog didn't answer on the last try:
  off the LAN/VPN; the apps stay). The shell draws a small chip on the icon's lower right (apps.tsx WebMark: grid,
  globe, moon, wifi-off; the icon fades when offline) and a line under the name in the app menu. Gate shots
  `web-app-marks`, `web-app-menu`.

- **Catalog**: PowStation `GET http://powstation.pow/v1/apps` (powos-enroll, read-only, LAN/VPN, no token): every
  whole-site `*.pow` Traefik router, probed through Traefik for its web app manifest (name, `start_url`, icons, theme)
  or `<title>`/icon. API-only routes are left out. A route behind `autosleep@file` is listed but never fetched (no wake).
  A site that doesn't answer once (timeout, 5xx) keeps its last good entry. A compose's `x-pow.services.<svc>.app`
  (name/icon/category/path; docs/PLATFORM.md "Launcher apps") is preferred over the page; nothing can hide a site.
- **Store**: PowApps' "Pow web apps" section lists it (now mostly redundant: everything is installed); Install / Remove call the launcher's `WebAppInstallActivity`
  (`dev.omalauncher.action.INSTALL_WEB_APP` / `UNINSTALL_WEB_APP`, startActivityForResult; only `com.powapps` may call
  it, only http(s) `.pow` URLs are taken).
- **Launcher**: `shell/WebApps.kt` keeps them (`files/webapps.json`, icons `files/webapps/<host>.png` read when an app
  arrives, from the manifest icon or `/favicon.ico`); `apps.list` gives each as `w:<host>`, kind `web`. A tap opens
  `WebWindows.openWeb`: `WebAppActivity` (one WebView on the site; other hosts go to the browser) on the window's own
  display, one window per site. Without web windows (folded, setting off) it opens as its own document task.
- **Not yet**: live running/asleep state on the icon (the mark is the catalog's static `sleeps`), pinning to the home grid (ShellHome pins
  Android/Linux shortcuts only; dock and quick launch take it), SVG/data: icons (the letter icon shows), PowApps
  reading the launcher's installed list (it keeps its own).


## Hung-client helper retirement (2026-11-15, KWin 6.7.5-3.80)

The 3.79 XCB check `~/.cache/powos-verify-queue/done/20261115-020427-36457-a-hung-game-crashes-kwin-and-kills-all-linux-app.log`
failed retirement: KWrite PID 6267 was absent and window w16 gone, but the exact helper
8887 (start time 4200956) remained `live:S` through the deadline. Kate w17 rendered and
KWin PID 11055 survived. The companion full log is
`~/.cache/powos-verify/kwin-hung-client-1115-0205/kwin.log`. This run establishes an orphaned
helper, not a KWin crash; it stopped on XCB, so does not establish the Wayland result.

Source inspection: X11 `releaseWindow`/`destroyWindow` and `XdgSurfaceWindow::destroyWindow`
emit `Window::closed()` before `unref()`. Upstream KillPrompt did not listen to close;
pong and the X11/XdgToplevel destructors only called `quit()` (QProcess::terminate).
A logically deleted Window retained by references is the leading explanation for the
missing retirement, **not runtime-proven**: that log does not trace close delivery,
reference counts or destructor entry. No reference-retention cause is claimed fixed.

Patch 0073 retires the owned helper on logical close using the owned QProcess as the
connection context (KillPrompt is not a QObject). Close is terminal for that owner;
ordinary pong retirement still permits a future prompt. Repeated quit is idempotent.
Quit during Starting is latched and honored on `started`; a second start cannot race
an existing Starting process. No PID is saved/signaled, no broad process cleanup,
blocking wait, permission changes, or forced-kill fallback is introduced. This is an
owner-lifecycle correction, not a platform workaround (no new HACK registry entry).

Diagnostics distinguish `owner closed`, `late start after quit`, `helper error`,
`helper retired`, and `helper still active after quit` (a non-blocking, context-bound
3-second diagnostic timer only). A close log followed by a still-active warning means
close was delivered but retirement did not complete; absence of the close log is a
different investigation. A terminate request is not represented as proof of exit.

Validation: `targets/android/pkgs/kwin/test/killprompt-source-test.py TREE` checks the
canonical patched source for close-before-unref in both protocols, process-scoped
connections, close/Starting guards, idempotence, diagnostics and preserved destructor
paths. **Structural only:** it does not execute Qt signals, hold an actual Window
reference, create a real Starting process, compile KWin, or prove helper termination.
No build/deploy/device check was run by the patch agent. The coordinator must build
with `targets/android/build-pkgs.sh kwin`, then run the unchanged
`tools/phone/verify/kwin-hung-client.sh` via the verify queue for **both XCB and Wayland**;
exact helper identity retirement, Kate rendering and KWin survival remain required.
