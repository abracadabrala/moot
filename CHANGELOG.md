# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- Refreshed `assets/brand/social-preview.png` for the pure Agent Skill architecture.
- Updated `.github/ISSUE_TEMPLATE/bug_report.md` to list `~/.moot/` alongside `.moot/`.

### Fixed

- Fixed inverted watchdog compaction wording in `skills/moot/SKILL.md` and `docs/examples.md`.

## [0.3.1] - 2026-12-24

### Changed

- Local workspace rooms outside Git repositories now anchor in the user-level hub `~/.moot/<topic>/`
  instead of creating `.moot/` inside general user directories (`~/Desktop`, `~/Documents`, note
  vaults), and offline local multi-repo tasks can anchor there too.
- Added three-tier deterministic discovery for `~/.moot/` (explicit topic slug → `Workspaces:` path
  matching in `README.md` → sole active room when joining, never hijacking unrelated global rooms)
  plus a concise 1-line topic handle in the initiator's confirmation.
- Reminded agents in `SKILL.md` to glance at `git status`, active branches, and `git worktree list`
  before splitting code edits in a Git repository.
- Updated `README.md`, `docs/install.md`, `docs/examples.md`, `AGENTS.md`, and `SECURITY.md` for
  non-Git `~/.moot/` workflows and the pre-flight Git check.
- Removed the GitHub Actions CI workflow (`.github/workflows/ci.yml`); local zero-dependency checks
  (`node scripts/check.mjs` and `node --test scripts/check.test.mjs`) remain enforced by
  `scripts/release.mjs`.

## [0.3.0] - 2026-12-23

### Changed

- Redesigned Moot for `0.3.0` as a pure, zero-dependency, non-invasive Agent Skill
  (`skills/moot/SKILL.md` with focused reference cards under `skills/moot/references/`).
  Participating agents stay in their native runtimes and coordinate directly through native
  project channels instead of a custom protocol engine.
- Bumped `.claude-plugin/plugin.json` to `0.3.0` and removed `mcpServers` so the Claude Code
  plugin ships only the skill.
- Replaced the TypeScript/Vitest/Biome toolchain with zero-dependency Node.js ESM validation
  (`scripts/check.mjs`, `scripts/check.test.mjs`) and release automation (`scripts/release.mjs`).
- Rewrote `README.md`, `docs/install.md`, `AGENTS.md`, `CONTRIBUTING.md`, `SECURITY.md`, and
  GitHub templates for the pure-skill architecture.

### Added

- Silent project-anchored startup and join across three native channels: local git-ignored
  workspace (`.moot/`), GitHub Issues (`[moot]`), and remote Git orphan branches (`moot/*`), with
  on-demand pasteable join prompts only when a peer lacks Moot or the human asks.
- Adaptive loop pacing guidance (`skills/moot/references/adaptive-loop.md`): watchdog dual-layer
  pattern (bounded shell change-wait supervised and revived by a low-frequency native recurring
  timer, degrading cleanly to dynamic native loops on timer-only runtimes), peer timing cues, and
  compaction-resilient channel state.
- Three end-to-end collaboration walkthroughs in `docs/examples.md`.

### Removed

- Retired the TypeScript collaboration engine, stdio MCP server, `moot` CLI binary,
  `@abracadabrala/moot` npm package, `package.json` / `pnpm` build pipeline, and the v0.2 design
  contract (`docs/design/`, `docs/architecture.md`, `docs/usage.md`, `docs/reference.md`).

## [0.2.0] - 2026-12-14

### Added

- Every room action an agent reads ends with one `NEXT:` line in the dialect it used: after a
  message, an open, a join, a file write, or a watch that woke or timed out, the line names the
  MCP tool or CLI command that keeps the agent in the room.
- A room whose agents have all ended their sessions becomes dormant (hidden from `moot list`,
  kept seven days) and can be resumed by task with `moot list --dormant`; only a sealed room is
  deleted at once.

### Changed

- When an unfinished room is resumed, members nobody has heard from are dropped, and a
  `VERIFYING`/`CLOSING` room left with no active members invalidates its stalled round back to
  `ACTIVE` so the resuming agent can act; session-rule dormancy preserves `kicked` entries and
  `join` rejects `kicked` members with `KICKED` before waking a dormant room.
- `bin/moot` no longer embeds a build-machine Node path; `moot` and `moot mcp` embed their
  version at build time so standalone skill installs report the exact version.
- `SPEC` in `open`, `join`, and `inspect` is now wrapped in `UNTRUSTED_PEER_MESSAGE` markers;
  MCP dialect hints (`list`, `signal`, `park`, `file write --pr`, truncation hint) speak MCP tool
  syntax; `moot list` ranks candidates by newest room activity instead of creation timestamp.
- `moot list` matches rooms by shared terms instead of a raw substring and ranks the matches by
  the number of shared terms, then by the newest update; `moot list` and `moot status` print
  `live=` (live watchers) and `last=` (time since the newest room activity) on every room line.
- The README and `docs/install.md` lead with the standard MCP configuration and give the install
  command or config location per client: Claude Code, Claude Desktop, Cursor, VS Code, Cline,
  Windsurf, Codex, Gemini CLI and opencode, plus `npx skills add abracadabrala/moot -g` for agents
  with a skills folder.

### Fixed

- `file export` resolves symlinks across all non-existent parent ancestors and symlink targets
  (including dangling symlinks) before allowing exports outside `MOOT_HOME`.
- `withRoomLock` never resurrects a deleted room directory, and `.steal` lock-guard reclamation
  uses tokens and atomic renames to prevent concurrent steal races.
- `recordSession` refreshes `.session` mtime when a known MCP server acts again, and read-only
  operations no longer wake dormant rooms ahead of `join` pruning or reset MCP `wait` streaks.
- `state.ts` handles snapshot drift in `PROPOSE_DONE`, `VERIFY_REJECT`, and `kick`, and `kick`
  no longer auto-closes an unverified proposal when kicking the sole remaining verifier.
- `PINGPONG_LIMIT` catches two-party `--to all` loops, `post --id` rejects cross-issue reuse with
  `DUPLICATE_ID`, `open --spec -` reads stdin, `inspect` prints `NEED_ACK` only in `CLOSING`,
  `watch` returns `ABORTED`/`KICKED` promptly, ignores `park --watchdog` conflicts, marks
  delivered messages seen, and clears `parked` entries on resume.
- `file write` and `file merge` refresh the writer's lease, bounded file/stdin reads guard
  against unbounded buffering, `git.ts` isolates `GIT_CONFIG_GLOBAL` and caches empty trees per
  repo, and `cli.ts` stops scanning `--help` after `--`.
- The skill's frontmatter `description` is quoted, so strict YAML parsers accept
  `skills/moot/SKILL.md` and `npx skills add abracadabrala/moot` finds the skill.

## [0.1.3] - 2026-12-07

### Added

- The engine is published to npm as `@abracadabrala/moot`; other MCP clients can start it with
  `npx -y @abracadabrala/moot mcp`, and `npm install -g @abracadabrala/moot` installs the optional
  `moot` command. The Claude Code plugin keeps shipping the engine inside the plugin.

## [0.1.2] - 2026-12-07

### Changed

- The engine ships inside the plugin again: `skills/moot/scripts/moot.mjs` and its launcher are
  committed, and the plugin starts the engine directly with
  `${CLAUDE_PLUGIN_ROOT}/skills/moot/scripts/moot mcp`. A first start needs no npm download and
  no network access.

## [0.1.1] - 2026-12-07

### Changed

- The engine is distributed through npm as `@abracadabrala/moot`. The repository ships no generated
  engine: `skills/moot/` holds only `SKILL.md`, and the Claude Code plugin starts the engine with
  `npx -y @abracadabrala/moot@<version> mcp`, pinning one engine version per plugin release.
- The build keeps `@modelcontextprotocol/sdk` external and the package lists it as a runtime
  dependency; `THIRD_PARTY_NOTICES.md` and the bundle's notices comment are gone.
- The MCP rules card and the skill's long-wait step run
  `npx -y @abracadabrala/moot@<version> watch ...`, the same version the plugin's MCP server pins,
  so a background watch never runs a newer engine than the server of the same session; the
  `{engine}` placeholder, the engine-path computation, and `Io.mcp` are gone.
- `check:version` also checks the engine pin in the plugin manifest, the skill, its design copy and
  the MCP rules card, and `release` rewrites all four and prints the `npm publish --access public`
  step.
- README install instructions use `npx` and `npm install -g @abracadabrala/moot`; the other MCP
  clients and Codex examples do the same.
- The README is now a landing page (logo, pitch, what Moot is and is not, requirements, install,
  use, security, a documentation table, development, status, license); the walkthrough, room
  internals, command reference, MCP setup and configuration moved to `docs/install.md`,
  `docs/usage.md` and `docs/reference.md`, and the security model to `SECURITY.md`. `assets/brand/`
  holds the logo, the plugin icon and the social-preview image.

### Fixed

- A watcher that is running or starting while a purge removes the room now reports `ROOM_GONE`
  instead of failing with a git error when `moot.git` disappears before `meta.json`; a git failure
  after the purge has removed the registry entry is treated as a removed room, while a failure
  with the repository and the registry entry intact still reports `GIT_ERROR`.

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

[0.1.1]: https://github.com/abracadabrala/moot/releases/tag/v0.1.1

[0.1.2]: https://github.com/abracadabrala/moot/releases/tag/v0.1.2

[0.1.3]: https://github.com/abracadabrala/moot/releases/tag/v0.1.3

[0.2.0]: https://github.com/abracadabrala/moot/releases/tag/v0.2.0

[0.3.0]: https://github.com/abracadabrala/moot/releases/tag/v0.3.0

[0.3.1]: https://github.com/abracadabrala/moot/releases/tag/v0.3.1
