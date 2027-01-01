import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "fs/promises";
import http from "http";
import path from "path";
import net from "net";
import { directory as randomDirectory } from "tempy";
import { startDaemonServer, _generateModifiedIndexHtmlWithRpcSettings, webuiLabel, authKeyRoute } from "../../dist/webui/daemon-server.js";
import packageJson from "../../package.json" with { type: "json" };

// The PKC of the fake RPC server: its communities, and the registries of a pkc-js PKC instance, which the reload
// endpoints register packages on (pkc-js#775)
const fakePkc = () => ({
    communities: [],
    settings: { challenges: { question: { source: "built-in" } }, pageSorts: { hot: { source: "built-in" } } },
    registerChallenges: vi.fn(),
    unregisterChallenges: vi.fn(),
    registerPageSorts: vi.fn(),
    unregisterPageSorts: vi.fn()
});

// Intercept the PKCWsServer constructor so the plumbing tests below can assert the exact
// options startDaemonServer passes to it, without booting a real pkc instance.
// The bind-contract test is unaffected: it rejects before the RPC server is created.
const { pkcWsServerFake } = vi.hoisted(() => ({ pkcWsServerFake: vi.fn() }));
vi.mock("@pkcprotocol/pkc-js/rpc", () => ({ default: { PKCWsServer: pkcWsServerFake } }));

// Regression test for issue #42:
// startDaemonServer used to call webuiExpressApp.listen(port) fire-and-forget — no
// await on 'listening', no 'error' handler. If bind failed, the promise still resolved
// and the bind error showed up later as an uncaughtException, crashing the daemon
// AFTER the test helper had already accepted "Communities in data path" as readiness.
// The contract we want: if the port can't be bound, startDaemonServer must reject.
describe("startDaemonServer bind contract", () => {
    it("rejects when the RPC port is already taken (regression for issue #42)", async () => {
        // The blocker must bind the same address as the daemon: on macOS and Windows a
        // wildcard bind does not conflict with one on 127.0.0.1.
        const blocker = net.createServer();
        const port = await new Promise<number>((resolve, reject) => {
            blocker.once("listening", () => {
                const addr = blocker.address();
                if (addr && typeof addr === "object") resolve(addr.port);
                else reject(new Error(`unexpected address ${JSON.stringify(addr)}`));
            });
            blocker.once("error", reject);
            blocker.listen(0, "127.0.0.1");
        });

        // Swallow any stray uncaughtException emitted by an unguarded server.listen()
        // so the test process survives long enough to assert the actual behavior.
        const stray: Error[] = [];
        const uncaughtHandler = (err: Error) => stray.push(err);
        process.on("uncaughtException", uncaughtHandler);

        try {
            await expect(
                startDaemonServer(
                    new URL(`ws://127.0.0.1:${port}`),
                    new URL("http://127.0.0.1:6754"),
                    { dataPath: randomDirectory() }
                )
            ).rejects.toThrow(/EADDRINUSE|address already in use/i);
            // And no stray uncaughtException either — the bind error must come back
            // through the promise, not the process.
            expect(stray).toEqual([]);
        } finally {
            process.off("uncaughtException", uncaughtHandler);
            await new Promise<void>((resolve) => blocker.close(() => resolve()));
        }
    });
});

// Regression coverage for the `daemon --allowPrivateKeyExport` plumbing added with
// `community export` (PR #65): the flag must reach the pkc-js RPC server verbatim,
// otherwise --no-allowPrivateKeyExport silently stops protecting the private key.
describe("startDaemonServer → PKCWsServer plumbing", () => {
    beforeEach(() => {
        pkcWsServerFake.mockReset();
        pkcWsServerFake.mockResolvedValue({
            pkc: fakePkc(),
            destroy: vi.fn(async () => {})
        });
    });

    const startOnRandomPort = (rpcServerOptions?: { allowPrivateKeyExport?: boolean }) =>
        startDaemonServer(
            new URL("ws://127.0.0.1:0"), // port 0 → ephemeral port, no collisions
            new URL("http://127.0.0.1:6754"),
            { dataPath: randomDirectory() },
            rpcServerOptions
        );

    it("passes allowPrivateKeyExport: false through to PKCWsServer", async () => {
        const daemonServer = await startOnRandomPort({ allowPrivateKeyExport: false });
        try {
            expect(pkcWsServerFake).toHaveBeenCalledTimes(1);
            expect(pkcWsServerFake.mock.calls[0][0].allowPrivateKeyExport).toBe(false);
        } finally {
            await daemonServer.destroy();
        }
    });

    it("passes allowPrivateKeyExport: true through to PKCWsServer", async () => {
        const daemonServer = await startOnRandomPort({ allowPrivateKeyExport: true });
        try {
            expect(pkcWsServerFake).toHaveBeenCalledTimes(1);
            expect(pkcWsServerFake.mock.calls[0][0].allowPrivateKeyExport).toBe(true);
        } finally {
            await daemonServer.destroy();
        }
    });

    it("leaves allowPrivateKeyExport undefined (pkc-js default) when no rpcServerOptions are given", async () => {
        const daemonServer = await startOnRandomPort();
        try {
            expect(pkcWsServerFake).toHaveBeenCalledTimes(1);
            expect(pkcWsServerFake.mock.calls[0][0].allowPrivateKeyExport).toBeUndefined();
        } finally {
            await daemonServer.destroy();
        }
    });

    it("does not 404 GET /exports/<exportId> — the PKCWsServer request listener owns it", async () => {
        // Regression: express's catch-all 404 raced pkc-js's async /exports handler on the shared
        // http.Server and clobbered the download — a live `community export` failed with HTTP 404
        // even though the export itself succeeded on the daemon.
        const exportId = "11111111-2222-3333-4444-555555555555";
        let boundPort: number | undefined;
        pkcWsServerFake.mockImplementation(async (options: { server: import("http").Server }) => {
            boundPort = (options.server.address() as import("net").AddressInfo).port;
            // Mimic pkc-js: attach a request listener that streams export downloads and stays
            // silent for every other path on a caller-supplied server. The delay mirrors the
            // async fs work the real handler does before writing headers — that latency is what
            // loses the race against express's synchronous catch-all 404.
            options.server.on("request", (req, res) => {
                if (req.url === `/exports/${exportId}` && req.method === "GET") {
                    setTimeout(() => {
                        if (res.writableEnded) return; // someone else (express's 404) already answered
                        res.statusCode = 200;
                        res.end("fake snapshot");
                    }, 20);
                }
            });
            return { pkc: fakePkc(), destroy: vi.fn(async () => {}) };
        });

        const daemonServer = await startOnRandomPort();
        try {
            // The export download must reach pkc-js's listener, not express's 404
            const download = await fetch(`http://127.0.0.1:${boundPort}/exports/${exportId}`);
            expect(download.status).toBe(200);
            expect(await download.text()).toBe("fake snapshot");

            // Paths under /exports/ that pkc-js ignores must still get express's 404
            // instead of hanging with no response
            const nonDownload = await fetch(`http://127.0.0.1:${boundPort}/exports/not-a-uuid`, {
                signal: AbortSignal.timeout(5000)
            });
            expect(nonDownload.status).toBe(404);
        } finally {
            await daemonServer.destroy();
        }
    });
});

// pkc-js 0.0.136 rejects RPC connections from a page whose Origin is not a loopback host unless the
// URL carries the auth key. The local /<webui> route serves its page without the key whenever the
// socket is local, so a browser on the daemon host that opened http://<LAN IP>:9138/seedit got a
// page whose RPC connection pkc-js refuses. That route must send such a request to localhost instead.
describe("local webui route Host handling", () => {
    let boundPort: number;
    let daemonServer: Awaited<ReturnType<typeof startDaemonServer>>;

    beforeEach(async () => {
        pkcWsServerFake.mockReset();
        pkcWsServerFake.mockImplementation(async (options: { server: import("http").Server }) => {
            boundPort = (options.server.address() as import("net").AddressInfo).port;
            return { pkc: fakePkc(), destroy: vi.fn(async () => {}) };
        });
        daemonServer = await startDaemonServer(new URL("ws://127.0.0.1:0"), new URL("http://127.0.0.1:6754"), {
            dataPath: randomDirectory()
        });
    });

    afterEach(async () => {
        await daemonServer.destroy();
    });

    // "/seedit/" because express.static first 301s "/seedit" to it. fetch() does not let us set Host, so send a raw request over loopback with a chosen Host header
    const getWithHost = (urlPath: string, host: string) =>
        new Promise<{ status: number; location?: string }>((resolve, reject) => {
            const req = http.request({ host: "127.0.0.1", port: boundPort, path: urlPath, headers: { host } }, (res) => {
                res.resume();
                resolve({ status: res.statusCode!, location: res.headers.location });
            });
            req.on("error", reject);
            req.end();
        });

    it.each(["192.168.1.5", "my-host.lan", "[fe80::1]"])("redirects a local request with Host %s to localhost", async (hostname) => {
        const { status, location } = await getWithHost("/seedit/", `${hostname}:${boundPort}`);
        expect(status).toBe(302);
        expect(location).toBe(`http://localhost:${boundPort}/seedit`);
    });

    it.each(["localhost", "127.0.0.1", "[::1]", "app.localhost"])("serves the page for a local request with Host %s", async (hostname) => {
        const { status } = await getWithHost("/seedit/", `${hostname}:${boundPort}`);
        expect(status).toBe(200);
    });
});

// The RPC settings script is injected right after the doctype. The original doctype used to be removed
// with an exact, uppercase-only match, so a web UI shipping `<!doctype html>` kept a second doctype
// after the injected script.
describe("RPC settings injection into a web UI's index.html", () => {
    it.each(["<!DOCTYPE html>", "<!doctype html>", "<!DocType HTML>"])("leaves a single doctype when the web UI ships %s", async (doctype) => {
        const webuiPath = randomDirectory();
        await fs.writeFile(path.join(webuiPath, "index_backup_no_rpc.html"), `${doctype}\n<html><head></head><body></body></html>`);

        const html = await _generateModifiedIndexHtmlWithRpcSettings(webuiPath, "bitbones", 6473);

        expect(html.startsWith("<!DOCTYPE html><script>window.defaultPkcOptions")).toBe(true);
        expect(html.match(/<!doctype/gi)).toHaveLength(1);
        expect(html.endsWith("<html><head></head><body></body></html>")).toBe(true);
    });
});

// A web UI built for another bitsocial-cli may use other schemas than this one, so the daemon serves a
// directory in dist/webuis only when its release manifest names the release tag pinned in package.json.
// postinstall and the fast update never leave another version there; the daemon checks again because a
// checkout whose pins changed (git pull, then build, without postinstall) still has the old directories,
// and so does an install updated by an older bitsocial-cli.
describe("web UIs that are not the pinned version", () => {
    let boundPort: number;
    let daemonServer: Awaited<ReturnType<typeof startDaemonServer>>;
    let errors: string[];

    const pin = (ownerRepo: string, tag: string) => ({ url: `https://github.com/${ownerRepo}/releases/tag/${tag}`, sha256OfHtmlZip: "unused" });

    beforeEach(async () => {
        const webuisDir = randomDirectory();
        const addWebui = async (dirName: string, releaseTag?: string) => {
            await fs.mkdir(path.join(webuisDir, dirName));
            await fs.writeFile(path.join(webuisDir, dirName, "index_backup_no_rpc.html"), "<!DOCTYPE html><html></html>");
            const app = dirName.split("-")[0];
            if (releaseTag) await fs.writeFile(path.join(webuisDir, dirName, `${app}-release-manifest.json`), JSON.stringify({ releaseTag }));
        };
        await addWebui("seedit-html-0.6.3", "v0.6.3"); // the pinned version
        await addWebui("5chan-0.10.3-html", "v0.10.3"); // another version than the pinned v0.10.4
        await addWebui("bitbones-html-0.1.0"); // pinned, but the build has no release manifest
        await addWebui("plebones-html-0.1.27", "v0.1.27"); // not pinned at all

        errors = [];
        vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => void errors.push(args.join(" ")));
        pkcWsServerFake.mockReset();
        pkcWsServerFake.mockImplementation(async (options: { server: import("http").Server }) => {
            boundPort = (options.server.address() as import("net").AddressInfo).port;
            return { pkc: fakePkc(), destroy: vi.fn(async () => {}) };
        });
        daemonServer = await startDaemonServer(
            new URL("ws://127.0.0.1:0"),
            new URL("http://127.0.0.1:6754"),
            { dataPath: randomDirectory() },
            undefined,
            {
                webuisDir,
                pins: [pin("bitsocialnet/seedit", "v0.6.3"), pin("bitsocialnet/5chan", "v0.10.4"), pin("bitsocialnet/bitbones", "v0.1.0")]
            }
        );
    });

    afterEach(async () => {
        await daemonServer.destroy();
        vi.restoreAllMocks();
    });

    const getStatus = (urlPath: string) =>
        new Promise<number>((resolve, reject) => {
            const req = http.request({ host: "127.0.0.1", port: boundPort, path: urlPath, headers: { host: `localhost:${boundPort}` } }, (res) => {
                res.resume();
                resolve(res.statusCode!);
            });
            req.on("error", reject);
            req.end();
        });

    it("serves only the web UI whose release manifest names the pinned release tag", async () => {
        expect(daemonServer.webuis.map((webui) => webui.name)).toEqual(["seedit"]);
        expect(await getStatus("/seedit/")).toBe(200);
        for (const name of ["5chan", "bitbones", "plebones"]) expect(await getStatus(`/${name}/`), name).toBe(404);
    });

    it("reports each web UI it does not serve, with the reason", async () => {
        expect(errors.find((line) => line.includes("5chan-0.10.3-html"))).toMatch(/v0\.10\.3.*v0\.10\.4/);
        expect(errors.find((line) => line.includes("bitbones-html-0.1.0"))).toContain("release manifest");
        expect(errors.find((line) => line.includes("plebones-html-0.1.27"))).toContain("pins no web UI");
        expect(errors.some((line) => line.includes("seedit-html-0.6.3"))).toBe(false);
    });
});

// The daemon prints one `WebUI (<label>): <url>` line per web UI. A pinned web UI without a description
// shows up as a bare name, which tells a user nothing about what it is (issue #287: bitbones).
describe("web UI labels in the daemon's startup lines", () => {
    const pinnedNames = packageJson.webuis.map((pin) => new URL(pin.url).pathname.split("/")[2]);

    it.each(pinnedNames)("describes the pinned web UI %s", (name) => {
        expect(webuiLabel(name)).toMatch(new RegExp(`^${name} - \\S`));
    });

    it("describes bitbones as a developer UI", () => {
        expect(webuiLabel("bitbones")).toBe("bitbones - Developer UI showing the raw protocol data");
    });

    it("uses the bare name for a web UI without a description", () => {
        expect(webuiLabel("plebones")).toBe("plebones");
    });
});

// The auth key becomes part of Express route paths (`/${key}/${webui}`, `/${key}/api/.../reload`). Passed as a
// string, Express compiles it with path-to-regexp, so a hand-set PKC_RPC_AUTH_KEY with pattern characters
// either crashed startup (`foo(:x)` under express 4.22, `a(b` before) or compiled into a wildcard: `a:b`
// registered `:b` as a route parameter, so `/aANYTHING/<webui>` matched without the key. Keys must be
// matched literally, and keys that worked before (e.g. base64 with `+`, `/` and `=`) must keep working.
describe("auth key routes match the key literally", () => {
    describe("authKeyRoute", () => {
        it.each([
            ["a:b", "/a:b/seedit", "/aXYZ/seedit"],
            ["foo(:x)", "/foo(:x)/seedit", "/fooX/seedit"],
            ["a*b", "/a*b/seedit", "/aXYZb/seedit"],
            ["a?b", "/a?b/seedit", "/b/seedit"],
            ["Ab+c/d==", "/Ab+c/d==/seedit", "/Abbbc/d==/seedit"]
        ])("key %j matches %s and not %s", (authKey, keyPath, wildcardPath) => {
            const exact = authKeyRoute(authKey, "/seedit");
            expect(exact.test(keyPath)).toBe(true);
            expect(exact.test(`${keyPath}/`)).toBe(true);
            expect(exact.test(wildcardPath)).toBe(false);
            expect(exact.test(`${keyPath}/index.html`)).toBe(false);
        });

        it("as a prefix it matches the key's subpaths but not a longer segment", () => {
            const prefix = authKeyRoute("a:b", "/seedit", { prefix: true });
            expect(prefix.exec("/a:b/seedit/assets/x.js")?.[0]).toBe("/a:b/seedit");
            expect(prefix.test("/a:b/seedit")).toBe(true);
            expect(prefix.test("/a:b/seedit2/x.js")).toBe(false);
            expect(prefix.test("/aXYZ/seedit/x.js")).toBe(false);
        });
    });

    describe("through the daemon's HTTP server", () => {
        const originalAuthKey = process.env["PKC_RPC_AUTH_KEY"];
        let boundPort: number;
        let daemonServer: Awaited<ReturnType<typeof startDaemonServer>> | undefined;

        beforeEach(() => {
            pkcWsServerFake.mockReset();
            pkcWsServerFake.mockImplementation(async (options: { server: import("http").Server }) => {
                boundPort = (options.server.address() as import("net").AddressInfo).port;
                return { pkc: fakePkc(), destroy: vi.fn(async () => {}) };
            });
        });
        afterEach(async () => {
            await daemonServer?.destroy();
            daemonServer = undefined;
            if (originalAuthKey === undefined) delete process.env["PKC_RPC_AUTH_KEY"];
            else process.env["PKC_RPC_AUTH_KEY"] = originalAuthKey;
        });

        const startWithAuthKey = async (authKey: string) => {
            process.env["PKC_RPC_AUTH_KEY"] = authKey;
            daemonServer = await startDaemonServer(new URL("ws://127.0.0.1:0"), new URL("http://127.0.0.1:6754"), {
                dataPath: randomDirectory()
            });
        };
        // Raw request so the path is sent exactly as written
        const request = (method: string, urlPath: string) =>
            new Promise<number>((resolve, reject) => {
                const req = http.request({ host: "127.0.0.1", port: boundPort, method, path: urlPath }, (res) => {
                    res.resume();
                    resolve(res.statusCode!);
                });
                req.on("error", reject);
                req.end();
            });

        it.each(["a:b", "foo(:x)", "Ab+c/d=="])("serves the web UI and reload endpoint only at the literal key %j", async (authKey) => {
            await startWithAuthKey(authKey);
            // "/seedit/" because express.static first 301s "/seedit" to it. A local connection to the remote
            // route is then redirected to the local route.
            expect(await request("GET", `/${authKey}/seedit/`)).toBe(302);
            expect(await request("GET", "/aXYZ/seedit/")).toBe(404);
            expect(await request("GET", "/fooX/seedit/")).toBe(404);
            expect(await request("POST", "/aXYZ/api/challenges/reload")).toBe(404);
        });
    });
});
