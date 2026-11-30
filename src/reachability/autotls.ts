import fs from "fs/promises";
import path from "path";
import { autoTlsDomainSuffix, DEFAULT_AUTOTLS_DOMAIN_SUFFIX } from "./kubo-config.js";
import { readCertificatesUnder, type CertificateInfo } from "./state.js";

// kubo's AutoTLS gives a node a WSS address on its own swarm port, under a name of the libp2p.direct forge (#227).
// It needs no TCP 443 and nothing in front of kubo, but it depends on that forge: its DNS zone answers for the name,
// and its registration service is what every certificate renewal goes through.

// kubo renews about 30 days before expiry, so a certificate this close to it means renewal has been failing for weeks.
export const AUTOTLS_CERTIFICATE_WARNING_DAYS = 14;
// One failed check can be a resolver hiccup. Two in a row, 15 minutes apart by default, is the forge.
export const FORGE_DOWN_AFTER_CHECKS = 2;

const withoutPeerId = (address: string) => address.replace(/\/p2p\/[^/]+$/, "");
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Both shapes kubo announces: /dns4/<ip>.<peer>.<forge>/tcp/<port>/tls/ws, and with AutoTLS.ShortAddrs off
// /ip4/<ip>/tcp/<port>/tls/sni/<ip>.<peer>.<forge>/ws. A * is a listener's pattern, which nothing can dial.
export function isAutoTlsAddress(address: string, domainSuffix: string = DEFAULT_AUTOTLS_DOMAIN_SUFFIX): boolean {
    const bare = withoutPeerId(address);
    if (bare.includes("*") || address.includes("/p2p-circuit")) return false;
    const suffix = escaped(domainSuffix);
    return new RegExp(`^/dns[46]?/[^/]+\\.${suffix}/tcp/\\d+/tls/ws$`).test(bare) || new RegExp(`^/ip[46]/[^/]+/tcp/\\d+/tls/sni/[^/]+\\.${suffix}/ws$`).test(bare);
}

export const autoTlsAddressesOf = (addresses: string[], domainSuffix: string = DEFAULT_AUTOTLS_DOMAIN_SUFFIX): string[] => [
    ...new Set(addresses.filter((address) => isAutoTlsAddress(address, domainSuffix)).map(withoutPeerId))
];

// A failure that points at the forge and not at this node: public DNS has no record for the name, or the certificate
// kubo serves is not accepted. Either way the connection got as far as it could without the forge's part.
export function isForgeFailure(result: { status: string; error?: string }): boolean {
    if (result.status === "ok" || result.error === undefined) return false;
    return /in public DNS|certificate|CERT_|self.signed/i.test(result.error);
}

export const forgeDownMessage = (address: string, error: string | undefined, otherWssAddresses: string[], forge: string = DEFAULT_AUTOTLS_DOMAIN_SUFFIX) =>
    `The AutoTLS address ${address} has stopped working (${error ?? "unknown reason"}), which points at the ${forge} service it depends on and not at this node. It stays announced and works again when that service does. ` +
    (otherWssAddresses.length > 0
        ? `Browsers still have ${otherWssAddresses.join(", ")}`
        : "This node has no other working WSS address. To add one on this machine's own IP, run: bitsocial reachability setup");

export const isAutoTlsCertificateExpiring = (certificate: CertificateInfo) => certificate.hoursLeft < AUTOTLS_CERTIFICATE_WARNING_DAYS * 24;
const timeLeft = ({ hoursLeft }: CertificateInfo) => (hoursLeft < 48 ? `${hoursLeft} hours` : `${Math.floor(hoursLeft / 24)} days`);
export const autoTlsCertificateFinding = (certificate: CertificateInfo) => `The AutoTLS certificate for ${certificate.names.join(", ")} has ${timeLeft(certificate)} left`;
export const autoTlsCertificateFix = (certificate: CertificateInfo) =>
    `kubo normally renews it about 30 days before it expires, through the ${certificate.forge ?? DEFAULT_AUTOTLS_DOMAIN_SUFFIX} service, so renewal is failing, and the address stops working when the certificate expires. Nothing on this machine fixes that service. To have a WSS address that does not depend on it, run: bitsocial reachability setup`;
export const autoTlsCertificateWarning = (certificate: CertificateInfo) => `${autoTlsCertificateFinding(certificate)}. ${autoTlsCertificateFix(certificate)}`;

// The forge kubo is configured with. pkc-js may be rewriting kubo's config, so a parse error is as possible as a
// missing file, and either way the default forge decides.
export const configuredForge = (kuboRepoPath: string): Promise<string> =>
    fs
        .readFile(path.join(kuboRepoPath, "config"), "utf-8")
        .then((text) => autoTlsDomainSuffix(JSON.parse(text)))
        .catch(() => DEFAULT_AUTOTLS_DOMAIN_SUFFIX);

// kubo keeps them under <repo>/p2p-forge-certs, in the layout Caddy uses. Without a suffix, the forge in kubo's config decides.
export async function readAutoTlsCertificates(kuboRepoPath: string, now: Date = new Date(), domainSuffix?: string): Promise<CertificateInfo[]> {
    const suffix = (domainSuffix ?? (await configuredForge(kuboRepoPath))).toLowerCase();
    const certificates = await readCertificatesUnder(path.join(kuboRepoPath, "p2p-forge-certs", "certificates"), now);
    return certificates
        .filter((certificate) => certificate.names.some((name) => name.toLowerCase().endsWith(`.${suffix}`)))
        .map((certificate) => ({ ...certificate, autoTls: true as const, forge: suffix }));
}
