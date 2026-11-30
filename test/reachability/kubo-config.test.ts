import { describe, expect, it } from "vitest";
import {
    autoTlsSwarmAddresses,
    computeKuboConfig,
    LOOPBACK_ADDR_FILTER,
    localWsSwarmAddress,
    planKuboConfig,
    WEBTRANSPORT_SWARM_ADDRESSES,
    type ReachabilityKuboInput
} from "../../src/reachability/kubo-config.js";

const DEFAULT_SWARM = [
    "/ip4/0.0.0.0/tcp/4001",
    "/ip6/::/tcp/4001",
    "/ip4/0.0.0.0/udp/4001/webrtc-direct",
    "/ip4/0.0.0.0/udp/4001/quic-v1",
    "/ip4/0.0.0.0/udp/4001/quic-v1/webtransport",
    "/ip6/::/udp/4001/webrtc-direct",
    "/ip6/::/udp/4001/quic-v1",
    "/ip6/::/udp/4001/quic-v1/webtransport"
];
const SERVER_ADDR_FILTERS = ["/ip4/10.0.0.0/ipcidr/8", "/ip4/100.64.0.0/ipcidr/10", LOOPBACK_ADDR_FILTER, "/ip4/169.254.0.0/ipcidr/16"];
const AUTOTLS_LISTENERS = ["/ip4/0.0.0.0/tcp/4001/tls/sni/*.libp2p.direct/ws", "/ip6/::/tcp/4001/tls/sni/*.libp2p.direct/ws"];
const ANNOUNCE_V4 = "/ip4/203.0.113.7/tcp/443/tls/ws";
const ANNOUNCE_V6 = "/ip6/2001:db8::7/tcp/443/tls/ws";
const reachability = (overrides: Partial<ReachabilityKuboInput> = {}): ReachabilityKuboInput => ({
    wsPort: 4002,
    announce: [ANNOUNCE_V4, ANNOUNCE_V6],
    ...overrides
});
const serverProfileConfig = () => ({
    Identity: { PeerID: "peer" },
    Addresses: { API: "/ip4/127.0.0.1/tcp/50019", Swarm: [...DEFAULT_SWARM], Announce: [], AppendAnnounce: [], NoAnnounce: [] },
    Swarm: { AddrFilters: [...SERVER_ADDR_FILTERS], DisableNatPortMap: true },
    AutoTLS: { Enabled: true }
});

// One enable, then one disable, as the commands would run them: each persists the returned record.
const enable = (kubo: any, input: ReachabilityKuboInput) => {
    const { kuboConfig, kuboEdits } = planKuboConfig(kubo, input, true);
    return { kubo: kuboConfig, input: { ...input, kuboEdits } };
};
const disable = (kubo: any, input: ReachabilityKuboInput) => {
    const { kuboConfig, kuboEdits } = planKuboConfig(kubo, input, false);
    return { kubo: kuboConfig, input: { ...input, kuboEdits } };
};
const bytes = (value: unknown) => JSON.stringify(value, null, 4);

describe("computeKuboConfig when enabled", () => {
    it("adds the local ws and WebTransport listeners next to the existing ones", () => {
        const result = computeKuboConfig(serverProfileConfig(), reachability(), true);
        expect(result.Addresses.Swarm).toEqual([...DEFAULT_SWARM, localWsSwarmAddress(4002), ...WEBTRANSPORT_SWARM_ADDRESSES, ...AUTOTLS_LISTENERS]);
    });

    it("announces every address that succeeded", () => {
        expect(computeKuboConfig(serverProfileConfig(), reachability(), true).Addresses.AppendAnnounce).toEqual([ANNOUNCE_V4, ANNOUNCE_V6]);
    });

    it("removes only the loopback AddrFilter", () => {
        const result = computeKuboConfig(serverProfileConfig(), reachability(), true);
        expect(result.Swarm.AddrFilters).toEqual(SERVER_ADDR_FILTERS.filter((entry) => entry !== LOOPBACK_ADDR_FILTER));
    });

    // kubo adds its AutoTLS listener by itself only while Addresses.Swarm has no /ws listener, and ours for Caddy is one (#227).
    it("adds an AutoTLS listener for every plain /tcp listener", () => {
        expect(autoTlsSwarmAddresses(serverProfileConfig())).toEqual(AUTOTLS_LISTENERS);
    });

    it("uses the forge domain the operator configured", () => {
        const config = { ...serverProfileConfig(), AutoTLS: { Enabled: true, DomainSuffix: "forge.example" } };
        expect(autoTlsSwarmAddresses(config)).toEqual(["/ip4/0.0.0.0/tcp/4001/tls/sni/*.forge.example/ws", "/ip6/::/tcp/4001/tls/sni/*.forge.example/ws"]);
    });

    it("adds no AutoTLS listener when the operator already wrote one", () => {
        const config = serverProfileConfig();
        config.Addresses.Swarm.push("/ip4/0.0.0.0/tcp/4443/tls/sni/*.libp2p.direct/ws");
        expect(autoTlsSwarmAddresses(config)).toEqual([]);
        expect(computeKuboConfig(config, reachability(), true).AutoTLS.Enabled).toBe(true);
    });

    it("turns AutoTLS on, even where it was off, and leaves every other key alone", () => {
        const original = serverProfileConfig();
        original.AutoTLS.Enabled = false;
        const result = computeKuboConfig(original, reachability(), true);
        expect(result.AutoTLS.Enabled).toBe(true);
        expect(result.Identity).toEqual({ PeerID: "peer" });
        expect(result.Swarm.DisableNatPortMap).toBe(true);
        expect(result.Addresses.API).toBe("/ip4/127.0.0.1/tcp/50019");
    });

    it("turns AutoTLS off and adds no listener for it when the operator opted out", () => {
        const result = computeKuboConfig(serverProfileConfig(), reachability({ autoTls: false }), true);
        expect(result.AutoTLS.Enabled).toBe(false);
        expect(result.Addresses.Swarm).toEqual([...DEFAULT_SWARM, localWsSwarmAddress(4002), ...WEBTRANSPORT_SWARM_ADDRESSES]);
    });

    it("follows the opt-out when it changes between runs", () => {
        const on = enable(serverProfileConfig(), reachability());
        const off = enable(on.kubo, { ...on.input, autoTls: false });
        expect(off.kubo.AutoTLS.Enabled).toBe(false);
        expect(off.kubo.Addresses.Swarm).not.toContain(AUTOTLS_LISTENERS[0]);
        const { autoTls: _optOut, ...withoutOptOut } = off.input;
        const back = enable(off.kubo, withoutOptOut);
        expect(bytes(back.kubo)).toBe(bytes(on.kubo));
    });

    // A node set up before AutoTLS ran next to Caddy has a record that says nothing about what was written, and AutoTLS off.
    it("migrates a node set up by a version that turned AutoTLS off", () => {
        const old = enable(serverProfileConfig(), reachability({ autoTls: false }));
        const { setTo: _unknown, ...oldAutoTls } = old.input.kuboEdits!.autoTls!;
        const oldRecord = { ...old.input.kuboEdits!, autoTls: oldAutoTls };
        const { autoTls: _optOut, ...input } = old.input;
        const migrated = enable(old.kubo, { ...input, kuboEdits: oldRecord });
        expect(migrated.kubo.AutoTLS.Enabled).toBe(true);
        expect(migrated.kubo.Addresses.Swarm).toEqual([...DEFAULT_SWARM, localWsSwarmAddress(4002), ...WEBTRANSPORT_SWARM_ADDRESSES, ...AUTOTLS_LISTENERS]);
        expect(bytes(disable(migrated.kubo, migrated.input).kubo)).toBe(bytes(serverProfileConfig()));
    });

    it("leaves AutoTLS alone when kubo has no /tcp listener to serve it on", () => {
        const original = { Addresses: { Swarm: ["/ip4/0.0.0.0/udp/4001/quic-v1"] }, AutoTLS: { Enabled: true } };
        const result = computeKuboConfig(original, reachability({ announce: [], serveWss: false }), true);
        expect(result.AutoTLS).toEqual({ Enabled: true });
        expect(result.Addresses.Swarm.some((entry: string) => entry.includes("/tls/sni/"))).toBe(false);
    });

    it("does not mutate its input", () => {
        const input = serverProfileConfig();
        const before = bytes(input);
        computeKuboConfig(input, reachability(), true);
        expect(bytes(input)).toBe(before);
    });

    it("is idempotent", () => {
        const first = enable(serverProfileConfig(), reachability());
        const second = enable(first.kubo, first.input);
        expect(bytes(second.kubo)).toBe(bytes(first.kubo));
        expect(second.input.kuboEdits).toEqual(first.input.kuboEdits);
    });

    it("replaces the old address after an IP change", () => {
        const first = enable(serverProfileConfig(), reachability());
        const moved = "/ip4/203.0.113.99/tcp/443/tls/ws";
        const second = enable(first.kubo, { ...first.input, announce: [moved] });
        expect(second.kubo.Addresses.AppendAnnounce).toEqual([moved]);
    });

    it("replaces the old listener when the ws port moves", () => {
        const first = enable(serverProfileConfig(), reachability());
        const second = enable(first.kubo, { ...first.input, wsPort: 4003 });
        expect(second.kubo.Addresses.Swarm).toContain(localWsSwarmAddress(4003));
        expect(second.kubo.Addresses.Swarm).not.toContain(localWsSwarmAddress(4002));
    });

    // Review on #294: `setup --autotls` is the documented way back, so it has to win over a value set by hand.
    it("turns AutoTLS back on over the operator's own flip when asked to explicitly", () => {
        const first = enable(serverProfileConfig(), reachability());
        first.kubo.AutoTLS.Enabled = false;
        const { kuboConfig } = planKuboConfig(first.kubo, first.input, true, { forceAutoTls: true });
        expect(kuboConfig.AutoTLS.Enabled).toBe(true);
        expect(planKuboConfig(first.kubo, { ...first.input, autoTls: false }, true, { forceAutoTls: true }).kuboConfig.AutoTLS.Enabled).toBe(false);
    });

    it("removes a loopback filter the operator put back, since it would block the terminator", () => {
        const first = enable(serverProfileConfig(), reachability());
        first.kubo.Swarm.AddrFilters.push(LOOPBACK_ADDR_FILTER);
        expect(enable(first.kubo, first.input).kubo.Swarm.AddrFilters).not.toContain(LOOPBACK_ADDR_FILTER);
    });

    it("keeps AutoTLS as the operator set it by hand after a repair", () => {
        const first = enable(serverProfileConfig(), reachability());
        first.kubo.AutoTLS.Enabled = false;
        expect(enable(first.kubo, first.input).kubo.AutoTLS.Enabled).toBe(false);
        const optedOut = enable(serverProfileConfig(), reachability({ autoTls: false }));
        optedOut.kubo.AutoTLS.Enabled = true;
        expect(enable(optedOut.kubo, optedOut.input).kubo.AutoTLS.Enabled).toBe(true);
    });
});

describe("computeKuboConfig when no WSS is served", () => {
    const webTransportOnly = (overrides: Partial<ReachabilityKuboInput> = {}) => reachability({ announce: [], serveWss: false, ...overrides });

    it("adds the UDP 443 listeners and the AutoTLS ones, which need nothing in front of kubo", () => {
        const original = serverProfileConfig();
        original.AutoTLS.Enabled = false;
        const result = computeKuboConfig(original, webTransportOnly(), true);
        expect(result.Addresses.Swarm).toEqual([...DEFAULT_SWARM, ...WEBTRANSPORT_SWARM_ADDRESSES, ...AUTOTLS_LISTENERS]);
        expect(result.AutoTLS.Enabled).toBe(true);
        expect(result.Swarm.AddrFilters).toEqual(SERVER_ADDR_FILTERS);
    });

    // Review on #294: without our /ws listener kubo opens its AutoTLS listener by itself, so leaving AutoTLS alone was no opt-out.
    it("turns AutoTLS off when the operator opted out, and leaves AddrFilters as they were", () => {
        const result = computeKuboConfig(serverProfileConfig(), webTransportOnly({ autoTls: false }), true);
        expect(result.Addresses.Swarm).toEqual([...DEFAULT_SWARM, ...WEBTRANSPORT_SWARM_ADDRESSES]);
        expect(result.Swarm.AddrFilters).toEqual(SERVER_ADDR_FILTERS);
        expect(result.AutoTLS.Enabled).toBe(false);
    });

    it("gains the WSS edits when a proxy is added, and loses them again when it is removed", () => {
        const first = enable(serverProfileConfig(), webTransportOnly());
        const withProxy = enable(first.kubo, { ...first.input, announce: [ANNOUNCE_V4], serveWss: true });
        expect(withProxy.kubo.Addresses.Swarm).toContain(localWsSwarmAddress(4002));
        expect(withProxy.kubo.Swarm.AddrFilters).not.toContain(LOOPBACK_ADDR_FILTER);
        expect(withProxy.kubo.AutoTLS.Enabled).toBe(true);

        const back = enable(withProxy.kubo, { ...withProxy.input, announce: [], serveWss: false });
        expect(bytes(back.kubo)).toBe(bytes(first.kubo));
    });
});

describe("computeKuboConfig when disabled", () => {
    it("changes nothing if reachability was never applied", () => {
        const input = serverProfileConfig();
        expect(bytes(computeKuboConfig(input, reachability(), false))).toBe(bytes(input));
    });

    it("keeps an identical entry the operator had before we enabled", () => {
        const original = serverProfileConfig();
        original.Addresses.Swarm.push(WEBTRANSPORT_SWARM_ADDRESSES[0]);
        (original.Addresses.AppendAnnounce as string[]).push(ANNOUNCE_V4);
        const enabled = enable(original, reachability());
        expect(bytes(disable(enabled.kubo, enabled.input).kubo)).toBe(bytes(original));
    });

    it("keeps what the operator added while enabled", () => {
        const enabled = enable(serverProfileConfig(), reachability());
        enabled.kubo.Addresses.Swarm.push("/ip4/0.0.0.0/tcp/9999");
        enabled.kubo.Addresses.AppendAnnounce.push("/dns4/operator.example/tcp/443/tls/ws");
        enabled.kubo.Swarm.AddrFilters.push("/ip4/192.0.2.0/ipcidr/24");
        const { kubo } = disable(enabled.kubo, enabled.input);
        // A listener for AutoTLS on the operator's new port appears on the next apply, not on disable.
        expect(kubo.Addresses.Swarm).toEqual([...DEFAULT_SWARM, "/ip4/0.0.0.0/tcp/9999"]);
        expect(kubo.Addresses.AppendAnnounce).toEqual(["/dns4/operator.example/tcp/443/tls/ws"]);
        expect(kubo.Swarm.AddrFilters).toEqual([...SERVER_ADDR_FILTERS, "/ip4/192.0.2.0/ipcidr/24"]);
    });

    it("keeps one copy of an entry the operator added while enabled, identical to ours", () => {
        const enabled = enable(serverProfileConfig(), reachability());
        enabled.kubo.Addresses.Swarm.push(WEBTRANSPORT_SWARM_ADDRESSES[0]);
        enabled.kubo.Addresses.AppendAnnounce.push(ANNOUNCE_V4);
        const { kubo } = disable(enabled.kubo, enabled.input);
        expect(kubo.Addresses.Swarm).toEqual([...DEFAULT_SWARM, WEBTRANSPORT_SWARM_ADDRESSES[0]]);
        expect(kubo.Addresses.AppendAnnounce).toEqual([ANNOUNCE_V4]);
    });

    it("keeps that copy through a repair too", () => {
        const enabled = enable(serverProfileConfig(), reachability());
        enabled.kubo.Addresses.AppendAnnounce.push(ANNOUNCE_V4);
        const repaired = enable(enabled.kubo, enabled.input);
        expect(repaired.kubo.Addresses.AppendAnnounce.filter((entry: string) => entry === ANNOUNCE_V4)).toHaveLength(1);
        expect(disable(repaired.kubo, repaired.input).kubo.Addresses.AppendAnnounce).toEqual([ANNOUNCE_V4]);
    });

    it("does not override an operator's AutoTLS flip", () => {
        const enabled = enable(serverProfileConfig(), reachability());
        enabled.kubo.AutoTLS.Enabled = false;
        expect(disable(enabled.kubo, enabled.input).kubo.AutoTLS.Enabled).toBe(false);
        const optedOut = enable({ ...serverProfileConfig(), AutoTLS: { Enabled: false } }, reachability({ autoTls: false }));
        optedOut.kubo.AutoTLS.Enabled = true;
        expect(disable(optedOut.kubo, optedOut.input).kubo.AutoTLS.Enabled).toBe(true);
    });

    it("clears the edit record", () => {
        const enabled = enable(serverProfileConfig(), reachability());
        expect(disable(enabled.kubo, enabled.input).input.kuboEdits).toBeUndefined();
    });
});

describe("disable/enable byte-for-byte round trip", () => {
    const fixtures: [string, () => any][] = [
        ["server profile", serverProfileConfig],
        ["empty config", () => ({})],
        ["AutoTLS off with /tcp listeners", () => ({ Addresses: { Swarm: [...DEFAULT_SWARM] }, AutoTLS: { Enabled: false } })],
        ["an AutoTLS listener of the operator's own", () => ({ Addresses: { Swarm: [...DEFAULT_SWARM, AUTOTLS_LISTENERS[0]] }, AutoTLS: { Enabled: true } })],
        ["no AutoTLS section", () => ({ Addresses: { Swarm: [...DEFAULT_SWARM] }, Swarm: { AddrFilters: null } })],
        ["AutoTLS section without Enabled", () => ({ AutoTLS: {}, Addresses: { Swarm: [] } })],
        ["AutoTLS explicitly off", () => ({ AutoTLS: { Enabled: false, ShortAddrs: true } })],
        ["null AutoTLS section", () => ({ AutoTLS: null, Addresses: { Swarm: [] } })],
        ["null Addresses section", () => ({ Addresses: null, AutoTLS: { Enabled: true } })],
        ["null AutoTLS.Enabled", () => ({ AutoTLS: { Enabled: null } })],
        ["null lists", () => ({ Addresses: { Swarm: null, AppendAnnounce: null }, Swarm: { AddrFilters: null } })],
        ["loopback filter first", () => ({ Swarm: { AddrFilters: [LOOPBACK_ADDR_FILTER, "/ip4/10.0.0.0/ipcidr/8"] } })],
        ["loopback filter last", () => ({ Swarm: { AddrFilters: ["/ip4/10.0.0.0/ipcidr/8", LOOPBACK_ADDR_FILTER] } })],
        ["loopback filter twice", () => ({ Swarm: { AddrFilters: [LOOPBACK_ADDR_FILTER, "/ip4/10.0.0.0/ipcidr/8", LOOPBACK_ADDR_FILTER] } })],
        ["only the loopback filter", () => ({ Swarm: { AddrFilters: [LOOPBACK_ADDR_FILTER] } })],
        ["no loopback filter", () => ({ Swarm: { AddrFilters: ["/ip4/10.0.0.0/ipcidr/8"] } })],
        ["operator already listens on udp/443", () => ({ Addresses: { Swarm: [...WEBTRANSPORT_SWARM_ADDRESSES, "/ip4/0.0.0.0/tcp/4001"] } })],
        ["operator already announces our address", () => ({ Addresses: { AppendAnnounce: [ANNOUNCE_V6, "/ip4/192.0.2.1/tcp/1"] } })],
        ["unusual key order", () => ({ AutoTLS: { Enabled: true }, Swarm: {}, Identity: {}, Addresses: { AppendAnnounce: [], API: "x", Swarm: [] } })]
    ];

    it.each(fixtures)("%s: disable(enable(x)) is x", (_name, fixture) => {
        const original = fixture();
        const enabled = enable(original, reachability());
        expect(bytes(disable(enabled.kubo, enabled.input).kubo)).toBe(bytes(original));
    });

    it.each(fixtures)("%s: disable(enable(x)) is x when the operator opted out of AutoTLS", (_name, fixture) => {
        const original = fixture();
        const enabled = enable(original, reachability({ autoTls: false }));
        expect(bytes(disable(enabled.kubo, enabled.input).kubo)).toBe(bytes(original));
    });

    it.each(fixtures)("%s: enable(disable(enable(x))) is enable(x)", (_name, fixture) => {
        const enabled = enable(fixture(), reachability());
        const disabled = disable(enabled.kubo, enabled.input);
        const reenabled = enable(disabled.kubo, disabled.input);
        expect(bytes(reenabled.kubo)).toBe(bytes(enabled.kubo));
        expect(reenabled.input.kuboEdits).toEqual(enabled.input.kuboEdits);
    });

    it.each(fixtures)("%s: a node that serves no WSS also round-trips", (_name, fixture) => {
        const original = fixture();
        const enabled = enable(original, reachability({ announce: [], serveWss: false }));
        expect(bytes(disable(enabled.kubo, enabled.input).kubo)).toBe(bytes(original));
    });

    it.each(fixtures)("%s: gaining WSS and then disabling round-trips", (_name, fixture) => {
        const original = fixture();
        const first = enable(original, reachability({ announce: [], serveWss: false }));
        const withWss = enable(first.kubo, { ...first.input, announce: [ANNOUNCE_V4], serveWss: true });
        expect(bytes(disable(withWss.kubo, withWss.input).kubo)).toBe(bytes(original));
    });

    it.each(fixtures)("%s: survives an IP change and a port move before disable", (_name, fixture) => {
        const original = fixture();
        const first = enable(original, reachability());
        const moved = enable(first.kubo, { ...first.input, announce: ["/ip4/203.0.113.99/tcp/443/tls/ws"], wsPort: 4003 });
        expect(bytes(disable(moved.kubo, moved.input).kubo)).toBe(bytes(original));
    });

    it.each(fixtures)("%s: stays exact when the record goes through config.json", (_name, fixture) => {
        const original = fixture();
        const enabled = enable(original, reachability());
        const reloaded = JSON.parse(JSON.stringify(enabled.input));
        expect(bytes(disable(JSON.parse(bytes(enabled.kubo)), reloaded).kubo)).toBe(bytes(original));
    });
});
