/**
 * A --pkcRpcUrl as messages print it. Its path is the daemon's auth key, which gives full control of the daemon, and
 * command output ends up in logs and bug reports.
 */
export function printableRpcUrl(rpcUrl: string | URL): string {
    const url = new URL(rpcUrl);
    return url.pathname.length > 1 || url.search ? `${url.protocol}//${url.host}/<auth-key>` : url.toString();
}
