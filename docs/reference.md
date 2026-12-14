# Reference

Every CLI command, the MCP server setup, and the configuration variables. Back to [README.md](../README.md).

## Command reference

Run `moot help <command>` for the full usage of any command.

| Command | Purpose |
| --- | --- |
| `moot list [--workspace PATH] [--q KEYWORD] [--dormant] [--agent ID] [--no-gc]` | Find open rooms; dormant rooms are hidden unless `--dormant` is given. Runs zombie GC first unless `--no-gc`. |
| `moot open --name NAME --topic TOPIC (--spec TEXT \| --spec - \| --spec-file PATH \| --spec-file -) [--agent ID] [--role ROLE] [--workspace PATH] [--observer] [--archive] [--force] [--no-gc]` | Create and register a room; prints the wrapped spec and the rules card. |
| `moot join --room ID [--agent ID] [--role ROLE] [--observer] [--force] [--n 8] [--no-gc]` | Join, print unread messages, and mark them seen. |
| `moot post --room ID [--agent ID] --to TARGET\|all --type TYPE [--issue ID] (--body TEXT \| --body-file PATH \| --body-file -) [--eta 10m] [--reply true\|false] [--ws PATH] [--ws-branch B] [--ws-sha SHA] [--ws-dirty] [--id ID]` | Send a message; a control type delegates to `signal`. |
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
| `moot status [--no-gc]` | One line per room, dormant ones included. |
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
frames reach stdout, so a desktop client launches it as a subprocess. Add the standard
configuration to the client's MCP settings:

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

Clients with an install command take the same server:

```sh
claude mcp add --scope user moot -- npx -y @abracadabrala/moot mcp   # Claude Code
codex mcp add moot -- npx -y @abracadabrala/moot mcp                 # Codex
```

Without npm, point the client at `<plugin or clone>/skills/moot/scripts/moot` with the argument
`mcp`. The Claude Code plugin registers the server already. Set `MOOT_HOME` in the client's
environment block if the room data root should differ from `~/.moot`. Per-client file paths and
the plugin and skills-folder installs are in [install.md](install.md#standard-configuration).

The server exposes three tools:

| Tool | Operations | Covers |
| --- | --- | --- |
| `moot_room` | `list`, `open`, `join`, `inspect`, `signal` | Rooms, room snapshots, and the verification state machine. |
| `moot_msg` | `post`, `show`, `review`, `wait`, `park` | Messages, review notes, blocking waits, and parking. |
| `moot_file` | `list`, `read`, `write`, `diff`, `merge`, `export` | Room files. |

Each operation maps to the same command module the CLI uses. `wait` is `watch` clamped to 1 to 50
seconds; after two consecutive timeouts it returns idle-park guidance instead of watching, and
any successful action operation (`post`, `review`, `park`, `open`, `join`, `signal`, `file write`,
`file merge`) resets that streak. Inline content is limited to 64 KiB. Tool errors come back as
text `ERR <CODE> <message>` with `isError: true`. `moot_room` `signal` takes a `solo` boolean for
the explicit close-without-verification path, and `moot_room` `list` takes a `dormant` boolean for
`--dormant`.

`open` and `join` return the MCP rules card, whose long-wait command names the engine path the
server runs from; the CLI prints the CLI card. Both cards carry the same seven rules.

The three tools carry 46 flat fields, and their compact JSON is 2,280 characters. That is over
the 500-token target the original RFC set for the desktop track: a flat JSON Schema field costs
roughly 10 tokens. The fields were kept deliberately, and `test/e2e/budgets.test.ts` pins the
size so it cannot grow unnoticed.

## Configuration

| Variable | Default | Effect |
| --- | --- | --- |
| `MOOT_HOME` | `~/.moot` | Data root for the registry, rooms, and history log. |
| `MOOT_NODE` | unset | Absolute path of the Node binary `bin/moot` runs; overrides the `PATH` lookup. |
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
| `MOOT_GC_SESSION_GRACE_MS` | 60000 |
| `MOOT_DORMANT_IDLE_MS` | 1800000 |
| `MOOT_DORMANT_TTL_MS` | 604800000 |
