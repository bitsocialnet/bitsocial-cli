import type { ChildProcess } from "child_process";
import dns from "dns/promises";
import fs from "fs/promises";
import net from "net";
import path from "path";
import {
    caddyfilePath,
    ensureCaddyBinary,
    generateCaddyfile,
    isOurCaddyRunning,
    isValidDomain,
    LETS_ENCRYPT_DIRECTORY,
    LETS_ENCRYPT_STAGING_DIRECTORY,
    reloadCaddy,
    startCaddy,
    stopCaddy,
    waitForCertificates,
    type CaddyfileSpec
} from "./caddy.js";
import {
    addressesNotAnnounced,
    findPortHolder,
    isCgnatIp,
    isTcpPortFree,
    kuboIdentity,
    kuboListenAddresses,
    lanIpv4FromInterfaces,
    probeTcpPort,
    publicIpsFromInterfaces,
    publicIpsFromMultiaddrs,
    shutdownKubo,
    type PortHolder,
    type PortState
} from "./discovery.js";
import {
    ACME_NOTICE,
    bindDeniedGuidance,
    busyPortMessage,
    dnsMismatchMessage,
    existingServerGuidance,
    IPV6_ONLY_CAVEAT,
    isBindDenied,
    NO_IPV6_HINT,
    noWssStatement,
    proxiedAddressTestHint,
    tailscaleFunnelGuidance,
    reverseProxySnippet,
    setcapCommand,
    testCommandHint,
    unreachableStatement,
    webTransportNotListeningGuidance,
    windowsFirewallGuidance
} from "./guidance.js";
import { formatCheck, type ReachabilityCheck } from "./checks.js";
import { autoTlsAddressesOf } from "./autotls.js";
import { autoTlsDomainSuffix, localWsSwarmAddress, planKuboConfig } from "./kubo-config.js";
import { discoverNatRouter, type NatRouter } from "./nat.js";
import { BROWSER_DIAL_TIMEOUT_MS, dialWithLibp2p, formatSeconds, SLOW_HANDSHAKE_MS } from "./libp2p-dial.js";
import { caddyDataDir, clearReachabilityDeclined, isSameCertificateName, readReachabilityConfig, reachabilityDir, writeJsonAtomic, writeReachabilityConfig, type ReachabilityConfig, type ReachabilityMode } from "./state.js";

export class NeedsAnswerError extends Error {}
export class SetupRefusedError extends Error {}

export interface ResolvedDomain {
    v4: string[];
    v6: string[];
}

export interface SetupOptions {
    dataPath: string;
    kuboRepoPath: string;
    kuboRpcUrl: URL;
    staging: boolean;
    nonInteractive: boolean;
    domain?: string;
    announce?: string;
    force?: boolean;
    // False opts out of AutoTLS, true opts back in. Left out, a rerun keeps the stored choice, which starts as on.
    autoTls?: boolean;
    // Set only by tests, through the BITSOCIAL_TEST_REACHABILITY_* environment variables.
    overrides?: { acmeDirectory?: string; acmeTrustedRootsPath?: string; publicIps?: string[]; httpsPort?: number; httpPort?: number; wsPort?: number; autoTlsWaitMs?: number };
}

export interface SetupDependencies {
    log: (message: string) => void;
    warn: (message: string) => void;
    // undefined when nobody can answer, i.e. stdin is not a TTY or --non-interactive was passed.
    confirm?: (question: string) => Promise<boolean>;
    ask?: (question: string) => Promise<string>;
    runSudoSetcap?: (binaryPath: string) => Promise<boolean>;
    platform: string;
    inContainer: boolean;
    isCi: boolean;
    kuboBinaryPath: string;
    discoverRouter: () => Promise<NatRouter | undefined>;
    probePort: (port: number) => Promise<PortState>;
    findHolder: (port: number) => Promise<PortHolder | undefined>;
    publicIpsFromInterfaces: () => string[];
    lanIpv4: () => string | undefined;
    ensureCaddy: (dataPath: string) => Promise<string>;
    resolveDomain: (domain: string) => Promise<ResolvedDomain>;
    dial: (address: string) => Promise<{ peerId: string; handshakeMs?: number; dns?: { name: string; source: "public" | "system"; ips: string[] } }>;
    // Requirements to report before changing anything. Absent in tests that drive setup directly.
    checkRequirements?: (input: { publicIps: string[]; httpsPort: number; httpPort?: number; caddyAdminPort: number; wsPort: number }) => Promise<ReachabilityCheck[]>;
    certificateTimeoutMs?: number;
    // How long to wait between attempts to dial an --announce address. Tests shorten it.
    announceRetryMs?: number;
    // How long to wait for kubo to announce its AutoTLS address, and how often to look. Tests shorten both.
    autoTlsWaitMs?: number;
    autoTlsPollMs?: number;
    kuboIdentity?: () => Promise<{ peerId: string; addresses: string[] } | undefined>;
}

export const realSetupDependencies = (): Pick<SetupDependencies, "discoverRouter" | "probePort" | "findHolder" | "publicIpsFromInterfaces" | "lanIpv4" | "ensureCaddy" | "resolveDomain" | "dial"> => ({
    discoverRouter: () => discoverNatRouter(),
    probePort: (port) => probeTcpPort(port),
    findHolder: (port) => findPortHolder(port),
    publicIpsFromInterfaces: () => publicIpsFromInterfaces(),
    lanIpv4: () => lanIpv4FromInterfaces(),
    ensureCaddy: (dataPath) => ensureCaddyBinary(dataPath),
    resolveDomain: resolveDomainRecords,
    dial: (address) => dialWithLibp2p(address)
});

// Asks DNS itself rather than the OS resolver, so a hosts-file entry cannot make a stale record look right.
export async function resolveDomainRecords(domain: string): Promise<ResolvedDomain> {
    const [v4, v6] = await Promise.all([dns.resolve4(domain).catch(() => [] as string[]), dns.resolve6(domain).catch(() => [] as string[])]);
    return { v4, v6 };
}

export function domainAnnounceAddress(domain: string, port: number, records: ResolvedDomain): string {
    const protocol = records.v4.length === 0 && records.v6.length > 0 ? "dns6" : "dns4";
    return `/${protocol}/${domain}/tcp/${port}/tls/ws`;
}

export function domainPointsHere(records: ResolvedDomain, publicIps: string[]): boolean {
    return [...records.v4, ...records.v6].some((resolved) => publicIps.some((ip) => isSameCertificateName(resolved, ip)));
}

// Only a browser-dialable shape is worth announcing, and the dial below needs to add our own /p2p part.
export function assertAnnounceShape(address: string) {
    if (!/\/(tls\/ws|wss)$/.test(address)) throw new SetupRefusedError(`--announce must end in /tls/ws or /wss so browsers can dial it: ${address}`);
}

// CI must never spend real Let's Encrypt rate limit, whatever a workflow or test passes in.
export function assertAcmeDirectoryAllowed(directory: string, isCi: boolean) {
    if (isCi && directory === LETS_ENCRYPT_DIRECTORY) throw new Error("Refusing to use production Let's Encrypt from CI. Use Pebble or --staging.");
}

export function chooseAcmeDirectory(options: Pick<SetupOptions, "staging" | "overrides">): string {
    return options.overrides?.acmeDirectory ?? (options.staging ? LETS_ENCRYPT_STAGING_DIRECTORY : LETS_ENCRYPT_DIRECTORY);
}

const announceForIp = (ip: string, httpsPort: number) => `/${net.isIPv6(ip) ? "ip6" : "ip4"}/${ip}/tcp/${httpsPort}/tls/ws`;

export function deriveMode(parts: { ip: boolean; domain: boolean; proxy: boolean; autoTls?: boolean }): ReachabilityMode {
    const enabled = [parts.ip && "ip", parts.domain && "domain", parts.proxy && "reverse-proxy", parts.autoTls && "autotls"].filter(Boolean);
    return (enabled.join("+") || "webtransport-only") as ReachabilityMode;
}

// The mode for what a config announces now, for the daemon, which changes the addresses without rerunning setup.
// A forced domain the proxy also answers for gives one address for both. Whether that name got its own
// certificate cannot be seen from it. Setup gives the name a site in the Caddyfile only when it did, and the
// daemon keeps that site while the name is dropped, so `domainServedHere` (from the Caddyfile) decides. The stored
// mode would not do: dropping the address takes `domain` out of it. Without a Caddyfile, the stored mode decides.
export function modeForAnnounced(config: Pick<ReachabilityConfig, "mode" | "announce" | "externalAnnounce" | "domain" | "autoTlsAnnounce">, domainServedHere?: boolean): ReachabilityMode {
    const external = config.externalAnnounce ?? [];
    const domainAddresses = config.announce.filter((address) => config.domain !== undefined && address.match(/^\/dns[46]?\/([^/]+)\//)?.[1] === config.domain);
    return deriveMode({
        ip: config.announce.some((address) => /^\/ip[46]\//.test(address) && !external.includes(address)),
        domain: domainAddresses.some((address) => !external.includes(address)) || (domainAddresses.length > 0 && (domainServedHere ?? config.mode.split("+").includes("domain"))),
        proxy: config.announce.some((address) => external.includes(address)),
        autoTls: (config.autoTlsAnnounce ?? []).length > 0
    });
}

export const modeChangedMessage = (from: ReachabilityMode, to: ReachabilityMode) => `Reachability mode is now "${to}" (was "${from}") to match the announced addresses.`;

const freePort = (host = "127.0.0.1"): Promise<number> =>
    new Promise((resolve, reject) => {
        const server = net.createServer();
        server.once("error", reject);
        server.listen(0, host, () => {
            const { port } = server.address() as net.AddressInfo;
            server.close(() => resolve(port));
        });
    });

export function existingLoopbackWsPort(kuboConfig: any): number | undefined {
    const swarm: unknown = kuboConfig?.Addresses?.Swarm;
    if (!Array.isArray(swarm)) return undefined;
    for (const address of swarm) {
        const port = typeof address === "string" ? address.match(/^\/ip4\/127\.0\.0\.1\/tcp\/(\d+)\/ws$/)?.[1] : undefined;
        if (port) return Number(port);
    }
    return undefined;
}

// kubo itself may hold a port we chose earlier or one an operator configured by hand, so a busy check on
// those would wrongly add a second listener.
async function chooseWsPort(previous: ReachabilityConfig | undefined, kuboRepoPath: string): Promise<number> {
    if (previous) return previous.wsPort;
    const kuboConfig = await fs.readFile(path.join(kuboRepoPath, "config"), "utf-8").then(JSON.parse, () => undefined);
    return existingLoopbackWsPort(kuboConfig) ?? ((await isTcpPortFree(4002, "127.0.0.1")) ? 4002 : freePort());
}

// Keeps the stored admin port unless another program has taken it since.
async function chooseAdminPort(previous: ReachabilityConfig | undefined, dataPath: string): Promise<number> {
    if (!previous) return freePort();
    const usable = (await isOurCaddyRunning(previous.caddyAdminPort, dataPath)) || (await isTcpPortFree(previous.caddyAdminPort, "127.0.0.1"));
    return usable ? previous.caddyAdminPort : freePort();
}

export async function discoverPublicIps(
    options: SetupOptions,
    deps: SetupDependencies,
    ownAnnounce: string[] = []
): Promise<{ publicIps: string[]; router?: NatRouter; refused: string[]; sawCgnat: boolean }> {
    if (options.overrides?.publicIps) return { publicIps: options.overrides.publicIps, refused: [], sawCgnat: false };
    const fromInterfaces = deps.publicIpsFromInterfaces();
    const identity = await kuboIdentity(options.kuboRpcUrl);
    const fromKubo = identity ? publicIpsFromMultiaddrs(identity.addresses, ownAnnounce) : [];
    const ips = new Set([...fromInterfaces, ...fromKubo]);
    let sawCgnat = false;
    let router: NatRouter | undefined;
    const refused: string[] = [];

    if (!fromInterfaces.some((ip) => net.isIPv4(ip))) {
        router = await deps.discoverRouter();
        const lanIp = deps.lanIpv4();
        if (router && lanIp) {
            const result = await router.mapPorts(lanIp);
            refused.push(...result.refused);
            if (result.mapped.length > 0) deps.log(`Router forwarded ${result.mapped.join(", ")} to this machine.`);
            if (result.refused.length > 0) deps.warn(`Router refused to forward ${result.refused.join(", ")}.`);
            const external = await router.externalIp().catch(() => undefined);
            if (external) {
                if (isCgnatIp(external)) sawCgnat = true;
                else if (publicIpsFromMultiaddrs([`/ip4/${external}`]).length > 0) ips.add(external);
            }
        }
    }
    return { publicIps: [...ips], ...(router ? { router } : {}), refused, sawCgnat };
}

const CHANGED_MEANWHILE = "The reachability config changed while setup was running, so this run left it as it is now. Run setup again to apply it.";
const BIND_DENIED_REASON = "Caddy has no permission to bind TCP 443";
// Asked before anything has dialed the address, so it says what is known: kubo announces it.
const autoTlsAlreadyAnnounced = (forge: string) =>
    `kubo already announces an AutoTLS address, which setup verifies further on. If it works, this step is optional: a second address on this machine's own IP only adds redundancy, for when the ${forge} service AutoTLS depends on is down.`;
const autoTlsWorksHint = (forge: string, how: string) =>
    `AutoTLS is working, so browsers can reach this node over WSS. A second WSS address on this machine's own IP is optional and only adds redundancy, for when the ${forge} service AutoTLS depends on is down. ${how}`;

// kubo announces its AutoTLS address by itself once it holds the certificate, which took under 20 seconds on a public
// host (#227) and never comes behind NAT. Each address found is checked with a real handshake, as --announce is.
async function waitForAutoTls(
    domainSuffix: string,
    options: SetupOptions,
    deps: SetupDependencies
): Promise<{ announced: string[]; verified: string[] } | undefined> {
    const identity = deps.kuboIdentity ?? (() => kuboIdentity(options.kuboRpcUrl));
    const waitMs = options.overrides?.autoTlsWaitMs ?? deps.autoTlsWaitMs ?? 60_000;
    const deadline = Date.now() + waitMs;
    let found = await identity();
    if (!found) return undefined;
    let announced = autoTlsAddressesOf(found.addresses, domainSuffix);
    if (announced.length === 0 && waitMs > 0) deps.log("Waiting up to a minute for kubo to get its AutoTLS certificate.");
    while (announced.length === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, deps.autoTlsPollMs ?? 2000));
        found = (await identity()) ?? found;
        announced = autoTlsAddressesOf(found.addresses, domainSuffix);
    }
    const verified: string[] = [];
    for (const address of announced) {
        try {
            const { handshakeMs } = await deps.dial(`${address}/p2p/${found.peerId}`);
            verified.push(address);
            deps.log(`Verified the AutoTLS address ${address} with a libp2p handshake${handshakeMs === undefined ? "" : ` that took ${formatSeconds(handshakeMs)}`}.`);
        } catch (error) {
            deps.warn(`kubo announces the AutoTLS address ${address}, but a handshake from this machine failed (${(error as Error).message}). The daemon keeps checking it. See: bitsocial reachability status`);
        }
    }
    return { announced, verified };
}
// Requirements that only matter to a certificate of our own.
const isOwnCertificateCheck = (check: ReachabilityCheck) => check.id === "tcp-443" || check.id === "tcp-80" || (check.id === "firewall" && !check.detail.includes("UDP 443"));

// Starts Caddy (or reloads the one the daemon already runs) until the names are issued.
async function issueCertificates(
    spec: CaddyfileSpec,
    names: string[],
    caChanged: boolean,
    options: SetupOptions,
    deps: SetupDependencies,
    // The forge of the AutoTLS address kubo already announces, if it does. A certificate of our own is then a second address and not the only one.
    autoTlsForge?: string
): Promise<{ issued: string[]; failure?: string; bindDenied?: { guidance: string; declined: boolean } }> {
    const binaryPath = await deps.ensureCaddy(options.dataPath);
    const caddyfile = generateCaddyfile(spec);
    await fs.mkdir(reachabilityDir(options.dataPath), { recursive: true });
    await fs.writeFile(caddyfilePath(options.dataPath), caddyfile);

    const timeoutMs = deps.certificateTimeoutMs ?? 90_000;
    let running = await isOurCaddyRunning(spec.adminPort, options.dataPath);
    if (running && caChanged) {
        // A reload keeps serving the old CA's cached certificate and orders nothing, so moving CA needs a
        // restart. A running daemon brings Caddy back within seconds, from the Caddyfile written above.
        await stopCaddy(spec.adminPort);
        const stoppedBy = Date.now() + 5000;
        while (Date.now() < stoppedBy && (await isOurCaddyRunning(spec.adminPort, options.dataPath))) await new Promise((resolve) => setTimeout(resolve, 200));
        running = false;
        const respawnedBy = Date.now() + 7000;
        while (!running && Date.now() < respawnedBy) {
            await new Promise((resolve) => setTimeout(resolve, 250));
            running = await isOurCaddyRunning(spec.adminPort, options.dataPath);
        }
    } else if (running) {
        await reloadCaddy(spec.adminPort, caddyfile);
    }
    if (running) {
        const { issued } = await waitForCertificates(options.dataPath, spec.acmeDirectory, names, timeoutMs);
        return { issued };
    }

    for (let attempt = 1; ; attempt++) {
        let output = "";
        const caddy = startCaddy(options.dataPath, binaryPath, (line) => (output += line));
        const exited = new Promise<void>((resolve) => (caddy as ChildProcess).once("exit", () => resolve()));
        let exitedEarly = false;
        void exited.then(() => (exitedEarly = true));
        const stopWaiting = new AbortController();
        const wait = await Promise.race([
            waitForCertificates(options.dataPath, spec.acmeDirectory, names, timeoutMs, stopWaiting.signal),
            exited.then(() => undefined)
        ]);
        stopWaiting.abort(); // its poll timer would otherwise keep the CLI alive for the full timeout
        if (!exitedEarly) {
            await stopCaddy(spec.adminPort).catch(() => caddy.kill());
            await exited;
        }
        if (wait) return { issued: wait.issued };

        if (!isBindDenied(output) || attempt > 1) return { issued: [], failure: output.trim().split("\n").at(-1) ?? "Caddy exited" };
        const guidance = bindDeniedGuidance({ inContainer: deps.inContainer, caddyPath: binaryPath, platform: deps.platform });
        // The caller decides what a denial costs: nothing for an --announce address, which something else serves (#260).
        const denied = (declined: boolean) => ({ issued: [], failure: BIND_DENIED_REASON, bindDenied: { guidance, declined } });
        if (options.announce || deps.inContainer || !deps.confirm || !deps.runSudoSetcap || deps.platform !== "linux") return denied(false);
        const optional = autoTlsForge ? `${autoTlsAlreadyAnnounced(autoTlsForge)} ` : "";
        if (!(await deps.confirm(`${optional}Caddy needs permission to bind port 443. Run: ${setcapCommand(binaryPath)} ?`))) return denied(true);
        if (!(await deps.runSudoSetcap(binaryPath))) return denied(false);
    }
}

export async function applyKuboConfig(
    config: ReachabilityConfig,
    options: Pick<SetupOptions, "kuboRepoPath" | "dataPath">,
    enabled: boolean,
    planOptions: Parameters<typeof planKuboConfig>[3] = {}
): Promise<{ config: ReachabilityConfig; kuboConfigChanged: boolean }> {
    const configPath = path.join(options.kuboRepoPath, "config");
    const current = JSON.parse(await fs.readFile(configPath, "utf-8"));
    const { kuboConfig, kuboEdits } = planKuboConfig(current, config, enabled, planOptions);
    const kuboConfigChanged = JSON.stringify(kuboConfig) !== JSON.stringify(current);
    if (kuboConfigChanged) await writeJsonAtomic(configPath, kuboConfig);
    const next: ReachabilityConfig = { ...config, enabled };
    if (kuboEdits) next.kuboEdits = kuboEdits;
    else delete next.kuboEdits;
    await writeReachabilityConfig(options.dataPath, next);
    return { config: next, kuboConfigChanged };
}

const ANNOUNCE_DIAL_ATTEMPTS = 3;

// A proxy that was just switched on can need a moment: a Tailscale Funnel name took about a minute to resolve and
// to get its certificate, and a request through it failed now and then afterwards. One failed dial would cost the
// operator a whole rerun, with two kubo restarts.
async function dialWithRetries(address: string, deps: SetupDependencies) {
    for (let attempt = 1; ; attempt++) {
        try {
            return await deps.dial(address);
        } catch (error) {
            if (attempt === ANNOUNCE_DIAL_ATTEMPTS) throw error;
            deps.log(`The handshake through ${address} failed (${(error as Error).message}). Trying again, attempt ${attempt + 1} of ${ANNOUNCE_DIAL_ATTEMPTS}.`);
            await new Promise((resolve) => setTimeout(resolve, deps.announceRetryMs ?? 15_000));
        }
    }
}

// The daemon restarts kubo within seconds. Without a daemon there is nothing to restart or to check yet.
async function restartAndVerifyKubo(config: ReachabilityConfig, restart: boolean, options: SetupOptions, deps: SetupDependencies) {
    const identity = await kuboIdentity(options.kuboRpcUrl);
    if (!identity) {
        deps.log("The daemon is not running. Start it with: bitsocial daemon");
        return;
    }
    const deadline = Date.now() + (deps.certificateTimeoutMs ?? 60_000);
    // The file can be right while kubo still runs from an older copy of it, and only a restart loads it.
    if (restart || addressesNotAnnounced(config.announce, identity.addresses).length > 0) {
        await shutdownKubo(options.kuboRpcUrl);
        // The old kubo can answer for a moment after the request, and its answer says nothing about the new one.
        const downBy = Date.now() + 10_000;
        while (Date.now() < downBy && (await kuboIdentity(options.kuboRpcUrl))) await new Promise((resolve) => setTimeout(resolve, 200));
    }
    let listen = await kuboListenAddresses(options.kuboRpcUrl);
    while (!listen && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        listen = await kuboListenAddresses(options.kuboRpcUrl);
    }
    if (!listen) {
        deps.warn("kubo has not come back after the restart. Check the daemon, then run: bitsocial reachability status");
        return;
    }
    if (config.serveWss !== false && !listen.some((address) => address.includes(localWsSwarmAddress(config.wsPort)))) {
        deps.warn(`kubo is not listening on ${localWsSwarmAddress(config.wsPort)}. Check the daemon, then run: bitsocial reachability status`);
        return;
    }
    if (!listen.some((address) => address.includes("/udp/443/quic-v1/webtransport")))
        deps.warn(webTransportNotListeningGuidance({ inContainer: deps.inContainer, kuboPath: deps.kuboBinaryPath, platform: deps.platform }));
    const stillMissing = addressesNotAnnounced(config.announce, (await kuboIdentity(options.kuboRpcUrl))?.addresses ?? config.announce);
    if (stillMissing.length > 0) deps.warn(`kubo does not announce ${stillMissing.join(", ")} after a restart. Check Addresses.NoAnnounce in kubo's config.`);
}

export async function runReachabilitySetup(options: SetupOptions, deps: SetupDependencies): Promise<ReachabilityConfig> {
    const acmeDirectory = chooseAcmeDirectory(options);
    assertAcmeDirectoryAllowed(acmeDirectory, deps.isCi);
    if (options.announce) {
        assertAnnounceShape(options.announce);
        // Checked first, so a refusal leaves the kubo config as it was.
        if (!(await kuboIdentity(options.kuboRpcUrl))) throw new SetupRefusedError("--announce is verified by dialling this node through it, so the daemon must be running.");
    }

    const previous = await readReachabilityConfig(options.dataPath);
    const autoTlsOptedOut = options.autoTls === undefined ? previous?.autoTls === false : !options.autoTls;
    // --autotls is the operator asking for it, which outranks an AutoTLS.Enabled they set by hand earlier. A plain rerun keeps that.
    const planOptions = { forceAutoTls: options.autoTls === true };
    // pkc-js may be rewriting this file, so a parse error is as possible as a missing file.
    const kuboConfigFile = await fs
        .readFile(path.join(options.kuboRepoPath, "config"), "utf-8")
        .then((text) => JSON.parse(text))
        .catch(() => undefined);
    const forgeSuffix = autoTlsDomainSuffix(kuboConfigFile);
    // What kubo announces before this run changes anything. A fresh repo has AutoTLS on, so a public node often has its address already.
    // While kubo is not running there is nobody to ask, and the address on record stays, as it does in the daemon.
    const identityAtStart = autoTlsOptedOut ? undefined : await (deps.kuboIdentity ?? (() => kuboIdentity(options.kuboRpcUrl)))();
    let autoTlsAnnounce = autoTlsOptedOut ? [] : identityAtStart ? autoTlsAddressesOf(identityAtStart.addresses, forgeSuffix) : (previous?.autoTlsAnnounce ?? []);
    const httpsPort = options.overrides?.httpsPort ?? 443;
    const wsPort = previous?.wsPort ?? options.overrides?.wsPort ?? (await chooseWsPort(previous, options.kuboRepoPath));
    const caddyAdminPort = await chooseAdminPort(previous, options.dataPath);
    let domain = options.domain ?? previous?.domain;
    if (domain && !isValidDomain(domain)) throw new SetupRefusedError(`Not a valid domain name: ${domain}`);

    // Reruns only add or repair, so a failed attempt must not cost a node the WSS it already serves. The daemon's
    // checks follow an address that moved. A proxy's addresses survive below without this.
    // By membership, not by count: the daemon drops a failing proxied name from announce and keeps it in externalAnnounce.
    const servedByUs = previous?.enabled && previous.announce.some((address) => !previous.externalAnnounce?.includes(address)) ? previous : undefined;
    // --announce names an address something else terminates, so it needs no certificate of ours and none of what one
    // takes: the Caddy download, TCP 443 and a Let's Encrypt order (#260). A node already serving its own addresses
    // still goes through the attempt, which is how they stay announced. So does one holding a name of its own that
    // the daemon dropped: the daemon announces it again on recovery, and skipping would remove its site.
    const holdsDroppedOwnName = (previous?.droppedAnnounce ?? []).some((address) => !previous?.externalAnnounce?.includes(address));
    const skipsOwnCertificates = options.announce !== undefined && options.domain === undefined && !servedByUs && !holdsDroppedOwnName;

    const { publicIps, refused, sawCgnat } = await discoverPublicIps(options, deps, previous?.announce);
    if (publicIps.length > 0) deps.log(`Public addresses: ${publicIps.join(", ")}`);

    // Reported, not enforced: setup goes on to do what it can, and each path below says what it managed.
    for (const check of (await deps.checkRequirements?.({ publicIps, httpsPort, caddyAdminPort, wsPort, ...(options.overrides?.httpPort ? { httpPort: options.overrides.httpPort } : {}) })) ?? []) {
        if ((check.status === "fail" || check.status === "warn") && !(skipsOwnCertificates && isOwnCertificateCheck(check))) deps.warn(formatCheck(check));
    }

    const ourCaddyRunning = await isOurCaddyRunning(caddyAdminPort, options.dataPath);
    const portState = ourCaddyRunning ? "free" : await deps.probePort(httpsPort);
    const portBusy = portState === "busy";
    const holder = portBusy ? await deps.findHolder(httpsPort) : undefined;
    if (portBusy) deps.warn(busyPortMessage(holder));

    // Path B is what is left when the IP certificate cannot work, so that is when it is worth asking.
    // Without a public IP there is nothing to match an answer against, so --domain --force is the way there.
    let domainAskedForNow = options.domain !== undefined;
    if (!domain && !options.announce && deps.ask && portBusy && publicIps.length > 0) {
        const answer = (await deps.ask("Domain name pointing at this machine (Enter to skip):")).trim();
        if (answer) {
            if (!isValidDomain(answer)) throw new SetupRefusedError(`Not a valid domain name: ${answer}`);
            domain = answer;
            domainAskedForNow = true;
        }
    }

    // A proxy answers for a forced name, so its records are not expected to match on later runs either.
    const force = options.force === true || (domain !== undefined && previous?.domain === domain && previous.domainForced === true);
    let records: ResolvedDomain = { v4: [], v6: [] };
    let domainUsable = domain !== undefined;
    if (domain) {
        records = await deps.resolveDomain(domain);
        if (!domainPointsHere(records, publicIps)) {
            const message = dnsMismatchMessage(domain, [...records.v4, ...records.v6], publicIps);
            // Refuse what the operator asked for now. A stored name going stale must not block repairing
            // the rest, so it is not announced for now, and is still stored for when its DNS is fixed.
            if (domainAskedForNow && !force) throw new SetupRefusedError(message);
            deps.warn(message);
            if (force) deps.warn("Continuing because of --force.");
            else domainUsable = false;
        }
    }

    // The daemon announces a stale name again when its DNS recovers, and does not touch the Caddyfile then, so a name
    // that was served here keeps its site. Caddy orders nothing for it while its certificate on disk is still valid for this CA.
    // Our Caddy cannot start with sites while another server holds the port, so there it waits for a rerun of setup.
    const staleOwnAddresses = (domain && !domainUsable ? [`/dns4/${domain}/tcp/${httpsPort}/tls/ws`, `/dns6/${domain}/tcp/${httpsPort}/tls/ws`] : []).filter((address) => !previous?.externalAnnounce?.includes(address));
    const staleWasAnnounced = staleOwnAddresses.filter((address) => previous?.announce.includes(address));
    const keepsStaleSite = !portBusy && (staleWasAnnounced.length > 0 || staleOwnAddresses.some((address) => previous?.droppedAnnounce?.includes(address)));
    const servedDomains = domain && (domainUsable || keepsStaleSite) ? [domain] : [];
    // A dropped name whose DNS points here again is in the same position when this run gets it no certificate: it
    // stays dropped, the daemon announces it again, and it needs its site and kubo's listener then.
    const ownDomainAddress = (address: string) => address.match(/^\/dns[46]?\/([^/]+)\//)?.[1] === domain && !previous?.externalAnnounce?.includes(address);
    const holdsRecoveredName = !portBusy && domain !== undefined && domainUsable && (previous?.droppedAnnounce ?? []).some(ownDomainAddress);

    const certificateNames = portBusy || skipsOwnCertificates ? [] : [...publicIps, ...(domain && domainUsable ? [domain] : [])];
    let issued: string[] = [];
    let failure: string | undefined;
    let bindDenied: { guidance: string; declined: boolean } | undefined;
    const spec: CaddyfileSpec = {
        ips: publicIps,
        domains: servedDomains,
        wsPort,
        adminPort: caddyAdminPort,
        dataDirectory: caddyDataDir(options.dataPath),
        acmeDirectory,
        ...(options.overrides?.httpsPort ? { httpsPort: options.overrides.httpsPort } : {}),
        ...(options.overrides?.httpPort ? { httpPort: options.overrides.httpPort } : {}),
        ...(options.overrides?.acmeTrustedRootsPath ? { acmeTrustedRootsPath: options.overrides.acmeTrustedRootsPath } : {})
    };
    const keepServing = async (served: ReachabilityConfig, reason: string): Promise<ReachabilityConfig> => {
        const message = `${reason}, so nothing changed and this node still announces ${served.announce.join(", ")}.`;
        if (options.announce) throw new SetupRefusedError(message);
        deps.warn(message);
        // A choice about AutoTLS made on this run needs none of what failed, so it is applied all the same. --autotls
        // is applied even when it was the stored choice already, since it also undoes an AutoTLS.Enabled set by hand.
        if (options.autoTls === undefined || ((served.autoTls === false) === autoTlsOptedOut && !planOptions.forceAutoTls)) return served;
        // Issuing certificates can take 90 s. An operator may have run disable or another setup during it, which must stand.
        const latest = await readReachabilityConfig(options.dataPath);
        if (JSON.stringify(latest) !== JSON.stringify(served)) {
            deps.log(CHANGED_MEANWHILE);
            return latest ?? served;
        }
        const { autoTls: _choice, autoTlsAnnounce: storedAutoTls, ...rest } = served;
        const chosen: ReachabilityConfig = { ...rest, ...(autoTlsOptedOut ? { autoTls: false } : storedAutoTls ? { autoTlsAnnounce: storedAutoTls } : {}) };
        const next = await applyKuboConfig({ ...chosen, mode: modeForAnnounced(chosen) }, options, true, planOptions);
        await restartAndVerifyKubo(next.config, next.kuboConfigChanged, options, deps);
        deps.log(autoTlsOptedOut ? "AutoTLS is now off for this node." : "AutoTLS is now on for this node.");
        return next.config;
    };
    // A router not answering says nothing about the address. Storing no IPs would also stop the daemon looking for them.
    if (servedByUs && publicIps.length === 0 && certificateNames.length === 0 && !portBusy) return keepServing(servedByUs, "No public address was found");
    if (certificateNames.length > 0) {
        deps.log(ACME_NOTICE);
        const previousCaddyfile = await fs.readFile(caddyfilePath(options.dataPath), "utf-8").catch(() => undefined);
        const result = await issueCertificates(spec, certificateNames, previous !== undefined && previous.acmeDirectory !== acmeDirectory, options, deps, autoTlsAnnounce.length > 0 ? forgeSuffix : undefined);
        issued = result.issued;
        failure = result.failure;
        bindDenied = result.bindDenied;
        // With --announce nobody was asked, and the handshake below does not need the permission.
        if (bindDenied && options.announce) deps.warn(bindDenied.guidance);
        if (servedByUs && issued.length === 0) {
            if (previousCaddyfile !== undefined) await fs.writeFile(caddyfilePath(options.dataPath), previousCaddyfile);
            if (bindDenied && !options.announce) throw new NeedsAnswerError(bindDenied.guidance);
            return keepServing(servedByUs, `No certificate could be issued (${failure ?? "Let's Encrypt could not reach this machine on TCP 80 or 443"})`);
        }
        // Keep only what worked, so the daemon's Caddy does not retry a name forever.
        await fs.writeFile(
            caddyfilePath(options.dataPath),
            generateCaddyfile({ ...spec, ips: publicIps.filter((ip) => issued.includes(ip)), domains: domain && (issued.includes(domain) || keepsStaleSite || holdsRecoveredName) ? [domain] : [] })
        );
    } else {
        // Nothing for our Caddy to serve now, so the daemon must not keep starting it for old sites.
        await fs.mkdir(reachabilityDir(options.dataPath), { recursive: true });
        await fs.writeFile(caddyfilePath(options.dataPath), generateCaddyfile({ ...spec, ips: [], domains: keepsStaleSite ? [domain!] : [] }));
    }
    const issuedIps = publicIps.filter((ip) => issued.includes(ip));
    const domainIssued = domain !== undefined && issued.includes(domain);
    if (domain && domainUsable && !portBusy && !skipsOwnCertificates && !domainIssued) deps.warn(`No certificate was issued for ${domain}. ${failure ?? "Let's Encrypt could not reach this machine on TCP 80 or 443 through that name."}`);

    if (issuedIps.length > 0 && issuedIps.every((ip) => net.isIPv6(ip))) deps.warn(IPV6_ONLY_CAVEAT);
    if (issuedIps.length > 0 && !publicIps.some((ip) => net.isIPv6(ip))) deps.log(NO_IPV6_HINT);
    if (deps.platform === "win32" && issued.length > 0) deps.log(windowsFirewallGuidance());

    // WSS through Caddy or a proxy needs kubo's loopback listener and the filter removal. Without something to terminate
    // it, or an operator who said they are setting that up, those edits would cost something and buy nothing.
    const wantsWss = (externalAnnounce: string[]) => issued.length > 0 || externalAnnounce.length > 0 || keepsStaleSite || holdsRecoveredName || (portBusy && domain !== undefined && domainUsable);

    const buildConfig = (externalAnnounce: string[], serveWss: boolean): ReachabilityConfig => {
        const announce = [
            ...issuedIps.map((ip) => announceForIp(ip, httpsPort)),
            ...(domain && domainIssued ? [domainAnnounceAddress(domain, httpsPort, records)] : []),
            ...externalAnnounce
        ];
        // Kept so the daemon can restore a name that recovers later, unless this run announced it again. A domain
        // this run moved away from is forgotten, because it has no site here and the daemon would announce it anyway.
        const stillDropped = [...new Set([...(previous?.droppedAnnounce ?? []), ...(keepsStaleSite ? staleWasAnnounced : [])])].filter(
            (address) => !announce.includes(address) && (address.match(/^\/dns[46]?\/([^/]+)\//)?.[1] === domain || externalAnnounce.includes(address))
        );
        return {
            version: 1,
            enabled: true,
            mode: deriveMode({ ip: issuedIps.length > 0, domain: domainIssued, proxy: externalAnnounce.length > 0, autoTls: autoTlsAnnounce.length > 0 }),
            wsPort,
            announce,
            ...(serveWss ? {} : { serveWss: false }),
            publicIps: issuedIps,
            ...(domain ? { domain } : {}),
            ...(domain && force ? { domainForced: true } : {}),
            ...(externalAnnounce.length > 0 ? { externalAnnounce } : {}),
            ...(stillDropped.length > 0 ? { droppedAnnounce: stillDropped } : {}),
            ...(autoTlsOptedOut ? { autoTls: false } : {}),
            ...(autoTlsAnnounce.length > 0 ? { autoTlsAnnounce } : {}),
            staging: options.staging,
            acmeDirectory,
            caddyAdminPort,
            ...(options.overrides?.httpsPort ? { httpsPort: options.overrides.httpsPort } : {}),
            ...(options.overrides?.httpPort ? { httpPort: options.overrides.httpPort } : {}),
            ...(options.overrides?.acmeTrustedRootsPath ? { acmeTrustedRootsPath: options.overrides.acmeTrustedRootsPath } : {})
        };
    };

    // The listeners go first: the operator's proxy has nothing to forward to until kubo has its ws port.
    let externalAnnounce = previous?.externalAnnounce ?? [];
    let applied = await applyKuboConfig(
        { ...buildConfig(externalAnnounce, wantsWss(externalAnnounce) || options.announce !== undefined), ...(previous?.kuboEdits ? { kuboEdits: previous.kuboEdits } : {}) },
        options, true, planOptions);
    // The config is the decision now. A decline left behind would only show up again after a purge.
    await clearReachabilityDeclined(options.dataPath);
    await restartAndVerifyKubo(applied.config, applied.kuboConfigChanged, options, deps);

    if (options.announce) {
        const identity = await kuboIdentity(options.kuboRpcUrl);
        if (!identity) throw new SetupRefusedError("--announce is verified by dialling this node through it, so the daemon must be running.");
        let handshakeMs: number | undefined;
        let dialedThrough: Awaited<ReturnType<SetupDependencies["dial"]>>["dns"];
        try {
            ({ handshakeMs, dns: dialedThrough } = await dialWithRetries(`${options.announce}/p2p/${identity.peerId}`, deps));
        } catch (error) {
            // Back to how it was before this attempt, so a failed try does not cost AutoTLS or the filter.
            applied = await applyKuboConfig(
                { ...buildConfig(externalAnnounce, wantsWss(externalAnnounce)), ...(applied.config.kuboEdits ? { kuboEdits: applied.config.kuboEdits } : {}) },
                options, true, planOptions);
            await restartAndVerifyKubo(applied.config, applied.kuboConfigChanged, options, deps);
            throw new SetupRefusedError(`Could not complete a libp2p handshake with this node through ${options.announce}, so it was not announced: ${(error as Error).message}`);
        }
        deps.log(`Verified ${options.announce} with a libp2p handshake${handshakeMs === undefined ? "" : ` that took ${formatSeconds(handshakeMs)}`}.`);
        // The handshake goes where public DNS leads. Without it, MagicDNS can lead a ts.net name straight back to this machine.
        if (dialedThrough?.source === "system")
            deps.warn(`No public DNS resolver could be reached, so ${dialedThrough.name} was resolved by this machine's own resolver${dialedThrough.ips.length > 0 ? ` (${dialedThrough.ips.join(", ")})` : ""}. That may not be where the name leads browsers, so test the address from another network.`);
        // Announced all the same: it works, and the daemon and `status` keep watching how long it takes.
        if (handshakeMs !== undefined && handshakeMs >= SLOW_HANDSHAKE_MS)
            deps.warn(`The handshake through ${options.announce} took ${formatSeconds(handshakeMs)}, and browsers give up on an address after ${formatSeconds(BROWSER_DIAL_TIMEOUT_MS)}, so some may fail to connect. Check it again with: bitsocial reachability status`);
        externalAnnounce = [...new Set([...externalAnnounce, options.announce])];
        applied = await applyKuboConfig({ ...buildConfig(externalAnnounce, true), ...(applied.config.kuboEdits ? { kuboEdits: applied.config.kuboEdits } : {}) }, options, true, planOptions);
        await restartAndVerifyKubo(applied.config, applied.kuboConfigChanged, options, deps);
    }
    // AutoTLS registers only on an address the internet reaches, so with none found there is nothing to wait for.
    let autoTlsVerified = false;
    if (!autoTlsOptedOut && publicIps.length > 0) {
        const autoTls = await waitForAutoTls(forgeSuffix, options, deps);
        if (autoTls) {
            autoTlsVerified = autoTls.verified.length > 0;
            if (autoTls.announced.length === 0)
                deps.log("kubo has no AutoTLS address yet. It can take some minutes, and never comes if the internet cannot reach kubo's swarm port. The daemon reports it when it arrives, and so does: bitsocial reachability status");
            // The wait can take a minute. An operator may have run disable during it, which must stand, whether or not
            // there is anything to write.
            const latest = await readReachabilityConfig(options.dataPath);
            if (latest && !latest.enabled) {
                deps.log("Reachability was disabled while setup was running, so it stays off. To turn it on, run: bitsocial reachability enable");
                return latest;
            }
            // Another setup run that finished meanwhile wrote choices this run does not know.
            if (latest && JSON.stringify(latest) !== JSON.stringify(applied.config)) {
                deps.log(CHANGED_MEANWHILE);
                return latest;
            }
            if (autoTls.announced.join() !== autoTlsAnnounce.join()) {
                autoTlsAnnounce = autoTls.announced;
                // Only config.json changes: kubo announces these itself.
                applied = await applyKuboConfig({ ...buildConfig(externalAnnounce, applied.config.serveWss !== false), ...(applied.config.kuboEdits ? { kuboEdits: applied.config.kuboEdits } : {}) }, options, true, planOptions);
            }
        }
    }
    const { config } = applied;

    if (config.announce.length > 0) {
        deps.log("Announced browser addresses:");
        for (const address of [...config.announce, ...(config.autoTlsAnnounce ?? [])]) deps.log(`  ${address}`);
        const testHost = issuedIps[0] ?? (domainIssued ? domain : undefined);
        if (testHost) deps.log(testCommandHint(testHost, httpsPort));
        const proxiedHint = options.announce ? proxiedAddressTestHint(options.announce) : undefined;
        if (proxiedHint) deps.log(proxiedHint);
        // A node its proxy already serves has an address without the permission, so nothing is left to answer.
        if (bindDenied && !options.announce) deps.warn(`This node got no certificate of its own: ${failure}.\n${bindDenied.guidance}`);
        if (skipsOwnCertificates && publicIps.length > 0 && !portBusy)
            deps.log(`This run only announced the address you passed. To also serve WSS on this machine's own ${publicIps.join(", ")}, run: bitsocial reachability setup`);
        return config;
    }

    // AutoTLS alone is a WSS address, so nothing below is a problem any more: each becomes a way to add a second address.
    if (autoTlsVerified) {
        deps.log("Announced browser addresses:");
        for (const address of config.autoTlsAnnounce ?? []) deps.log(`  ${address}`);
        if (portBusy && domain && domainUsable) {
            deps.log(autoTlsWorksHint(forgeSuffix, "To add it through the server holding TCP 443:"));
            deps.log(reverseProxySnippet(holder, domain, wsPort));
        } else if (bindDenied) {
            deps.log(autoTlsWorksHint(forgeSuffix, `To add it, give Caddy permission to bind TCP 443 and run setup again:\n${bindDenied.guidance}`));
        } else if (portBusy) {
            deps.log(autoTlsWorksHint(forgeSuffix, "To add it through the program holding TCP 443:"));
            deps.log(existingServerGuidance(holder, publicIps.find((ip) => net.isIPv4(ip)) ?? publicIps[0]!, wsPort, httpsPort));
        } else {
            deps.log(autoTlsWorksHint(forgeSuffix, `This run could not add it: ${failure ?? "Let's Encrypt could not reach this machine on TCP 80 or 443"}.`));
        }
        return config;
    }

    if (portBusy && domain && domainUsable) {
        deps.warn(noWssStatement("no reverse proxy has been verified yet"));
        deps.log(reverseProxySnippet(holder, domain, wsPort));
        if (!deps.confirm) throw new NeedsAnswerError(`Set up the reverse proxy above, then rerun setup with --announce. kubo is listening on 127.0.0.1:${wsPort}.`);
        return config;
    }
    // Before the branches on what was found: a forced domain is tried with no public address too.
    if (bindDenied) {
        deps.warn(noWssStatement(BIND_DENIED_REASON));
        // The permission is the direct fix, so it comes first. The config is already written, so the ws port in
        // the steps below is the one a later --announce finds (#260).
        deps.warn(bindDenied.guidance);
        deps.log("If you cannot grant that permission, the following needs none:");
        deps.log(tailscaleFunnelGuidance(wsPort, deps.inContainer));
        if (!bindDenied.declined) throw new NeedsAnswerError("Caddy may not bind TCP 443, so this node has no WSS address yet. Follow one of the two routes printed above.");
        return config;
    }
    if (publicIps.length === 0) {
        const reason = sawCgnat ? "this network is behind carrier-grade NAT and has no global IPv6" : "no public IPv4 or global IPv6 address was found";
        deps.warn(unreachableStatement(refused.length > 0 ? `${reason}; the router refused ${refused.join(", ")}` : reason));
        deps.log(tailscaleFunnelGuidance(wsPort, deps.inContainer));
        return config;
    }
    if (portBusy) {
        deps.warn(noWssStatement("another program holds TCP 443"));
        deps.log(existingServerGuidance(holder, publicIps.find((ip) => net.isIPv4(ip)) ?? publicIps[0]!, wsPort, httpsPort));
        if (!deps.confirm) throw new NeedsAnswerError("Setting up browser access through the program holding TCP 443 needs you to act, as printed above.");
        return config;
    }
    const reason = failure ?? "Let's Encrypt could not reach this machine on TCP 80 or 443";
    deps.warn(noWssStatement(refused.length > 0 ? `${reason}; the router refused ${refused.join(", ")}` : reason));
    deps.log(tailscaleFunnelGuidance(wsPort, deps.inContainer));
    return config;
}
