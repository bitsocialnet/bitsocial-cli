import {
    ensurePackagesDir,
    formatPackageNameVersion,
    getPackagesDir,
    hashPackageContents,
    listInstalledPackages,
    loadPackagesForPKCOptions,
    reloadPackagesIntoPKC,
    type PKCWithRegistries,
    packageNameToDir,
    readPackageJson,
    reloadPackagesInDaemon,
    reloadUrlFromPkcRpcUrl,
    PACKAGE_RELOAD_TIMEOUT_MS,
    type InstalledPackage,
    type PackageReloadResult,
    type PackageKind
} from "../common-utils/package-registry.js";

// Challenge packages: npm packages whose default export is registered on the daemon's PKC (pkc.settings.challenges).
// The machinery is shared with page sort packages in common-utils/package-registry.ts.

export {
    getNpmCliPath,
    getNpmEnv,
    ensureNpmAvailable,
    runNpmPack,
    runNpmInstall,
    verifyNativeModuleAbi
} from "../common-utils/npm.js";

export const CHALLENGE_PACKAGE_KIND: PackageKind = {
    subdir: "challenges",
    registryKey: "challenges",
    cacheBustParam: "bitsocialChallengeContent",
    label: "challenge"
};

export type InstalledChallenge = InstalledPackage;

export const getChallengesDir = (dataPath?: string): string => getPackagesDir(CHALLENGE_PACKAGE_KIND, dataPath);

export const ensureChallengesDir = (dataPath?: string): Promise<string> => ensurePackagesDir(CHALLENGE_PACKAGE_KIND, dataPath);

export const challengeNameToDir = packageNameToDir;

export const readChallengePackageJson = readPackageJson;

export const listInstalledChallenges = (dataPath?: string): Promise<InstalledChallenge[]> =>
    listInstalledPackages(CHALLENGE_PACKAGE_KIND, dataPath);

export const formatChallengeNameVersion = formatPackageNameVersion;

export const challengeReloadUrlFromPkcRpcUrl = (pkcRpcUrl: string): string | undefined =>
    reloadUrlFromPkcRpcUrl(CHALLENGE_PACKAGE_KIND, pkcRpcUrl);

/** How long install/remove wait for a daemon to finish reloading before giving up. */
export const CHALLENGE_RELOAD_TIMEOUT_MS = PACKAGE_RELOAD_TIMEOUT_MS;

export const reloadChallengesInDaemon = (pkcRpcUrl: string | URL, timeoutMs = CHALLENGE_RELOAD_TIMEOUT_MS): Promise<PackageReloadResult> =>
    reloadPackagesInDaemon(CHALLENGE_PACKAGE_KIND, pkcRpcUrl, timeoutMs);

export const hashChallengePackageContents = hashPackageContents;

/** The installed challenge packages as the `challenges` PKC option takes them, for the PKC the daemon creates. */
export const loadChallengesForPKCOptions = (dataPath?: string) => loadPackagesForPKCOptions(CHALLENGE_PACKAGE_KIND, dataPath);

/** Register what is installed now on a running PKC, and take off what is no longer installed. */
export const reloadChallengesIntoPKC = (pkc: PKCWithRegistries, dataPath?: string): Promise<InstalledChallenge[]> =>
    reloadPackagesIntoPKC(CHALLENGE_PACKAGE_KIND, pkc, dataPath);

/** Where a community's settings.challenges names `challengeName`, e.g. "challenges[1]". An entry with a path loads that file instead. */
export function findChallengeUsages(challengeSettings: { name?: string; path?: string }[] | undefined, challengeName: string): string[] {
    const usages: string[] = [];
    challengeSettings?.forEach((entry, index) => {
        if (entry?.name === challengeName && !entry.path) usages.push(`challenges[${index}]`);
    });
    return usages;
}
