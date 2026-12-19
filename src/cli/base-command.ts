import { Command, Flags } from "@oclif/core";
import defaults from "../common-utils/defaults.js";
import { printableRpcUrl } from "../common-utils/rpc-url.js";
import PKC from "@pkcprotocol/pkc-js";
import { PKCLogger, getCliLoggerRoot, setupDebugLogger } from "../util.js";
type PKCInstance = Awaited<ReturnType<typeof PKC>>;
type PKCConnectOverride = (pkcRpcUrl: string) => Promise<PKCInstance>;

const getPKCConnectOverride = (): PKCConnectOverride | undefined => {
    const globalWithOverride = globalThis as { __PKC_RPC_CONNECT_OVERRIDE?: PKCConnectOverride };
    return globalWithOverride.__PKC_RPC_CONNECT_OVERRIDE;
};

export abstract class BaseCommand extends Command {
    static override baseFlags = {
        pkcRpcUrl: Flags.url({
            summary: "URL to PKC RPC",
            required: true,
            // Other users of the machine can read a command's arguments, and this URL can hold the auth key
            env: "PKC_RPC_URL",
            default: defaults.PKC_RPC_URL
        })
    };

    async init(): Promise<void> {
        await super.init();
        setupDebugLogger(PKCLogger, { enableDefaultNamespace: false });
    }

    protected async _connectToPkcRpc(pkcRpcUrl: string): Promise<PKCInstance> {
        const connectOverride = getPKCConnectOverride();
        if (connectOverride) {
            return connectOverride(pkcRpcUrl);
        }
        // The cli's logger root, so pkc-js's lines follow the DEBUG this command enabled (issue #292)
        const pkc = await PKC({ pkcRpcClientsOptions: [pkcRpcUrl], logger: { instance: getCliLoggerRoot() } });
        const isAuthRequiredError = (err: unknown) =>
            Boolean(err && typeof err === "object" && "code" in err && err.code === "ERR_RPC_AUTH_REQUIRED");
        const errors: Error[] = [];
        pkc.on("error", (err) => {
            errors.push(err);
        });
        await new Promise<void>((resolve, reject) => {
            const timeout = setTimeout(() => {
                const lastError = errors[errors.length - 1];
                reject(lastError ?? new Error(`Timed out waiting for RPC server at ${printableRpcUrl(pkcRpcUrl)} to respond`));
            }, 20000);
            // pkc-js stops reconnecting once the server refuses the auth key, so no communities list can follow:
            // report it now instead of after the timeout
            const onAuthRequired = (err: Error) => {
                if (!isAuthRequiredError(err)) return;
                clearTimeout(timeout);
                pkc.removeListener("error", onAuthRequired);
                reject(err);
            };
            pkc.on("error", onAuthRequired);
            pkc.once("communitieschange", () => {
                clearTimeout(timeout);
                pkc.removeListener("error", onAuthRequired);
                resolve();
            });
        }).catch((err) => {
            if (isAuthRequiredError(err)) {
                throw err;
            }
            throw new Error(`Could not connect to the daemon at ${printableRpcUrl(pkcRpcUrl)}. Is it running? Start it with: bitsocial daemon`);
        });
        return pkc;
    }
}
