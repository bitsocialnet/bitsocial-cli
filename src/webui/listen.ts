import net from "net";
import type { Server as HTTPServer } from "http";

// What binding ::1 fails with on a machine without IPv6
const IPV6_UNAVAILABLE_CODES = ["EADDRNOTAVAIL", "EAFNOSUPPORT"];

/** An IPv6 hostname from a URL keeps its brackets, which a socket address does not have */
const withoutBrackets = (hostname: string) => hostname.replace(/^\[(.*)\]$/, "$1");

export const isLoopbackHostname = (hostname: string): boolean => {
    const bare = withoutBrackets(hostname).toLowerCase();
    return bare === "localhost" || bare.endsWith(".localhost") || bare === "::1" || /^127(\.\d{1,3}){3}$/.test(bare);
};

/** Whether a server listening on `hostname` can be reached at http://localhost. Not every loopback hostname can:
 * 127.0.0.2 is an address of its own, which localhost does not resolve to. */
export const isReachableOnLocalhost = (hostname: string): boolean =>
    ["localhost", "127.0.0.1", "::1", "0.0.0.0", "::"].includes(withoutBrackets(hostname));

const listen = (server: net.Server, port: number, host: string) =>
    new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
            server.off("error", reject);
            resolve();
        });
    });

/**
 * Listens on the hostname of --pkcRpcUrl and resolves once bound, or rejects with the bind error.
 *
 * "localhost" means 127.0.0.1 and ::1, since a client resolves it to either one depending on the machine. One server
 * binds a single address, so a second socket listens on ::1 and hands its connections to `httpServer`. A machine
 * without IPv6 gets 127.0.0.1 alone.
 */
export async function listenOnRpcHostname({
    httpServer,
    hostname,
    port
}: {
    httpServer: HTTPServer;
    hostname: string;
    port: number;
}): Promise<{ close: () => void }> {
    if (hostname !== "localhost") {
        await listen(httpServer, port, withoutBrackets(hostname));
        return { close: () => void httpServer.close() };
    }

    await listen(httpServer, port, "127.0.0.1");
    // The socket options http.Server creates its own sockets with
    const ipv6Server = net.createServer({ allowHalfOpen: true, noDelay: true }, (socket) => httpServer.emit("connection", socket));
    try {
        // `port` may be 0, so take the one the OS assigned
        await listen(ipv6Server, (httpServer.address() as net.AddressInfo).port, "::1");
    } catch (error) {
        if (!IPV6_UNAVAILABLE_CODES.includes((error as NodeJS.ErrnoException).code ?? "")) {
            httpServer.close();
            throw error;
        }
        return { close: () => void httpServer.close() };
    }
    ipv6Server.on("error", (error) => httpServer.emit("error", error));
    return {
        close: () => {
            ipv6Server.close();
            httpServer.close();
        }
    };
}
