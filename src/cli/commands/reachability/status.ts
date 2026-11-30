import { Command, Flags } from "@oclif/core";
import defaults from "../../../common-utils/defaults.js";
import { evaluateChecks, formatCheck, gatherCheckFacts, hasPublicAddressEvidence, noWssAddressCheck, publicAddressAnnouncedCheck, type ReachabilityCheck } from "../../../reachability/checks.js";
import { kuboSwarmPeerCount } from "../../../reachability/discovery.js";
import { composeStatus, type StatusPresentation } from "../../../reachability/presentation.js";
import { resolveKuboBinaryPath } from "../../../ipfs/startIpfs.js";
import { readReachabilityConfig, readReachabilityStatus, type ReachabilityStatus } from "../../../reachability/state.js";
import { funnelIngressCheck, type FunnelIngressReport } from "../../../reachability/tailscale.js";
import { autonatEvidence, browserAddressCheck, checkWssAddresses, formatPeriodicWssCheck, wssHandshakeCheck, type UnmanagedAddress } from "../../../reachability/unmanaged.js";
import { connectivityVerdict, formatConnectivity, type Connectivity } from "../../../reachability/verdict.js";
import { configuredForge, readAutoTlsCertificates } from "../../../reachability/autotls.js";
import { resolveKuboRepoPath, resolveKuboRpcUrl } from "../../../util.js";

const DECLINED_STATUS_LINE = "Reachability: declined. To turn it on, run: bitsocial reachability setup";
const NOT_CONFIGURED_STATUS_LINE = "Reachability: not configured. To add WSS, run: bitsocial reachability setup";

export default class Status extends Command {
    static override description =
        "Show whether desktop nodes and browsers can connect to this node, then why: mode, announced addresses, certificate expiry, last checks, and whether each requirement is met, including permission to bind UDP 443";

    static override enableJsonFlag = true;

    static override flags = {
        "pkcOptions.dataPath": Flags.directory({
            description: "Data path of the node",
            required: false
        })
    };

    static override examples = ["bitsocial reachability status", "bitsocial reachability status --json"];

    async run(): Promise<
        ReachabilityStatus & { connectivity: Connectivity; unmanagedAddresses: UnmanagedAddress[]; wssHandshakes: UnmanagedAddress[]; funnelIngress?: FunnelIngressReport; checks: ReachabilityCheck[] } & StatusPresentation
    > {
        const { flags } = await this.parse(Status);
        const dataPath = flags["pkcOptions.dataPath"] || defaults.PKC_DATA_PATH;
        const status = await readReachabilityStatus(dataPath);
        const config = await readReachabilityConfig(dataPath);
        // kubo holds its AutoTLS certificate itself. Only the newest counts: it keeps the one it replaced until that expires.
        if (config?.enabled && status.autoTlsAddresses.length > 0) {
            const autoTlsCertificate = (await readAutoTlsCertificates(resolveKuboRepoPath(dataPath))).at(-1);
            if (autoTlsCertificate) status.certificates.push(autoTlsCertificate);
        }
        const override = process.env["BITSOCIAL_TEST_REACHABILITY_PUBLIC_IPS"];
        const testHttpsPort = Number(process.env["BITSOCIAL_TEST_REACHABILITY_HTTPS_PORT"]);
        const httpsPort = config?.httpsPort ?? (testHttpsPort || undefined);
        const kuboRpcUrl = await resolveKuboRpcUrl(dataPath, process.env["KUBO_RPC_URL"], defaults.KUBO_RPC_URL);
        const facts = await gatherCheckFacts({
            dataPath,
            kuboPath: await resolveKuboBinaryPath(),
            kuboRpcUrl,
            enabled: status.enabled,
            certificates: status.certificates,
            announce: status.addresses,
            autonat: true,
            ...(override ? { publicIps: override.split(",") } : config?.publicIps.length ? { publicIps: config.publicIps } : {}),
            ...(httpsPort ? { httpsPort } : {}),
            ...(config?.httpPort ? { httpPort: config.httpPort } : {}),
            ...(config ? { caddyAdminPort: config.caddyAdminPort } : {}),
            // Without WSS, setup leaves kubo without this listener on purpose, so its absence is no problem.
            ...(config && config.serveWss !== false ? { wsPort: config.wsPort } : {})
        });
        // A handshake with each WSS address kubo announces, setup's own included. A disabled node's Caddy is off on purpose,
        // so its addresses are skipped, but any other stays: disable restores AutoTLS, which may announce one of its own.
        const wssDisabled = status.configured && !status.enabled;
        // Through Caddy or a proxy, or kubo's own AutoTLS address, which needs neither.
        const servesWss = config !== undefined && ((config.serveWss !== false && config.announce.length > 0) || (config.autoTlsAnnounce ?? []).length > 0);
        // A setup without WSS gets "run setup to add WSS" even while disabled, since enable would restore it without WSS.
        const setupWss = status.configured && servesWss ? (wssDisabled ? ("disabled" as const) : ("enabled" as const)) : undefined;
        const setupAddresses = wssDisabled ? (config?.announce ?? []) : [];
        const notSetups = (addresses: string[] | undefined) => addresses?.filter((address) => !setupAddresses.some((own) => address === own || address.startsWith(`${own}/p2p/`)));
        // Each handshake is held to the 6 seconds a browser allows and timed. For a Tailscale Funnel address, the hop
        // from Tailscale's ingress servers to this node is then measured with `tailscale ping`, where that command exists.
        const { addresses: wssAddresses, funnelIngress } = await checkWssAddresses({
            running: notSetups(facts.kuboRunningAnnounce),
            config: notSetups(facts.kuboConfigAnnounce),
            ...(override ? { treatAsPublic: override.split(",") } : {})
        });
        const handshakeCheck = wssHandshakeCheck(wssAddresses);
        // Only a node setup does not manage reports these: on one it does, kubo-announce and the daemon's own checks cover them.
        const unmanagedAddresses = status.configured ? [] : wssAddresses;
        const evidence = autonatEvidence(facts.kuboAutonat);
        const browserCheck = config
            ? noWssAddressCheck({
                  announce: config.announce,
                  wsPort: config.wsPort,
                  tcp443: facts.tcp443,
                  hasPublicAddress: hasPublicAddressEvidence(facts, config.announce),
                  forcedDomain: config.domain !== undefined && config.domainForced === true,
                  // An AutoTLS address is one too, and kubo-announce does not cover it, since kubo announces it without being told to.
                  otherWssWorks: wssAddresses.some(({ status }) => status === "ok"),
                  droppedName: (config.droppedAnnounce ?? []).length > 0
              })
            : browserAddressCheck(unmanagedAddresses, evidence);
        const announcedCheck = publicAddressAnnouncedCheck({
            running: facts.kuboRunningAnnounce,
            inContainer: facts.inContainer,
            ...(override ? { treatAsPublic: override.split(",") } : {})
        });
        // Status-only: whether kubo has peers tells a passing wait for AutoNAT apart from the normal idle state of a
        // node with nobody to be tested through. Undefined when the count could not be read, where the plain wording stands.
        const peerCount = facts.kuboRunningAnnounce !== undefined ? await kuboSwarmPeerCount(kuboRpcUrl) : undefined;
        const connectivity = connectivityVerdict({
            kuboRunning: facts.kuboRunningAnnounce !== undefined,
            publicAddressAnnounced: announcedCheck.status === "ok",
            announced: facts.kuboRunningAnnounce ?? [],
            autonat: facts.kuboAutonat,
            wss: wssAddresses,
            ...(setupWss ? { setupWss } : {}),
            ...(peerCount !== undefined ? { peerCount } : {})
        });
        const checks = [
            announcedCheck,
            ...(browserCheck ? [browserCheck] : []),
            ...(handshakeCheck ? [handshakeCheck] : []),
            ...(funnelIngress ? [funnelIngressCheck(funnelIngress)] : []),
            // Every handshake that worked, setup's own included: one through an operator's server shows that server on the port is no problem.
            ...evaluateChecks({ ...facts, verifiedWss: wssAddresses.filter(({ status }) => status === "ok").map(({ address }) => address) })
        ];
        // Compose the shared checks into findings (Diagnostics) and ranked actions (Suggestions). This layer is status-only.
        const { diagnostics, suggestions } = composeStatus({ checks, noPeers: peerCount === 0 });
        const printSections = () => {
            this.log("Diagnostics:");
            for (const diagnostic of diagnostics) this.log(formatCheck(diagnostic));
            if (suggestions.length > 0) {
                this.log("Suggestions:");
                suggestions.forEach((suggestion, index) => this.log(`  ${index + 1}. ${suggestion.detail}`));
            }
        };
        // wssHandshakes covers every WSS address that was dialed, setup's own included, unlike unmanagedAddresses.
        const result = { ...status, connectivity, unmanagedAddresses, wssHandshakes: wssAddresses, ...(funnelIngress ? { funnelIngress } : {}), checks, diagnostics, suggestions };

        for (const line of formatConnectivity(connectivity)) this.log(line);
        if (!status.configured) {
            this.log(status.declined ? DECLINED_STATUS_LINE : NOT_CONFIGURED_STATUS_LINE);
            printSections();
            return result;
        }
        this.log(`Enabled: ${status.enabled ? "yes" : "no"}`);
        this.log(`Mode: ${status.mode}${status.staging ? " (Let's Encrypt staging)" : ""}`);
        if (status.domain) this.log(`Domain: ${status.domain}`);
        this.log(`Announced addresses: ${status.addresses.length + status.autoTlsAddresses.length > 0 ? "" : "none"}`);
        for (const address of status.addresses) this.log(`  ${address}`);
        // From kubo's config and not from the certificate, which may not be there yet.
        const forge = status.autoTlsAddresses.length > 0 ? await configuredForge(resolveKuboRepoPath(dataPath)) : "";
        for (const address of status.autoTlsAddresses) this.log(`  ${address} (AutoTLS, depends on ${forge})`);
        this.log(`Certificates: ${status.certificates.length > 0 ? "" : "none"}`);
        for (const certificate of status.certificates)
            this.log(`  ${certificate.names.join(", ")}: expires ${certificate.notAfter} (${certificate.hoursLeft} h left)`);
        if (status.lastChecks?.lastIpCheck) {
            const { at, publicIps } = status.lastChecks.lastIpCheck;
            this.log(`Last IP check: ${at} (${publicIps.join(", ") || "no public IP found"})`);
        }
        for (const [domain, check] of Object.entries(status.lastChecks?.domains ?? {})) {
            const state = check.ok ? "ok" : `failing since ${check.failingSince ?? check.lastCheckAt}`;
            this.log(`Domain check ${domain}: ${state}${check.droppedFromAnnounce ? ", no longer announced" : ""} (checked ${check.lastCheckAt})`);
        }
        if (status.lastChecks?.caddy) this.log(`Caddy: ${status.lastChecks.caddy.running ? "running" : "not running"}`);
        // What the daemon last found on its own schedule, which can differ from the handshake this run just made.
        if (status.lastChecks?.wssChecks) for (const line of formatPeriodicWssCheck(status.lastChecks.wssChecks)) this.log(line);
        printSections();
        return result;
    }
}
