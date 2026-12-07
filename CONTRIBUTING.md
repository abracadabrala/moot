# Contributing to Moot

Thanks for helping. Moot is a small tool with a strict contract; this page lists what a change
must satisfy. Agents editing this repository should read [AGENTS.md](AGENTS.md) first; it is the
short file map and hard-rule guide.

## Ground rules

- **[The design contract](docs/README.md) is binding.** Signatures, error codes, output formats,
  invariants, and static texts are binding. If you believe the design is wrong, open an issue
  with the proposed decision first. A deviation must be documented there (section 14 records the
  ones already agreed); the code and the document must not drift apart silently.
- **Conventional Commits.** Examples: `feat: add moot show`, `fix(watcher): drop stale pids on
  patrol`, `docs: explain the hard stop`, `test: cover snapshot drift`, `chore: bump biome`.
- **SemVer.** Before 1.0, a patch carries bug fixes and every change that leaves the room
  protocol as it was: packaging and distribution (including how the engine is started),
  documentation, tests, and the wording of the skill and the rules cards. A minor carries a new
  capability or a change to what a caller sends or receives: CLI flags and output, MCP tool
  fields, error codes, room events, and the room format on disk. There is no major version
  before 1.0. Pre-releases such as `0.2.0-rc.1` exist only when other people need to try a
  build. `1.0.0` is the promise that the interface is stable. The changelog follows Keep a
  Changelog.
- Node.js 20 or newer and pnpm.

## Set up

```sh
corepack enable
pnpm install
pnpm build
```

## Before you send a change

```sh
pnpm lint
pnpm typecheck
pnpm test
```

`pnpm test` builds the CLI first, then runs vitest. Unit tests import modules from `src/`;
end-to-end tests spawn the built CLI through `test/helpers.ts`, which gives every test a temporary
`MOOT_HOME`. No test may touch the real `~/.moot`.

Format with `pnpm format`.

## Releasing

`pnpm run check:version` fails unless `package.json` and `.claude-plugin/plugin.json` carry the
same valid version, every engine start the plugin or the skill triggers pins that same version as
`@abracadabrala/moot@<version>` (the plugin's `mcpServers.moot.args`, `skills/moot/SKILL.md`,
`docs/design/11-static-texts.md` and `src/core/rules.ts`), and the changelog matches the tag state:
an untagged `HEAD` needs a `## [Unreleased]` section, and a tagged `HEAD` needs a top released
section `## [<version>] - YYYY-MM-DD`.

`pnpm release <version>` refuses an invalid or lower version, an existing `v<version>` tag, and a
dirty working tree. It rewrites both manifests, repins the engine version in those four places,
moves `Unreleased` into the dated section, runs `lint`, `typecheck`, `test` and `check:version`,
then commits the six files and creates the annotated tag `v<version>`. It never pushes or
publishes. After it prints the tag, push `main` and the tag, then publish the package yourself:

```sh
npm publish --access public
```

Publishing needs an npm login and 2FA. `prepack` builds `dist/` and `bin/` into the package; the
repository itself commits no generated engine.

The plugin's `version` field in `.claude-plugin/plugin.json` is what makes an update reach users.
A release that does not change it leaves every installed copy on the cached version.

## Adding a command

1. Create `src/commands/<name>.ts` (or extend the subcommand switch in `src/commands/file.ts` for
   a file operation). Export `run(argv: string[], io: Io): Promise<number>`. Parse with
   `parseArgs` and `assertKnownOpts`; throw `MootError` for expected failures; write user-facing
   lines through `io.out`.
2. Register the command in `src/cli.ts`: add it to `COMMANDS`, add a one-line entry to
   `PUBLIC_COMMANDS` unless it is internal, and add its static usage to `COMMAND_HELP`.
3. If MCP clients should reach it, map it in `src/mcp/server.ts` to the same `run` function. Do
   not write a second implementation of the protocol.
4. Add tests. Cover the happy path and at least one failure code; e2e tests should exercise the
   built binary when process behavior matters.
5. Add the command to the reference table in [docs/reference.md](docs/reference.md), and update the
   [design contract](docs/README.md) if the contract changes.
6. Add a line under `Unreleased` in `CHANGELOG.md`.

## Code rules worth repeating

- Never invoke a shell from product code. git goes through `execFile` (`src/core/git.ts`).
- Every string another agent wrote is untrusted. Pass it through `wrapUntrusted` before display.
- Every room mutation happens inside the room lock, and lock order is room lock, then registry
  lock.
- Multi-ref writes land in one `git update-ref --stdin` transaction.
- Ids are validated before they are used to build paths.

## Pull requests

Keep a change focused. Describe the problem and the approach, link the issue it closes, and list
the commands you ran. New behavior needs a test; a protocol change needs a design-contract update.

Report security issues privately, as described in [SECURITY.md](SECURITY.md), not in a public
issue.
