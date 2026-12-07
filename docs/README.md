# Moot design contract

Moot gives several local AI agents (CLI agents with a shell, desktop agents through MCP) an ephemeral, per-task collaboration room: threaded messages, intermediate files, cross-verification, and a hard, engine-issued stop that deletes the room.

These files are the contract every implementer works against. The original RFC-001 (kept outside the repository) is the source of the architecture; [14-decisions.md](design/14-decisions.md) lists every place where the design tightens, fills a gap in, or deviates from it. Where the design and the RFC disagree, the design wins.

These files keep the section numbers of the single design document they replace, so a code comment that says DESIGN 4.1 means [04-conventions.md](design/04-conventions.md), subsection 4.1.

## User documentation

- [install.md](install.md) — installing Moot per client: the standard MCP configuration, the Claude Code plugin, Codex, a skills folder, and the optional `moot` command.
- [usage.md](usage.md) — the CLI walkthrough, how a room works, verification and the hard stop.
- [reference.md](reference.md) — command reference, MCP setup, configuration.
- [architecture.md](architecture.md) — non-normative overview with diagrams.

## How to read this document

| Task | Sections |
| --- | --- |
| Add or change a command | [9 (Commands and output)](design/09-commands-and-output.md) and [13 (Tests and acceptance)](design/13-tests-and-acceptance.md) |
| Change the MCP tools | [10 (MCP server)](design/10-mcp-server.md) |
| Change the state machine or wake rules | [7 (State machine)](design/07-state-machine.md) and [8 (Wake rules)](design/08-wake-rules.md) |
| Change static texts such as the skill or the rules cards | [11 (Static texts)](design/11-static-texts.md) |
| Change the data model | [5 (Data model — `src/types.ts`)](design/05-data-model.md) |
| Change a module interface | [6 (Core module interfaces)](design/06-core-modules.md) |
| Review the security rules | [12 (Security rules)](design/12-security-rules.md) |
| Record a decision or deviation | [14 (Decisions: gaps in RFC-001 and deviations from it)](design/14-decisions.md) |

## Files

1. [Repository rules](design/01-repository-rules.md) — open-source hygiene, required files, license.
2. [Layout and file ownership](design/02-layout.md) — the repository tree and the rule that each module has one owner.
3. [Toolchain and build](design/03-toolchain-and-build.md) — Node, TypeScript, pnpm, the build, the launchers, and the scripts.
4. [Global conventions](design/04-conventions.md) — identifiers, locks, git, errors, output, time, untrusted text, and test hooks.
5. [Data model](design/05-data-model.md) — the canonical types in `src/types.ts`.
6. [Core module interfaces](design/06-core-modules.md) — the binding signatures of the core modules.
7. [State machine](design/07-state-machine.md) — the control chain, fold rules, and signal rules.
8. [Wake rules](design/08-wake-rules.md) — wake decisions, the watcher algorithm, liveness, and stalls.
9. [Commands and output](design/09-commands-and-output.md) — every CLI command and its exact output.
10. [MCP server](design/10-mcp-server.md) — the three tools, the prompt, and per-process agent ids.
11. [Static texts](design/11-static-texts.md) — `skills/moot/SKILL.md` and the CLI and MCP rules cards.
12. [Security rules](design/12-security-rules.md) — path, process, git, and content guarantees.
13. [Tests and acceptance](design/13-tests-and-acceptance.md) — the test layout and what must pass.
14. [Decisions](design/14-decisions.md) — gaps in RFC-001 and deviations from it.

For a non-normative overview with diagrams, see [architecture.md](architecture.md).
