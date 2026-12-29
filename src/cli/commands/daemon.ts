import { Flags, Command } from "@oclif/core";
import { ChildProcessWithoutNullStreams } from "child_process";

import defaults from "../../common-utils/defaults.js";
import { startKuboNode } from "../../ipfs/startIpfs.js";
import { startRepoGcScheduler, DEFAULT_REPO_GC_INTERVAL_MS } from "../../ipfs/repoGc.js";
import path from "path";
import tcpPortUsed from "tcp-port-used";
import {
    getLanIpV4Address,
    PKCLogger,
    getCliLoggerRoot,
    initCliLoggerRoot,
    setupDebugLogger,
    loadKuboConfigFile,
    kuboRpcUrlFromKuboConfig,
    ipfsGatewayUrlFromKuboConfig,
    hostForUrl,
    kuboApiRouteUrl,
    toConnectableHostname,
    resolveKuboRepoPath,
    describeKuboEndpointMismatch
} from "../../util.js";
import { startDaemonServer, webuiHosts, webuiLabel } from "../../webui/daemon-server.js";
import { isLoopbackHostname } from "../../webui/listen.js";
import { printableRpcUrl } from "../../common-utils/rpc-url.js";
import { printBanner } from "../ascii-banner.js";
import { loadChallengesForPKCOptions, formatChallengeNameVersion } from "../../challenge-packages/challenge-utils.js";
import { loadPageSortsForPKCOptions } from "../../page-sort-packages/page-sort-utils.js";
import { migrateDataDirectory } from "../../common-utils/data-migration.js";
import { createBsoResolvers, DEFAULT_PROVIDERS, redactProviderUrl } from "../../common-utils/resolvers.js";
import { pruneStaleStates, writeDaemonState, deleteDaemonState, detectSelfSupervisor, pickDaemonEnv, DAEMON_SHUTDOWN_TIMEOUT_MS } from "../../common-utils/daemon-state.js";
import {
    createDaemonFileLogger,
    newDaemonLogStem,
    DEFAULT_LOG_MAX_FILE_BYTES,
    DEFAULT_LOG_MAX_TOTAL_BYTES,
    type DaemonFileLogger,
    type DaemonLogEntry
} from "../../common-utils/daemon-file-logger.js";
import { renderLogEntry, streamOfNamespace, STDOUT_NAMESPACE, STDERR_NAMESPACE } from "../../common-utils/daemon-log-format.js";
import { createLogEntryWriter, stackIsInModuleDir } from "../../common-utils/daemon-log-capture.js";
import PKCLoggerModule, { formatLogArgs } from "@pkcprotocol/pkc-logger";

import { EOL } from "node:os";
import { createRequire } from "node:module";
//@ts-expect-error
import type { InputPKCOptions } from "@pkcprotocol/pkc-js/dist/node/types.js";
//@ts-expect-error
import DataObjectParser from "dataobject-parser";

import * as remeda from "remeda";

const defaultPkcOptions: InputPKCOptions = {
    dataPath: defaults.PKC_DATA_PATH,
    httpRoutersOptions: defaults.HTTP_TRACKERS
};

export interface KeepKuboUpTickDeps {
    pkcRpcUrl: URL;
    tcpPortUsedCheck: (port: number, host: string) => Promise<boolean>;
    pkcOptionsFromFlag: { kuboRpcClientsOptions?: unknown } | undefined;
    hasKuboProcess: boolean;
    hasPendingKuboStart: boolean;
    keepKuboUp: () => Promise<void>;
    createOrConnectRpc: () => Promise<void>;
    onError: (message: string) => void;
}

/**
 * Runs one tick of the keepKuboUp interval. Exported so it can be unit-tested.
 *
 * Both `tcpPortUsedCheck` and the downstream `keepKuboUp`/`createOrConnectRpc` calls
 * are wrapped in try/catch — a transient ETIMEDOUT from the port check (or any other
 * error from this tick) must not propagate to the setInterval callback, which would
 * become an unhandledRejection (issue #37 bug 3).
 */
export async function runKeepKuboUpTick(deps: KeepKuboUpTickDeps): Promise<void> {
    let isRpcPortTaken = false;
    try {
        isRpcPortTaken = await deps.tcpPortUsedCheck(Number(deps.pkcRpcUrl.port), toConnectableHostname(deps.pkcRpcUrl.hostname));
        if (!deps.pkcOptionsFromFlag?.kuboRpcClientsOptions && !isRpcPortTaken) await deps.keepKuboUp();
        else if (deps.pkcOptionsFromFlag?.kuboRpcClientsOptions) await deps.keepKuboUp();
        // Retry if kubo died and onKuboExit's restart attempt failed (e.g. transient port conflict)
        else if (!deps.hasKuboProcess && !deps.hasPendingKuboStart) await deps.keepKuboUp();
    } catch (error) {
        deps.onError(`keepKuboUp tick error (will retry): ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
        await deps.createOrConnectRpc();
    } catch (error) {
        deps.onError(`createOrConnectRpc tick error (will retry): ${error instanceof Error ? error.message : String(error)}`);
    }
}

export default class Daemon extends Command {
    static override description = `Run a network-connected Bitsocial node. Once the daemon is running you can create and start your communities and receive publications from users. The daemon will also serve web ui on http that can be accessed through a browser on this machine, or on any machine with --pkcRpcUrl ws://0.0.0.0:9138. Within the web ui users are able to browse, create and manage their communities fully P2P.
    Options can be passed to the RPC's instance through flag --pkcOptions.optionName. For a list of pkc options (https://github.com/pkcprotocol/pkc-js?tab=readme-ov-file#pkcoptions)
    If you need to modify ipfs config, you should head to {bitsocial-data-path}/.bitsocial-cli.ipfs/config (or $IPFS_PATH/config if set) and modify the config file
    `;

    static override flags = {
        pkcRpcUrl: Flags.url({
            description:
                "PKC RPC URL to listen on. The default accepts connections from this machine only; use ws://0.0.0.0:9138 to accept them from other machines, which need the auth key",
            required: true,
            default: defaults.PKC_RPC_URL
        }),

        logPath: Flags.directory({
            description: "Specify a directory which will be used to store logs",
            required: true,
            default: defaults.PKC_LOG_PATH
        }),

        logMaxFileSize: Flags.integer({
            description: "Size in megabytes at which the daemon moves on to a new log file",
            default: DEFAULT_LOG_MAX_FILE_BYTES / 1_000_000,
            min: 1
        }),

        logMaxTotalSize: Flags.integer({
            description:
                "Size in megabytes that all log files in --logPath may take together. The oldest files are deleted beyond it; the file being written can add up to --logMaxFileSize",
            default: DEFAULT_LOG_MAX_TOTAL_BYTES / 1_000_000,
            min: 1
        }),

        chainProviderUrls: Flags.string({
            description: "RPC URL(s) for .bso name resolution. Can be specified multiple times.",
            multiple: true,
            default: DEFAULT_PROVIDERS
        }),

        enableIpfsGc: Flags.boolean({
            description:
                "Periodically garbage-collect the IPFS repo over the kubo RPC API while the daemon is up. Only reclaims unpinned blocks — pinned data and MFS are never collected. Disable with --no-enableIpfsGc",
            allowNo: true,
            default: true
        }),

        ipfsGcIntervalMinutes: Flags.integer({
            description: "How often to garbage-collect the IPFS repo, in minutes",
            default: DEFAULT_REPO_GC_INTERVAL_MS / 60_000,
            min: 1
        }),

        wssCheckIntervalMinutes: Flags.integer({
            description:
                "How often to check that this node's announced browser (WSS) addresses still complete a handshake within the 6 seconds a browser allows, in minutes. Warns when one has become slow or stopped working. 0 turns the check off",
            default: 15,
            min: 0,
            // About 24.8 days. Node turns a longer timer into one that fires after 1 ms.
            max: 35791
        }),

        allowPrivateKeyExport: Flags.boolean({
            description:
                "Allow RPC clients to request community exports that include the community signer's private key (`bitsocial community export --includePrivateKey`). Disable with --no-allowPrivateKeyExport when exposing the RPC to untrusted clients",
            allowNo: true,
            default: true
        }),

        requireAuthKey: Flags.boolean({
            description:
                "Require the auth key from every RPC and web UI connection, also from this machine. Turn it on when a reverse proxy or tunnel on this machine forwards to the daemon, or when the machine runs containers or users you do not trust",
            default: false
        })
    };

    static override examples = [
        "bitsocial daemon",
        "bitsocial daemon --pkcRpcUrl ws://localhost:53812",
        "bitsocial daemon --pkcRpcUrl ws://0.0.0.0:9138",
        "bitsocial daemon --pkcOptions.dataPath /tmp/bitsocial-datapath/",
        "bitsocial daemon '--pkcOptions.kuboRpcClientsOptions[0]' https://remoteipfsnode.com",
        "bitsocial daemon --chainProviderUrls https://mainnet.infura.io/v3/YOUR_KEY",
        "bitsocial daemon --no-allowPrivateKeyExport",
        "bitsocial daemon --requireAuthKey",
    ];

    private _setupLogger() {
        // The stdout/stderr capture logs through these two namespaces, so they stay on whatever DEBUG selects
        setupDebugLogger(PKCLogger, { enableDefaultNamespace: true, alwaysEnabled: [STDOUT_NAMESPACE, STDERR_NAMESPACE] });
        console.log("To view logs, run: bitsocial logs");
        console.log("For custom debug logging, restart the daemon with DEBUG env, e.g.: DEBUG='bitsocial*,pkc*' bitsocial daemon");
    }

    /**
     * Every entry of the cli's logger root goes to the JSONL log file through a listener. That root is passed to pkc-js,
     * so it carries the daemon's, pkc-js's and the RPC server's lines. What reaches stdout or stderr some other way
     * (library console calls, uncaught errors) is logged through two children of it, so the file has one writer.
     */
    private async _pipeLogsToLogFile(options: {
        logPath: string;
        maxFileBytes: number;
        maxTotalBytes: number;
    }): Promise<{ stdoutWrite: typeof process.stdout.write; fileLogger: DaemonFileLogger }> {
        const fileLogger = await createDaemonFileLogger({
            logDir: options.logPath,
            stem: newDaemonLogStem(),
            maxFileBytes: options.maxFileBytes,
            maxTotalBytes: options.maxTotalBytes
        });
        const stdoutWrite = process.stdout.write.bind(process.stdout);
        const stderrWrite = process.stderr.write.bind(process.stderr);

        // If the file cannot take an entry, print it rather than lose it
        const writeEntry = createLogEntryWriter({ writeToFile: (entry) => fileLogger.writeEntry(entry), print: (text) => stderrWrite(text) });

        // pkc-logger prints each enabled line through `debug` before it hands the entry to listeners, which write it to
        // the file, so `debug` prints nothing itself (its stderr output would reach the capture below a second time).
        // Other libraries in the process (oclif, acme-client...) share this `debug` copy and have no listener: their
        // enabled lines are written to the file here, under their own namespace.
        const pkcLoggerEntry = import.meta.resolve("@pkcprotocol/pkc-logger");
        const debugModule = createRequire(pkcLoggerEntry)("debug");
        // Formatting is pkc-logger's (formatLogArgs below), so debug adds no prefix, color or +ms suffix
        debugModule.formatArgs = () => {};
        // Whether pkc-logger prints under a namespace, decided once per namespace from the stack of its first line
        const printedByPkcLogger = new Map<string, boolean>();
        debugModule.log = function (this: { namespace: string }, ...args: unknown[]) {
            let ownedByPkcLogger = printedByPkcLogger.get(this.namespace);
            if (ownedByPkcLogger === undefined) {
                ownedByPkcLogger = stackIsInModuleDir(new Error().stack ?? "", pkcLoggerEntry);
                printedByPkcLogger.set(this.namespace, ownedByPkcLogger);
            }
            if (ownedByPkcLogger) return;
            try {
                writeEntry({ time: Date.now(), level: "log", namespace: this.namespace, msg: formatLogArgs(args), tags: {} });
            } catch {
                // a log line must never break the code that logged it
            }
        };
        const root = getCliLoggerRoot();
        // Set by every entry the root delivers; the capture below reads it right after logging, which is synchronous
        let delivered = false;
        root.addListener((entry) => {
            delivered = true;
            writeEntry(entry);
        });
        // Code that logs through pkc-logger's default export (no instance in scope) uses another root, whose seq
        // numbers mean nothing next to this root's, so those entries are written without one
        PKCLoggerModule.addListener((entry) => writeEntry({ ...entry, seq: undefined }));

        const asString = (data: string | Uint8Array) => (typeof data === "string" ? data : Buffer.from(data).toString());
        const stdoutLog = PKCLogger({ namespace: STDOUT_NAMESPACE });
        const stderrLog = PKCLogger({ namespace: STDERR_NAMESPACE });
        // False when nothing was logged, so the caller can write the text itself. DEBUG can exclude the namespace
        // ("-bitsocial*" wins over the one the daemon appends), and pkc-logger then drops the line without telling, so
        // what counts is whether the root delivered an entry
        const capture = (logFn: (...args: unknown[]) => void, data: string | Uint8Array) => {
            const text = asString(data).replace(/\r?\n$/, "");
            if (text.trim().length === 0) return true;
            delivered = false;
            try {
                // "%s", so a "%" in the text is not read as a placeholder
                logFn("%s", text);
            } catch {
                return false;
            }
            return delivered;
        };

        process.stdout.write = (...args) => {
            //@ts-expect-error
            const res = stdoutWrite(...args);
            capture(stdoutLog, args[0]);
            return res;
        };

        // stderr goes to the log file only, so the terminal shows what the operator must see (stdout) and real errors.
        // What the file does not take is printed.
        process.stderr.write = (...args) => {
            if (capture(stderrLog.error, args[0])) return true;
            //@ts-expect-error
            return stderrWrite(...args);
        };

        const log = PKCLogger({ namespace: "bitsocial-cli:daemon" });
        log(`Will store logs in ${fileLogger.currentPath}`);
        await fileLogger._settled();
        for (const deleted of fileLogger.deletedFiles) log(`Removed log file (${deleted}) to stay within the log limits`);

        // Write real errors to both the terminal and the log file
        const writeErrorToTerminal = (label: string, err: unknown) => {
            const msg = err instanceof Error ? err.stack || err.message : String(err);
            stderrWrite(`[${label}] ${msg}${EOL}`);
        };
        process.on("uncaughtException", (err) => {
            writeErrorToTerminal("uncaughtException", err);
            console.error("[uncaughtException]", err);
        });
        process.on("unhandledRejection", (err) => {
            writeErrorToTerminal("unhandledRejection", err);
            console.error("[unhandledRejection]", err);
        });

        process.on("exit", () => {
            // close() returns a promise but exit handlers must be synchronous.
            // Best-effort: trigger the close; the underlying writeStream flushes on process exit.
            fileLogger.close().catch(() => {});
        });

        return { stdoutWrite, fileLogger };
    }

    async run() {
        // Daemon output is often viewed through Docker/systemd logs where stdout is not a TTY.
        printBanner({ forceColor: true });
        // Non-blocking update check — fire-and-forget, won't delay startup
        import("../../update/npm-registry.js")
            .then(({ fetchLatestVersion }) =>
                fetchLatestVersion().then(async (latest: string) => {
                    const { compareVersions } = await import("../../update/semver.js");
                    if (compareVersions(latest, this.config.version) > 0) {
                        this.log(
                            `Update available: v${latest} (current: v${this.config.version}). Run 'bitsocial update install' to upgrade.`
                        );
                    }
                })
            )
            .catch(() => {}); // silently ignore errors (offline, npm unavailable, etc.)

        const { flags } = await this.parse(Daemon);
        if (flags.logMaxTotalSize < flags.logMaxFileSize)
            this.error(`--logMaxTotalSize (${flags.logMaxTotalSize}) must be at least --logMaxFileSize (${flags.logMaxFileSize})`);
        const pkcOptionsFlagNames = Object.keys(flags).filter((flag) => flag.startsWith("pkcOptions"));
        const pkcOptionsFromFlag: InputPKCOptions | undefined =
            pkcOptionsFlagNames.length > 0
                ? DataObjectParser.transpose(remeda.pick(flags, pkcOptionsFlagNames))["_data"]?.["pkcOptions"]
                : undefined;
        // The root takes --pkcOptions.logger.buffer, and pkc-js gets only the root (it rejects instance and buffer together)
        if (pkcOptionsFromFlag?.logger?.buffer) {
            try {
                initCliLoggerRoot({ buffer: pkcOptionsFromFlag.logger.buffer });
            } catch (error) {
                this.error(`Invalid --pkcOptions.logger.buffer: ${error instanceof Error ? error.message : String(error)}`);
            }
        }
        this._setupLogger();
        const { stdoutWrite, fileLogger } = await this._pipeLogsToLogFile({
            logPath: flags.logPath,
            maxFileBytes: flags.logMaxFileSize * 1_000_000,
            maxTotalBytes: flags.logMaxTotalSize * 1_000_000
        });
        const log = PKCLogger({ namespace: "bitsocial-cli:daemon" });

        // Captured once the async exit hook is registered (inside the try). The startup-failure
        // catch and the force-quit signal guard use these to run kubo/daemon cleanup and drop the
        // hook before the process exits via process.exit() — which would otherwise skip the async
        // hook (exit-hook's "SYNCHRONOUS TERMINATION NOTICE") and orphan kubo. (issue #98)
        let runDaemonShutdown: (() => Promise<void>) | undefined;
        let removeAsyncExitHook: (() => void) | undefined;

        try {
            // Log debug info after pipe is set up so it goes to the log file, not terminal
            const envDebug: string | undefined = process.env["_PKC_DEBUG"] || process.env["DEBUG"];
            const debugNamespace = envDebug === "0" || envDebug === "" ? undefined : envDebug;
            if (debugNamespace) log("Debug logs is on with namespace", `"${debugNamespace}"`);

            log(`flags: `, { ...flags, chainProviderUrls: flags.chainProviderUrls.map(redactProviderUrl) });

            const pkcRpcUrl = new URL(flags.pkcRpcUrl);

            if (pkcOptionsFromFlag?.pkcRpcClientsOptions && pkcRpcUrl.toString() !== defaults.PKC_RPC_URL.toString()) {
                this.error(
                    "Can't provide pkcOptions.pkcRpcClientsOptions and --pkcRpcUrl simultaneously. You have to choose between connecting to an RPC or starting up a new RPC"
                );
            }

            if (pkcOptionsFromFlag?.kuboRpcClientsOptions && pkcOptionsFromFlag.kuboRpcClientsOptions.length !== 1)
                this.error("Can't provide pkcOptions.kuboRpcClientsOptions as an array with more than 1 element, or as a non array");

            if (pkcOptionsFromFlag?.ipfsGatewayUrls && pkcOptionsFromFlag.ipfsGatewayUrls.length !== 1)
                this.error("Can't provide pkcOptions.ipfsGatewayUrls as an array with more than 1 element, or as a non array");

            const rpcConnectHostname = toConnectableHostname(pkcRpcUrl.hostname);
            const isRpcPortAlreadyTaken = await tcpPortUsed.check(Number(pkcRpcUrl.port), rpcConnectHostname);
            if (isRpcPortAlreadyTaken) {
                this.error(
                    `PKC RPC port is already in use at ${printableRpcUrl(pkcRpcUrl)} (another bitsocial daemon is likely running). ` +
                        `To talk to the running daemon, use other bitsocial commands with --pkcRpcUrl ${printableRpcUrl(pkcRpcUrl)} ` +
                        `(e.g. 'bitsocial community list --pkcRpcUrl ${printableRpcUrl(pkcRpcUrl)}'). ` +
                        `To run a second daemon, restart with a different port, e.g. --pkcRpcUrl ws://${pkcRpcUrl.hostname}:${Number(pkcRpcUrl.port) + 1}.`
                );
            }

            const ipfsConfig = await loadKuboConfigFile(pkcOptionsFromFlag?.dataPath || defaultPkcOptions.dataPath!);
            const kuboRpcEndpoint = pkcOptionsFromFlag?.kuboRpcClientsOptions
                ? new URL(pkcOptionsFromFlag.kuboRpcClientsOptions[0]!.toString())
                : process.env["KUBO_RPC_URL"]
                  ? defaults.KUBO_RPC_URL
                  : ((await kuboRpcUrlFromKuboConfig(ipfsConfig)) ?? defaults.KUBO_RPC_URL);
            const ipfsGatewayEndpoint = pkcOptionsFromFlag?.ipfsGatewayUrls
                ? new URL(pkcOptionsFromFlag.ipfsGatewayUrls[0])
                : process.env["IPFS_GATEWAY_URL"]
                  ? defaults.IPFS_GATEWAY_URL
                  : ((await ipfsGatewayUrlFromKuboConfig(ipfsConfig)) ?? defaults.IPFS_GATEWAY_URL);

            defaultPkcOptions.kuboRpcClientsOptions = [kuboRpcEndpoint.toString()];
            const mergedPkcOptions = { ...defaultPkcOptions, ...pkcOptionsFromFlag };
            log("Merged pkc options that will be used for this node", mergedPkcOptions);
            const { nameResolvers: _nr, ...printablePkcOptions } = mergedPkcOptions;
            console.log("PKC options:", JSON.stringify(printablePkcOptions, null, 2));
            // pkc-js logs through the cli's root: its lines follow the DEBUG enabled above and reach the log file (issue #292)
            // The root was created with the requested buffer, so pkc-js gets only the instance
            mergedPkcOptions.logger = { instance: getCliLoggerRoot() };

            // Migrate data directory before creating PKC instance
            migrateDataDirectory(mergedPkcOptions.dataPath!);

            // Prune stale daemon state files (dead PIDs from crashed daemons)
            await pruneStaleStates();

            // Persist this daemon's PID and startup args so `bitsocial update install --restart-daemons` can stop and restart it.
            // Also record the supervisor (e.g. systemd) so the updater restarts via the supervisor instead of spawning a
            // detached daemon that would compete with it for the RPC port (issue #82).
            const daemonArgv = process.argv.slice(process.argv.indexOf("daemon") + 1);
            const supervisor = await detectSelfSupervisor();
            await writeDaemonState({
                pid: process.pid,
                startedAt: new Date().toISOString(),
                argv: daemonArgv,
                pkcRpcUrl: pkcRpcUrl.toString(),
                ...(supervisor ? { supervisor } : {}),
                // What argv alone does not capture, so the updater can restart it the same way: relative paths in
                // argv resolve against cwd, and the kubo repo and endpoints may come from env vars.
                cwd: process.cwd(),
                env: pickDaemonEnv()
            });

            // Create BSO name resolvers for .bso name resolution (bso-resolver 0.2.0 no longer resolves .eth)
            const bsoResolvers = createBsoResolvers(flags.chainProviderUrls);
            mergedPkcOptions.nameResolvers = [...(mergedPkcOptions.nameResolvers || []), ...bsoResolvers];


            let mainProcessExited = false;
            let pendingKuboStart: Promise<ChildProcessWithoutNullStreams> | undefined;
            // Kubo Node may fail randomly, we need to set a listener so when it exits because of an error we restart it
            let kuboProcess: ChildProcessWithoutNullStreams | undefined;
            // Every kubo we've spawned that hasn't exited yet. Exit cleanup kills all of these,
            // so a kubo that slipped out of kuboProcess tracking still dies with the daemon (issue #70)
            const liveKuboPids = new Set<number>();
            let warnedAboutKuboConfigMismatch = false;
            const keepKuboUpOnce = async () => {
                if (mainProcessExited) return;
                const kuboApiPort = Number(kuboRpcEndpoint.port);
                if (kuboProcess || pendingKuboStart) return; // already started, no need to intervene
                const connectHostname = toConnectableHostname(kuboRpcEndpoint.hostname);
                const isKuboApiPortTaken = await tcpPortUsed.check(kuboApiPort, connectHostname);
                // Test hook: widens the window between the re-entrancy guard above and the pendingKuboStart
                // assignment below, so tests can deterministically reproduce concurrent keepKuboUp entries
                // (issue #70, see test/cli/daemon-kubo-restart-race.test.ts)
                const portCheckDelayRaw = process.env["PKC_CLI_TEST_KEEPKUBOUP_PORTCHECK_DELAY_MS"];
                const portCheckDelay = portCheckDelayRaw ? Number(portCheckDelayRaw) : 0;
                if (Number.isFinite(portCheckDelay) && portCheckDelay > 0)
                    await new Promise((resolve) => setTimeout(resolve, portCheckDelay));
                // Re-check after the awaits above: the daemon may have begun shutting down, or another
                // kubo may have been adopted in the meantime — spawning now would race it (issue #70)
                if (mainProcessExited || kuboProcess || pendingKuboStart) return;
                if (isKuboApiPortTaken) {
                    const connectableEndpoint = new URL(kuboRpcEndpoint.toString());
                    connectableEndpoint.hostname = hostForUrl(connectHostname);
                    // Relative to ".../api/v0" a bare "version" resolves to "/api/version", which kubo
                    // answers 404, so a healthy kubo looked like a foreign listener and startup failed.
                    const versionUrl = kuboApiRouteUrl(connectableEndpoint, "version");
                    const controller = new AbortController();
                    const timer = setTimeout(() => controller.abort(), 2000);
                    let isHealthyKubo = false;
                    try {
                        const response = await fetch(versionUrl, { method: "POST", signal: controller.signal });
                        isHealthyKubo = response.ok;
                    } catch {
                        /* ignore */
                    } finally {
                        clearTimeout(timer);
                    }
                    if (isHealthyKubo) {
                        log.trace(
                            `Kubo API already running on port (${kuboApiPort}) by another program. bitsocial-cli will use the running ipfs daemon instead of starting a new one`
                        );
                        return;
                    }
                    throw new Error(
                        `Cannot start IPFS daemon because the IPFS API port ${
                            kuboRpcEndpoint.hostname
                        }:${kuboApiPort} (configured as ${kuboRpcEndpoint.toString()}) is already in use.`
                    );
                }
                // The daemon starts kubo from the repo's config, which it never rewrites for an existing
                // repo, so an env override naming other ports than Addresses.* is dialled but never served.
                if (!warnedAboutKuboConfigMismatch) {
                    warnedAboutKuboConfigMismatch = true;
                    const kuboConfigPath = path.join(resolveKuboRepoPath(mergedPkcOptions.dataPath!), "config");
                    const mismatches = [
                        process.env["KUBO_RPC_URL"] && !pkcOptionsFromFlag?.kuboRpcClientsOptions
                            ? await describeKuboEndpointMismatch({
                                  envVar: "KUBO_RPC_URL",
                                  configField: "Addresses.API",
                                  configPath: kuboConfigPath,
                                  configured: ipfsConfig?.Addresses?.API,
                                  chosen: kuboRpcEndpoint
                              })
                            : undefined,
                        process.env["IPFS_GATEWAY_URL"] && !pkcOptionsFromFlag?.ipfsGatewayUrls
                            ? await describeKuboEndpointMismatch({
                                  envVar: "IPFS_GATEWAY_URL",
                                  configField: "Addresses.Gateway",
                                  configPath: kuboConfigPath,
                                  configured: ipfsConfig?.Addresses?.Gateway,
                                  chosen: ipfsGatewayEndpoint
                              })
                            : undefined
                    ];
                    // stdout: the daemon routes stderr to its log file only, and this is for the operator.
                    for (const message of mismatches) if (message) console.log(`Warning: ${message}`);
                }
                let spawnedProcess: ChildProcessWithoutNullStreams | undefined;
                const startPromise = startKuboNode(
                    kuboRpcEndpoint,
                    ipfsGatewayEndpoint,
                    mergedPkcOptions.dataPath!,
                    (process) => {
                        spawnedProcess = process;
                        kuboProcess = process;
                        if (process.pid) {
                            const pid = process.pid;
                            liveKuboPids.add(pid);
                            process.once("exit", () => liveKuboPids.delete(pid));
                        }
                    },
                    mergedPkcOptions.httpRoutersOptions
                );
                pendingKuboStart = startPromise;
                let startedProcess: ChildProcessWithoutNullStreams | undefined;
                try {
                    startedProcess = await startPromise;
                } catch (error) {
                    // Only clear state this attempt owns — it may track another attempt's healthy kubo (issue #70)
                    if (pendingKuboStart === startPromise) pendingKuboStart = undefined;
                    if (!mainProcessExited && spawnedProcess && kuboProcess === spawnedProcess) kuboProcess = undefined;
                    throw error;
                }
                if (pendingKuboStart === startPromise) pendingKuboStart = undefined;
                if (mainProcessExited) {
                    if (startedProcess?.pid && !startedProcess.killed) {
                        // Race condition: Kubo finished starting after mainProcessExited.
                        // Use SIGKILL + process group kill for immediate termination.
                        const pid = startedProcess.pid;
                        if (process.platform !== "win32") {
                            try {
                                process.kill(-pid, "SIGKILL");
                            } catch {
                                /* best effort */
                            }
                        }
                        try {
                            process.kill(pid, "SIGKILL");
                        } catch {
                            /* best effort */
                        }
                    }
                    if (kuboProcess === startedProcess) kuboProcess = undefined;
                    return;
                }
                kuboProcess = startedProcess;
                log(`Started kubo ipfs process with pid (${kuboProcess.pid})`);
                console.log(`Kubo IPFS API listening on: ${kuboRpcEndpoint}`);
                console.log(`Kubo IPFS Gateway listening on: ${ipfsGatewayEndpoint}`);
                const currentProcess = startedProcess;
                const onKuboExit = async () => {
                    // Restart Kubo process because it failed
                    if (!mainProcessExited) {
                        log(`Kubo node with pid (${currentProcess?.pid}) exited. Will attempt to restart it`);
                        if (kuboProcess === currentProcess) kuboProcess = undefined;
                        try {
                            await keepKuboUp();
                        } catch (error) {
                            log.trace(
                                `keepKuboUp error after kubo exit (interval will retry): ${error instanceof Error ? error.message : String(error)}`
                            );
                        }
                    } else {
                        currentProcess.removeAllListeners();
                    }
                };
                currentProcess.once("exit", onKuboExit);
            };

            // Single-flight wrapper: keepKuboUp is invoked from independent places (the kubo exit
            // handler and the watchdog interval). Concurrent callers must share one attempt —
            // otherwise both can pass keepKuboUpOnce's re-entrancy guard during its awaits and
            // spawn two kubo processes whose failure handling corrupts shared state (issue #70)
            let keepKuboUpInFlight: Promise<void> | undefined;
            const keepKuboUp = () => {
                if (!keepKuboUpInFlight) {
                    keepKuboUpInFlight = keepKuboUpOnce().finally(() => {
                        keepKuboUpInFlight = undefined;
                    });
                }
                return keepKuboUpInFlight;
            };

            let startedOwnRpc = false;
            let daemonServer: Awaited<ReturnType<typeof startDaemonServer>> | undefined;
            const createOrConnectRpc = async () => {
                if (mainProcessExited) return;
                if (startedOwnRpc) return;
                // Test hook (issue #98): force a startup failure *after* keepKuboUp() has already
                // spawned kubo, reproducing the real TOCTOU port race (createOrConnectRpc throwing
                // once kubo is up). Verifies the daemon tears kubo down — and doesn't print
                // exit-hook's "SYNCHRONOUS TERMINATION NOTICE" — when oclif process.exit()s on a
                // thrown startup error, instead of orphaning kubo.
                if (process.env["PKC_CLI_TEST_FAIL_AFTER_KUBO_START"])
                    throw new Error("Simulated startup failure after kubo start (PKC_CLI_TEST_FAIL_AFTER_KUBO_START)");
                // Re-check the port: the early fail-fast at startup is a few ms before this runs,
                // so a TOCTOU race could let another process grab the port in between. If that
                // happens we must fail rather than silently leaving the daemon without an RPC.
                const isRpcPortTaken = await tcpPortUsed.check(Number(pkcRpcUrl.port), rpcConnectHostname);
                if (isRpcPortTaken) {
                    throw new Error(
                        `PKC RPC port ${pkcRpcUrl.hostname}:${pkcRpcUrl.port} (${printableRpcUrl(pkcRpcUrl)}) became occupied before the daemon could bind it.`
                    );
                }

                // Import the installed challenge packages before starting the RPC server. They are registered on its
                // PKC through the `challenges` option, so each one is there before a community starts (pkc-js#775)
                const challengePackages = await loadChallengesForPKCOptions(mergedPkcOptions.dataPath);
                if (challengePackages.loaded.length > 0)
                    console.log(`Loaded challenge packages: ${challengePackages.loaded.map(formatChallengeNameVersion).join(", ")}`);
                // and page sort packages, so settings.pages can name them (issue #164)
                const pageSortPackages = await loadPageSortsForPKCOptions(mergedPkcOptions.dataPath);
                if (pageSortPackages.loaded.length > 0)
                    console.log(`Loaded page sort packages: ${pageSortPackages.loaded.map(formatChallengeNameVersion).join(", ")}`);
                const pkcOptionsWithPackages = {
                    ...mergedPkcOptions,
                    challenges: { ...mergedPkcOptions.challenges, ...challengePackages.factories },
                    pageSorts: { ...mergedPkcOptions.pageSorts, ...pageSortPackages.factories }
                };

                daemonServer = await startDaemonServer(pkcRpcUrl, ipfsGatewayEndpoint, pkcOptionsWithPackages, {
                    allowPrivateKeyExport: flags.allowPrivateKeyExport,
                    requireAuthKey: flags.requireAuthKey
                });

                startedOwnRpc = true;
                const whoNeedsTheKey = flags.requireAuthKey ? "every connection requires" : "remote connections require";
                console.log(`pkc rpc: listening on ${printableRpcUrl(pkcRpcUrl)}${flags.requireAuthKey ? "" : " (local connections only)"}`);
                console.log(`pkc rpc: ${whoNeedsTheKey} the auth key in ${path.join(mergedPkcOptions.dataPath!, "auth-key")}`);

                console.log(`Bitsocial data path: ${path.resolve(mergedPkcOptions.dataPath!)}`);
                console.log(`Communities in data path: `, daemonServer.listedSub);

                if (isLoopbackHostname(pkcRpcUrl.hostname))
                    console.log(
                        `Only this machine can connect. To accept connections from other machines, restart with --pkcRpcUrl ws://0.0.0.0:${pkcRpcUrl.port}`
                    );

                const hosts = webuiHosts({ rpcHostname: pkcRpcUrl.hostname, lanAddress: getLanIpV4Address() });
                const rpcPort = pkcRpcUrl.port;
                for (const webui of daemonServer.webuis) {
                    const label = webuiLabel(webui.name);
                    for (const host of hosts)
                        console.log(`WebUI (${label}): http://${host}:${rpcPort}/<auth-key>/${webui.name} (read auth-key from the data directory)`);
                }
            };

            let keepKuboUpInterval: NodeJS.Timeout | undefined;
            let reachabilityRuntime: import("../../reachability/runtime.js").ReachabilityRuntime | undefined;
            let stopRepoGcScheduler: (() => void) | undefined;
            const { asyncExitHook } = await import("exit-hook");
            const killKuboProcessGroup = (pid: number, signal: NodeJS.Signals) => {
                // Kill the entire process group (negative PID) on non-Windows.
                // Kubo is spawned with detached: true, so it has its own process group.
                if (process.platform !== "win32") {
                    try {
                        process.kill(-pid, signal);
                    } catch {
                        /* best effort */
                    }
                }
                try {
                    process.kill(pid, signal);
                } catch {
                    /* best effort */
                }
            };

            const killKuboProcess = async () => {
                // Test hook (issue #70): hold off the kubo teardown for a fixed delay so a test can
                // deterministically reproduce the window where the daemon's RPC port is already free
                // (daemonServer.destroy() runs in parallel) but kubo is still alive and bound. This is
                // exactly the window `update install` must not restart into — see
                // test/cli/update-install-restart-race.test.ts. The daemon process stays alive for the
                // duration because the exit hook awaits killKuboProcess() before exiting.
                const kuboShutdownDelayRaw = process.env["PKC_CLI_TEST_KUBO_SHUTDOWN_DELAY_MS"];
                const kuboShutdownDelay = kuboShutdownDelayRaw ? Number(kuboShutdownDelayRaw) : 0;
                if (Number.isFinite(kuboShutdownDelay) && kuboShutdownDelay > 0)
                    await new Promise((resolve) => setTimeout(resolve, kuboShutdownDelay));
                // Wait (bounded) for any in-flight start attempt so we kill the kubo it may still
                // spawn. Both promises settle on all failure paths (issue #70), but a spawned kubo
                // that wedges before "Daemon is ready" without exiting keeps them pending — the
                // bound ensures shutdown still reaches the SIGINT/SIGKILL flow below, which kills
                // it via kuboProcess (set in onSpawn) or the liveKuboPids sweep (PR #71 review).
                const inFlightStarts = [keepKuboUpInFlight, pendingKuboStart]
                    .filter((promise) => promise !== undefined)
                    .map((promise) => promise.catch(() => {}));
                if (inFlightStarts.length > 0)
                    await Promise.race([
                        Promise.all(inFlightStarts),
                        new Promise<void>((resolve) => setTimeout(resolve, 15_000).unref())
                    ]);
                if (kuboProcess?.pid && !kuboProcess.killed) {
                    const pid = kuboProcess.pid;
                    log("Attempting to kill kubo process with pid", pid);
                    try {
                        killKuboProcessGroup(pid, "SIGINT");
                        const exited = await new Promise<boolean>((resolve) => {
                            const timeout = setTimeout(() => resolve(false), 5000);
                            kuboProcess?.once("exit", () => {
                                clearTimeout(timeout);
                                resolve(true);
                            });
                        });
                        if (!exited) {
                            log("Kubo process did not exit after SIGINT, escalating to SIGKILL");
                            killKuboProcessGroup(pid, "SIGKILL");
                        }
                        log("Kubo process killed with pid", pid);
                    } catch (e) {
                        if (e instanceof Error && "code" in e && (e as NodeJS.ErrnoException).code === "ESRCH")
                            log("Kubo process already killed");
                        else log.error("Error killing kubo process", e);
                    } finally {
                        kuboProcess?.removeAllListeners();
                        kuboProcess = undefined;
                    }
                }
                // Defense in depth: SIGKILL any spawned kubo that slipped out of kuboProcess
                // tracking (e.g. via a state race) so nothing outlives the daemon (issue #70)
                for (const pid of liveKuboPids) killKuboProcessGroup(pid, "SIGKILL");
                liveKuboPids.clear();
            };

            const shutdownDaemon = async () => {
                if (keepKuboUpInterval) clearInterval(keepKuboUpInterval);
                stopRepoGcScheduler?.();
                if (mainProcessExited) return; // we already exited
                console.log(
                    "\nShutting down Bitsocial daemon, it may take a few seconds to shut down all communities and the IPFS node..."
                );
                log("Received signal to exit, shutting down both kubo and pkc rpc. Please wait, it may take a few seconds");

                mainProcessExited = true;

                // Remove daemon state file so update install knows we're gone
                await deleteDaemonState(process.pid).catch(() => {});

                // Start killing Kubo immediately, in parallel with daemon server destroy.
                // This way Kubo receives SIGINT right away, even if daemonServer.destroy() hangs.
                const kuboKillPromise = killKuboProcess();
                const reachabilityStopPromise = reachabilityRuntime?.stop().catch((error) => log.error("Error stopping reachability", error));

                if (daemonServer)
                    try {
                        await daemonServer.destroy();
                        log("Daemon server shut down");
                    } catch (e) {
                        log.error("Error shutting down daemon server", e);
                    }

                await kuboKillPromise;
                await reachabilityStopPromise;
            };
            // Run kubo/daemon cleanup on SIGINT/SIGTERM/beforeExit. Capture the unsubscribe handle
            // and the shutdown fn so the startup-failure catch (and the force-quit guard below) can
            // run cleanup themselves and drop this hook: oclif calls process.exit() as it unwinds a
            // thrown startup error, and process.exit() runs only synchronous exit hooks — exit-hook
            // would skip this async one (printing its "SYNCHRONOUS TERMINATION NOTICE") and orphan a
            // kubo we already spawned. (issue #98)
            removeAsyncExitHook = asyncExitHook(
                shutdownDaemon,
                { wait: DAEMON_SHUTDOWN_TIMEOUT_MS } // could take two minutes to shut down
            );
            runDaemonShutdown = shutdownDaemon;

            // Emergency cleanup: if the process force-exits (e.g. double Ctrl+C),
            // synchronously SIGKILL every live kubo's process group. This is a no-op if
            // killKuboProcess() already ran (it clears kuboProcess and liveKuboPids).
            process.on("exit", () => {
                reachabilityRuntime?.killCaddySync();
                if (kuboProcess?.pid) {
                    killKuboProcessGroup(kuboProcess.pid, "SIGKILL");
                }
                for (const pid of liveKuboPids) killKuboProcessGroup(pid, "SIGKILL");
            });

            // Persistent signal guard (issue #70): exit-hook registers its SIGINT/SIGTERM handlers
            // with process.once, so its listener vanishes from the listener list the moment a
            // signal is dispatched. signal-exit (loaded by ink's restore-cursor and other
            // dependencies) re-raises the signal when every remaining listener is its own — which
            // would kill the process while the async exit hook above is still shutting kubo down.
            // A persistent non-signal-exit listener keeps that heuristic from ever firing.
            // A repeated signal force-quits immediately (impatient Ctrl+C): process.exit triggers
            // the emergency "exit" handler above, which SIGKILLs every live kubo.
            let terminationSignalCount = 0;
            for (const signal of ["SIGINT", "SIGTERM"] as const) {
                process.on(signal, () => {
                    terminationSignalCount++;
                    if (terminationSignalCount >= 2) {
                        log(`Received ${signal} again during shutdown, force-quitting`);
                        // Deliberate immediate exit: the first signal's async shutdown is still
                        // running but the user wants out now. Drop the async exit hook first so the
                        // imminent process.exit() doesn't trip exit-hook's "SYNCHRONOUS TERMINATION
                        // NOTICE"; kubo is still SIGKILLed by the emergency "exit" handler. (issue #98)
                        removeAsyncExitHook?.();
                        process.exit(signal === "SIGINT" ? 130 : 143);
                    }
                });
            }

            // Test hook (issue #70): simulates a dependency registering a signal-exit handler
            // AFTER the asyncExitHook above — what the signal-exit copies under
            // ink/restore-cursor do at module load. signal-exit
            // re-raises the signal when every remaining listener belongs to the signal-exit
            // family (`if (listeners.length === count) { ... process.kill(process.pid, s) }`),
            // which kills the daemon while the async exit hook is still cleaning up kubo —
            // exit-hook registers with process.once, so its listener is already gone by then.
            if (process.env["PKC_CLI_TEST_SIMULATE_LATE_SIGNAL_EXIT"]) {
                for (const signal of ["SIGINT", "SIGTERM"] as const) {
                    // Real signal-exit copies only count each other as "family" (via a shared
                    // global marker); any other listener makes them defer. Identify family by
                    // source: signal-exit's dispatcher carries the "an exit is coming" comment.
                    const isSignalExitFamily = (listener: NodeJS.SignalsListener) =>
                        String(listener).includes("an exit is coming");
                    const reRaiser = () => {
                        const onlyFamilyLeft = process
                            .listeners(signal)
                            .every((listener) => listener === reRaiser || isSignalExitFamily(listener));
                        if (onlyFamilyLeft) {
                            process.removeListener(signal, reRaiser);
                            process.kill(process.pid, signal);
                        }
                    };
                    process.on(signal, reRaiser);
                }
            }

            // RPC port was already verified free above (fail-fast); only the kuboRpcClientsOptions branch skips local kubo.
            if (!pkcOptionsFromFlag?.kuboRpcClientsOptions) await keepKuboUp();
            await createOrConnectRpc();

            // Runs against whichever kubo the daemon ends up talking to, including one started by
            // another program (--pkcOptions.kuboRpcClientsOptions). pkc-js also GCs, but only from
            // a started local community's IPNS sync — a daemon that is up with no community
            // started would otherwise never reclaim anything (issue #119).
            if (flags.enableIpfsGc)
                stopRepoGcScheduler = startRepoGcScheduler({
                    kuboApiUrl: kuboRpcEndpoint,
                    intervalMs: flags.ipfsGcIntervalMinutes * 60 * 1000,
                    log: PKCLogger({ namespace: "bitsocial-cli:ipfs:repoGc" })
                });

            keepKuboUpInterval = setInterval(async () => {
                if (mainProcessExited) return;
                await runKeepKuboUpTick({
                    pkcRpcUrl,
                    tcpPortUsedCheck: (port, host) => tcpPortUsed.check(port, host),
                    pkcOptionsFromFlag,
                    hasKuboProcess: !!kuboProcess,
                    hasPendingKuboStart: !!pendingKuboStart,
                    keepKuboUp,
                    createOrConnectRpc,
                    onError: (msg) => log.trace(msg)
                });
            }, 5000);

            // Only for a kubo this daemon runs. Failing here must never take the node down: browsers
            // being unable to dial it is a far smaller problem than it being offline. Last, because the
            // first start can spend minutes downloading Caddy, and kubo's watchdog must not wait for that.
            if (!pkcOptionsFromFlag?.kuboRpcClientsOptions) {
                try {
                    const { ReachabilityRuntime } = await import("../../reachability/runtime.js");
                    const reachabilityLog = PKCLogger({ namespace: "bitsocial-cli:reachability" });
                    reachabilityRuntime = new ReachabilityRuntime({
                        dataPath: mergedPkcOptions.dataPath!,
                        kuboRepoPath: resolveKuboRepoPath(mergedPkcOptions.dataPath!),
                        kuboRpcUrl: kuboRpcEndpoint,
                        wssCheckIntervalMs: flags.wssCheckIntervalMinutes * 60 * 1000,
                        log: (message) => {
                            console.log(message);
                            reachabilityLog(message);
                        },
                        // Routine check results: every one goes to the log file, and only problems to the terminal.
                        record: (message) => reachabilityLog(message),
                        // stdout, because stderr goes only to the log file and operators need to see these.
                        warn: (message) => {
                            console.log(`Warning: ${message}`);
                            reachabilityLog.error(message);
                        }
                    });
                    await reachabilityRuntime.start();
                } catch (error) {
                    log.error("Reachability failed to start", error);
                    console.log(`Warning: reachability failed to start: ${error instanceof Error ? error.message : String(error)}`);
                }
            }
        } catch (err) {
            const errorMsg = err instanceof Error ? err.message : String(err);
            stdoutWrite(`\nDaemon failed to start: ${errorMsg}\n\n`);

            // Show the last 10 entries for context, from the root's buffer: the file's stream may not have flushed them yet
            try {
                const { entries } = getCliLoggerRoot().getLogs({ order: "desc", limit: 10 });
                const lastLines = entries
                    .reverse()
                    .map((entry) => renderLogEntry({ time: entry.time, level: entry.level, namespace: entry.namespace, stream: streamOfNamespace(entry.namespace), entry }))
                    .join("\n");
                if (lastLines) stdoutWrite(`Last log lines:\n${lastLines}\n\n`);
            } catch {
                /* nothing logged yet */
            }

            stdoutWrite(`Full log: ${fileLogger.currentPath}\n`);
            stdoutWrite(`Or run: bitsocial logs\n`);

            // oclif's error handler calls process.exit() as it unwinds this throw, which runs only
            // synchronous exit hooks — exit-hook would skip the async kubo/daemon cleanup (printing
            // "SYNCHRONOUS TERMINATION NOTICE") and orphan a kubo we may have already spawned, and
            // leave this daemon's state file behind. Run that cleanup now and drop the now-redundant
            // hook so the process exits clean. No-ops if we failed before the hook was registered.
            // Cap the wait with the same DAEMON_SHUTDOWN_TIMEOUT_MS the signal path gets (via the
            // exit-hook `wait` option) so a hung daemonServer.destroy() can't swallow the original
            // startup error forever; the unref'd timer never keeps the loop alive. (issue #98)
            if (runDaemonShutdown)
                await Promise.race([
                    runDaemonShutdown().catch(() => {}),
                    new Promise<void>((resolve) => setTimeout(resolve, DAEMON_SHUTDOWN_TIMEOUT_MS).unref())
                ]);
            removeAsyncExitHook?.();

            throw err;
        }
    }
}
