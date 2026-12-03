import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { directory as randomDirectory } from "tempy";
import { describe, expect, it } from "vitest";

// Issue #300: one stalled npm download failed the whole image build. Runs the Dockerfile's own RUN lines with stubs
// in place of npm and sleep.
const npmCiCommands = fs
    .readFileSync("Dockerfile", "utf8")
    .replace(/\\\r?\n/g, " ")
    .split(/\r?\n/)
    .filter((line) => line.startsWith("RUN ") && line.includes("npm ci"))
    .map((line) => line.slice("RUN ".length));

const runWithFailingNpmCi = (command: string, failures: number) => {
    const dir = randomDirectory();
    const callsPath = path.join(dir, "calls");
    const npmStub = `#!/bin/sh
echo "$*" >> "${callsPath}"
[ "$1" = ci ] || exit 0
[ "$(grep -c '^ci ' "${callsPath}")" -gt ${failures} ]
`;
    fs.writeFileSync(path.join(dir, "npm"), npmStub, { mode: 0o755 });
    fs.writeFileSync(path.join(dir, "sleep"), "#!/bin/sh\n", { mode: 0o755 });
    const { status } = spawnSync("/bin/sh", ["-c", command], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
    const calls = fs.readFileSync(callsPath, "utf8").trim().split("\n");
    return { status, ciCalls: calls.filter((call) => call.startsWith("ci ")), rebuilt: calls.includes("rebuild") };
};

// The image is built by a POSIX shell
describe.skipIf(process.platform === "win32")("npm ci in the Dockerfile", () => {
    it("runs in the builder and deps stages", () => {
        expect(npmCiCommands).toHaveLength(2);
    });

    it.each(npmCiCommands)("retries a failed npm ci, then goes on: %s", (command) => {
        expect(runWithFailingNpmCi(command, 0)).toMatchObject({ status: 0, ciCalls: { length: 1 }, rebuilt: true });
        expect(runWithFailingNpmCi(command, 2)).toMatchObject({ status: 0, ciCalls: { length: 3 }, rebuilt: true });
    });

    it.each(npmCiCommands)("fails the build after three failed attempts: %s", (command) => {
        expect(runWithFailingNpmCi(command, 3)).toMatchObject({ status: 1, ciCalls: { length: 3 }, rebuilt: false });
    });

    it.each(npmCiCommands)("does not pass Yarn's --network-timeout, which npm ignores: %s", (command) => {
        expect(command).not.toContain("--network-timeout");
    });
});
