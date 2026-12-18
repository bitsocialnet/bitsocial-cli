import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs/promises";
import http from "http";
import net from "net";
import os from "os";
import path from "path";
import { directory as randomDirectory } from "tempy";
import { startDaemonServer, webuiHosts } from "../../dist/webui/daemon-server.js";

// The real pkc-js RPC server is not needed to see which addresses the daemon's HTTP server listens on
const { pkcWsServerFake } = vi.hoisted(() => ({ pkcWsServerFake: vi.fn() }));
vi.mock("@pkcprotocol/pkc-js/rpc", () => ({ default: { PKCWsServer: pkcWsServerFake } }));

const interfaces = Object.values(os.networkInterfaces()).flatMap((addresses) => addresses ?? []);
const lanAddress = interfaces.find((address) => address.family === "IPv4" && !address.internal)?.address;
const hasIpv6Loopback = interfaces.some((address) => address.address === "::1");

let boundPort: number;
let daemonServer: Awaited<ReturnType<typeof startDaemonServer>> | undefined;
let blocker: net.Server | undefined;

const start = async (rpcUrl: string, dataPath: string = randomDirectory()) => {
    daemonServer = await startDaemonServer(new URL(rpcUrl), new URL("http://127.0.0.1:6754"), { dataPath });
    return daemonServer;
};

beforeEach(() => {
    pkcWsServerFake.mockReset();
    pkcWsServerFake.mockImplementation(async (options: { server: http.Server }) => {
        boundPort = (options.server.address() as net.AddressInfo).port;
        return { pkc: { communities: [] }, destroy: vi.fn(async () => {}) };
    });
});

afterEach(async () => {
    await daemonServer?.destroy();
    if (blocker) await new Promise((resolve) => blocker!.close(resolve));
    daemonServer = blocker = undefined;
});

// Resolves with the response, or the error code of the refused connection
const get = (host: string, urlPath = "/", headers: http.OutgoingHttpHeaders = {}) =>
    new Promise<{ status?: number; location?: string; error?: string }>((resolve) => {
        const req = http.get({ host, port: boundPort, path: urlPath, headers, agent: false }, (res) => {
            res.resume();
            resolve({ status: res.statusCode, location: res.headers.location });
        });
        req.on("error", (error: NodeJS.ErrnoException) => resolve({ error: error.code }));
    });

// Issue #307: the hostname in --pkcRpcUrl used to be ignored, so the default ws://localhost:9138 listened on every interface
describe("the daemon listens on the hostname in --pkcRpcUrl", () => {
    it("listens on both loopback addresses and nothing else for localhost", async () => {
        await start("ws://localhost:0");
        expect((await get("127.0.0.1")).status).toBe(404);
        expect((await get("localhost")).status).toBe(404);
        if (hasIpv6Loopback) expect((await get("::1")).status).toBe(404);
        if (lanAddress) expect((await get(lanAddress)).error).toBe("ECONNREFUSED");
    });

    it.runIf(hasIpv6Loopback)("treats a connection over ::1 as local", async () => {
        await start("ws://localhost:0");
        expect((await get("::1", "/seedit/", { host: `localhost:${boundPort}` })).status).toBe(200);
    });

    it.runIf(lanAddress)("listens on every IPv4 interface for 0.0.0.0", async () => {
        await start("ws://0.0.0.0:0");
        expect((await get("127.0.0.1")).status).toBe(404);
        expect((await get(lanAddress!)).status).toBe(404);
    });

    it.runIf(hasIpv6Loopback)("accepts a bracketed IPv6 hostname", async () => {
        await start("ws://[::1]:0");
        expect((await get("::1")).status).toBe(404);
        expect((await get("127.0.0.1")).error).toBe("ECONNREFUSED");
    });

    it("rejects an address this machine does not have", async () => {
        // TEST-NET-1, never assigned to a machine
        await expect(start("ws://192.0.2.1:0")).rejects.toThrow(/EADDRNOTAVAIL/);
    });

    it.runIf(hasIpv6Loopback)("rejects and releases 127.0.0.1 when another program holds the port on ::1", async () => {
        blocker = net.createServer();
        const port = await new Promise<number>((resolve) =>
            blocker!.listen(0, "::1", () => resolve((blocker!.address() as net.AddressInfo).port))
        );
        await expect(start(`ws://localhost:${port}`)).rejects.toThrow(/EADDRINUSE/);
        boundPort = port;
        expect((await get("127.0.0.1")).error).toBe("ECONNREFUSED");
    });

    it("stops listening on every address after destroy()", async () => {
        await start("ws://localhost:0");
        await daemonServer!.destroy();
        expect((await get("127.0.0.1")).error).toBe("ECONNREFUSED");
        if (hasIpv6Loopback) expect((await get("::1")).error).toBe("ECONNREFUSED");
    });
});

// A local visitor to /<authKey>/<webui> is redirected to http://localhost/<webui>, which is a dead link when the daemon
// listens on one LAN address only
describe.runIf(lanAddress)("web UIs when the daemon listens on one LAN address", () => {
    it("serves the auth key page to a local visitor instead of redirecting to localhost", async () => {
        const { rpcAuthKey } = await start(`ws://${lanAddress}:0`);
        expect((await get("127.0.0.1")).error).toBe("ECONNREFUSED");
        expect((await get(lanAddress!, `/${rpcAuthKey}/seedit/`)).status).toBe(200);
    });

    it("does not redirect the keyless page to localhost, and does not give away the auth key", async () => {
        const { rpcAuthKey } = await start(`ws://${lanAddress}:0`);
        const { status, location } = await get(lanAddress!, "/seedit/");
        expect(status).toBe(403);
        expect(location ?? "").not.toContain(rpcAuthKey);
    });

    it("still redirects a local visitor to localhost when listening on every interface", async () => {
        const { rpcAuthKey } = await start("ws://0.0.0.0:0");
        expect((await get(lanAddress!, `/${rpcAuthKey}/seedit/`)).location).toMatch(/^http:\/\/localhost:\d+\/seedit$/);
    });
});

// Linux answers on all of 127.0.0.0/8, so several daemons can each take a loopback address and the same port. It connects
// to 127.0.0.2 from 127.0.0.1 though, which neither this server nor pkc-js counts as local, so the auth key is needed
it.runIf(process.platform === "linux")("serves the web UI on 127.0.0.2 with the auth key", async () => {
    const { rpcAuthKey } = await start("ws://127.0.0.2:0");
    expect((await get("127.0.0.1")).error).toBe("ECONNREFUSED");
    expect((await get("127.0.0.2", `/${rpcAuthKey}/seedit/`)).status).toBe(200);
    expect((await get("127.0.0.2", "/seedit/")).status).toBe(403);
});

describe("webuiHosts", () => {
    it.each([
        ["localhost", ["localhost"]],
        ["127.0.0.1", ["localhost"]],
        ["[::1]", ["localhost"]],
        ["127.0.0.2", ["127.0.0.2"]], // loopback, but not an address localhost resolves to
        ["app.localhost", ["app.localhost"]],
        ["0.0.0.0", ["localhost", "192.168.1.6"]],
        ["[::]", ["localhost", "192.168.1.6"]],
        ["192.168.1.6", ["192.168.1.6"]],
        ["[fd00::1]", ["[fd00::1]"]]
    ])("prints URLs that work for --pkcRpcUrl hostname %s", (hostname, expected) => {
        expect(webuiHosts({ rpcHostname: hostname, lanAddress: "192.168.1.6" })).toEqual(expected);
    });

    it("prints localhost alone when there is no LAN address", () => {
        expect(webuiHosts({ rpcHostname: "0.0.0.0", lanAddress: undefined })).toEqual(["localhost"]);
    });
});

// File modes do not restrict other users on Windows
describe.skipIf(process.platform === "win32")("auth-key file permissions", () => {
    const modeOf = async (file: string) => (await fs.stat(file)).mode & 0o777;

    afterEach(() => {
        vi.unstubAllEnvs();
    });

    it("creates the file readable by its owner only", async () => {
        const dataPath = randomDirectory();
        await start("ws://localhost:0", dataPath);
        expect(await modeOf(path.join(dataPath, "auth-key"))).toBe(0o600);
    });

    it("creates the file of PKC_RPC_AUTH_KEY readable by its owner only", async () => {
        vi.stubEnv("PKC_RPC_AUTH_KEY", "my-key");
        const dataPath = randomDirectory();
        await start("ws://localhost:0", dataPath);
        expect(await modeOf(path.join(dataPath, "auth-key"))).toBe(0o600);
        expect(await fs.readFile(path.join(dataPath, "auth-key"), "utf-8")).toBe("my-key");
    });

    it.each([[undefined], ["my-key"]])("tightens an existing file and keeps its key (PKC_RPC_AUTH_KEY: %s)", async (envKey) => {
        if (envKey) vi.stubEnv("PKC_RPC_AUTH_KEY", envKey);
        const dataPath = randomDirectory();
        const file = path.join(dataPath, "auth-key");
        await fs.writeFile(file, "my-key");
        await fs.chmod(file, 0o664);
        const { rpcAuthKey } = await start("ws://localhost:0", dataPath);
        expect(rpcAuthKey).toBe("my-key");
        expect(await modeOf(file)).toBe(0o600);
    });
});
