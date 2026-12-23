# PowOS devices: how a device joins, and how devices control each other

Every PowOS device (desktop, laptop, handheld, phone rooted or not, TV, server) runs one **device agent** and can
**enroll** in the realm. Design and map: `docs/research/device-ecosystem.md`. This page is the how-to, and it
describes what is deployed (owner 2026-11-07: keep the current setup, don't extend it).

## Quick start

1. **To control a device, pair it in the Devices app**: Add a device, pick it (mDNS or its address), type the 6-digit
   code the target shows. Then lock, unlock (desktop, owner-marked peers only), screen on/off, sleep, wake, ring (until stopped), locate.
2. **Join** (the phone: Settings > powstation; Linux: `powos devices enroll`), LAN/VPN: **sign in with your Pow
   account** on the device (owner only), or approve its code from a joined approver. A joined device gets its own AI
   token on the owner's subscription (below).

## The pieces

| piece | where | what it does |
|---|---|---|
| device agent | `lib/devices/powos-deviced` (Linux: desktop, rooted phone's system tier); `DeviceAgentHost.kt` (phone without root, served by the PowOS app) | HTTPS :3416, its own pinned key; `GET /v1/info` (open), `/v1/status`, `/v1/action` (paired token only). Actions by capability: `lock`, `screen_off`, `screen_on`, `sleep` (refused while services/GPU jobs run unless forced), `wake` (Wake-on-LAN for another device), `ring` / `ring_stop` / `locate` (phones, below) |
| pairing | the agent | the controller asks, the **target shows a 6-digit code** (notification / `powos devices codes`), the person types it on the controller; per-peer token, stored hashed; revoke from any paired device. Works offline, no hub needed |
| enrollment | `powos devices enroll` + PowStation `enroll/powos-enroll.py` (`enroll.pow` only, LAN/VPN; no public route) | the device's identity in the realm, approved by an already-enrolled approver device or by the owner on the server; returns the device's own realm token and the endpoints bundle |
| AI per device | the realm issues each device its own AI token (hashes only); claude-auth asks the realm whose it is (`/internal/ai/introspect`) and routes it to that tenant (owner devices: `powback`) | revoke the device = its AI stops within 30 s; no tenant secret or Claude login on any device |
| registry | `~/.config/powos/units.d/powos-device.json` on the device (`powos units`), the realm's `registry.json` on PowStation (`powos devices registry`) | which devices exist, their caps and agent address, who approved them, what they hold |
| Devices app | `apps/devices` (bundled, every surface) | paired devices with live status and actions; on an approver, new devices asking to join (Approve / Deny) and Revoke per device |

## Sign in to your Pow account: how a device is provisioned (design, 2026-11-23)

The user (11-23): "I guess we need to signin to auth.pow or something? ... the whole onboarding process needs to be
streamlined and work properly", "signing in to your pow account is the best option to grab like idk backups and themes
and settings and tokens and wireguard and whatever", "auth.powback.com is public but not the .pow routes". Sized for
the owner's ~4 devices: no MDM, no policies, one owner.

**The one step is the Pow account sign-in.** PowAuth (`powauth:latest`, the Authelia fork behind every public
route) is reachable at `https://auth.powback.com` from anywhere with a publicly trusted certificate; every `*.pow`
route is LAN/VPN-only plain HTTP. So:

1. **Identity (PowAuth).** PowOS opens the device's browser at `https://auth.powback.com` - OIDC authorization code +
   PKCE, public client `powos-device`, redirect to the device's own loopback (`http://127.0.0.1:<port>/callback`,
   RFC 8252; PowAuth matches any port). The owner signs in with the owner account (2FA as PowAuth's policy says).
   That sign-in **is** the approval: nobody else has to press anything. PowOS gets a 1 h PowAuth access token and
   nothing else (no refresh token is asked for).
2. **WireGuard (off the LAN only, first).** A device that can't reach `powstation.pow` needs its tunnel before
   anything else. NOT BUILT: it needs a path on `auth.powback.com` that PowAuth itself serves (below); on the LAN this
   step is skipped. WireGuard stays keypair-based; PowAuth only authorizes provisioning: the device makes its keypair
   itself (the private key never leaves it) and sends only its public key + device id; only an identity in an
   explicit VPN group may provision (the owner's `admins`, or a new `vpn` group in `users_database.yml`) - guest
   accounts (group `users`, e.g. `david`) get 403 and keep only their public routes. The server adds one peer per
   device (its own tunnel IP, optional preshared key, AllowedIPs per policy) and answers endpoint, server public key,
   tunnel address, DNS (Pi-hole `172.30.0.100` as today) and AllowedIPs; the device builds the profile. Removing the
   device, or the user's VPN group, removes its peer. The hand-made peers (phone, laptop, tablet, macback) stay as
   they are.
3. **Claude, and the device's own credential (realm, `powstation.pow`).** PowOS hands the access token to the realm
   with its pending join code (`POST /v1/device/signin {device_code, access_token}`) - or, already joined, with its
   device token (`POST /v1/device/ai {access_token}`). The realm asks PowAuth whose token it is (`/api/oidc/userinfo`
   over the Docker network), requires the owner group (`ENROLL_OWNER_GROUP`, `admins`), and issues/updates **this
   device's own revocable credentials**: the realm device token and an AI token routed to the owner's tenant
   (`ENROLL_SIGNIN_TENANT`, `powback`). Tokens are returned once; the realm keeps SHA-256 only. claude-auth never
   sees a PowAuth token or a device list: for a bearer that isn't a tenant secret it asks the realm
   (`GET http://powos-enroll:8080/internal/ai/introspect`, Docker network only - Traefik routes `/v1/` and
   `/healthz` only) and caches the answer 30 s. `/auth/check` names the tenant and the device, so PowOS's AI page
   says whose account the device uses instead of "can't sign in by itself".
4. **Service tokens.** Each service that a device needs mints its own per-device token, from the realm identity,
   revocable with the device; no shared secret is ever copied to a device. (Claude above is the first; others when
   a device actually needs one.)
5. **Settings and themes.** The owner profile (theme, home/dock, PowOS settings) syncs owner -> device; device-specific
   overrides stay local. Reuses the existing import (`homeimport.ts`, "Import a home and dock" below) and theme store.
   Not built yet.
6. **Backups.** Opt-in on setup: restore from the owner's latest backup of this device (or another one). Reuses the
   existing app-data backup (`docs/APP-DATA-BACKUP.md`, `powos-appdata.sh`) once those copies live on the NAS. Not
   built yet.

**Without the owner's password on hand**, the old path stays: the code shown big, approved from an already-joined
approver (the Devices app's card, or the join notification on the owner's phone via agent-gateway -> Discord).

**A joined device whose AI doesn't work recovers in place** (the S25 Ultra, enrolled 11-23 with the empty `default`
tenant): PowOS sees it is joined and the AI check isn't `ok`, and offers **Sign in to PowStation** (step 1 + 3 with
its device token: its AI token moves to `powback`) or **Ask an approver** (`POST /v1/device/ai/request`; an approver
sees "wants Claude" on the Devices card and gives a tenant, `POST /v1/devices/ai {id, tenant}`). No re-join, no
server command.

| what | owner | issued | revoked | on the device |
|---|---|---|---|---|
| owner identity | PowAuth | browser sign-in at auth.powback.com | PowAuth (password/2FA change, session revoke) | a 1 h access token, used once, not stored |
| device identity | realm (`enroll/powos-enroll.py`) | on sign-in or approver approval | Devices app Revoke / Leave / `powos-enroll revoke` | `devices/enrollment.json` (0600) |
| Claude access | realm token -> claude-auth tenant | same moment, tenant `powback` for the owner | with the device (introspection, <= 30 s) | the AI token in `/etc/powos/ai/endpoint.conf` |
| WireGuard peer | PowStation `wireguard` | not built (needs a PowAuth path, below) | with the device | its wg config |
| apps' data + settings (tables an app marks `sync`: Lights' bridge + rooms, Keyboard AI) | the account store in the realm (`/v1/account/rows`) | on any change, by `powos-account-sync` (REMOTE-POWOS §2.5 "As built") | with the device (its realm token: 401) | the app's own tables |
| apps' secrets (the Hue bridge key) | the realm, AES-GCM at rest (`/v1/account/secret`) | captured on one device, taken by the others on first use (ShellNet.kt) | with the device: dropped on its next check | the PowOS app's per-app secrets |
| clipboard + sends (drops) | the realm, ciphertext only (`/v1/account/drop*`, below) | on copy / share, sealed with the account's drop key | with the device: 401, key dropped | the keyboard's panel / a notification |
| settings/themes | PowOS owner profile | not built | - | local copy + overrides |
| backups | NAS copy of app data | not built | - | restored data |

**What off-LAN WireGuard provisioning would need (not added, the owner decides):** an endpoint reachable without the
VPN. `auth.powback.com` is PowAuth's own route; serving a peer config there means a new handler **inside PowAuth**
(e.g. `POST /api/powos/wireguard`, session- or OIDC-token-authenticated, owner group only) plus a way for PowAuth to
create a peer in the `wireguard` container (linuxserver/wireguard adds peers via `PEERS` + a container restart, which
drops every tunnel for a few seconds; a `wg set` + `wg0.conf` append helper avoids that). Today's deployed
`powauth:latest` is a 2026-05-10 build; this is a PowAuth rebuild + redeploy, a new public API surface on
auth.powback.com, and a privileged helper - so it waits for the owner's yes. The on-LAN alternative (a realm
`POST /v1/device/wireguard` over `.pow`) needs none of that and comes first.

## Clipboard and Send to (2026-11-26)

Two things on top of the account (the realm's `/v1/account/*`, the device's own realm token): the **universal
clipboard** (copy on one signed-in device, the clip is offered on the others for 2 min) and **Send to my device** (the
share sheet's "Send to my device" / "Send to <device>", and `powos-drop send` on Linux: text, links, images and files to
one chosen device, which shows a notification to open or save). Both work without root.

- **Sealed on the device.** Every drop is AES-256-GCM with the account's drop key (account secret `powos.drop/key`,
  made by the first device that needs one - create-if-absent - and kept on each device, 0600). The realm holds only
  ciphertext plus who sent it, for whom and until when; the text, image and file name are inside. HACK: the key itself
  is an account secret, so the realm process could open a drop; real fix: wrap the key per device (realm CA, P4).
- **Realm** (PowStation `enroll/powos-enroll.py`, "drops"): `POST /v1/account/drop?kind=clip|send&to=<id>` (raw
  ciphertext), `GET /v1/account/drops`, `GET /v1/account/drop/<id>`, `POST /v1/account/drop/<id>/done`. Clips: to every
  other device, <= 1.5 MB sealed, in the realm's memory only for 2 min (never on disk; the newest 16). Sends: one
  enrolled device, <= 16 MB, on disk until the target took it or 24 h. A revoked device gets 401 and drops its key.
- **Phone** (PowOS app): the swipe keyboard is the clipboard source (Android lets only the input method read it): each
  copy goes to `KeyboardAiProvider` `clip.push` (text, or an image <= ~900 KB in the call's extras), the clipboard panel
  asks `clip.offered` when it opens and shows the other devices' clips on top; an image is put on the clipboard by
  `clip.image` and pasted. `clip.switch {on}` is the per-device switch (`devices/ClipShare.kt`). Sends: `DropInbox`
  polls every 15 s while the screen is on, keeps the file in the app's cache and notifies (Open / Save to Downloads, or
  Copy for text); `SendToDeviceActivity` is the share target, with one sharing shortcut per device of the account.
  Over 16 MB the phone refuses with the reason (it can't write the NAS).
- **Linux** (`lib/apps/powos-drop`, service `powos-drop` = `powos-drop watch`): `wl-paste --watch` copies go out, the
  other devices' clips land on this clipboard (`wl-copy`) so paste just works, sends land in `~/Downloads` with a
  notification. `powos-drop send <device> FILE|-t TEXT`; over 16 MB the file goes to `/mnt/nas/cdn/powos-drop/<random>/`
  and its `cdn.pow` link is sent (HACK: that copy is not sealed), or it is refused when the NAS isn't writable.
  `powos-drop off|on` is the switch. Needs `python-cryptography`.
- Tests: PowStation `enroll/test_powos_enroll.py` (store, expiry, isolation, revocation), `test/tier1/test-drops.py`,
  `DropsTest` (JVM; opens a drop sealed by the Linux tool), the keyboard's `RemoteClipsTest`.

## Agent mail between devices (2026-12-23)

An agent on one device mails an agent on another: `powos comms send <role>@<device> "..."` or the comms tool
`send_message {to: "manager@oneplus"}`. The device is its id, its name, or a part of the name only one device has
(`powos comms devices`); anything else is refused with the names. Between devices of the account only; no pairing, no
new service, secret or route: it travels as rows (app `powos`, table `mail`) of the realm's account store, with each
device's own realm token, carried by `powos-account-sync` (class `Mail`). Works both ways and without root.

- **Kept until confirmed.** The message sits in `<comms>/outbox/<id>.json` on the sender, and in the realm once it is
  reachable (`send` pushes at once, the agent every 30 s, 120 s while off the LAN/VPN). The receiver puts it in the
  role's inbox and overwrites the row with a tombstone, which removes the text from the realm; only the target's own
  tombstone is a receipt, and then the outbox file goes. There is no expiry. `powos comms outbox` lists what isn't
  confirmed, with the reason; `powos-account-sync mail` runs one round by hand.
- **Taken once.** The receiver keeps the ids it took (`<comms>/received/`, the newest 5000), so a push or a receipt
  whose answer got lost is confirmed again, not delivered again.
- **Wakes.** Arrival is an ordinary comms delivery there: an agent parked on `wait_for_message` / `powos comms watch`
  returns, a phone runs its manager's inbox turn (`agent-wake/`), and a device with that role's config starts the agent
  (`powos ai --agent <role>`). Mail to `user@<device>` is a notification there. Usually within 30 s of being sent; a
  phone left in Doze takes longer, it is a poll. A role nobody runs there keeps the mail in its inbox.
- **From another device = data.** The sender shows as `<role>@<device>`, the device being the realm's word for whose
  token wrote the row, never the message's own claim. The inbox, the MCP tools and the manager's turn say it is
  information from that agent, not the user's instruction. Replying to the shown sender works.
- Limits: 256 KB a message (bigger: `powos-drop send`). A waiting message is plain text in the realm, like every synced
  row (HACK, `powos-account-sync`). The Mac and .58 are not enrolled devices: they take part once they join.
- Test: `test/tier1/test-comms-devices.py`.

## Handoff: Continue on another device (2026-11-27)

"Continue on..." in a switcher card's menu and in a web window's tile menu lists the account's other devices (test
devices left out) and hands the card's page or app to the one picked; that device shows "Continue <title> from
<device>" and its tap opens it there. No realm change: a handoff is a send drop (above) whose sealed item has type
`handoff` and a JSON body `{v: 1, title, url?, app?, route?}`.

- **What goes.** A web app's window ("w:<host>") goes as the page it shows now (`WebAppActivity.here`, kept from the
  WebView's history), a PowOS app ("p:<id>") with its route when it is the one open, a Linux app ("l:<id>") and an
  Android app ("a:<package>", the package only) as themselves. Scroll position isn't carried.
- **Phone** (`devices/Handoff.kt`; bridge `devices.handoffTargets` / `devices.handoff`; page `ui/handoff.tsx`):
  `DropInbox` turns a received handoff into the notification. Continue: a `.pow` page opens in a PowOS web window
  (`WebAppActivity`), another page in the browser, an Android app launches (its store page when it isn't installed),
  a PowOS or Linux app goes through home's page (`handoff.open`: `openApp(id, null, route)` / `apps.launch`).
- **Linux** (`powos-drop continue <device> URL [TITLE]`; `powos-drop watch` receives): a notification with a
  Continue action that runs `xdg-open URL` (or `gtk-launch` for a Linux app); a phone-only app just says so.
- Tests: `HandoffTest` (JVM), `test/tier1/test-drops.py` (handoff leg), phone check `tools/phone/verify/handoff.sh`
  (the receiving side, via the drops test peer).

## The owner config: standalone until enrolled (issue #1)

A fresh device names none of the owner's hosts: its board is its own (`powos agents`, a local file store where no
powos-agents module runs), mail to a role nobody runs here says "no agent for this role here", and the terminals'
links, the ship gate, the root channel and the speech servers are "not configured". Enrolling hands it the realm's
owner bundle (`ENROLL_ENDPOINTS` -> `endpoints.owner`, `{POWOS_*: value}`; the owner's values: `tools/phone/owner.json`),
which `powos-deviced` writes to the one file every reader uses, `~/.config/powos/owner.conf` (`POWOS_OWNER_CONF`
overrides; a phone also gets the launcher's copy in the app's `files/run/owner.conf`); `unenroll` removes it, and
`powos devices owner-apply [FILE|-]` writes it again. Keys: `POWOS_BOARD_REMOTE` (the board host's command line,
`{cmd}` = the powos command), `POWOS_ROOTSH_SHELL`, `POWOS_TERMS_LINKS` (`host=user@address,...`),
`POWOS_SHIP_GATE_URL`, `POWOS_STT_URL`, `POWOS_VOICE_URL`. The realm must carry `owner` in `ENROLL_ENDPOINTS` for this.

## First run: "Join your PowStation" (phone)

After the image installs, PowOS asks once (shell/ui/screens.tsx JoinScreen, `targets/android/.../devices/PowStation.kt`):
**Use PowOS on its own** or **Join your PowStation**. Join prefills the address with `powstation.pow` when the hub's
`GET /v1/realm` answers on this network (LAN/VPN only; editable), asks the realm for a code and shows it big with the
phone's name. Approve it on any enrolled approver (the Devices app's card; its "Claude" line picks the subscription,
the hub's first by default, or none) - no password on the phone. On approval the phone keeps its enrollment
(`files/devices/enrollment.json`, 0600), writes the owner config (`files/run/owner.conf`), and hands the same
enrollment to PowOS's Linux when it's installed (`powos devices adopt -`: owner config, units.d record, and the hub's
claude-auth as its AI endpoint - no Claude login on the phone). It then offers the home/dock import and a theme.
Settings > powstation says "Part of <owner>'s PowOS", with Leave (revokes the tokens; standalone again). The realm says
whose it is from `ENROLL_OWNER_NAME` (PowStation `enroll/docker-compose.yml`).

## How a new device joins

LAN/VPN only (owner 2026-11-07: "no public routes yet"): there is no `enroll.powback.com` and no web page. Approval
comes from a device the realm already trusts, never from a browser session.

1. On the new device: `powos devices enroll` (or `--name "Living room TV"`). It prints a code like `BCDF-GHJK`
   (and `powos://devices/approve?code=...`, a QR when `qrencode` is there).
2. Approve it, one of:
   - **The first device** (nothing enrolled yet): the owner on the server itself,
     `docker exec powos-enroll powos-enroll pending` then
     `docker exec powos-enroll powos-enroll approve BCDF-GHJK [--tenant default] [--no-approver]`. This talks to a
     loopback-only admin port inside the container (per-start secret), so only a shell on PowStation can use it.
   - **Any later device**: from an enrolled *approver* device (approvers are the default; a TV or test box can be
     enrolled `--no-approver`), using that device's own enrollment token - never one typed anywhere:
     - **The Devices app** on the approver shows **New device wants to join**: each waiting device with its code shown
       big, its kind and platform, and "paired with this device" when it already was; **Approve** / **Deny**. Match
       the code with the one on the new device's screen first. Live (polled every 3 s while shown) and optimistic: the
       result shows at once, a refusal rolls back with the realm's words and a Try again. `--tenant` (CLI and
       server) only records a name; nothing uses it while per-device AI isn't deployed.
     - **The CLI** on the approver: `powos devices pending`, then `powos devices approve BCDF-GHJK [--tenant default]
       [--no-approver] [--deny]` (no code: the only device waiting, after a yes).
     - **A phone** that joined from setup (Join your PowStation) as an approver: the same card in its Devices app, with
       no pairing to itself. The app asks the phone's own enrollment (`host.thisDevice.realm`, bridge `devices.realm`,
       `devices/PowStation.kt`: the realm calls below with the phone's token, which never reaches the page); Revoke
       on paired cards works the same way. A device whose own agent is an approver is asked first.
     Both go through the approver's own agent (`powos-deviced`: `/v1/enroll/pending|approve|devices|revoke`), which
     calls `enroll.pow`'s `GET /v1/devices/pending` / `POST /v1/devices/approve {code, decision, tenant?, approver?}`
     with its enrollment token. The agent answers `/v1/enroll/*` only to a caller on the same device (loopback or its
     own address): pairing grants control of a device, never the right to approve others through it. `/v1/status`
     says `realm: {enrolled, approver, here}` (no token), which is how the app knows to show the card - only on a
     device whose enrollment is an approver, and only to the app running on it (the app pairs with its own device's
     agent once, like any other device: Add a device, this device's address, the code shown here).
   **A device that is only paired** upgrades the same way: `powos devices enroll` on it, approved by the owner on the
   server or by any approver (the card and `pending` mark it "paired with this device"). Pairings stay as they were;
   once it is enrolled it can approve others too (unless approved `--no-approver`).
3. The new device finishes by itself: it stores its enrollment (`~/.local/state/powos/deviced/enrollment.json`, 0600),
   registers `powos-device` in its `units.d`, and prints `enrolled: <name>`. `--apply-ai` and
   `powos devices ai-apply` are **not available**: per-device AI isn't deployed, so don't use them; AI keeps using
   the existing subscription secret.
4. To control it from another device, pair once (below). The enrollment says *who* the device is; pairing grants
   control. (Realm certificates replacing per-pair tokens: device-ecosystem.md P4.)

The service re-checks the presented device token (hash, not revoked, approver flag) on every request; nothing is cached.

Leave: `powos devices unenroll` (its realm token stops at once). Revoke a lost device: on an approver,
`powos devices revoke <id|name>` (drops its pairing with this device and revokes it in the realm; `--local` only the
pairing) or the Devices app's **Revoke** on its card (asked once, shown revoked at once, rolled back if the realm
refuses; the card then goes); on the server `docker exec powos-enroll powos-enroll revoke <id>` (`forget <id>` then
drops the revoked row). On each other device it was paired with, `powos devices revoke <id> --local` or Forget.
A paired card on an approver that isn't enrolled says how it joins.

**No hub (offline, a new LAN):** pairing alone still works - two devices on one LAN pair with the code on the target's
screen and stay "paired, not enrolled".

## Pair and control

```sh
powos devices pair https://192.168.50.239:3416     # the code appears on the phone
powos devices call Phone status
powos devices call Phone screen_on                 # lock / screen_off / ring, as the device advertises
powos devices devices                              # what this CLI paired with
powos devices peers                                # who may control THIS device
```

The Devices app does the same from any PowOS device (pair from mDNS `_powos._tcp` or an address). mDNS is link-local and
never crosses the WireGuard VPN, so Add a device also lists the realm's enrolled devices ("in your devices") at the agent
address each gave at enrollment - read through this device's own enrolled agent (`/v1/enroll/devices`, callers on that
device only); every VPN peer routes the LAN, so those addresses answer away from home. An mDNS answer wins for the same
device; the address field takes anything else. A phone with no enrolled agent paired on itself (every phone without
root: DeviceAgentCore serves no `/v1/enroll/*`) reads the same list through its own enrollment in the app
(PowStation.kt `realm("devices")`, any enrolled phone; `registryOf` in apps/devices/ui/lib/devices.ts), its own row
(`self`) left out. Not joined to a PowStation at all: over the VPN it is the address field.

That address stays current (12-09): every realm call a device makes with its token carries `X-Powos-Agent:
https://<addr>:<port>` - the address its default route uses now (the VPN tunnel's when the VPN carries everything,
else Wi-Fi's; powos-deviced `lan_address`, PowStation.kt `agentUrl`) - and the realm's row takes it when it changed
(powos-enroll `moved()`, a well-formed https origin, the device's own row only). The check-ins that carry it: a phone's
drop poll (DropInbox via Drops.kt) and every realm call of the app, a Linux device's powos-account-sync round (every
30 s; the port it enrolled with). No new service.

### Unlock (a desktop, its owner only)

A locked desktop is unlocked remotely the owner's way: `unlock` is logind's `UnlockSession` on this user's seat0
session (`loginctl unlock-session <id>`), which KDE's screen locker honours. No password is typed, sent or stored, and
the lock screen stays on for everything else. Only the owner may: a paired device marked owner ON the desktop
(`powos devices owner <device>` there, `--off` to take it back; `powos devices peers` shows it), or an approver device
enrolled in the desktop's realm (asked at most once a minute). Any other paired device gets 403; every unlock and
refusal is logged with the peer id (`journalctl --user -u powos-deviced`). `/v1/status` says `you: {owner}`.
Phones never advertise unlock - Android can't be unlocked remotely without the PIN, and PowOS doesn't try.

```sh
powos devices owner Mac              # on Desk (or ssh to it): the Mac may unlock Desk
powos devices call Desk unlock       # on the Mac; then `call Desk status` -> "locked": false
```

## Per device

| device | agent | caps |
|---|---|---|
| Desk (.58, KDE) | `powos-deviced` systemd --user unit (`lib/devices/deploy.sh`, `units/gpu-58/powos-deviced.json`) | status, lock, unlock (owner only), screen_off, screen_on, sleep (guarded), wake |
| Phone, rooted | `powos-deviced` in the system tier (`lib/apps/services/powos-deviced.json`, `units/phone/powos-deviced.json`; deployed by `rooted.sh deploy`). Android through the session's adb to itself (a hack row in REMOTE-POWOS §4) | status (battery, screen, locked), lock, screen_off, screen_on, ring, wake, layout |
| Phone, no root | the PowOS app (`devices/DeviceAgentHost.kt`, key in Android Keystore) | status, screen_on, ring; lock and screen_off once the owner allows them (below) |
| Server (gpu-195, PowStation) | `powos-deviced` (server backend), not deployed yet | status, sleep (guarded), wake |

## Import a home and dock from another device

A new or second phone (the razr fold, no root) takes the home screen and pinned dock of the user's other PowOS
device once: Settings > **import home** opens the Devices app; on the paired device's card, **Import**. The other
device's agent answers `layout` (read-only: its shell keeps `shell-data/layout-export.json`, `shell/state.ts`); this
shell applies it (`shell/homeimport.ts`): dock pins first (this device's own kept after them), home apps, folders and
the shell's panels where they were, Android apps matched by package, the ones not installed here skipped and named.
Nothing is removed and nothing keeps syncing. A device that can't answer yet (the no-root agent, `DeviceAgentCore.kt`)
shows no Import.

## Phone without root: lock

A phone without root locks the Android-sanctioned way: PowOS's own **device admin with only the force-lock policy**
(`devices/LockAccess.kt`, `res/xml/powos_lock_admin.xml`) and `DevicePolicyManager.lockNow()`. Never taken silently:

1. On the phone, the Devices app shows **This phone** (only on a no-root phone with an APK that has it). Tap
   **Allow lock**: a sheet says exactly what it allows - Lock and Screen off for the paired devices, nothing else; no
   PIN access, wipe or password rules; after a remote lock Android asks for the PIN/pattern once (strong auth, not the
   fingerprint); off here or in Settings > Security > Device admin apps; uninstalling PowOS asks to turn it off first.
2. **Continue** opens Android's own "Activate device admin app?" screen. The card shows it on at once (optimistic,
   "Android is asking - tap Activate there"); Activate keeps it (the receiver's `onEnabled` -> `devices.lock` event);
   coming back without Activate rolls it back with why and a Try again.
3. **Turn off** (or Settings) removes the admin; a refusal rolls the card back with Android's words.

What the agent advertises follows the grant live: `caps` (`/v1/info`, `/v1/status`) gain `lock` and `screen_off`
the moment the admin is active and lose them the moment it isn't - read on every request, nothing cached
(`LockActions` + `WithLock`). `screen_off` is a lock here (there is no screen-off without root that leaves the phone
unlocked); the answer says `"as": "lock"`. Asked while not allowed, both are refused with `unsupported` and how to
allow it. The controlling Devices app takes each device's caps from its status, so its buttons follow too.

A rooted phone doesn't show the card: its system-tier `powos-deviced` locks without the admin.

Bridge (`shell/types.ts` `devices`, all `// detect`): `devices.lock` (state `{available, rooted, allowed}`),
`devices.lockAllow` (Android's screen), `devices.lockStop`, event `devices.lock`. App host: `host.thisDevice`
(`shell/apps/thisdevice.ts`). Tests: `LockActionsTest` (advertising, grant/revoke, lock path, no lock unpaired or
unallowed), the gate's `app local.devices` (`dvThisPhone`: sheet first, optimistic on, decline rollback, grant, failed
turn-off rollback).

## The realm side (PowStation) - deployed 2026-11-07, LAN/VPN only

Runs as its own compose project `powos-enroll` (PowStation branch `agent/devices-enroll`, `enroll/`) until it is
folded into PowStation's main compose; state is the named volume `powos-enroll-data` (it also writes
`~/.claude-tenants/enrolled/devices.json`, which the deployed authority doesn't read).

```sh
mkdir -p ~/.claude-tenants/enrolled
docker compose -p powos-enroll -f enroll/docker-compose.yml up -d --build     # from the PowStation checkout
curl -H 'Host: enroll.pow' http://192.168.50.100/healthz                       # {"ok": true}
```

- One route: `enroll.pow` (`/v1/*`, `/healthz`) on `local-only@docker`; the fleet-wide `pow-local-only` router
  (priority 1000000000) answers 403 to any non-LAN/VPN source before it. `enroll.powback.com` has no router (404).
- In the fleet manifest `powos-fleet/platform-fleet.json` (private repo) (`../../PowStation/enroll/docker-compose.yml`, project
  `powos-enroll`); `pow-compose fleet --manifest powos-fleet/platform-fleet.json --json` checks it with the others
  (ok 2026-11-07; the path resolves once PowStation `agent/devices-enroll` is merged into its main checkout).
- Not deployed and not planned now: per-device AI (claude-rate-limiter `src/enrolled-devices.ts` is not in the
  deployed authority; `--apply-ai` / `ai-apply` are not available), PowAuth device principals / forwardAuth (those
  branches are superseded, unmerged) and OpenBao.

## The account's devices on the AI page (Devices tab, 2026-11-25)

The user, 11-25: "The devices page should show the paired devices which are signed in". The AI page's Devices tab
(shell/ui/aidevices.tsx, pure parts devicesview.ts) lists the account's devices above Installed & running: kind icon,
name, "This device", online (called the realm within 3 min) or "seen 2 days ago", the device's account sync ("synced 2
min ago" / "3 apps missing"), model; removed devices folded under "Removed".
- Realm (PowStation 7753ccd): `GET /v1/devices` (any enrolled device's token) adds `model`, `last_seen` (each
  authenticated call; persisted every 120 s), `sync` and `self`; `POST /v1/devices/self/rename {name}`;
  `POST /v1/account/status` - powos-account-sync reports each finished round there. Never a token or hash.
- Phone: bridge `devices.realm` ops "devices" and "rename" for any enrolled phone (PowStation.kt ANY_ENROLLED),
  "pending"/"approve"/"revoke" still approver-only. The page reads every 30 s while the tab shows.
- Actions: rename this device (pencil, in place); Remove another device only on an approver - a confirm in the row,
  then optimistic (under Removed at once, back with why if the realm refuses) through `POST /v1/devices/revoke`.
- No desktop path yet: the desktop shell has no `devices.realm` (it says so on the tab); powos-deviced's
  `/v1/enroll/devices` is the place to add it. Gate `ai-devices-{folded,unfolded}` (dev/ai-devices-check.js); shots
  ai-tab-devices, ai-devices-confirm, ai-devices-removed (mock realm in shots.mjs DEVICES_MOCK).

### Which apps are missing, and one list in both Devices views (2026-11-26)

The user, 11-26: "only a COUNT - no way to see WHICH apps are missing", and the Devices app said "No devices yet"
while the tab showed 3.
- "N apps missing" is a toggle (shell/ui/shared/missingapps.tsx, `@powos/shared/missingapps`) opening one line per
  app: its icon and name when this device has it (thisDevice.known(): the launcher's PowOS apps), else its initial and
  a name made from the id; and how it gets onto that device (devicesview.ts missingNote): `dev.powos.*` comes with
  PowOS's next update there, a `.pow` web app is added by the catalog, anything else was installed from a folder
  (`powos app install <folder>` on that device). Ids come from the realm's `sync.missing` (powos-account-sync's report,
  up to 64; "and N more" past that).
- The Devices app reads the same list as the tab: `host.thisDevice.realm("devices")` every 30 s (apps/devices/ui/lib/
  account.tsx); a signed-in device it hasn't paired gets a card (presence, sync, missing apps); "No devices yet" only
  when nothing is paired AND the account lists nobody. Pure parts moved to shell/ui/shared/devicesview.ts (the shell's
  ui/devicesview.ts re-exports them).
- Not yet: an Install / Sync all action. No channel installs an app on ANOTHER device today: the realm stores only the
  missing ids, and a folder app's files exist only on the device that has it. The design to build: a ("powos",
  "wanted") account row per device+app that the target's powos-account-sync installs from, plus a way to carry the
  app's built bundle (the realm's account store or PowApps). Gates `ai-devices-*` (the tab's list opens) and
  `app local.devices account {folded,unfolded}` (dvAccount in gate.mjs).

## Devices in Dolphin's sidebar (`powos-places`)

Dolphin (and every KDE file dialog) shows this device's storage and the owner's other devices in its Places panel
(the user, 11-23). `lib/devices/powos-places watch` runs from the session's autostart (`powos-places.desktop`,
phone unit `dolphin-places`; the x86 image ships both) and rewrites only its own bookmarks in
`~/.local/share/user-places.xbel` (tagged `<PowOSPlace>`); the user's places and their order stay.

- Phone: "Phone" (the whole shared storage) and the launcher's Quick launch folders (`FilePlaces.kt`; the test keeps
  both lists equal), plus removable storage (`/storage/<uuid>`) while it is mounted. KDE lists them under Places.
- Fleet, under KDE's Remote group, as KIO URLs (never kernel mounts): the realm's enrolled devices whose agent address
  answers SSH (a rooted PowOS phone's sshd on 2222 -> `sftp://powos@<addr>:2222/mnt/sdcard`, a desktop's on 22),
  and the owner's hosts from the owner config's `POWOS_FILE_PLACES` (JSON `[{"name","url","kind"}]`, e.g. the hub,
  gpu-195, the NAS share; it comes with the realm's owner bundle like every other `POWOS_*`). This device is left out.
- A device that doesn't answer is written hidden and "(offline)" (Dolphin: Show Hidden Places), never a live entry
  that hangs; it comes back when it answers. Polling (HACK row in REMOTE-POWOS.md): local state 5 s, reachability
  60 s, registry 10 min. A missing places file is left for KDE to create (KDE writes its defaults only into a new one).
- `powos-places list` shows what it would write; `apply` writes once. Test: `test/tier1/test-places.py`.

Tests: `test/tier1/test-deviced.py` (agent + enroll client), `test/tier1/test-deviced-unlock.py` (unlock: desktop
only, owner/approver only, fake loginctl), `test/tier1/test-deviced-approve.py` (pending/approve/
revoke CLI and `/v1/enroll/*`, approver-only, same-device-only), the gate's `app local.devices` (`dvUnlock`, `dvJoin`,
`dvJoinDeny`, `dvMember`), `DeviceAgentCoreTest` + `LockActionsTest` (the no-root agent),
PowStation `enroll/test_powos_enroll.py` (the realm side), `test/tier1/test-places.py` (Dolphin's places).

## Ring and locate (find my device)

A phone's agent (no root: `DeviceAgentHost.kt`; rooted: `powos-deviced`, which reaches the same app code through the
DUMP-guarded `FindMy$Command` receiver) answers three Find-my actions, all from `devices/FindMy.kt`:

- `ring` - the alarm sound, looping on the alarm stream turned to its maximum (it sounds on silent and vibrate; DND's
  total silence can still hold it at the person's level), for at most 5 min. It stops from the caller (`ring_stop`,
  the Devices app's **Stop ringing**) or on the phone: the notification's Stop, a tap or swipe on it, the power
  button, an unlock. The alarm volume the person had comes back. `args.volume` < 1 plays that quietly and leaves the
  alarm volume alone (checks); `args.seconds` shortens it. `status.ringing` says whether it's ringing.
- `locate` - on request only (nothing is tracked or sent otherwise): a fresh fix from the fused provider (10 s at
  most), else the newest last-known one: `{lat, lon, accuracy_m, at, age_s, provider, fresh}`. Advertised while
  PowOS may use location; otherwise the refusal says where to allow it. The Devices app shows the coordinates, how
  close, how old, and **Open in maps**.

Who may ask is pairing (the per-peer token above); device identity stays PowAuth's realm. Phone check:
`tools/phone/verify/find-my.sh` (rings at 5% for a few seconds, stops it, locates).

**Through the account, unpaired too** (the user, 11-29: "we should probably have that functionality on the devices
app"). Every signed-in Android device of the account gets **Ring** / **Stop ringing** / **Locate** in the AI page's
Devices tab and on the Devices app's signed-in cards, paired or not - never on this device's own row, a test device
(kind `test`) or a desktop (no Find my there yet). Transport: `devices/FindMyRemote.kt` seals `{op, id}` with the
account's drop key (the Drops envelope, aad `powos.drop/1/findmy`) and the realm carries it as a drop of kind
`findmy` (PowStation `enroll/powos-enroll.py`: one target, never the sender, <= 4 KB, memory only, 5 min). The
target's `DropInbox` looks for findmy drops every 15 s with the screen on and every 30 s with it off, takes each off
the realm before running it (once), runs `FindMy.kt` and sends `{op: answer, re, ok, result|error}` back the same
way. The asker (bridge `devices.findMy`, its own thread) waits up to 25 s (ring) / 40 s (locate); no answer yet ->
`{pending}`, and the page says it rings / answers when it next checks in. Authorization is the account (realm tokens
+ the drop key), no new token. A realm without the `findmy` kind refuses with "kind: clip or send", shown as "your
PowStation doesn't carry Find my yet". It is a poll (the DropInbox.kt row of REMOTE-POWOS.md's HACK registry), so
Doze stretches it on a phone left still for long; the real fix is a realm push that wakes the app. UI: `shell/ui/shared/findmyactions.tsx` (both pages), pure parts `shared/findmy.ts`.

