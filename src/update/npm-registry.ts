import { spawn } from "child_process";
import { getNpmCliPath, getNpmEnv, ensureNpmAvailable } from "../common-utils/npm.js";

export const PACKAGE_NAME = "@bitsocial/bitsocial-cli";

function runNpmView(args: string[], packageSpec: string = PACKAGE_NAME): Promise<string> {
    return new Promise<string>(async (resolve, reject) => {
        const npmCliPath = await getNpmCliPath();
        const proc = spawn(process.execPath, [npmCliPath, "view", packageSpec, ...args, "--json"], {
            stdio: ["ignore", "pipe", "pipe"],
            env: getNpmEnv()
        });
        let stdout = "";
        let stderr = "";
        proc.stdout.on("data", (data: Buffer) => {
            stdout += data.toString();
        });
        proc.stderr.on("data", (data: Buffer) => {
            stderr += data.toString();
        });
        proc.on("error", (err) => {
            reject(new Error(`Failed to run npm view: ${err.message}`));
        });
        proc.on("close", (code) => {
            if (code === 0) {
                resolve(stdout.trim());
            } else {
                reject(new Error(`npm view exited with code ${code}: ${stderr.trim()}`));
            }
        });
    });
}

/**
 * Parse `npm view <spec> <field> --json` for a field with one value. npm 12 wraps that value in a one-element array
 * (`["0.24.0"]`, `[{"node":">=22.19.0"}]`), where npm 11 and earlier print it bare. An empty answer, for a field the
 * version does not have, is undefined.
 */
export function parseNpmViewValue(raw: string): unknown {
    if (!raw.trim()) return undefined;
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed[0] : parsed;
}

/** engines.node from `npm view <spec> engines --json`, or undefined when the version declares none. */
export function parseNodeEngine(raw: string): string | undefined {
    const engines = parseNpmViewValue(raw) as { node?: unknown } | null | undefined;
    return typeof engines?.node === "string" ? engines.node : undefined;
}

/** Query npm registry for the latest published version. */
export async function fetchLatestVersion(): Promise<string> {
    await ensureNpmAvailable();
    const raw = await runNpmView(["version"]);
    // A quoted string like "0.19.40", or ["0.19.40"] from npm 12.
    const version = parseNpmViewValue(raw);
    if (typeof version !== "string") throw new Error(`npm view returned no version: ${raw}`);
    return version;
}

/** Query npm registry for a version's engines.node, or undefined when it declares none. */
export async function fetchNodeEngine(version: string): Promise<string | undefined> {
    await ensureNpmAvailable();
    return parseNodeEngine(await runNpmView(["engines"], `${PACKAGE_NAME}@${version}`));
}

/** Query npm registry for all published versions (oldest-first). */
export async function fetchAllVersions(): Promise<string[]> {
    await ensureNpmAvailable();
    const raw = await runNpmView(["versions"]);
    return JSON.parse(raw) as string[];
}

/** Install a specific version globally via npm install -g. Streams output to terminal. */
export async function installGlobal(version: string): Promise<void> {
    await ensureNpmAvailable();
    const npmCliPath = await getNpmCliPath();
    return new Promise<void>((resolve, reject) => {
        const proc = spawn(
            process.execPath,
            [npmCliPath, "install", "-g", `${PACKAGE_NAME}@${version}`],
            {
                stdio: ["ignore", "pipe", "pipe"],
                env: getNpmEnv()
            }
        );
        let stderr = "";
        proc.stderr?.on("data", (data: Buffer) => {
            stderr += data.toString();
        });
        proc.on("error", (err) => {
            reject(new Error(`Failed to run npm install: ${err.message}`));
        });
        proc.on("close", (code) => {
            if (code === 0) resolve();
            else reject(new Error(`npm install -g exited with code ${code}: ${stderr.trim()}`));
        });
    });
}
