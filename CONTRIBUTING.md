# Contributing to Moot

Thanks for helping. Moot is a pure, zero-dependency Agent Skill—every edit lives in Markdown,
plugin manifests, or tiny built-in Node.js verification scripts. Agents editing this repository
should read [AGENTS.md](AGENTS.md) first.

## Ground rules

- **Inform, don't straightjacket.** Skill edits should give agents clearer mental models, sharper
  tradeoffs, and real-world pitfall warnings—not rigid templates, fixed role taxonomies, or
  brittle state machines. Keep `skills/moot/SKILL.md` concise and put channel- or pacing-specific
  details in `skills/moot/references/`.
- **Zero dependencies.** Moot has no runtime binary, no MCP server, and no `package.json`.
  Repository checks and release tooling use only Node.js 20+ built-ins (`.mjs`).
- **Conventional Commits.** Examples: `feat(skill): refine worktree discovery`, `fix(check): catch
  unquoted skill description`, `docs: add cross-machine walkthrough`, `test: cover stale token
  scanner`, `chore(release): v0.3.0`.
- **SemVer.** Before `1.0.0`, a patch carries wording improvements, documentation fixes, and check
  script updates; a minor carries meaningful changes to discovery conventions, channels, pacing
  guidance, or skill layout. Pre-releases such as `0.4.0-rc.1` are used only when people need to
  test a draft. `1.0.0` marks a stable skill structure. [CHANGELOG.md](CHANGELOG.md) follows Keep a
  Changelog.

## Before you send a change

Requires Node.js 20 or newer (no install step):

```sh
node scripts/check.mjs
node --test scripts/check.test.mjs
```

`scripts/check.mjs` verifies:

- `.claude-plugin/plugin.json` and `.claude-plugin/marketplace.json` validity (valid semver,
  `name: "moot"`, icon/source paths exist, no `mcpServers`),
- `skills/moot/SKILL.md` frontmatter (`name: moot`, double-quoted `description`) and size budget,
- every file in `skills/moot/references/*.md` is referenced by `skills/moot/SKILL.md`,
- every relative Markdown link across docs and skill files points to an existing file or directory,
- active docs, templates, manifests, and skill files carry no stale v0.2 engine artifacts,
- `CHANGELOG.md` matches `.claude-plugin/plugin.json` and git `HEAD` tags.

## Releasing

`node scripts/check.mjs` accepts `## [Unreleased]` while `HEAD` is untagged, and requires a top
released section `## [<version>] - YYYY-MM-DD` once `HEAD` is tagged `v<version>`.

Cut a release with:

```sh
node scripts/release.mjs <version>
```

The script rejects an invalid or lower version, an existing `v<version>` tag, or a dirty working
tree. It updates `.claude-plugin/plugin.json` and `CHANGELOG.md`, runs `node scripts/check.mjs`
and `node --test scripts/check.test.mjs`, commits both files, and creates the annotated tag
`v<version>`. It never pushes; push the branch and tag yourself.

The `version` field in `.claude-plugin/plugin.json` is what signals plugin clients to pull an
update—a release that leaves it unchanged leaves installed copies on the cached version.

## Pull requests

Keep changes focused. Describe the real collaboration problem you hit, what changed, and how you
tested it across agent runtimes if applicable. Add or update unit tests in `scripts/check.test.mjs`
when changing `scripts/check.mjs` or `scripts/release.mjs`.

Report security issues privately as described in [SECURITY.md](SECURITY.md), not in a public
issue.
