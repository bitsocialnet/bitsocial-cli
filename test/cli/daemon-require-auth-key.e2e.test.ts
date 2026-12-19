import { spawn } from "child_process";
import { readFile } from "fs/promises";
import path from "path";
import { directory as randomDirectory } from "tempy";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import dns from "node:dns";
import { type ManagedChildProcess, startPkcDaemonWithDynamicPorts, stopPkcDaemon } from "../helpers/daemon-helpers.js";
dns.setDefaultResultOrder("ipv4first");

const runBitsocial = (args: string[], timeoutMs = 30_000): Promise<{ output: string; exitCode: number | null }> =>
    new Promise((resolve, reject) => {
        const proc = spawn("node", ["./bin/run", ...args], { stdio: ["ignore", "pipe", "pipe"] });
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
