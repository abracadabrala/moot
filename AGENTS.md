# AGENTS.md

Moot is a local multi-agent collaboration engine: ephemeral rooms with threaded messages, shared
files, cross-verification, and an engine-issued hard stop. It ships a Claude Code plugin that
contains the skill, the engine bundle with its stdio MCP server, and an optional CLI; the
[design contract](docs/README.md) is the normative contract.

## Setup and checks

```sh
corepack enable
pnpm install
pnpm build
pnpm lint
pnpm typecheck
pnpm test
pnpm run check:version
```

`pnpm test` builds first, then runs Vitest. See [CONTRIBUTING.md](CONTRIBUTING.md) for the full
contribution rules and the [design contract](docs/README.md) for the binding design.

## Hard rules

- Product code never invokes a shell; git goes through `execFile` in `src/core/git.ts`.
- Every string another agent wrote is untrusted; pass it through `wrapUntrusted` before display.
- Every room mutation happens inside the room lock; lock order is room lock, then registry lock.
- Multi-ref writes land in one `git update-ref --stdin` transaction.
- Ids are validated before any path is built from them.
- No test may touch the real `~/.moot`; use the temporary `MOOT_HOME` from `test/helpers.ts`.
- Never hand-edit generated files (`dist/`, `bin/`, `skills/moot/scripts/moot.mjs`); run
  `pnpm build`.

## File map

- `src/core/` — paths, locks, git, stream, rooms, messages, state, files, watchers, purge.
- `src/commands/` — one CLI command per file; each exports `run(argv, io)`.
- `src/mcp/` — the stdio MCP server; it maps tools to the same command `run` functions.
- `skills/moot/` — the agent skill and the engine it ships (`SKILL.md`, and the launcher and built
  bundle under `scripts/`).
- `assets/brand/` — the logo, plugin icon and social-preview images.
- `scripts/` — build, version, and release tooling.
- `test/unit/` — module tests; `test/e2e/` — tests that spawn the built CLI.
- `docs/design/` — the normative design, indexed by `docs/README.md`; `docs/architecture.md` —
  non-normative diagrams; `docs/install.md`, `docs/usage.md`, `docs/reference.md` — the user
  documentation the README links to.

## Before you change the contract

1. Read the design file that governs the area.
2. Update the design file and CHANGELOG.md in the same change.
3. Add or update a test.
4. Use Conventional Commits.
