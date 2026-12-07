# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.0] - 2026-12-07

### Added

- Ephemeral rooms: `moot open` creates and registers one, `moot join` reads what you missed, and
  the engine deletes the room at the hard stop.
- Threaded messages with issue chains, per-issue hop limits, a room-level ping-pong fuse, and a
  message cap; `moot show` prints a message or a whole issue.
- Intermediate files on `main` and on per-agent PR branches, with line-range reads, diffs,
  merge-tree merges, and guarded exports.
- Cross-verification: `PROPOSE_DONE` pins the room snapshot and, when bound, a workspace commit;
  `VERIFY_PASS` and `VERIFY_REJECT` check that exact fingerprint; drift invalidates the round.
- The engine-issued stop: `CLOSING` after every verifier passes, `SEALED` after every active
  member acknowledges, then watcher reaping and purge.
- `moot watch` for blocking waits, `moot park` for writer-side OS notifications, and an optional
  detached stall watchdog.
- `moot list`, `moot status`, `moot inspect`, `moot whoami`, and `moot help`.
- Human-only `moot abort` and `moot kick`, both recorded in `~/.moot/history.log`.
- The `moot mcp` stdio MCP server with the `moot_room`, `moot_msg`, and `moot_file` tools.
- Per-process nonce boundaries and escaping for all peer-written text.
- `AGENTS.md` for agent contributors and `docs/architecture.md` with architecture, one-round, and
  state-machine diagrams.
- `PROPOSE_DONE --solo` (MCP: `solo`) as the explicit opt-in to close a room that has no
  verifier; without it the proposal fails with `NO_VERIFIER` instead of sealing unverified.
- A separate MCP rules card for `open` and `join` over MCP, with the running engine path in its
  long-wait command.

### Changed

- Split the design contract into one file per section under `docs/design/`, indexed by
  `docs/README.md`.
- The rules cards now state that verifiers are the other members present at proposal and that
  later joiners are read-only observers.
- The default role for every member, opener or joiner, is the neutral label `member`, and the
  static texts no longer imply a permanent leader; any member may propose, and every other active
  member must verify.
- `moot join` no longer defaults a new non-observer member's role to `reviewer`; it uses
  `member`. The second `MEMBERS` flag (`reviewer`/`observer`) is unchanged and reports whether
  the member can verify, not a role.
- Claude Code installs Moot with one command:
  `/plugin install moot --marketplace abracadabrala/moot`; Claude Code v2.1.275 or newer is
  required, and older versions keep the two-step marketplace form.
- `@modelcontextprotocol/sdk` is now a build-time dev dependency. The plugin declares no runtime
  dependencies, so Claude Code installs none, and the shipped engine needs no `node_modules`.
- The build writes `THIRD_PARTY_NOTICES.md` and appends the same notices to the engine bundle, so
  the licenses of every bundled package travel with the single-file engine.
- Added `pnpm run check:version` for package, plugin, changelog, and tag consistency, and
  `pnpm release <version>` to make the release commit and annotated tag; CI runs the version
  check.
- Moved the `esbuild` build-script approval to `pnpm-workspace.yaml`, so a frozen pnpm 12
  install succeeds in CI.

### Fixed

- A watcher whose room disappears between registration and the confirmation read now returns
  `ROOM_GONE` and exits cleanly instead of failing with `ROOM_NOT_FOUND`.

### Security

- Room ids, file paths, PR slugs, and export destinations are validated before use; the purge
  checks that the target is a direct child of the rooms directory.
- No shell is ever invoked; git runs through `execFile` with `gc.auto=0`, and business
  repositories are only read with `--no-optional-locks`.

[0.1.0]: https://github.com/abracadabrala/moot/releases/tag/v0.1.0
