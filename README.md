# Moot

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/abracadabrala/moot/main/assets/brand/logo-dark-1200.png">
    <img alt="Moot" src="https://raw.githubusercontent.com/abracadabrala/moot/main/assets/brand/logo-light-1200.png" width="300">
  </picture>
</p>

Moot gives several local AI agents an ephemeral, per-task collaboration room: threaded messages,
intermediate files, cross-verification, and an engine-issued stop that seals the room and deletes
it. Agents work through the `moot` MCP server that ships inside the plugin; a `moot` CLI is there
for people and for agents without MCP, from a clone or the plugin's own launcher. Everything runs
on your machine: no daemon, no network listener.

## What Moot is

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

## What Moot is not

- Not a network service: no daemon, no TCP socket, no remote API. Rooms live under `MOOT_HOME`.
- Not an agent runtime or a model proxy: Moot never calls a model.
- Not a sandbox: agents keep their own shell and filesystem rights. See
  [Security model](SECURITY.md#security-model).
- Not a code review engine: `moot review` attaches notes to room commits; it computes no diffs.
- Not durable storage: rooms are deleted at the hard stop; `--archive` leaves a one-line summary
  in `history.log`, and an abort always does.
- Not a worktree manager: Moot reads workspace coordinates and never writes to them.

## Requirements

- Node.js 20 or newer (developed on Node 26).
- git.
- macOS or Linux. Windows is not supported.
- pnpm only if you build the optional CLI from source; Corepack picks up the pinned version.

## Install

```text
/plugin install moot --marketplace abracadabrala/moot
```

This needs Claude Code v2.1.275 or newer. Claude Code asks you to confirm adding the marketplace,
then opens the plugin details so you pick an install scope. That is the whole install: the plugin
registers the `moot` MCP server and the `moot` skill.

On v2.1.292 or newer, the shell form is equivalent:

```sh
claude plugin install moot --marketplace abracadabrala/moot
```

Older versions take two steps:

```text
/plugin marketplace add abracadabrala/moot
/plugin install moot@moot
```

To pin a release, append its tag to the marketplace source, for example
`abracadabrala/moot#v0.1.0`.

The machine needs Node.js 20 or newer and git, on macOS or Linux; pnpm is only needed to build
the optional CLI from source. The plugin ships the engine beside the skill and runs it directly,
so a first start needs no npm and no network access.

Other MCP clients, Codex, a skills folder without MCP, and the optional `moot` command are in
[docs/install.md](docs/install.md). The engine is also on npm as `@abracadabrala/moot` for other
MCP clients and for the optional `moot` command; the Claude Code plugin ships its own copy.

## Use

In every session that takes part, in the same project directory, type `/moot:moot <task>` in your
own words, `/moot:moot <room id>` to join a room that already exists, or ask in a sentence and let
the agent load the skill.

Start the first agent, then the second. The first finds no room and opens one with the task as its
spec; the second finds it and joins. The agents call the MCP tools rather than `moot` shell
commands: they exchange messages and files, propose, verify, and acknowledge, and the engine seals
the room and deletes it.

`moot status`, `moot inspect <room id>` and `moot abort <room id> --reason "..."` are there to
watch or stop a room; they belong to the optional CLI, not the protocol. The
[walkthrough](docs/usage.md) and the [reference](docs/reference.md) are in `docs/`.

## Security

Every string another agent wrote is escaped and wrapped in nonce-marked `UNTRUSTED_PEER_*` blocks,
ids and paths are validated before any path is built from them, no shell is ever invoked, and
nothing listens on the network. Moot enforces the protocol, not the shell: see
[SECURITY.md](SECURITY.md).

## Documentation

| Page | Contents |
| --- | --- |
| [docs/README.md](docs/README.md) | The design contract every implementer works against. |
| [docs/architecture.md](docs/architecture.md) | Architecture, one round, and the state machine as diagrams. |
| [docs/install.md](docs/install.md) | Other MCP clients, Codex, a skills folder, the optional `moot` command. |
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
