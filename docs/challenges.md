# Challenge packages

A challenge package is an npm package whose default export is a pkc-js challenge factory. Installing one registers it on the daemon's PKC instance (`pkc.settings.challenges`) under its **package name**, so a community can name it in `settings.challenges[i].name`, the same way it names a pkc-js built-in such as `question`.

Page sort packages work the same way; see [page-sorts.md](page-sorts.md). Both kinds share `src/common-utils/package-registry.ts`.

## Commands

```bash
bitsocial challenge install <package>   # aliases: i, add
bitsocial challenge list                # alias: ls; -q prints names only
bitsocial challenge remove <name>       # aliases: uninstall, rm, un
```

`install` accepts anything `npm pack` accepts:

```bash
bitsocial challenge install @bitsocial/mintpass-challenge
bitsocial challenge install @bitsocial/mintpass-challenge@1.0.0
bitsocial challenge install github:user/repo
bitsocial challenge install https://example.com/my-challenge-1.0.0.tar.gz
bitsocial challenge install ./my-local-challenge
```

All three commands take `--pkcOptions.dataPath` (default: the platform data dir from `env-paths("bitsocial")`, e.g. `~/.local/share/bitsocial` on Linux). `install` and `remove` also take `--pkcRpcUrl` (default `ws://localhost:9138`) to find the daemon to reload (and, for `remove`, to check which communities use the package).

`remove` takes the package name, not the spec you installed from: `bitsocial challenge remove @bitsocial/mintpass-challenge`.

## Where packages live

```
<dataPath>/challenges/<name>/            # unscoped
<dataPath>/challenges/@scope/<name>/     # scoped
```

Each directory is a fully installed package (its own `node_modules`). `list` reads this directory and prints an npm-ls-style tree:

```
/home/me/.local/share/bitsocial/challenges
└── @bitsocial/mintpass-challenge@1.0.0
```

## What install does

1. `npm pack <spec>` into a temp dir under the data path, then extract it.
2. Read `package.json`. The `name` must be a valid npm name (`pkg` or `@scope/pkg`), because it becomes the install directory.
3. `npm install` inside the temp dir, so a failed install never touches a working one.
4. Check that native modules match this Node's ABI.
5. Import the entry point and run pkc-js `validateChallengeFileFactory` on it. A page sort package, or anything else that is not a challenge factory, is refused here.
6. Swap the package into `<dataPath>/challenges/<name>`. An existing install is moved aside first and restored if the swap fails. Output is `added <name>@<version>` or `changed <name>@<version>` (replaced an existing install).
7. Ask a running daemon to reload (below).

`npm` must be on `PATH`.

## How the daemon loads them

- **At start:** `bitsocial daemon` imports every package under `<dataPath>/challenges/` and passes them to the PKC of its RPC server in the `challenges` option, so each is registered before a community starts, and logs `Loaded challenge packages: name@version, ...`. A package that fails to import is logged and skipped. It does not stop the daemon.
- **Hot reload:** after `install` or `remove`, the CLI POSTs to the daemon's reload endpoint, which re-reads the directory, registers what is installed (`pkc.registerChallenges`) and unregisters what it had registered and is no longer installed (`pkc.unregisterChallenges`). pkc-js then tells settings subscribers which names changed. The daemon answers with the packages it loaded and, under `builtIn`, the names pkc-js serves itself after the reload. `install` prints `reloaded <name>@<version> in the daemon at <url>` only when that list has the version it installed, and warns otherwise (the package failed to import in the daemon, or the daemon uses another data path). `remove` warns when the daemon still lists the package or failed to reload. A running community that names a changed package picks the change up when pkc-js announces it, and nothing is restarted. A package whose import is the one already registered changes nothing.
  - `POST http://<host>:<port>/api/challenges/reload` is local only (403 for remote connections). It also answers 403 to local ones when the daemon runs with [`--requireAuthKey`](daemon.md#requiring-the-auth-key-from-every-connection).
  - `POST http://<host>:<port>/<authKey>/api/challenges/reload` works remotely, and locally with `--requireAuthKey`. The CLI uses this one when `--pkcRpcUrl` includes the auth key path (`ws://host:9138/<authKey>`).
  - The reload URL is derived from `--pkcRpcUrl`, and a wildcard host (`0.0.0.0`, `::`) is dialed as `127.0.0.1`.
- **No daemon running:** the reload is best-effort. Install and remove still succeed, and the daemon picks the change up at its next start. The CLI waits up to 30s for a daemon that accepts the connection but does not answer.

Upgrading in place (`install` of a newer version) takes effect on reload. The entry module is imported under a URL keyed on the package contents, so the old module is not reused. Only the entry module is re-evaluated, so packages should ship a bundled entry point.

If a reinstalled package fails to import on reload, the daemon keeps the previously loaded factory under that name instead of dropping it.

## Shadowing a built-in

pkc-js ships built-in challenges: `text-math`, `fail`, `blacklist`, `whitelist`, `question`, `publication-match`. A package with the same name as a built-in takes its place for this daemon (`pkc.settings.challenges[name].source` is then `registered` instead of `built-in`). When the package is removed, pkc-js lists the built-in again on the next reload. A package name that was never a built-in is simply gone from the registry.

Whether a name is also a built-in is known to the daemon's PKC instance, not to the `remove` command. So when `remove` refuses because a community still names the package, it says both outcomes: those communities use the built-in of that name if pkc-js ships one, and otherwise reject every publication. With `--force`, the warning after the removal is exact when a daemon answered the reload (it reports its built-ins), and says both outcomes when none did.

## Using a challenge in a community

Name the package in `settings.challenges`:

```bash
bitsocial community edit mycommunity.bso \
  '--settings.challenges[0].name' @bitsocial/mintpass-challenge
```

Options go under `settings.challenges[i].options`:

```bash
bitsocial community edit mycommunity.bso \
  '--settings.challenges[0].name' question \
  '--settings.challenges[0].options.question' "what is the password?" \
  '--settings.challenges[0].options.answer' thepassword
```

Quote the flags in the shell: the `[0]` brackets are glob characters, and zsh refuses to run the command when they match no file.

For larger changes, write the settings to a file and pass `--jsonFile <file>`; CLI flags take priority over the file.

## Removing

```bash
bitsocial challenge remove my-challenge
```

`remove` first checks that the package is installed, without contacting the daemon. Then it connects to the daemon at `--pkcRpcUrl` and checks `settings.challenges` in every community, running or stopped. If any entry names the package, it refuses and lists them (oclif prefixes each output line with ` ›   `):

```
Error: Challenge "my-challenge" is still used by:
  - mycommunity.bso settings.challenges[1]
Change or remove those entries first, e.g. bitsocial community edit <address> --jsonFile <file with the new settings.challenges>,
or pass --force to remove it anyway (those communities reject every publication and fail to start until their settings are fixed).
```

Otherwise it deletes the directory and reloads the daemon.

The reason: pkc-js can't load a challenge whose name is no longer registered. A running community keeps advertising the old challenge and stays up, but rejects every publication (`One of the community challenges is misconfigured: challenge "<name>" is not registered on this node`) and emits `ERR_COMMUNITY_CHALLENGES_FAILED_TO_LOAD`. On its next start (including a daemon restart) `start()` fails with `ERR_COMMUNITY_CHALLENGES_FAILED_TO_LOAD` and the community stays offline until its settings are changed or the package is installed again.

Until then every `bitsocial community edit` of that community is refused too, even one that only changes the title, because pkc-js validates all of `settings.challenges` on each edit. An edit that fixes or removes the entry goes through.

- **Only `name` entries count.** An entry with a `path` loads that file, so it doesn't use the package.
- **A package named after a pkc-js built-in** (`question`, `text-math`, `fail`, `blacklist`, `whitelist`, `publication-match`) is refused the same way. Removing it hands the built-in back, so nothing breaks, but those communities switch to the built-in challenge. The refusal says so.
- **The daemon must be running** for the check. If it can't be reached, `remove` refuses and says so.
- **`--force`** skips the check and doesn't contact the daemon for it. After removing, it prints a warning that any community still naming the package rejects every publication and fails to start (or, for a built-in name, that it now uses the built-in).

## Troubleshooting

- **Install fails with "No valid package.json found in the archive":** the spec did not produce an npm package tarball.
- **Install fails validation:** the default export is not a challenge factory. A page sort package belongs under `bitsocial page-sort install`.
- **Daemon log `Failed to load challenge "<name>"`:** the package is installed but its entry point throws on import. It is left out of the registry until fixed. A previously loaded version keeps serving.
- **A community fails to start with `ERR_COMMUNITY_CHALLENGES_FAILED_TO_LOAD`** (publishers see `challenge "<name>" is not registered on this node`): an entry in its `settings.challenges` names a challenge this daemon doesn't have, usually a package that was removed with `--force` or never installed on this node. The error's `details.failures` lists each entry and `details.availableChallengeNames` lists what is registered. Reinstall the package with `bitsocial challenge install`, or change the entry with `bitsocial community edit`, then start the community again (`bitsocial community start <address>`).
- **`bitsocial community edit` is refused with `ERR_CHALLENGE_SETTINGS_VALIDATION_FAILED_FOR_CHALLENGES`**, even for an unrelated change: an entry in the community's `settings.challenges` has invalid options or is rejected by its challenge. `details.failures` names the entry and the reason. Fix or remove the entry, or install a version of the package that works with this daemon's pkc-js.
- **`bitsocial community edit` is refused with `ERR_CHALLENGE_NOT_REGISTERED` or `ERR_FAILED_TO_IMPORT_CHALLENGE_FILE_FACTORY`**, even for an unrelated change: an entry names a challenge this daemon doesn't have, or its `path` can't be imported. `details.challengeIndex` says which entry. Install the package, or fix or remove the entry.
- **After upgrading to pkc-js 0.0.171 or later, a challenge package rejects valid settings, fails every publication or ignores its options:** it was written for an older pkc-js and reads `challengeSettings` from its hook arguments, which are no longer passed. Install a version of the package that supports 0.0.171 (see [Writing a challenge package](#writing-a-challenge-package)).
- **A publication fails with `ERR_COMMUNITY_EDITED_DURING_CHALLENGE_EXCHANGE` or `ERR_COMMUNITY_STOPPED_DURING_CHALLENGE_EXCHANGE`:** since pkc-js 0.0.173, every accepted edit of a community (`bitsocial community edit`, whatever it changes) and every stop ends the challenge exchanges that have no verdict yet, instead of leaving their authors waiting for a timeout. The author publishes again, once the community is running if it was stopped.
- **`install` printed no `reloaded ...` line and no warning:** no daemon answered at `--pkcRpcUrl`. Pass the URL the daemon actually listens on, including the auth key path for a remote daemon, or restart the daemon.
- **`install` warns that the daemon `requires the auth key`:** it runs with [`--requireAuthKey`](daemon.md#requiring-the-auth-key-from-every-connection). Add the key to `--pkcRpcUrl`, or restart the daemon.
- **`install` warns that the daemon reloaded its challenges without `<name>@<version>`:** the daemon answered but does not serve the version just installed. Either it failed to import it (look for `Failed to load challenge` in `bitsocial logs`), or it reads another data path than `--pkcOptions.dataPath`.

## Writing a challenge package

The factory contract (arguments, `getChallenge`, result shape) is defined by pkc-js; see [challenge-flow.md in pkc-js](https://github.com/pkcprotocol/pkc-js/blob/master/docs/protocol/challenge-flow.md). The package's `main` (default `index.js`) must default-export the factory. Test it locally with `bitsocial challenge install ./path/to/package`.

Since pkc-js 0.0.171, `getChallenge` and `validateChallengeSettings` do not receive `challengeSettings`. Use the one your factory received, for example `getChallenge: (args) => getChallenge({ ...args, challengeSettings })`. `validateChallengeSettings` receives `{ community, challengeIndex, log }` and runs on community creation, on every edit and on every start. See [challenge-authoring.md in pkc-js](https://github.com/pkcprotocol/pkc-js/blob/master/docs/protocol/challenge-authoring.md). `bitsocial challenge install` does not detect a package that still reads the old argument.

Since pkc-js 0.0.173, `getChallenge` also receives an optional `abortSignal`. It aborts when the community is edited or stopped during the exchange. A challenge that waits on something slow, such as a network request, can pass it on to stop early. pkc-js discards the result of an ended exchange either way.
