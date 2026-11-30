import { readFileSync, writeFileSync } from "fs";
import fs from "fs/promises";
import http from "http";
import type { AddressInfo } from "net";
import path from "path";
import { directory as randomDirectory } from "tempy";
import { describe, expect, it } from "vitest";
import { caddyfilePath, generateCaddyfile, LETS_ENCRYPT_DIRECTORY, LETS_ENCRYPT_STAGING_DIRECTORY } from "../../src/reachability/caddy.js";
import { ReachabilityRuntime } from "../../src/reachability/runtime.js";
import { caddyDataDir, isReachabilityDeclined, readReachabilityConfig, reachabilityDir, writeReachabilityConfig, writeReachabilityDeclined, type ReachabilityConfig } from "../../src/reachability/state.js";
import { bindDeniedGuidance, busyPortMessage, dnsMismatchMessage, existingServerGuidance, noWssStatement, proxiedAddressTestHint, reverseProxySnippet, tailscaleFunnelGuidance, testCommandHint, unreachableStatement, webTransportNotListeningGuidance } from "../../src/reachability/guidance.js";
import {
    assertAcmeDirectoryAllowed,
    applyKuboConfig,
    assertAnnounceShape,
    chooseAcmeDirectory,
    deriveMode,
    discoverPublicIps,
    domainAnnounceAddress,
    domainPointsHere,
    existingLoopbackWsPort,
    NeedsAnswerError,
    runReachabilitySetup,
    SetupRefusedError,
    type SetupDependencies,
    type SetupOptions
} from "../../src/reachability/setup.js";

describe("ACME directory", () => {
    it("is production by default and staging on request", () => {
        expect(chooseAcmeDirectory({ staging: false })).toBe(LETS_ENCRYPT_DIRECTORY);
        expect(chooseAcmeDirectory({ staging: true })).toBe(LETS_ENCRYPT_STAGING_DIRECTORY);
    });

    it("refuses production Let's Encrypt from CI", () => {
        expect(() => assertAcmeDirectoryAllowed(LETS_ENCRYPT_DIRECTORY, true)).toThrow(/from CI/);
    });

    it("allows staging and Pebble from CI, and production elsewhere", () => {
        expect(() => assertAcmeDirectoryAllowed(LETS_ENCRYPT_STAGING_DIRECTORY, true)).not.toThrow();
        expect(() => assertAcmeDirectoryAllowed("https://127.0.0.1:1/dir", true)).not.toThrow();
        expect(() => assertAcmeDirectoryAllowed(LETS_ENCRYPT_DIRECTORY, false)).not.toThrow();
    });
});

it.each([
    [{ ip: true, domain: true, proxy: false }, "ip+domain"],
    [{ ip: true, domain: false, proxy: true }, "ip+reverse-proxy"],
    [{ ip: false, domain: true, proxy: true }, "domain+reverse-proxy"],
    [{ ip: true, domain: true, proxy: true }, "ip+domain+reverse-proxy"],
    [{ ip: true, domain: false, proxy: false }, "ip"],
    [{ ip: false, domain: true, proxy: false }, "domain"],
    [{ ip: false, domain: false, proxy: true }, "reverse-proxy"],
    [{ ip: false, domain: false, proxy: false }, "webtransport-only"],
    [{ ip: false, domain: false, proxy: false, autoTls: true }, "autotls"],
    [{ ip: true, domain: false, proxy: false, autoTls: true }, "ip+autotls"],
    [{ ip: true, domain: true, proxy: true, autoTls: true }, "ip+domain+reverse-proxy+autotls"]
] as const)("deriveMode(%j) is %s", (parts, mode) => expect(deriveMode(parts)).toBe(mode));

describe("per-OS guidance", () => {
    it("never suggests sudo inside a container", () => {
        const text = bindDeniedGuidance({ inContainer: true, caddyPath: "/x/caddy", platform: "linux" });
        expect(text).toContain("NET_BIND_SERVICE");
        expect(text).not.toContain("sudo");
    });

    it("offers setcap and the sysctl on a Linux host", () => {
        const text = bindDeniedGuidance({ inContainer: false, caddyPath: "/x/caddy", platform: "linux" });
        expect(text).toContain('setcap cap_net_bind_service=+ep "/x/caddy"');
        expect(text).toContain("net.ipv4.ip_unprivileged_port_start");
    });

    it("tells a Linux operator that kubo needs the permission too", () => {
        const text = webTransportNotListeningGuidance({ inContainer: false, kuboPath: "/x/ipfs", platform: "linux" });
        expect(text).toContain('setcap cap_net_bind_service=+ep "/x/ipfs"');
        expect(text).toContain("net.ipv4.ip_unprivileged_port_start");
    });

    it("prints a test command with the right URL for each address family and port", () => {
        expect(testCommandHint("93.184.216.34", 443)).toContain("https://93.184.216.34/");
        expect(testCommandHint("2606:4700::1", 443)).toContain("https://[2606:4700::1]/");
        expect(testCommandHint("127.0.0.1", 8443)).toContain("https://127.0.0.1:8443/");
    });

    it("names HTTP.sys holding 443", () => expect(busyPortMessage("iis")).toContain("HTTP.sys"));

    it("states what would change an unreachable node", () => {
        expect(unreachableStatement("behind CGNAT")).toMatch(/Neither WSS nor WebTransport.*behind CGNAT/);
    });
});

describe("discoverPublicIps", () => {
    const options = { kuboRpcUrl: new URL("http://127.0.0.1:1/api/v0"), dataPath: "", kuboRepoPath: "", staging: false, nonInteractive: true } as SetupOptions;
    const deps = (overrides: Partial<SetupDependencies>) =>
        ({ log: () => {}, warn: () => {}, publicIpsFromInterfaces: () => [], lanIpv4: () => "192.168.1.5", discoverRouter: async () => undefined, ...overrides }) as SetupDependencies;
    const router = (externalIp: string, refused: string[] = []) => ({
        externalIp: async () => externalIp,
        mapPorts: async () => ({ mapped: ["TCP 443"], refused }),
        release: async () => {}
    });

    it("skips the router when an interface already holds a public IPv4", async () => {
        let asked = false;
        const result = await discoverPublicIps(options, deps({ publicIpsFromInterfaces: () => ["93.184.216.34"], discoverRouter: async () => ((asked = true), undefined) }));
        expect(result.publicIps).toEqual(["93.184.216.34"]);
        expect(asked).toBe(false);
    });

    it("uses the router's external IP behind NAT", async () => {
        const result = await discoverPublicIps(options, deps({ discoverRouter: async () => router("93.184.216.34") }));
        expect(result.publicIps).toEqual(["93.184.216.34"]);
    });

    it("recognises CGNAT and does not treat it as public", async () => {
        const result = await discoverPublicIps(options, deps({ discoverRouter: async () => router("100.64.1.1") }));
        expect(result).toMatchObject({ publicIps: [], sawCgnat: true });
    });

    it("reports ports the router refused", async () => {
        const result = await discoverPublicIps(options, deps({ discoverRouter: async () => router("93.184.216.34", ["TCP 80"]) }));
        expect(result.refused).toEqual(["TCP 80"]);
    });

    it("still checks the router for IPv4 on an IPv6-only interface", async () => {
        const result = await discoverPublicIps(options, deps({ publicIpsFromInterfaces: () => ["2606:4700::1"], discoverRouter: async () => router("93.184.216.34") }));
        expect(result.publicIps.sort()).toEqual(["2606:4700::1", "93.184.216.34"]);
    });

    it("finds nothing with no public IP and no router", async () => {
        expect((await discoverPublicIps(options, deps({}))).publicIps).toEqual([]);
    });
});

describe("Path B checks", () => {
    it("matches a domain on any of its records", () => {
        expect(domainPointsHere({ v4: ["93.184.216.34"], v6: [] }, ["93.184.216.34"])).toBe(true);
        expect(domainPointsHere({ v4: ["1.1.1.1"], v6: ["2606:4700:0:0::1"] }, ["2606:4700::1"])).toBe(true);
    });

    it("does not match another address or an empty result", () => {
        expect(domainPointsHere({ v4: ["1.1.1.1"], v6: [] }, ["93.184.216.34"])).toBe(false);
        expect(domainPointsHere({ v4: [], v6: [] }, ["93.184.216.34"])).toBe(false);
    });

    it("shows both sides of a mismatch and names --force", () => {
        const message = dnsMismatchMessage("node.example", ["1.1.1.1"], ["93.184.216.34"]);
        expect(message).toContain("1.1.1.1");
        expect(message).toContain("93.184.216.34");
        expect(message).toContain("--force");
    });

    it("announces dns4 unless the name has only AAAA records", () => {
        expect(domainAnnounceAddress("node.example", 443, { v4: ["1.1.1.1"], v6: ["2606:4700::1"] })).toBe("/dns4/node.example/tcp/443/tls/ws");
        expect(domainAnnounceAddress("node.example", 443, { v4: [], v6: ["2606:4700::1"] })).toBe("/dns6/node.example/tcp/443/tls/ws");
        expect(domainAnnounceAddress("node.example", 443, { v4: [], v6: [] })).toBe("/dns4/node.example/tcp/443/tls/ws");
    });

    it.each(["/dns4/node.example/tcp/443/tls/ws", "/ip4/93.184.216.34/tcp/443/wss"])("accepts %s for --announce", (address) => {
        expect(() => assertAnnounceShape(address)).not.toThrow();
    });

    it.each(["/ip4/93.184.216.34/tcp/4001", "/dns4/node.example/tcp/80/ws", "/ip4/93.184.216.34/udp/443/quic-v1/webtransport"])("rejects %s for --announce", (address) => {
        expect(() => assertAnnounceShape(address)).toThrow(/--announce/);
    });
});

describe("reverseProxySnippet", () => {
    it.each([
        ["nginx", "proxy_pass http://127.0.0.1:4002;"],
        ["apache", "ws://127.0.0.1:4002/"],
        ["caddy", "reverse_proxy 127.0.0.1:4002"]
    ] as const)("%s forwards to kubo's loopback ws port", (holder, expected) => {
        const snippet = reverseProxySnippet(holder, "node.example", 4002);
        expect(snippet).toContain(expected);
        expect(snippet).toContain("node.example");
        expect(snippet).toContain("--announce /dns4/node.example/tcp/443/tls/ws");
    });

    it("gives nginx as the example for an unknown server", () => {
        expect(reverseProxySnippet(undefined, "node.example", 4002)).toContain("For example, in nginx");
    });

    it("carries the upgrade headers nginx does not forward by default", () => {
        expect(reverseProxySnippet("nginx", "node.example", 4002)).toContain("proxy_set_header Upgrade $http_upgrade");
    });
});

describe("existingServerGuidance", () => {
    it("gives an existing Caddy a site block for the IP, with the shortlived profile", () => {
        const text = existingServerGuidance("caddy", "93.184.216.34", 4002);
        expect(text).toContain("https://93.184.216.34 {");
        expect(text).toContain("profile shortlived");
        expect(text).toContain("reverse_proxy 127.0.0.1:4002");
        expect(text).toContain("--announce /ip4/93.184.216.34/tcp/443/tls/ws");
    });

    it("warns that the operator's Caddy must stay off UDP 443", () => {
        expect(existingServerGuidance("caddy", "93.184.216.34", 4002)).toContain("protocols h1 h2");
    });

    it("brackets IPv6, in both the site and the multiaddr form", () => {
        const text = existingServerGuidance("caddy", "2606:4700::1", 4002);
        expect(text).toContain("https://[2606:4700::1] {");
        expect(text).toContain("--announce /ip6/2606:4700::1/tcp/443/tls/ws");
    });

    it("gives both routes when the server could not be identified", () => {
        const text = existingServerGuidance(undefined, "93.184.216.34", 4002);
        expect(text).toContain("profile shortlived");
        expect(text).toContain("--domain");
    });

    it.each(["nginx", "apache", "other"] as const)("sends %s to --domain, which cannot get an IP certificate alone", (holder) => {
        const text = existingServerGuidance(holder, "93.184.216.34", 4002);
        expect(text).toContain("--domain");
        expect(text).not.toContain("profile shortlived");
    });

    it("never tells the operator we will change their server", () => {
        expect(existingServerGuidance("caddy", "93.184.216.34", 4002)).toContain("will not change");
    });
});

it("noWssStatement says WebTransport is configured, not that nothing can reach this machine", () => {
    const text = noWssStatement("TCP 443 is in use");
    expect(text).toContain("TCP 443 is in use");
    expect(text).toContain("WebTransport");
    // older browser clients dial WSS only, so the message names the pkc-js version that dials WebTransport
    expect(text).toContain("pkc-js 0.0.139 or later");
    expect(text).not.toContain("Neither");
});

describe("existingLoopbackWsPort", () => {
    it("reuses a loopback ws listener already in the kubo config", () => {
        expect(existingLoopbackWsPort({ Addresses: { Swarm: ["/ip4/0.0.0.0/tcp/4001", "/ip4/127.0.0.1/tcp/4002/ws"] } })).toBe(4002);
    });

    it.each([
        ["no config", undefined],
        ["no listener", { Addresses: { Swarm: ["/ip4/0.0.0.0/tcp/4001"] } }],
        ["a public ws listener", { Addresses: { Swarm: ["/ip4/0.0.0.0/tcp/4002/ws"] } }],
        ["a secure one", { Addresses: { Swarm: ["/ip4/127.0.0.1/tcp/4002/tls/ws"] } }]
    ])("finds nothing with %s", (_label, config) => {
        expect(existingLoopbackWsPort(config)).toBeUndefined();
    });
});

describe("a setup run that cannot issue any certificate", () => {
    const HELD_IP = "93.184.216.34";
    const NEW_IP = "93.184.216.35";
    const HELD_ADDRESS = `/ip4/${HELD_IP}/tcp/443/tls/ws`;
    const CADDYFILE = `{\n}\n\nhttps://${HELD_IP} {\n}\n`;
    const servingNode = (overrides: Partial<ReachabilityConfig> = {}): ReachabilityConfig => ({
        version: 1,
        enabled: true,
        mode: "ip",
        wsPort: 4002,
        announce: [HELD_ADDRESS],
        publicIps: [HELD_IP],
        staging: false,
        acmeDirectory: LETS_ENCRYPT_DIRECTORY,
        caddyAdminPort: 2019,
        ...overrides
    });

    const prepare = async (previous?: ReachabilityConfig) => {
        const dataPath = randomDirectory();
        const kuboRepoPath = path.join(dataPath, "repo");
        await fs.mkdir(kuboRepoPath, { recursive: true });
        await fs.mkdir(reachabilityDir(dataPath), { recursive: true });
        await fs.writeFile(path.join(kuboRepoPath, "config"), JSON.stringify({ Addresses: { Swarm: [], AppendAnnounce: [] }, Swarm: {} }));
        if (previous) {
            await applyKuboConfig(previous, { dataPath, kuboRepoPath }, previous.enabled);
            await fs.writeFile(caddyfilePath(dataPath), CADDYFILE);
        }
        const warnings: string[] = [];
        const logs: string[] = [];
        const dialed: string[] = [];
        const options = (overrides: Partial<SetupOptions> = {}): SetupOptions => ({
            dataPath,
            kuboRepoPath,
            kuboRpcUrl: new URL("http://127.0.0.1:1/api/v0"),
            staging: false,
            nonInteractive: true,
            overrides: { publicIps: [NEW_IP] },
            ...overrides
        });
        const deps: SetupDependencies = {
            log: (message) => logs.push(message),
            warn: (message) => warnings.push(message),
            platform: process.platform,
            inContainer: false,
            isCi: false,
            kuboBinaryPath: "",
            discoverRouter: async () => undefined,
            probePort: async () => "free",
            findHolder: async () => undefined,
            publicIpsFromInterfaces: () => [],
            lanIpv4: () => undefined,
            // A Caddy that cannot run, which is a real failure on every OS.
            ensureCaddy: async () => path.join(dataPath, "no-such-caddy"),
            resolveDomain: async () => ({ v4: [], v6: [] }),
            dial: async (address) => (dialed.push(address), { peerId: "peer" }),
            // No AutoTLS address ever comes from a fake kubo, so tests that want the wait set it.
            autoTlsWaitMs: 0
        };
        const snapshot = async () => ({
            config: await readReachabilityConfig(dataPath),
            caddyfile: await fs.readFile(caddyfilePath(dataPath), "utf-8"),
            kubo: await fs.readFile(path.join(kuboRepoPath, "config"), "utf-8")
        });
        return { options, deps, warnings, logs, dialed, snapshot };
    };

    const kuboRpc = async () => {
        // Stops answering for a moment after a shutdown request, as a kubo being restarted does, so setup does not wait for it.
        let downUntil = 0;
        const server = http.createServer((request, response) => {
            if (request.url?.includes("/shutdown")) downUntil = Date.now() + 300;
            else if (Date.now() < downUntil) return void response.writeHead(503).end();
            response.end(JSON.stringify({ ID: "peer", Addresses: [], Strings: [] }));
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        return { url: new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v0`), close: () => new Promise((resolve) => server.close(resolve)) };
    };

    it("leaves a node serving WSS as it was when its address moved", async () => {
        const { options, deps, warnings, snapshot } = await prepare(servingNode());
        const before = await snapshot();
        const result = await runReachabilitySetup(options(), deps);
        expect(await snapshot()).toEqual(before);
        expect(result).toMatchObject({ publicIps: [HELD_IP], announce: [HELD_ADDRESS] });
        expect(warnings.some((warning) => warning.includes("No certificate could be issued") && warning.includes(HELD_ADDRESS))).toBe(true);
    });

    it("stays on the old CA when moving to another one fails", async () => {
        const { options, deps, snapshot } = await prepare(servingNode({ acmeDirectory: LETS_ENCRYPT_STAGING_DIRECTORY, staging: true }));
        const before = await snapshot();
        await runReachabilitySetup(options({ overrides: { publicIps: [HELD_IP] } }), deps);
        expect(await snapshot()).toEqual(before);
    });

    it("refuses --announce rather than dropping the addresses it holds, and changes nothing", async () => {
        const server = http.createServer((_request, response) => response.end(JSON.stringify({ ID: "peer", Addresses: [] })));
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        try {
            const { options, deps, dialed, snapshot } = await prepare(servingNode());
            const before = await snapshot();
            const kuboRpcUrl = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v0`);
            await expect(runReachabilitySetup(options({ kuboRpcUrl, announce: "/dns4/proxy.example/tcp/443/tls/ws" }), deps)).rejects.toBeInstanceOf(SetupRefusedError);
            expect(dialed).toEqual([]);
            expect(await snapshot()).toEqual(before);
        } finally {
            await new Promise((resolve) => server.close(resolve));
        }
    });

    describe("because discovery found no public address", () => {
        const NOTHING_FOUND = { overrides: { publicIps: [] } };

        // A router not answering says nothing about the address, and with no stored IPs the daemon would stop
        // looking at IPs, so this would otherwise end WSS until someone reran setup.
        it("leaves a node serving WSS as it was", async () => {
            const { options, deps, warnings, snapshot } = await prepare(servingNode());
            const before = await snapshot();
            const result = await runReachabilitySetup(options(NOTHING_FOUND), deps);
            expect(await snapshot()).toEqual(before);
            expect(result).toMatchObject({ publicIps: [HELD_IP], announce: [HELD_ADDRESS] });
            expect(warnings.some((warning) => warning.includes("No public address") && warning.includes(HELD_ADDRESS))).toBe(true);
        });

        it("clears a decline recorded before setup, so the node counts as decided by its config (#225)", async () => {
            const { options, deps } = await prepare();
            await writeReachabilityDeclined(options().dataPath);
            await runReachabilitySetup(options(NOTHING_FOUND), deps);
            expect(await readReachabilityConfig(options().dataPath)).toBeDefined();
            expect(await isReachabilityDeclined(options().dataPath)).toBe(false);
        });

        it("does not read a domain-only node's name as stale, with nothing to compare it to", async () => {
            const domainAddress = "/dns4/node.example/tcp/443/tls/ws";
            const { options, deps, snapshot } = await prepare(servingNode({ mode: "domain", publicIps: [], announce: [domainAddress], domain: "node.example" }));
            const before = await snapshot();
            await runReachabilitySetup(options(NOTHING_FOUND), { ...deps, resolveDomain: async () => ({ v4: [HELD_IP], v6: [] }) });
            expect(await snapshot()).toEqual(before);
        });

        it("refuses --announce rather than dropping the addresses it holds, and changes nothing", async () => {
            const server = http.createServer((_request, response) => response.end(JSON.stringify({ ID: "peer", Addresses: [] })));
            await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
            try {
                const { options, deps, dialed, snapshot } = await prepare(servingNode());
                const before = await snapshot();
                const kuboRpcUrl = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v0`);
                await expect(runReachabilitySetup(options({ ...NOTHING_FOUND, kuboRpcUrl, announce: "/dns4/proxy.example/tcp/443/tls/ws" }), deps)).rejects.toBeInstanceOf(SetupRefusedError);
                expect(dialed).toEqual([]);
                expect(await snapshot()).toEqual(before);
            } finally {
                await new Promise((resolve) => server.close(resolve));
            }
        });

        it("keeps a proxy-only node's addresses, which never depended on discovery", async () => {
            const proxied = "/dns4/proxy.example/tcp/443/tls/ws";
            const { options, deps } = await prepare(servingNode({ mode: "reverse-proxy", publicIps: [], announce: [proxied], externalAnnounce: [proxied] }));
            expect(await runReachabilitySetup(options(NOTHING_FOUND), deps)).toMatchObject({ mode: "reverse-proxy", announce: [proxied] });
        });

        it("still records the attempt on a first run", async () => {
            const { options, deps } = await prepare();
            expect(await runReachabilitySetup(options(NOTHING_FOUND), deps)).toMatchObject({ enabled: true, serveWss: false, publicIps: [], announce: [] });
        });

        it("still replaces a disabled node", async () => {
            const { options, deps } = await prepare(servingNode({ enabled: false }));
            expect(await runReachabilitySetup(options(NOTHING_FOUND), deps)).toMatchObject({ enabled: true, publicIps: [], announce: [] });
        });
    });

    // #226: only a node the internet cannot reach on TCP 443 is pointed at Tailscale Funnel.
    describe("Tailscale Funnel guidance (#226)", () => {
        const FUNNEL = "tailscale funnel --bg 4002";

        it("is printed with the node's ws port when no public address was found", async () => {
            const { options, deps, logs } = await prepare();
            await runReachabilitySetup(options({ overrides: { publicIps: [], wsPort: 4002 } }), deps);
            expect(logs.join("\n")).toContain(FUNNEL);
        });

        it("is printed when a public address was found but no certificate could be issued", async () => {
            const { options, deps, logs, warnings } = await prepare();
            await runReachabilitySetup(options({ overrides: { publicIps: [NEW_IP], wsPort: 4002 } }), deps);
            expect(warnings.join("\n")).toContain("Browsers cannot reach this node over WSS yet");
            expect(logs.join("\n")).toContain(FUNNEL);
        });

        it("is not printed when another program holds TCP 443 on a reachable node", async () => {
            const { options, deps, logs } = await prepare();
            await runReachabilitySetup(options({ overrides: { publicIps: [NEW_IP], wsPort: 4002 } }), { ...deps, probePort: async () => "busy", confirm: async () => false }).catch(() => {});
            expect(logs.join("\n")).not.toContain("tailscale");
        });

        it("is not printed when another program holds TCP 443 and a domain waits for its reverse proxy", async () => {
            const { options, deps, logs } = await prepare();
            const resolveDomain = async () => ({ v4: [NEW_IP], v6: [] });
            await runReachabilitySetup(options({ domain: "node.example", overrides: { publicIps: [NEW_IP], wsPort: 4002 } }), { ...deps, resolveDomain, probePort: async () => "busy", confirm: async () => false }).catch(() => {});
            expect(logs.join("\n")).toContain("node.example");
            expect(logs.join("\n")).not.toContain("tailscale");
        });

        it("is not printed once a WSS address is announced, which gets a test command for another network instead", async () => {
            const rpc = await kuboRpc();
            try {
                const { options, deps, logs, dialed } = await prepare();
                const address = "/dns4/node.tailnet.ts.net/tcp/443/tls/ws";
                const result = await runReachabilitySetup(options({ kuboRpcUrl: rpc.url, announce: address, overrides: { publicIps: [], wsPort: 4002 } }), deps);
                expect(dialed).toEqual([`${address}/p2p/peer`]);
                expect(result.announce).toEqual([address]);
                expect(logs.join("\n")).not.toContain("tailscale funnel");
                expect(logs.join("\n")).toContain("does not prove other networks can connect");
                expect(logs.join("\n")).toContain("https://node.tailnet.ts.net/");
            } finally {
                await rpc.close();
            }
        });

        // Issue #282: a handshake that passes but needs most of a browser's 6 seconds is worth knowing about at setup.
        it("says how long the handshake took, and warns when it was slow", async () => {
            const rpc = await kuboRpc();
            try {
                const address = "/dns4/node.tailnet.ts.net/tcp/443/tls/ws";
                const run = async (handshakeMs: number) => {
                    const { options, deps, logs, warnings } = await prepare();
                    const result = await runReachabilitySetup(options({ kuboRpcUrl: rpc.url, announce: address, overrides: { publicIps: [], wsPort: 4002 } }), { ...deps, dial: async () => ({ peerId: "peer", handshakeMs }) });
                    return { result, logs: logs.join("\n"), warnings: warnings.join("\n") };
                };
                const fast = await run(640);
                expect(fast.logs).toContain(`Verified ${address} with a libp2p handshake that took 0.6 s.`);
                expect(fast.warnings).not.toContain("took");
                const slow = await run(4_230);
                expect(slow.result.announce).toEqual([address]);
                expect(slow.warnings).toContain("took 4.2 s");
                expect(slow.warnings).toContain("6 s");
            } finally {
                await rpc.close();
            }
        });

        // Issue #281: the handshake goes where public DNS says. When no public resolver answered, it went where this
        // machine's resolver says, which with MagicDNS is the machine itself, so the result deserves a caveat.
        it("warns when the name could only be resolved by this machine's own resolver", async () => {
            const rpc = await kuboRpc();
            try {
                const address = "/dns4/node.tailnet.ts.net/tcp/443/tls/ws";
                const run = async (source: "public" | "system") => {
                    const { options, deps, warnings } = await prepare();
                    const dial = async () => ({ peerId: "peer", handshakeMs: 640, dns: { name: "node.tailnet.ts.net", source, ips: ["93.184.216.40"] } });
                    await runReachabilitySetup(options({ kuboRpcUrl: rpc.url, announce: address, overrides: { publicIps: [], wsPort: 4002 } }), { ...deps, dial });
                    return warnings.join("\n");
                };
                expect(await run("public")).not.toContain("public DNS");
                const warned = await run("system");
                expect(warned).toContain("No public DNS resolver could be reached");
                expect(warned).toContain("node.tailnet.ts.net");
            } finally {
                await rpc.close();
            }
        });

        it("dials a just-enabled proxy again before refusing it, and refuses one that never answers", async () => {
            const rpc = await kuboRpc();
            try {
                const address = "/dns4/node.tailnet.ts.net/tcp/443/tls/ws";
                const run = async (failures: number) => {
                    const { options, deps, logs } = await prepare();
                    let dials = 0;
                    const dial = async () => {
                        if (++dials <= failures) throw new Error("Received network error or non-101 status code.");
                        return { peerId: "peer" };
                    };
                    const result = await runReachabilitySetup(options({ kuboRpcUrl: rpc.url, announce: address, overrides: { publicIps: [], wsPort: 4002 } }), { ...deps, dial, announceRetryMs: 1 }).catch((error) => error);
                    return { result, dials, logs };
                };
                const recovered = await run(2);
                expect(recovered.result.announce).toEqual([address]);
                expect(recovered.logs.join("\n")).toContain("attempt 3 of 3");
                const never = await run(99);
                expect(never.result).toBeInstanceOf(SetupRefusedError);
                expect(never.dials).toBe(3);
            } finally {
                await rpc.close();
            }
        });

        it("presents Funnel as one option, has the rename step before the funnel command, and never mentions sudo", () => {
            const text = tailscaleFunnelGuidance(4002);
            expect(text).toMatch(/One tested way/);
            expect(text.indexOf("Rename this machine")).toBeLessThan(text.indexOf("tailscale funnel"));
            expect(text).not.toContain("sudo");
            expect(text).toContain("docs/tailscale-funnel.md");
        });

        it("points a container at the compose sidecar instead of installing Tailscale in it", async () => {
            const { options, deps, logs } = await prepare();
            await runReachabilitySetup(options({ overrides: { publicIps: [], wsPort: 4002 } }), { ...deps, inContainer: true });
            const text = logs.join("\n");
            expect(text).toContain("docker-compose.example.yml");
            expect(text).toContain("127.0.0.1:4002");
            expect(text).not.toContain("tailscale funnel --bg");
        });

        it("builds the outside test from any proxied address, and none from one without a host and port", () => {
            expect(proxiedAddressTestHint("/ip4/93.184.216.34/tcp/8443/tls/ws")).toContain("https://93.184.216.34:8443/");
            expect(proxiedAddressTestHint("/dnsaddr/node.example/tls/ws")).toBeUndefined();
        });
    });

    // #260: our own Caddy not being allowed to bind TCP 443 must not stop an address something else serves, and
    // must not hide the way to get one.
    describe.skipIf(process.platform === "win32")("when Caddy may not bind TCP 443 (#260)", () => {
        const FUNNEL = "tailscale funnel --bg 4002";
        const ADDRESS = "/dns4/node.tailnet.ts.net/tcp/443/tls/ws";
        const WITH_PUBLIC_IP = { overrides: { publicIps: [NEW_IP], wsPort: 4002 } };
        // Exits as Caddy does without the permission, and leaves a file behind when it was started at all.
        const deniedCaddy = async (dataPath: string) => {
            const binary = path.join(dataPath, "caddy-denied");
            await fs.writeFile(binary, `#!/bin/sh\ntouch "$0.started"\necho "Error: loading initial config: listen tcp :443: bind: permission denied" >&2\nexit 1\n`, { mode: 0o755 });
            return { binary, started: () => fs.access(`${binary}.started`).then(() => true, () => false) };
        };
        const prepareDenied = async (previous?: ReachabilityConfig) => {
            const prepared = await prepare(previous);
            const caddy = await deniedCaddy(prepared.options().dataPath);
            let caddyRequested = false;
            const questions: string[] = [];
            const deps: SetupDependencies = { ...prepared.deps, platform: "linux", ensureCaddy: async () => ((caddyRequested = true), caddy.binary) };
            const answering = (answer: boolean): Partial<SetupDependencies> => ({
                confirm: async (question) => (questions.push(question), answer),
                runSudoSetcap: async () => false
            });
            return { ...prepared, deps, caddy, questions, answering, caddyRequested: () => caddyRequested };
        };

        it("announces an --announce address without touching Caddy on a node that serves nothing itself", async () => {
            const rpc = await kuboRpc();
            try {
                const { options, deps, logs, dialed, caddy, caddyRequested, questions, answering } = await prepareDenied();
                const result = await runReachabilitySetup(options({ ...WITH_PUBLIC_IP, kuboRpcUrl: rpc.url, announce: ADDRESS }), { ...deps, ...answering(false) });
                expect(dialed).toEqual([`${ADDRESS}/p2p/peer`]);
                expect(result).toMatchObject({ mode: "reverse-proxy", announce: [ADDRESS], externalAnnounce: [ADDRESS], publicIps: [], wsPort: 4002 });
                expect(caddyRequested()).toBe(false);
                expect(await caddy.started()).toBe(false);
                expect(questions).toEqual([]);
                expect(logs.join("\n")).not.toContain("Let's Encrypt");
                expect(logs.some((line) => line.includes(NEW_IP) && line.includes("bitsocial reachability setup"))).toBe(true);
            } finally {
                await rpc.close();
            }
        });

        it("leaves out the requirement lines about a certificate it is not going to ask for", async () => {
            const rpc = await kuboRpc();
            try {
                const { options, deps, warnings } = await prepareDenied();
                const checkRequirements = async () => [
                    { id: "tcp-443", status: "fail" as const, detail: "Caddy has no permission to bind TCP 443" },
                    { id: "tcp-80", status: "warn" as const, detail: "Caddy has no permission to bind TCP 80" },
                    { id: "firewall", status: "warn" as const, detail: "ufw is active and does not appear to allow TCP 443" },
                    { id: "udp-443", status: "fail" as const, detail: "kubo has no permission to bind UDP 443" }
                ];
                await runReachabilitySetup(options({ ...WITH_PUBLIC_IP, kuboRpcUrl: rpc.url, announce: ADDRESS }), { ...deps, checkRequirements });
                expect(warnings.join("\n")).toContain("UDP 443");
                expect(warnings.join("\n")).not.toContain("TCP 443");
                expect(warnings.join("\n")).not.toContain("TCP 80");

                const plain = await prepareDenied();
                await runReachabilitySetup(plain.options(WITH_PUBLIC_IP), { ...plain.deps, checkRequirements }).catch(() => {});
                expect(plain.warnings.join("\n")).toContain("Caddy has no permission to bind TCP 80");
            } finally {
                await rpc.close();
            }
        });

        it("keeps a firewall line that is about UDP 443, which WebTransport needs", async () => {
            const rpc = await kuboRpc();
            try {
                const { options, deps, warnings } = await prepareDenied();
                const checkRequirements = async () => [{ id: "firewall", status: "warn" as const, detail: "ufw is active and does not appear to allow TCP 443 or UDP 443" }];
                await runReachabilitySetup(options({ ...WITH_PUBLIC_IP, kuboRpcUrl: rpc.url, announce: ADDRESS }), { ...deps, checkRequirements });
                expect(warnings.join("\n")).toContain("UDP 443");
            } finally {
                await rpc.close();
            }
        });

        it("with --domain still tries for the certificate, and goes on to the handshake without asking for sudo", async () => {
            const rpc = await kuboRpc();
            try {
                const { options, deps, warnings, dialed, caddy, questions, answering } = await prepareDenied();
                const resolveDomain = async () => ({ v4: [NEW_IP], v6: [] });
                const result = await runReachabilitySetup(options({ ...WITH_PUBLIC_IP, kuboRpcUrl: rpc.url, domain: "node.example", announce: ADDRESS }), { ...deps, ...answering(true), resolveDomain });
                expect(await caddy.started()).toBe(true);
                expect(questions).toEqual([]);
                expect(dialed).toEqual([`${ADDRESS}/p2p/peer`]);
                expect(result).toMatchObject({ mode: "reverse-proxy", announce: [ADDRESS] });
                expect(warnings.join("\n")).toContain("setcap");
            } finally {
                await rpc.close();
            }
        });

        it("plain setup that cannot ask: records the ws port, prints the bind fix before the Funnel steps, and still needs an answer", async () => {
            const { options, deps, logs, warnings, snapshot } = await prepareDenied();
            const output: string[] = [];
            const error = await runReachabilitySetup(options(WITH_PUBLIC_IP), { ...deps, log: (message) => (logs.push(message), output.push(message)), warn: (message) => (warnings.push(message), output.push(message)) }).catch((caught) => caught);
            expect(error).toBeInstanceOf(NeedsAnswerError);
            expect((await snapshot()).config).toMatchObject({ enabled: true, serveWss: false, wsPort: 4002, announce: [], publicIps: [] });
            const text = output.join("\n");
            expect(text).toContain("Browsers cannot reach this node over WSS yet");
            expect(text).toContain("setcap");
            expect(text).toContain(FUNNEL);
            expect(text.indexOf("setcap")).toBeLessThan(text.indexOf(FUNNEL));
        });

        it("plain setup after the operator says no to sudo: the same output, and nothing left to answer", async () => {
            const { options, deps, logs, warnings, questions, answering } = await prepareDenied();
            const result = await runReachabilitySetup(options(WITH_PUBLIC_IP), { ...deps, ...answering(false) });
            expect(questions).toHaveLength(1);
            expect(result).toMatchObject({ enabled: true, serveWss: false, wsPort: 4002, announce: [] });
            expect(warnings.join("\n")).toContain("setcap");
            expect(logs.join("\n")).toContain(FUNNEL);
        });

        // #227: kubo's own AutoTLS address is a WSS address too, and needs no TCP 443.
        describe("with a working AutoTLS address (#227)", () => {
            const AUTOTLS = "/dns4/93-184-216-35.k51qzi5uqu5dtestpeer.libp2p.direct/tcp/4001/tls/ws";
            const announcing = (addresses: string[] = [`${AUTOTLS}/p2p/peer`]): Partial<SetupDependencies> => ({ kuboIdentity: async () => ({ peerId: "peer", addresses }) });
            // Announces the address only from the second time kubo is asked, so setup finds it during its wait and has a config to write.
            const lateAutoTls = () => {
                let asked = 0;
                return async () => ({ peerId: "peer", addresses: ++asked > 1 ? [`${AUTOTLS}/p2p/peer`] : [] });
            };

            it("plain setup that cannot ask: counts as done, says the IP address is optional, and needs no answer", async () => {
                const { options, deps, logs, warnings, dialed, snapshot } = await prepareDenied();
                const result = await runReachabilitySetup(options(WITH_PUBLIC_IP), { ...deps, ...announcing() });
                expect(result).toMatchObject({ enabled: true, mode: "autotls", announce: [], autoTlsAnnounce: [AUTOTLS] });
                expect((await snapshot()).config).toMatchObject({ mode: "autotls", autoTlsAnnounce: [AUTOTLS] });
                expect(dialed).toEqual([`${AUTOTLS}/p2p/peer`]);
                const text = logs.join("\n");
                expect(text).toContain(`Verified the AutoTLS address ${AUTOTLS}`);
                expect(text).toContain("AutoTLS is working");
                expect(text).toContain("optional and only adds redundancy");
                expect(text).toContain("setcap");
                expect(text).not.toContain(FUNNEL);
                expect(warnings.join("\n")).not.toContain("Browsers cannot reach this node over WSS yet");
            });

            // Review on #294: with a forge of the operator's own, setup still named libp2p.direct as what AutoTLS depends on.
            it("names the forge kubo is configured with, in the question and in the closing advice", async () => {
                const { options, deps, logs, questions, answering } = await prepareDenied();
                const repoConfig = path.join(options().kuboRepoPath, "config");
                await fs.writeFile(repoConfig, JSON.stringify({ ...JSON.parse(await fs.readFile(repoConfig, "utf-8")), AutoTLS: { DomainSuffix: "forge.example" } }));
                const own = "/dns4/93-184-216-35.peer.forge.example/tcp/4001/tls/ws";
                const result = await runReachabilitySetup(options(WITH_PUBLIC_IP), { ...deps, ...answering(false), ...announcing([`${own}/p2p/peer`]) });
                expect(result.autoTlsAnnounce).toEqual([own]);
                const text = [...questions, ...logs].join("\n");
                expect(questions[0]).toContain("the forge.example service");
                expect(logs.join("\n")).toContain("the forge.example service");
                expect(text).not.toContain("libp2p.direct");
            });

            it("still offers the permission, and says in the question that it is optional", async () => {
                const { options, deps, questions, answering } = await prepareDenied();
                const result = await runReachabilitySetup(options(WITH_PUBLIC_IP), { ...deps, ...answering(false), ...announcing() });
                expect(questions).toHaveLength(1);
                // Review on #294: nothing has verified the address yet when the question is asked, so it must not say it works.
                expect(questions[0]).toContain("kubo already announces an AutoTLS address");
                expect(questions[0]).toContain("If it works, this step is optional");
                expect(questions[0]).not.toContain("already gives this node");
                expect(questions[0]).toContain("setcap");
                expect(result.mode).toBe("autotls");
            });

            it("waits for an address that arrives after kubo restarts", async () => {
                const { options, deps, logs } = await prepareDenied();
                let asked = 0;
                const kuboIdentity = async () => ({ peerId: "peer", addresses: ++asked > 3 ? [`${AUTOTLS}/p2p/peer`] : [] });
                const result = await runReachabilitySetup(options(WITH_PUBLIC_IP), { ...deps, kuboIdentity, autoTlsWaitMs: 5_000, autoTlsPollMs: 10 });
                expect(result.autoTlsAnnounce).toEqual([AUTOTLS]);
                expect(logs.join("\n")).toContain("Waiting up to a minute for kubo to get its AutoTLS certificate");
            });

            it("does not fail when no AutoTLS address comes: the node is as it would have been without it", async () => {
                const { options, deps, logs, warnings } = await prepareDenied();
                const error = await runReachabilitySetup(options(WITH_PUBLIC_IP), { ...deps, ...announcing([]), autoTlsWaitMs: 30, autoTlsPollMs: 10 }).catch((caught) => caught);
                expect(error).toBeInstanceOf(NeedsAnswerError);
                expect(logs.join("\n")).toContain("kubo has no AutoTLS address yet");
                expect(warnings.join("\n")).toContain("Browsers cannot reach this node over WSS yet");
            });

            it("an address that fails the handshake is recorded but does not count as WSS", async () => {
                const { options, deps, warnings } = await prepareDenied();
                const dial = async () => {
                    throw new Error("connection refused");
                };
                const error = await runReachabilitySetup(options(WITH_PUBLIC_IP), { ...deps, ...announcing(), dial }).catch((caught) => caught);
                expect(error).toBeInstanceOf(NeedsAnswerError);
                expect(warnings.join("\n")).toContain(`kubo announces the AutoTLS address ${AUTOTLS}, but a handshake from this machine failed (connection refused)`);
            });

            // Review on #294: the wait is long enough for an operator to run disable during it, and that must stand.
            it("does not turn a node back on that was disabled while setup waited for the address", async () => {
                const { options, deps, logs, snapshot } = await prepareDenied();
                const dataPath = options().dataPath;
                const dial = async () => {
                    await writeReachabilityConfig(dataPath, { ...(await readReachabilityConfig(dataPath))!, enabled: false });
                    return { peerId: "peer" };
                };
                await runReachabilitySetup(options(WITH_PUBLIC_IP), { ...deps, confirm: async () => false, runSudoSetcap: async () => false, kuboIdentity: lateAutoTls(), autoTlsWaitMs: 5_000, autoTlsPollMs: 10, dial });
                expect((await snapshot()).config!.enabled).toBe(false);
                // Nor does it go on to report addresses the operator has just stopped serving.
                expect(logs.join("\n")).not.toContain("Announced browser addresses");
                expect(logs.join("\n")).not.toContain("AutoTLS is working");
                expect(logs.join("\n")).toContain("Reachability was disabled while setup was running");
            });

            // Review on #294: an address kubo announced from the start left nothing to write, and so nothing looked for the disable.
            it("ends the same way when the address was there from the start and the node was disabled during its handshake", async () => {
                const { options, deps, logs, snapshot } = await prepareDenied();
                const dataPath = options().dataPath;
                const dial = async () => {
                    await writeReachabilityConfig(dataPath, { ...(await readReachabilityConfig(dataPath))!, enabled: false });
                    return { peerId: "peer" };
                };
                const result = await runReachabilitySetup(options(WITH_PUBLIC_IP), { ...deps, confirm: async () => false, runSudoSetcap: async () => false, ...announcing(), dial });
                expect(result.enabled).toBe(false);
                expect((await snapshot()).config!.enabled).toBe(false);
                expect(logs.join("\n")).not.toContain("Announced browser addresses");
                expect(logs.join("\n")).toContain("Reachability was disabled while setup was running");
            });

            // Review on #294: another setup run can finish during the wait, and what it wrote must not be replaced by this run's older copy.
            it("does not overwrite a config another setup run wrote while it waited", async () => {
                const { options, deps, logs, snapshot } = await prepareDenied();
                const dataPath = options().dataPath;
                const dial = async () => {
                    await writeReachabilityConfig(dataPath, { ...(await readReachabilityConfig(dataPath))!, autoTls: false });
                    return { peerId: "peer" };
                };
                await runReachabilitySetup(options(WITH_PUBLIC_IP), { ...deps, confirm: async () => false, runSudoSetcap: async () => false, kuboIdentity: lateAutoTls(), autoTlsWaitMs: 5_000, autoTlsPollMs: 10, dial });
                const stored = (await snapshot()).config!;
                expect(stored.autoTls).toBe(false);
                expect(stored.autoTlsAnnounce).toBeUndefined();
                expect(logs.join("\n")).toContain("changed while setup was running");
            });

            it("--no-autotls is remembered, and --autotls turns it back on", async () => {
                const { options, deps, snapshot } = await prepareDenied();
                await runReachabilitySetup(options({ ...WITH_PUBLIC_IP, autoTls: false }), { ...deps, ...{ confirm: async () => false, runSudoSetcap: async () => false }, ...announcing() });
                expect((await snapshot()).config).toMatchObject({ autoTls: false, mode: "webtransport-only" });
                expect((await snapshot()).config!.autoTlsAnnounce).toBeUndefined();
                await runReachabilitySetup(options(WITH_PUBLIC_IP), { ...deps, ...{ confirm: async () => false, runSudoSetcap: async () => false }, ...announcing() });
                expect((await snapshot()).config).toMatchObject({ autoTls: false, mode: "webtransport-only" });
                await runReachabilitySetup(options({ ...WITH_PUBLIC_IP, autoTls: true }), { ...deps, ...{ confirm: async () => false, runSudoSetcap: async () => false }, ...announcing() });
                const config = (await snapshot()).config!;
                expect(config.autoTls).toBeUndefined();
                expect(config).toMatchObject({ mode: "autotls", autoTlsAnnounce: [AUTOTLS] });
            });
        });

        // Review on #294: a run that changes nothing else returned before the choice was stored.
        it("--no-autotls on a node left as it was, because no public address was found, is still applied and remembered", async () => {
            const { options, deps, snapshot } = await prepare(servingNode());
            const result = await runReachabilitySetup(options({ overrides: { publicIps: [] }, autoTls: false }), deps);
            expect(result.autoTls).toBe(false);
            expect(result.announce).toEqual(servingNode().announce);
            expect((await snapshot()).config!.autoTls).toBe(false);
            const back = await runReachabilitySetup(options({ overrides: { publicIps: [] }, autoTls: true }), deps);
            expect(back.autoTls).toBeUndefined();
            expect((await snapshot()).config!.autoTls).toBeUndefined();
        });

        // Review on #294: a rerun keeps AutoTLS as the operator set it by hand, but --autotls is them asking for it back.
        it("--autotls turns AutoTLS back on in kubo's config after the operator turned it off by hand, and a plain rerun does not", async () => {
            const { options, deps } = await prepare();
            const repoConfig = path.join(options().kuboRepoPath, "config");
            const kubo = async () => JSON.parse(await fs.readFile(repoConfig, "utf-8"));
            await fs.writeFile(repoConfig, JSON.stringify({ Addresses: { Swarm: ["/ip4/0.0.0.0/tcp/4001"], AppendAnnounce: [] }, Swarm: {} }));
            const noPublicIp = { overrides: { publicIps: [] } };
            await runReachabilitySetup(options(noPublicIp), deps);
            expect((await kubo()).AutoTLS.Enabled).toBe(true);
            await fs.writeFile(repoConfig, JSON.stringify({ ...(await kubo()), AutoTLS: { Enabled: false } }));
            await runReachabilitySetup(options(noPublicIp), deps);
            expect((await kubo()).AutoTLS.Enabled).toBe(false);
            await runReachabilitySetup(options({ ...noPublicIp, autoTls: true }), deps);
            expect((await kubo()).AutoTLS.Enabled).toBe(true);
        });

        // Reviews on #294, all about a run that leaves a serving node as it was.
        describe("an AutoTLS choice on a node left as it was", () => {
            const AUTOTLS = "/dns4/93-184-216-34.k51qzi5uqu5dtestpeer.libp2p.direct/tcp/4001/tls/ws";
            const noPublicIp = { overrides: { publicIps: [] } };

            it("--autotls turns AutoTLS back on after the operator turned it off by hand", async () => {
                const { options, deps } = await prepare();
                const { dataPath, kuboRepoPath } = options();
                const repoConfig = path.join(kuboRepoPath, "config");
                const kubo = async () => JSON.parse(await fs.readFile(repoConfig, "utf-8"));
                await fs.writeFile(repoConfig, JSON.stringify({ Addresses: { Swarm: ["/ip4/0.0.0.0/tcp/4001"], AppendAnnounce: [] }, Swarm: {} }));
                await applyKuboConfig(servingNode(), { dataPath, kuboRepoPath }, true);
                await fs.writeFile(caddyfilePath(dataPath), CADDYFILE);
                await fs.writeFile(repoConfig, JSON.stringify({ ...(await kubo()), AutoTLS: { Enabled: false } }));
                await runReachabilitySetup(options(noPublicIp), deps);
                expect((await kubo()).AutoTLS.Enabled).toBe(false);
                await runReachabilitySetup(options({ ...noPublicIp, autoTls: true }), deps);
                expect((await kubo()).AutoTLS.Enabled).toBe(true);
            });

            it("is not applied to a node that was disabled while setup ran", async () => {
                const { options, deps, snapshot } = await prepare(servingNode());
                const dataPath = options().dataPath;
                const configPath = path.join(reachabilityDir(dataPath), "config.json");
                // The warning comes just before the choice is applied, which stands in for a disable that finished during the run.
                const warn = () => writeFileSync(configPath, JSON.stringify({ ...JSON.parse(readFileSync(configPath, "utf-8")), enabled: false }));
                const result = await runReachabilitySetup(options({ ...noPublicIp, autoTls: false }), { ...deps, warn });
                expect(result.enabled).toBe(false);
                expect((await snapshot()).config!.enabled).toBe(false);
            });

            it("keeps the AutoTLS address on record when kubo is not running to be asked", async () => {
                const { options, deps } = await prepare(servingNode({ mode: "autotls", announce: [], publicIps: [], serveWss: false, autoTlsAnnounce: [AUTOTLS] }));
                const result = await runReachabilitySetup(options(noPublicIp), deps);
                expect(result.autoTlsAnnounce).toEqual([AUTOTLS]);
                expect(result.mode).toBe("autotls");
            });
        });

        it("plain setup on a node its proxy already serves: keeps that address, and says why it has none of its own", async () => {
            const { options, deps, warnings } = await prepareDenied(servingNode({ mode: "reverse-proxy", publicIps: [], announce: [ADDRESS], externalAnnounce: [ADDRESS] }));
            const result = await runReachabilitySetup(options(WITH_PUBLIC_IP), deps);
            expect(result).toMatchObject({ mode: "reverse-proxy", announce: [ADDRESS], publicIps: [] });
            expect(warnings.join("\n")).toContain("setcap");
        });

        it("with a forced domain and no public address: still gives the bind fix and needs an answer", async () => {
            const { options, deps, logs, warnings, caddy } = await prepareDenied();
            const error = await runReachabilitySetup(options({ domain: "node.example", force: true, overrides: { publicIps: [], wsPort: 4002 } }), deps).catch((caught) => caught);
            expect(await caddy.started()).toBe(true);
            expect(error).toBeInstanceOf(NeedsAnswerError);
            expect(warnings.join("\n")).toContain("Caddy has no permission to bind TCP 443");
            expect(warnings.join("\n")).toContain("setcap");
            expect(warnings.join("\n")).not.toContain("no public IPv4");
            expect(logs.join("\n")).toContain(FUNNEL);
        });

        // The daemon announces a dropped name again when its DNS recovers, without touching the Caddyfile, so the
        // name's site has to survive an --announce run.
        it("--announce on a node whose own domain the daemon dropped: keeps the name's site and kubo's listener when no certificate comes", async () => {
            const rpc = await kuboRpc();
            try {
                const dropped = "/dns4/node.example/tcp/443/tls/ws";
                const proxied = "/dns4/proxy.example/tcp/443/tls/ws";
                const { options, deps, caddyRequested, snapshot } = await prepareDenied(
                    servingNode({ mode: "reverse-proxy", publicIps: [], announce: [proxied], externalAnnounce: [proxied], domain: "node.example", droppedAnnounce: [dropped] })
                );
                const resolveDomain = async () => ({ v4: [NEW_IP], v6: [] });
                const result = await runReachabilitySetup(options({ ...WITH_PUBLIC_IP, kuboRpcUrl: rpc.url, announce: ADDRESS }), { ...deps, resolveDomain });
                expect(caddyRequested()).toBe(true);
                // Still waiting to be announced again, so what the daemon needs for that has to be there.
                expect(result.droppedAnnounce).toEqual([dropped]);
                expect(result.announce).toEqual([proxied, ADDRESS]);
                const after = await snapshot();
                expect(after.caddyfile).toMatch(/^https:\/\/node\.example \{/m);
                expect(after.caddyfile).not.toContain(NEW_IP);
                expect(JSON.parse(after.kubo).Addresses.Swarm).toContain("/ip4/127.0.0.1/tcp/4002/ws");
            } finally {
                await rpc.close();
            }
        });

        // The daemon drops a failing name from announce and leaves it in externalAnnounce, so the two lists can be
        // the same length on a node that still serves an address of its own.
        it("--announce on a node serving its own address next to a dropped proxied name: refuses rather than dropping the own address", async () => {
            const rpc = await kuboRpc();
            try {
                const proxied = "/dns4/proxy.example/tcp/443/tls/ws";
                const { options, deps, dialed, snapshot } = await prepareDenied(servingNode({ externalAnnounce: [proxied], droppedAnnounce: [proxied] }));
                const before = await snapshot();
                await expect(runReachabilitySetup(options({ ...WITH_PUBLIC_IP, kuboRpcUrl: rpc.url, announce: ADDRESS }), deps)).rejects.toBeInstanceOf(SetupRefusedError);
                expect(dialed).toEqual([]);
                expect(await snapshot()).toEqual(before);
            } finally {
                await rpc.close();
            }
        });

        it("plain setup on a node whose own domain the daemon dropped: keeps the name's site when no certificate comes", async () => {
            const dropped = "/dns4/node.example/tcp/443/tls/ws";
            const { options, deps, snapshot } = await prepareDenied(servingNode({ mode: "webtransport-only", publicIps: [], announce: [], domain: "node.example", droppedAnnounce: [dropped] }));
            const resolveDomain = async () => ({ v4: [NEW_IP], v6: [] });
            await runReachabilitySetup(options(WITH_PUBLIC_IP), { ...deps, resolveDomain }).catch(() => {});
            const after = await snapshot();
            expect(after.config?.droppedAnnounce).toEqual([dropped]);
            expect(after.caddyfile).toMatch(/^https:\/\/node\.example \{/m);
        });

        it("--announce on a node that dropped only a proxied name: still skips the certificate step", async () => {
            const rpc = await kuboRpc();
            try {
                const proxied = "/dns4/proxy.example/tcp/443/tls/ws";
                const { options, deps, caddyRequested } = await prepareDenied(servingNode({ mode: "webtransport-only", publicIps: [], announce: [], externalAnnounce: [proxied], droppedAnnounce: [proxied] }));
                await runReachabilitySetup(options({ ...WITH_PUBLIC_IP, kuboRpcUrl: rpc.url, announce: ADDRESS }), deps);
                expect(caddyRequested()).toBe(false);
            } finally {
                await rpc.close();
            }
        });

        it("in a container: gives the compose fix, never sudo", async () => {
            const { options, deps, logs, warnings } = await prepareDenied();
            await expect(runReachabilitySetup(options(WITH_PUBLIC_IP), { ...deps, inContainer: true })).rejects.toBeInstanceOf(NeedsAnswerError);
            expect(warnings.join("\n")).toContain("NET_BIND_SERVICE");
            expect([...warnings, ...logs].join("\n")).not.toContain("sudo");
            expect(logs.join("\n")).toContain("docker-compose.example.yml");
        });

        it("a node already serving WSS still stops for an answer, and is left exactly as it was", async () => {
            const { options, deps, snapshot } = await prepareDenied(servingNode());
            const before = await snapshot();
            const error = await runReachabilitySetup(options(WITH_PUBLIC_IP), deps).catch((caught) => caught);
            expect(error).toBeInstanceOf(NeedsAnswerError);
            expect(error.message).toContain("setcap");
            expect(await snapshot()).toEqual(before);
        });

        it("a node already serving WSS refuses --announce as before, without asking for sudo", async () => {
            const rpc = await kuboRpc();
            try {
                const { options, deps, dialed, questions, answering, snapshot } = await prepareDenied(servingNode());
                const before = await snapshot();
                await expect(runReachabilitySetup(options({ ...WITH_PUBLIC_IP, kuboRpcUrl: rpc.url, announce: ADDRESS }), { ...deps, ...answering(true) })).rejects.toBeInstanceOf(SetupRefusedError);
                expect(questions).toEqual([]);
                expect(dialed).toEqual([]);
                expect(await snapshot()).toEqual(before);
            } finally {
                await rpc.close();
            }
        });
    });

    it("still records the attempt on a first run, when there is nothing to keep", async () => {
        const { options, deps } = await prepare();
        expect(await runReachabilitySetup(options(), deps)).toMatchObject({ enabled: true, serveWss: false, publicIps: [], announce: [] });
    });

    it("still replaces a node that was disabled, which has nothing being served to protect", async () => {
        const { options, deps } = await prepare(servingNode({ enabled: false }));
        expect(await runReachabilitySetup(options(), deps)).toMatchObject({ enabled: true, publicIps: [], announce: [] });
    });
});

describe("a stored domain whose DNS no longer points here", () => {
    const IP = "203.0.113.7";
    const IP_ADDRESS = `/ip4/${IP}/tcp/443/tls/ws`;
    const DOMAIN = "node.example";
    const DOMAIN_ADDRESS = `/dns4/${DOMAIN}/tcp/443/tls/ws`;
    const ELSEWHERE = { v4: ["198.51.100.9"], v6: [] };
    const HERE = { v4: [IP], v6: [] };

    const node = (overrides: Partial<ReachabilityConfig>): ReachabilityConfig => ({
        version: 1,
        enabled: true,
        mode: "ip",
        wsPort: 4002,
        announce: [IP_ADDRESS],
        publicIps: [IP],
        domain: DOMAIN,
        staging: false,
        acmeDirectory: LETS_ENCRYPT_DIRECTORY,
        caddyAdminPort: 2019,
        ...overrides
    });

    // A running Caddy as setup sees it, through its admin API. Together with a certificate already on disk this
    // lets setup succeed on every OS without a real Caddy or CA. Real Caddy is covered by the integration test.
    const prepare = async (previous: ReachabilityConfig, { caddyUp = true, certificate = true } = {}) => {
        const dataPath = randomDirectory();
        const kuboRepoPath = path.join(dataPath, "repo");
        await fs.mkdir(kuboRepoPath, { recursive: true });
        await fs.mkdir(reachabilityDir(dataPath), { recursive: true });
        await fs.writeFile(path.join(kuboRepoPath, "config"), JSON.stringify({ Addresses: { Swarm: [], AppendAnnounce: [] }, Swarm: {} }));
        const admin = http.createServer((request, response) => {
            if (request.url === "/config/") response.end(JSON.stringify({ storage: { root: caddyDataDir(dataPath).replaceAll("\\", "/") } }));
            else response.end();
        });
        await new Promise<void>((resolve) => admin.listen(0, "127.0.0.1", resolve));
        const adminPort = (admin.address() as AddressInfo).port;
        if (!caddyUp) await new Promise((resolve) => admin.close(resolve));
        const config = { ...previous, caddyAdminPort: adminPort };
        await applyKuboConfig(config, { dataPath, kuboRepoPath }, true);
        await fs.writeFile(
            caddyfilePath(dataPath),
            generateCaddyfile({ ips: previous.publicIps, domains: [DOMAIN], wsPort: 4002, adminPort, dataDirectory: caddyDataDir(dataPath), acmeDirectory: LETS_ENCRYPT_DIRECTORY })
        );
        if (certificate) {
            const directory = path.join(caddyDataDir(dataPath), "certificates", "acme-v02.api.letsencrypt.org-directory", IP);
            await fs.mkdir(directory, { recursive: true });
            await fs.writeFile(path.join(directory, `${IP}.crt`), CERTIFICATE_EXPIRING_2126);
        }
        const options: SetupOptions = { dataPath, kuboRepoPath, kuboRpcUrl: new URL("http://127.0.0.1:1/api/v0"), staging: false, nonInteractive: true, overrides: { publicIps: [IP] } };
        const deps: SetupDependencies = {
            log: () => {},
            warn: () => {},
            confirm: async () => false,
            platform: process.platform,
            inContainer: false,
            isCi: false,
            kuboBinaryPath: "",
            discoverRouter: async () => undefined,
            probePort: async () => "free",
            findHolder: async () => undefined,
            publicIpsFromInterfaces: () => [],
            lanIpv4: () => undefined,
            ensureCaddy: async () => path.join(dataPath, "no-such-caddy"),
            resolveDomain: async () => ELSEWHERE,
            dial: async () => ({ peerId: "peer" }),
            certificateTimeoutMs: 0,
            autoTlsWaitMs: 0
        };
        const caddyfile = () => fs.readFile(caddyfilePath(dataPath), "utf-8");
        // The daemon's next check, once the record points here again.
        const dnsRecovers = async () => {
            const runtime = new ReachabilityRuntime({
                dataPath,
                kuboRepoPath,
                kuboRpcUrl: options.kuboRpcUrl,
                log: () => {},
                warn: () => {},
                derivePublicIps: async () => [IP],
                resolveDomain: async () => HERE,
                restartKubo: async () => {},
                caddy: { start: async () => {}, stop: async () => {}, reload: async () => {}, isUp: async () => true }
            });
            await runtime.runChecks();
        };
        return { dataPath, options, deps, caddyfile, dnsRecovers, stopAdmin: () => new Promise((resolve) => admin.close(resolve)) };
    };

    it("after the daemon already dropped it: keeps its site, so browsers get its certificate when the daemon restores it", async () => {
        const { options, deps, dataPath, caddyfile, dnsRecovers, stopAdmin } = await prepare(node({ droppedAnnounce: [DOMAIN_ADDRESS] }));
        try {
            await runReachabilitySetup(options, deps);
            expect(await caddyfile()).toContain(`https://${DOMAIN}`);
            await dnsRecovers();
            expect((await readReachabilityConfig(dataPath))!.announce).toContain(DOMAIN_ADDRESS);
            expect(await caddyfile()).toContain(`https://${DOMAIN}`);
        } finally {
            await stopAdmin();
        }
    });

    it("during a shorter outage: stops announcing it now, and the daemon announces it again on recovery", async () => {
        const { options, deps, dataPath, caddyfile, dnsRecovers, stopAdmin } = await prepare(node({ mode: "ip+domain", announce: [IP_ADDRESS, DOMAIN_ADDRESS] }));
        try {
            const result = await runReachabilitySetup(options, deps);
            expect(result).toMatchObject({ mode: "ip", announce: [IP_ADDRESS], domain: DOMAIN, droppedAnnounce: [DOMAIN_ADDRESS] });
            expect(await caddyfile()).toContain(`https://${DOMAIN}`);
            await dnsRecovers();
            const config = (await readReachabilityConfig(dataPath))!;
            expect(config.announce).toEqual([IP_ADDRESS, DOMAIN_ADDRESS]);
            expect(config.droppedAnnounce).toBeUndefined();
            expect(await caddyfile()).toContain(`https://${DOMAIN}`);
        } finally {
            await stopAdmin();
        }
    });

    it("on a node with nothing else to serve: keeps kubo's listener and the site, so it can come back", async () => {
        const { options, deps, caddyfile, stopAdmin } = await prepare(node({ mode: "webtransport-only", publicIps: [], announce: [], droppedAnnounce: [DOMAIN_ADDRESS] }), { certificate: false });
        try {
            const result = await runReachabilitySetup(options, deps);
            expect(result.serveWss).not.toBe(false);
            expect(result.droppedAnnounce).toEqual([DOMAIN_ADDRESS]);
            expect(await caddyfile()).toContain(`https://${DOMAIN}`);
        } finally {
            await stopAdmin();
        }
    });

    it("forgets a dropped name once setup moves to another domain, so the daemon cannot announce it with no site behind it", async () => {
        const oldAddress = "/dns4/old.example/tcp/443/tls/ws";
        const { options, deps, dataPath, caddyfile, dnsRecovers, stopAdmin } = await prepare(node({ domain: "old.example", droppedAnnounce: [oldAddress] }));
        try {
            const result = await runReachabilitySetup({ ...options, domain: "new.example" }, { ...deps, resolveDomain: async () => HERE });
            expect(result.domain).toBe("new.example");
            await dnsRecovers();
            expect((await readReachabilityConfig(dataPath))!.announce).not.toContain(oldAddress);
            expect(await caddyfile()).not.toContain("https://old.example");
            expect(result.droppedAnnounce).toBeUndefined();
        } finally {
            await stopAdmin();
        }
    });

    it("keeps a dropped address of the domain it still holds", async () => {
        const { options, deps, stopAdmin } = await prepare(node({ droppedAnnounce: [DOMAIN_ADDRESS] }));
        try {
            expect((await runReachabilitySetup(options, deps)).droppedAnnounce).toEqual([DOMAIN_ADDRESS]);
        } finally {
            await stopAdmin();
        }
    });

    it("keeps nothing for a name that never had an address here", async () => {
        const { options, deps, caddyfile, stopAdmin } = await prepare(node({}));
        try {
            const result = await runReachabilitySetup(options, deps);
            expect(result.droppedAnnounce).toBeUndefined();
            expect(await caddyfile()).not.toContain(`https://${DOMAIN}`);
        } finally {
            await stopAdmin();
        }
    });

    it("keeps no site once another server holds the port, because our Caddy could not start with one", async () => {
        const { options, deps, caddyfile } = await prepare(node({ mode: "ip+domain", announce: [IP_ADDRESS, DOMAIN_ADDRESS] }), { caddyUp: false });
        const result = await runReachabilitySetup(options, { ...deps, probePort: async () => "busy" });
        expect(result.droppedAnnounce).toBeUndefined();
        expect(await caddyfile()).not.toMatch(/^https:\/\//m);
    });
});

const CERTIFICATE_EXPIRING_2126 = `-----BEGIN CERTIFICATE-----
MIIBwTCCAWigAwIBAgIULCKX6LXG4To/wQObUkjGcK75nXswCgYIKoZIzj0EAwIw
HDEaMBgGA1UEAwwRcmVhY2hhYmlsaXR5LXRlc3QwIBcNMjYxMTAyMTI1NzQxWhgP
MjEyNjEwMDkxMjU3NDFaMBwxGjAYBgNVBAMMEXJlYWNoYWJpbGl0eS10ZXN0MFkw
EwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAELndqlPuOzVu5TN+hSkn0IrB98qbFHS7K
iCj2zWR7niAi/octeM1WJe7hMYPSOHLKVeb6l9musqzB+oKJgf6BlqOBhTCBgjAd
BgNVHQ4EFgQU59HJ9KLzGmnyywqsFgO0q+SIQ44wHwYDVR0jBBgwFoAU59HJ9KLz
GmnyywqsFgO0q+SIQ44wDwYDVR0TAQH/BAUwAwEB/zAvBgNVHREEKDAmhwTLAHEH
hxAgAQ24AAAAAAAAAAAAAAAHggxub2RlLmV4YW1wbGUwCgYIKoZIzj0EAwIDRwAw
RAIgY0U1lu/j1wXrOBhZ09CaVWyCrwxwSJ8hIMqO7XAq2SACIFPBLDHJ67dGGXq+
Kd6p8xQWxlusPWNMReJkdwGvoLKZ
-----END CERTIFICATE-----
`;
