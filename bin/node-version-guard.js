// Checked by bin/run before anything else is loaded. It imports nothing, because an import may be what breaks on
// the old Node versions this file exists to refuse. src/update/ also uses it, to check a release's engines.node
// before installing that release.

function parseVersion(text) {
    var match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(text));
    return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}

function compareVersions(a, b) {
    for (var index = 0; index < 3; index++) {
        if (a[index] !== b[index]) return a[index] < b[index] ? -1 : 1;
    }
    return 0;
}

// Reads ">=x.y.z", "^x.y.z" (x above 0), or several of them joined with "||", the form pkc-js declares.
// Returns undefined for any other form.
function parseRange(range) {
    var parts = String(range).split("||");
    var comparators = [];
    for (var index = 0; index < parts.length; index++) {
        var match = /^\s*(>=|\^)\s*(\d+\.\d+\.\d+)\s*$/.exec(parts[index]);
        if (!match) return undefined;
        var version = parseVersion(match[2]);
        if (match[1] === "^" && version[0] === 0) return undefined;
        comparators.push({ operator: match[1], text: match[2], version: version });
    }
    return comparators;
}

function satisfies(current, comparator) {
    if (compareVersions(current, comparator.version) < 0) return false;
    return comparator.operator === ">=" || current[0] === comparator.version[0];
}

function describeRange(comparators) {
    var descriptions = comparators.map(function (comparator) {
        return comparator.operator === ">=" ? comparator.text + " or later" : comparator.text + " or a later " + comparator.version[0] + ".x";
    });
    if (descriptions.length === 1) return descriptions[0];
    return descriptions.slice(0, -1).join(", ") + ", or " + descriptions[descriptions.length - 1];
}

// `range` is an engines.node value. With a form parseRange cannot read, or a version that cannot be read, this
// returns undefined and the CLI runs: a guard that guesses wrong would lock everyone out.
export function unsupportedNodeMessage(running, range) {
    var comparators = parseRange(range);
    var current = parseVersion(running);
    if (!comparators || !current) return undefined;
    if (comparators.some(function (comparator) { return satisfies(current, comparator); })) return undefined;
    return (
        "bitsocial requires Node.js " + describeRange(comparators) + ", but is running on Node.js " + String(running).replace(/^v/, "") + " (" + process.execPath + ").\n" +
        "Install a supported Node.js version from https://nodejs.org/ or with your version manager, then run the command again."
    );
}

// `bitsocial update ...` still runs on an unsupported Node, so an install that was updated onto the wrong Node can
// roll back with `bitsocial update install <version>` instead of refusing every command.
export function isUpdateCommand(args) {
    var command = args[0];
    return command === "update" || (typeof command === "string" && command.indexOf("update:") === 0);
}
