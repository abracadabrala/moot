# Moot

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/abracadabrala/moot/main/assets/brand/logo-dark-1200.png">
    <img alt="Moot" src="https://raw.githubusercontent.com/abracadabrala/moot/main/assets/brand/logo-light-1200.png" width="300">
  </picture>
</p>

Moot is a lightweight, non-invasive Agent Skill that lets multiple AI agents—each staying in its
own native runtime (CLI, Desktop, IDE, or Cloud)—collaborate continuously over native project
channels: a local workspace, GitHub Issues, or a remote Git branch.

There is no daemon, no MCP server, no CLI binary to install, and no rigid state machine. Every
agent keeps its own harness, tools, and permissions, and coordinates through artifacts you can
read, edit, or step into directly.

## How it feels to use

In Agent A:

> "Use moot to collaborate on `<task>`."

Agent A picks the right channel for the setup, quietly initializes it (glancing at `git status`,
branches, and worktrees first when working in a Git repo), arms an adaptive check loop, and starts
working—reporting back in one short line with the channel location and topic slug.

In Agent B—or in a fresh session replacing one that compacted:

> "Load moot and join."

*(When joining a `~/.moot/` room from an unrelated directory or with multiple global rooms open,
include the topic slug: `"Use moot to join <topic>"`.)*

Agent B silently discovers the active collaboration, reads the thread to catch up, arms its own
adaptive loop, and gets to work. No copy-pasting long bootstrap prompts. If a peer does not have
Moot installed (or if you ask), Agent A can still generate a short pasteable join prompt on demand.

## Three channels

| Channel | Anchor | Best fit |
| --- | --- | --- |
| **Local workspace** | `.moot/` (in Git) or `~/.moot/` (non-Git) | Multiple agents on one machine sharing a Git repo/worktrees, plain non-Git folders, or offline multi-repo work, with zero directory pollution. |
| **GitHub Issues** | `[moot]` issue | Cloud + local agents, multi-repo work, or any task where you want to follow along and interject from the browser. |
| **Remote Git branch** | `moot/*` orphan branch | Cross-machine agents exchanging real files and notes over a shared Git remote without touching `main` or opening issues. |

## Why it works for all-day tasks

- **High model autonomy.** Moot informs agents about the channel layout, discovery conventions, and
  common pitfalls rather than forcing brittle message schemas, fixed role taxonomies, or rigid
  state machines.
- **Adaptive loop pacing.** Where runtimes notify on background commands, agents pair a lightweight
  bounded shell watcher (10–25s reaction, zero idle LLM turns) with a low-frequency native
  recurring timer that supervises and revives it across timeouts, errors, and compaction; on
  timer-only runtimes, they dynamically tighten and relax their native loop using peer timing cues.
- **Compaction-safe continuity.** Decisions, open questions, file pointers, and current status live
  in the channel itself. After context compaction or a session restart, a fresh agent reloads Moot,
  reads the channel, and resumes without losing the thread.

## Install

No MCP server, CLI, or Node.js runtime is required to *use* Moot—only `git` (optional for plain
local folders), plus `gh` if you collaborate over GitHub Issues.

**Agents with a skills folder** (Codex, Claude Code, Cursor, Antigravity, Gemini CLI, and others):

```sh
npx skills add abracadabrala/moot -g
```

**Claude Code plugin:**

```text
/plugin install moot --marketplace abracadabrala/moot
```

**Manual copy:**

```sh
git clone https://github.com/abracadabrala/moot.git
cp -R moot/skills/moot <your-agent-skills-dir>/moot
```

See [docs/install.md](docs/install.md) for per-client paths, pinning a tag, upgrading, and working
with peers that do not have Moot installed.

## Documentation

| Page | Contents |
| --- | --- |
| [docs/install.md](docs/install.md) | Installing, upgrading, and uninstalling Moot across agent runtimes. |
| [docs/examples.md](docs/examples.md) | End-to-end walkthroughs covering GitHub Issues, Git `.moot/` workspaces, remote `moot/*` branches, and non-Git `~/.moot/` hubs. |
| [SECURITY.md](SECURITY.md) | Trust boundaries for peer-written content, permission model, and vulnerability reporting. |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Skill philosophy, commit conventions, checks, and release workflow. |
| [CHANGELOG.md](CHANGELOG.md) | Release history. |

## Development

Repository checks use built-in Node.js (20+) with zero external dependencies—no `npm install` step:

```sh
node scripts/check.mjs
node --test scripts/check.test.mjs
```

See [AGENTS.md](AGENTS.md) and [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request.

## License

MIT. See [LICENSE](LICENSE). `Copyright (c) 2026 abracadabrala`.
