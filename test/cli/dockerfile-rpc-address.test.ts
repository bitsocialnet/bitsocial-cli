import { readFileSync } from "fs";
import path from "path";
import { expect, it } from "vitest";

// The daemon listens on loopback by default, which a published container port does not reach (issue #307)
it("the Docker image's daemon listens on every interface of the container", () => {
    const dockerfile = readFileSync(path.join(process.cwd(), "Dockerfile"), "utf-8");
    const command = JSON.parse(dockerfile.match(/^CMD (\[.*\])$/m)![1]!);
    expect(command).toEqual(["bitsocial", "daemon", "--pkcRpcUrl", "ws://0.0.0.0:9138"]);
});
