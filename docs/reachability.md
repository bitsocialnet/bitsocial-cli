# Reachability

`bitsocial reachability` makes this machine's kubo dialable from browsers, checks that it worked, and keeps it working from the daemon. It sets up two of the ways a browser can dial a node:

- **WebSocket Secure (WSS):** needs a certificate browsers trust. A node can have two such addresses, and `setup` aims for both (see [Two WSS addresses](#two-wss-addresses)):
  - **On its own IP or domain.** kubo cannot load a certificate itself, so a TLS terminator, Caddy, sits in front of it on TCP 443.
  - **AutoTLS.** kubo gets a certificate for a name under `libp2p.direct` and serves WSS on its own swarm port, with nothing in front of it.
- **WebTransport:** needs no certificate authority, but only works for browsers that support it, and only if inbound UDP reaches the machine. Some ISPs filter UDP 4001, so kubo also listens on UDP 443.

## Commands

```bash
bitsocial reachability setup     # discover, configure, get a certificate, verify; safe to rerun
bitsocial reachability status    # who can connect, then mode, addresses, certificate expiry, last checks, handshake times, requirements; --json for scripts
bitsocial reachability enable    # repair and turn back on from the stored choices, never asks anything
bitsocial reachability disable   # stop serving and restore the kubo config; --purge also moves the state to a backup
```

All take `--pkcOptions.dataPath`. `setup` also takes:

| Flag | Meaning |
| --- | --- |
| `--domain <name>` | A domain pointing at this machine, to get a certificate for or to forward through your own server |
| `--announce <multiaddr>` | An address your own server or Tailscale Funnel serves. Announced only after a real libp2p handshake through it succeeds within the 6 seconds a browser allows, tried three times, 15 seconds apart. `setup` prints how long the handshake took and warns from 3 seconds. A name in the address is resolved over public DNS first, see [Where a name is resolved](#where-a-name-is-resolved). `setup` then prints a `curl` test to run from another network, because that handshake comes from this machine. Needs no permission to bind TCP 443 or 80, see [`--announce` and this node's own certificate](#--announce-and-this-nodes-own-certificate) |
| `--force` | Continue when the domain does not resolve to this machine, for a proxy in front of it. Remembered for later runs |
| `--no-autotls` | Turn kubo's AutoTLS off and do without its address. Remembered for later runs, until `--autotls` turns it back on. See [Two WSS addresses](#two-wss-addresses) |
| `--staging` | Use the Let's Encrypt staging CA, whose certificates browsers do not trust |
| `--non-interactive` | Never ask. Prompts already only appear when stdin is a TTY |

Exit codes: `0` done (read the output, since this can still mean no WSS, e.g. no public address was found), `1` refused (a domain that does not point here, a failed `--announce`), `2` you have to act first, and nobody could be asked. A `2` can come after `setup` has already written its config, as when Caddy may not bind TCP 443 (see [Troubleshooting](#troubleshooting)). A node whose AutoTLS address works has WSS, so what would be a `2` is a `0` there, with the steps for the second address printed as optional.

### Declining

Reachability is off until you decide. While a node has never run `setup`, the daemon reminds you every hour (see [Addresses `setup` does not manage](#addresses-setup-does-not-manage)). To say no, run `disable` on that node. It changes nothing in kubo, records the decline in `<dataPath>/reachability-declined`, and the reminders stop, including on a daemon that is already running. On a declined node the daemon logs one line at start and nothing after it, and `status` says `declined` (`"declined": true` in `--json`).

The marker sits outside `reachability/`, so `disable --purge` keeps it. Purging a node that was set up also records a decline, because without its config the node would otherwise look undecided again. Running `setup` deletes the marker. A node with a config never counts as declined, even a disabled one, because its config is already the decision. `enable` still needs `setup` first.

## How it works

```
browser ──wss://<ip or domain>:443──▶ Caddy ──ws://127.0.0.1:<wsPort>──▶ kubo
browser ──wss://<ip>.<peer id>.libp2p.direct:<swarm port>─────────────▶ kubo
browser ──WebTransport, UDP 443──────────────────────────────────────▶ kubo
```

`setup` runs these steps in order:

1. **Read the kubo config**, creating the repo the way the daemon does if it does not exist yet.
2. **Find public addresses:** from interfaces and kubo's addresses, excluding the addresses we told kubo to announce, so an old IP cannot confirm itself. With no public IPv4 on an interface, it also asks the router over UPnP for its external IP and to forward TCP 443, TCP 80 and UDP 443. No third-party "what is my IP" service is used.
3. **Report requirements** (see [Troubleshooting](#troubleshooting)). It reports and carries on: each path below says what it managed.
4. **Choose a path** and get certificates, waiting up to 90 s. Issuance succeeding is the proof that the internet reached this machine.
5. **Apply the kubo config** and restart kubo through `POST /api/v0/shutdown`, only if the config changed or running kubo is not announcing the addresses. The daemon's watchdog brings kubo back.
6. **Check what kubo really listens on**, because kubo keeps running and logs nothing when it cannot bind a port.
7. **Wait up to 60 s for the AutoTLS address**, on a node with a public address, and verify it with a libp2p handshake. `setup` never fails because of AutoTLS: with no address in that time it says so, and the daemon records the address when it arrives.

Reruns keep the stored choices and only add or repair. A rerun that cannot get any certificate, or finds no public address, leaves a node already serving WSS exactly as it was, and with `--announce` it is refused. Everything that succeeded is announced together, and `mode` records the combination, e.g. `ip+domain` or `ip+autotls`.

### Two WSS addresses

| | On the node's own IP or domain | AutoTLS |
| --- | --- | --- |
| Address | `/ip4/<ip>/tcp/443/tls/ws` | `/dns4/<ip with dashes>.<peer id>.libp2p.direct/tcp/<swarm port>/tls/ws` |
| Served by | Caddy, which forwards to kubo | kubo itself |
| Needs | TCP 443 reachable and bindable | kubo's swarm TCP port reachable, which a public node has anyway |
| Depends on | Let's Encrypt | Let's Encrypt and the `libp2p.direct` forge: its DNS zone answers for the name, and every certificate renewal goes through its registration service |
| Announced by | `Addresses.AppendAnnounce`, written by `setup` | kubo, by itself, once it holds the certificate |

Either one alone gives browsers WSS. Both is the aim, because they fail independently. The forge is a public service with no committed operator: its zone went down on 2026-10-31 and every AutoTLS name stopped resolving, while nodes went on announcing them ([p2p-forge#97](https://github.com/ipshipyard/p2p-forge/issues/97)). A node that also has an address on its own IP loses nothing when that happens. So when Caddy cannot get TCP 443 and AutoTLS works, `setup` exits `0`, says AutoTLS is working, and prints how to add the address on the IP as an optional step for redundancy.

- **Why `setup` writes the AutoTLS listener out.** kubo adds it by itself only while `Addresses.Swarm` holds no `/ws` listener (`AutoTLS.AutoWSS`), and the loopback listener Caddy forwards to is one. So `setup` adds `/tls/sni/*.libp2p.direct/ws` for every plain `/tcp` listener, as kubo would have, and sets `AutoTLS.Enabled` to `true`, which also skips kubo's hour of registration delay. Tested on a public host with kubo 0.43.1: the certificate came under 20 s after start, with both listeners answering ([#227](https://github.com/bitsocialnet/bitsocial-cli/issues/227)).
- **Behind NAT** AutoTLS never registers, because the forge has to dial the node first. Nothing breaks: the node just has no AutoTLS address.
- **Nodes set up by an older version** had AutoTLS turned off. The daemon turns it back on and adds the listeners at its next check, with one kubo restart, and logs it. On a node that served WSS this happens whatever AutoTLS was set to before `setup`, since that value cannot tell an operator's choice from a leftover. On a node without WSS the old version never touched AutoTLS, so one that is off there was turned off by hand: it stays off, and the daemon stores that as the opt-out.
- **When kubo stops announcing it.** The daemon drops the recorded address, and with it `+autotls` in `mode` and the checks of it, at once when kubo's config says kubo cannot serve AutoTLS (`AutoTLS.Enabled` set to `false` by hand, or no listener left for it), and after three 5-minute checks in a row in which running kubo announced none. It is kept while kubo is down, and through a forge outage, during which kubo goes on announcing it. An address kubo announces again later is recorded again.
- **Opting out.** `setup --no-autotls` sets `AutoTLS.Enabled` to `false` in kubo's config, whether or not the node serves WSS through Caddy or a proxy, so kubo stops announcing the address. The choice is stored as `"autoTls": false` in `config.json`, and `disable` puts `AutoTLS.Enabled` back as it was.
- **`AutoTLS.DomainSuffix`** in kubo's config is honoured, for a forge you host yourself. Warnings and `status` then name that forge instead of `libp2p.direct`.

### `--announce` and this node's own certificate

An `--announce` address is served by something else, so it does not depend on this node's Caddy:

| Node when `setup --announce` runs | Step 4 |
| --- | --- |
| Serves no WSS address of its own, holds no name of its own that the daemon dropped, and no `--domain` on this run | Skipped. Caddy is not downloaded or started, nothing is ordered from Let's Encrypt, and the requirement lines about TCP 443, TCP 80 and a firewall closing TCP 443 are left out. Only the `--announce` address is announced. `setup` names the public addresses it found and says a plain `setup` can add them later |
| `--domain` passed on this run | Runs. If Caddy may not bind TCP 443, `setup` warns with the fix, does not ask for `sudo`, and goes on to the handshake |
| Already serves a WSS address of its own | Runs, which is what keeps that address announced. If it gets no certificate, bind permission included, the run is refused and nothing changes. To give up the node's own address for the proxied one, run `disable --purge`, then `setup --announce ...` |
| Holds a name of its own that the daemon dropped (see [Stale names](#what-the-daemon-does)) | Runs, so the name keeps its Caddy site for when the daemon announces it again. A bind denial is a warning, as with `--domain` |

## Choosing a path

| Your situation | What to run | Result |
| --- | --- | --- |
| TCP 443 is free, no domain | `setup` | Let's Encrypt certificate for the IP (`shortlived` profile, 160 h, renewed by Caddy). Follows IP changes by itself |
| TCP 443 is free, you have a domain | `setup --domain node.example` | IP certificate where possible, plus a 90-day certificate for the name. Browsers get two independent paths |
| Another Caddy holds TCP 443 | `setup`, then add the printed site to that Caddy, then `setup --announce /ip4/<ip>/tcp/443/tls/ws` | That Caddy gets the IP certificate and forwards to kubo |
| nginx, Apache or IIS holds TCP 443 | `setup --domain node.example`, then add the printed snippet, then `setup --domain node.example --announce /dns4/node.example/tcp/443/tls/ws` | Your server terminates TLS. These cannot get an IP certificate by themselves |
| No public address and no UPnP, or TCP 443 cannot be reached from the internet | `setup`, then follow the Tailscale Funnel steps it prints, see [tailscale-funnel.md](tailscale-funnel.md) | A `<machine>.<tailnet>.ts.net` address through Tailscale's relays, with nothing opened on the router. `setup` does not run Tailscale for you |

**An address of the node's own comes first.** The first four rows give browsers an address on the node's own IP or domain: they connect straight to the node, with nobody else in the path and nothing between the browser and the node that can slow down. Use one of them whenever the internet can reach the machine on TCP 443. Tailscale Funnel, the last row, is the fallback for a node that cannot get such an address. It worked well in testing, but every connection passes through Tailscale's relays, and that path [can degrade](tailscale-funnel.md#a-funnel-path-can-degrade) while the node looks healthy. A node with an address of its own can add Funnel as a second one, and should not replace its own with it.

`setup` never stops or edits a server it does not own. To replace one with bitsocial-cli's own Caddy, remove your hand-added address from `Addresses.AppendAnnounce` in the kubo config, stop the other server, then run `setup`. An existing `/ip4/127.0.0.1/tcp/<port>/ws` listener is reused.

### Addresses `setup` does not manage

A node can already serve WSS without `setup`, through a reverse proxy set up by hand or an AutoTLS address. `configured` in `status --json` only means `setup` has run (`config.json` exists), so it stays `false` on these nodes and says nothing about whether browsers can connect.

On a node without `config.json`, `status` tries a real libp2p handshake with every public `/tls/ws`, `/wss` and `/tls/sni/<name>/ws` address kubo announces, and lists the results in `unmanagedAddresses` (`--json`) and the `browser-address` check. Each is `ok`, `failed` or `unconfirmed` with the reason, or `unverified`. It skips relay addresses and private IPs, and a name that resolves only to private addresses is not dialed: it counts as failed when public DNS says so, and as `unconfirmed` when only this machine's own resolver was asked (see below). Names are resolved over public DNS, see [Where a name is resolved](#where-a-name-is-resolved). While kubo is down, `status` lists the addresses in kubo's config as `unverified`.

A failed handshake is `failed` when every IP the address leads to is on one of the node's own interfaces, or the name resolves to nothing, because the node reaches its own IP directly. Any other IP goes through a router, which may not connect a machine to its own public address (no NAT hairpin), so that failure is `unconfirmed`: the `browser-address` check warns instead of failing.

A handshake from the node itself does not prove other networks can connect, because traffic to a machine's own address does not cross a provider's firewall.

#### How long a handshake may take

A browser's libp2p gives up on an address after 6 seconds (js-libp2p's per-address dial timeout), so every handshake `status`, `setup --announce` and the daemon make is cut off at 6 seconds too, and timed:

| Handshake | Result |
| --- | --- |
| Under 3 s | `ok`, with the time |
| 3 s or more | `ok` with `"slow": true`, and a warning: this machine is usually closer to the address than a browser is, so some browsers will run out of time. 3 s is a judgment call, half the limit |
| Not finished in 6 s | `failed` with `"timedOut": true` |

A failure through a `ts.net` name is always `failed`, never `unconfirmed`, because a Tailscale Funnel name leads to Tailscale's servers and not back through the node's own router.

`status --json` lists every address that was dialed under `wssHandshakes`, `setup`'s own included, each with `status`, `handshakeMs`, and `slow`, `timedOut` or `error` where they apply. `unmanagedAddresses` keeps its meaning.

On a node `setup` configured, `status` lists kubo's AutoTLS address under `Announced addresses`, marked `(AutoTLS, depends on libp2p.direct)`, and its certificate under `Certificates`. `--json` has the address under `autoTlsAddresses`, apart from `addresses`, which holds what `setup` told kubo to announce.

#### Where a name is resolved

Before a handshake with a `/dns4`, `/dns6` or `/dns` address, the name is resolved through public resolvers (`1.1.1.1`, then `8.8.8.8`, then `9.9.9.9`) and the connection goes to the addresses they return. TLS still checks the certificate against the name. This holds for `setup --announce`, `status` and the daemon.

The machine's own resolver is not used for this, because it can lead somewhere browsers never go. With Tailscale's MagicDNS on, a machine resolves its own `ts.net` name to its tailnet address, so the handshake landed on whatever listened on the machine's own TCP 443 and `setup --announce` failed although the address worked from the internet ([#281](https://github.com/bitsocialnet/bitsocial-cli/issues/281)). A hosts-file entry or a split-horizon DNS server has the same effect.

- Addresses that share a name, such as a `/dns4` and a `/dns6` address for one domain, are dialed one after the other, so each goes to its own records. The 6-second limit and the handshake time start when an address's own dial does, so waiting for the other one counts against neither.
- A `/dns4` address is judged by its A records only and a `/dns6` address by its AAAA records only, because that is all the dial uses. A `/dns4` name with a private A record and a public AAAA record counts as resolving only to private addresses.
- A name that resolves only to private addresses is never dialed. When public DNS gave that answer for every record type the address is dialed over, it is a failure, because browsers get the same answer. When this machine's own resolver gave it, because no public resolver answered, the address is `unconfirmed`, and so is one that resolver has no record for: with MagicDNS on, a machine resolves its own `ts.net` name to its tailnet address whatever browsers get.
- Only the name is sent to those resolvers, and only for a handshake. The checks of whether a `--domain` points at this machine still ask the resolvers the machine is configured with.
- A name public DNS has no record for fails with `<name> has no A record in public DNS, so browsers cannot resolve it`.
- If none of the public resolvers answers, as on a network that blocks outside DNS, the machine's own resolver is used. The same goes for one record type alone: when the A query gets an answer and the AAAA query does not (or the other way round), the unanswered type is asked of the machine's own resolver, because an unanswered query does not mean the record is missing. Each type keeps track of whose answer it is, and an address goes only by the types it is dialed over: it is dialed where public DNS leads whenever public DNS gave it an address, the machine's own records are never mixed in (with MagicDNS they include the machine's tailnet address), and the caveat about the machine's resolver applies only when its records were used. If that one does not answer either, the address is `unconfirmed` with `no DNS resolver answered for <name>, so where it leads could not be checked`, not failed, and `setup --announce` stops with the same reason: a DNS outage on this machine says nothing about what browsers can resolve. The same is reported if the connection turns out not to have used the public answer. `setup` then warns, and `status` adds `"systemDns": true` to the address in `wssHandshakes` and a sentence to the `wss-handshake` diagnostic, because that handshake may not have taken the path browsers take.

For a `ts.net` address, `status` then measures the hop from Tailscale's Funnel ingress servers to the node, see [Checking a Funnel address](tailscale-funnel.md#checking-a-funnel-address).

When no WSS address works (none exists, or every handshake is `failed`), the `browser-address` check weighs AutoNAT's results. The lines `status` opens with are described in [Who can connect](#who-can-connect).

| AutoNAT | `browser-address` |
| --- | --- |
| Reached a `/quic-v1/webtransport` address | `warn` |
| Has not tested the WebTransport address yet | `unknown`, or `warn` with failed WSS addresses |
| Reached other addresses only | `warn` with failed WSS addresses, otherwise none |
| Reached nothing, or no answer | `fail` with failed WSS addresses, otherwise none |

Messages name no browsers, since WebTransport support changes over time. The daemon's warning that no browser address works (below) weighs AutoNAT the same way.

The daemon does the same check in the background when it starts. With an address to check, it tries for about 2 minutes, because kubo may still be starting, and then either logs the working address or warns once with the addresses that failed or could not be confirmed. A browser-unreachable warning ends with a pointer to `bitsocial reachability status`: the daemon keeps its log to a one-line summary and leaves the full Diagnostics and Suggestions (including the no-peers wording and the Tailscale Funnel advice) to `status`, rather than reproducing them.

With no such address, the daemon warns straight away only if `AutoTLS.Enabled` is `false` or kubo's config cannot be read. Otherwise it logs that AutoTLS may still be getting a certificate and keeps checking, because kubo shows no AutoTLS address until then: for 20 minutes if `AutoTLS.Enabled` is `true`, as on repos this CLI creates, and 80 minutes if it is unset, since kubo then adds an hour's delay. If nothing appears, it warns. Right after kubo starts, AutoNAT has usually not tested the WebTransport address yet, so the start-up warning may say just that; the hourly recheck below has AutoNAT's answer. Behind NAT without inbound access, the certificate never comes, so this warning is correct there, just later.

While nobody has decided, by running `setup` or declining with `disable`, the daemon repeats this check every hour. It is a single attempt without the AutoTLS wait, and is skipped while the startup check is still running. It warns each hour no browser address works, but logs a working one only when that changes, so a node that works stays quiet. The check stops as soon as a config or the decline appears, including during the startup AutoTLS wait. `status` reports the moment it runs and does not wait, so it can say browsers cannot reach a node whose certificate is still on its way.

Until something can terminate WSS, kubo only gets its UDP 443 listeners. AutoTLS and the loopback filter stay as they were, so a failed attempt costs nothing.

#### WebTransport and AutoNAT

kubo listens for WebTransport on `/udp/4001/quic-v1/webtransport` by default, so a node whose UDP 4001 is reachable can take browser connections without a certificate. Browser clients dial WebTransport from pkc-js 0.0.139 on ([pkc-js#475](https://github.com/pkcprotocol/pkc-js/issues/475)), after trying WebSocket Secure first; clients built on an older pkc-js dial WebSocket Secure only. Since go-libp2p 0.47 (kubo 0.40), AutoNAT usually does not dial a WebTransport address itself: once the plain `/quic-v1` address on the same IP and port is reachable, the WebTransport address inherits that result, because many AutoNAT servers cannot speak WebTransport. `swarm/addrs/autonat` lists it as reachable either way. So messages say what was proven, that AutoNAT reached kubo over QUIC on that UDP port, and that browsers _should_ be able to connect: a network that blocks UDP, a browser without WebTransport, a client on a pkc-js older than 0.0.139, or a stale certhash can still stop them.

### IP changes with your own proxy

A proxy serving an IP address has that address hard-coded in its config and in `--announce`. **If the IP changes, you must update both.** The daemon does not re-derive `/ip4` addresses served by your own proxy, so an old one stays announced. Its [periodic WSS check](#the-periodic-wss-check) dials it, but a failed handshake with an IP that is not on this machine counts as untestable from here and does not warn. On a dynamic IP, use a domain instead. The daemon does check `/dns4` names, as described below.

## What changes in the kubo config

All of it comes from one pure function, `computeKuboConfig` in `src/reachability/kubo-config.ts`. `disable` restores these fields byte for byte, which is a tested property.

| Field | Change | Why |
| --- | --- | --- |
| `Addresses.Swarm` | Adds UDP 443 `quic-v1` and `quic-v1/webtransport` for IPv4 and IPv6 | WebTransport past filtered UDP 4001 |
| `Addresses.Swarm` | Adds `/ip4/127.0.0.1/tcp/<wsPort>/ws`, 4002 unless taken | What the terminator forwards to |
| `Addresses.AppendAnnounce` | One entry per verified address | What peers and routers hand out |
| `Swarm.AddrFilters` | Removes `/ip4/127.0.0.0/ipcidr/8` | The `server` profile adds it, and it rejects connections from a local terminator |
| `Addresses.Swarm` | Adds `<listener>/tls/sni/*.libp2p.direct/ws` for every plain `/tcp` listener, unless you already wrote one | kubo does not add its AutoTLS listener next to ours, see [Two WSS addresses](#two-wss-addresses) |
| `AutoTLS.Enabled` | `true`, or `false` after `--no-autotls` | A value you set by hand afterwards is kept by repairs, plain reruns and `disable`. `setup --autotls` turns it back on |

Until something can terminate WSS, the loopback listener and the `AddrFilters` change are left out.

`config.json` records exactly what was changed (`kuboEdits`). That tells our entries apart from identical ones you wrote, so `disable` removes only the copies it added and leaves yours alone, along with anything you added while enabled. One exception: a loopback filter you put back is removed again on the next apply, because it blocks the terminator.

## Where things live

```
<dataPath>/reachability/
├── config.json           # your choices, versioned; a newer version than this CLI understands is refused
├── runtime-status.json   # the daemon's last checks, the periodic WSS check included; only the daemon writes it
├── Caddyfile             # generated, do not edit
├── bin/caddy-<version>   # downloaded on first setup
├── caddy-data/           # certificates and the ACME account
└── caddy-config/
```

`disable` keeps all of this, so `enable` reuses the ACME account and certificates and spends no rate limit. `disable --purge` moves it to `<dataPath>/reachability.bak-<timestamp>/`. It is moved rather than deleted because it holds private keys.

Caddy is downloaded from its GitHub release and checked against a sha256 pinned in source. No email is sent to Let's Encrypt; running `setup` means accepting their Subscriber Agreement.

## What the daemon does

When `config.json` exists and is enabled, the daemon runs Caddy as a child process. This is skipped when you point the daemon at an external kubo with `--pkcOptions.kuboRpcClientsOptions`. A failure here logs a warning and never stops the daemon.

| When | What |
| --- | --- |
| At start | On every node, checks for about 2 minutes that running kubo announces a public address (see `public-address-announced` under [Troubleshooting](#troubleshooting)) and warns once, with the fix, if it still announces none. Stays quiet if kubo never answers. Logs browser addresses and certificate expiry. With nothing configured, checks for addresses `setup` does not manage and warns, naming `setup`, if none work. On a declined node, logs one line |
| Every hour, while undecided | Repeats that check once and warns again if nothing works (see [Declining](#declining)) |
| Every 5 s | Starts, reloads or stops Caddy to match the stored state, so `setup`, `enable` and `disable` apply to a running daemon and a crashed Caddy comes back |
| Every 5 min | Re-derives public IPs, verifies announced names, checks certificate expiry, the AutoTLS certificate included. Records the AutoTLS address kubo announces in `config.json` (`autoTlsAnnounce`) and updates `mode`. On a node set up by an older version, turns AutoTLS on once |
| Every 15 min, first after 1 min | Dials every announced WSS address the way `status` does, the AutoTLS one included, and warns when one has become slow or stopped working, see [The periodic WSS check](#the-periodic-wss-check). `--wssCheckIntervalMinutes` on `bitsocial daemon` sets the interval, and `0` turns it off |
| At start and every 20 min | Renews router forwards when there is no public IPv4 on an interface. They are released on shutdown or once disabled |

**IP changes.** A new address must be seen on two checks in a row, and finding nothing for an address family is not treated as a change. The daemon then rewrites the Caddyfile, reloads Caddy, waits for the certificate, updates `AppendAnnounce` and restarts kubo. If no certificate can be issued at all, it keeps the stored addresses.

If only some can be, it moves to those.

Either way it waits before asking again for the family that failed: 1 hour, doubling up to 24, until `setup` or a retry gets that family a certificate. Let's Encrypt allows 5 failed validations per address per hour, so retrying sooner could keep a node locked out after its forwarding is fixed. This also covers the common case of a global IPv6 behind a router's firewall, which would otherwise look new on every check. The wait is held in memory, so restarting the daemon tries again straight away, and so does running `setup`.

**Stale names.** A `/dns4` or `/dns6` name that stops pointing here warns once an hour and is dropped from `AppendAnnounce` after 24 hours of failure, a count that survives daemon restarts. It is announced again when it recovers. Rerunning `setup` can also announce it again, which starts a new 24 hours. Rerunning `setup` while a name still points elsewhere stops announcing it straight away, and the daemon announces it again when it recovers. The name keeps its Caddy site throughout, so its certificate is there when it does. The exception is another server holding TCP 443, where the name waits for `setup` to be run again. Moving to another `--domain` forgets a dropped name for the old one. Names you passed with `--force` or `--announce` only have to resolve, because a proxy answers for them.

**Mode.** Whenever the daemon changes the announced addresses, it updates `mode` to match them and logs the change, so `status` never shows a domain or proxy that is no longer announced. A node whose only address was dropped shows `webtransport-only` until it recovers. Each 5-minute check also corrects a stored `mode` that disagrees with the addresses, without touching kubo. A name passed with `--force` that is also a proxy address counts as `domain` only while the Caddyfile has a site for it, because the address alone cannot show whether that name got its own certificate, and `setup` adds that site only when it did.

### The periodic WSS check

An address that passed `setup` can stop working for browsers later without anything changing on the node. A Tailscale Funnel address did, about two hours after `setup` verified it ([A Funnel path can degrade](tailscale-funnel.md#a-funnel-path-can-degrade)). So while reachability is enabled and a WSS address is announced, the daemon runs the check `status` runs (`checkWssAddresses`) on a schedule: a handshake with each announced address, cut off at the 6 seconds a browser allows and timed, with the name resolved over public DNS, and for a `ts.net` address the latency from Tailscale's Funnel ingress servers.

| Result | What the daemon does |
| --- | --- |
| Every check | Writes one line to the log file with the timings, for example `WSS check: /dns4/<machine>.<tailnet>.ts.net/tcp/443/tls/ws completed a handshake in 700 ms. Funnel ingress: 91 ms via DERP(par)`. Read them with `bitsocial logs`. They are the record of how often a path degrades and for how long |
| A handshake took 3 s or more, or failed, including not finishing in 6 s | Warns on stdout, with the time or the reason. Repeats at most once an hour while it lasts. Slow and failed are separate warnings, so an address that was slow and then stops working warns again at once |
| The Funnel ingress latency is 500 ms or more, or a server does not answer | Warns on stdout, at most once an hour |
| An address or the ingress hop is back to normal | Logs it once on stdout |
| An address this machine cannot test from inside its own network (`unconfirmed`, usually no NAT hairpin) | Only the line in the log file. No warning, because the failure says nothing about other networks |

The check only observes. It never stops announcing an address or changes the kubo config, because a slow address may still serve some browsers and a failed dial from the node's own machine is weak evidence.

#### When the forge is down

An AutoTLS address can fail without anything being wrong on the node. The check tells that apart by the failure: public DNS has no record for the `libp2p.direct` name, or the certificate kubo serves is not accepted.

| Result | What the daemon does |
| --- | --- |
| Such a failure on one check | Only the line in the log file. One failed lookup can be a resolver hiccup |
| On two checks in a row | Warns on stdout that the AutoTLS address stopped working because of the service it depends on, at most once an hour while it lasts. It names the WSS addresses that passed the same check, or, when none did, tells you to run `bitsocial reachability setup` to add one on the machine's own IP |
| Any other failure of the AutoTLS address | The same warning as for any address, at once |
| It works again | Logs it once |

The address stays announced throughout. kubo announces it itself, a name that does not resolve costs a browser one quick DNS failure, and it works again as soon as the forge does. The daemon does not bring up the address on the IP by itself: that needs TCP 443 and a Let's Encrypt order, which is `setup`'s job, and on a node that has both addresses nothing needs doing.

**The AutoTLS certificate.** kubo renews it about 30 days before it expires, through the forge. If only the forge's registration service is down, the address keeps working until the certificate runs out, so the daemon warns when it has under 14 days left, which means renewal has been failing for about two weeks.

The last result is stored under `wssChecks` in `runtime-status.json`, with the time it was taken, each address's `status` (`ok`, `slow`, `failed` or `unconfirmed`), `handshakeMs` or `error`, and `funnelIngress`. A slow or failed result also sets `lastProblemAt` and `lastProblem`, which stay after the address recovers. `status` prints all of it, so a problem from last night is visible on a node that works now, and `--json` has it under `lastChecks.wssChecks`:

```
Last periodic WSS check: 2026-11-02T00:15:00.000Z
  /dns4/<machine>.<tailnet>.ts.net/tcp/443/tls/ws: completed a handshake in 650 ms; last problem 2026-11-02T00:00:00.000Z (slow handshake in 4230 ms)
  Funnel ingress: 91 ms via DERP(par)
```

The check is skipped while kubo does not answer, while reachability is disabled, and on a node `setup` has not configured, which has the hourly check described under [Addresses `setup` does not manage](#addresses-setup-does-not-manage).

A check re-reads the config when it finishes, and neither warns about nor stores an address that was dropped, or reachability disabled, while it ran. A stored result is dropped when it no longer applies: the daemon removes `wssChecks` when it finds reachability disabled or no WSS address announced, and when it starts with `--wssCheckIntervalMinutes 0`. `status` also leaves out results for addresses that are no longer announced (and the Funnel ingress latency once no Funnel address is left), and all of them while reachability is disabled, so a change shows at once rather than at the next check.

**Certificates.** Caddy renews them. The daemon warns when one has under 24 hours left, which means renewal is failing. For kubo's own, see [When the forge is down](#when-the-forge-is-down).

The daemon sends stderr only to its log file, so these messages go to stdout where operators can see them.

## Who can connect

`bitsocial reachability status` opens with two lines, on every node, whether `setup` ran, was declined or never ran:

```
Desktop nodes (kubo/helia): can connect (AutoNAT reached /ip4/1.2.3.4/udp/4001/quic-v1)
Browsers: those that support WebTransport should be able to connect, unless their network blocks UDP; run setup to add WSS (AutoNAT reached kubo over UDP 4001)
```

`--json` has the same under `connectivity`: `desktop` and `browsers`, each with a `status` (`ok`, `warn`, `fail`, `unknown`) and a `detail`. When one line says it all, `connectivity.summary` holds it and the text output prints only that line, while `desktop` and `browsers` are still both set.

| Situation | Output |
| --- | --- |
| kubo is not running | `Cannot tell who can connect: kubo is not running. Run: bitsocial daemon`, both `unknown` |
| No public address announced and AutoNAT reached nothing | `Nobody can connect: this node announces no public address, so it seeds nothing for anyone.`, both `fail` |

AutoNAT outranks the announcement check: an address AutoNAT reached means somebody can connect, even if kubo's announcements look private.

Desktop nodes:

| Evidence | Line | Status |
| --- | --- | --- |
| AutoNAT reached an address that is not a relay | can connect | `ok` |
| Only relayed addresses, reached or announced | can connect only through a relay | `warn` |
| AutoNAT is still testing, or gave no results | not known yet | `unknown` |
| AutoNAT is still testing but kubo has no peers | not known yet: AutoNAT can't test while kubo has no peers (normal for an idle node — it connects once it fetches or publishes) | `unknown` |
| AutoNAT could reach none | cannot connect | `fail` |

Browsers, first match wins. `status` tries a handshake from this machine with every WSS address kubo announces, `setup`'s own included. On a node where reachability is disabled it skips `setup`'s addresses, because Caddy is off on purpose, but still tries the others, such as an AutoTLS address, which `disable` turns back on:

| Evidence | Line | Status |
| --- | --- | --- |
| A WSS handshake succeeded in under 3 s | should be able to connect over WSS, with the handshake time; the firewall was not tested from other networks. A slower address is named too | `ok` |
| Every WSS handshake that succeeded took 3 s or more | may fail to connect over WSS, with the time and the 6 s limit (see [How long a handshake may take](#how-long-a-handshake-may-take)) | `warn` |
| AutoNAT reached WebTransport | those that support WebTransport should be able to connect, unless their network blocks UDP; then why WSS is missing: `run setup to add WSS`, the failed handshake, an untestable WSS address, or reachability being disabled | `warn` |
| A WSS handshake could not be tested from this machine (`unconfirmed`, usually no NAT hairpin) | may be able to connect over WSS | `unknown` |
| AutoNAT has not tested WebTransport, or desktop nodes are not known yet | not known yet | `unknown` |
| Reachability is disabled and no other WSS address works | cannot connect directly: reachability is disabled. Run: bitsocial reachability enable | `warn`, or `fail` if desktop nodes cannot connect |
| Nothing | cannot connect directly | `warn` if desktop nodes can connect, `fail` otherwise |

The advice for getting WSS follows what `setup` did: `run setup to add WSS` on a node that never ran it or set up no WSS, `bitsocial reachability enable` on a disabled node, and on an enabled node whose WSS is not working, a pointer to the requirements below, such as `kubo-announce`, since running `setup` again would not fix that.

A handshake from this machine never crosses its provider's firewall, so `ok` says browsers *should* be able to connect, not that they can.

When kubo has no peers **and** AutoNAT has no completed result, both lines say `not known yet: AutoNAT can't test while kubo has no peers`. This is the normal idle state of a node that has not been asked to fetch or publish anything: it has not dialled out, and AutoNAT can test once it has. `status` reads the peer count from `swarm/peers` for this. It applies only to a verdict that was already `unknown`: a successful WSS handshake still reads `ok`, a node with no public address still gets the `fail` summary, and a reach or failure AutoNAT recorded before its last peer dropped is kept rather than overwritten (so the no-peers wording can turn such a stale `fail` into `unknown`, but never hides a live result).

On a node that never ran `setup`, a `Reachability: not configured` line follows, as `Reachability: declined` does on a declined node and `Enabled:` and `Mode:` on a configured one.

## Troubleshooting

`bitsocial reachability status` then prints two sections: **Diagnostics**, one line per requirement (the finding only), and **Suggestions**, the fixes as a numbered list ranked by what unblocks reachability most. The [Tailscale Funnel](tailscale-funnel.md) fix, which the `browser-address` check contributes when `setup` could not give the node a WSS address, leads whenever it is present. Suggestions come only from the checks' own fixes, so an undetermined verdict with another cause (the daemon stopped, reachability disabled, a WSS address that could not be tested from here) keeps that cause's own fix, not Funnel. `--json` carries the raw engine output under `checks` (each with an optional `fix`, unchanged for `setup` and other consumers) and adds the composed `diagnostics` (findings, no `fix`) and `suggestions` (each tying back to a diagnostic by `id`). The requirement ids are:

| Check | Meaning |
| --- | --- |
| `public-address-announced` | Running kubo announces no public address: no public IPv4, no global IPv6 (`fec0::/10` and other private ranges don't count), no `/dns*` name and no relay address. No other node or browser can dial it, so it seeds nothing for anyone. Typical of a VM on NAT networking (`10.0.2.15` plus `fec0::`). Runs on every node, `setup` or not. `unknown` while kubo is down. The daemon warns once at start-up in the same case |
| `public-address` | No public address on an interface. `setup` also tries the router and kubo |
| `browser-address` | Without `setup`: the handshake results for the WSS addresses kubo announces, weighed against AutoNAT's results. See [Addresses `setup` does not manage](#addresses-setup-does-not-manage). After `setup`: a `warn` pointing at [Tailscale Funnel](tailscale-funnel.md) when `setup` could not give the node a WSS address. It is absent when an address is announced, when another program holds TCP 443 on a node with a public address, when a WSS address `setup` does not manage works, or when a dropped name is waiting for its DNS |
| `wss-handshake` | How long the handshake with each WSS address took. `warn` when one took 3 s or more, `fail` when one did not finish in the 6 s a browser allows. Absent when no handshake was timed. Other handshake failures are reported by `browser-address` and the `Browsers:` line |
| `funnel-ingress` | Only with a `ts.net` address: the latency from Tailscale's Funnel ingress servers to this node, from `tailscale ping`. `warn` from 500 ms or when a server does not answer, `unknown` with the reason when it could not be measured. See [Checking a Funnel address](tailscale-funnel.md#checking-a-funnel-address) |
| `tcp-443` | Held by another program, or Caddy may not bind it. `ok` if an address on that port passed the handshake, on any node, `setup`'s own addresses included, as the program is then serving it |
| `udp-443` | Held by another program, or kubo may not bind it. kubo would otherwise run normally and silently not listen. When kubo cannot use it and a WSS address passed the handshake, this follows AutoNAT's result for WebTransport on kubo's other UDP port: `ok` if reached, otherwise `warn`. "Reached" proves inbound UDP, not a browser handshake (see [WebTransport and AutoNAT](#webtransport-and-autonat)) |
| `tcp-80` | A warning only: Let's Encrypt can still validate through TCP 443 |
| `firewall` | An active `ufw` or `firewalld` does not appear to allow port 443 |
| `daemon`, `kubo-ws` | With reachability enabled: the daemon is down, or kubo lacks the listener Caddy forwards to. `kubo-ws` is skipped when `setup` left the node without WSS |
| `kubo-announce` | With reachability enabled: an address is missing from kubo's config, or running kubo does not announce it, so browsers cannot learn it. `reachability enable` repairs the config and restarts kubo. An entry in `Addresses.NoAnnounce` that matches the address hides it even then |
| `certificate` | Under 24 hours left on one of Caddy's. For kubo's AutoTLS certificate, under 14 days left, with a fix that points at the forge (`libp2p.direct`, or the one in `AutoTLS.DomainSuffix`), since TCP 80 and 443 have no part in its renewal. It is found by the `AutoTLS.DomainSuffix` in kubo's config |
| `inbound` | AutoNAT v2's result for each of kubo's TCP and UDP addresses: `ok` if any was reached, `warn` if none of those tested were. It is `unknown` until there are results or while kubo is down. It tests AutoTLS addresses on kubo's own listener, but did not list an address that is only announced, as one behind a reverse proxy is. Only a connection from another network can prove that one. When kubo has no peers, this diagnostic is reframed to say so (the normal idle state) instead of listing every untested address |

**Linux, not root.** Both Caddy (TCP) and kubo (UDP) need permission for port 443, and `setcap` on one does not help the other. The sysctl covers both:

```bash
sudo sysctl -w net.ipv4.ip_unprivileged_port_start=443   # persist it in /etc/sysctl.d/
```

Without the permission for Caddy, a plain `setup` on a Linux host offers to run `setcap` for you. If you answer no, or nobody can be asked, a node that serves no WSS yet still gets its config with `wsPort` and no WSS address, and `setup` prints the bind fix followed by the [Tailscale Funnel](tailscale-funnel.md) steps, which need no such permission. It exits `0` after a no and `2` when nobody could be asked. A node already serving WSS of its own is left as it was and `setup` exits `2`. A node that only announces a proxied address keeps it, gets the bind fix as a warning, and `setup` exits `0`.

Otherwise use `sudo setcap cap_net_bind_service=+ep <binary>` on each. This is lost whenever kubo updates, and for Caddy whenever an upgrade changes `CADDY_VERSION`, because each version is a new file. The daemon cannot grant the capability itself, so when Caddy may not bind the port it warns with the command for the new binary. `status` reports the same under `tcp-443`.

**Docker.** Add `cap_add: [NET_BIND_SERVICE]`, and publish `443:443/tcp`, `443:443/udp` and `80:80/tcp`. The image sets `KUBO_RPC_URL` and `IPFS_GATEWAY_URL`, and these beat the kubo config.

**Windows.** `setup` prints the `netsh advfirewall` rules to add. HTTP.sys and IIS show up as holding TCP 443.

**Testing from outside.** `setup` prints a `curl` command that performs a real WebSocket upgrade. Run it from another network and expect `101`. Add `-k` for `--staging`. `curl` may then appear to hang or report a timeout, because the WebSocket stays open.

## Known limits

- **NAT-PMP is not supported**, only UPnP, and a machine forwarded by hand may not find its public IP. See [#210](https://github.com/bitsocialnet/bitsocial-cli/issues/210).
- **IPv4 and IPv6 get separate certificates**, because Caddy obtains one per address.
- **A forge outage is detected from this machine**, by public DNS and the certificate. Nothing tests the AutoTLS address from another network.
- **AutoTLS in CI.** Tests fake kubo's answers and the dials, because CI cannot use the real forge. The real certificate was checked by hand, see [#227](https://github.com/bitsocialnet/bitsocial-cli/issues/227).

## For maintainers

**Layout.** The kubo edits are pure (`kubo-config.ts`). `autotls.ts` recognises AutoTLS addresses, forge failures and kubo's certificate. `setup.ts` is the one-shot flow, `runtime.ts` the daemon side, `lifecycle.ts` `disable` and `--purge`, `checks.ts` the requirements, `guidance.ts` the printed messages. `libp2p-dial.ts` is the handshake, `public-dns.ts` the name lookup it starts with, `unmanaged.ts` the check of announced WSS addresses built on it (`checkWssAddresses`), and `tailscale.ts` the Funnel ingress ping.

**Bumping Caddy.** Change `CADDY_VERSION` and all six entries of `CADDY_RELEASE_SHA256` in `src/reachability/caddy.ts`, in one commit. Compute the sha256 of each archive, and check the archives against the SHA-512 `checksums.txt` on the release first. Pinning in source matters because that file shares the download's origin.

**Caddyfile settings that matter**, all learned by running it (`generateCaddyfile`):

| Setting | Why |
| --- | --- |
| `protocols h1 h2` | Caddy's default HTTP/3 would take UDP 443 from kubo |
| `auto_https disable_redirects` | Otherwise Caddy binds TCP 80 and fails to start if anything holds it |
| `default_sni <ip>` | Browsers send no SNI for an IP, and behind NAT the local address is not the public IP |
| Explicit `issuer acme { dir }` | Let's Encrypt only, with no implicit fallback CA |

**Moving CA needs a restart.** A reload keeps serving the old CA's cached certificate and orders nothing, so `setup` stops Caddy when the ACME directory changes, e.g. from `--staging` to production. A running daemon brings it back.

**Whose Caddy is it?** Something answering on the stored admin port is not proof. `isOurCaddyRunning` checks that Caddy reports storing in this node's data directory, and we never stop or reload anything else.

**Tests.** Integration tests use [Pebble](https://github.com/letsencrypt/pebble), Let's Encrypt's test CA, pinned in `test/helpers/pebble.ts`. These environment variables replace the real CA and public address, and exist only for tests:

| Variable | Replaces |
| --- | --- |
| `BITSOCIAL_TEST_REACHABILITY_ACME_DIRECTORY` | Let's Encrypt. The others are ignored without it |
| `BITSOCIAL_TEST_REACHABILITY_ACME_ROOT` | The CA root Caddy trusts |
| `BITSOCIAL_TEST_REACHABILITY_PUBLIC_IPS` | Public address discovery |
| `BITSOCIAL_TEST_REACHABILITY_HTTPS_PORT`, `_HTTP_PORT`, `_WS_PORT` | Ports 443, 80 and 4002 |
| `BITSOCIAL_TEST_REACHABILITY_AUTOTLS_WAIT_MS` | `setup`'s 60 s wait for the AutoTLS address. `0` when unset, because the public address is a stand-in and AutoTLS registers only on a real one |

- `setup` refuses the production Let's Encrypt directory when `CI` is set.
- Node's global `WebSocket`, which libp2p uses, ignores TLS options. To trust Pebble, run the dial in a child process with `NODE_EXTRA_CA_CERTS`.
- The public DNS lookup is injectable too: `resolveName` on `dialWithLibp2p`, `resolve` on `verifyUnmanagedAddresses` and `checkWssAddresses`, `query` on `resolveOverPublicDns`. Node's global `WebSocket` takes no resolver, so `withPinnedLookup` answers `dns.lookup` for the one name while the dial runs. `test/reachability/public-dns.test.ts` dials a loopback listener through a name only the injected resolver knows, which fails if that pin stops taking effect, for example after a Node or libp2p upgrade.
- The `tailscale` command is run through an injectable `RunCommand` (`runTailscale` on `checkWssAddresses`, `run` on `pingFunnelIngress`), so tests fake it and never need Tailscale installed.
- Other test files' kubos bind random ports, so a port chosen by a test can be taken before it is used (#87). Retry with a fresh port when that happens, and do not check "is this UDP port free" as a test assertion.
