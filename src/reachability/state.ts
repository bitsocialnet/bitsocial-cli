import { X509Certificate } from "crypto";
import fs from "fs/promises";
import net from "net";
import path from "path";
import type { KuboEditRecord } from "./kubo-config.js";
import { isFunnelAddress, type FunnelIngressReport } from "./tailscale.js";

export const REACHABILITY_CONFIG_VERSION = 1;

const SERVED_MODES = ["ip", "domain", "ip+domain", "reverse-proxy", "ip+reverse-proxy", "domain+reverse-proxy", "ip+domain+reverse-proxy"] as const;
type ServedMode = (typeof SERVED_MODES)[number];

// What gives the node its WSS addresses. "autotls" is kubo's own address under the libp2p.direct forge, alone or next to the others.
export type ReachabilityMode = "webtransport-only" | ServedMode | "autotls" | `${ServedMode}+autotls`;

const REACHABILITY_MODES: ReachabilityMode[] = ["webtransport-only", ...SERVED_MODES, "autotls", ...SERVED_MODES.map((mode) => `${mode}+autotls` as const)];

// Written by setup, enable and disable, and by the daemon when an IP change alters the addresses.
export interface ReachabilityConfig {
    version: typeof REACHABILITY_CONFIG_VERSION;
    enabled: boolean;
    mode: ReachabilityMode;
    wsPort: number;
    announce: string[];
    // False while kubo has only its UDP 443 listeners, because nothing can terminate WSS yet.
    serveWss?: boolean;
    publicIps: string[];
    domain?: string;
    // Set by --force: a proxy answers for this name, so its records are not expected to match our IPs.
    domainForced?: boolean;
    // Addresses served by the operator's own proxy, each verified by a libp2p dial.
    externalAnnounce?: string[];
    // Names the daemon stopped announcing after 24 hours of failure, restored when they recover.
    droppedAnnounce?: string[];
    // False when the operator opted out of AutoTLS with `setup --no-autotls`.
    autoTls?: boolean;
    // The AutoTLS addresses kubo was last seen announcing. kubo announces them itself, so they are not in `announce`.
    autoTlsAnnounce?: string[];
    staging: boolean;
    acmeDirectory: string;
    caddyAdminPort: number;
    // Stored so the daemon regenerates the same Caddyfile. Non-default only in tests.
    httpsPort?: number;
    httpPort?: number;
    acmeTrustedRootsPath?: string;
    kuboEdits?: KuboEditRecord;
}

// Written only by the daemon, in its own file so a check landing mid-setup cannot overwrite the
// operator's config with a stale copy.
// What the daemon's periodic check found for one announced WSS address. "slow" is a handshake that worked but took
// 3 seconds or more, and "unconfirmed" one this machine could not test from inside its own network.
export interface WssAddressCheck {
    status: "ok" | "slow" | "failed" | "unconfirmed";
    handshakeMs?: number;
    error?: string;
    // The last time it was slow or failed, kept after it recovers so a past problem stays visible.
    lastProblemAt?: string;
    lastProblem?: string;
}

export interface PeriodicWssCheck {
    at: string;
    addresses: Record<string, WssAddressCheck>;
    // Present when a ts.net address is announced.
    funnelIngress?: FunnelIngressReport;
}

export interface ReachabilityRuntimeStatus {
    updatedAt: string;
    wssChecks?: PeriodicWssCheck;
    lastIpCheck?: { at: string; publicIps: string[] };
    domains?: Record<string, { lastCheckAt: string; ok: boolean; failingSince?: string; droppedFromAnnounce?: boolean }>;
    caddy?: { running: boolean; lastExitAt?: string };
}

export interface CertificateInfo {
    issuer: string;
    names: string[];
    notAfter: string;
    hoursLeft: number;
    // kubo's own, under the forge's name. It is renewed through the forge, not over TCP 80 or 443 as Caddy's are.
    autoTls?: true;
    // The forge that name is under, libp2p.direct unless kubo's config names another.
    forge?: string;
}

export interface ReachabilityStatus {
    configured: boolean;
    enabled: boolean;
    mode: ReachabilityMode | null;
    addresses: string[];
    // kubo's own AutoTLS addresses, which it announces without being told to.
    autoTlsAddresses: string[];
    wsPort: number | null;
    domain: string | null;
    staging: boolean;
    certificates: CertificateInfo[];
    lastChecks: ReachabilityRuntimeStatus | null;
    // True only while there is no config, because any config is already a decision.
    declined: boolean;
}

export const reachabilityDir = (dataPath: string) => path.join(dataPath, "reachability");
export const reachabilityConfigPath = (dataPath: string) => path.join(reachabilityDir(dataPath), "config.json");
export const reachabilityRuntimeStatusPath = (dataPath: string) => path.join(reachabilityDir(dataPath), "runtime-status.json");
export const readReachabilityRuntimeStatus = (dataPath: string) => readRuntimeStatus(dataPath);
export const caddyDataDir = (dataPath: string) => path.join(reachabilityDir(dataPath), "caddy-data");

const isStringArray = (value: unknown): value is string[] => Array.isArray(value) && value.every((entry) => typeof entry === "string");

function assertValidConfig(parsed: any, configPath: string): asserts parsed is ReachabilityConfig {
    const fail = (reason: string): never => {
        throw new Error(`Invalid reachability config at ${configPath}: ${reason}`);
    };
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) fail("expected a JSON object");
    if (typeof parsed.version !== "number") fail("missing version");
    // Rewriting a newer file with this version's schema would silently lose fields, so refuse.
    if (parsed.version > REACHABILITY_CONFIG_VERSION)
        fail(`version ${parsed.version} was written by a newer bitsocial-cli; this one understands up to ${REACHABILITY_CONFIG_VERSION}. Update bitsocial-cli`);
    if (parsed.version < 1) fail(`unknown version ${parsed.version}`);
    if (typeof parsed.enabled !== "boolean") fail("enabled must be a boolean");
    if (!REACHABILITY_MODES.includes(parsed.mode)) fail(`unknown mode ${JSON.stringify(parsed.mode)}`);
    if (!Number.isInteger(parsed.wsPort) || parsed.wsPort < 1 || parsed.wsPort > 65535) fail("wsPort must be a port number");
    if (parsed.serveWss !== undefined && typeof parsed.serveWss !== "boolean") fail("serveWss must be a boolean");
    if (!isStringArray(parsed.announce)) fail("announce must be a list of multiaddrs");
    if (!isStringArray(parsed.publicIps)) fail("publicIps must be a list of IP addresses");
    if (parsed.domain !== undefined && typeof parsed.domain !== "string") fail("domain must be a string");
    if (parsed.externalAnnounce !== undefined && !isStringArray(parsed.externalAnnounce)) fail("externalAnnounce must be a list of multiaddrs");
    if (parsed.droppedAnnounce !== undefined && !isStringArray(parsed.droppedAnnounce)) fail("droppedAnnounce must be a list of multiaddrs");
    if (parsed.autoTls !== undefined && typeof parsed.autoTls !== "boolean") fail("autoTls must be a boolean");
    if (parsed.autoTlsAnnounce !== undefined && !isStringArray(parsed.autoTlsAnnounce)) fail("autoTlsAnnounce must be a list of multiaddrs");
    if (typeof parsed.staging !== "boolean") fail("staging must be a boolean");
    if (typeof parsed.acmeDirectory !== "string") fail("acmeDirectory must be a URL");
    if (!Number.isInteger(parsed.caddyAdminPort)) fail("caddyAdminPort must be a port number");
}

async function readJsonIfExists(filePath: string): Promise<unknown> {
    let raw: string;
    try {
        raw = await fs.readFile(filePath, "utf-8");
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
    }
    try {
        return JSON.parse(raw);
    } catch (error) {
        throw new Error(`Invalid JSON in ${filePath}: ${(error as Error).message}`);
    }
}

// Write then rename, so a crash or a concurrent reader never sees a half-written file. The temp name
// is unique per process because the daemon and a CLI command can both be writing.
export async function writeJsonAtomic(filePath: string, value: unknown): Promise<void> {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    const temporaryPath = `${filePath}.${process.pid}.tmp`;
    // A rename replaces the mode too. kubo's config holds the node's private key and must stay private.
    const mode = await fs.stat(filePath).then((stats) => stats.mode & 0o777, () => 0o600);
    await fs.writeFile(temporaryPath, JSON.stringify(value, null, 4), { mode });
    await fs.chmod(temporaryPath, mode); // the open above is subject to the umask
    await fs.rename(temporaryPath, filePath);
}

export async function readReachabilityConfig(dataPath: string): Promise<ReachabilityConfig | undefined> {
    const configPath = reachabilityConfigPath(dataPath);
    const parsed = await readJsonIfExists(configPath);
    if (parsed === undefined) return undefined;
    assertValidConfig(parsed, configPath);
    return parsed;
}

export const writeReachabilityConfig = (dataPath: string, config: ReachabilityConfig) =>
    writeJsonAtomic(reachabilityConfigPath(dataPath), config);

export const writeReachabilityRuntimeStatus = (dataPath: string, status: ReachabilityRuntimeStatus) =>
    writeJsonAtomic(reachabilityRuntimeStatusPath(dataPath), status);

// Kept outside the state directory, so `disable --purge` moving that directory away keeps the decline.
// Only matters while there is no config: any config is already a decision.
export const reachabilityDeclinedPath = (dataPath: string) => path.join(dataPath, "reachability-declined");

export const writeReachabilityDeclined = (dataPath: string, now: Date = new Date()) => writeJsonAtomic(reachabilityDeclinedPath(dataPath), { declinedAt: now.toISOString() });

export const isReachabilityDeclined = (dataPath: string): Promise<boolean> =>
    fs.access(reachabilityDeclinedPath(dataPath)).then(
        () => true,
        () => false
    );

export const clearReachabilityDeclined = (dataPath: string) => fs.rm(reachabilityDeclinedPath(dataPath), { force: true });

const isPlainObject = (value: unknown): value is Record<string, any> => value !== null && typeof value === "object" && !Array.isArray(value);

function isRuntimeStatus(value: unknown): value is ReachabilityRuntimeStatus {
    if (!isPlainObject(value) || typeof value["updatedAt"] !== "string") return false;
    const { lastIpCheck, domains, caddy, wssChecks } = value;
    if (wssChecks !== undefined) {
        if (!isPlainObject(wssChecks) || typeof wssChecks["at"] !== "string" || !isPlainObject(wssChecks["addresses"])) return false;
        for (const address of Object.values(wssChecks["addresses"])) if (!isPlainObject(address) || typeof address["status"] !== "string") return false;
        // status prints every hop, so a report without them would throw there.
        const { funnelIngress } = wssChecks;
        if (funnelIngress !== undefined) {
            if (!isPlainObject(funnelIngress) || typeof funnelIngress["status"] !== "string" || !Array.isArray(funnelIngress["hops"])) return false;
            if (!funnelIngress["hops"].every((hop: unknown) => isPlainObject(hop) && typeof hop["address"] === "string")) return false;
        }
    }
    if (lastIpCheck !== undefined && !(isPlainObject(lastIpCheck) && typeof lastIpCheck["at"] === "string" && isStringArray(lastIpCheck["publicIps"])))
        return false;
    if (domains !== undefined) {
        if (!isPlainObject(domains)) return false;
        for (const domain of Object.values(domains))
            if (!isPlainObject(domain) || typeof domain["lastCheckAt"] !== "string" || typeof domain["ok"] !== "boolean") return false;
    }
    return caddy === undefined || (isPlainObject(caddy) && typeof caddy["running"] === "boolean");
}

// Status must keep working when this file is damaged: it only holds the last check results.
async function readRuntimeStatus(dataPath: string): Promise<ReachabilityRuntimeStatus | null> {
    try {
        const parsed = await readJsonIfExists(reachabilityRuntimeStatusPath(dataPath));
        return isRuntimeStatus(parsed) ? parsed : null;
    } catch {
        return null;
    }
}

// The directory name Caddy stores a CA's certificates under.
export function acmeIssuerKey(acmeDirectory: string): string {
    const url = new URL(acmeDirectory);
    return `${url.host}${url.pathname}`.replace(/[:/]/g, "-");
}

// Certificate SANs and operator input spell the same IPv6 address differently, so compare as addresses.
export function isSameCertificateName(a: string, b: string): boolean {
    if (net.isIPv6(a) && net.isIPv6(b)) {
        const blockList = new net.BlockList();
        blockList.addAddress(a, "ipv6");
        return blockList.check(b, "ipv6");
    }
    return a.toLowerCase() === b.toLowerCase();
}

// What the node serves now. Caddy keeps certificates for old addresses and other CAs until they expire,
// and treating those as current would misreport expiry, or let a staging certificate pass for a real one.
export function currentCertificates(certificates: CertificateInfo[], acmeDirectory: string, names: string[]): CertificateInfo[] {
    const issuer = acmeIssuerKey(acmeDirectory);
    return certificates.filter(
        (certificate) => certificate.issuer === issuer && certificate.names.some((held) => names.some((name) => isSameCertificateName(held, name)))
    );
}

function certificateNames(certificate: X509Certificate): string[] {
    return (certificate.subjectAltName ?? "")
        .split(", ")
        .filter(Boolean)
        .map((entry) => entry.replace(/^(DNS|IP Address):/, ""));
}

// Caddy stores certificates at <data>/certificates/<ca>/<name>/<name>.crt.
export const readIssuedCertificates = (dataPath: string, now: Date = new Date()): Promise<CertificateInfo[]> =>
    readCertificatesUnder(path.join(caddyDataDir(dataPath), "certificates"), now);

// kubo's AutoTLS keeps its certificates in the same layout, under its own repo.
export async function readCertificatesUnder(certificatesRoot: string, now: Date = new Date()): Promise<CertificateInfo[]> {
    let entries: { name: string; parentPath: string; isFile(): boolean }[];
    try {
        entries = await fs.readdir(certificatesRoot, { recursive: true, withFileTypes: true });
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
    }
    const certificates: CertificateInfo[] = [];
    for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith(".crt")) continue;
        const filePath = path.join(entry.parentPath, entry.name);
        try {
            const certificate = new X509Certificate(await fs.readFile(filePath));
            const notAfter = new Date(certificate.validTo);
            certificates.push({
                issuer: path.relative(certificatesRoot, filePath).split(path.sep)[0]!,
                names: certificateNames(certificate),
                notAfter: notAfter.toISOString(),
                hoursLeft: Math.floor((notAfter.getTime() - now.getTime()) / 3_600_000)
            });
        } catch {
            continue; // Caddy may be mid-write; the next status call will see it
        }
    }
    return certificates.sort((a, b) => a.notAfter.localeCompare(b.notAfter));
}

// The daemon's last periodic WSS check can predate disabling reachability or a change to the announced addresses,
// and a result for an address no longer announced is not news.
function withCurrentWssChecks(lastChecks: ReachabilityRuntimeStatus, announced: string[]): ReachabilityRuntimeStatus {
    const { wssChecks, ...rest } = lastChecks;
    if (!wssChecks) return lastChecks;
    const addresses = Object.fromEntries(Object.entries(wssChecks.addresses).filter(([address]) => announced.includes(address)));
    if (Object.keys(addresses).length === 0) return rest;
    // The ingress latency is about the Funnel path, so it goes with the last Funnel address.
    const { funnelIngress, ...checked } = wssChecks;
    const funnelAnnounced = Object.keys(addresses).some(isFunnelAddress);
    return { ...rest, wssChecks: { ...checked, addresses, ...(funnelIngress && funnelAnnounced ? { funnelIngress } : {}) } };
}

export async function readReachabilityStatus(dataPath: string, now: Date = new Date()): Promise<ReachabilityStatus> {
    const config = await readReachabilityConfig(dataPath);
    const [allCertificates, lastChecks] = await Promise.all([readIssuedCertificates(dataPath, now), readRuntimeStatus(dataPath)]);
    const names = config ? [...config.publicIps, ...(config.domain ? [config.domain] : [])] : [];
    const certificates = config ? currentCertificates(allCertificates, config.acmeDirectory, names) : [];
    return {
        configured: config !== undefined,
        enabled: config?.enabled ?? false,
        mode: config?.mode ?? null,
        addresses: config?.enabled ? config.announce : [],
        autoTlsAddresses: config?.enabled ? (config.autoTlsAnnounce ?? []) : [],
        wsPort: config?.wsPort ?? null,
        domain: config?.domain ?? null,
        staging: config?.staging ?? false,
        certificates,
        lastChecks: lastChecks && withCurrentWssChecks(lastChecks, config?.enabled ? [...config.announce, ...(config.autoTlsAnnounce ?? [])] : []),
        declined: config === undefined && (await isReachabilityDeclined(dataPath))
    };
}
