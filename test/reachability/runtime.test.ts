import fs from "fs/promises";
import path from "path";
import { describe, expect, it, vi } from "vitest";
import { directory as randomDirectory } from "tempy";
import { caddyBinaryPath, caddyfilePath, generateCaddyfile } from "../../src/reachability/caddy.js";
import { NO_PUBLIC_ADDRESS_MESSAGE } from "../../src/reachability/checks.js";
import { setcapCommand } from "../../src/reachability/guidance.js";
import { applyKuboConfig } from "../../src/reachability/setup.js";
import {
    announcedNames,
    CHECK_INTERVAL_MS,
    DECLINED_MESSAGE,
    isNameHealthy,
    judgeName,
    NOT_CONFIGURED_MESSAGE,
    planIpChange,
    PUBLIC_ANNOUNCE_ATTEMPTS,
    ReachabilityRuntime,
    STATUS_HINT,
    STALE_NAME_DROP_AFTER_MS,
    UNDECIDED_RECHECK_INTERVAL_MS,
    WSS_CHECK_INTERVAL_MS,
    type RuntimeDependencies
} from "../../src/reachability/runtime.js";
import { HandshakeTimeoutError } from "../../src/reachability/libp2p-dial.js";
import { readReachabilityConfig, readReachabilityRuntimeStatus, reachabilityDir, writeReachabilityConfig, writeReachabilityDeclined, type ReachabilityConfig } from "../../src/reachability/state.js";

const V4 = "93.184.216.34";
const V4_NEW = "93.184.216.35";
const V6 = "2606:4700::1";
const V6_NEW = "2606:4700::2";

describe("planIpChange", () => {
    it("is no change when the same addresses are seen", () => {
        expect(planIpChange([V4, V6], [V6, V4])).toBeUndefined();
    });

    it("replaces a moved IPv4 and keeps IPv6", () => {
        expect(planIpChange([V4, V6], [V4_NEW, V6])).toEqual([V4_NEW, V6]);
    });

    it("does not read an empty result as the address going away", () => {
        expect(planIpChange([V4, V6], [])).toBeUndefined();
    });

    it("does not drop a family it found nothing for", () => {
        expect(planIpChange([V4, V6], [V6])).toBeUndefined();
    });

    it("adds a family that appeared", () => {
        expect(planIpChange([V4], [V4, V6])).toEqual([V4, V6]);
    });

    it("keeps the held address when peers also report another one", () => {
        expect(planIpChange([V4], [V4_NEW, V4])).toBeUndefined();
    });

    it("compares IPv6 as addresses, not strings", () => {
        expect(planIpChange(["2606:4700:0:0::1"], [V6])).toBeUndefined();
    });
});

const baseConfig = (overrides: Partial<ReachabilityConfig> = {}): ReachabilityConfig => ({
    version: 1,
    enabled: true,
    mode: "ip",
    wsPort: 4002,
    announce: [`/ip4/${V4}/tcp/443/tls/ws`],
    publicIps: [V4],
    staging: false,
    acmeDirectory: "https://acme-v02.api.letsencrypt.org/directory",
    caddyAdminPort: 2019,
    ...overrides
});

describe("announced names", () => {
    it("finds dns addresses and skips IPs", () => {
        const names = announcedNames(baseConfig({ domain: "node.example", announce: [`/ip4/${V4}/tcp/443/tls/ws`, "/dns4/node.example/tcp/443/tls/ws"] }));
        expect(names).toEqual([{ name: "node.example", address: "/dns4/node.example/tcp/443/tls/ws", onlyRequireResolution: false }]);
    });

    it("includes dropped names, so they can recover", () => {
        expect(announcedNames(baseConfig({ announce: [], droppedAnnounce: ["/dns4/node.example/tcp/443/tls/ws"] }))).toHaveLength(1);
    });

    it("only requires a proxied name to resolve", () => {
        const proxied = "/dns4/proxy.example/tcp/443/tls/ws";
        expect(announcedNames(baseConfig({ announce: [proxied], externalAnnounce: [proxied] }))[0]!.onlyRequireResolution).toBe(true);
        expect(announcedNames(baseConfig({ announce: ["/dns4/node.example/tcp/443/tls/ws"], domain: "node.example", domainForced: true }))[0]!.onlyRequireResolution).toBe(true);
    });

    it("judges health", () => {
        const direct = { name: "n", address: "a", onlyRequireResolution: false };
        expect(isNameHealthy(direct, { v4: [V4], v6: [] }, [V4])).toBe(true);
        expect(isNameHealthy(direct, { v4: ["1.1.1.1"], v6: [] }, [V4])).toBe(false);
        expect(isNameHealthy(direct, { v4: [], v6: [] }, [V4])).toBe(false);
        const proxied = { ...direct, onlyRequireResolution: true };
        expect(isNameHealthy(proxied, { v4: ["1.1.1.1"], v6: [] }, [V4])).toBe(true);
        expect(isNameHealthy(proxied, { v4: [], v6: [] }, [V4])).toBe(false);
    });
});

describe("judgeName", () => {
    const start = Date.parse("2026-11-02T00:00:00Z");

    it("warns at the first failure and records when it began", () => {
        expect(judgeName(false, undefined, undefined, start)).toEqual({ warn: true, drop: false, restore: false, failingSince: new Date(start).toISOString() });
    });

    it("warns once per hour", () => {
        const previous = { failingSince: new Date(start).toISOString() };
        expect(judgeName(false, previous, start, start + 59 * 60_000).warn).toBe(false);
        expect(judgeName(false, previous, start, start + 60 * 60_000).warn).toBe(true);
    });

    it("drops at 24 hours and not before", () => {
        const previous = { failingSince: new Date(start).toISOString() };
        expect(judgeName(false, previous, undefined, start + STALE_NAME_DROP_AFTER_MS - 1).drop).toBe(false);
        expect(judgeName(false, previous, undefined, start + STALE_NAME_DROP_AFTER_MS).drop).toBe(true);
    });

    it("does not drop twice", () => {
        expect(judgeName(false, { failingSince: new Date(start).toISOString(), droppedFromAnnounce: true }, undefined, start + 2 * STALE_NAME_DROP_AFTER_MS).drop).toBe(false);
    });

    it("restores a recovered name that was dropped, and clears the failure", () => {
        expect(judgeName(true, { failingSince: "x", droppedFromAnnounce: true }, undefined, start)).toEqual({ warn: false, drop: false, restore: true });
        expect(judgeName(true, { failingSince: "x" }, undefined, start)).toEqual({ warn: false, drop: false, restore: false });
    });
});

describe("ReachabilityRuntime", () => {
    const setup = async (config?: ReachabilityConfig, overrides: Partial<RuntimeDependencies> = {}) => {
        const dataPath = randomDirectory();
        const kuboRepoPath = path.join(dataPath, "repo");
        await fs.mkdir(kuboRepoPath, { recursive: true });
        await fs.writeFile(path.join(kuboRepoPath, "config"), JSON.stringify({ Addresses: { Swarm: [], AppendAnnounce: [] }, Swarm: {} }));
        await fs.mkdir(reachabilityDir(dataPath), { recursive: true });
        if (config) {
            await applyKuboConfig(config, { dataPath, kuboRepoPath }, config.enabled);
            await fs.writeFile(caddyfilePath(dataPath), `{\n}\n\nhttps://${V4} {\n}\n`);
        }
        const events: string[] = [];
        let clock = Date.parse("2026-11-02T00:00:00Z");
        let onCaddyExit: (lastOutput?: string) => void = () => {};
        let caddyUp = false;
        let derived: string[] = config?.publicIps ?? [];
        let records = { v4: [V4], v6: [] as string[] };
        const deps: RuntimeDependencies = {
            dataPath,
            kuboRepoPath,
            kuboRpcUrl: new URL("http://127.0.0.1:1/api/v0"),
            // Silent kubo, so the start-up public-address check stays out of tests about everything else.
            announcedAddresses: async () => undefined,
            // No AutoNAT answer, so the not-configured warning stays the plain one unless a test says otherwise.
            autonat: async () => undefined,
            log: (message) => events.push(`log: ${message}`),
            warn: (message) => events.push(`warn: ${message}`),
            now: () => clock,
            derivePublicIps: async () => derived,
            resolveDomain: async () => records,
            restartKubo: async () => void events.push("restart kubo"),
            waitForIssuance: async (_config, names) => names,
            caddy: {
                start: async (onExit) => {
                    onCaddyExit = onExit;
                    caddyUp = true;
                    events.push("caddy start");
                },
                stop: async () => {
                    caddyUp = false;
                    events.push("caddy stop");
                },
                reload: async () => void events.push("caddy reload"),
                isUp: async () => caddyUp
            },
            ...overrides
        };
        const runtime = new ReachabilityRuntime(deps);
        return {
            deps,
            dataPath,
            kuboRepoPath,
            runtime,
            events,
            advance: (ms: number) => (clock += ms),
            setDerived: (ips: string[]) => (derived = ips),
            setRecords: (next: { v4: string[]; v6: string[] }) => (records = next),
            setCaddyUp: (up: boolean) => (caddyUp = up),
            crashCaddy: (lastOutput?: string) => {
                caddyUp = false;
                onCaddyExit(lastOutput);
            }
        };
    };
    const kuboAnnounce = async (repo: string) => JSON.parse(await fs.readFile(path.join(repo, "config"), "utf-8")).Addresses.AppendAnnounce;

    const kuboConfigWithAutoTls = (autoTls: object) => JSON.stringify({ Addresses: { Swarm: [], AppendAnnounce: [] }, Swarm: {}, AutoTLS: autoTls });

    it("prints one line when nothing is configured and AutoTLS is off, and starts nothing", async () => {
        const { runtime, events, kuboRepoPath } = await setup();
        await fs.writeFile(path.join(kuboRepoPath, "config"), kuboConfigWithAutoTls({ Enabled: false }));
        await runtime.start();
        await runtime.stop();
        expect(events).toEqual([`warn: ${NOT_CONFIGURED_MESSAGE}. ${STATUS_HINT}`]);
    });

    describe("a node with an address setup does not manage (#222)", () => {
        const peerId = "12D3KooWKWyr2rBUftSL2mq8ESvrXCAoB12AFMeqfRskkn7dP6J2";
        const wss = "/ip4/93.184.216.34/tcp/443/tls/ws";
        const announced = async () => ({ peerId, addresses: [`${wss}/p2p/${peerId}`] });

        it("logs what a handshake showed, and does not warn", async () => {
            const { runtime, events } = await setup(undefined, { kuboIdentity: announced, dialAddress: async () => ({ peerId }), browserAddressRetryMs: 1 });
            await runtime.start();
            await vi.waitFor(() => expect(events.some((event) => event.startsWith("log:") && event.includes(wss))).toBe(true));
            await runtime.stop();
            expect(events.filter((event) => event.startsWith("warn:"))).toEqual([]);
        });

        it("does not hold up start while it verifies", async () => {
            let release: (() => void) | undefined;
            const dialAddress = () => new Promise<{ peerId: string }>((resolve) => (release = () => resolve({ peerId })));
            const { runtime, events } = await setup(undefined, { kuboIdentity: announced, dialAddress, browserAddressRetryMs: 1 });
            await runtime.start();
            expect(events).toEqual([]);
            await vi.waitFor(() => expect(release).toBeDefined());
            release!();
            await runtime.stop();
        });

        it("retries while kubo settles, so one early failure is not reported", async () => {
            let dials = 0;
            const dialAddress = async () => {
                if (++dials < 3) throw new Error("connection refused");
                return { peerId };
            };
            const { runtime, events } = await setup(undefined, { kuboIdentity: announced, dialAddress, browserAddressRetryMs: 1 });
            await runtime.start();
            await vi.waitFor(() => expect(events.some((event) => event.startsWith("log:") && event.includes(wss))).toBe(true));
            await runtime.stop();
            expect(dials).toBe(3);
            expect(events.filter((event) => event.startsWith("warn:"))).toEqual([]);
        });

        it("warns once, naming the address and why, when every attempt fails", async () => {
            const { runtime, events } = await setup(undefined, {
                kuboIdentity: announced,
                localIps: ["93.184.216.34"],
                dialAddress: async () => {
                    throw new Error("connection refused");
                },
                browserAddressRetryMs: 1
            });
            await runtime.start();
            await vi.waitFor(() => expect(events.some((event) => event.startsWith("warn:"))).toBe(true));
            await runtime.stop();
            const warnings = events.filter((event) => event.startsWith("warn:"));
            expect(warnings).toHaveLength(1);
            expect(warnings[0]).toContain(NOT_CONFIGURED_MESSAGE);
            expect(warnings[0]).toContain(wss);
            expect(warnings[0]).toContain("connection refused");
        });

        it("does not say browsers cannot reach it when the address is not on this machine", async () => {
            const { runtime, events } = await setup(undefined, {
                kuboIdentity: announced,
                localIps: ["192.168.1.5"],
                dialAddress: async () => {
                    throw new Error("timed out");
                },
                browserAddressRetryMs: 1
            });
            await runtime.start();
            await vi.waitFor(() => expect(events.some((event) => event.startsWith("warn:"))).toBe(true));
            await runtime.stop();
            const warnings = events.filter((event) => event.startsWith("warn:"));
            expect(warnings).toHaveLength(1);
            expect(warnings[0]).not.toContain(NOT_CONFIGURED_MESSAGE);
            expect(warnings[0]).toContain(wss);
            expect(warnings[0]).toContain("timed out");
        });

        describe("while AutoTLS may still be getting its certificate", () => {
            const noAddresses = async () => ({ peerId, addresses: [] });
            const start = async (autoTls: object | undefined, overrides: Partial<RuntimeDependencies>) => {
                const context = await setup(undefined, { browserAddressRetryMs: 1, ...overrides });
                if (autoTls) await fs.writeFile(path.join(context.kuboRepoPath, "config"), kuboConfigWithAutoTls(autoTls));
                await context.runtime.start();
                return context;
            };
            const warnings = (events: string[]) => events.filter((event) => event.startsWith("warn:"));

            it("says it is waiting, then reports the address once it appears, without warning", async () => {
                let reads = 0;
                const kuboIdentity = async () => ({ peerId, addresses: ++reads > 3 ? [`${wss}/p2p/${peerId}`] : [] });
                const { runtime, events } = await start({ Enabled: true }, { kuboIdentity, dialAddress: async () => ({ peerId }) });
                expect(events.some((event) => event.startsWith("log:") && event.includes("AutoTLS"))).toBe(true);
                await vi.waitFor(() => expect(events.some((event) => event.startsWith("log:") && event.includes(wss))).toBe(true));
                await runtime.stop();
                expect(warnings(events)).toEqual([]);
            });

            it.each([
                ["set to true, which skips kubo's registration delay", { Enabled: true }, 20],
                ["left at kubo's default, which adds an hour", undefined, 80]
            ])("warns once when nothing appears within the window, with AutoTLS %s", async (_name, autoTls, minutes) => {
                const kuboIdentity = vi.fn(noAddresses);
                const { runtime, events } = await start(autoTls, { kuboIdentity });
                await vi.waitFor(() => expect(warnings(events)).toEqual([`warn: ${NOT_CONFIGURED_MESSAGE}. ${STATUS_HINT}`]), { timeout: 10_000 });
                await runtime.stop();
                // One read decides to wait, then one per 15 s attempt.
                expect(kuboIdentity).toHaveBeenCalledTimes((minutes * 60) / 15 + 1);
            });

            it("reports nothing if the daemon stops while waiting", async () => {
                const { runtime, events } = await start({ Enabled: true }, { kuboIdentity: noAddresses, browserAddressRetryMs: 60_000 });
                await runtime.stop();
                expect(warnings(events)).toEqual([]);
            });

            it("leaves no abort listeners behind between attempts", async () => {
                const added = vi.spyOn(AbortSignal.prototype, "addEventListener");
                const removed = vi.spyOn(AbortSignal.prototype, "removeEventListener");
                try {
                    const { runtime, events } = await start({ Enabled: true }, { kuboIdentity: noAddresses });
                    await vi.waitFor(() => expect(warnings(events)).toHaveLength(1), { timeout: 10_000 });
                    await runtime.stop();
                    expect(added.mock.calls.length - removed.mock.calls.length).toBeLessThan(5);
                } finally {
                    added.mockRestore();
                    removed.mockRestore();
                }
            });
        });

        it("still starts when kubo's config cannot be parsed, as while it is being rewritten", async () => {
            const { runtime, events, kuboRepoPath } = await setup();
            await fs.writeFile(path.join(kuboRepoPath, "config"), '{"Addresses": {"Sw');
            await expect(runtime.start()).resolves.toBeUndefined();
            await runtime.stop();
            expect(events).toEqual([`warn: ${NOT_CONFIGURED_MESSAGE}. ${STATUS_HINT}`]);
        });

        it("stops verifying when the daemon stops, and reports nothing", async () => {
            let signalSeen: AbortSignal | undefined;
            const dialAddress = (_address: string, options: { signal?: AbortSignal }) =>
                new Promise<{ peerId: string }>((_resolve, reject) => {
                    signalSeen = options.signal;
                    options.signal?.addEventListener("abort", () => reject(new Error("aborted")));
                });
            const { runtime, events } = await setup(undefined, { kuboIdentity: announced, dialAddress, browserAddressRetryMs: 1 });
            await runtime.start();
            await vi.waitFor(() => expect(signalSeen).toBeDefined());
            await runtime.stop();
            expect(signalSeen!.aborted).toBe(true);
            expect(events).toEqual([]);
        });

        it("leaves a node setup manages alone", async () => {
            const dialAddress = vi.fn(async () => ({ peerId }));
            const { runtime } = await setup(baseConfig({ enabled: false }), { kuboIdentity: announced, dialAddress, browserAddressRetryMs: 1 });
            await runtime.start();
            await runtime.stop();
            expect(dialAddress).not.toHaveBeenCalled();
        });
    });

    // Issue #238: the daemon's not-configured warning weighs AutoNAT like status does.
    describe("the not-configured warning and AutoNAT", () => {
        const webTransport = "/ip4/93.184.216.34/udp/4001/quic-v1/webtransport/certhash/uEiA";
        const quic = "/ip4/93.184.216.34/udp/4001/quic-v1";
        const autonat = (fields: Partial<{ reachable: string[]; unreachable: string[]; unknown: string[] }>) => async () => ({ reachable: [], unreachable: [], unknown: [], ...fields });
        // AutoTLS off, so the warning comes straight away instead of after the certificate wait.
        const warnOnStart = async (overrides: Partial<RuntimeDependencies>) => {
            const context = await setup(undefined, { browserAddressRetryMs: 1, kuboIdentity: async () => ({ peerId: "p", addresses: [] }), ...overrides });
            await fs.writeFile(path.join(context.kuboRepoPath, "config"), JSON.stringify({ Addresses: { Swarm: [], AppendAnnounce: [] }, AutoTLS: { Enabled: false } }));
            await context.runtime.start();
            await context.runtime.stop();
            return context.events.filter((event) => event.startsWith("warn:"));
        };

        it("says browsers that support WebTransport should be able to connect when AutoNAT reached it", async () => {
            const [warning, ...rest] = await warnOnStart({ autonat: autonat({ reachable: [quic, webTransport] }) });
            expect(rest).toEqual([]);
            expect(warning).not.toContain("Browsers cannot reach this node");
            expect(warning).toContain("AutoNAT reached kubo over QUIC on UDP 4001, so browsers that support WebTransport should be able to connect");
            expect(warning).toContain("bitsocial reachability setup");
        });

        it("says WebTransport is not tested yet instead of claiming browsers cannot connect", async () => {
            const [warning] = await warnOnStart({ autonat: autonat({ unknown: [webTransport] }) });
            expect(warning).not.toContain("Browsers cannot reach this node");
            expect(warning).toContain("not tested");
        });

        it("tells a node desktop peers reach that it seeds for them", async () => {
            const [warning] = await warnOnStart({ autonat: autonat({ reachable: [quic], unreachable: [webTransport] }) });
            expect(warning).toContain("Desktop nodes can reach this node");
            expect(warning).toContain("browsers cannot connect directly");
        });

        it("keeps the plain warning when AutoNAT reached nothing", async () => {
            expect(await warnOnStart({ autonat: autonat({ unreachable: [quic, webTransport] }) })).toEqual([`warn: ${NOT_CONFIGURED_MESSAGE}. ${STATUS_HINT}`]);
        });

        it("points the operator at status for the full diagnosis, instead of reproducing it (#258)", async () => {
            const [reached] = await warnOnStart({ autonat: autonat({ reachable: [quic, webTransport] }) });
            expect(reached).toContain(STATUS_HINT);
            const [untested] = await warnOnStart({ autonat: autonat({ unknown: [webTransport] }) });
            expect(untested).toContain(STATUS_HINT);
            // The daemon does not reproduce the status-only no-peers phrasing; it defers to status for it.
            expect(untested).not.toMatch(/no peers/);
        });
    });

    // Issue #231: tell the operator once, at start-up, when nothing kubo announces can be dialed by anyone.
    describe("the start-up check for a public announced address", () => {
        const peerId = "12D3KooWKWyr2rBUftSL2mq8ESvrXCAoB12AFMeqfRskkn7dP6J2";
        const qemuVm = ["/ip4/127.0.0.1/tcp/4001", "/ip4/10.0.2.15/udp/4001/quic-v1", "/ip6/fec0::5054:ff:fe12:3456/udp/4001/quic-v1"].map(
            (address) => `${address}/p2p/${peerId}`
        );
        const noPublicWarnings = (events: string[]) =>
            events.filter((event) => event.startsWith("warn:") && event.includes(NO_PUBLIC_ADDRESS_MESSAGE));
        const start = async (overrides: Partial<RuntimeDependencies>) => {
            const context = await setup(undefined, { browserAddressRetryMs: 1, ...overrides });
            await context.runtime.start();
            return context;
        };

        it("warns once, with the fix, when kubo keeps announcing only private addresses", async () => {
            const announcedAddresses = vi.fn(async () => qemuVm);
            const { runtime, events } = await start({ announcedAddresses, detectContainer: async () => false });
            await vi.waitFor(() => expect(noPublicWarnings(events)).toHaveLength(1));
            await runtime.stop();
            expect(noPublicWarnings(events)).toHaveLength(1);
            expect(noPublicWarnings(events)[0]).toContain("bridged networking");
            expect(noPublicWarnings(events)[0]).not.toContain("Docker");
            expect(announcedAddresses).toHaveBeenCalledTimes(PUBLIC_ANNOUNCE_ATTEMPTS);
        });

        it("adds the Docker fix inside a container", async () => {
            const { runtime, events } = await start({ announcedAddresses: async () => qemuVm, detectContainer: async () => true });
            await vi.waitFor(() => expect(noPublicWarnings(events)).toHaveLength(1));
            await runtime.stop();
            expect(noPublicWarnings(events)[0]).toContain("--network host");
        });

        it("stays quiet once a public address appears, as UPnP and peers fill them in", async () => {
            let reads = 0;
            const announcedAddresses = vi.fn(async () =>
                ++reads > 3 ? [...qemuVm, `/ip4/93.184.216.34/udp/4001/quic-v1/p2p/${peerId}`] : qemuVm
            );
            const { runtime, events } = await start({ announcedAddresses });
            await vi.waitFor(() => expect(announcedAddresses).toHaveBeenCalledTimes(4));
            await new Promise((resolve) => setTimeout(resolve, 50));
            await runtime.stop();
            expect(announcedAddresses).toHaveBeenCalledTimes(4);
            expect(noPublicWarnings(events)).toEqual([]);
        });

        it("stays quiet when kubo never answers, which says nothing about its addresses", async () => {
            const announcedAddresses = vi.fn(async () => undefined);
            const { runtime, events } = await start({ announcedAddresses });
            await vi.waitFor(() => expect(announcedAddresses).toHaveBeenCalledTimes(PUBLIC_ANNOUNCE_ATTEMPTS));
            await runtime.stop();
            expect(noPublicWarnings(events)).toEqual([]);
        });

        it("reports nothing if the daemon stops while waiting", async () => {
            const { runtime, events } = await start({ announcedAddresses: async () => qemuVm, browserAddressRetryMs: 60_000 });
            await runtime.stop();
            expect(noPublicWarnings(events)).toEqual([]);
        });

        it("runs on a node setup manages too", async () => {
            const context = await setup(baseConfig(), { browserAddressRetryMs: 1, announcedAddresses: async () => qemuVm });
            await context.runtime.start();
            await vi.waitFor(() => expect(noPublicWarnings(context.events)).toHaveLength(1));
            await context.runtime.stop();
        });
    });

    describe("a node nobody has decided about (#225)", () => {
        const peerId = "12D3KooWKWyr2rBUftSL2mq8ESvrXCAoB12AFMeqfRskkn7dP6J2";
        const wss = "/ip4/93.184.216.34/tcp/443/tls/ws";
        const announced = async () => ({ peerId, addresses: [`${wss}/p2p/${peerId}`] });
        const warnings = (events: string[]) => events.filter((event) => event.startsWith("warn:"));
        const successes = (events: string[]) => events.filter((event) => event.startsWith("log:") && event.includes(wss));
        const undecided = async (overrides: Partial<RuntimeDependencies> = {}) => {
            const context = await setup(undefined, { browserAddressRetryMs: 1, ...overrides });
            await fs.writeFile(path.join(context.kuboRepoPath, "config"), kuboConfigWithAutoTls({ Enabled: false }));
            return context;
        };

        it("reminds again on the hourly check, not only at start", async () => {
            const { runtime, events, advance } = await undecided();
            await runtime.start();
            advance(UNDECIDED_RECHECK_INTERVAL_MS);
            await runtime.recheckUndecided();
            advance(UNDECIDED_RECHECK_INTERVAL_MS);
            await runtime.recheckUndecided();
            await runtime.stop();
            expect(warnings(events)).toEqual(Array(3).fill(`warn: ${NOT_CONFIGURED_MESSAGE}. ${STATUS_HINT}`));
        });

        it("checks once an hour", () => expect(UNDECIDED_RECHECK_INTERVAL_MS).toBe(60 * 60_000));

        it("stops reminding once setup writes a config", async () => {
            const { runtime, events, dataPath } = await undecided();
            await runtime.start();
            await writeReachabilityConfig(dataPath, baseConfig({ enabled: false }));
            await runtime.recheckUndecided();
            await runtime.stop();
            expect(warnings(events)).toHaveLength(1);
        });

        it("stops reminding once the operator declines", async () => {
            const { runtime, events, dataPath } = await undecided();
            await runtime.start();
            await writeReachabilityDeclined(dataPath);
            await runtime.recheckUndecided();
            await runtime.stop();
            expect(warnings(events)).toHaveLength(1);
        });

        it("says once at start that a declined node is off, and never checks or warns", async () => {
            const dialAddress = vi.fn(async () => ({ peerId }));
            const { runtime, events, dataPath } = await undecided({ kuboIdentity: announced, dialAddress });
            await writeReachabilityDeclined(dataPath);
            await runtime.start();
            await runtime.recheckUndecided();
            await runtime.stop();
            expect(events).toEqual([`log: ${DECLINED_MESSAGE}`]);
            expect(dialAddress).not.toHaveBeenCalled();
        });

        it("logs a working address only when that changes, and warns each hour it does not work", async () => {
            const outcomes = [true, true, false, false, true];
            const dialAddress = async () => {
                if (!outcomes.shift()) throw new Error("connection refused");
                return { peerId };
            };
            const { runtime, events } = await undecided({ kuboIdentity: announced, dialAddress, localIps: ["93.184.216.34"] });
            await runtime.start();
            await vi.waitFor(() => expect(successes(events)).toHaveLength(1));
            for (let check = 0; check < 4; check++) await runtime.recheckUndecided();
            await runtime.stop();
            expect(events.map((event) => (event.startsWith("warn:") ? "warn" : event.includes(wss) ? "ok" : event))).toEqual(["ok", "warn", "warn", "ok"]);
        });

        it("makes one attempt on the hourly check, without waiting for AutoTLS", async () => {
            let dials = 0;
            const kuboIdentity = vi.fn(async () => ({ peerId, addresses: [] as string[] }));
            const { runtime, events, kuboRepoPath } = await undecided({ kuboIdentity, dialAddress: async () => (dials++, { peerId }) });
            await runtime.start();
            await fs.writeFile(path.join(kuboRepoPath, "config"), kuboConfigWithAutoTls({ Enabled: true }));
            kuboIdentity.mockClear();
            await runtime.recheckUndecided();
            await runtime.stop();
            expect(kuboIdentity.mock.calls.length).toBeLessThanOrEqual(2);
            expect(warnings(events)).toEqual(Array(2).fill(`warn: ${NOT_CONFIGURED_MESSAGE}. ${STATUS_HINT}`));
            expect(dials).toBe(0);
        });

        it("leaves the hourly check to the startup check while that still waits for AutoTLS", async () => {
            const kuboIdentity = vi.fn(async () => ({ peerId, addresses: [] as string[] }));
            const context = await setup(undefined, { kuboIdentity, browserAddressRetryMs: 60_000 });
            await fs.writeFile(path.join(context.kuboRepoPath, "config"), kuboConfigWithAutoTls({ Enabled: true }));
            await context.runtime.start();
            const calls = kuboIdentity.mock.calls.length;
            await context.runtime.recheckUndecided();
            expect(kuboIdentity.mock.calls.length).toBe(calls);
            await context.runtime.stop();
            expect(warnings(context.events)).toEqual([]);
        });

        it("ends the startup wait for AutoTLS once the operator declines, and reports nothing", async () => {
            const context: { dataPath?: string } = {};
            let reads = 0;
            const kuboIdentity = async () => {
                if (++reads === 3) await writeReachabilityDeclined(context.dataPath!);
                return { peerId, addresses: [] };
            };
            const started = await setup(undefined, { kuboIdentity, browserAddressRetryMs: 1 });
            context.dataPath = started.dataPath;
            await fs.writeFile(path.join(started.kuboRepoPath, "config"), kuboConfigWithAutoTls({ Enabled: true }));
            await started.runtime.start();
            await vi.waitFor(() => expect(reads).toBeGreaterThanOrEqual(3));
            // Without the decline the wait would go on, one read per millisecond.
            await new Promise((resolve) => setTimeout(resolve, 200));
            expect(reads).toBeLessThan(10);
            await started.runtime.stop();
            expect(warnings(started.events)).toEqual([]);
        });

        it("does not recheck once stopped", async () => {
            const { runtime, events } = await undecided();
            await runtime.start();
            await runtime.stop();
            await runtime.recheckUndecided();
            expect(warnings(events)).toHaveLength(1);
        });
    });

    it("stays quiet when the operator disabled it", async () => {
        const { runtime, events } = await setup(baseConfig({ enabled: false }));
        await runtime.start();
        await runtime.stop();
        expect(events).toEqual([]);
    });

    it("logs the addresses and starts Caddy", async () => {
        const { runtime, events } = await setup(baseConfig());
        await runtime.start();
        expect(events).toContain(`log: Browser addresses: /ip4/${V4}/tcp/443/tls/ws`);
        expect(events).toContain("caddy start");
        await runtime.stop();
    });

    it("does not start Caddy for a WebTransport-only or proxy-only node", async () => {
        const { runtime, events } = await setup(baseConfig({ publicIps: [], announce: [], mode: "webtransport-only" }));
        await fs.writeFile(caddyfilePath((runtime as any).deps.dataPath), "{\n}\n");
        await runtime.start();
        expect(events).not.toContain("caddy start");
        await runtime.stop();
    });

    it("brings Caddy back after a crash", async () => {
        const { runtime, events, crashCaddy } = await setup(baseConfig());
        await runtime.start();
        crashCaddy();
        await runtime.watchCaddy();
        expect(events.filter((event) => event === "caddy start")).toHaveLength(2);
        await runtime.stop();
    });

    describe("the warning when Caddy exits", () => {
        const exitWarnings = (events: string[]) => events.filter((event) => event.includes("Caddy exited"));

        it("warns about a crash, naming Caddy's last output", async () => {
            const { runtime, events, crashCaddy } = await setup(baseConfig());
            await runtime.start();
            crashCaddy();
            expect(exitWarnings(events)).toHaveLength(1);
            await runtime.stop();
        });

        describe("when Caddy may not bind its port, as after an upgrade to a binary without the capability", () => {
            // Caddy's real last line for this failure, captured from an unprivileged run.
            const DENIED = '{"level":"error","msg":"loading initial config: loading new config: http app module: start: listening on :443: listen tcp :443: bind: permission denied"}';
            const crashDenied = async (overrides: Partial<RuntimeDependencies>) => {
                const { runtime, dataPath, events, crashCaddy } = await setup(baseConfig(), overrides);
                await runtime.start();
                crashCaddy(DENIED);
                await runtime.stop();
                return { warning: exitWarnings(events).join("\n"), dataPath };
            };

            it("names the fix for the binary now in use on Linux", async () => {
                const { warning, dataPath } = await crashDenied({ platform: "linux", detectContainer: async () => false });
                expect(warning).toContain(setcapCommand(caddyBinaryPath(dataPath, "linux")));
                expect(warning).toContain("ip_unprivileged_port_start");
            });

            it("does not suggest sudo inside a container", async () => {
                const { warning } = await crashDenied({ platform: "linux", detectContainer: async () => true });
                expect(warning).toContain("NET_BIND_SERVICE");
                expect(warning).not.toContain("sudo");
            });

            it("does not suggest Linux commands on another OS", async () => {
                const { warning } = await crashDenied({ platform: "darwin", detectContainer: async () => false });
                expect(warning).toContain("permission denied");
                expect(warning).not.toContain("setcap");
            });

            it("adds nothing for another failure", async () => {
                const { runtime, events, crashCaddy } = await setup(baseConfig(), { platform: "linux", detectContainer: async () => false });
                await runtime.start();
                crashCaddy('{"level":"error","msg":"listen tcp :443: bind: address already in use"}');
                await runtime.stop();
                expect(exitWarnings(events).join("\n")).not.toContain("setcap");
            });
        });

        it("stays quiet about a Caddy it stopped itself", async () => {
            const { runtime, dataPath, events, crashCaddy } = await setup(baseConfig());
            await runtime.start();
            await writeReachabilityConfig(dataPath, baseConfig({ enabled: false }));
            await runtime.watchCaddy();
            crashCaddy();
            expect(exitWarnings(events)).toEqual([]);
            await runtime.stop();
        });

        it("still warns about the next crash after stopping an adopted Caddy, which never reports an exit", async () => {
            const { runtime, dataPath, events, setCaddyUp, crashCaddy } = await setup(baseConfig());
            setCaddyUp(true);
            await runtime.watchCaddy();
            await writeReachabilityConfig(dataPath, baseConfig({ enabled: false }));
            await runtime.watchCaddy();
            await writeReachabilityConfig(dataPath, baseConfig());
            await runtime.watchCaddy();
            expect(events.filter((event) => event === "caddy start")).toHaveLength(1);
            crashCaddy();
            expect(exitWarnings(events)).toHaveLength(1);
            await runtime.stop();
        });
    });

    it("adopts a Caddy already holding the admin port, rather than starting a second", async () => {
        const { runtime, events } = await setup(baseConfig(), { caddy: { start: async () => void events2.push("start"), stop: async () => {}, reload: async () => void events2.push("reload"), isUp: async () => true } });
        const events2: string[] = [];
        await runtime.watchCaddy();
        await runtime.stop();
        expect(events2).toEqual(["reload"]);
        expect(events).toEqual([]);
    });

    it("starts one Caddy when checks overlap during a slow start", async () => {
        let starts = 0;
        let up = false;
        const { runtime } = await setup(baseConfig(), {
            caddy: {
                start: async () => {
                    starts++;
                    await new Promise((resolve) => setTimeout(resolve, 50));
                    up = true;
                },
                stop: async () => {},
                reload: async () => {},
                isUp: async () => up
            }
        });
        await Promise.all([runtime.watchCaddy(), runtime.watchCaddy(), runtime.watchCaddy()]);
        expect(starts).toBe(1);
    });

    it("keeps running when the first Caddy start fails, and tries again", async () => {
        let attempts = 0;
        const { runtime, events } = await setup(baseConfig(), {
            caddy: {
                start: async () => {
                    attempts++;
                    if (attempts === 1) throw new Error("download failed");
                },
                stop: async () => {},
                reload: async () => {},
                isUp: async () => false
            }
        });
        await runtime.start();
        expect(events.some((event) => event.includes("download failed"))).toBe(true);
        await runtime.watchCaddy();
        expect(attempts).toBe(2);
        await runtime.stop();
    });

    const caddyfileFor = (config: ReachabilityConfig, dataPath: string, domains: string[]) =>
        generateCaddyfile({ ips: config.publicIps, domains, wsPort: config.wsPort, adminPort: config.caddyAdminPort, dataDirectory: path.join(dataPath, "caddy"), acmeDirectory: config.acmeDirectory });

    it("does not add a proxy's name to the Caddyfile on an IP change, which would make Caddy order a certificate for it forever", async () => {
        const proxied = "/dns4/proxy.example/tcp/443/tls/ws";
        const config = baseConfig({ domain: "proxy.example", domainForced: true, announce: [`/ip4/${V4}/tcp/443/tls/ws`, proxied], externalAnnounce: [proxied], mode: "ip+reverse-proxy" });
        const { runtime, dataPath, setDerived } = await setup(config);
        // What setup leaves after the name's own issuance failed: "keep only what worked".
        await fs.writeFile(caddyfilePath(dataPath), caddyfileFor(config, dataPath, []));
        setDerived([V4_NEW]);
        await runtime.runChecks();
        await runtime.runChecks();
        const caddyfile = await fs.readFile(caddyfilePath(dataPath), "utf-8");
        expect(caddyfile).toContain(`https://${V4_NEW}`);
        expect(caddyfile).not.toContain("https://proxy.example");
        expect((await readReachabilityConfig(dataPath))!.announce).toEqual([`/ip4/${V4_NEW}/tcp/443/tls/ws`, proxied]);
    });

    it("keeps the site of a forced domain that did get its own certificate through an IP change", async () => {
        const address = "/dns4/proxy.example/tcp/443/tls/ws";
        const config = baseConfig({ domain: "proxy.example", domainForced: true, announce: [`/ip4/${V4}/tcp/443/tls/ws`, address], externalAnnounce: [address], mode: "ip+domain+reverse-proxy" });
        const { runtime, dataPath, setDerived } = await setup(config);
        await fs.writeFile(caddyfilePath(dataPath), caddyfileFor(config, dataPath, ["proxy.example"]));
        setDerived([V4_NEW]);
        await runtime.runChecks();
        await runtime.runChecks();
        expect(await fs.readFile(caddyfilePath(dataPath), "utf-8")).toContain("https://proxy.example");
    });

    it("keeps a dropped domain in the Caddyfile through an IP change, so it can recover", async () => {
        const domainAddress = "/dns4/node.example/tcp/443/tls/ws";
        const config = baseConfig({ domain: "node.example", announce: [`/ip4/${V4}/tcp/443/tls/ws`], droppedAnnounce: [domainAddress], mode: "ip" });
        const { runtime, dataPath, setDerived, setRecords } = await setup(config);
        await fs.writeFile(caddyfilePath(dataPath), caddyfileFor(config, dataPath, ["node.example"]));
        setRecords({ v4: [], v6: [] });
        setDerived([V4_NEW]);
        await runtime.runChecks();
        await runtime.runChecks();
        expect(await fs.readFile(caddyfilePath(dataPath), "utf-8")).toContain("https://node.example");
    });

    it("notices an adopted Caddy stopping, and starts its own", async () => {
        const { runtime, events, setCaddyUp } = await setup(baseConfig());
        setCaddyUp(true);
        await runtime.watchCaddy();
        expect(events).not.toContain("caddy start");
        setCaddyUp(false);
        await runtime.watchCaddy();
        expect(events).toContain("caddy start");
        await runtime.stop();
    });

    it("does not lose the address when no certificate can be issued after an IP change, and retries after the wait", async () => {
        let issue = false;
        const { runtime, dataPath, events, setDerived, advance } = await setup(baseConfig(), { waitForIssuance: async (_config, names) => (issue ? names : []) });
        const before = await fs.readFile(caddyfilePath(dataPath), "utf-8");
        setDerived([V4_NEW]);
        await runtime.runChecks();
        await runtime.runChecks();
        expect((await readReachabilityConfig(dataPath))!.publicIps).toEqual([V4]);
        expect(await fs.readFile(caddyfilePath(dataPath), "utf-8")).toBe(before);
        expect(events).not.toContain("restart kubo");

        issue = true;
        advance(60 * 60_000);
        await runtime.runChecks();
        await runtime.runChecks();
        expect((await readReachabilityConfig(dataPath))!.publicIps).toEqual([V4_NEW]);
    });

    describe("a moved address that cannot get a certificate at all", () => {
        const HOUR = 60 * 60_000;
        const movedAndFailing = async () => {
            const attempts: string[][] = [];
            const state = { issues: false };
            const context = await setup(baseConfig(), {
                waitForIssuance: async (_config, names) => {
                    attempts.push(names);
                    return state.issues ? names : [];
                }
            });
            context.setDerived([V4_NEW]);
            const checks = async (count: number) => {
                for (let i = 0; i < count; i++) {
                    await context.runtime.runChecks();
                    context.advance(CHECK_INTERVAL_MS);
                }
            };
            return { ...context, attempts, state, checks };
        };
        const failureWarnings = (events: string[]) => events.filter((event) => event.startsWith("warn:") && event.includes("No certificate could be issued"));

        // Let's Encrypt allows 5 failed validations per identifier per hour, and retrying every other
        // check is 6: the node would lock itself out past the moment the operator fixes its forwarding.
        it("orders at most once an hour, and waits longer after each failure", async () => {
            const { attempts, checks, advance, events } = await movedAndFailing();
            await checks(2);
            expect(attempts).toEqual([[V4_NEW]]);
            await checks(10);
            expect(attempts, "retried inside the first hour").toHaveLength(1);
            expect(failureWarnings(events)).toHaveLength(1);

            advance(HOUR);
            await checks(2);
            expect(attempts).toHaveLength(2);
            advance(HOUR);
            await checks(2);
            expect(attempts, "the wait did not grow after a second failure").toHaveLength(2);
            advance(HOUR);
            await checks(2);
            expect(attempts).toHaveLength(3);
        });

        it("tells the operator how long it waits and how not to", async () => {
            const { checks, events } = await movedAndFailing();
            await checks(2);
            expect(failureWarnings(events)[0]).toMatch(/try again in 1 h.*bitsocial reachability setup/);
        });

        it("keeps serving the stored address during the wait", async () => {
            const { checks, dataPath, events } = await movedAndFailing();
            const before = await fs.readFile(caddyfilePath(dataPath), "utf-8");
            await checks(6);
            expect((await readReachabilityConfig(dataPath))!.publicIps).toEqual([V4]);
            expect(await fs.readFile(caddyfilePath(dataPath), "utf-8")).toBe(before);
            expect(events).not.toContain("restart kubo");
        });

        it("stops waiting once setup got a certificate for a new address", async () => {
            const { attempts, checks, dataPath, setDerived } = await movedAndFailing();
            await checks(2);
            await writeReachabilityConfig(dataPath, { ...(await readReachabilityConfig(dataPath))!, publicIps: [V4_NEW] });
            setDerived([V4_NEW, "93.184.216.36"]);
            await checks(1);
            setDerived(["93.184.216.36"]);
            await checks(2);
            expect(attempts.at(-1)).toEqual(["93.184.216.36"]);
        });

        it("starts the wait from the beginning after a success", async () => {
            const { attempts, checks, advance, dataPath, state, setDerived } = await movedAndFailing();
            await checks(2);
            state.issues = true;
            advance(HOUR);
            await checks(2);
            expect((await readReachabilityConfig(dataPath))!.publicIps).toEqual([V4_NEW]);

            state.issues = false;
            setDerived(["93.184.216.36"]);
            const before = attempts.length;
            await checks(2);
            expect(attempts).toHaveLength(before + 1);
            advance(HOUR);
            await checks(2);
            expect(attempts, "a success should have reset the wait to 1 hour").toHaveLength(before + 2);
        });
    });

    describe("stopping while an IP change waits for its certificate", () => {
        // The real wait, which polls for 90 s, with a certificate that never comes.
        const stoppedDuringWait = async () => {
            const context = await setup(baseConfig());
            delete context.deps.waitForIssuance;
            const before = await fs.readFile(caddyfilePath(context.dataPath), "utf-8");
            context.setDerived([V4_NEW]);
            await context.runtime.runChecks();
            void context.runtime.runChecks();
            await vi.waitFor(async () => expect(await fs.readFile(caddyfilePath(context.dataPath), "utf-8")).toContain(V4_NEW), { timeout: 5000 });
            const outcome = await Promise.race([
                context.runtime.stop().then(() => "stopped"),
                new Promise((resolve) => setTimeout(() => resolve("still waiting"), 10_000))
            ]);
            return { ...context, before, outcome };
        };

        it("does not hold up the daemon's shutdown", async () => {
            expect((await stoppedDuringWait()).outcome).toBe("stopped");
        }, 20_000);

        it("does not leave an address without a certificate for the next start, or report a failure that did not happen", async () => {
            const { dataPath, before, events } = await stoppedDuringWait();
            expect(await fs.readFile(caddyfilePath(dataPath), "utf-8")).toBe(before);
            expect((await readReachabilityConfig(dataPath))!.publicIps).toEqual([V4]);
            expect(events.filter((event) => event.includes("No certificate could be issued"))).toEqual([]);
        }, 20_000);
    });

    describe("a family that cannot get a certificate", () => {
        const HOUR = 60 * 60_000;
        const failingV6 = async () => {
            const attempts: string[][] = [];
            const state = { v6Issues: false };
            const context = await setup(baseConfig(), {
                waitForIssuance: async (_config, names) => {
                    attempts.push(names);
                    return names.filter((ip) => ip !== V6 || state.v6Issues);
                }
            });
            context.setDerived([V4, V6]);
            const checks = async (count: number) => {
                for (let i = 0; i < count; i++) {
                    await context.runtime.runChecks();
                    context.advance(CHECK_INTERVAL_MS);
                }
            };
            return { ...context, attempts, state, checks };
        };

        it("backs off instead of asking the CA again on every check", async () => {
            const { attempts, checks, advance, dataPath, state } = await failingV6();
            await checks(2);
            expect(attempts).toEqual([[V4, V6]]);
            await checks(6);
            expect(attempts, "retried inside the first hour").toHaveLength(1);

            advance(HOUR);
            await checks(2);
            expect(attempts).toHaveLength(2);
            advance(HOUR);
            await checks(2);
            expect(attempts, "the wait did not grow after a second failure").toHaveLength(2);
            advance(HOUR);
            await checks(2);
            expect(attempts).toHaveLength(3);

            state.v6Issues = true;
            advance(4 * HOUR);
            await checks(2);
            expect((await readReachabilityConfig(dataPath))!.publicIps).toEqual([V4, V6]);
        });

        it("does not report a move or touch kubo when nothing moved", async () => {
            const { checks, events, dataPath } = await failingV6();
            await checks(2);
            expect(events.filter((event) => event.includes("Public address changed"))).toEqual([]);
            expect(events).not.toContain("restart kubo");
            expect((await readReachabilityConfig(dataPath))!.publicIps).toEqual([V4]);
            expect(await fs.readFile(caddyfilePath(dataPath), "utf-8")).not.toContain("2606:4700");
        });

        it("follows a held address again once setup got that family a certificate", async () => {
            const { attempts, checks, dataPath, setDerived } = await failingV6();
            await checks(2);
            await writeReachabilityConfig(dataPath, { ...(await readReachabilityConfig(dataPath))!, publicIps: [V4, V6] });
            setDerived([V4, V6_NEW]);
            await checks(2);
            expect(attempts.at(-1)).toEqual([V4, V6_NEW]);
        });
    });

    it("does not undo a disable that lands during an IP change", async () => {
        const context: { dataPath?: string; kuboRepoPath?: string } = {};
        const { runtime, dataPath, kuboRepoPath, setDerived } = await setup(baseConfig(), {
            waitForIssuance: async (_config, names) => {
                const current = (await readReachabilityConfig(context.dataPath!))!;
                await applyKuboConfig(current, { dataPath: context.dataPath!, kuboRepoPath: context.kuboRepoPath! }, false);
                return names;
            }
        });
        context.dataPath = dataPath;
        context.kuboRepoPath = kuboRepoPath;
        setDerived([V4_NEW]);
        await runtime.runChecks();
        await runtime.runChecks();
        expect((await readReachabilityConfig(dataPath))!.enabled).toBe(false);
        expect(await kuboAnnounce(kuboRepoPath)).toEqual([]);
    });

    describe("mode follows the announced addresses (#221)", () => {
        const IP_ADDRESS = `/ip4/${V4}/tcp/443/tls/ws`;
        const DOMAIN_ADDRESS = "/dns4/node.example/tcp/443/tls/ws";
        const PROXIED = "/dns4/proxy.example/tcp/443/tls/ws";
        const modeLine = (from: string, to: string) => `log: Reachability mode is now "${to}" (was "${from}") to match the announced addresses.`;

        it("adds the domain to the mode when a dropped domain is announced again", async () => {
            const { runtime, dataPath, events } = await setup(baseConfig({ domain: "node.example", mode: "ip", droppedAnnounce: [DOMAIN_ADDRESS] }));
            await runtime.runChecks();
            const config = (await readReachabilityConfig(dataPath))!;
            expect(config.announce).toEqual([IP_ADDRESS, DOMAIN_ADDRESS]);
            expect(config.mode).toBe("ip+domain");
            expect(events).toContain(modeLine("ip", "ip+domain"));
        });

        it("removes the domain from the mode when the daemon drops it", async () => {
            const { runtime, dataPath, events, setRecords, advance } = await setup(baseConfig({ domain: "node.example", mode: "ip+domain", announce: [IP_ADDRESS, DOMAIN_ADDRESS] }));
            setRecords({ v4: [], v6: [] });
            await runtime.runChecks();
            advance(STALE_NAME_DROP_AFTER_MS);
            await runtime.runChecks();
            const config = (await readReachabilityConfig(dataPath))!;
            expect(config.announce).toEqual([IP_ADDRESS]);
            expect(config.mode).toBe("ip");
            expect(events).toContain(modeLine("ip+domain", "ip"));
        });

        it("is webtransport-only once a proxy-only node's address is dropped", async () => {
            const { runtime, dataPath, setRecords, advance } = await setup(baseConfig({ mode: "reverse-proxy", publicIps: [], announce: [PROXIED], externalAnnounce: [PROXIED] }));
            setRecords({ v4: [], v6: [] });
            await runtime.runChecks();
            advance(STALE_NAME_DROP_AFTER_MS);
            await runtime.runChecks();
            expect((await readReachabilityConfig(dataPath))!.mode).toBe("webtransport-only");
        });

        it("corrects a mode that is already wrong, without touching kubo", async () => {
            const { runtime, dataPath, kuboRepoPath, events } = await setup(baseConfig({ domain: "node.example", mode: "ip", announce: [IP_ADDRESS, DOMAIN_ADDRESS] }));
            const kuboBefore = await fs.readFile(path.join(kuboRepoPath, "config"), "utf-8");
            await runtime.runChecks();
            expect((await readReachabilityConfig(dataPath))!.mode).toBe("ip+domain");
            expect(events).toContain(modeLine("ip", "ip+domain"));
            expect(events).not.toContain("restart kubo");
            expect(await fs.readFile(path.join(kuboRepoPath, "config"), "utf-8")).toBe(kuboBefore);
        });

        it("logs nothing about the mode while it matches", async () => {
            const { runtime, dataPath, events } = await setup(baseConfig());
            await runtime.runChecks();
            expect((await readReachabilityConfig(dataPath))!.mode).toBe("ip");
            expect(events.some((event) => event.includes("Reachability mode"))).toBe(false);
        });

        it("keeps the mode right through an IP change", async () => {
            const { runtime, dataPath, setDerived } = await setup(baseConfig({ domain: "node.example", mode: "ip+domain", announce: [IP_ADDRESS, DOMAIN_ADDRESS] }));
            setDerived([V4_NEW]);
            await runtime.runChecks();
            await runtime.runChecks();
            const config = (await readReachabilityConfig(dataPath))!;
            expect(config.announce).toEqual([`/ip4/${V4_NEW}/tcp/443/tls/ws`, DOMAIN_ADDRESS]);
            expect(config.mode).toBe("ip+domain");
        });

        // The announced addresses cannot say whether a forced name that is also a proxy address got its own
        // certificate. Setup gives it a site in the Caddyfile only if it did, so that decides.
        const forcedProxyDomain = (mode: "ip+reverse-proxy" | "ip+domain+reverse-proxy") =>
            baseConfig({ domain: "proxy.example", domainForced: true, mode, announce: [IP_ADDRESS, PROXIED], externalAnnounce: [PROXIED] });
        const serveSites = (config: ReachabilityConfig, dataPath: string, domains: string[]) =>
            fs.writeFile(
                caddyfilePath(dataPath),
                generateCaddyfile({ ips: config.publicIps, domains, wsPort: config.wsPort, adminPort: config.caddyAdminPort, dataDirectory: path.join(dataPath, "caddy"), acmeDirectory: config.acmeDirectory })
            );

        it.each([
            ["ip+reverse-proxy", []],
            ["ip+domain+reverse-proxy", ["proxy.example"]]
        ] as const)("keeps setup's %s for a forced domain the proxy also answers for", async (mode, sites) => {
            const config = forcedProxyDomain(mode);
            const { runtime, dataPath, events } = await setup(config);
            await serveSites(config, dataPath, [...sites]);
            await runtime.runChecks();
            expect((await readReachabilityConfig(dataPath))!.mode).toBe(mode);
            expect(events.some((event) => event.includes("Reachability mode"))).toBe(false);
        });

        it.each([
            ["ip+reverse-proxy", []],
            ["ip+domain+reverse-proxy", ["proxy.example"]]
        ] as const)("gives a forced domain the proxy also answers for its %s back after a drop and restore", async (mode, sites) => {
            const config = forcedProxyDomain(mode);
            const { runtime, dataPath, setRecords, advance } = await setup(config);
            await serveSites(config, dataPath, [...sites]);
            setRecords({ v4: [], v6: [] });
            await runtime.runChecks();
            advance(STALE_NAME_DROP_AFTER_MS);
            await runtime.runChecks();
            expect((await readReachabilityConfig(dataPath))!.mode).toBe("ip");
            setRecords({ v4: ["198.51.100.7"], v6: [] });
            advance(5 * 60_000);
            await runtime.runChecks();
            const restored = (await readReachabilityConfig(dataPath))!;
            expect(restored.announce).toEqual([IP_ADDRESS, PROXIED]);
            expect(restored.mode).toBe(mode);
        });

        it("does not put back an old config that setup replaced while the mode was being corrected", async () => {
            const replaced = baseConfig({ mode: "ip+domain", domain: "other.example", announce: [IP_ADDRESS, "/dns4/other.example/tcp/443/tls/ws"] });
            const { runtime, dataPath } = await setup(baseConfig({ domain: "node.example", mode: "ip", announce: [IP_ADDRESS, DOMAIN_ADDRESS] }));
            // Stands in for setup writing between the check's read and its repair write.
            vi.spyOn(runtime as any, "readConfig").mockImplementationOnce(async () => {
                const current = await readReachabilityConfig(dataPath);
                await writeReachabilityConfig(dataPath, replaced);
                return current;
            });
            await runtime.runChecks();
            const config = (await readReachabilityConfig(dataPath))!;
            expect(config.domain).toBe("other.example");
            expect(config.announce).toEqual(replaced.announce);
        });

        it("does not rewrite a disabled config", async () => {
            const { runtime, dataPath } = await setup(baseConfig({ enabled: false, domain: "node.example", mode: "ip", announce: [IP_ADDRESS, DOMAIN_ADDRESS] }));
            await runtime.runChecks();
            expect((await readReachabilityConfig(dataPath))!.mode).toBe("ip");
        });
    });

    describe("router leases", () => {
        const fakeRouter = () => {
            const calls: string[] = [];
            return {
                calls,
                router: {
                    externalIp: async () => V4,
                    mapPorts: async () => (calls.push("map"), { mapped: ["TCP 443"], refused: [] }),
                    release: async () => void calls.push("release")
                }
            };
        };
        const natDeps = (router: ReturnType<typeof fakeRouter>["router"]) => ({ discoverRouter: async () => router, hasPublicIpv4Interface: () => false, lanIpv4: () => "192.168.1.5" });

        it("asks for the forwards at daemon start, since setup's lease may have expired by then", async () => {
            const { calls, router } = fakeRouter();
            const { runtime } = await setup(baseConfig(), natDeps(router));
            await runtime.start();
            await runtime.leasesSettled();
            expect(calls).toContain("map");
            await runtime.stop();
        });

        it("sets nothing up when stopped during the first start, which can spend minutes downloading Caddy", async () => {
            const { calls, router } = fakeRouter();
            let finishStart = () => {};
            let starting = false;
            const { runtime } = await setup(baseConfig(), {
                ...natDeps(router),
                caddy: {
                    start: async () => {
                        starting = true;
                        await new Promise<void>((resolve) => (finishStart = resolve));
                    },
                    stop: async () => {},
                    reload: async () => {},
                    isUp: async () => false
                }
            });
            const started = runtime.start();
            await vi.waitFor(() => expect(starting).toBe(true));
            const stopped = runtime.stop();
            finishStart();
            await Promise.all([started, stopped]);
            await runtime.leasesSettled();
            expect(calls).not.toContain("map");
            expect((runtime as any).timers).toEqual([]);
        });

        it("does not ask the router for forwards once stopped", async () => {
            const { calls, router } = fakeRouter();
            const { runtime } = await setup(baseConfig(), natDeps(router));
            await runtime.stop();
            await runtime.refreshLeases();
            expect(calls).not.toContain("map");
        });

        it("does not touch the router on a machine with a public IPv4", async () => {
            const { calls, router } = fakeRouter();
            const { runtime } = await setup(baseConfig(), { ...natDeps(router), hasPublicIpv4Interface: () => true });
            await runtime.refreshLeases();
            expect(calls).toEqual([]);
        });

        it("releases the forwards instead of renewing them once disabled", async () => {
            const { calls, router } = fakeRouter();
            const { runtime, dataPath } = await setup(baseConfig(), natDeps(router));
            await runtime.refreshLeases();
            await writeReachabilityConfig(dataPath, baseConfig({ enabled: false }));
            calls.length = 0;
            await runtime.refreshLeases();
            expect(calls).toEqual(["release"]);
            await runtime.refreshLeases();
            expect(calls).toEqual(["release"]);
        });
    });

    it("reloads when the Caddyfile changes on a running daemon", async () => {
        const { runtime, dataPath, events } = await setup(baseConfig());
        await runtime.start();
        await runtime.watchCaddy();
        expect(events).not.toContain("caddy reload");
        await fs.writeFile(caddyfilePath(dataPath), `{\n}\n\nhttps://${V4_NEW} {\n}\n`);
        await runtime.watchCaddy();
        expect(events).toContain("caddy reload");
        await runtime.stop();
    });

    it("stops Caddy when disabled on a running daemon", async () => {
        const { runtime, dataPath, events } = await setup(baseConfig());
        await runtime.start();
        await writeReachabilityConfig(dataPath, baseConfig({ enabled: false }));
        await runtime.watchCaddy();
        expect(events).toContain("caddy stop");
        await runtime.stop();
    });

    it("waits for a second reading before acting on an IP change, then moves everything", async () => {
        const { runtime, dataPath, kuboRepoPath, events, setDerived } = await setup(baseConfig());
        await runtime.start();
        setDerived([V4_NEW]);
        await runtime.runChecks();
        expect(events).not.toContain("restart kubo");

        await runtime.runChecks();
        expect(events).toContain("restart kubo");
        expect(events).toContain("caddy reload");
        expect(await fs.readFile(caddyfilePath(dataPath), "utf-8")).toContain(V4_NEW);
        const newAddress = `/ip4/${V4_NEW}/tcp/443/tls/ws`;
        expect(await kuboAnnounce(kuboRepoPath)).toContain(newAddress);
        expect((await readReachabilityConfig(dataPath))!).toMatchObject({ publicIps: [V4_NEW], announce: [newAddress] });
        await runtime.stop();
    });

    it("ignores one odd reading", async () => {
        const { runtime, events, setDerived } = await setup(baseConfig());
        setDerived([V4_NEW]);
        await runtime.runChecks();
        setDerived([V4]);
        await runtime.runChecks();
        await runtime.runChecks();
        expect(events).not.toContain("restart kubo");
    });

    it("keeps a domain's address through an IP change", async () => {
        const domainAddress = "/dns4/node.example/tcp/443/tls/ws";
        const { runtime, dataPath, setDerived, setRecords } = await setup(baseConfig({ domain: "node.example", announce: [`/ip4/${V4}/tcp/443/tls/ws`, domainAddress], mode: "ip+domain" }));
        setRecords({ v4: [V4_NEW], v6: [] });
        setDerived([V4_NEW]);
        await runtime.runChecks();
        await runtime.runChecks();
        expect((await readReachabilityConfig(dataPath))!.announce).toEqual([`/ip4/${V4_NEW}/tcp/443/tls/ws`, domainAddress]);
    });

    describe("stale name", () => {
        const domainAddress = "/dns4/node.example/tcp/443/tls/ws";
        const domainConfig = () => baseConfig({ domain: "node.example", announce: [`/ip4/${V4}/tcp/443/tls/ws`, domainAddress], mode: "ip+domain" });

        it("warns hourly, drops at 24 hours, and restores on recovery", async () => {
            const { runtime, dataPath, kuboRepoPath, events, advance, setRecords } = await setup(domainConfig());
            setRecords({ v4: [], v6: [] });
            await runtime.runChecks();
            const warnings = () => events.filter((event) => event.startsWith("warn:") && event.includes("has not pointed")).length;
            expect(warnings()).toBe(1);

            advance(30 * 60_000);
            await runtime.runChecks();
            expect(warnings()).toBe(1);

            advance(31 * 60_000);
            await runtime.runChecks();
            expect(warnings()).toBe(2);
            expect((await readReachabilityConfig(dataPath))!.announce).toContain(domainAddress);

            advance(24 * 60 * 60_000);
            await runtime.runChecks();
            let config = (await readReachabilityConfig(dataPath))!;
            expect(config.announce).not.toContain(domainAddress);
            expect(config.droppedAnnounce).toEqual([domainAddress]);
            expect(await kuboAnnounce(kuboRepoPath)).not.toContain(domainAddress);
            expect(events).toContain("restart kubo");
            expect((await readReachabilityRuntimeStatus(dataPath))!.domains!["node.example"]).toMatchObject({ ok: false, droppedFromAnnounce: true });

            setRecords({ v4: [V4], v6: [] });
            await runtime.runChecks();
            config = (await readReachabilityConfig(dataPath))!;
            expect(config.announce).toContain(domainAddress);
            expect(config.droppedAnnounce).toBeUndefined();
            expect(await kuboAnnounce(kuboRepoPath)).toContain(domainAddress);
        });

        it("does not announce a name twice when setup already restored it", async () => {
            const { runtime, dataPath, setRecords, advance } = await setup(domainConfig());
            setRecords({ v4: [], v6: [] });
            await runtime.runChecks();
            advance(25 * 60 * 60_000);
            await runtime.runChecks();
            const dropped = (await readReachabilityConfig(dataPath))!;
            // What rerunning setup does once DNS is fixed: the address is back, and the status file is behind.
            await writeReachabilityConfig(dataPath, { ...dropped, announce: [...dropped.announce, domainAddress] });
            setRecords({ v4: [V4], v6: [] });
            await runtime.runChecks();
            expect((await readReachabilityConfig(dataPath))!.announce.filter((address) => address === domainAddress)).toHaveLength(1);
        });

        describe("announced again by setup while still broken", () => {
            const droppedThenReannounced = async () => {
                const context = await setup(domainConfig());
                context.setRecords({ v4: [], v6: [] });
                await context.runtime.runChecks();
                context.advance(25 * 60 * 60_000);
                await context.runtime.runChecks();
                // What buildConfig stores when setup announces the address again: it leaves droppedAnnounce too.
                const { droppedAnnounce: _dropped, ...config } = (await readReachabilityConfig(context.dataPath))!;
                await writeReachabilityConfig(context.dataPath, { ...config, announce: [...config.announce, domainAddress] });
                return context;
            };

            it("gets a fresh 24 hours rather than being dropped at the next check", async () => {
                const { runtime, dataPath, advance } = await droppedThenReannounced();
                await runtime.runChecks();
                advance(60 * 60_000);
                await runtime.runChecks();
                expect((await readReachabilityConfig(dataPath))!.announce).toContain(domainAddress);
                expect((await readReachabilityRuntimeStatus(dataPath))!.domains!["node.example"]!.droppedFromAnnounce).toBeUndefined();
            });

            it("is dropped again if it stays broken, rather than staying announced forever", async () => {
                const { runtime, dataPath, advance } = await droppedThenReannounced();
                await runtime.runChecks();
                advance(25 * 60 * 60_000);
                await runtime.runChecks();
                const config = (await readReachabilityConfig(dataPath))!;
                expect(config.announce).not.toContain(domainAddress);
                expect(config.droppedAnnounce).toEqual([domainAddress]);
            });
        });

        it("restores a dropped name that recovers even if the status file was lost", async () => {
            const { runtime, dataPath } = await setup(baseConfig({ domain: "node.example", announce: [`/ip4/${V4}/tcp/443/tls/ws`], droppedAnnounce: [domainAddress], mode: "ip" }));
            await runtime.runChecks();
            expect((await readReachabilityConfig(dataPath))!.announce).toContain(domainAddress);
        });

        it("survives a daemon restart, so 24 hours is not reset", async () => {
            const { deps, runtime, dataPath, advance, setRecords } = await setup(domainConfig());
            setRecords({ v4: [], v6: [] });
            await runtime.runChecks();
            advance(25 * 60 * 60_000);
            await new ReachabilityRuntime(deps).runChecks();
            expect((await readReachabilityConfig(dataPath))!.droppedAnnounce).toEqual([domainAddress]);
        });

        it("does not treat a forced name pointing elsewhere as failing", async () => {
            const { runtime, events, setRecords } = await setup(baseConfig({ domain: "node.example", domainForced: true, announce: [domainAddress] }));
            setRecords({ v4: ["1.1.1.1"], v6: [] });
            await runtime.runChecks();
            expect(events.filter((event) => event.includes("has not pointed"))).toEqual([]);
        });
    });

    it("warns when a certificate has under 24 hours left, at most hourly", async () => {
        const { runtime, dataPath, events, advance } = await setup(baseConfig({ publicIps: ["203.0.113.7"], announce: [], acmeDirectory: "https://acme-v02.api.letsencrypt.org/directory" }), { derivePublicIps: async () => [] });
        const directory = path.join(dataPath, "reachability", "caddy-data", "certificates", "acme-v02.api.letsencrypt.org-directory", "203.0.113.7");
        await fs.mkdir(directory, { recursive: true });
        await fs.writeFile(path.join(directory, "203.0.113.7.crt"), CERTIFICATE_EXPIRING_2126);
        advance(Date.parse("2126-10-09T00:00:00Z") - Date.parse("2026-11-02T00:00:00Z"));
        await runtime.runChecks();
        await runtime.runChecks();
        expect(events.filter((event) => event.includes("hours left"))).toHaveLength(1);
    });

    it("runs a damaged config past the daemon instead of throwing", async () => {
        const { runtime, dataPath, events } = await setup();
        await fs.writeFile(path.join(reachabilityDir(dataPath), "config.json"), "{ broken");
        await runtime.start();
        await runtime.stop();
        expect(events.some((event) => event.includes("Reachability is not running"))).toBe(true);
    });

    // Issue #283: an address that passed setup can become too slow for browsers hours later, and nothing said so.
    describe("the periodic check of announced WSS addresses", () => {
        const peerId = "12D3KooWKWyr2rBUftSL2mq8ESvrXCAoB12AFMeqfRskkn7dP6J2";
        const funnel = "/dns4/machine.tailnet.ts.net/tcp/443/tls/ws";
        const own = `/ip4/${V4}/tcp/443/tls/ws`;
        const funnelNode = (overrides: Partial<ReachabilityConfig> = {}) => baseConfig({ mode: "reverse-proxy", announce: [funnel], externalAnnounce: [funnel], publicIps: [], ...overrides });
        const kuboIdentity = async () => ({ peerId, addresses: [] as string[] });
        const tailscaleStatus = (now: number) =>
            JSON.stringify({
                BackendState: "Running",
                Peer: { a: { HostName: "funnel-ingress-node", Tags: ["tag:ingress"], TailscaleIPs: ["fd7a::1"], Relay: "par", InEngine: true, LastHandshake: new Date(now - 5_000).toISOString() } }
            });
        // A node whose handshake time and ingress latency the test sets before each check.
        // null stands for a node nobody has set up.
        const watched = async (config: ReachabilityConfig | null = funnelNode(), overrides: Partial<RuntimeDependencies> = {}) => {
            const path = { handshakeMs: 700 as number | Error, pingMs: 91 };
            const records: string[] = [];
            const dialed: string[] = [];
            const context = await setup(config ?? undefined, {
                kuboIdentity,
                record: (message) => records.push(message),
                dialAddress: async (address) => {
                    dialed.push(address);
                    if (path.handshakeMs instanceof Error) throw path.handshakeMs;
                    return { peerId, handshakeMs: path.handshakeMs };
                },
                runTailscale: async (_file, args) => ({ stdout: args[0] === "status" ? tailscaleStatus(context.deps.now!()) : `pong from funnel-ingress-node (fd7a::1) via DERP(par) in ${path.pingMs}ms\n` }),
                ...overrides
            });
            const warnings = () => context.events.filter((event) => event.startsWith("warn:"));
            const logs = () => context.events.filter((event) => event.startsWith("log:"));
            const stored = async () => (await readReachabilityRuntimeStatus(context.dataPath))?.wssChecks;
            return { ...context, path, records, dialed, warnings, logs, stored };
        };

        it("runs every 15 minutes unless the daemon is told otherwise", () => expect(WSS_CHECK_INTERVAL_MS).toBe(15 * 60_000));

        it("dials each announced address the way status does and records the timings, without bothering the operator", async () => {
            const { runtime, records, dialed, warnings, logs, stored } = await watched();
            await runtime.runWssCheck();
            expect(dialed).toEqual([`${funnel}/p2p/${peerId}`]);
            expect(records).toEqual([`WSS check: ${funnel} completed a handshake in 700 ms. Funnel ingress: 91 ms via DERP(par)`]);
            expect(warnings()).toEqual([]);
            expect(logs()).toEqual([]);
            expect(await stored()).toEqual({
                at: "2026-11-02T00:00:00.000Z",
                addresses: { [funnel]: { status: "ok", handshakeMs: 700 } },
                funnelIngress: { status: "ok", hops: [{ address: "fd7a::1", relay: "par", latencyMs: 91, via: "DERP(par)" }] }
            });
        });

        it("warns when an address has become slow, once, and says when it recovered", async () => {
            const { runtime, path, records, warnings, logs, advance } = await watched();
            await runtime.runWssCheck();
            path.handshakeMs = 4_230;
            advance(WSS_CHECK_INTERVAL_MS);
            await runtime.runWssCheck();
            expect(warnings()).toHaveLength(1);
            expect(warnings()[0]).toContain(`the handshake through ${funnel} took 4.2 s`);
            expect(warnings()[0]).toContain("browsers give up on an address after 6 s");
            expect(warnings()[0]).toContain(STATUS_HINT);
            // The same finding on the next check is recorded, not shouted again.
            advance(WSS_CHECK_INTERVAL_MS);
            await runtime.runWssCheck();
            expect(warnings()).toHaveLength(1);
            expect(records).toHaveLength(3);
            expect(records[2]).toContain("slow handshake in 4230 ms");
            path.handshakeMs = 650;
            advance(WSS_CHECK_INTERVAL_MS);
            await runtime.runWssCheck();
            expect(warnings()).toHaveLength(1);
            expect(logs()).toEqual([`log: ${funnel} completes a handshake in time again (650 ms).`]);
        });

        // A Funnel path that degrades tends to get slow first and then stop working. The second is news too.
        it("warns when an address that has become slow stops working, without waiting out the hour", async () => {
            const { runtime, path, warnings, advance } = await watched();
            path.handshakeMs = 4_230;
            await runtime.runWssCheck();
            path.handshakeMs = new Error("connection refused");
            advance(WSS_CHECK_INTERVAL_MS);
            await runtime.runWssCheck();
            expect(warnings()).toHaveLength(2);
            expect(warnings()[1]).toContain("is not working");
            // Each finding is still repeated at most once an hour while it lasts.
            advance(WSS_CHECK_INTERVAL_MS);
            await runtime.runWssCheck();
            expect(warnings()).toHaveLength(2);
            // After a recovery, both are news again.
            path.handshakeMs = 650;
            advance(WSS_CHECK_INTERVAL_MS);
            await runtime.runWssCheck();
            path.handshakeMs = 4_230;
            advance(WSS_CHECK_INTERVAL_MS);
            await runtime.runWssCheck();
            expect(warnings()).toHaveLength(3);
            expect(warnings()[2]).toContain("has become slow");
        });

        it("warns when the handshake no longer finishes in the time a browser allows", async () => {
            const { runtime, path, records, warnings, stored } = await watched();
            path.handshakeMs = new HandshakeTimeoutError(6_000);
            await runtime.runWssCheck();
            expect(warnings()).toHaveLength(1);
            expect(warnings()[0]).toContain(funnel);
            expect(warnings()[0]).toContain("did not finish within 6 s");
            expect(records[0]).toContain("failed: the handshake did not finish within 6 s");
            expect((await stored())!.addresses[funnel]).toMatchObject({ status: "failed", lastProblemAt: "2026-11-02T00:00:00.000Z" });
        });

        it("repeats a warning that still holds after an hour", async () => {
            const { runtime, path, warnings, advance } = await watched();
            path.handshakeMs = new Error("connection refused");
            for (let check = 0; check < 5; check++) {
                await runtime.runWssCheck();
                advance(WSS_CHECK_INTERVAL_MS);
            }
            // Checks at 0, 15, 30, 45 and 60 minutes.
            expect(warnings()).toHaveLength(2);
        });

        it("warns about a slow hop from Tailscale's ingress even while the handshake is still quick enough", async () => {
            const { runtime, path, records, warnings, logs, advance } = await watched();
            path.pingMs = 1900;
            await runtime.runWssCheck();
            expect(records[0]).toContain("Funnel ingress: 1900 ms via DERP(par)");
            expect(warnings()).toHaveLength(1);
            expect(warnings()[0]).toContain("1900 ms");
            path.pingMs = 90;
            advance(WSS_CHECK_INTERVAL_MS);
            await runtime.runWssCheck();
            expect(warnings()).toHaveLength(1);
            expect(logs()).toEqual(["log: The hop from Tailscale's Funnel ingress to this node is back to normal (90 ms via DERP(par))."]);
        });

        it("keeps the last problem on record after the address has recovered, so status can still show it", async () => {
            const { runtime, path, stored, advance } = await watched();
            path.handshakeMs = 4_230;
            await runtime.runWssCheck();
            path.handshakeMs = 650;
            advance(WSS_CHECK_INTERVAL_MS);
            await runtime.runWssCheck();
            const checks = (await stored())!;
            expect(checks.at).toBe("2026-11-02T00:15:00.000Z");
            expect(checks.addresses[funnel]).toEqual({ status: "ok", handshakeMs: 650, lastProblemAt: "2026-11-02T00:00:00.000Z", lastProblem: "slow handshake in 4230 ms" });
        });

        it("does not warn about an address this machine cannot test from inside its own network, and records that", async () => {
            const { runtime, path, records, warnings, stored } = await watched(baseConfig(), { localIps: ["192.168.1.5"] });
            path.handshakeMs = new Error("connection refused");
            await runtime.runWssCheck();
            expect(warnings()).toEqual([]);
            expect(records).toEqual([`WSS check: ${own} could not be tested from this machine: connection refused`]);
            expect((await stored())!.addresses[own]).toEqual({ status: "unconfirmed", error: "connection refused" });
        });

        it("only observes: the announced addresses stay as they were whatever it finds", async () => {
            const { runtime, path, dataPath, kuboRepoPath, events } = await watched();
            path.handshakeMs = new HandshakeTimeoutError(6_000);
            await runtime.runWssCheck();
            expect((await readReachabilityConfig(dataPath))!.announce).toEqual([funnel]);
            expect(await kuboAnnounce(kuboRepoPath)).toEqual([funnel]);
            expect(events).not.toContain("restart kubo");
        });

        it("survives the five-minute checks, which write the same status file", async () => {
            const { runtime, stored, dataPath } = await watched();
            await runtime.runWssCheck();
            await runtime.runChecks();
            expect((await stored())!.addresses[funnel]).toMatchObject({ status: "ok", handshakeMs: 700 });
            expect((await readReachabilityRuntimeStatus(dataPath))?.lastIpCheck).toBeDefined();
        });

        // Both write runtime-status.json, through a temporary file named after the process.
        it("does not lose or break the status file when it overlaps the five-minute checks", async () => {
            const { runtime, stored, dataPath, events } = await watched();
            for (let round = 0; round < 20; round++) await Promise.all([runtime.runWssCheck(), runtime.runChecks(), runtime.runWssCheck()]);
            expect(events.filter((event) => event.startsWith("warn:"))).toEqual([]);
            expect((await stored())!.addresses[funnel]).toMatchObject({ status: "ok" });
            expect((await readReachabilityRuntimeStatus(dataPath))?.lastIpCheck).toBeDefined();
        });

        it("never hands the timer an interval Node would turn into 1 ms", async () => {
            vi.useFakeTimers();
            try {
                const { runtime, dialed } = await watched(funnelNode(), { wssCheckIntervalMs: 2 ** 31 + 1_000, wssCheckFirstDelayMs: 1_000 });
                await runtime.start();
                await vi.advanceTimersByTimeAsync(1_000);
                await vi.waitFor(() => expect(dialed).toHaveLength(1));
                await vi.advanceTimersByTimeAsync(60 * 60_000);
                await runtime.stop();
                expect(dialed).toHaveLength(1);
            } finally {
                vi.useRealTimers();
            }
        });

        it.each([
            ["reachability is disabled", funnelNode({ enabled: false }), {}],
            ["no WSS address is announced", baseConfig({ mode: "webtransport-only", announce: [], publicIps: [] }), {}],
            ["nothing is configured", null, {}],
            ["kubo is not answering", funnelNode(), { kuboIdentity: async () => undefined }]
        ] as const)("does nothing while %s", async (_name, config, overrides) => {
            const { runtime, dialed, records, events, stored } = await watched(config, overrides);
            await runtime.runWssCheck();
            expect(dialed).toEqual([]);
            expect(records).toEqual([]);
            expect(events).toEqual([]);
            expect(await stored()).toBeUndefined();
        });

        // A result from before the check was turned off would otherwise be shown by status for as long as the file lives.
        it("forgets the last result when the daemon starts with the check turned off", async () => {
            const { runtime, path, stored, dataPath } = await watched(funnelNode(), { wssCheckIntervalMs: 0 });
            path.handshakeMs = 4_230;
            await runtime.runWssCheck();
            expect(await stored()).toBeDefined();
            await runtime.start();
            await runtime.stop();
            expect(await stored()).toBeUndefined();
            expect(await readReachabilityRuntimeStatus(dataPath)).not.toBeNull();
        });

        it("forgets the last result once reachability is disabled", async () => {
            const { runtime, path, stored, dataPath } = await watched();
            path.handshakeMs = 4_230;
            await runtime.runWssCheck();
            await writeReachabilityConfig(dataPath, { ...(await readReachabilityConfig(dataPath))!, enabled: false });
            await runtime.runWssCheck();
            expect(await stored()).toBeUndefined();
        });

        // A check takes seconds, and the operator can disable reachability or drop an address meanwhile.
        it("drops what it found for an address that stopped being announced while it was being checked", async () => {
            const other = "/dns4/other.tailnet.ts.net/tcp/443/tls/ws";
            let dataPath = "";
            const { runtime, warnings, stored, records, dataPath: path } = await watched(funnelNode({ announce: [funnel, other], externalAnnounce: [funnel, other] }), {
                dialAddress: async (address) => {
                    if (address.startsWith(other)) {
                        const config = (await readReachabilityConfig(dataPath))!;
                        await writeReachabilityConfig(dataPath, { ...config, announce: [funnel], externalAnnounce: [funnel] });
                    }
                    return { peerId, handshakeMs: 4_230 };
                }
            });
            dataPath = path;
            await runtime.runWssCheck();
            expect(warnings()).toHaveLength(1);
            expect(warnings()[0]).toContain(funnel);
            expect(records[0]).not.toContain(other);
            expect(Object.keys((await stored())!.addresses)).toEqual([funnel]);
        });

        it("drops all of it when reachability was disabled while it ran", async () => {
            let dataPath = "";
            const { runtime, warnings, stored, records, dataPath: path } = await watched(funnelNode(), {
                dialAddress: async () => {
                    await writeReachabilityConfig(dataPath, { ...(await readReachabilityConfig(dataPath))!, enabled: false });
                    return { peerId, handshakeMs: 4_230 };
                }
            });
            dataPath = path;
            await runtime.runWssCheck();
            expect(warnings()).toEqual([]);
            expect(records).toEqual([]);
            expect(await stored()).toBeUndefined();
        });

        it("is started by the daemon's timers, and not at all when the interval is 0", async () => {
            vi.useFakeTimers();
            try {
                const on = await watched(funnelNode(), { wssCheckIntervalMs: 60_000, wssCheckFirstDelayMs: 1_000 });
                await on.runtime.start();
                await vi.advanceTimersByTimeAsync(1_000);
                await vi.waitFor(() => expect(on.dialed).toHaveLength(1));
                // The check goes on with real file I/O after the dial, and is single-flight: a tick that comes while
                // it runs joins it instead of dialing again. Wait for its result, as on a slow disk (Windows CI) the
                // 60 s below would otherwise pass in an instant while the first check still runs.
                await vi.waitFor(async () => expect(await on.stored()).toBeDefined());
                await vi.advanceTimersByTimeAsync(60_000);
                await vi.waitFor(() => expect(on.dialed).toHaveLength(2));
                await on.runtime.stop();

                const off = await watched(funnelNode(), { wssCheckIntervalMs: 0, wssCheckFirstDelayMs: 1_000 });
                await off.runtime.start();
                await vi.advanceTimersByTimeAsync(10 * 60_000);
                await off.runtime.stop();
                expect(off.dialed).toEqual([]);
            } finally {
                vi.useRealTimers();
            }
        });
    });

    // Issue #227: kubo's own AutoTLS address next to the ones setup configured, so a node has two independent WSS addresses.
    describe("AutoTLS next to setup's addresses", () => {
        const peerId = "12D3KooWKWyr2rBUftSL2mq8ESvrXCAoB12AFMeqfRskkn7dP6J2";
        const own = `/ip4/${V4}/tcp/443/tls/ws`;
        const forgeName = "93-184-216-34.k51qzi5uqu5dtestpeer.libp2p.direct";
        const autoTls = `/dns4/${forgeName}/tcp/4001/tls/ws`;
        const noRecord = new Error(`${forgeName} has no A record in public DNS, so browsers cannot resolve it`);
        const withAutoTls = (overrides: Partial<ReachabilityConfig> = {}) => baseConfig({ mode: "ip+autotls", autoTlsAnnounce: [autoTls], ...overrides });
        const kuboConfig = async (kuboRepoPath: string) => JSON.parse(await fs.readFile(path.join(kuboRepoPath, "config"), "utf-8"));
        // A node as a version before #227 left it: AutoTLS off, and a record that does not say what was written.
        const oldNode = async (optedOut = false) => {
            const context = await setup();
            const { dataPath, kuboRepoPath } = context;
            await fs.writeFile(path.join(kuboRepoPath, "config"), JSON.stringify({ Addresses: { Swarm: ["/ip4/0.0.0.0/tcp/4001", "/ip6/::/tcp/4001"], AppendAnnounce: [] }, Swarm: {}, AutoTLS: { Enabled: true } }));
            const { config } = await applyKuboConfig({ ...baseConfig(), autoTls: false }, { dataPath, kuboRepoPath }, true);
            const { setTo: _unknown, ...oldAutoTls } = config.kuboEdits!.autoTls!;
            const { autoTls: _optOut, ...withoutOptOut } = config;
            await writeReachabilityConfig(dataPath, { ...(optedOut ? config : withoutOptOut), kuboEdits: { ...config.kuboEdits!, autoTls: oldAutoTls } });
            return context;
        };
        // A node whose kubo has /tcp listeners, so setup's edits include the AutoTLS listeners and AutoTLS.Enabled.
        const autoTlsNode = async (config: ReachabilityConfig, overrides: Partial<RuntimeDependencies> = {}) => {
            const context = await setup(undefined, overrides);
            const { dataPath, kuboRepoPath } = context;
            await fs.writeFile(path.join(kuboRepoPath, "config"), JSON.stringify({ Addresses: { Swarm: ["/ip4/0.0.0.0/tcp/4001", "/ip6/::/tcp/4001"], AppendAnnounce: [] }, Swarm: {}, AutoTLS: { Enabled: true } }));
            await applyKuboConfig(config, { dataPath, kuboRepoPath }, true);
            return context;
        };
        // A node whose AutoTLS address fails or works as the test says, while its own address always works.
        const watched = async (config: ReachabilityConfig, overrides: Partial<RuntimeDependencies> = {}) => {
            const state = { autoTlsError: undefined as Error | undefined };
            const context = await autoTlsNode(config, {
                kuboIdentity: async () => ({ peerId, addresses: [] as string[] }),
                record: () => {},
                dialAddress: async (address) => {
                    if (address.startsWith(autoTls) && state.autoTlsError) throw state.autoTlsError;
                    return { peerId, handshakeMs: 400 };
                },
                ...overrides
            });
            const warnings = () => context.events.filter((event) => event.startsWith("warn:"));
            return { ...context, state, warnings };
        };

        it("turns AutoTLS back on, with its listeners, on a node set up before it ran next to Caddy, restarting kubo once", async () => {
            const { runtime, kuboRepoPath, dataPath, events } = await oldNode();
            expect((await kuboConfig(kuboRepoPath)).AutoTLS.Enabled).toBe(false);
            await runtime.runChecks();
            const migrated = await kuboConfig(kuboRepoPath);
            expect(migrated.AutoTLS.Enabled).toBe(true);
            expect(migrated.Addresses.Swarm).toContain("/ip4/0.0.0.0/tcp/4001/tls/sni/*.libp2p.direct/ws");
            expect((await readReachabilityConfig(dataPath))!.kuboEdits!.autoTls!.setTo).toBe(true);
            expect(events.filter((event) => event === "restart kubo")).toHaveLength(1);
            expect(events.some((event) => event.startsWith("log: Turned on kubo's AutoTLS") && event.includes("under libp2p.direct") && event.includes("setup --no-autotls"))).toBe(true);
            await runtime.runChecks();
            expect(events.filter((event) => event === "restart kubo")).toHaveLength(1);
        });

        // Review on #294: the old version left AutoTLS alone on a node without WSS, so one turned off there was the operator's doing.
        it("leaves AutoTLS off, and remembers it, on a node without WSS whose operator had turned it off in kubo's config", async () => {
            const context = await setup();
            const { runtime, dataPath, kuboRepoPath, events } = context;
            await fs.writeFile(path.join(kuboRepoPath, "config"), JSON.stringify({ Addresses: { Swarm: ["/ip4/0.0.0.0/tcp/4001"], AppendAnnounce: [] }, Swarm: {}, AutoTLS: { Enabled: false } }));
            const { config } = await applyKuboConfig({ ...baseConfig({ mode: "webtransport-only", announce: [], publicIps: [], serveWss: false }), autoTls: false }, { dataPath, kuboRepoPath }, true);
            // The old version kept no record of AutoTLS on such a node, and knew no opt-out.
            const { autoTls: _optOut, kuboEdits, ...rest } = config;
            const { autoTls: _record, ...editsWithoutAutoTls } = kuboEdits!;
            await writeReachabilityConfig(dataPath, { ...rest, kuboEdits: editsWithoutAutoTls });
            await runtime.runChecks();
            const kubo = await kuboConfig(kuboRepoPath);
            expect(kubo.AutoTLS.Enabled).toBe(false);
            expect(kubo.Addresses.Swarm.some((entry: string) => entry.includes("/tls/sni/"))).toBe(false);
            expect(events).not.toContain("restart kubo");
            expect((await readReachabilityConfig(dataPath))!.autoTls).toBe(false);
            expect(events.some((event) => event.includes("AutoTLS is turned off in kubo's config") && event.includes("setup --autotls"))).toBe(true);
            // Nor does a later apply, as after an IP change, turn it on.
            await applyKuboConfig((await readReachabilityConfig(dataPath))!, { dataPath, kuboRepoPath }, true);
            expect((await kuboConfig(kuboRepoPath)).AutoTLS.Enabled).toBe(false);
        });

        // Review on #294: the migration log named libp2p.direct on a node with a forge of the operator's own.
        it("names the configured forge when it turns AutoTLS on", async () => {
            const { runtime, kuboRepoPath, events } = await oldNode();
            const kubo = await kuboConfig(kuboRepoPath);
            await fs.writeFile(path.join(kuboRepoPath, "config"), JSON.stringify({ ...kubo, AutoTLS: { ...kubo.AutoTLS, DomainSuffix: "forge.example" } }));
            await runtime.runChecks();
            const turnedOn = events.find((event) => event.startsWith("log: Turned on kubo's AutoTLS"))!;
            expect(turnedOn).toContain("under forge.example");
            expect(turnedOn).not.toContain("libp2p.direct");
        });

        it("leaves AutoTLS off on a node whose operator opted out", async () => {
            const { runtime, kuboRepoPath, events } = await oldNode(true);
            await runtime.runChecks();
            expect((await kuboConfig(kuboRepoPath)).AutoTLS.Enabled).toBe(false);
            expect(events).not.toContain("restart kubo");
        });

        it("records the AutoTLS address kubo announces, shows it in the mode, and keeps it while kubo reports none", async () => {
            let announced = [`${autoTls}/p2p/${peerId}`, `/ip4/${V4}/tcp/4001/p2p/${peerId}`];
            const { runtime, dataPath, events } = await autoTlsNode(baseConfig(), { kuboIdentity: async () => ({ peerId, addresses: announced }) });
            await runtime.runChecks();
            let config = (await readReachabilityConfig(dataPath))!;
            expect(config.autoTlsAnnounce).toEqual([autoTls]);
            expect(config.mode).toBe("ip+autotls");
            expect(config.announce).toEqual([own]);
            expect(events).toContain(`log: kubo announces the AutoTLS address ${autoTls}.`);
            // kubo shows no AutoTLS address for a while after a restart.
            announced = [];
            await runtime.runChecks();
            config = (await readReachabilityConfig(dataPath))!;
            expect(config.autoTlsAnnounce).toEqual([autoTls]);
            expect(events).not.toContain("restart kubo");
        });

        // Review on #294: nothing ever removed a stored address, so a node kept counting, dialing and warning about one kubo no longer had.
        describe("an AutoTLS address kubo no longer has", () => {
            const tracked = async (identity: () => { peerId: string; addresses: string[] } | undefined) => {
                const context = await autoTlsNode(withAutoTls(), { kuboIdentity: async () => identity() });
                const stored = async () => (await readReachabilityConfig(context.dataPath))!;
                return { ...context, stored };
            };
            const DROPPED = "log: kubo no longer announces an AutoTLS address, so it is no longer counted as one of this node's WSS addresses.";

            it("is dropped at once when the operator turned AutoTLS off in kubo's config", async () => {
                const { runtime, kuboRepoPath, events, stored } = await tracked(() => ({ peerId, addresses: [] }));
                const kubo = await kuboConfig(kuboRepoPath);
                await fs.writeFile(path.join(kuboRepoPath, "config"), JSON.stringify({ ...kubo, AutoTLS: { ...kubo.AutoTLS, Enabled: false } }));
                await runtime.runChecks();
                expect((await stored()).autoTlsAnnounce).toBeUndefined();
                expect((await stored()).mode).toBe("ip");
                expect(events).toContain(DROPPED);
            });

            it("is dropped at once when kubo's config has no listener left to serve it on", async () => {
                const { runtime, kuboRepoPath, stored } = await tracked(() => ({ peerId, addresses: [] }));
                const kubo = await kuboConfig(kuboRepoPath);
                kubo.Addresses.Swarm = kubo.Addresses.Swarm.filter((entry: string) => !entry.includes("/tls/sni/"));
                await fs.writeFile(path.join(kuboRepoPath, "config"), JSON.stringify(kubo));
                await runtime.runChecks();
                expect((await stored()).autoTlsAnnounce).toBeUndefined();
            });

            it("is dropped after three checks in a row in which running kubo reported none, and comes back when kubo announces it again", async () => {
                let addresses: string[] = [];
                const { runtime, events, stored } = await tracked(() => ({ peerId, addresses }));
                await runtime.runChecks();
                await runtime.runChecks();
                expect((await stored()).autoTlsAnnounce).toEqual([autoTls]);
                await runtime.runChecks();
                expect((await stored()).autoTlsAnnounce).toBeUndefined();
                expect((await stored()).mode).toBe("ip");
                expect(events.filter((event) => event === DROPPED)).toHaveLength(1);
                addresses = [`${autoTls}/p2p/${peerId}`];
                await runtime.runChecks();
                expect((await stored()).autoTlsAnnounce).toEqual([autoTls]);
                expect((await stored()).mode).toBe("ip+autotls");
            });

            it("is kept while kubo is down, and a check in which kubo announced it starts the count again", async () => {
                let identity: { peerId: string; addresses: string[] } | undefined = undefined;
                const { runtime, stored } = await tracked(() => identity);
                for (let check = 0; check < 5; check++) await runtime.runChecks();
                expect((await stored()).autoTlsAnnounce).toEqual([autoTls]);
                for (const addresses of [[], [], [`${autoTls}/p2p/${peerId}`], [], []]) {
                    identity = { peerId, addresses };
                    await runtime.runChecks();
                }
                expect((await stored()).autoTlsAnnounce).toEqual([autoTls]);
            });
        });

        // Review on #294: the check went on with the config it had read before, as if the node were still enabled.
        it("stops the check when the node was disabled while kubo was being asked for its AutoTLS address", async () => {
            let derivedAsked = 0;
            let disable = async () => {};
            const { runtime, dataPath, events } = await autoTlsNode(baseConfig(), {
                kuboIdentity: async () => (await disable(), { peerId, addresses: [`${autoTls}/p2p/${peerId}`] }),
                derivePublicIps: async () => (derivedAsked++, [V4])
            });
            disable = async () => writeReachabilityConfig(dataPath, { ...(await readReachabilityConfig(dataPath))!, enabled: false });
            await runtime.runChecks();
            const config = (await readReachabilityConfig(dataPath))!;
            expect(config.enabled).toBe(false);
            expect(config.autoTlsAnnounce).toBeUndefined();
            expect(derivedAsked).toBe(0);
            expect(events).not.toContain("restart kubo");
        });

        it("dials the AutoTLS address in the periodic check, like setup's own", async () => {
            const dialed: string[] = [];
            const { runtime, dataPath, warnings } = await watched(withAutoTls(), { dialAddress: async (address) => (dialed.push(address), { peerId, handshakeMs: 400 }) });
            await runtime.runWssCheck();
            expect(dialed.sort()).toEqual([`${autoTls}/p2p/${peerId}`, `${own}/p2p/${peerId}`].sort());
            expect(Object.keys((await readReachabilityRuntimeStatus(dataPath))!.wssChecks!.addresses).sort()).toEqual([autoTls, own].sort());
            expect(warnings()).toEqual([]);
        });

        it("says the forge is down only after two checks in a row, at most hourly, and keeps the address announced", async () => {
            const { runtime, dataPath, state, warnings, events, advance } = await watched(withAutoTls());
            state.autoTlsError = noRecord;
            await runtime.runWssCheck();
            expect(warnings()).toEqual([]);
            advance(WSS_CHECK_INTERVAL_MS);
            await runtime.runWssCheck();
            expect(warnings()).toHaveLength(1);
            expect(warnings()[0]).toContain(`The AutoTLS address ${autoTls} has stopped working`);
            expect(warnings()[0]).toContain("libp2p.direct service");
            expect(warnings()[0]).toContain(`Browsers still have ${own}`);
            expect(warnings()[0]).toContain(STATUS_HINT);
            advance(WSS_CHECK_INTERVAL_MS);
            await runtime.runWssCheck();
            expect(warnings()).toHaveLength(1);
            advance(60 * 60_000);
            await runtime.runWssCheck();
            expect(warnings()).toHaveLength(2);
            expect((await readReachabilityConfig(dataPath))!.autoTlsAnnounce).toEqual([autoTls]);
            expect((await readReachabilityRuntimeStatus(dataPath))!.wssChecks!.addresses[autoTls]!.lastProblemAt).toBeDefined();
            state.autoTlsError = undefined;
            advance(WSS_CHECK_INTERVAL_MS);
            await runtime.runWssCheck();
            expect(events).toContain(`log: ${autoTls} completes a handshake in time again (400 ms).`);
        });

        // Review on #294: what browsers still have is what works now, AutoTLS's other address included, not what is on record.
        it("names the addresses that still work when the forge fails one AutoTLS address", async () => {
            const autoTlsV6 = "/dns6/2606-4700--1.k51qzi5uqu5dtestpeer.libp2p.direct/tcp/4001/tls/ws";
            const { runtime, state, warnings, advance } = await watched(withAutoTls({ mode: "autotls", announce: [], publicIps: [], serveWss: false, autoTlsAnnounce: [autoTls, autoTlsV6] }), {
                resolveDomain: async () => ({ v4: [V4], v6: [V6] }),
                treatAsPublic: [V6]
            });
            state.autoTlsError = noRecord;
            await runtime.runWssCheck();
            advance(WSS_CHECK_INTERVAL_MS);
            await runtime.runWssCheck();
            expect(warnings()).toHaveLength(1);
            expect(warnings()[0]).toContain(`Browsers still have ${autoTlsV6}`);
        });

        it("does not blame the forge for one failed check between two that worked", async () => {
            const { runtime, state, warnings, advance } = await watched(withAutoTls());
            for (const error of [noRecord, undefined, noRecord]) {
                state.autoTlsError = error;
                await runtime.runWssCheck();
                advance(WSS_CHECK_INTERVAL_MS);
            }
            expect(warnings()).toEqual([]);
        });

        it("names setup when the forge is down and AutoTLS was the node's only WSS address", async () => {
            const { runtime, state, warnings, advance } = await watched(withAutoTls({ mode: "autotls", announce: [], publicIps: [], serveWss: false }));
            state.autoTlsError = new Error("certificate has expired");
            await runtime.runWssCheck();
            advance(WSS_CHECK_INTERVAL_MS);
            await runtime.runWssCheck();
            expect(warnings()).toHaveLength(1);
            expect(warnings()[0]).toContain("This node has no other working WSS address");
            expect(warnings()[0]).toContain("bitsocial reachability setup");
        });

        it("reports a failure that does not point at the forge as it does for any address, at once", async () => {
            const { runtime, state, warnings } = await watched(withAutoTls(), { localIps: [V4] });
            state.autoTlsError = new Error("connection refused");
            await runtime.runWssCheck();
            expect(warnings()).toHaveLength(1);
            expect(warnings()[0]).toContain(`the handshake through ${autoTls} failed (connection refused)`);
        });

        it("warns when the AutoTLS certificate has under 14 days left, which means renewal is failing, at most hourly", async () => {
            const { runtime, kuboRepoPath, warnings, advance } = await watched(withAutoTls(), { derivePublicIps: async () => [V4] });
            const name = "wildcard_.k51qzi5uqu5dtestpeer.libp2p.direct";
            const directory = path.join(kuboRepoPath, "p2p-forge-certs", "certificates", "acme-v02.api.letsencrypt.org-directory", name);
            await fs.mkdir(directory, { recursive: true });
            await fs.writeFile(path.join(directory, `${name}.crt`), AUTOTLS_CERTIFICATE_EXPIRING_2126);
            // 38 days left: kubo has not even tried to renew yet.
            advance(Date.parse("2126-09-01T00:00:00Z") - Date.parse("2026-11-02T00:00:00Z"));
            await runtime.runChecks();
            expect(warnings()).toEqual([]);
            advance(29 * 24 * 60 * 60_000);
            await runtime.runChecks();
            await runtime.runChecks();
            expect(warnings()).toHaveLength(1);
            expect(warnings()[0]).toContain("The AutoTLS certificate for *.k51qzi5uqu5dtestpeer.libp2p.direct has 9 days left");
            expect(warnings()[0]).toContain("renewal is failing");
        });
    });
});

// A wildcard name under libp2p.direct, as kubo's AutoTLS holds, valid until 2126-10-09.
const AUTOTLS_CERTIFICATE_EXPIRING_2126 = `-----BEGIN CERTIFICATE-----
MIIBwjCCAWigAwIBAgIUDpjfxa+TfvfwEzL+zjH3t5ag6hMwCgYIKoZIzj0EAwIw
HDEaMBgGA1UEAwwRcmVhY2hhYmlsaXR5LXRlc3QwIBcNMjYxMTAyMDAwMDAwWhgP
MjEyNjEwMDkwMDAwMDBaMBwxGjAYBgNVBAMMEXJlYWNoYWJpbGl0eS10ZXN0MFkw
EwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEAy1Oh6mOMwm1r0XNxICLPGdeo20OUnpK
eJW+jbKwH4LesUfycbFSUjTeKsX43m0ubGHL4LPKiF0oOUfpvJD6sKOBhTCBgjAd
BgNVHQ4EFgQUGz7Vi0OMHzoomY/L16pVwALwGWQwHwYDVR0jBBgwFoAUGz7Vi0OM
HzoomY/L16pVwALwGWQwDwYDVR0TAQH/BAUwAwEB/zAvBgNVHREEKDAmgiQqLms1
MXF6aTV1cXU1ZHRlc3RwZWVyLmxpYnAycC5kaXJlY3QwCgYIKoZIzj0EAwIDSAAw
RQIgBPRC/l1zE08rEuVwUG7V/A6rSa+ggspvbf0eEnCmPcECIQCy7BI3o8Ev8fSb
7Ef8Vj+bM8fOudCl7UCzPPnpGO4Upg==
-----END CERTIFICATE-----
`;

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
