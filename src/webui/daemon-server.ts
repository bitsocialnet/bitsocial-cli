import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
import fs from "fs/promises";
import http from "http";
import { PKCLogger } from "../util.js";
import { isLoopbackHostname, isReachableOnLocalhost, listenOnRpcHostname } from "./listen.js";
import { randomBytes } from "crypto";
import express from "express";
import { reloadChallengesIntoPKC, CHALLENGE_PACKAGE_KIND } from "../challenge-packages/challenge-utils.js";
import { reloadPageSortsIntoPKC, PAGE_SORT_PACKAGE_KIND } from "../page-sort-packages/page-sort-utils.js";
import {
    builtInNamesOf,
    formatPackageNameVersion,
    type InstalledPackage,
    type PackageKind,
    type PKCWithRegistries
} from "../common-utils/package-registry.js";
import { whyWebuiDirDoesNotMatchPins, type WebuiPin } from "./release-manifest.js";
import { loggableNameResolvers } from "../common-utils/resolvers.js";

const webuiDescriptions: Record<string, string> = {
    seedit: "Similar to old reddit UI",
    "5chan": "Imageboard-style UI",
    bitbones: "Developer UI showing the raw protocol data"
};

/** The label of a web UI in the daemon's startup URL lines, e.g. `5chan - Imageboard-style UI`. */
export function webuiLabel(webuiName: string): string {
    const description = webuiDescriptions[webuiName];
    return description ? `${webuiName} - ${description}` : webuiName;
}

const rootHashRedirectScriptPattern =
    /<script\b[^>]*>(?:(?!<\/script>)[\s\S])*?window\.location\.replace\(["']\/#["']\s*\+\s*window\.location\.pathname\s*\+\s*window\.location\.search\);(?:(?!<\/script>)[\s\S])*?<\/script>/;

// A web UI may spell its doctype in any case (`<!doctype html>` is what Vite scaffolds), so match it
// case-insensitively. Otherwise the original doctype would stay in the page after the injected script.
const doctypePattern = /<!doctype html>/i;

export async function _generateModifiedIndexHtmlWithRpcSettings(webuiPath: string, webuiName: string, ipfsGatewayPort: number) {
    const indexHtmlString = (await fs.readFile(path.join(webuiPath, "index_backup_no_rpc.html")))
        .toString()
        .replace(rootHashRedirectScriptPattern, "");
    // Everything before the web UI's name is the auth key, which may contain that name itself
    const defaultRpcOptionString = `[window.location.origin.replace("https://", "wss://").replace("http://", "ws://") + window.location.pathname.slice(0, window.location.pathname.toLowerCase().lastIndexOf('/' + '${webuiName.toLowerCase()}'))]`;
    // Ipfs media only locally because ipfs gateway doesn't allow remote connections
    const defaultIpfsMedia = `if (window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1" || window.location.hostname === "0.0.0.0")window.defaultMediaIpfsGatewayUrl = 'http://' + window.location.hostname + ':' + ${ipfsGatewayPort}`;
    const defaultOptionsString = `<script>window.defaultPkcOptions = {pkcRpcClientsOptions: ${defaultRpcOptionString}};${defaultIpfsMedia};</script>`;

    const modifiedIndexHtmlContent = "<!DOCTYPE html>" + defaultOptionsString + indexHtmlString.replace(doctypePattern, "");

    return modifiedIndexHtmlContent;
}

// Same loopback hostnames pkc-js's RPC server trusts as a page Origin without the auth key
function _isLoopbackHostHeader(host: string | undefined): boolean {
    if (!host) return false;
    try {
        return isLoopbackHostname(new URL(`http://${host}`).hostname);
    } catch {
        return false;
    }
}

/** The hosts to print web UI URLs for: only the ones a daemon listening on `rpcHostname` answers on */
export function webuiHosts({ rpcHostname, lanAddress }: { rpcHostname: string; lanAddress: string | undefined }): string[] {
    if (!isReachableOnLocalhost(rpcHostname)) return [rpcHostname];
    if (isLoopbackHostname(rpcHostname) || !lanAddress) return ["localhost"];
    return ["localhost", lanAddress];
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

/**
 * The route for `/<authKey><suffix>`, matching the key literally. As a string path Express would compile the
 * key with path-to-regexp: `a:b` registered `:b` as a parameter (a wildcard matching without the key) and
 * `foo(:x)` threw. Case-insensitive and with an optional trailing slash, like Express's string routes.
 * With `prefix`, it also matches the route's subpaths (for `app.use`, which strips the matched part).
 */
export function authKeyRoute(authKey: string, suffix: string, { prefix = false }: { prefix?: boolean } = {}): RegExp {
    const route = `^/${escapeRegExp(authKey)}${escapeRegExp(suffix)}`;
    return new RegExp(prefix ? `${route}(?=/|$)` : `${route}/?$`, "i");
}

// The key is the path of the RPC URL, and a URL changes some characters: "a b" is sent as "/a%20b". pkc-js refuses such
// a key with requireAuthKey as well, but cannot say where it came from. The CLI drops a "/" at the end of the URL.
function _assertAuthKeyWorksInRpcUrl(authKey: string, source: string) {
    if (authKey && new URL(`ws://localhost/${authKey}`).pathname === `/${authKey}` && !authKey.endsWith("/")) return;
    throw new Error(
        `The auth key in ${source} cannot be used with --requireAuthKey: clients could not connect, because a URL does not keep it as it is. ` +
            "Use one or more letters, digits, - and _"
    );
}

async function _generateRpcAuthKeyIfNotExisting(pkcDataPath: string, requireAuthKey: boolean) {
    const pkcRpcAuthKeyPath = path.join(pkcDataPath, "auth-key");
    // Whoever reads this file controls the daemon from any machine that reaches its port, so keep other users out.
    // `mode` only applies to a file that writeFile creates, so an existing one is tightened first.
    const mode = 0o600;
    await fs.chmod(pkcRpcAuthKeyPath, mode).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") console.error(`Could not make ${pkcRpcAuthKeyPath} readable by its owner only: ${error.message}`);
    });
    const envAuthKey = process.env["PKC_RPC_AUTH_KEY"];
    let pkcRpcAuthKey: string;
    if (envAuthKey) {
        pkcRpcAuthKey = envAuthKey;
        // Before it replaces the saved key, which may be a working one
        if (requireAuthKey) _assertAuthKeyWorksInRpcUrl(pkcRpcAuthKey, "PKC_RPC_AUTH_KEY");
        await fs.writeFile(pkcRpcAuthKeyPath, pkcRpcAuthKey, { mode });
    } else {
        try {
            pkcRpcAuthKey = await fs.readFile(pkcRpcAuthKeyPath, "utf-8");
        } catch (e) {
            pkcRpcAuthKey = randomBytes(32).toString("base64").replace(/[/+=]/g, "").substring(0, 40);
            await fs.writeFile(pkcRpcAuthKeyPath, pkcRpcAuthKey, { flag: "wx", mode });
        }
        if (requireAuthKey) _assertAuthKeyWorksInRpcUrl(pkcRpcAuthKey, pkcRpcAuthKeyPath);
    }
    return pkcRpcAuthKey;
}

// The daemon server will host both RPC and webui on the same port
export async function startDaemonServer(
    rpcUrl: URL,
    ipfsGatewayUrl: URL,
    pkcOptions: any,
    rpcServerOptions?: { allowPrivateKeyExport?: boolean; requireAuthKey?: boolean },
    /** Where the web UIs are and which versions package.json pins. Defaults to this install's; tests override it. */
    webuiSource?: { webuisDir: string; pins: WebuiPin[] }
) {
    // Start pkc-js RPC
    const log = PKCLogger({ namespace: "bitsocial-cli:daemon:startDaemonServer" });
    const webuiExpressApp = express();
    // GET /exports/<exportId> is streamed by pkc-js's own request listener, attached to this same
    // http.Server inside PKCWsServer. Express must stay silent for those paths — its catch-all 404
    // races the async pkc-js handler and clobbers the download (the CLI's `community export` would
    // see HTTP 404). Other /exports/ paths fall through to express's 404 because pkc-js ignores
    // them on a caller-supplied server and the request would otherwise hang unanswered.
    // NOT mounted at "/exports": a mounted middleware strips the mount prefix from the shared
    // req.url while the request is held, so pkc-js's listener would no longer recognize it.
    webuiExpressApp.use((req, res, next) => {
        const isExportDownload = /^\/exports\/[0-9a-fA-F-]{36}$/.test(req.path);
        if (!isExportDownload) return next();
        // intentionally neither responds nor calls next(): pkc-js's listener owns this request
    });
    // Wait for bind to actually complete before returning. Calling express.listen() without
    // awaiting 'listening' lets startup proceed before the port is accepting connections,
    // and without an 'error' handler a bind failure becomes an uncaughtException that kills
    // the daemon *after* it has already logged "Communities in data path" — see issue #42.
    const httpServer = http.createServer(webuiExpressApp);
    const listener = await listenOnRpcHostname({ httpServer, hostname: rpcUrl.hostname, port: Number(rpcUrl.port) });
    log("HTTP server is running on", rpcUrl.host);
    const requireAuthKey = rpcServerOptions?.requireAuthKey;
    let rpcAuthKey: string;
    try {
        rpcAuthKey = await _generateRpcAuthKeyIfNotExisting(pkcOptions.dataPath!, requireAuthKey ?? false);
    } catch (error) {
        listener.close();
        throw error;
    }
    const PKCRpc = await import("@pkcprotocol/pkc-js/rpc");

    // Will add ability to edit later, but it's hard coded for now

    log("Will be passing pkc options to RPC server", { ...pkcOptions, nameResolvers: loggableNameResolvers(pkcOptions.nameResolvers) });

    const rpcServer = await PKCRpc.default.PKCWsServer({
        server: httpServer,
        pkcOptions: pkcOptions,
        authKey: rpcAuthKey,
        allowPrivateKeyExport: rpcServerOptions?.allowPrivateKeyExport,
        requireAuthKey
    });

    const packageRoot = path.join(__dirname, "..", "..");
    const webuisDir = webuiSource?.webuisDir ?? path.join(packageRoot, "dist", "webuis");
    const webuiPins: WebuiPin[] =
        webuiSource?.pins ?? JSON.parse(await fs.readFile(path.join(packageRoot, "package.json"), "utf-8")).webuis ?? [];

    const webUiNames = (await fs.readdir(webuisDir, { withFileTypes: true })).filter((file) => file.isDirectory()).map((file) => file.name);

    const webuis: { name: string; endpointLocal: string; endpointRemote: string }[] = [];
    log("Discovered webuis", webUiNames);
    for (const webuiNameWithVersion of webUiNames) {
        const webuiDirPath = path.join(webuisDir, webuiNameWithVersion);
        // A web UI of another version than the pinned one may use other schemas than this bitsocial-cli,
        // so it is not served. The daemon keeps running: its communities do not depend on a web UI.
        const mismatch = await whyWebuiDirDoesNotMatchPins(webuiDirPath, webuiPins);
        if (mismatch) {
            console.error(`Not serving the web UI in ${webuiDirPath}: ${mismatch}. Run \`bitsocial update install --force\` to reinstall the web UIs.`);
            continue;
        }
        const webuiName = webuiNameWithVersion.split("-")[0]; // should be "seedit", "5chan"

        const modifiedIndexHtmlString = await _generateModifiedIndexHtmlWithRpcSettings(
            webuiDirPath,
            webuiName,
            Number(ipfsGatewayUrl.port)
        );

        const endpointLocal = `/${webuiName}`;
        if (!requireAuthKey) webuiExpressApp.use(endpointLocal, express.static(webuiDirPath, { index: false }));
        webuiExpressApp.get(endpointLocal, (req, res, next) => {
            if (requireAuthKey) return next(); // refused below
            const isLocal = req.socket.localAddress && req.socket.localAddress === req.socket.remoteAddress;
            log(
                "Received local connection request for webui",
                endpointLocal,
                "with socket.localAddress",
                req.socket.localAddress,
                "and socket.remoteAddress",
                req.socket.remoteAddress
            );
            if (!isLocal) res.status(403).send("This endpoint does not exist for remote connections");
            else if (!_isLoopbackHostHeader(req.headers.host) && !isReachableOnLocalhost(rpcUrl.hostname)) {
                res.status(403).send("Open this web UI with the auth key from the daemon data directory's auth-key file");
            } else if (!_isLoopbackHostHeader(req.headers.host)) {
                // This page connects to RPC without the auth key, and pkc-js only allows that from a
                // loopback Origin. Opened as http://<LAN IP or hostname>:port/<webui>, it could not connect.
                res.redirect(`http://localhost:${req.socket.localPort}/${webuiName}`);
            } else {
                res.set("Cache-Control", "no-store, no-cache, must-revalidate, private");
                res.set("Expires", "-1");
                res.set("Pragma", "no-cache");
                res.type("html").send(modifiedIndexHtmlString);
            }
        });

        const endpointRemote = `/${rpcAuthKey}/${webuiName}`;
        webuiExpressApp.use(authKeyRoute(rpcAuthKey, `/${webuiName}`, { prefix: true }), express.static(webuiDirPath, { index: false }));
        webuiExpressApp.get(authKeyRoute(rpcAuthKey, `/${webuiName}`), (req, res, next) => {
            const isLocal = req.socket.localAddress && req.socket.localAddress === req.socket.remoteAddress;
            log(
                "Received remote connection request for webui",
                endpointLocal,
                "with socket.localAddress",
                req.socket.localAddress,
                "and socket.remoteAddress",
                req.socket.remoteAddress
            );

            if (!requireAuthKey && isLocal && isReachableOnLocalhost(rpcUrl.hostname)) {
                res.redirect(`http://localhost:${rpcUrl.port}/${webuiName}`);
            } else {
                res.set("Cache-Control", "public, max-age=600"); // 600 seconds = 10 minutes
                res.type("html").send(modifiedIndexHtmlString);
            }
        });

        webuis.push({ name: webuiName, endpointLocal, endpointRemote });
    }

    // Package reload endpoints: `challenge install/remove` and `page-sort install/remove` POST here so a running
    // daemon picks the change up without a restart
    const registerPackageReloadEndpoints = (
        kind: PackageKind,
        reload: (pkc: PKCWithRegistries, dataPath?: string) => Promise<InstalledPackage[]>,
        responseKey: string
    ) => {
        const handleReload = async (_req: express.Request, res: express.Response) => {
            try {
                // On the PKC the server runs now: a setSettings replaces it, and hands the new one what was registered.
                // pkc-js emits which names changed. Its started communities that name one follow it, and the RPC
                // server tells its settings subscribers, so nothing is restarted and nobody is notified from here
                // (pkc-js#775; issue #171: looping over the server's private handlers restarted every community).
                const pkc = rpcServer.pkc as unknown as PKCWithRegistries;
                const loaded = await reload(pkc, pkcOptions.dataPath);
                // builtIn: the names pkc-js serves itself after the reload, for `challenge remove` to say what a
                // removed name falls back to
                res.json({ ok: true, [responseKey]: loaded.map(formatPackageNameVersion), builtIn: builtInNamesOf(kind, pkc) });
            } catch (err) {
                log.error(`Failed to reload ${kind.label} packages`, err);
                res.status(500).json({ ok: false, error: String(err) });
            }
        };

        // Local-only endpoint (same isLocal check as webui routes)
        webuiExpressApp.post(`/api/${kind.subdir}/reload`, (req, res) => {
            if (requireAuthKey) {
                res.status(403).json({ ok: false, error: "the daemon requires the auth key, also from this machine" });
                return;
            }
            const isLocal = req.socket.localAddress && req.socket.localAddress === req.socket.remoteAddress;
            if (!isLocal) {
                res.status(403).send("This endpoint does not exist for remote connections");
                return;
            }
            handleReload(req, res);
        });

        // Remote endpoint with auth key
        webuiExpressApp.post(authKeyRoute(rpcAuthKey, `/api/${kind.subdir}/reload`), (req, res) => {
            handleReload(req, res);
        });
    };

    registerPackageReloadEndpoints(CHALLENGE_PACKAGE_KIND, reloadChallengesIntoPKC, "challenges");
    registerPackageReloadEndpoints(PAGE_SORT_PACKAGE_KIND, reloadPageSortsIntoPKC, "pageSorts");

    // A keyless page connects to RPC without the key, which pkc-js refuses with requireAuthKey, and giving it the key would
    // give it to whoever can open the page. Registered last, so a key that starts with a web UI's name keeps its routes
    if (requireAuthKey)
        for (const { endpointLocal } of webuis)
            webuiExpressApp.use(endpointLocal, (_req, res) => {
                res.status(403).send("Open this web UI with the auth key from the daemon data directory's auth-key file");
            });

    let daemonServerDestroyed = false;

    const cleanupDaemonServer = async () => {
        if (daemonServerDestroyed) return;
        await rpcServer.destroy();
        listener.close();
        daemonServerDestroyed = true;
    };

    const listedSub = rpcServer.pkc.communities.map((community) => community.address);
    return { rpcAuthKey, listedSub, webuis, destroy: cleanupDaemonServer };
}
