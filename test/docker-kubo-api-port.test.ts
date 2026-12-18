import { readFileSync } from "fs";
import path from "path";
import { describe, expect, it } from "vitest";

// Kubo's RPC API has no authentication, so the examples users copy must publish it on this machine only
const KUBO_API_PORT_MAPPING = /[\w.:[\]${}-]*\b50019:50019\b/g;

describe("Published Kubo RPC API port in the Docker examples", () => {
    for (const file of ["docker-compose.yml", "docker-compose.example.yml", "README.md"]) {
        it(`${file} publishes 50019 on loopback only`, () => {
            const mappings = readFileSync(path.join(process.cwd(), file), "utf-8").match(KUBO_API_PORT_MAPPING) ?? [];
            expect(mappings.length).toBeGreaterThan(0);
            expect(mappings.filter((mapping) => mapping !== "127.0.0.1:50019:50019")).toEqual([]);
        });
    }
});
