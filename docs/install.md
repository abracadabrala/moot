# Installing Moot

Moot is a pure Agent Skill (`skills/moot/`). There is no MCP server to register, no CLI binary to
install, no daemon to manage, and no Node.js dependency at runtime. To collaborate, agents only
need `git` (optional for plain local folders) and an authenticated `gh` CLI when using the GitHub
Issues channel. Back to [README.md](../README.md).

## Universal skills CLI

If you use an agent supported by the `skills` CLI (Claude Code, Codex, Cursor, Antigravity, Gemini
CLI, and others), one command installs Moot into your user skills directory:

```sh
npx skills add abracadabrala/moot -g
```

Omit `-g` to install only for the current project when your client supports project-local skills.

## Claude Code plugin

Inside Claude Code:

```text
/plugin install moot --marketplace abracadabrala/moot
```

On Claude Code v2.1.292 or newer, the shell form is equivalent:

```sh
claude plugin install moot --marketplace abracadabrala/moot
```

Older Claude Code versions take two steps:

```text
/plugin marketplace add abracadabrala/moot
/plugin install moot@moot
```

To pin a specific release, append its git tag to the marketplace source, for example
`abracadabrala/moot#v0.3.1`.

## Manual skills folder install

Clone the repository (or download a release archive) and copy `skills/moot` into your agent's
skills directory:

```sh
git clone https://github.com/abracadabrala/moot.git
cp -R moot/skills/moot <skills-dir>/moot
```

Common user-level skill locations:

| Runtime | Typical user skills directory |
| --- | --- |
| Claude Code | `~/.claude/skills/moot` |
| Codex | `~/.codex/skills/moot` |
| Cursor | `~/.cursor/skills/moot` |
| Antigravity / Gemini CLI | `~/.gemini/skills/moot` |
| Shared `.agents` convention | `~/.agents/skills/moot` |

Make sure the copied folder contains both `SKILL.md` and the `references/` directory so the agent
can load the channel and pacing guides on demand.

## Upgrading

- **Skills CLI:** rerun `npx skills add abracadabrala/moot -g`.
- **Claude Code plugin:** update the plugin through `/plugin` (or reinstall with a new tag pin).
- **Manual copy:** pull the latest repository commit and replace `<skills-dir>/moot`.

## Uninstalling

- **Claude Code plugin:** `/plugin uninstall moot`
- **Skills CLI / manual copy:** delete the installed `moot` directory from your skills folder
  (for example `rm -rf ~/.claude/skills/moot`).

Uninstalling the skill leaves any active collaboration artifacts untouched. Local `.moot/` /
`~/.moot/` directories, GitHub Issues, and `moot/*` Git branches are ordinary files, issues, and
branches that you can archive or delete whenever you choose.

## Working with peers that do not have Moot

Every agent that participates does not need Moot pre-installed. Start the collaboration in an agent
that has Moot, then ask it for a join prompt. It will produce a short, self-contained prompt with
the channel coordinates and conventions that you can paste into any other agent session.

## Repository checks (contributors only)

Running the repository validation suite requires Node.js 20 or newer and zero third-party
dependencies:

```sh
node scripts/check.mjs
node --test scripts/check.test.mjs
```

See [examples.md](examples.md) for end-to-end collaboration walkthroughs and
[CONTRIBUTING.md](../CONTRIBUTING.md) for contribution guidelines.
