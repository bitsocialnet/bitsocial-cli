// The only code that decides what `bitsocial reachability` changes in the kubo config. Everything
// here is pure so the disable/enable byte-for-byte round trip can be tested as a property.

// The `server` kubo profile adds this filter, and its connection gater then rejects every connection
// whose remote address is loopback, which is exactly what a local TLS terminator produces.
export const LOOPBACK_ADDR_FILTER = "/ip4/127.0.0.0/ipcidr/8";

export const WEBTRANSPORT_SWARM_ADDRESSES = [
    "/ip4/0.0.0.0/udp/443/quic-v1",
    "/ip4/0.0.0.0/udp/443/quic-v1/webtransport",
    "/ip6/::/udp/443/quic-v1",
    "/ip6/::/udp/443/quic-v1/webtransport"
] as const;

export const localWsSwarmAddress = (wsPort: number) => `/ip4/127.0.0.1/tcp/${wsPort}/ws`;

// Whether kubo, started from this config, opens an AutoTLS listener at all, by the rules of its own start-up: AutoTLS
// not turned off, and either a listener for it written out or, with AutoWSS, a /tcp listener and no /ws listener.
export function kuboCanServeAutoTls(kuboConfig: any): boolean {
    if (kuboConfig?.AutoTLS?.Enabled === false) return false;
    const swarm: string[] = (Array.isArray(kuboConfig?.Addresses?.Swarm) ? kuboConfig.Addresses.Swarm : []).filter((entry: unknown) => typeof entry === "string");
    if (swarm.some((entry) => entry.includes(`/tls/sni/*.${autoTlsDomainSuffix(kuboConfig)}/ws`))) return true;
    return kuboConfig?.AutoTLS?.AutoWSS !== false && swarm.some((entry) => /\/tcp\/\d+$/.test(entry)) && !swarm.some((entry) => /\/wss?$/.test(entry));
}

export const DEFAULT_AUTOTLS_DOMAIN_SUFFIX = "libp2p.direct";
export const autoTlsDomainSuffix = (kuboConfig: any): string =>
    typeof kuboConfig?.AutoTLS?.DomainSuffix === "string" && kuboConfig.AutoTLS.DomainSuffix ? kuboConfig.AutoTLS.DomainSuffix : DEFAULT_AUTOTLS_DOMAIN_SUFFIX;

// kubo adds its AutoTLS listener by itself only while Addresses.Swarm holds no /ws listener (AutoTLS.AutoWSS), and the
// loopback one we add for Caddy is such a listener. So the AutoTLS listeners are written out, one per plain /tcp
// listener as kubo would add them (#227). None when the operator wrote one already: kubo then uses theirs.
export function autoTlsSwarmAddresses(kuboConfig: any): string[] {
    const swarm: unknown[] = Array.isArray(kuboConfig?.Addresses?.Swarm) ? kuboConfig.Addresses.Swarm : [];
    const wildcard = `/tls/sni/*.${autoTlsDomainSuffix(kuboConfig)}/ws`;
    const listeners = swarm.filter((entry): entry is string => typeof entry === "string");
    if (listeners.some((entry) => entry.includes(wildcard))) return [];
    return listeners.filter((entry) => /\/tcp\/\d+$/.test(entry)).map((entry) => `${entry}${wildcard}`);
}

// A field's shape before we touched it. kubo writes `null` and `[]` for empty lists depending on
// version and profile, and restoring the wrong one would break the byte-exact round trip.
type OriginalShape = "absent" | "null" | "present";

// What the last apply changed. Stored in reachability/config.json; only this tells our entries apart
// from identical ones the operator wrote, and names the old addresses to remove after an IP change.
export interface KuboEditRecord {
    addressesShape: OriginalShape;
    swarmListShape: OriginalShape;
    appendAnnounceListShape: OriginalShape;
    addedSwarm: string[];
    addedAppendAnnounce: string[];
    removedAddrFilters: { entry: string; index: number }[];
    // Absent while AutoTLS is left alone. `setTo` is what we wrote to AutoTLS.Enabled, so a value the operator set by
    // hand afterwards can be told apart from ours. Records from before AutoTLS ran next to Caddy lack it, and wrote false.
    autoTls?: { sectionShape: OriginalShape; enabledShape: OriginalShape; enabled?: unknown; setTo?: boolean };
}

export interface ReachabilityKuboInput {
    wsPort: number;
    announce: string[];
    // False when nothing can terminate WSS yet: the loopback listener is not worth adding then, and giving up the
    // loopback filter would cost something and buy nothing.
    serveWss?: boolean;
    // False when the operator opted out of AutoTLS, which is then turned off.
    autoTls?: boolean;
    kuboEdits?: KuboEditRecord;
}

const shapeOf = (value: unknown): OriginalShape => (value === undefined ? "absent" : value === null ? "null" : "present");

const withoutEntries = (list: unknown, entries: string[]) => (Array.isArray(list) ? list.filter((entry) => !entries.includes(entry)) : list);

// Puts an emptied list or section back the way we found it. A list the operator has since added to stays.
const restoreShape = (parent: any, key: string, shape: OriginalShape) => {
    const value = parent[key];
    const isEmpty =
        value === null ||
        value === undefined ||
        (Array.isArray(value) && value.length === 0) ||
        (typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 0);
    if (!isEmpty || shape === "present") return;
    if (shape === "absent") delete parent[key];
    else parent[key] = null;
};

// Removes one occurrence of each, because that is all we added. Any other copy is the operator's.
const withoutOneOfEach = (list: unknown, entries: string[]) => {
    if (!Array.isArray(list)) return list;
    const remaining = [...list];
    for (const entry of entries) {
        const index = remaining.indexOf(entry);
        if (index !== -1) remaining.splice(index, 1);
    }
    return remaining;
};

function undoListEdits(config: any, edits: KuboEditRecord) {
    if (config.Addresses) {
        config.Addresses.Swarm = withoutOneOfEach(config.Addresses.Swarm, edits.addedSwarm);
        config.Addresses.AppendAnnounce = withoutOneOfEach(config.Addresses.AppendAnnounce, edits.addedAppendAnnounce);
        restoreShape(config.Addresses, "Swarm", edits.swarmListShape);
        restoreShape(config.Addresses, "AppendAnnounce", edits.appendAnnounceListShape);
        restoreShape(config, "Addresses", edits.addressesShape);
    }
    if (edits.removedAddrFilters.length > 0 && config.Swarm) {
        const restored = edits.removedAddrFilters.map(({ entry }) => entry);
        const filters: unknown[] = Array.isArray(config.Swarm.AddrFilters) ? withoutEntries(config.Swarm.AddrFilters, restored) as unknown[] : [];
        for (const { entry, index } of edits.removedAddrFilters) filters.splice(Math.min(index, filters.length), 0, entry);
        config.Swarm.AddrFilters = filters;
    }
}

// If AutoTLS.Enabled is no longer what we wrote, the operator flipped it by hand, and we leave their choice alone.
function restoreAutoTls(config: any, autoTls: NonNullable<KuboEditRecord["autoTls"]>) {
    if (config.AutoTLS?.Enabled !== (autoTls.setTo ?? false)) return;
    if (autoTls.enabledShape === "absent") delete config.AutoTLS.Enabled;
    else config.AutoTLS.Enabled = autoTls.enabled;
    restoreShape(config, "AutoTLS", autoTls.sectionShape);
}

const appendMissing = (existing: string[], entries: string[]) => {
    const added: string[] = [];
    for (const entry of entries) {
        if (existing.includes(entry) || added.includes(entry)) continue;
        added.push(entry);
    }
    existing.push(...added);
    return added;
};

// Returns the new kubo config and the edit record the caller must persist with it. Applying is always
// undo-then-redo against the operator's baseline, so repeated applies and IP changes cannot pile up.
export function planKuboConfig(
    currentKuboConfig: any,
    reachabilityConfig: ReachabilityKuboInput,
    enabled: boolean,
    // forceAutoTls: the operator asked for AutoTLS on this run, which outranks a value they set by hand earlier.
    { forceAutoTls = false }: { forceAutoTls?: boolean } = {}
): { kuboConfig: any; kuboEdits: KuboEditRecord | undefined } {
    const config = structuredClone(currentKuboConfig ?? {});
    const previousEdits = reachabilityConfig.kuboEdits;
    if (previousEdits) undoListEdits(config, previousEdits);

    if (!enabled) {
        if (previousEdits?.autoTls) restoreAutoTls(config, previousEdits.autoTls);
        return { kuboConfig: config, kuboEdits: undefined };
    }

    const addressesShape = previousEdits?.addressesShape ?? shapeOf(config.Addresses);
    config.Addresses ??= {};
    const swarmListShape = previousEdits?.swarmListShape ?? shapeOf(config.Addresses.Swarm);
    const appendAnnounceListShape = previousEdits?.appendAnnounceListShape ?? shapeOf(config.Addresses.AppendAnnounce);
    config.Addresses.Swarm ??= [];
    config.Addresses.AppendAnnounce ??= [];

    const serveWss = reachabilityConfig.serveWss !== false;
    // Read before our own listeners go in. Without a /tcp listener kubo has nothing to serve AutoTLS on.
    const autoTlsListeners = reachabilityConfig.autoTls === false ? [] : autoTlsSwarmAddresses(config);
    const operatorsAutoTlsListener = config.Addresses.Swarm.some((entry: unknown) => typeof entry === "string" && entry.includes(`/tls/sni/*.${autoTlsDomainSuffix(config)}/ws`));
    const useAutoTls = reachabilityConfig.autoTls !== false && (autoTlsListeners.length > 0 || operatorsAutoTlsListener);
    const addedSwarm = appendMissing(config.Addresses.Swarm, [
        ...(serveWss ? [localWsSwarmAddress(reachabilityConfig.wsPort)] : []),
        ...WEBTRANSPORT_SWARM_ADDRESSES,
        ...autoTlsListeners
    ]);
    const addedAppendAnnounce = appendMissing(config.Addresses.AppendAnnounce, reachabilityConfig.announce);

    const removedAddrFilters: KuboEditRecord["removedAddrFilters"] = [];
    if (serveWss && Array.isArray(config.Swarm?.AddrFilters)) {
        config.Swarm.AddrFilters.forEach((entry: unknown, index: number) => {
            if (entry === LOOPBACK_ADDR_FILTER) removedAddrFilters.push({ entry, index });
        });
        config.Swarm.AddrFilters = withoutEntries(config.Swarm.AddrFilters, [LOOPBACK_ADDR_FILTER]);
    }

    // On, with the listeners above, unless the operator opted out. Opted out, it goes off: without our /ws listener
    // kubo would open its AutoTLS listener by itself, so leaving it alone would be no opt-out. With nothing to serve
    // it on, it goes off next to our /ws listener, where kubo would never serve it, and is left alone otherwise.
    // Explicitly true also skips kubo's hour of registration delay. Written once per value: a later repair or IP
    // change must not undo an operator's own flip.
    const wanted = useAutoTls ? true : reachabilityConfig.autoTls === false || serveWss ? false : undefined;
    let autoTls = previousEdits?.autoTls;
    if (wanted === undefined) {
        if (autoTls) restoreAutoTls(config, autoTls);
        autoTls = undefined;
    } else if (!autoTls || (autoTls.setTo ?? false) !== wanted || (forceAutoTls && wanted)) {
        autoTls = {
            sectionShape: autoTls?.sectionShape ?? shapeOf(config.AutoTLS),
            enabledShape: autoTls?.enabledShape ?? shapeOf(config.AutoTLS?.Enabled),
            ...(autoTls ? ("enabled" in autoTls ? { enabled: autoTls.enabled } : {}) : config.AutoTLS?.Enabled !== undefined ? { enabled: config.AutoTLS.Enabled } : {}),
            setTo: wanted
        };
        config.AutoTLS = { ...(config.AutoTLS ?? {}), Enabled: wanted };
    }

    return {
        kuboConfig: config,
        kuboEdits: {
            addressesShape,
            swarmListShape,
            appendAnnounceListShape,
            addedSwarm,
            addedAppendAnnounce,
            removedAddrFilters,
            ...(autoTls ? { autoTls } : {})
        }
    };
}

export function computeKuboConfig(currentKuboConfig: any, reachabilityConfig: ReachabilityKuboInput, enabled: boolean): any {
    return planKuboConfig(currentKuboConfig, reachabilityConfig, enabled).kuboConfig;
}
