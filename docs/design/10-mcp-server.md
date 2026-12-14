# 10. MCP server

Part of the Moot design contract. Index: [docs/README.md](../README.md).

`moot mcp` speaks stdio MCP through `@modelcontextprotocol/sdk`, using the low-level request handlers so the tool list is a byte-stable constant. Nothing but protocol frames may reach stdout. Tool errors are returned as text `ERR <CODE> <message>` with `isError: true`.

Three tools. `additionalProperties: false`, `required: ["op"]`. Only `op` and the listed ambiguous fields carry descriptions; every other field is a plain string (or boolean for `observer`, `dormant`, `ws_dirty`, `solo`, `reply`, `force`, `notify`; integer for `start`, `end`, `timeout`).

| Tool | `op` values | Fields |
| --- | --- | --- |
| `moot_room` | `list`, `open`, `join`, `inspect`, `signal` | `room`, `agent`, `role`, `observer`, `name`, `topic`, `spec`, `workspace`, `q`, `dormant`, `type`, `room_sha`, `ws_sha`, `ws_dirty`, `summary`, `issue`, `solo` |
| `moot_msg` | `post`, `show`, `review`, `wait`, `park` | `room`, `agent`, `issue`, `to`, `type`, `body`, `eta`, `reply`, `id`, `sha`, `verdict`, `since`, `timeout`, `notify`, `ws` |
| `moot_file` | `list`, `read`, `write`, `diff`, `merge`, `export` | `room`, `agent`, `path`, `start`, `end`, `content`, `from`, `pr`, `out`, `ref`, `force` |

Descriptions (exact):
- `moot_room`: `Moot rooms: list, open, join, inspect, signal (PROPOSE_DONE/VERIFY_PASS/VERIFY_REJECT/ACK_STOP).`
- `moot_msg`: `Moot messages: post, show, review, wait (blocks briefly), park (OS notification on the next relevant event).`
- `moot_file`: `Moot room files: list, read (line range), write, diff, merge, export.`
- `op`: `Operation to perform.`
- `since`: `Cursor from the last join or watch.`
- `pr`: `PR branch slug, without the agent prefix.`
- `ref`: `main or pr/<agent>-<slug>.`

`dormant` is the optional boolean of `op=list`: `true` passes `--dormant`, so awake and dormant rooms are listed together and an interrupted task is findable by its key words.

Each server process picks one default agent id at startup: `<resolveAgent()>-<4 lowercase hex digits>`, the digits from `randomBytes(2).toString('hex')`. A tool call that omits `agent` passes this id as `--agent` to the matching command for every op that accepts an agent — `moot_room` `list`, `open`, `join`, `inspect`, `signal`; `moot_msg` `post`, `show`, `review`, `wait`, `park`; all six `moot_file` operations. On `list` it only changes the `JOIN:` hint. An explicit `agent` in the call always wins. The id is fixed for the life of the process, so two MCP sessions of the same tool join as two members instead of colliding on `claude` or `codex`.

Every `Io` the server creates carries `sessionPid: process.pid`. A command that resolves one room and a member agent appends that pid to the agent's session file (or refreshes its mtime), so the room has a live session while the server process runs. Non-readonly commands wake a dormant room under the room lock; `join` wakes it too (and is the only way into a room whose member list the session rule emptied). When the process exits, GC can mark a room whose non-kicked members all have ended sessions dormant (DESIGN 6).

The handlers map each call to the matching command's `run(argv, io)` with a collecting `Io`; there is no second implementation of the protocol. MCP specifics: `wait` clamps `timeout` to 1..50 s and enforces the idle streak (stored atomically under the room lock) — after two consecutive `TIMEOUT` results the next `wait` returns `IDLE_PARK_REQUIRED` without watching, and only a successful non-readonly operation or `park` (`open`, `join`, `signal`, `post`, `review`, `park`, `file write`, `file merge`) resets the streak; inline `content`/`body` is limited to 64 KiB; and `moot_file write` rejects passing both `content` and `from` (`USAGE`).

`open` and `join` append the MCP rules card ([section 11](11-static-texts.md)), not the CLI card. The server fills the card's `{engine}` placeholder with the absolute path of the engine script it is running from (`process.argv[1]`), so the printed long-wait command is runnable from the plugin cache, a global install, or a clone. The CLI keeps the CLI card.

The compact `tools/list` payload is 2280 characters. It is a static constant; the budget test pins the size so it cannot grow unnoticed.

The server declares the `prompts` capability and serves one prompt, `moot`. Its description is the `description` line of `skills/moot/SKILL.md`, and it takes one optional string argument, `request`, described as `Room id, task, or both` (`required: false`). `prompts/get` returns one user message whose text is the skill body — everything after the frontmatter, trimmed — followed by a blank line and `Request: <request>` when the argument is given. The prompt text is embedded at build time: `scripts/build.mjs` loads `.md` files with esbuild's text loader, `src/mcp/server.ts` imports `skills/moot/SKILL.md`, and the frontmatter description and the body are parsed from that string. The engine is one self-contained file wherever it is copied, so `prompts/get` always answers and there is no missing-skill-file path. The prompt does not change the `tools/list` payload.
