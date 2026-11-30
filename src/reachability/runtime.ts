import type { ChildProcess } from "child_process";
import fs from "fs/promises";
import net from "net";
import path from "path";
import { isAutoTlsCertificateExpiring, autoTlsAddressesOf, autoTlsCertificateWarning, FORGE_DOWN_AFTER_CHECKS, forgeDownMessage, isForgeFailure, readAutoTlsCertificates } from "./autotls.js";
import { caddyBinaryPath, caddyfilePath, caddyfileServesDomain, ensureCaddyBinary, generateCaddyfile, isOurCaddyRunning, reloadCaddy, startCaddy, stopCaddy, waitForCertificates } from "./caddy.js";
import { NO_PUBLIC_ADDRESS_MESSAGE, noPublicAddressFix } from "./checks.js";
import { detectContainer, isPublicMultiaddr, kuboAutonat, kuboIdentity, type KuboAutonat, lanIpv4FromInterfaces, publicIpsFromInterfaces, publicIpsFromMultiaddrs, shutdownKubo } from "./discovery.js";
import { bindDeniedGuidance, isBindDenied } from "./guidance.js";
import { autoTlsDomainSuffix, kuboCanServeAutoTls } from "./kubo-config.js";
import { discoverNatRouter, type NatRouter } from "./nat.js";
import { applyKuboConfig, modeChangedMessage, modeForAnnounced, resolveDomainRecords, type ResolvedDomain } from "./setup.js";
import {
    caddyDataDir,
    currentCertificates,
    isSameCertificateName,
    readIssuedCertificates,
    isReachabilityDeclined,
    readReachabilityConfig,
    readReachabilityRuntimeStatus,
    writeReachabilityConfig,
    writeReachabilityRuntimeStatus,
    type ReachabilityConfig,
    type ReachabilityRuntimeStatus,
    type WssAddressCheck
} from "./state.js";
import { formatFunnelIngress, funnelIngressCheck, isFunnelAddress, type RunCommand } from "./tailscale.js";
import { setTimeout as delay } from "timers/promises";
import {
    autonatEvidence,
    checkWssAddresses,
    describeWssCheck,
    desktopOnlyMessage,
    handshakeFailedMessage,
    handshakeSucceededMessage,
    isBrowserAddress,
    slowHandshakeMessage,
    summarizeWssResult,
    unconfirmedMessage,
    unverifiedMessage,
    verifyUnmanagedAddresses,
    webTransportReachedMessage,
    webTransportUntestedMessage,
    type DialAddress
} from "./unmanaged.js";

export const CHECK_INTERVAL_MS = 5 * 60 * 1000;
export const LEASE_REFRESH_INTERVAL_MS = 20 * 60 * 1000;
export const CADDY_WATCH_INTERVAL_MS = 5000;
// How often the announced WSS addresses are dialed the way `status` dials them, unless the daemon's flag says otherwise.
export const WSS_CHECK_INTERVAL_MS = 15 * 60 * 1000;
// Not at once: kubo and Caddy may still be starting, and a failure then would be a false alarm.
const WSS_CHECK_FIRST_DELAY_MS = 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
export const STALE_NAME_DROP_AFTER_MS = 24 * HOUR_MS;
export const CERTIFICATE_WARNING_HOURS = 24;
const ISSUANCE_RETRY_MIN_MS = HOUR_MS;
const ISSUANCE_RETRY_MAX_MS = 24 * HOUR_MS;

const BROWSER_ADDRESS_ATTEMPTS = 8;
const BROWSER_ADDRESS_RETRY_MS = 15_000;
// kubo's announced addresses fill in over its first minutes, from UPnP and from what peers observe.
export const PUBLIC_ANNOUNCE_ATTEMPTS = 8;
// kubo documents 5-15 minutes for AutoTLS's certificate, plus an hour's registration delay unless AutoTLS.Enabled is explicitly true.
const autoTlsAttempts = (minutes: number) => (minutes * 60_000) / BROWSER_ADDRESS_RETRY_MS;
const autoTlsWaitMinutes = (kuboConfig: any): number | undefined => {
    const enabled = kuboConfig?.AutoTLS?.Enabled;
    if (kuboConfig === undefined || enabled === false) return undefined;
    return enabled === true ? 20 : 80;
};
// kubo shows its AutoTLS address again within seconds of a restart when it holds the certificate, so this many
// five-minute checks without one means it has none.
export const AUTOTLS_DROP_AFTER_MISSING_CHECKS = 3;
export const UNDECIDED_RECHECK_INTERVAL_MS = HOUR_MS;
export const DECLINED_MESSAGE = "Reachability is off because it was declined. To turn it on, run: bitsocial reachability setup";
export const NOT_CONFIGURED_MESSAGE = "Browsers cannot reach this node. To fix that, run: bitsocial reachability setup";
// The daemon summarizes a reachability problem in one line and points at `status` for the full picture, rather than
// reproducing its Diagnostics and Suggestions (such as the no-peers wording or the Tailscale Funnel advice) here.
export const STATUS_HINT = "For the full diagnosis and what to do, run: bitsocial reachability status";

// The IPs we should now serve, or undefined for no change. A family we find nothing for is left alone,
// because a router not answering or kubo not yet having peers says nothing about the address.
export function planIpChange(current: string[], derived: string[]): string[] | undefined {
    const next: string[] = [];
    for (const isFamily of [net.isIPv4, net.isIPv6]) {
        const held = current.filter((ip) => isFamily(ip));
        const seen = derived.filter((ip) => isFamily(ip));
        if (seen.length === 0) next.push(...held);
        else {
            const stillHeld = held.filter((ip) => seen.some((other) => isSameCertificateName(ip, other)));
            next.push(...(stillHeld.length > 0 ? stillHeld : seen.slice(0, 1)));
        }
    }
    const unchanged = next.length === current.length && next.every((ip) => current.some((other) => isSameCertificateName(ip, other)));
    return unchanged ? undefined : next;
}

export interface AnnouncedName {
    name: string;
    address: string;
    // A proxy is meant to answer for the name, so only its disappearing counts as failure.
    onlyRequireResolution: boolean;
}

export function announcedNames(config: ReachabilityConfig): AnnouncedName[] {
    const names: AnnouncedName[] = [];
    for (const address of [...config.announce, ...(config.droppedAnnounce ?? [])]) {
        const name = address.match(/^\/dns[46]?\/([^/]+)\//)?.[1];
        if (!name) continue;
        const isProxied = (config.externalAnnounce ?? []).includes(address) || (name === config.domain && config.domainForced === true);
        names.push({ name, address, onlyRequireResolution: isProxied });
    }
    return names;
}

export function isNameHealthy(entry: AnnouncedName, records: ResolvedDomain, publicIps: string[]): boolean {
    const resolved = [...records.v4, ...records.v6];
    if (resolved.length === 0) return false;
    if (entry.onlyRequireResolution) return true;
    return resolved.some((ip) => publicIps.some((own) => isSameCertificateName(ip, own)));
}

export type NameVerdict = { warn: boolean; drop: boolean; restore: boolean; failingSince?: string };

export function judgeName(healthy: boolean, previous: { failingSince?: string; droppedFromAnnounce?: boolean } | undefined, lastWarnedAt: number | undefined, now: number): NameVerdict {
    if (healthy) return { warn: false, drop: false, restore: previous?.droppedFromAnnounce === true };
    const failingSince = previous?.failingSince ?? new Date(now).toISOString();
    return {
        warn: lastWarnedAt === undefined || now - lastWarnedAt >= HOUR_MS,
        drop: previous?.droppedFromAnnounce !== true && now - new Date(failingSince).getTime() >= STALE_NAME_DROP_AFTER_MS,
        restore: false,
        failingSince
    };
}

export const staleNameWarning = (address: string, since: string) =>
    `${address} has not pointed at this node since ${since}. It is dropped from the announced addresses after 24 hours. Fix its DNS or run: bitsocial reachability setup`;

// Every WSS address the node has: the ones setup told kubo to announce, and kubo's own AutoTLS ones.
export const wssAddressesOf = (config: Pick<ReachabilityConfig, "announce" | "autoTlsAnnounce">): string[] => [...new Set([...config.announce, ...(config.autoTlsAnnounce ?? [])])];

export interface RuntimeDependencies {
    dataPath: string;
    kuboRepoPath: string;
    kuboRpcUrl: URL;
    log: (message: string) => void;
    warn: (message: string) => void;
    now?: () => number;
    // Overridable so tests can drive every decision without a router, DNS or real Caddy.
    derivePublicIps?: () => Promise<string[]>;
    resolveDomain?: (name: string) => Promise<ResolvedDomain>;
    caddy?: {
        start: (onExit: (lastOutput?: string) => void) => Promise<void>;
        stop: () => Promise<void>;
        reload: (caddyfile: string) => Promise<void>;
        isUp: () => Promise<boolean>;
    };
    restartKubo?: () => Promise<void>;
    waitForIssuance?: (config: ReachabilityConfig, names: string[]) => Promise<string[]>;
    discoverRouter?: () => Promise<NatRouter | undefined>;
    hasPublicIpv4Interface?: () => boolean;
    lanIpv4?: () => string | undefined;
    platform?: string;
    detectContainer?: () => Promise<boolean>;
    kuboIdentity?: () => Promise<{ peerId: string; addresses: string[] } | undefined>;
    dialAddress?: DialAddress;
    localIps?: string[];
    browserAddressRetryMs?: number;
    // AutoNAT's results, so the not-configured warning can tell WebTransport and desktop peers apart from nothing.
    autonat?: () => Promise<KuboAutonat | undefined>;
    // What running kubo announces, for the start-up check that something public is among it; undefined while kubo is down.
    announcedAddresses?: () => Promise<string[] | undefined>;
    // IPs counted as public, so tests can stand loopback in for a public address.
    treatAsPublic?: string[];
    // How often to check the announced WSS addresses. 0 turns the check off. Set from the daemon's --wssCheckIntervalMinutes.
    wssCheckIntervalMs?: number;
    wssCheckFirstDelayMs?: number;
    // Where routine results go: the log file, not the operator's terminal. Falls back to log.
    record?: (message: string) => void;
    // The tailscale command, so tests need no Tailscale.
    runTailscale?: RunCommand;
}

export class ReachabilityRuntime {
    private readonly deps: RuntimeDependencies;
    private readonly now: () => number;
    private caddyChild: ChildProcess | undefined;
    private caddyRunning = false;
    private caddyAdopted = false;
    private watchQueue: Promise<unknown> = Promise.resolve();
    private expectingCaddyExit = false;
    private leases: Promise<void> | undefined;
    private stopping = false;
    // Ends the slow waits, so they cannot hold up the daemon's shutdown.
    private readonly stopController = new AbortController();
    private loadedCaddyfile: string | undefined;
    private router: NatRouter | undefined;
    private pendingIps: string | undefined;
    // By family, not address: what blocks one address, usually a firewall, blocks the host's other IPv6 addresses too.
    private readonly issuanceBackoff = new Map<number, { failures: number; retryAt: number; heldAtFailure: string[] }>();
    private readonly lastWarned = new Map<string, number>();
    private timers: NodeJS.Timeout[] = [];
    private checkInFlight: Promise<void> | undefined;
    private browserAddressCheck: Promise<void> | undefined;
    private publicAnnounceCheck: Promise<void> | undefined;
    // What the last check of an undecided node found, so an hourly check repeats warnings but not successes.
    private browserAddressesWork: boolean | undefined;
    private wssCheckInFlight: Promise<void> | undefined;
    private statusWrites: Promise<void> = Promise.resolve();
    // Announced addresses whose last periodic check was slow or failed, so a recovery is logged once.
    private readonly wssTrouble = new Set<string>();
    private funnelIngressSlow = false;
    // How many periodic checks in a row an AutoTLS address failed in a way that points at the forge.
    private readonly forgeFailures = new Map<string, number>();
    // Tried once per daemon: a kubo without a /tcp listener has nothing to serve AutoTLS on, and would be asked every check.
    private autoTlsMigrationTried = false;
    // How many checks in a row running kubo announced no AutoTLS address while one is on record.
    private autoTlsMissingChecks = 0;

    constructor(deps: RuntimeDependencies) {
        this.deps = deps;
        this.now = deps.now ?? Date.now;
    }

    private warnThrottled(key: string, message: string) {
        const last = this.lastWarned.get(key);
        if (last !== undefined && this.now() - last < HOUR_MS) return;
        this.lastWarned.set(key, this.now());
        this.deps.warn(message);
    }

    private warnCaddyStartFailed(error: unknown) {
        if (!this.stopping) this.warnThrottled("caddy-start", `Caddy could not start: ${(error as Error).message}`);
    }

    async start(): Promise<void> {
        this.publicAnnounceCheck = this.warnIfNothingPublicAnnounced().catch((error) => this.deps.warn(String(error)));
        const config = await this.readConfig();
        if (!config) {
            if (await isReachabilityDeclined(this.deps.dataPath)) this.deps.log(DECLINED_MESSAGE);
            else await this.reportNotConfigured();
        } else if (config.enabled) {
            await this.printAddresses(config);
        }
        // A failed start, e.g. a download error, must not stop the checks: the next tick tries again.
        await this.watchCaddy().catch((error) => this.warnCaddyStartFailed(error));
        // That can take minutes on a first download, and stop() has nothing to clean up if it came during them.
        if (this.stopping) return;
        // setup's lease may have expired while no daemon was running, so this cannot wait for the first refresh.
        this.leases = this.refreshLeases().catch((error) => this.deps.warn(String(error)));
        this.timers.push(setInterval(() => void this.watchCaddy().catch((error) => this.warnCaddyStartFailed(error)), CADDY_WATCH_INTERVAL_MS));
        this.timers.push(setInterval(() => void this.runChecks().catch((error) => this.deps.warn(String(error))), CHECK_INTERVAL_MS));
        this.timers.push(setInterval(() => void this.refreshLeases().catch((error) => this.deps.warn(String(error))), LEASE_REFRESH_INTERVAL_MS));
        this.timers.push(setInterval(() => void this.recheckUndecided().catch((error) => this.deps.warn(String(error))), UNDECIDED_RECHECK_INTERVAL_MS));
        // Node turns a timer longer than this into one that fires after 1 ms.
        const wssCheckIntervalMs = Math.min(this.deps.wssCheckIntervalMs ?? WSS_CHECK_INTERVAL_MS, 2 ** 31 - 1);
        if (wssCheckIntervalMs > 0) {
            const check = () => void this.runWssCheck().catch((error) => this.deps.warn(String(error)));
            const firstDelayMs = Math.min(this.deps.wssCheckFirstDelayMs ?? WSS_CHECK_FIRST_DELAY_MS, wssCheckIntervalMs);
            this.timers.push(
                setTimeout(() => {
                    check();
                    if (this.stopping) return;
                    const interval = setInterval(check, wssCheckIntervalMs);
                    interval.unref();
                    this.timers.push(interval);
                }, firstDelayMs)
            );
        } else {
            // A result from before the check was turned off would otherwise stay on record, and be shown, indefinitely.
            await this.forgetWssChecks().catch((error) => this.deps.warn(String(error)));
        }
        for (const timer of this.timers) timer.unref();
    }

    // Once, on every node whatever its reachability config: a node nobody can dial seeds nothing, and its operator
    // probably thinks it does. A kubo that never answers says nothing about its addresses, so that stays quiet.
    private async warnIfNothingPublicAnnounced(): Promise<void> {
        const announced = this.deps.announcedAddresses ?? (async () => (await kuboIdentity(this.deps.kuboRpcUrl))?.addresses);
        const override = process.env["BITSOCIAL_TEST_REACHABILITY_PUBLIC_IPS"];
        const treatAsPublic = this.deps.treatAsPublic ?? (override ? override.split(",") : []);
        const { signal } = this.stopController;
        let answered = false;
        for (let attempt = 1; attempt <= PUBLIC_ANNOUNCE_ATTEMPTS; attempt++) {
            if (this.stopping) return;
            const addresses = await announced();
            if (addresses !== undefined) {
                answered = true;
                if (addresses.some((address) => isPublicMultiaddr(address, treatAsPublic))) return;
            }
            if (attempt < PUBLIC_ANNOUNCE_ATTEMPTS)
                await delay(this.deps.browserAddressRetryMs ?? BROWSER_ADDRESS_RETRY_MS, undefined, { signal, ref: false }).catch(() => {});
        }
        if (!answered || this.stopping) return;
        const inContainer = await (this.deps.detectContainer ?? detectContainer)();
        this.deps.warn(`${NO_PUBLIC_ADDRESS_MESSAGE}. Fix: ${noPublicAddressFix(inContainer)}`);
    }

    // Setup writing a config or the operator declining both end the reminders, including a wait already under way.
    private async isDecided(): Promise<boolean> {
        return (await this.readConfig()) !== undefined || (await isReachabilityDeclined(this.deps.dataPath));
    }

    private async browserAddressSources() {
        const identity = this.deps.kuboIdentity ?? (() => kuboIdentity(this.deps.kuboRpcUrl));
        // pkc-js may be rewriting this file as the daemon starts, so a parse error is as possible as a missing file.
        const kuboConfig = await fs
            .readFile(path.join(this.deps.kuboRepoPath, "config"), "utf-8")
            .then((text) => JSON.parse(text))
            .catch(() => undefined);
        const inConfig: string[] = [...(kuboConfig?.Addresses?.Announce ?? []), ...(kuboConfig?.Addresses?.AppendAnnounce ?? [])];
        const running = (await identity())?.addresses;
        const hasBrowserAddress = [...(running ?? []), ...inConfig].some((address) => isBrowserAddress(address));
        return { identity, kuboConfig, inConfig, hasBrowserAddress };
    }

    private async reportNotConfigured() {
        const { identity, kuboConfig, inConfig, hasBrowserAddress } = await this.browserAddressSources();
        let attempts = BROWSER_ADDRESS_ATTEMPTS;
        if (!hasBrowserAddress) {
            // kubo shows no AutoTLS address until the certificate arrives, and never does behind NAT, so this has to end in a warning.
            const waitMinutes = autoTlsWaitMinutes(kuboConfig);
            if (waitMinutes === undefined) {
                this.reportNoWorkingAddress(await this.notConfiguredMessage());
                return;
            }
            this.deps.log(`kubo has no browser address yet. AutoTLS may still be getting a certificate, so this will check again for up to ${waitMinutes} minutes.`);
            attempts = autoTlsAttempts(waitMinutes);
        }
        // kubo may have only just started, and its certificates may be on their way, so one failed dial proves little.
        this.trackBrowserAddressCheck(this.verifyBrowserAddresses(identity, inConfig, attempts));
    }

    // Repeats the start's check every hour while nobody has decided, so the warning keeps showing up in a log
    // nobody reads at boot. One attempt and no AutoTLS wait: an hour has passed since the last one.
    async recheckUndecided(): Promise<void> {
        // A check still running, such as the start's AutoTLS wait, reports for itself.
        if (this.stopping || this.browserAddressCheck || (await this.isDecided())) return;
        this.trackBrowserAddressCheck(
            (async () => {
                const { identity, inConfig, hasBrowserAddress } = await this.browserAddressSources();
                if (this.stopping || (await this.isDecided())) return;
                if (!hasBrowserAddress) this.reportNoWorkingAddress(await this.notConfiguredMessage());
                else await this.verifyBrowserAddresses(identity, inConfig, 1);
            })()
        );
        await this.browserAddressCheck;
    }

    private trackBrowserAddressCheck(check: Promise<void>) {
        const tracked: Promise<void> = check
            .catch((error) => this.deps.warn(String(error)))
            .finally(() => {
                if (this.browserAddressCheck === tracked) this.browserAddressCheck = undefined;
            });
        this.browserAddressCheck = tracked;
    }

    // No WSS address works, but that need not mean no browser can connect: AutoNAT may have reached kubo's WebTransport
    // port, or not tested it yet so soon after start (the hourly recheck then has an answer), and desktop peers may reach it.
    private async notConfiguredMessage(): Promise<string> {
        const evidence = autonatEvidence(await (this.deps.autonat ?? (() => kuboAutonat(this.deps.kuboRpcUrl)))());
        if (evidence.webTransportReached.length > 0)
            return `${webTransportReachedMessage(evidence.webTransportReached)}. To add WSS for the rest, run: bitsocial reachability setup`;
        if (evidence.webTransportUntested.length > 0) return `${webTransportUntestedMessage(evidence.webTransportUntested)}. To add WSS, run: bitsocial reachability setup`;
        if (evidence.reached.length > 0) return `${desktopOnlyMessage(evidence.reached)}. To fix that, run: bitsocial reachability setup`;
        return NOT_CONFIGURED_MESSAGE;
    }

    private reportNoWorkingAddress(message: string) {
        this.browserAddressesWork = false;
        this.deps.warn(`${message}. ${STATUS_HINT}`);
    }

    private async verifyBrowserAddresses(identity: NonNullable<RuntimeDependencies["kuboIdentity"]>, inConfig: string[], attempts: number) {
        const { signal } = this.stopController;
        for (let attempt = 1; ; attempt++) {
            const results = await verifyUnmanagedAddresses({
                running: (await identity())?.addresses,
                config: inConfig,
                signal,
                ...(this.deps.dialAddress ? { dial: this.deps.dialAddress } : {}),
                ...(this.deps.resolveDomain ? { resolve: this.deps.resolveDomain } : {}),
                ...(this.deps.localIps ? { localIps: this.deps.localIps } : {})
            });
            // setup may have taken over while this ran, or the operator declined.
            if (this.stopping || (await this.isDecided())) return;
            const succeeded = results.filter(({ status }) => status === "ok");
            if (succeeded.length > 0) {
                if (this.browserAddressesWork !== true) for (const { address } of succeeded) this.deps.log(handshakeSucceededMessage(address));
                this.browserAddressesWork = true;
                return;
            }
            if (attempt >= attempts) {
                const failed = results.filter(({ status }) => status === "failed");
                const unconfirmed = results.filter(({ status }) => status === "unconfirmed");
                const unverified = results.filter(({ status }) => status === "unverified");
                const reasons = [
                    ...(failed.length > 0 ? [handshakeFailedMessage(failed)] : []),
                    ...(unconfirmed.length > 0 ? [unconfirmedMessage(unconfirmed)] : []),
                    ...(unverified.length > 0 ? [unverifiedMessage(unverified)] : [])
                ];
                this.reportNoWorkingAddress([...(unconfirmed.length > 0 ? [] : [await this.notConfiguredMessage()]), ...reasons].join(". "));
                return;
            }
            await delay(this.deps.browserAddressRetryMs ?? BROWSER_ADDRESS_RETRY_MS, undefined, { signal, ref: false }).catch(() => {});
            if (this.stopping) return;
        }
    }

    private async readConfig(): Promise<ReachabilityConfig | undefined> {
        try {
            return await readReachabilityConfig(this.deps.dataPath);
        } catch (error) {
            this.warnThrottled("config", `Reachability is not running: ${(error as Error).message}`);
            return undefined;
        }
    }

    private readKuboConfigFile(): Promise<any> {
        // pkc-js may be rewriting this file, so a parse error is as possible as a missing file.
        return fs
            .readFile(path.join(this.deps.kuboRepoPath, "config"), "utf-8")
            .then((text) => JSON.parse(text))
            .catch(() => undefined);
    }

    private async printAddresses(config: ReachabilityConfig) {
        this.deps.log(`Browser addresses: ${wssAddressesOf(config).join(", ") || "none (WebTransport only)"}`);
        const names = [...config.publicIps, ...(config.domain ? [config.domain] : [])];
        const certificates = currentCertificates(await readIssuedCertificates(this.deps.dataPath, new Date(this.now())), config.acmeDirectory, names);
        for (const certificate of certificates) this.deps.log(`Certificate for ${certificate.names.join(", ")} expires ${certificate.notAfter}`);
    }

    private get caddy() {
        return (
            this.deps.caddy ?? {
                start: async (onExit: (lastOutput?: string) => void) => {
                    const binaryPath = await ensureCaddyBinary(this.deps.dataPath, { signal: this.stopController.signal });
                    let output = "";
                    this.caddyChild = startCaddy(this.deps.dataPath, binaryPath, (line) => {
                        output = (output + line).slice(-2000);
                    });
                    this.caddyChild.once("exit", () => {
                        this.caddyChild = undefined;
                        onExit(output.trim().split("\n").at(-1));
                    });
                },
                stop: async () => {
                    const config = await this.readConfig();
                    if (config) await stopCaddy(config.caddyAdminPort).catch(() => this.caddyChild?.kill());
                    else this.caddyChild?.kill();
                },
                reload: async (caddyfile: string) => {
                    const config = await this.readConfig();
                    if (config) await reloadCaddy(config.caddyAdminPort, caddyfile);
                },
                isUp: async () => {
                    const config = await this.readConfig();
                    return config ? isOurCaddyRunning(config.caddyAdminPort, this.deps.dataPath) : false;
                }
            }
        );
    }

    // Runs every few seconds, so `setup`, `enable` and `disable` take effect on a running daemon and
    // a crashed Caddy comes back the same way a crashed kubo does.
    // Serialized: a slow start, such as the first download, would otherwise overlap the next tick and spawn twice.
    watchCaddy(): Promise<void> {
        const run = this.watchQueue.then(() => this.watchCaddyOnce());
        this.watchQueue = run.catch(() => {});
        return run;
    }

    private async watchCaddyOnce(): Promise<void> {
        if (this.stopping) return;
        const config = await this.readConfig();
        const wanted = config?.enabled === true && config.publicIps.length + (config.domain ? 1 : 0) > 0;
        const caddyfile = wanted ? await fs.readFile(caddyfilePath(this.deps.dataPath), "utf-8").catch(() => undefined) : undefined;
        const hasSites = caddyfile !== undefined && /^https:\/\//m.test(caddyfile);

        if (!hasSites) {
            if (this.caddyRunning) {
                // An adopted Caddy is not our child, so no exit would ever clear this.
                this.expectingCaddyExit = !this.caddyAdopted;
                await this.caddy.stop().catch(() => {});
                this.caddyRunning = false;
                this.caddyAdopted = false;
                this.loadedCaddyfile = undefined;
            }
            return;
        }
        // An adopted Caddy is not our child, so nothing tells us when it goes away.
        if (this.caddyAdopted && !(await this.caddy.isUp())) {
            this.caddyAdopted = false;
            this.caddyRunning = false;
        }
        if (!this.caddyRunning) {
            // Left by a daemon that was killed, or by a setup still in progress: adopt it, don't fight it.
            if (await this.caddy.isUp()) {
                this.caddyRunning = true;
                this.caddyAdopted = true;
                this.loadedCaddyfile = undefined;
            } else {
                const inContainer = await (this.deps.detectContainer ?? detectContainer)();
                await this.caddy.start((lastOutput) => {
                    if (!this.stopping && !this.expectingCaddyExit) this.warnThrottled("caddy-exit", `Caddy exited, so browsers cannot reach this node over WSS until it restarts. Last output: ${lastOutput || "none"}${this.bindDeniedFix(lastOutput, inContainer)}`);
                    this.expectingCaddyExit = false;
                    this.caddyRunning = false;
                    this.loadedCaddyfile = undefined;
                });
                this.caddyRunning = true;
                this.loadedCaddyfile = caddyfile;
                return;
            }
        }
        if (caddyfile !== this.loadedCaddyfile) {
            await this.caddy.reload(caddyfile);
            this.loadedCaddyfile = caddyfile;
        }
    }

    // A file capability belongs to one binary, and each Caddy version is a new one that nothing here can grant it to.
    private bindDeniedFix(lastOutput: string | undefined, inContainer: boolean): string {
        const platform = this.deps.platform ?? process.platform;
        if (!lastOutput || !isBindDenied(lastOutput) || (!inContainer && platform !== "linux")) return "";
        return `\n${bindDeniedGuidance({ inContainer, caddyPath: caddyBinaryPath(this.deps.dataPath, platform), platform })}`;
    }

    private async derivePublicIps(config: ReachabilityConfig): Promise<string[]> {
        if (this.deps.derivePublicIps) return this.deps.derivePublicIps();
        const override = process.env["BITSOCIAL_TEST_REACHABILITY_PUBLIC_IPS"];
        if (override) return override.split(",");
        const fromInterfaces = publicIpsFromInterfaces();
        const ips = new Set(fromInterfaces);
        if (!fromInterfaces.some((ip) => net.isIPv4(ip))) {
            this.router ??= await (this.deps.discoverRouter ?? discoverNatRouter)();
            const external = await this.router?.externalIp().catch(() => undefined);
            if (external) for (const ip of publicIpsFromMultiaddrs([`/ip4/${external}`])) ips.add(ip);
        }
        // Peers' reports of our address are the noisiest source, so they only fill in a missing family.
        const identity = await kuboIdentity(this.deps.kuboRpcUrl);
        const observed = identity ? publicIpsFromMultiaddrs(identity.addresses, config.announce) : [];
        for (const isFamily of [net.isIPv4, net.isIPv6])
            if (![...ips].some((ip) => isFamily(ip))) for (const ip of observed.filter((candidate) => isFamily(candidate))) ips.add(ip);
        return [...ips];
    }

    private async restartKubo() {
        if (this.deps.restartKubo) return this.deps.restartKubo();
        await shutdownKubo(this.deps.kuboRpcUrl);
    }

    private async domainServedHere(config: ReachabilityConfig): Promise<boolean | undefined> {
        if (!config.domain) return false;
        const caddyfile = await fs.readFile(caddyfilePath(this.deps.dataPath), "utf-8").catch(() => undefined);
        return caddyfile === undefined ? undefined : caddyfileServesDomain(caddyfile, config.domain);
    }

    private async saveAndApply(config: ReachabilityConfig) {
        // This can follow a wait of up to 90 s. An operator may have run disable during it, which must stand.
        const latest = await this.readConfig();
        if (!latest?.enabled) return latest ?? config;
        const { kuboEdits: _stale, ...rest } = config;
        const mode = modeForAnnounced(config, await this.domainServedHere(config));
        const { config: applied, kuboConfigChanged } = await applyKuboConfig({ ...rest, mode, ...(latest.kuboEdits ? { kuboEdits: latest.kuboEdits } : {}) }, this.deps, true);
        if (mode !== config.mode) this.deps.log(modeChangedMessage(config.mode, mode));
        if (kuboConfigChanged) await this.restartKubo();
        return applied;
    }

    private backOffIssuance(ip: string, config: ReachabilityConfig): number {
        const family = net.isIP(ip);
        const failures = (this.issuanceBackoff.get(family)?.failures ?? 0) + 1;
        const waitMs = Math.min(ISSUANCE_RETRY_MIN_MS * 2 ** (failures - 1), ISSUANCE_RETRY_MAX_MS);
        this.issuanceBackoff.set(family, { failures, retryAt: this.now() + waitMs, heldAtFailure: config.publicIps.filter((held) => net.isIP(held) === family) });
        return waitMs;
    }

    // A host often has an address in a family it can't get a certificate for, such as a global IPv6 behind a
    // router's firewall. It would look new on every check, so without this each one would ask the CA again.
    private addressesWorthTrying(config: ReachabilityConfig, derived: string[]): string[] {
        // Only an address the family did not hold when it failed proves a certificate came since. An address that
        // moved keeps its old one stored throughout, and that must not end the wait.
        for (const [family, backoff] of this.issuanceBackoff)
            if (config.publicIps.some((ip) => net.isIP(ip) === family && !backoff.heldAtFailure.some((held) => isSameCertificateName(ip, held)))) this.issuanceBackoff.delete(family);
        return derived.filter((ip) => {
            const backoff = this.issuanceBackoff.get(net.isIP(ip));
            return backoff === undefined || this.now() >= backoff.retryAt;
        });
    }

    private async handleIpChange(config: ReachabilityConfig, nextIps: string[]): Promise<ReachabilityConfig> {
        // Moves only IP-certificate addresses. A domain's or proxy's address does not contain our IP.
        const previousCaddyfile = await fs.readFile(caddyfilePath(this.deps.dataPath), "utf-8").catch(() => undefined);
        const spec = {
            // Setup decided which sites exist, and this leaves that alone. A dropped name keeps its site, because
            // nothing else would add it back when its DNS recovers. A name setup left out, because it could not get
            // a certificate, stays out, because Caddy would keep ordering one for it.
            domains: config.domain && previousCaddyfile !== undefined && caddyfileServesDomain(previousCaddyfile, config.domain) ? [config.domain] : [],
            wsPort: config.wsPort,
            adminPort: config.caddyAdminPort,
            dataDirectory: caddyDataDir(this.deps.dataPath),
            acmeDirectory: config.acmeDirectory,
            ...(config.httpsPort ? { httpsPort: config.httpsPort } : {}),
            ...(config.httpPort ? { httpPort: config.httpPort } : {}),
            ...(config.acmeTrustedRootsPath ? { acmeTrustedRootsPath: config.acmeTrustedRootsPath } : {})
        };
        const candidate = generateCaddyfile({ ...spec, ips: nextIps });
        await fs.writeFile(caddyfilePath(this.deps.dataPath), candidate);
        await this.watchCaddy();

        const issued = this.deps.waitForIssuance
            ? await this.deps.waitForIssuance(config, nextIps)
            : (await waitForCertificates(this.deps.dataPath, config.acmeDirectory, nextIps, undefined, this.stopController.signal)).issued;
        // Not a failure, so no backoff. The next start must not serve an address the config does not hold yet.
        if (this.stopping) {
            if (previousCaddyfile !== undefined) await fs.writeFile(caddyfilePath(this.deps.dataPath), previousCaddyfile);
            return config;
        }
        // Each attempt can cost failed validations, of which Let's Encrypt allows 5 per address per hour. Retrying
        // at every chance would use them up and keep failing after the operator fixes what was wrong.
        for (const ip of nextIps.filter((candidate) => !issued.includes(candidate))) {
            const waitMs = this.backOffIssuance(ip, config);
            this.deps.warn(`No certificate could be issued for ${ip}. Will try again in ${waitMs / HOUR_MS} h, or run: bitsocial reachability setup`);
        }
        // Nothing issued, e.g. a rate limit or an ACME outage. Keep the stored addresses so later checks can
        // retry: with an empty list the daemon would never look at IPs again, and would stop Caddy too.
        if (issued.length === 0) {
            if (previousCaddyfile !== undefined) await fs.writeFile(caddyfilePath(this.deps.dataPath), previousCaddyfile);
            await this.watchCaddy();
            return config;
        }
        if (issued.length !== nextIps.length) {
            await fs.writeFile(caddyfilePath(this.deps.dataPath), generateCaddyfile({ ...spec, ips: issued }));
            await this.watchCaddy();
        }
        if (issued.length === config.publicIps.length && issued.every((ip) => config.publicIps.some((held) => isSameCertificateName(ip, held)))) return config;
        const port = config.httpsPort ?? 443;
        const ipAddress = (ip: string) => `/${net.isIPv6(ip) ? "ip6" : "ip4"}/${ip}/tcp/${port}/tls/ws`;
        const oldIpAddresses = config.publicIps.map(ipAddress);
        const announce = [...issued.map(ipAddress), ...config.announce.filter((address) => !oldIpAddresses.includes(address))];
        this.deps.log(`Public address changed from ${config.publicIps.join(", ") || "none"} to ${issued.join(", ") || "none"}. Announcing: ${announce.join(", ") || "nothing"}`);
        return this.saveAndApply({ ...config, publicIps: issued, announce });
    }

    private async checkNames(config: ReachabilityConfig, publicIps: string[], status: ReachabilityRuntimeStatus): Promise<ReachabilityConfig> {
        const domains: NonNullable<ReachabilityRuntimeStatus["domains"]> = {};
        let next = config;
        let changed = false;
        for (const entry of announcedNames(config)) {
            const records = await (this.deps.resolveDomain ?? resolveDomainRecords)(entry.name);
            const healthy = isNameHealthy(entry, records, publicIps);
            // The config decides what is dropped, because setup can announce an address again without touching
            // the status file. An address announced that way starts a new 24 hours.
            const isDropped = (config.droppedAnnounce ?? []).includes(entry.address);
            const stored = status.domains?.[entry.name];
            const previous = stored?.droppedFromAnnounce === true && !isDropped ? undefined : { ...stored, droppedFromAnnounce: isDropped };
            const verdict = judgeName(healthy, previous, this.lastWarned.get(`name:${entry.name}`), this.now());
            const nowIso = new Date(this.now()).toISOString();
            let droppedFromAnnounce = isDropped;
            if (verdict.warn) this.warnThrottled(`name:${entry.name}`, staleNameWarning(entry.address, verdict.failingSince!));
            if (healthy) this.lastWarned.delete(`name:${entry.name}`);
            if (verdict.drop) {
                next = {
                    ...next,
                    announce: next.announce.filter((address) => address !== entry.address),
                    droppedAnnounce: [...new Set([...(next.droppedAnnounce ?? []), entry.address])]
                };
                droppedFromAnnounce = true;
                changed = true;
                this.deps.warn(`${entry.address} failed for 24 hours and is no longer announced.`);
            }
            if (verdict.restore) {
                const stillDropped = (next.droppedAnnounce ?? []).filter((address) => address !== entry.address);
                next = { ...next, announce: [...new Set([...next.announce, entry.address])], ...(stillDropped.length > 0 ? { droppedAnnounce: stillDropped } : {}) };
                if (stillDropped.length === 0) delete next.droppedAnnounce;
                droppedFromAnnounce = false;
                changed = true;
                this.deps.log(`${entry.address} points at this node again and is announced again.`);
            }
            domains[entry.name] = {
                lastCheckAt: nowIso,
                ok: healthy,
                ...(verdict.failingSince ? { failingSince: verdict.failingSince } : {}),
                ...(droppedFromAnnounce ? { droppedFromAnnounce } : {})
            };
        }
        status.domains = domains;
        return changed ? this.saveAndApply(next) : next;
    }

    private async checkCertificates(config: ReachabilityConfig) {
        const names = [...config.publicIps, ...(config.domain ? [config.domain] : [])];
        const certificates = currentCertificates(await readIssuedCertificates(this.deps.dataPath, new Date(this.now())), config.acmeDirectory, names);
        for (const certificate of certificates)
            if (certificate.hoursLeft < CERTIFICATE_WARNING_HOURS)
                this.warnThrottled(`certificate:${certificate.names.join()}`, `The certificate for ${certificate.names.join(", ")} has ${certificate.hoursLeft} hours left. Caddy normally renews it long before this, so check that TCP 80 or 443 still reaches this machine.`);
        if (config.autoTls === false || (config.autoTlsAnnounce ?? []).length === 0) return;
        // Only the newest counts: kubo keeps the certificate it replaced until it expires.
        const autoTls = (await readAutoTlsCertificates(this.deps.kuboRepoPath, new Date(this.now()))).at(-1);
        if (autoTls && isAutoTlsCertificateExpiring(autoTls)) this.warnThrottled("certificate:autotls", autoTlsCertificateWarning(autoTls));
    }

    // Nodes set up before AutoTLS ran next to Caddy have it turned off, and get it back here with one kubo restart (#227).
    private async migrateAutoTls(config: ReachabilityConfig): Promise<ReachabilityConfig> {
        if (this.autoTlsMigrationTried || config.autoTls === false || config.kuboEdits?.autoTls?.setTo === true) return config;
        this.autoTlsMigrationTried = true;
        const before = await this.readKuboConfigFile();
        // Unreadable for now, as while pkc-js rewrites it. The next daemon start tries again.
        if (before === undefined) return config;
        // Setup or disable may have replaced the file since it was read, and what they wrote must stand.
        const latest = await this.readConfig();
        if (JSON.stringify(latest) !== JSON.stringify(config)) return latest ?? config;
        // Without a record, setup never touched AutoTLS here: the old version left it alone on a node without WSS. So
        // one that is off was turned off by the operator, and that is kept as the opt-out it is.
        if (!config.kuboEdits?.autoTls && before.AutoTLS?.Enabled === false) {
            const optedOut: ReachabilityConfig = { ...config, autoTls: false };
            await writeReachabilityConfig(this.deps.dataPath, optedOut);
            this.deps.log("AutoTLS is turned off in kubo's config, and not by setup, so it stays off. To turn it on, run: bitsocial reachability setup --autotls");
            return optedOut;
        }
        const applied = await this.saveAndApply(config);
        const after = await this.readKuboConfigFile();
        if (before?.AutoTLS?.Enabled !== true && after?.AutoTLS?.Enabled === true)
            this.deps.log(`Turned on kubo's AutoTLS next to the addresses setup configured, so this node gets a second WSS address under ${autoTlsDomainSuffix(before)}. kubo restarts once for it. To opt out, run: bitsocial reachability setup --no-autotls`);
        return applied;
    }

    // kubo announces its AutoTLS addresses itself, and they change with the node's IP, so the config follows what kubo
    // reports. A stored address is dropped at once when kubo's config says it cannot serve AutoTLS, as after an
    // operator turned it off by hand, and after three checks in a row in which running kubo announced none. It stays
    // while kubo is down, and through a forge outage, during which kubo goes on announcing it.
    private async followAutoTlsAddresses(config: ReachabilityConfig): Promise<ReachabilityConfig> {
        const stored = config.autoTlsAnnounce ?? [];
        const kuboConfig = config.autoTls === false ? undefined : await this.readKuboConfigFile();
        let found: string[];
        if (config.autoTls === false || (kuboConfig !== undefined && !kuboCanServeAutoTls(kuboConfig))) found = [];
        else {
            const identity = await (this.deps.kuboIdentity ?? (() => kuboIdentity(this.deps.kuboRpcUrl)))();
            if (!identity) return config;
            found = autoTlsAddressesOf(identity.addresses, autoTlsDomainSuffix(kuboConfig));
            if (found.length > 0) this.autoTlsMissingChecks = 0;
            else if (stored.length === 0 || ++this.autoTlsMissingChecks < AUTOTLS_DROP_AFTER_MISSING_CHECKS) return config;
        }
        this.autoTlsMissingChecks = 0;
        if (found.length === stored.length && found.every((address) => stored.includes(address))) return config;
        // Setup or disable may have replaced the file since it was read, and what they wrote must stand.
        const latest = await this.readConfig();
        if (JSON.stringify(latest) !== JSON.stringify(config)) return latest ?? config;
        const { autoTlsAnnounce: _previous, ...rest } = config;
        const next: ReachabilityConfig = { ...rest, ...(found.length > 0 ? { autoTlsAnnounce: found } : {}) };
        await writeReachabilityConfig(this.deps.dataPath, next);
        if (found.length > 0) this.deps.log(`kubo announces the AutoTLS address ${found.join(", ")}.`);
        else {
            this.deps.log("kubo no longer announces an AutoTLS address, so it is no longer counted as one of this node's WSS addresses.");
            for (const address of stored) {
                this.forgeFailures.delete(address);
                this.lastWarned.delete(`forge:${address}`);
            }
        }
        return next;
    }

    // Single-flight: an IP change can outlast the interval, and two at once would fight over kubo's config.
    runChecks(): Promise<void> {
        this.checkInFlight ??= this.runChecksOnce().finally(() => {
            this.checkInFlight = undefined;
        });
        return this.checkInFlight;
    }

    private async runChecksOnce(): Promise<void> {
        if (this.stopping) return;
        let config = await this.readConfig();
        if (!config?.enabled) return;
        config = await this.migrateAutoTls(config);
        if (!config.enabled) return;
        config = await this.followAutoTlsAddresses(config);
        if (!config.enabled) return;
        // Configs written before the daemon kept mode up to date can disagree with their own addresses.
        const mode = modeForAnnounced(config, await this.domainServedHere(config));
        if (mode !== config.mode) {
            // Setup or disable may have replaced the file since it was read, and what they wrote must stand.
            // The next check looks at it again.
            const latest = await this.readConfig();
            if (JSON.stringify(latest) !== JSON.stringify(config)) {
                config = latest;
                if (!config?.enabled) return;
            } else {
                const previous = config.mode;
                config = { ...config, mode };
                await writeReachabilityConfig(this.deps.dataPath, config);
                this.deps.log(modeChangedMessage(previous, mode));
            }
        }
        const status: ReachabilityRuntimeStatus = (await readReachabilityRuntimeStatus(this.deps.dataPath)) ?? { updatedAt: "" };
        const derived = await this.derivePublicIps(config);
        const nowIso = new Date(this.now()).toISOString();
        status.lastIpCheck = { at: nowIso, publicIps: derived };

        // Only addresses that hold a certificate move. A proxy-only node has nothing here to change.
        if (config.publicIps.length > 0) {
            const nextIps = planIpChange(config.publicIps, this.addressesWorthTrying(config, derived));
            // Seen twice in a row before acting: a restart is too costly to spend on one odd reading.
            const key = nextIps?.join() ?? undefined;
            if (key !== undefined && key === this.pendingIps) {
                this.pendingIps = undefined;
                config = await this.handleIpChange(config, nextIps!);
            } else {
                this.pendingIps = key;
            }
        }
        config = await this.checkNames(config, [...new Set([...derived, ...config.publicIps])], status);
        await this.checkCertificates(config);
        status.caddy = { running: this.caddyRunning };
        status.updatedAt = nowIso;
        // The periodic WSS check writes this file too, and may have done so while the steps above ran.
        await this.updateRuntimeStatus((latest) => {
            const { wssChecks: stale, ...checked } = status;
            void stale;
            return { ...checked, ...(latest?.wssChecks ? { wssChecks: latest.wssChecks } : {}) };
        });
    }

    // The five-minute checks and the periodic WSS check each own some fields of runtime-status.json. Every write
    // goes through here, one at a time and starting from what is on disk, so neither overwrites the other's fields
    // and the two never share the temporary file the write goes through.
    private updateRuntimeStatus(update: (latest: ReachabilityRuntimeStatus | null) => ReachabilityRuntimeStatus): Promise<void> {
        const write = this.statusWrites.then(async () => writeReachabilityRuntimeStatus(this.deps.dataPath, update(await readReachabilityRuntimeStatus(this.deps.dataPath))));
        this.statusWrites = write.catch(() => {});
        return write;
    }

    private async forgetWssChecks(): Promise<void> {
        if (!(await readReachabilityRuntimeStatus(this.deps.dataPath))?.wssChecks) return;
        await this.updateRuntimeStatus((latest) => {
            const { wssChecks, ...rest } = latest ?? { updatedAt: new Date(this.now()).toISOString() };
            void wssChecks;
            return rest;
        });
    }

    // Single-flight: on a path so slow that every dial runs into its limit, a short interval could otherwise overlap.
    runWssCheck(): Promise<void> {
        this.wssCheckInFlight ??= this.runWssCheckOnce().finally(() => {
            this.wssCheckInFlight = undefined;
        });
        return this.wssCheckInFlight;
    }

    // The check `status` runs, on a schedule (#283): an address that passed setup can become too slow for browsers
    // hours later while everything on the node looks healthy. It only observes. Nothing here changes what is
    // announced, because a slow address may still serve some browsers and a failed dial from this machine is weak proof.
    private async runWssCheckOnce(): Promise<void> {
        if (this.stopping) return;
        const config = await this.readConfig();
        const treatAsPublic = this.deps.treatAsPublic ?? [];
        const announced = config?.enabled ? wssAddressesOf(config).filter((address) => isBrowserAddress(address, treatAsPublic)) : [];
        // With nothing to check, an earlier result describes addresses that are no longer announced.
        if (announced.length === 0) return this.forgetWssChecks();
        const identity = await (this.deps.kuboIdentity ?? (() => kuboIdentity(this.deps.kuboRpcUrl)))();
        // Nothing to dial while kubo is down, and its absence is reported elsewhere.
        if (!identity) return;
        const { addresses: found, funnelIngress: foundIngress } = await checkWssAddresses({
            running: announced.map((address) => `${address}/p2p/${identity.peerId}`),
            config: [],
            signal: this.stopController.signal,
            treatAsPublic,
            now: this.now,
            ...(this.deps.dialAddress ? { dial: this.deps.dialAddress } : {}),
            ...(this.deps.resolveDomain ? { resolve: this.deps.resolveDomain } : {}),
            ...(this.deps.localIps ? { localIps: this.deps.localIps } : {}),
            ...(this.deps.runTailscale ? { runTailscale: this.deps.runTailscale } : {}),
            ...(this.deps.platform ? { platform: this.deps.platform } : {})
        });
        if (this.stopping) return;
        // The check takes seconds, and the operator may have disabled reachability or dropped an address meanwhile.
        const current = await this.readConfig();
        const stillAnnounced = new Set(current?.enabled ? wssAddressesOf(current) : []);
        const autoTlsAddresses = current?.autoTlsAnnounce ?? [];
        const forge = autoTlsAddresses.length > 0 ? autoTlsDomainSuffix(await this.readKuboConfigFile()) : undefined;
        const addresses = found.filter(({ address }) => stillAnnounced.has(address));
        if (addresses.length === 0) return this.forgetWssChecks();
        const funnelIngress = addresses.some(({ address }) => isFunnelAddress(address)) ? foundIngress : undefined;

        const nowIso = new Date(this.now()).toISOString();
        const checked: Record<string, WssAddressCheck> = {};
        const summary: string[] = [];
        for (const result of addresses) {
            const check = summarizeWssResult(result);
            const description = describeWssCheck(check);
            summary.push(`${result.address} ${description}`);
            // A failure that points at the libp2p.direct forge is real wherever the dial came from: public DNS and the
            // certificate are the same for everyone. It is the forge's only after two checks in a row, and is then
            // reported as that, not as something wrong with this node.
            const forgeFailure = autoTlsAddresses.includes(result.address) && isForgeFailure(result);
            const forgeFailures = forgeFailure ? (this.forgeFailures.get(result.address) ?? 0) + 1 : 0;
            if (forgeFailure) this.forgeFailures.set(result.address, forgeFailures);
            else this.forgeFailures.delete(result.address);
            const troubled = check.status === "slow" || check.status === "failed" || forgeFailure;
            checked[result.address] = { ...check, ...(troubled ? { lastProblemAt: nowIso, lastProblem: description } : {}) };
            // One key per finding, so an address that was slow and then stops working warns about that at once.
            const key = (status: "slow" | "failed") => `wss:${status}:${result.address}`;
            if (forgeFailure) {
                this.wssTrouble.add(result.address);
                if (forgeFailures >= FORGE_DOWN_AFTER_CHECKS)
                    // What works now, not what is on record: another AutoTLS address may still work, and one of setup's may not.
                    this.warnThrottled(`forge:${result.address}`, `${forgeDownMessage(result.address, result.error, addresses.filter((other) => other.status === "ok").map((other) => other.address), forge)}. ${STATUS_HINT}`);
            } else if (troubled) {
                this.wssTrouble.add(result.address);
                const finding =
                    check.status === "slow"
                        ? `An announced browser address has become slow: ${slowHandshakeMessage(result)}, so some will fail to connect`
                        : `An announced browser address is not working: the handshake through ${result.address} failed (${result.error})`;
                this.warnThrottled(key(check.status as "slow" | "failed"), `${finding}. ${STATUS_HINT}`);
            } else if (check.status === "ok") {
                if (this.wssTrouble.delete(result.address)) this.deps.log(`${result.address} completes a handshake in time again${check.handshakeMs === undefined ? "" : ` (${check.handshakeMs} ms)`}.`);
                this.lastWarned.delete(key("slow"));
                this.lastWarned.delete(key("failed"));
                this.lastWarned.delete(`forge:${result.address}`);
            }
        }
        if (funnelIngress?.status === "warn") {
            this.funnelIngressSlow = true;
            this.warnThrottled("funnel-ingress", `${funnelIngressCheck(funnelIngress).detail}. ${STATUS_HINT}`);
        } else if (funnelIngress?.status === "ok") {
            if (this.funnelIngressSlow) this.deps.log(`The hop from Tailscale's Funnel ingress to this node is back to normal (${formatFunnelIngress(funnelIngress)}).`);
            this.funnelIngressSlow = false;
            this.lastWarned.delete("funnel-ingress");
        }
        // Every result, good or bad, so the log shows how often a path degrades and for how long.
        (this.deps.record ?? this.deps.log)(`WSS check: ${summary.join("; ")}${funnelIngress ? `. Funnel ingress: ${formatFunnelIngress(funnelIngress)}` : ""}`);
        await this.updateRuntimeStatus((latest) => {
            // An address that is fine now keeps the last problem it had on record.
            const previous = latest?.wssChecks?.addresses ?? {};
            for (const [address, check] of Object.entries(checked)) {
                const before = previous[address];
                if (check.lastProblemAt === undefined && before?.lastProblemAt)
                    checked[address] = { ...check, lastProblemAt: before.lastProblemAt, ...(before.lastProblem ? { lastProblem: before.lastProblem } : {}) };
            }
            return { ...(latest ?? { updatedAt: nowIso }), wssChecks: { at: nowIso, addresses: checked, ...(funnelIngress ? { funnelIngress } : {}) } };
        });
    }

    async refreshLeases(): Promise<void> {
        // A forward asked for now would outlive the release in stop().
        if (this.stopping) return;
        const config = await this.readConfig();
        if (!config?.enabled) {
            await this.router?.release().catch(() => {});
            this.router = undefined;
            return;
        }
        const hasPublicIpv4 = this.deps.hasPublicIpv4Interface?.() ?? (Boolean(process.env["BITSOCIAL_TEST_REACHABILITY_PUBLIC_IPS"]) || publicIpsFromInterfaces().some((ip) => net.isIPv4(ip)));
        if (hasPublicIpv4) return;
        this.router ??= await (this.deps.discoverRouter ?? discoverNatRouter)();
        const lanIp = (this.deps.lanIpv4 ?? lanIpv4FromInterfaces)();
        if (this.router && lanIp) await this.router.mapPorts(lanIp);
    }

    leasesSettled(): Promise<void> {
        return this.leases ?? Promise.resolve();
    }

    async stop(): Promise<void> {
        this.stopping = true;
        this.stopController.abort();
        for (const timer of this.timers) clearInterval(timer);
        this.timers = [];
        await this.checkInFlight?.catch(() => {});
        await this.wssCheckInFlight?.catch(() => {});
        await this.statusWrites;
        await this.browserAddressCheck;
        await this.publicAnnounceCheck;
        await this.watchQueue;
        await this.leases;
        await this.router?.release().catch(() => {});
        if (!this.caddyRunning) return;
        const child = this.caddyChild;
        await this.caddy.stop().catch(() => {});
        if (child && child.exitCode === null && child.signalCode === null) {
            await Promise.race([
                new Promise((resolve) => child.once("exit", resolve)),
                new Promise((resolve) => setTimeout(resolve, 5000).unref())
            ]);
            if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        }
        this.caddyRunning = false;
    }

    // For the daemon's synchronous exit path, where nothing can be awaited.
    killCaddySync(): void {
        this.caddyChild?.kill("SIGKILL");
    }
}

