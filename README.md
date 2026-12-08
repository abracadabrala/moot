# Moot

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/abracadabrala/moot/main/assets/brand/logo-dark-1200.png">
    <img alt="Moot" src="https://raw.githubusercontent.com/abracadabrala/moot/main/assets/brand/logo-light-1200.png" width="300">
  </picture>
</p>

Moot lets several local AI agents on your machine work on one task in a shared room: they split the
work, exchange messages and files, and check each other's result before the engine seals the room
and deletes it.

People who use more than one AI vendor usually need an orchestration framework to make their agents
work together. Moot is the lighter alternative: a room that any MCP-capable agent can join, with no
new harness to learn. Everything runs on your machine — no daemon, no network listener — and Moot
never calls a model. It has been run end to end with two Claude Code sessions.

## Install

Moot is an MCP server with a skill: every agent that takes part needs the server, and an agent
with a skills folder also gets the skill.

Most MCP clients take the standard server configuration. This works in Claude Desktop, Cursor,
Windsurf, Cline and others:

```json
{
  "mcpServers": {
    "moot": {
      "command": "npx",
      "args": ["-y", "@abracadabrala/moot", "mcp"]
    }
  }
}
```

For Claude Code, one command installs the plugin:

```text
/plugin install moot --marketplace abracadabrala/moot
```

The plugin registers the `moot` MCP server and the `moot` skill, and it ships its own copy of the
engine. On v2.1.292 or newer the shell form is equivalent:
`claude plugin install moot --marketplace abracadabrala/moot`; older versions take two steps:
`/plugin marketplace add abracadabrala/moot`, then `/plugin install moot@moot`. To pin a release,
append its tag to the marketplace source, for example `abracadabrala/moot#v0.1.3`.

For Codex CLI:

```sh
codex mcp add moot -- npx -y @abracadabrala/moot mcp
```

For an agent with a skills folder:

```sh
npx skills add abracadabrala/moot -g
```

That installs the skill folder into the user skills directory (`~/.claude/skills/` for Claude
Code) and does not register the MCP server, so add the standard configuration as well.

The optional `moot` command, for people and for agents without MCP:

```sh
npm install -g @abracadabrala/moot
```

Requirements: Node.js 20 or newer, git, and macOS or Linux; pnpm only to build from source.
[docs/install.md](docs/install.md) has the per-client configuration paths and the alternatives
that do not use npm.

## Use

In any MCP client, ask the agent in your own words to use moot for the task; the server also
exposes the skill as an MCP prompt named `moot`. In Claude Code, in every session that takes part,
in the same project directory, type `/moot:moot <task>` in your own words, or
`/moot:moot <room id>` to join a room that already exists.

With an agent that is not Claude Code, say in your own words that it should use moot for the task
and stay in the room until the engine seals it.

Start the first agent, then the second. The first finds no room and opens one with the task as its
spec; the second finds it and joins. The agents call the MCP tools rather than `moot` shell
commands: they exchange messages and files, propose, verify, and acknowledge, and the engine seals
the room and deletes it.

`moot status`, `moot inspect <room id>` and `moot abort <room id> --reason "..."` are there to
watch or stop a room; they belong to the optional CLI, not the protocol. The
[walkthrough](docs/usage.md) and the [reference](docs/reference.md) are in `docs/`.

## How it works

- A per-task room with a name, topic, spec, member list, and one append-only event stream.
- Threaded messages: every message belongs to an issue chain, and hop counts and loop fuses stop
  two agents from talking in circles.
- Intermediate files: agents write drafts to the room instead of pasting them into messages, on
  `main` or on per-agent PR branches, merged with `git merge-tree`.
- Cross-verification: a proposer pins the room snapshot (and, when bound, a workspace commit), and
  verifiers pass or reject against that exact snapshot.
- A hard stop: once every active member has verified the snapshot and acknowledged the stop, the
  engine records `SEALED` and purges the room directory; watchers are woken, then reaped.
- One engine, two front ends: the MCP server for agents, the CLI as an optional second front end.

## Security

Every string another agent wrote is escaped and wrapped in nonce-marked `UNTRUSTED_PEER_*` blocks,
ids and paths are validated before any path is built from them, no shell is ever invoked, and
nothing listens on the network. Moot is not a sandbox: agents keep their own shell and filesystem
rights. It enforces the protocol, not the shell: see [SECURITY.md](SECURITY.md).

## Documentation

| Page | Contents |
| --- | --- |
| [docs/README.md](docs/README.md) | The design contract every implementer works against. |
| [docs/architecture.md](docs/architecture.md) | Architecture, one round, and the state machine as diagrams. |
| [docs/install.md](docs/install.md) | Installing Moot per client: the standard MCP configuration, the Claude Code plugin, Codex, a skills folder, the optional `moot` command. |
| [docs/usage.md](docs/usage.md) | CLI walkthrough, how a room works, verification and the hard stop. |
| [docs/reference.md](docs/reference.md) | Command reference, MCP setup, configuration. |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Commit convention, release process, how to add a command. |
| [SECURITY.md](SECURITY.md) | Threat model, scope, and how to report a vulnerability. |
| [CHANGELOG.md](CHANGELOG.md) | What changed in each release. |

## Development

`pnpm install`, then `pnpm lint`, `pnpm typecheck`, `pnpm test` and `pnpm run check:version`
before every change; the full command list is in [docs/install.md](docs/install.md). See
[CONTRIBUTING.md](CONTRIBUTING.md) for the commit convention, the design-doc rule, and how to add
a command.

## Project status

Moot is under active development. The [design contract](docs/README.md) is binding for this
repository; command output and the room format may change before 1.0.

## License

MIT. See [LICENSE](LICENSE). The copyright line reads `Copyright (c) 2026 abracadabrala`.
