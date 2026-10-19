# Headless CLI (sync core without Obsidian)

`dist/s3sync-cli.cjs` runs the plugin's own sync core (`plan.ts`, `sync.ts`, `s3.ts`, `merge.ts`,
`filter.ts`, `manifest.ts`) over a plain directory, so service vaults can sync with S3 on a server
without Obsidian open. Nothing of the core is copied or changed: `esbuild.cli.mjs` bundles
`src/cli/main.ts` for Node and aliases `obsidian` to `src/cli/shim-obsidian.ts`. The protocol
(manifest, ancestors, tombstones, lock, conflict sidecars, 3-way merge) is therefore the plugin's code
byte for byte; the plugin keeps running on other devices against the same bucket.

## Obsidian API actually used by the core

| API | Used by | Headless implementation |
|-----|---------|-------------------------|
| `TFile` (`instanceof`, `path`, `stat.mtime/size`) | plan, sync | shim class; `FsVault` returns instances |
| `normalizePath` | plan, sync | shim, same normalisation as Obsidian |
| `Notice` | sync | shim, forwarded to a log handler |
| `requestUrl` | s3 | shim over `fetch` |
| `vault.getFiles / getAbstractFileByPath / readBinary / createBinary / modifyBinary / modify / trash / delete / createFolder` | plan, sync | `src/cli/fs-vault.ts` |
| `String.prototype.contains` | sync | polyfill in the shim |

`main.ts`, `modal.ts`, `settings.ts` (UI) are not imported by the CLI. Types only: `App`.

## Usage

```
make cli-plan  VAULT=/path/to/vault      # show the plan, change nothing
make cli-sync  VAULT=/path/to/vault      # one run; exit 0 ok, 1 sync errors, 2 usage/config
make cli-watch VAULT=/path/to/vault INTERVAL=300
make cli-sync  VAULT=... ARGS="--prefix X --apply-deletions"
make test-e2e                            # real S3, test prefix only
```

Settings: flags > `S3SYNC_*` env > `<vault>/.obsidian/plugins/simple-s3-sync/data.json` (the
plugin's own `settings` object). Keys are read from env or data.json only (never flags, to keep them
out of `ps`) and are never printed. Include/exclude patterns, merge strategy and tombstone retention
are taken from data.json as the plugin uses them. `node dist/s3sync-cli.cjs --help` lists everything.

## Decisions

**Device id.** Default `headless-<hostname>`; data.json's `deviceName` (e.g. `office`) is deliberately
not inherited. The name goes into the advisory lock, `lastUpdatedBy` and conflict sidecar names
(`note.conflict-<device>-<ts>.md`); sharing it with the Obsidian instance of the same vault would let
the headless run override that instance's lock ("same device = own stale lock") and make sidecars
ambiguous. Override with `--device`/`S3SYNC_DEVICE`.

**State (cached manifest).** Stored in `<vault>/.obsidian/plugins/simple-s3-sync/headless-state.json`
(`--state` to move it), *not* in data.json. Reasons: Obsidian rewrites data.json from its in-memory
copy on every settings/sync save, so concurrent writers would lose each other's updates; and the
headless cached manifest belongs to a different device id. The state records its S3 target
(`endpoint|bucket|prefix`); a mismatch refuses to run (a foreign cached manifest would plan phantom
deletions) until `--reset-state`. `.obsidian` is hidden and excluded, so the file is never synced.
Writes are atomic (tmp + rename); one CLI process per state file (pid lock file).

**Opening the same vault later in Obsidian.** The plugin's own cached manifest in data.json is then
older than the disk. That is safe: files the headless run pulled/pushed differ from the plugin's
cache but match the remote by sha256, so the plugin plans no-ops or hash-equal updates; real
local-only edits still upload. Do not run the CLI and the plugin at the same moment on one vault
(see risks); stop one of them.

**Deletions.** The plugin has no deletion setting; it has two modes: auto-sync defers deletions
(`applyDeletions:false`), manual sync applies them after confirmation. Headless defaults to the safe
auto-sync mode (deletions counted as `deferredDeletions`, not executed either way) and
`--apply-deletions` enables both directions. Local removal goes to `<vault>/.trash/` (never a hard
delete); empty folders are cleaned up like the plugin does; non-empty folders are never removed.

**Vault view.** Like Obsidian, hidden entries (`.obsidian`, `.trash`, `.git`, any dotfile) and
symlinks are not part of the vault. Paths escaping the vault root are refused.

**Plan first.** As `BackgroundSync`: compute the plan, and on an empty plan return without taking the
S3 lock (so a quiet cron tick never flashes a lock at other devices).

## Risks

* Concurrent run with an open Obsidian on the same vault: the S3 lock protects the bucket, but both
  sides write the same local files and keep separate cached manifests. Run headless only on vaults
  that Obsidian does not have open (the intended case: server-side service vaults).
* Windows: untested. Paths are normalised to `/`; reserved names and long paths are not handled.
* Clock/mtime: change detection uses sha256, mtime is only a pre-filter, same as the plugin.
* Node >= 20 (global `fetch`). The bundle is built, not published; `dist/` is gitignored.
* Clock skew between hosts can make the stale-manifest guard (`assertManifestNotStale`) refuse a run.

## Tests

* `test/cli/*.test.ts` (part of `make test`): fs vault, shim, config resolution, state store.
* `test/e2e/headless.e2e.ts` (`make test-e2e`): two devices on temp dirs against real S3 under
  `headless-test/<timestamp>/`: upload, fresh pull, no-op resync, 3-way merge, conflict sidecar,
  binary keep-both, deferred and applied deletions, exclude filters, lock released; the prefix is
  deleted in `afterAll`. Skipped without credentials (`S3SYNC_*` env or the machine profile file
  `S3_CONFIG`, default `/home/stac/dev/.config/s3/s3.json`). Never uses a production prefix.
