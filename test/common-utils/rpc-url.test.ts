import { describe, expect, it } from "vitest";
import { printableRpcUrl } from "../../dist/common-utils/rpc-url.js";

describe("printableRpcUrl", () => {
    it.each([
        ["ws://localhost:9138", "ws://localhost:9138/"],
        ["ws://localhost:9138/my-secret", "ws://localhost:9138/<auth-key>"],
        ["wss://example.com/my-secret", "wss://example.com/<auth-key>"],
        ["ws://localhost:9138/?my-secret", "ws://localhost:9138/<auth-key>"],
        ["ws://localhost:9138/#my-secret", "ws://localhost:9138/"],
        ["wss://user:my-secret@example.com/", "wss://example.com/"],
        ["wss://user:my-secret@example.com/my-secret", "wss://example.com/<auth-key>"]
    ])("%s is printed as %s", (rpcUrl, expected) => {
        expect(printableRpcUrl(rpcUrl)).toBe(expected);
        expect(printableRpcUrl(new URL(rpcUrl))).toBe(expected);
    });
});
