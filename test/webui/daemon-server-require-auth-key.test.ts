import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs/promises";
import http from "http";
import path from "path";
import vm from "vm";
import type { AddressInfo } from "net";
import { directory as randomDirectory } from "tempy";
import { startDaemonServer } from "../../dist/webui/daemon-server.js";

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

const { pkcWsServerFake } = vi.hoisted(() => ({ pkcWsServerFake: vi.fn() }));
vi.mock("@pkcprotocol/pkc-js/rpc", () => ({ default: { PKCWsServer: pkcWsServerFake } }));

// Issue #307: pkc-js asks every RPC connection for the auth key with requireAuthKey, but the web UI pages and the package
// reload endpoints are this server's own, and they trusted local connections too
describe.each([
    { requireAuthKey: true, name: "on" },
    { requireAuthKey: undefined, name: "off" }
])("daemon server with requireAuthKey $name", ({ requireAuthKey }) => {
    let port: number;
    let daemonServer: Awaited<ReturnType<typeof startDaemonServer>>;

    beforeEach(async () => {
        pkcWsServerFake.mockReset();
        pkcWsServerFake.mockImplementation(async (options: { server: http.Server }) => {
            port = (options.server.address() as AddressInfo).port;
            return { pkc: fakePkc(), destroy: vi.fn(async () => {}) };
        });
        daemonServer = await startDaemonServer(
            new URL("ws://127.0.0.1:0"),
            new URL("http://127.0.0.1:6754"),
            { dataPath: randomDirectory() },
            { requireAuthKey }
        );
    });

    afterEach(async () => {
        await daemonServer.destroy();
    });

    const request = (urlPath: string, { method = "GET", host = `localhost:${port}` } = {}) =>
        new Promise<{ status: number; location?: string; body: string }>((resolve, reject) => {
            const req = http.request({ host: "127.0.0.1", port, path: urlPath, method, headers: { host }, agent: false }, (res) => {
                let body = "";
                res.on("data", (chunk) => (body += chunk));
                res.on("end", () => resolve({ status: res.statusCode!, location: res.headers.location, body }));
            });
            req.on("error", reject);
            req.end();
        });

    it("passes the option through to PKCWsServer", () => {
        expect(pkcWsServerFake.mock.calls[0][0].requireAuthKey).toBe(requireAuthKey);
    });

    it(`${requireAuthKey ? "refuses" : "serves"} the web UI page without the key`, async () => {
        const page = await request("/seedit/");
        expect(page.status).toBe(requireAuthKey ? 403 : 200);
        expect(page.body).not.toContain(daemonServer.rpcAuthKey);
        // A hostname that is not loopback used to redirect to the keyless page on localhost
        const other = await request("/seedit/", { host: `my-host.lan:${port}` });
        expect(other.status).toBe(requireAuthKey ? 403 : 302);
        expect(`${other.location}${other.body}`).not.toContain(daemonServer.rpcAuthKey);
    });

    it(`${requireAuthKey ? "serves" : "redirects"} a local visitor who has the key`, async () => {
        const page = await request(`/${daemonServer.rpcAuthKey}/seedit/`);
        if (requireAuthKey) {
            expect(page.status).toBe(200);
            expect(page.body).toContain("window.defaultPkcOptions");
        } else expect(page.location).toMatch(/^http:\/\/localhost:\d+\/seedit$/);
    });

    it.each(["challenges", "page-sorts"])(`${requireAuthKey ? "refuses" : "allows"} a local /api/%s/reload without the key`, async (kind) => {
        const keyless = await request(`/api/${kind}/reload`, { method: "POST" });
        expect(keyless.status).toBe(requireAuthKey ? 403 : 200);
        // The CLI prints this error after `challenge install`, so it has to say what is missing
        if (requireAuthKey) expect(JSON.parse(keyless.body)).toMatchObject({ ok: false, error: expect.stringContaining("auth key") });
        const keyed = await request(`/${daemonServer.rpcAuthKey}/api/${kind}/reload`, { method: "POST" });
        expect(keyed.status).toBe(200);
        // the names pkc-js serves itself after the reload, for `challenge remove` to say what a removed name falls back to
        expect(JSON.parse(keyed.body)).toMatchObject({ ok: true, builtIn: [kind === "challenges" ? "question" : "hot"] });
    });
});

describe("requireAuthKey with a hand-set key", () => {
    let port: number;
    let daemonServer: Awaited<ReturnType<typeof startDaemonServer>> | undefined;

    const start = async (authKey: string, dataPath: string = randomDirectory()) => {
        vi.stubEnv("PKC_RPC_AUTH_KEY", authKey);
        pkcWsServerFake.mockReset();
        pkcWsServerFake.mockImplementation(async (options: { server: http.Server }) => {
            port = (options.server.address() as AddressInfo).port;
            return { pkc: fakePkc(), destroy: vi.fn(async () => {}) };
        });
        daemonServer = await startDaemonServer(
            new URL("ws://127.0.0.1:0"),
            new URL("http://127.0.0.1:6754"),
            { dataPath },
            { requireAuthKey: true }
        );
    };

    afterEach(async () => {
        vi.unstubAllEnvs();
        await daemonServer?.destroy();
        daemonServer = undefined;
    });

    it.each([
        ["seedit", "seedit"],
        ["seedit-local-key", "seedit"],
        ["seedit/my-secret", "seedit"],
        ["My-Key", "SEEDIT"] // the routes ignore case
    ])("serves the web UI and the reload endpoint with the key %s at /<key>/%s/", async (key, name) => {
        await start(key);
        const pathname = `/${key}/${name}/`;
        const page = await fetch(`http://localhost:${port}${pathname}`);
        expect(page.status).toBe(200);
        // The page has to connect with the whole key, also when the key itself contains the web UI's name
        const script = (await page.text()).match(/<script>(window\.defaultPkcOptions = .*?)<\/script>/)![1]!;
        const window: { location: object; defaultPkcOptions?: { pkcRpcClientsOptions: string[] } } = {
            location: { origin: `http://localhost:${port}`, hostname: "localhost", pathname }
        };
        const logged: unknown[] = [];
        vm.runInNewContext(script, { window, console: { log: (...args: unknown[]) => logged.push(...args) } });
        expect(JSON.stringify(logged)).not.toContain(key); // a browser console ends up in bug reports
        expect(window.defaultPkcOptions!.pkcRpcClientsOptions).toEqual([`ws://localhost:${port}/${key}`]);

        expect((await fetch(`http://localhost:${port}/${key}/api/challenges/reload`, { method: "POST" })).status).toBe(200);
        expect((await fetch(`http://localhost:${port}/5chan/`)).status).toBe(403);
    });

    it.each(["my secret key", "a?b", "my-key/"])("refuses the key %j and keeps the saved one", async (key) => {
        const dataPath = randomDirectory();
        const file = path.join(dataPath, "auth-key");
        await fs.writeFile(file, "saved-key");
        const error: Error = await start(key, dataPath).then(
            () => Promise.reject(new Error("should have refused the key")),
            (e) => e
        );
        expect(error.message).toContain("PKC_RPC_AUTH_KEY");
        expect(error.message).not.toContain(key);
        expect(await fs.readFile(file, "utf-8")).toBe("saved-key");
        expect(pkcWsServerFake).not.toHaveBeenCalled();
    });

    it("names the auth-key file when it is empty", async () => {
        const dataPath = randomDirectory();
        const file = path.join(dataPath, "auth-key");
        await fs.writeFile(file, "");
        await expect(start("", dataPath)).rejects.toThrow(file);
        expect(pkcWsServerFake).not.toHaveBeenCalled();
    });
});
