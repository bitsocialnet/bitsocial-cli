import { spawn } from "child_process";
import { randomUUID } from "crypto";
import { readFile } from "fs/promises";
import path from "path";
import { directory as randomDirectory } from "tempy";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import dns from "node:dns";
import { type ManagedChildProcess, startPkcDaemonWithDynamicPorts, stopPkcDaemon } from "../helpers/daemon-helpers.js";
dns.setDefaultResultOrder("ipv4first");

const runBitsocial = (args: string[], env: Record<string, string> = {}, timeoutMs = 30_000): Promise<{ output: string; exitCode: number | null }> =>
    new Promise((resolve, reject) => {
        const proc = spawn("node", ["./bin/run", ...args], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...env } });
        let output = "";
        proc.stdout.on("data", (data: Buffer) => (output += data.toString()));
        proc.stderr.on("data", (data: Buffer) => (output += data.toString()));
        const timer = setTimeout(() => {
            proc.kill("SIGKILL");
            reject(new Error(`Timed out after ${timeoutMs}ms: bitsocial ${args.join(" ")}\n${output}`));
        }, timeoutMs);
        proc.on("close", (exitCode) => {
            clearTimeout(timer);
            resolve({ output, exitCode });
        });
    });

describe("bitsocial daemon --requireAuthKey (issue #307)", () => {
    const dataPath = randomDirectory();
    let daemonProcess: ManagedChildProcess | undefined;
    let keylessUrl: string;
    let keyedUrl: string;
    let authKey: string;

    beforeAll(async () => {
        const daemon = await startPkcDaemonWithDynamicPorts((e) => [
            "--pkcOptions.dataPath",
            dataPath,
            "--pkcRpcUrl",
            e.rpcWsUrl,
            "--requireAuthKey"
        ]);
        daemonProcess = daemon.daemonProcess;
        authKey = await readFile(path.join(dataPath, "auth-key"), "utf-8");
        keylessUrl = daemon.rpcWsUrl;
        const url = new URL(keylessUrl);
        url.pathname = authKey;
        keyedUrl = url.toString();
    }, 120_000);

    afterAll(async () => {
        await stopPkcDaemon(daemonProcess);
    });

    it("refuses a CLI command on this machine without the key, and says why", async () => {
        const { output, exitCode } = await runBitsocial(["community", "list", "--pkcRpcUrl", keylessUrl]);
        expect(exitCode).not.toBe(0);
        expect(output).toMatch(/auth key/i);
    });

    it("accepts a CLI command whose URL has the key", async () => {
        const { output, exitCode } = await runBitsocial(["community", "list", "--pkcRpcUrl", keyedUrl]);
        expect(exitCode, output).toBe(0);
    });

    // Other users of the machine can read a process's arguments, but not its environment
    it("accepts the URL with the key from PKC_RPC_URL, and --pkcRpcUrl wins over it", async () => {
        const fromEnv = await runBitsocial(["community", "list"], { PKC_RPC_URL: keyedUrl });
        expect(fromEnv.exitCode, fromEnv.output).toBe(0);
        const fromFlag = await runBitsocial(["community", "list", "--pkcRpcUrl", keylessUrl], { PKC_RPC_URL: keyedUrl });
        expect(fromFlag.exitCode).not.toBe(0);
    });

    // An id no export has shows which check answered: without the key the daemon refuses before it looks the id up,
    // with the key it looks it up and finds nothing (pkcprotocol/pkc-js#743)
    it("asks an export download for the key, in a header and not in the URL", async () => {
        const downloadUrl = `${keylessUrl.replace(/^ws/, "http").replace(/\/$/, "")}/exports/${randomUUID()}`;
        const keyless = await fetch(downloadUrl);
        expect(keyless.status).toBe(401);
        expect(keyless.headers.get("www-authenticate")).toBe("Bearer");
        const keyInUrl = await fetch(`${downloadUrl}?authKey=${authKey}`);
        expect(keyInUrl.status).toBe(401);
        const keyed = await fetch(downloadUrl, { headers: { Authorization: `Bearer ${authKey}` } });
        expect(keyed.status).toBe(404);
    });

    it("says where the key is at start, without printing it", () => {
        expect(daemonProcess!.capturedStdout).toContain(`every connection requires the auth key in ${path.join(dataPath, "auth-key")}`);
        expect(daemonProcess!.capturedStdout).not.toContain("(local connections only)");
        expect(daemonProcess!.capturedStdout).not.toContain(authKey);
    });
});

it("bitsocial daemon --requireAuthKey fails to start with a key no URL can carry, without printing it", { timeout: 60_000 }, async () => {
    const error = await startPkcDaemonWithDynamicPorts(
        (e) => ["--pkcOptions.dataPath", randomDirectory(), "--pkcRpcUrl", e.rpcWsUrl, "--requireAuthKey"],
        () => ({ PKC_RPC_AUTH_KEY: "my secret key" })
    ).then(
        async (daemon) => {
            await stopPkcDaemon(daemon.daemonProcess);
            return undefined;
        },
        (reason) => reason
    );
    const text = error instanceof Error ? `${error.message}${error.stack}` : String(error);
    expect(error).toBeDefined();
    expect(text).toMatch(/PKC_RPC_AUTH_KEY/);
    expect(text).not.toContain("my secret key");
});
