import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import http from "http";
import type { AddressInfo } from "net";
import { directory as randomDirectory } from "tempy";
import { startDaemonServer } from "../../dist/webui/daemon-server.js";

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
            return { pkc: { communities: [] }, notifySettingsChange: vi.fn(async () => {}), destroy: vi.fn(async () => {}) };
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
    });
});
