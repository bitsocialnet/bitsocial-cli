import fs from "fs/promises";
import path from "path";
import { describe, expect, it } from "vitest";
import { directory as randomDirectory } from "tempy";
import {
    acmeIssuerKey,
    caddyDataDir,
    readIssuedCertificates,
    readReachabilityConfig,
    readReachabilityStatus,
    reachabilityConfigPath,
    reachabilityRuntimeStatusPath,
    writeJsonAtomic,
    writeReachabilityConfig,
    writeReachabilityDeclined,
    writeReachabilityRuntimeStatus,
    type ReachabilityConfig
} from "../../src/reachability/state.js";

// Self-signed, SANs IP:203.0.113.7, IP:2001:db8::7, DNS:node.example, expires 2126-10-09.
const CERTIFICATE_PEM = `-----BEGIN CERTIFICATE-----
MIIBwTCCAWigAwIBAgIULCKX6LXG4To/wQObUkjGcK75nXswCgYIKoZIzj0EAwIw
HDEaMBgGA1UEAwwRcmVhY2hhYmlsaXR5LXRlc3QwIBcNMjYxMTAyMTI1NzQxWhgP
MjEyNjEwMDkxMjU3NDFaMBwxGjAYBgNVBAMMEXJlYWNoYWJpbGl0eS10ZXN0MFkw
EwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAELndqlPuOzVu5TN+hSkn0IrB98qbFHS7K
iCj2zWR7niAi/octeM1WJe7hMYPSOHLKVeb6l9musqzB+oKJgf6BlqOBhTCBgjAd
BgNVHQ4EFgQU59HJ9KLzGmnyywqsFgO0q+SIQ44wHwYDVR0jBBgwFoAU59HJ9KLz
GmnyywqsFgO0q+SIQ44wDwYDVR0TAQH/BAUwAwEB/zAvBgNVHREEKDAmhwTLAHEH
hxAgAQ24AAAAAAAAAAAAAAAHggxub2RlLmV4YW1wbGUwCgYIKoZIzj0EAwIDRwAw
RAIgY0U1lu/j1wXrOBhZ09CaVWyCrwxwSJ8hIMqO7XAq2SACIFPBLDHJ67dGGXq+
Kd6p8xQWxlusPWNMReJkdwGvoLKZ
-----END CERTIFICATE-----
`;

const validConfig = (): ReachabilityConfig => ({
    version: 1,
    enabled: true,
    mode: "ip",
    wsPort: 4002,
    announce: ["/ip4/203.0.113.7/tcp/443/tls/ws"],
    publicIps: ["203.0.113.7"],
    staging: false,
    acmeDirectory: "https://acme-v02.api.letsencrypt.org/directory",
    caddyAdminPort: 2019
});

const writeRawConfig = async (dataPath: string, content: string) => {
    await fs.mkdir(path.dirname(reachabilityConfigPath(dataPath)), { recursive: true });
    await fs.writeFile(reachabilityConfigPath(dataPath), content);
};

const installCertificate = async (dataPath: string, name = "203.0.113.7", issuer = "acme-v02.api.letsencrypt.org-directory") => {
    const directory = path.join(caddyDataDir(dataPath), "certificates", issuer, name);
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(directory, `${name}.crt`), CERTIFICATE_PEM);
    await fs.writeFile(path.join(directory, `${name}.key`), "not a certificate");
};

describe("reachability config file", () => {
    it("returns undefined when nothing is configured", async () => {
        expect(await readReachabilityConfig(randomDirectory())).toBeUndefined();
    });

    it("round-trips and creates the directory", async () => {
        const dataPath = randomDirectory();
        await writeReachabilityConfig(dataPath, validConfig());
        expect(await readReachabilityConfig(dataPath)).toEqual(validConfig());
    });

    it("leaves no temp file behind", async () => {
        const dataPath = randomDirectory();
        await writeReachabilityConfig(dataPath, validConfig());
        expect(await fs.readdir(path.dirname(reachabilityConfigPath(dataPath)))).toEqual(["config.json"]);
    });

    it("refuses a config from a newer version instead of dropping its fields", async () => {
        const dataPath = randomDirectory();
        await writeRawConfig(dataPath, JSON.stringify({ ...validConfig(), version: 2 }));
        await expect(readReachabilityConfig(dataPath)).rejects.toThrow(/newer bitsocial-cli/);
    });

    it("names the file when the JSON is corrupt", async () => {
        const dataPath = randomDirectory();
        await writeRawConfig(dataPath, "{ not json");
        await expect(readReachabilityConfig(dataPath)).rejects.toThrow(reachabilityConfigPath(dataPath));
    });

    it.each([
        ["no version", { version: undefined }],
        ["version 0", { version: 0 }],
        ["enabled not boolean", { enabled: "yes" }],
        ["unknown mode", { mode: "relay" }],
        ["port out of range", { wsPort: 70000 }],
        ["announce not a list", { announce: "/ip4/1.1.1.1" }],
        ["publicIps holding a number", { publicIps: [1] }],
        ["domain not a string", { domain: 5 }],
        ["staging missing", { staging: undefined }],
        ["acmeDirectory missing", { acmeDirectory: undefined }],
        ["caddyAdminPort missing", { caddyAdminPort: undefined }]
    ])("rejects %s", async (_label, overrides) => {
        const dataPath = randomDirectory();
        await writeRawConfig(dataPath, JSON.stringify({ ...validConfig(), ...overrides }));
        await expect(readReachabilityConfig(dataPath)).rejects.toThrow(/Invalid reachability config/);
    });
});

describe("acmeIssuerKey", () => {
    it.each([
        ["https://acme-v02.api.letsencrypt.org/directory", "acme-v02.api.letsencrypt.org-directory"],
        ["https://acme-staging-v02.api.letsencrypt.org/directory", "acme-staging-v02.api.letsencrypt.org-directory"],
        ["https://127.0.0.1:38443/dir", "127.0.0.1-38443-dir"]
    ])("%s is stored by Caddy under %s", (directory, key) => {
        expect(acmeIssuerKey(directory)).toBe(key);
    });
});

describe.skipIf(process.platform === "win32")("writeJsonAtomic", () => {
    const modeOf = async (file: string) => (await fs.stat(file)).mode & 0o777;

    it("keeps a private file private, because kubo's config holds the node's private key", async () => {
        const file = path.join(randomDirectory(), "config");
        await fs.writeFile(file, "{}", { mode: 0o600 });
        await writeJsonAtomic(file, { a: 1 });
        expect(await modeOf(file)).toBe(0o600);
    });

    it("keeps whatever mode the file already had", async () => {
        const file = path.join(randomDirectory(), "config");
        await fs.writeFile(file, "{}", { mode: 0o640 });
        await fs.chmod(file, 0o640);
        await writeJsonAtomic(file, {});
        expect(await modeOf(file)).toBe(0o640);
    });

    it("creates a new file private", async () => {
        const file = path.join(randomDirectory(), "new.json");
        await writeJsonAtomic(file, {});
        expect(await modeOf(file)).toBe(0o600);
    });
});

describe("issued certificates", () => {
    it("returns nothing before Caddy has a data directory", async () => {
        expect(await readIssuedCertificates(randomDirectory())).toEqual([]);
    });

    it("reads names, expiry and the CA from Caddy's layout", async () => {
        const dataPath = randomDirectory();
        await installCertificate(dataPath);
        const [certificate] = await readIssuedCertificates(dataPath, new Date("2126-10-09T00:00:00Z"));
        expect(certificate).toEqual({
            issuer: "acme-v02.api.letsencrypt.org-directory",
            names: ["203.0.113.7", "2001:DB8:0:0:0:0:0:7", "node.example"],
            notAfter: "2126-10-09T12:57:41.000Z",
            hoursLeft: 12
        });
    });

    it("skips an unreadable certificate instead of failing", async () => {
        const dataPath = randomDirectory();
        await installCertificate(dataPath);
        const brokenDirectory = path.join(caddyDataDir(dataPath), "certificates", "ca", "broken");
        await fs.mkdir(brokenDirectory, { recursive: true });
        await fs.writeFile(path.join(brokenDirectory, "broken.crt"), "half written");
        expect(await readIssuedCertificates(dataPath)).toHaveLength(1);
    });
});

describe("reachability status", () => {
    it("reports not configured", async () => {
        expect(await readReachabilityStatus(randomDirectory())).toEqual({
            configured: false,
            enabled: false,
            mode: null,
            addresses: [],
            autoTlsAddresses: [],
            wsPort: null,
            domain: null,
            staging: false,
            certificates: [],
            lastChecks: null,
            declined: false
        });
    });

    it("reports a decline recorded on a node that was never set up (#225)", async () => {
        const dataPath = randomDirectory();
        await writeReachabilityDeclined(dataPath);
        expect(await readReachabilityStatus(dataPath)).toMatchObject({ configured: false, declined: true });
    });

    it("does not report a decline once a config exists", async () => {
        const dataPath = randomDirectory();
        await writeReachabilityDeclined(dataPath);
        await writeReachabilityConfig(dataPath, { ...validConfig(), enabled: false });
        expect((await readReachabilityStatus(dataPath)).declined).toBe(false);
    });

    it("announces nothing while disabled, but keeps the stored mode", async () => {
        const dataPath = randomDirectory();
        await writeReachabilityConfig(dataPath, { ...validConfig(), enabled: false });
        const status = await readReachabilityStatus(dataPath);
        expect(status).toMatchObject({ configured: true, enabled: false, mode: "ip", addresses: [] });
    });

    it("lists only certificates for the current addresses from the configured CA", async () => {
        const dataPath = randomDirectory();
        await writeReachabilityConfig(dataPath, validConfig());
        await installCertificate(dataPath, "203.0.113.7", "acme-staging-v02.api.letsencrypt.org-directory");
        expect((await readReachabilityStatus(dataPath)).certificates).toEqual([]);
        await installCertificate(dataPath, "203.0.113.7");
        const { certificates } = await readReachabilityStatus(dataPath);
        expect(certificates.map((certificate) => certificate.issuer)).toEqual(["acme-v02.api.letsencrypt.org-directory"]);
    });

    it("drops a certificate for an address we no longer hold", async () => {
        const dataPath = randomDirectory();
        await writeReachabilityConfig(dataPath, { ...validConfig(), publicIps: ["198.51.100.9"], announce: [] });
        await installCertificate(dataPath);
        expect((await readReachabilityStatus(dataPath)).certificates).toEqual([]);
    });

    it("matches an IPv6 address however it is spelled", async () => {
        const dataPath = randomDirectory();
        await writeReachabilityConfig(dataPath, { ...validConfig(), publicIps: ["2001:0db8:0:0::7"] });
        await installCertificate(dataPath);
        expect((await readReachabilityStatus(dataPath)).certificates).toHaveLength(1);
    });

    it("matches the configured domain case-insensitively", async () => {
        const dataPath = randomDirectory();
        await writeReachabilityConfig(dataPath, { ...validConfig(), publicIps: [], domain: "NODE.example" });
        await installCertificate(dataPath);
        expect((await readReachabilityStatus(dataPath)).certificates).toHaveLength(1);
    });

    it("includes the daemon's last checks", async () => {
        const dataPath = randomDirectory();
        await writeReachabilityConfig(dataPath, validConfig());
        const lastChecks = { updatedAt: "2026-11-02T00:00:00.000Z", lastIpCheck: { at: "2026-11-02T00:00:00.000Z", publicIps: ["203.0.113.7"] } };
        await writeReachabilityRuntimeStatus(dataPath, lastChecks);
        expect((await readReachabilityStatus(dataPath)).lastChecks).toEqual(lastChecks);
    });

    it("includes the daemon's last periodic WSS check (#283)", async () => {
        const dataPath = randomDirectory();
        await writeReachabilityConfig(dataPath, { ...validConfig(), announce: ["/dns4/machine.tailnet.ts.net/tcp/443/tls/ws"] });
        const wssChecks = {
            at: "2026-11-02T00:15:00.000Z",
            addresses: { "/dns4/machine.tailnet.ts.net/tcp/443/tls/ws": { status: "ok" as const, handshakeMs: 650, lastProblemAt: "2026-11-02T00:00:00.000Z", lastProblem: "slow handshake in 4230 ms" } },
            funnelIngress: { status: "ok" as const, hops: [{ address: "fd7a::1", relay: "par", latencyMs: 91, via: "DERP(par)" }] }
        };
        await writeReachabilityRuntimeStatus(dataPath, { updatedAt: "2026-11-02T00:15:00.000Z", wssChecks });
        expect((await readReachabilityStatus(dataPath)).lastChecks?.wssChecks).toEqual(wssChecks);
    });

    // The daemon's last check can predate a change to the addresses, and its result for one no longer announced is not news.
    describe("leaves out a periodic WSS result that no longer applies", () => {
        const announced = "/ip4/203.0.113.7/tcp/443/tls/ws";
        const dropped = "/dns4/old.example/tcp/443/tls/ws";
        const wssChecks = {
            at: "2026-11-02T00:15:00.000Z",
            addresses: { [announced]: { status: "ok" as const, handshakeMs: 650 }, [dropped]: { status: "slow" as const, handshakeMs: 4230 } }
        };

        it("for an address that is no longer announced", async () => {
            const dataPath = randomDirectory();
            await writeReachabilityConfig(dataPath, validConfig());
            await writeReachabilityRuntimeStatus(dataPath, { updatedAt: "2026-11-02T00:15:00.000Z", wssChecks });
            expect((await readReachabilityStatus(dataPath)).lastChecks?.wssChecks).toEqual({ at: wssChecks.at, addresses: { [announced]: wssChecks.addresses[announced] } });
        });

        it("and the Funnel ingress latency once no Funnel address is announced", async () => {
            const dataPath = randomDirectory();
            await writeReachabilityConfig(dataPath, validConfig());
            const funnel = "/dns4/machine.tailnet.ts.net/tcp/443/tls/ws";
            const withFunnel = {
                at: wssChecks.at,
                addresses: { [announced]: wssChecks.addresses[announced], [funnel]: { status: "ok" as const, handshakeMs: 700 } },
                funnelIngress: { status: "ok" as const, hops: [{ address: "fd7a::1", relay: "par", latencyMs: 91, via: "DERP(par)" }] }
            };
            await writeReachabilityRuntimeStatus(dataPath, { updatedAt: "2026-11-02T00:15:00.000Z", wssChecks: withFunnel });
            expect((await readReachabilityStatus(dataPath)).lastChecks?.wssChecks).toEqual({ at: wssChecks.at, addresses: { [announced]: wssChecks.addresses[announced] } });
        });

        it("altogether once reachability is disabled", async () => {
            const dataPath = randomDirectory();
            await writeReachabilityConfig(dataPath, { ...validConfig(), enabled: false });
            await writeReachabilityRuntimeStatus(dataPath, { updatedAt: "2026-11-02T00:15:00.000Z", lastIpCheck: { at: "2026-11-02T00:15:00.000Z", publicIps: [] }, wssChecks });
            const { lastChecks } = await readReachabilityStatus(dataPath);
            expect(lastChecks?.wssChecks).toBeUndefined();
            expect(lastChecks?.lastIpCheck).toBeDefined();
        });

        it("altogether once none of its addresses is announced", async () => {
            const dataPath = randomDirectory();
            await writeReachabilityConfig(dataPath, { ...validConfig(), announce: ["/ip4/203.0.113.8/tcp/443/tls/ws"] });
            await writeReachabilityRuntimeStatus(dataPath, { updatedAt: "2026-11-02T00:15:00.000Z", wssChecks });
            expect((await readReachabilityStatus(dataPath)).lastChecks?.wssChecks).toBeUndefined();
        });
    });

    it.each([
        ["broken JSON", "{ broken"],
        ["a list", "[]"],
        ["no updatedAt", JSON.stringify({ lastIpCheck: { at: "x", publicIps: [] } })],
        ["publicIps not a list", JSON.stringify({ updatedAt: "x", lastIpCheck: { at: "x", publicIps: "1.1.1.1" } })],
        ["domains not an object", JSON.stringify({ updatedAt: "x", domains: [] })],
        ["a malformed domain entry", JSON.stringify({ updatedAt: "x", domains: { a: { ok: "yes" } } })],
        ["caddy.running not a boolean", JSON.stringify({ updatedAt: "x", caddy: { running: 1 } })],
        ["wssChecks not an object", JSON.stringify({ updatedAt: "x", wssChecks: [] })],
        ["wssChecks without addresses", JSON.stringify({ updatedAt: "x", wssChecks: { at: "x" } })],
        ["a malformed wssChecks entry", JSON.stringify({ updatedAt: "x", wssChecks: { at: "x", addresses: { a: { status: 5 } } } })],
        ["a funnelIngress without hops", JSON.stringify({ updatedAt: "x", wssChecks: { at: "x", addresses: {}, funnelIngress: {} } })],
        ["a malformed funnelIngress hop", JSON.stringify({ updatedAt: "x", wssChecks: { at: "x", addresses: {}, funnelIngress: { status: "ok", hops: [5] } } })]
    ])("treats a runtime status file with %s as no checks yet", async (_label, content) => {
        const dataPath = randomDirectory();
        await writeReachabilityConfig(dataPath, validConfig());
        await fs.writeFile(reachabilityRuntimeStatusPath(dataPath), content);
        expect((await readReachabilityStatus(dataPath)).lastChecks).toBeNull();
    });
});
