import fs from "fs/promises";
import path from "path";
import { directory as randomDirectory } from "tempy";
import { describe, expect, it } from "vitest";
import { autoTlsAddressesOf, autoTlsCertificateFix, configuredForge, forgeDownMessage, isAutoTlsAddress, isForgeFailure, readAutoTlsCertificates } from "../../src/reachability/autotls.js";

const PEER = "12D3KooWKWyr2rBUftSL2mq8ESvrXCAoB12AFMeqfRskkn7dP6J2";
const SHORT = "/dns4/93-184-216-34.k51qzi5uqu5dtestpeer.libp2p.direct/tcp/4001/tls/ws";
const LONG = "/ip4/93.184.216.34/tcp/4001/tls/sni/93-184-216-34.k51qzi5uqu5dtestpeer.libp2p.direct/ws";

describe("AutoTLS addresses", () => {
    it("recognises both shapes kubo announces, with or without the peer id", () => {
        expect(isAutoTlsAddress(SHORT)).toBe(true);
        expect(isAutoTlsAddress(`${SHORT}/p2p/${PEER}`)).toBe(true);
        expect(isAutoTlsAddress(LONG)).toBe(true);
    });

    it("does not take a listener's pattern, a relay, a domain of the operator's or an IP address for one", () => {
        expect(isAutoTlsAddress("/ip4/0.0.0.0/tcp/4001/tls/sni/*.libp2p.direct/ws")).toBe(false);
        expect(isAutoTlsAddress(`${SHORT}/p2p/${PEER}/p2p-circuit`)).toBe(false);
        expect(isAutoTlsAddress("/dns4/node.example/tcp/443/tls/ws")).toBe(false);
        expect(isAutoTlsAddress("/dns4/notlibp2p.direct/tcp/443/tls/ws")).toBe(false);
        expect(isAutoTlsAddress("/ip4/93.184.216.34/tcp/443/tls/ws")).toBe(false);
    });

    it("goes by the forge the operator configured", () => {
        const own = "/dns4/93-184-216-34.peer.forge.example/tcp/4001/tls/ws";
        expect(isAutoTlsAddress(own)).toBe(false);
        expect(isAutoTlsAddress(own, "forge.example")).toBe(true);
    });

    it("lists each address once, without the peer id", () => {
        expect(autoTlsAddressesOf([`${SHORT}/p2p/${PEER}`, SHORT, `/ip4/93.184.216.34/tcp/4001/p2p/${PEER}`])).toEqual([SHORT]);
    });
});

describe("a failure that points at the forge", () => {
    it.each([
        ["x.libp2p.direct has no A record in public DNS, so browsers cannot resolve it", true],
        ["certificate has expired", true],
        ["unable to verify the first certificate", true],
        ["connection refused", false],
        ["the handshake did not finish within 6 s, which is when browsers give up on an address", false]
    ])("%s: %s", (error, expected) => expect(isForgeFailure({ status: "failed", error })).toBe(expected));

    it("is never a handshake that worked", () => expect(isForgeFailure({ status: "ok" })).toBe(false));
});

describe("the warning that the forge is down", () => {
    it("names libp2p.direct by default and the operator's own forge when one is configured", () => {
        expect(forgeDownMessage(SHORT, "x", [])).toContain("the libp2p.direct service");
        const own = forgeDownMessage("/dns4/93-184-216-34.peer.forge.example/tcp/4001/tls/ws", "x", [], "forge.example");
        expect(own).toContain("the forge.example service");
        expect(own).not.toContain("libp2p.direct");
    });
});

describe("kubo's AutoTLS certificate", () => {
    const install = async (kuboConfig: unknown) => {
        const repo = randomDirectory();
        await fs.writeFile(path.join(repo, "config"), JSON.stringify(kuboConfig));
        const name = "wildcard_.k51qzi5uqu5dtestpeer.libp2p.direct";
        const directory = path.join(repo, "p2p-forge-certs", "certificates", "acme-v02.api.letsencrypt.org-directory", name);
        await fs.mkdir(directory, { recursive: true });
        await fs.writeFile(path.join(directory, `${name}.crt`), CERTIFICATE);
        return repo;
    };
    const now = new Date("2126-09-30T00:00:00Z");

    it("is read from kubo's repo and marked as AutoTLS's", async () => {
        const [certificate] = await readAutoTlsCertificates(await install({}), now);
        expect(certificate).toMatchObject({ names: ["*.k51qzi5uqu5dtestpeer.libp2p.direct"], autoTls: true, hoursLeft: 9 * 24 });
    });

    // Review on #294: status read with the default forge and so showed no certificate on a node with its own.
    it("is found by the forge in kubo's config when no suffix is passed", async () => {
        expect(await readAutoTlsCertificates(await install({ AutoTLS: { DomainSuffix: "forge.example" } }), now)).toEqual([]);
        expect(await readAutoTlsCertificates(await install({ AutoTLS: { DomainSuffix: "direct" } }), now)).toHaveLength(1);
    });

    // Review on #294: with a forge of the operator's own, the messages still blamed libp2p.direct.
    it("carries the forge it was issued under, and the advice names that forge", async () => {
        const [certificate] = await readAutoTlsCertificates(await install({ AutoTLS: { DomainSuffix: "direct" } }), now);
        expect(certificate!.forge).toBe("direct");
        expect(autoTlsCertificateFix(certificate!)).toContain("through the direct service");
        expect(autoTlsCertificateFix(certificate!)).not.toContain("libp2p.direct");
        expect(autoTlsCertificateFix({ ...certificate!, forge: "libp2p.direct" })).toContain("through the libp2p.direct service");
    });

    // Review on #294: pkc-js rewrites kubo's config, and a half-written file must not fail status or the daemon's check.
    it("is still read, by the default forge, while kubo's config cannot be parsed", async () => {
        const repo = await install({});
        await fs.writeFile(path.join(repo, "config"), "{ half written");
        expect(await readAutoTlsCertificates(repo, now)).toHaveLength(1);
    });

    // Review on #294: status took the forge from the certificate, and so named libp2p.direct for an address whose certificate is not there yet.
    it("leaves the forge to kubo's config, certificate or not", async () => {
        const repo = randomDirectory();
        await fs.writeFile(path.join(repo, "config"), JSON.stringify({ AutoTLS: { DomainSuffix: "forge.example" } }));
        expect(await configuredForge(repo)).toBe("forge.example");
        expect(await configuredForge(randomDirectory())).toBe("libp2p.direct");
    });

    it("is none on a repo without one", async () => expect(await readAutoTlsCertificates(randomDirectory(), now)).toEqual([]));
});

// A wildcard name under libp2p.direct, valid until 2126-10-09.
const CERTIFICATE = `-----BEGIN CERTIFICATE-----
MIIBwjCCAWigAwIBAgIUDpjfxa+TfvfwEzL+zjH3t5ag6hMwCgYIKoZIzj0EAwIw
HDEaMBgGA1UEAwwRcmVhY2hhYmlsaXR5LXRlc3QwIBcNMjYxMTAyMDAwMDAwWhgP
MjEyNjEwMDkwMDAwMDBaMBwxGjAYBgNVBAMMEXJlYWNoYWJpbGl0eS10ZXN0MFkw
EwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEAy1Oh6mOMwm1r0XNxICLPGdeo20OUnpK
eJW+jbKwH4LesUfycbFSUjTeKsX43m0ubGHL4LPKiF0oOUfpvJD6sKOBhTCBgjAd
BgNVHQ4EFgQUGz7Vi0OMHzoomY/L16pVwALwGWQwHwYDVR0jBBgwFoAUGz7Vi0OM
HzoomY/L16pVwALwGWQwDwYDVR0TAQH/BAUwAwEB/zAvBgNVHREEKDAmgiQqLms1
MXF6aTV1cXU1ZHRlc3RwZWVyLmxpYnAycC5kaXJlY3QwCgYIKoZIzj0EAwIDSAAw
RQIgBPRC/l1zE08rEuVwUG7V/A6rSa+ggspvbf0eEnCmPcECIQCy7BI3o8Ev8fSb
7Ef8Vj+bM8fOudCl7UCzPPnpGO4Upg==
-----END CERTIFICATE-----
`;
