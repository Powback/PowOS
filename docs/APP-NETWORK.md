# Each app's own way to the network

On a rooted phone, an Android app's long-press menu has **network**: per app, one of

| choice | what it does |
|---|---|
| **Normal** | the default: PowOS has no rule for the app |
| **Direct** | past the VPN, over whatever Wi-Fi or mobile network Android uses |
| **a saved proxy** | TCP through a SOCKS5 or HTTP CONNECT proxy, which also resolves the names; nothing else gets out |
| **Blocked** | no network |

Proxies are saved once (name, type, host, port, optional user and password). **Save and test** connects through the
proxy to Cloudflare's trace page (`one.one.one.one/cdn-cgi/trace`) and shows the address the internet sees. That is the
only request PowOS makes itself, and only on that tap. The feature never reads an app's traffic: no certificate, no
interception. It is unrelated to the App API's recorder ([APP-API-CAPTURE.md](APP-API-CAPTURE.md)).

## Parts

| file | what |
|---|---|
| `lib/apps/powos-appnet` | the settings, the rules, the forwarder, Test. One Python file, standard library only |
| `targets/android/rooted/powos-appnet.sh` | starts it on Android's side: `boot`, `call`, `stop`, `status`, `remove` |
| `AppNetwork.kt`, `shell/ui/appnet.tsx` | the bridge call `apps.network` and the sheet |
| `test/tier1/test-appnet.py` | the leak test, in network namespaces |
| unit `app-network` (private fleet repo, `phone-android`) | what is installed, how to remove it |

**Our own forwarder, not an existing one.** hev-socks5-tproxy is small and maintained but has no HTTP CONNECT and can't
resolve by name for Android's resolver; redsocks is barely maintained; sing-box and gost do it all in a 15-40 MB binary
with far more in it than this needs, to be pinned and updated. What is needed is two short handshakes, a byte copy and
a DNS answer: about 200 lines on the Python PowOS already has.

## How it stays closed

A Proxy or Blocked app is closed first and only then given its way out. The layers don't depend on each other:

1. **ip rules by uid, at 500/501,** before all of Android's (9999 and up). A proxied app's IPv4 goes to loopback
   (`local default dev lo`, table 7010); its IPv6, and a blocked app's everything, is `unreachable`. This holds for a
   socket the app bound to a network itself, since that only sets a mark Android's later rules read.
2. **iptables `raw` OUTPUT, both families:** any packet of the uid not leaving by `lo` is dropped. This also covers a
   socket bound to an interface, which the kernel sends "on link" past a failed route.
3. **iptables `filter`:** what isn't for 127.0.0.0/8 is refused at once, so UDP and QUIC fail fast and apps use TCP.
4. **iptables `nat`** hands TCP and DNS to the forwarder on 127.0.0.1, ports 699-759. Apps can't bind ports under 1024,
   so none can take the port while the forwarder is down. The forwarder refuses connections iptables didn't send it.

| event | what happens |
|---|---|
| proxy down, forwarder dead | connections are refused; `powos-appnet.sh keep` starts the forwarder again |
| network change, VPN on/off, netd restarted | the kernel reports changed ip rules and the rules are checked at once; iptables once a minute, since it reports nothing |
| app reinstalled with a new uid | `packages.list` is watched; the new uid is closed within a moment (see below) |
| boot | `closed.sh` (plain shell, written at each change) puts layers 1 and 2 back early in `powos-start.sh`, without Python |
| rules flushed while they are being written | a pass only counts as done once every rule is seen in place; otherwise it runs again within seconds |
| proxy missing from the settings | the app is blocked |
| all apps Normal | every rule, chain, table entry, pinned filter and process is gone |

**Names.** Android's resolver (netd) asks on every app's behalf as its own uid, so owner rules can't tell whose question
it is. netd tags each DNS socket with the app's uid (its `cookie_tag_map`, for data usage); a 15-instruction socket
filter looks that tag up and `iptables -m bpf` sends just these apps' questions to the forwarder. The answer is a
placeholder from 198.18.0.0/15 with TTL 0, which Android doesn't cache, so no other app sees it. The connection to it
goes to the proxy *by name*. IPv6 (AAAA) and other records are answered empty.

**Direct** adds a `goto` over Android's VPN rules (13000-17000) to its rules for the default network, which Android
keeps current. If that network is gone, the traffic is not held back: Direct is a preference, not a guarantee.

**Shared uids.** Packages with one uid can't be told apart: the setting counts for all of them and the sheet names them.
Android users (a cloned app) and the SDK sandbox uid get the same rules. System uids (under 10000), PowOS itself and the
WireGuard app can't be changed.

## Not covered (the sheet says the first five)

- Push notifications (Google Play services' own connection), files Android's download manager fetches, links opened in a
  browser: other apps' traffic.
- UDP through a proxy (calls, QUIC): refused, never sent directly.
- Names when Android's **Private DNS** isn't off and the network's DNS server offers it: one encrypted connection for all
  apps, which can't be told apart. The site names then reach that DNS server; the connections still use the proxy.
- Names, on an Android without the tag map: looked up as for every app.
- Direct's names: still the VPN's DNS server.
- Names Android already had cached for another app: the app then gets the real address; its connection still goes
  through the proxy, by address.
- A reinstall: the time between Android writing the new uid and the rules, normally well under a second.
- What identifies a user besides the address (account, device ids, location permission).

## Tested, and not

`test-appnet.py` counts every packet that reaches the other end, so a leak can't hide behind a failed connection; it
includes a control where the closing rules are removed and the same probes do leak. It runs only with `APPNET_TEST=1` in a
privileged container and prints SKIP elsewhere. A rootless one can't load BPF: the resolver's part is then skipped, and says so. **Never run it on
a machine that matters**: it changes the kernel's network rules and loads BPF programs.

On a rooted Android 16 emulator: rules, blocked, Test through a SOCKS5 proxy, and `remove` leaving the rules as before.
Not yet seen on a real phone: an app's own lookup, asked through Android's resolver, answered by the forwarder.

## Secrets

`/var/lib/powos/appnet` in PowOS's root is 0700 root, `proxies.json` 0600. A password goes from the sheet over the
bridge and a root process's stdin, never on a command line or in a log, and never comes back to the page
(`hasPassword`). It isn't in SpacetimeDB.

## Without root (later)

Android gives an unprivileged app one tool for this, `VpnService`, with `addAllowedApplication` per app. PowOS would run
its own tunnel: the same forwarder behind a userspace TCP/IP stack, and the WireGuard peer inside it, because **Android
has one VPN slot** and PowOS's service would replace the WireGuard app. "Always-on" with "Block connections without VPN"
is then the closing layer, and names are covered fully, since the VPN names its own DNS server. Until then the sheet
shows the choices disabled with "This needs a rooted phone for now."
