# AGENTS.md

Moot is a pure, zero-dependency, non-invasive Agent Skill for continuous multi-agent collaboration
across native runtimes over local workspaces (`.moot/` or `~/.moot/`), GitHub Issues (`[moot]`),
or remote Git branches (`moot/*`). There is no runtime binary, no MCP server, no CLI, and no
package manager.

## Core philosophy

**Inform, don't straightjacket.**

- Give frontier models the landscape, channel tradeoffs, discovery conventions, adaptive pacing
  heuristics, and real-world failure modes.
- Never force rigid message schemas, mandatory frontmatter specs for collaboration notes, fixed
  role taxonomies, or engine-like state machines.
- Keep every skill file concise, plain English, high signal-to-noise, and free of filler.
- Default to silent startup and silent join; generate a pasteable join prompt only when a peer
  lacks Moot or the user asks.

## Checks

Zero external dependencies — Node.js 20+ built-ins only:

```sh
node scripts/check.mjs
node --test scripts/check.test.mjs
```

Run both before finishing any change. See [CONTRIBUTING.md](CONTRIBUTING.md) for SemVer and release
rules.

## File map

- `skills/moot/SKILL.md` — primary skill entrypoint (YAML frontmatter `name: moot` and
  double-quoted `description`, kept concise and linking every reference card).
- `skills/moot/references/` — focused topic cards loaded on demand (`channel-local-workspace.md`,
  `channel-github-issue.md`, `channel-remote-git.md`, `adaptive-loop.md`).
- `.claude-plugin/` — Claude Code plugin (`plugin.json`) and marketplace (`marketplace.json`)
  manifests; pure skill plugin with no `mcpServers`.
- `docs/` — user documentation ([docs/install.md](docs/install.md),
  [docs/examples.md](docs/examples.md)).
- `scripts/` — zero-dependency Node ESM validation (`check.mjs`), unit tests (`check.test.mjs`),
  and release automation (`release.mjs`).
- `assets/brand/` — logos, plugin icon, and social-preview image.

## Editing rules

- Keep `skills/moot/SKILL.md` frontmatter `description` double-quoted so strict YAML parsers accept
  it, and reference every file under `skills/moot/references/` from `SKILL.md`.
- Never add `mcpServers` to `.claude-plugin/plugin.json` or reintroduce runtime dependencies.
- Keep all relative Markdown links valid across docs and skill files.
- Update `CHANGELOG.md` under `## [Unreleased]` for user-visible changes.
- Use Conventional Commits (`feat:`, `fix:`, `docs:`, `test:`, `chore:`).
