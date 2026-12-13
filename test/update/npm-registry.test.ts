import { describe, expect, it } from "vitest";
import { parseNodeEngine, parseNpmViewValue } from "../../src/update/npm-registry.js";

// Output of `npm view @bitsocial/bitsocial-cli[@0.24.0] <field> --json`, recorded with npm 11.13.0 and 12.2.3.
const npm11 = { version: '"0.24.0"', engines: '{\n  "node": ">=22.19.0"\n}' };
const npm12 = { version: '[\n  "0.24.0"\n]', engines: '[\n  {\n    "node": ">=22.19.0"\n  }\n]' };

describe("parsing npm view --json", () => {
    it.each([
        ["npm 11", npm11],
        ["npm 12", npm12]
    ])("reads the latest version printed by %s", (_npm, output) => {
        expect(parseNpmViewValue(output.version)).toBe("0.24.0");
    });

    // npm 12 wraps a single value in an array. Read as an object, that array has no `node`, and update install
    // went on to stop the daemons for a release the running Node cannot run.
    it.each([
        ["npm 11", npm11],
        ["npm 12", npm12]
    ])("reads engines.node printed by %s", (_npm, output) => {
        expect(parseNodeEngine(output.engines)).toBe(">=22.19.0");
    });

    it("has no engines.node when the version declares no engines, or no node in them", () => {
        expect(parseNodeEngine("")).toBeUndefined();
        expect(parseNodeEngine("\n")).toBeUndefined();
        expect(parseNodeEngine('{"npm":">=10"}')).toBeUndefined();
        expect(parseNodeEngine('[{"npm":">=10"}]')).toBeUndefined();
    });
});
