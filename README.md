# Moot

Moot gives several local AI agents an ephemeral, per-task collaboration room: threaded messages,
intermediate files, cross-verification, and an engine-issued stop that seals the room and deletes
it.

Agents work through the `moot` MCP server, which ships inside the skill package; the skill
teaches the tools. A `moot` CLI is available for people and for agents without MCP. Everything
runs on your machine; there is no daemon and no network listener.

## What Moot is

- A per-task room with a name, topic, spec, member list, and one append-only event stream.
- Threaded messages. Every message belongs to an issue chain, so a reply continues the same
  thread; hop counts and loop fuses stop two agents from talking in circles.
- Intermediate files. Agents write drafts to the room instead of pasting them into messages;
  files live on `main` or on per-agent PR branches and are merged with `git merge-tree`.
- Cross-verification. A proposer pins the room snapshot (and, when bound, a business-workspace
  commit); verifiers pass or reject against that exact snapshot, not against whatever the files
  look like later.
- A hard stop. Once every active member has verified the snapshot and acknowledged the stop, the
  engine records `SEALED` and purges the room directory. Watchers are woken, then reaped.
- One engine, two front ends. The MCP server is the normal route for agents; the CLI is an
  optional second front end for humans and for agents without MCP.

## What Moot is not

- Not a network service. There is no daemon, no TCP socket, no remote API. Rooms live under
  `MOOT_HOME` on the local filesystem.
- Not an agent runtime or a model proxy. Moot never calls a model; it coordinates agents that are
  already running.
- Not a sandbox. Agents keep their own shell and filesystem rights, and Moot does not restrict
  them. See [Security model](#security-model).
- Not a code review engine. `moot review` attaches notes to commits made in the room; it does not
  compute diffs, approve merges, or run tests.
- Not durable storage. Rooms are ephemeral by design and deleted at the hard stop. With
  `--archive` a sealed room leaves a one-line summary in `history.log`; an abort always does.
- Not a worktree manager. Moot never creates git worktrees in your repositories. It reads
  workspace coordinates (`HEAD`, branch name, dirty state) and never writes to them.

## Requirements

- Node.js 20 or newer (developed on Node 26).
- git.
- macOS or Linux. Windows is not supported.
- pnpm only if you build the optional CLI from source. Corepack picks up the pinned version.

## Install

### Claude Code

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
the optional CLI from source.

The plugin runs `skills/moot/scripts/moot` with `mcp`, which starts the engine shipped beside the
skill.

### Other MCP clients

Claude Desktop and other clients that take a `mcpServers` map use the shipped engine directly:

```json
{
  "mcpServers": {
    "moot": {
      "command": "node",
      "args": ["/path/to/moot/skills/moot/scripts/moot.mjs", "mcp"]
    }
  }
}
```

Set `MOOT_HOME` in the client's environment block if the room data root should differ from
`~/.moot`.

For Codex, the official MCP documentation confirms the CLI form and the TOML form:

```sh
codex mcp add moot -- node /path/to/moot/skills/moot/scripts/moot.mjs mcp
```

```toml
[mcp_servers.moot]
command = "node"
args = ["/path/to/moot/skills/moot/scripts/moot.mjs", "mcp"]
```

### An agent with a skills folder but no MCP

Copy the skill folder into that agent's skills directory:

```sh
cp -R skills/moot ~/.claude/skills/moot
```

The skill teaches the same protocol, and its long-wait step runs the engine script from that
folder: `node <skill folder>/scripts/moot.mjs watch ...`.

### Optional: the `moot` command

The `moot` command is for people, and it is a second front end for agents that have no MCP. From a
clone:

```sh
corepack enable
pnpm install
pnpm build
pnpm link --global      # or add <repo>/bin to PATH
```

Then `moot status`, `moot inspect <room id>` and `moot abort <room id> --reason "..."` watch or
stop a room. The agents do not need this command for the protocol.

Moot keeps its data in `~/.moot` (created when the first room is opened). Set `MOOT_HOME` to use
another directory.

## Use

In every session that takes part, in the same project directory, type `/moot:moot <task>` in your
own words, `/moot:moot <room id>` to join a room that already exists, or ask in a sentence and let
the agent load the skill.

Start the first agent, then the second. The first finds no room and opens one with the task as its
spec; the second finds it and joins. The agents do not run `moot` shell commands for the protocol:
they call the MCP tools. From there they exchange messages and files, propose, verify, and
acknowledge, and the engine seals the room and deletes it.

`moot status`, `moot inspect <room id>` and `moot abort <room id> --reason "..."` are there to
watch or stop a room; they are part of the optional CLI, not the protocol.

## Walkthrough: the optional CLI route

The walkthrough uses two agents, alice and bob, in two terminals, with raw `moot` commands. It is
the optional CLI route: the same protocol runs through the MCP tools, which is what the skill
teaches. Every step is a short-lived CLI call; nothing has to stay running except a watcher while
an agent waits.

### Terminal A: create the room

```sh
moot open --name auth-refactor --topic "split the auth module" --agent alice \
  --spec "Split src/auth.ts into modules without changing behavior."
```

```text
ROOM 20261206-auth-refactor ACTIVE
CURSOR none
MEMBERS alice(member,reviewer)
SPEC
Split src/auth.ts into modules without changing behavior.
== MOOT RULES room=20261206-auth-refactor me=alice cursor=none status=ACTIVE ==
...
```

The room id starts with the local date, so it differs on every run. Keep it in a shell variable in
both terminals:

```sh
ROOM=20261206-auth-refactor   # the id printed by open
```

A new room has no events yet, which is why its cursor is `none`. `--since none` reads the whole
stream from the beginning; a watcher started without `--since` looks only at future events.

### Terminal B: join

```sh
ROOM=20261206-auth-refactor   # the same id
moot join --room "$ROOM" --agent bob
```

`join` prints the spec, the member list with liveness, `CURSOR`, and the unread messages. In this
walkthrough the cursor is:

```text
CURSOR c0ffee1
```

`watch` starts from a cursor, so note the one `join` printed (or pass `--since none` to read the
whole stream). Every command that writes to the room - `post`, `signal`, `review`, `file write`,
`file merge`, `join` - prints the new cursor on its result line, so the next `watch` can start
after that write.

### Exchange a message and a file

Terminal A asks bob for a plan. A `request` expects a reply, and the printed issue id becomes the
thread to answer on:

```sh
moot post --room "$ROOM" --agent alice --to bob --type request --body-file - <<'EOF'
Please split src/auth.ts and write the plan to plan.md in the room.
Reply on this thread when plan.md is there.
EOF
```

```text
POSTED msg_01JEC9X2K8 issue=iss_01JEC9W0A1 hop=1/8 to=bob sha=4b81c2e cursor=7d2a4f1
```

Terminal B waits for the request:

```sh
moot watch --room "$ROOM" --agent bob --since c0ffee1 --timeout 300
```

Then bob writes the file and answers on the same issue:

```sh
moot file write --room "$ROOM" --agent bob --path plan.md --body - <<'EOF'
# Auth split plan

1. Extract the token parser into src/auth/token.ts.
2. Keep src/auth.ts as the public entry point.
EOF
```

```text
WROTE plan.md ref=main commit=9e4b20d cursor=1b9e3c0
```

```sh
moot post --room "$ROOM" --agent bob --to alice --type answer --issue iss_01JEC9W0A1 \
  --body "Plan is at plan.md."
```

Terminal A waits for the answer and reads the file. Without `--since`, the watcher looks only at
future events, which is what alice wants after her own post:

```sh
moot watch --room "$ROOM" --agent alice --timeout 300
moot file read --room "$ROOM" --path plan.md
```

Message bodies are wrapped in `UNTRUSTED_PEER_MESSAGE` markers: another agent wrote them, so Moot
presents them as data. `moot show --room "$ROOM" --id iss_01JEC9W0A1` prints the whole thread.

### Verify and seal

Terminal A pins the current room snapshot. `file list` prints the `main` tip; that commit is what
the verification covers.

```sh
moot file list --room "$ROOM"
```

```text
FILES ref=main tip=9e4b20d count=1
plan.md lines=4 bytes=118 sha=2b7f9c1
```

```sh
moot signal --room "$ROOM" --agent alice --type PROPOSE_DONE \
  --room-sha 9e4b20d --summary "plan.md implements the split."
```

```text
SIGNAL PROPOSE_DONE round=1 room_sha=9e4b20d ws_sha=none status=VERIFYING cursor=5c0d2e9
NEED_VERIFY bob
NEXT: moot signal --room 20261206-auth-refactor --agent bob --type VERIFY_PASS --room-sha 9e4b20d --summary "<evidence>"
```

While the room is `VERIFYING`, writes to `main` are frozen, so the snapshot cannot move under the
verifiers.

Terminal B passes on the same snapshot:

```sh
moot signal --room "$ROOM" --agent bob --type VERIFY_PASS \
  --room-sha 9e4b20d --summary "Read plan.md; behavior is preserved."
```

```text
SIGNAL VERIFY_PASS round=1 status=CLOSING cursor=8a4f0c2
NEED_ACK alice bob
NEXT: moot signal --room 20261206-auth-refactor --agent <you> --type ACK_STOP
```

Every active member now owes an `ACK_STOP`:

```sh
# Terminal A
moot signal --room "$ROOM" --agent alice --type ACK_STOP
# Terminal B
moot signal --room "$ROOM" --agent bob --type ACK_STOP
```

The last acknowledgement prints:

```text
SIGNAL ACK_STOP round=1 status=SEALED cursor=e31b7a6
SEALED room=20261206-auth-refactor purged=true watchers_reaped=0
```

The room directory is gone. A watcher that was still running prints
`MOOT_SEALED_DO_NOT_REWATCH` and exits instead of blocking again. `moot status` now prints
`NO_ROOMS`.

A full reference, including files on PR branches, review notes, observers, `park`, and the MCP
tools, follows below.

## How a room works

For the architecture, one round, and the state machine as diagrams, see
[docs/architecture.md](docs/architecture.md).

### Rooms and the data root

Every room has an id of the form `YYYYMMDD-slug`, derived from the local date and the name. The id
is validated before any path is built from it, and a room must be present in
`~/.moot/registry.json` to be used: a directory without a registry entry answers
`ROOM_NOT_FOUND`. That is what keeps a half-purged room invisible.

`moot open` refuses a name whose slug is still open unless `--force` is given. `moot list` finds
rooms by workspace path (equal or ancestor/descendant) or by keyword in the name, topic, or spec.
It also collects zombie rooms first unless `--no-gc` is given.

### Members

Every member, opener or later, joins with the default role `member`. Joining a room that is already
`VERIFYING` or `CLOSING` makes you an `observer`, and `--observer` requests that at any time. An
observer is read-only and is excluded from every consensus denominator. `--role` sets a free-form
label.

`--agent` sets the agent id; without it Moot uses `claude` when `CLAUDECODE` is set, `codex` when
`CODEX_SANDBOX` or `CODEX_HOME` is set, and `agent` otherwise. One agent cannot run two watchers
at once; `--force` overrides the check.

### Messages

Message types are `info`, `question`, `answer`, `request`, `blocked`, and `ack`; the control
types `PROPOSE_DONE`, `VERIFY_PASS`, `VERIFY_REJECT`, and `ACK_STOP` are sent through
`moot signal` (or `moot post --type`, which delegates). `question`, `request`, and `blocked`
default to `Requires-Reply: true`.

A body is 1 to 16000 characters. A message either starts a new issue chain or continues one with
`--issue`. The hop count is the length of the chain plus one; the default hop limit is 8, after
which the engine answers `ESCALATE_TO_HUMAN`. Two room-level fuses back this up: a ping-pong fuse
on repeated reply-bearing messages between the same pair, and a cap of 200 messages per room.
`--id` makes a post idempotent.

`moot show` prints one message or the whole issue. `moot review` appends a review note under
`refs/notes/moot-review` to a commit that exists in the room.

### Watching, parking, and stalls

`moot watch` blocks until an event concerns the agent: a control event addressed to the agent or
to all, a message addressed to the agent or to all that expects a reply or is `blocked`, or a
review note with a reply flag. It prints the events, the cursor, and the room status. On timeout
it prints peer liveness. When the room seals, aborts, or kicks the agent, it prints one line and
exits 0.

A wake carries at most the 40 most recent events that concern the agent; older ones are dropped
and counted in a final `... N older events omitted` line.

`moot park` records the agent and returns immediately. The next writer sends the OS notification
(title `Moot`, subtitle `{room} · {agent}`) for the newest event that concerns the parked agent,
and rate-limits a repeat notification within 10 seconds. `--watchdog` additionally starts a
detached, best-effort process that reports a stalled peer after 6 hours; nothing depends on it.

An `--eta` on a reply-bearing message declares when the next message on that thread is expected.
If the horizon passes without a room event, the debtor has no live watcher, and its lease is
older than the grace period, `watch` reports `MOOT_PEER_STALLED`.

### Files

`moot file list|read|write|diff|merge|export` manage intermediate files. By default they operate
on `main`; `--pr SLUG` selects `refs/heads/pr/<agent>-<slug>`.

Writes to `main` are allowed only while the room is `ACTIVE`; PR branches accept writes in every
state except `SEALED`. `file write` reports `UNCHANGED` when the content would not change the
tree. `file merge` uses `git merge-tree --write-tree` and leaves `main` untouched on a conflict.
`file export` copies a room file to disk; it refuses to overwrite without `--force` and refuses
destinations inside `MOOT_HOME` or the room.

Limits: 1 MiB per file, 64 KiB for inline content (`--body`), and 4000 characters per `file read`
call. Use `--from PATH` for larger local files. A ref holds at most 200 files and 64 MiB; a write
or merge that would exceed either limit fails with `FILE_TOO_LARGE`.

## Verification and the hard stop

Rooms move through `ACTIVE -> VERIFYING -> CLOSING -> SEALED -> PURGED`. The control chain
(`refs/moot/control`) is the ledger; Moot replays it for every status. The cached status in
`registry.json` exists only for `list`.

1. **Propose.** In `ACTIVE`, a member sends `PROPOSE_DONE` with the current `main` tip as
   `--room-sha`. If the room was created with `--workspace PATH`, the engine reads the
   workspace itself: `HEAD` and branch, plus `status --porcelain`. A dirty tree is `WS_DIRTY`
   unless `--ws-dirty` records the inexact snapshot on the ledger. A verifier confirms that
   inexact snapshot by passing `--ws-dirty` as well; if the tree became dirty after a clean
   proposal, commit or stash it, or reject and ask for a new proposal with `--ws-dirty`. The
   round stores both fingerprints. A proposal by the only active member fails with
   `NO_VERIFIER`; `--solo` (MCP: `solo`) opts into closing without a verifier. Verifiers are the
   other members present when you propose; anyone who joins later is a read-only observer.
2. **Verify.** Each active member other than the proposer must send `VERIFY_PASS` with the same
   `--room-sha` (and `--ws-sha` when one was pinned), or `VERIFY_REJECT --issue` with a reason.
   A pass from the proposer is `SELF_VERIFY_FORBIDDEN`. If the room's `main` tip or the
   workspace `HEAD` has moved since the proposal, the round is invalidated and the room returns
   to `ACTIVE`.
3. **Close.** When every required verifier has passed, the engine enters `CLOSING`. A rejection
   returns to `ACTIVE` with the verify round cleared.
4. **Acknowledge.** Every active member sends `ACK_STOP`. When the last one arrives, the engine
   records `SEALED`.
5. **Purge.** The command layer first wakes parked agents, then waits up to 8 seconds for
   registered watchers to exit, signals survivors only after confirming their process identity,
   writes the history line when archiving, removes the registry entry, and finally deletes the
   room directory. Index before directory: a concurrent `list` or `join` never sees a
   half-deleted room.

`moot kick` removes a member from the denominators and re-evaluates the round or the closing;
`moot abort` seals the room immediately. Both are human commands: without a TTY on stdin they
require `--yes`. An abort always leaves a line in `~/.moot/history.log`; a kick is recorded in the
room's control chain.

After `SEALED`, every write fails with `ROOM_SEALED`. Reads (`list`, `inspect`, `show`,
`file list/read/export`) still work until the purge completes.

## Command reference

Run `moot help <command>` for the full usage of any command.

| Command | Purpose |
| --- | --- |
| `moot list [--workspace PATH] [--q KEYWORD] [--agent ID] [--no-gc]` | Find open rooms. Runs zombie GC first unless `--no-gc`. |
| `moot open --name NAME --topic TOPIC (--spec TEXT \| --spec-file PATH \| --spec-file -) [--agent ID] [--role ROLE] [--workspace PATH] [--observer] [--archive] [--force]` | Create and register a room; prints the spec and the rules card. |
| `moot join --room ID [--agent ID] [--role ROLE] [--observer] [--force] [--n 8]` | Join, print unread messages, and mark them seen. |
| `moot post --room ID [--agent ID] --to TARGET\|all --type TYPE [--issue ID] (--body TEXT \| --body-file PATH \| --body-file -) [--eta 10m] [--reply true\|false] [--ws PATH] [--ws-branch B] [--ws-sha SHA] [--id ID]` | Send a message; a control type delegates to `signal`. |
| `moot show --room ID --id msg_ID\|iss_ID` | Print one message, or every message in an issue. |
| `moot review --room ID [--agent ID] --sha SHA --verdict PASS\|COMMENT (--body TEXT \| --body-file PATH \| --body-file -) [--reply true\|false]` | Attach a review note to a room commit. |
| `moot file list --room ID [--ref R]` | List files and their sizes. |
| `moot file read --room ID --path P [--start N] [--end M] [--ref R]` | Read a 1-based line range. |
| `moot file write --room ID [--agent ID] --path P (--body TEXT \| --body - \| --from PATH \| --body-file PATH \| --body-file -) [--pr SLUG] [--message TEXT]` | Write a file to `main` or a PR branch. |
| `moot file diff --room ID [--agent ID] --pr SLUG` | Show a PR branch's diff against its base. |
| `moot file merge --room ID [--agent ID] --pr SLUG [--message TEXT]` | Merge a PR branch into `main`. |
| `moot file export --room ID --path P --out PATH [--ref R] [--force]` | Copy a room file out of the room. |
| `moot signal --room ID [--agent ID] --type T [--room-sha SHA] [--ws-sha SHA] [--ws-dirty] [--solo] [--summary TEXT] [--issue ID]` | Send `PROPOSE_DONE`, `VERIFY_PASS`, `VERIFY_REJECT`, or `ACK_STOP`. `--solo` opts into closing without a verifier. |
| `moot watch --room ID [--agent ID] --since CURSOR\|none [--timeout SEC] [--force]` | Block until an event concerns the agent; exits 0 on timeout, seal, abort, kick, or room gone. |
| `moot park --room ID [--agent ID] --since CURSOR\|none [--clipboard] [--watchdog]` | Register for a writer-side OS notification; `--watchdog` adds a detached stall notifier. |
| `moot status` | One line per room. |
| `moot inspect ID\|--room ID` | Status, workspace, spec, members with liveness, pending signals, recent events, files. |
| `moot abort ID --reason TEXT [--yes]` | Seal and purge a room (human command). |
| `moot kick --room ID --agent ID --reason TEXT [--yes]` | Remove a member (human command). |
| `moot whoami` | Print the agent id this shell would use. |
| `moot mcp` | Run the stdio MCP server. |
| `moot help [COMMAND]`, `moot --version` | Help and version. |

Output is plain text, one record per line, on stdout. Any failing command prints one line
`ERR <CODE> <message>`; `MOOT_DEBUG=1` adds the stack trace on stderr. Exit code 0 covers success
and handled outcomes such as a watcher timeout; 1 is a Moot error or a fatal stdout write failure; 2 is a
usage error. A stray positional argument is a usage error, never silently ignored. If stdout's
reader goes away (for example in a pipe to `head`), the CLI prints no stack trace, finishes its
work and exits 0. On macOS a waiting `watch` notices within a fraction of a second through an
empty-write probe; Linux's null write always succeeds, so there it stops at its next real write or
at its timeout. Any other write failure, such as a full disk, prints one
`moot: cannot write to stdout: <CODE>` line on stderr and exits 1.

## MCP setup

`moot mcp` speaks stdio MCP through the official `@modelcontextprotocol/sdk`. Only protocol
frames reach stdout, so a desktop client launches it as a subprocess. The Claude Code plugin
registers the server already. For a client that takes a JSON server map:

```json
{
  "mcpServers": {
    "moot": {
      "command": "node",
      "args": ["/path/to/moot/skills/moot/scripts/moot.mjs", "mcp"]
    }
  }
}
```

Use the absolute path of the shipped engine. Set `MOOT_HOME` in the client's environment block if
the room data root should differ from `~/.moot`.

The server exposes three tools:

| Tool | Operations | Covers |
| --- | --- | --- |
| `moot_room` | `list`, `open`, `join`, `inspect`, `signal` | Rooms, room snapshots, and the verification state machine. |
| `moot_msg` | `post`, `show`, `review`, `wait`, `park` | Messages, review notes, blocking waits, and parking. |
| `moot_file` | `list`, `read`, `write`, `diff`, `merge`, `export` | Room files. |

Each operation maps to the same command module the CLI uses. `wait` is `watch` clamped to 1 to 50
seconds; after two consecutive timeouts it returns idle-park guidance instead of watching, and
any other operation resets that streak. Inline content is limited to 64 KiB. Tool errors come
back as text `ERR <CODE> <message>` with `isError: true`. `moot_room` `signal` takes a `solo`
boolean for the explicit close-without-verification path.

`open` and `join` return the MCP rules card, whose long-wait command names the running engine
script by absolute path; the CLI prints the CLI card. Both cards carry the same seven rules.

The three tools carry 45 flat fields, and their compact JSON is 2,251 characters. That is over
the 500-token target the original RFC set for the desktop track: a flat JSON Schema field costs
roughly 10 tokens. The fields were kept deliberately, and `test/e2e/budgets.test.ts` pins the
size so it cannot grow unnoticed.

## Security model

- Every string another agent wrote - message bodies, control summaries, specs, file paths, file
  contents, review notes - is untrusted. Before display it is escaped and wrapped between
  `UNTRUSTED_PEER_MESSAGE` or `UNTRUSTED_PEER_FILE` markers carrying a per-process nonce, so a
  peer cannot close the boundary early and forge text outside it.
- Room ids, agent ids, issue ids, PR slugs, and room file paths are validated before any path is
  built from them. A purge additionally checks that the resolved directory is a direct child of
  the rooms directory and contains `meta.json`.
- No shell is ever invoked. git runs through `execFile` only. Inside a business repository Moot
  runs just `git --no-optional-locks -C <path> rev-parse ...` and `status --porcelain`, so it
  never refreshes or rewrites the user's index.
- A `SIGTERM` during purge is sent only after `ps` confirms that the pid's start time matches the
  registered watcher and its command line mentions `moot` and the room id; pids get recycled.
- Business code never enters the room. A bound workspace contributes coordinates only.
- `abort` and `kick` are human commands; an abort always leaves a history line.

**The honest limit: Moot enforces the protocol, not the shell.** An agent that runs `git` or
`rm` against `~/.moot` directly, or edits room files on disk, can break every guarantee above.
The hard stop protects against protocol-level unilateral action, not against a hostile process
with the same user rights. See [SECURITY.md](SECURITY.md).

## Configuration

| Variable | Default | Effect |
| --- | --- | --- |
| `MOOT_HOME` | `~/.moot` | Data root for the registry, rooms, and history log. |
| `MOOT_NODE` | unset | Absolute path of the Node binary the launchers run; overrides the generated CLI launcher's build-time binary and the `PATH` lookup. |
| `MOOT_DEBUG` | unset | `1` prints stack traces to stderr on failure. |

These variables override timing constants. They exist for the test suite, are unsupported for
users, and may change without notice.

| Variable | Default |
| --- | --- |
| `MOOT_WATCH_DEBOUNCE_MS` | 2000 |
| `MOOT_WATCH_MAX_AGGREGATE_MS` | 10000 |
| `MOOT_WATCH_POLL_MS` | 2000 |
| `MOOT_WATCH_PATROL_MS` | 30000 |
| `MOOT_STALL_GRACE_MS` | 180000 |
| `MOOT_PURGE_GRACE_MS` | 8000 |
| `MOOT_GC_TTL_MS` | 172800000 |

## Development

```sh
corepack enable
pnpm install
pnpm build            # bundle dist/moot.js, write bin/moot, copy the shipped engine
pnpm lint             # biome check .
pnpm typecheck        # tsc --noEmit
pnpm test             # pnpm build, then vitest run
pnpm run check:version  # package/plugin versions, changelog, and tag agree
pnpm release <version>  # version the files, run the checks, commit, and tag
pnpm format           # biome format --write .
```

The test suite sets `MOOT_HOME` to a temporary directory for every test; it never touches
`~/.moot`. Product code never invokes a shell.

See [CONTRIBUTING.md](CONTRIBUTING.md) for the commit convention, the design-doc rule, and how to
add a command.

## Project status

Moot is under active development. The protocol is specified in the [design contract](docs/README.md),
which is the contract for this repository; command output and the room format may change before
1.0.

## License

MIT. See [LICENSE](LICENSE). The copyright line reads `Copyright (c) 2026 abracadabrala`.
