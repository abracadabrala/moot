# 9. Commands and output

Part of the Moot design contract. Index: [docs/README.md](../README.md).

Every command module exports `run(argv: string[], io: Io): Promise<number>`. `--help` on any command prints its static help and exits 0. Outputs below are exact; `{...}` are substitutions.

**`moot list [--workspace PATH] [--q KEYWORD] [--dormant] [--agent ID] [--no-gc]`** — runs `gcZombies` first unless `--no-gc`. A room is a candidate when it matches by workspace (paths equal, or one is an ancestor of the other; rooms without a workspace never match by workspace) or by keyword terms. With neither filter every room is a candidate; with both, a room must match both — the two filters narrow. A room whose registry status is `SEALED` is never a candidate. A dormant room is not a candidate unless `--dormant` is given; with `--dormant`, awake and dormant rooms are listed together, still filtered and ranked the same way.

Keyword matching works on units. Normalize a text with NFKC and lowercase it; every run of CJK characters (Han, Hiragana, Katakana, Hangul) contributes its single character when the run has one, otherwise its overlapping two-character bigrams; every run of ASCII letters or digits contributes itself only when it has two or more characters; duplicate units collapse. A room's unit set is built from `name`, `topic` and `spec`. For a query, let `Q` be its deduplicated unit list and `matched` the number of units in `Q` that the room has. The room matches when `(Q.length <= 2 && matched === Q.length) || (matched >= 2 && matched / Q.length >= 0.34)`. A query with no usable unit (for example only punctuation) falls back to the case-insensitive substring test of `name`, `topic` and `spec`. Candidates are ranked by more matched units first, then by the most recent `updated_at`; ties keep id order.

Every room line carries three fields after `members=`: `live=` is the number of agents with a live watcher (pid alive and its `ps` identity still matches; an unknown identity counts as live, and a broken `meta.json` prints `live=0`), `last=` is the time since the newer of `meta.updated_at` and the committer date of the `refs/moot/stream` tip (a room without a stream or with an unreadable one uses `meta.updated_at`), and `dormant=yes|no` reports whether `meta.dormant_at` is set. `last=` prints `now` under 60 seconds, then `Nm`, `Nh` or `Nd`. Candidates are ranked by more matched units first, then by newest activity (`last`), then by id.

```
ROOMS 0
NO_ROOMS
HINT: moot open --help
```
```
ROOMS 1
MATCH 20261206-auth-refactor ACTIVE members=2 live=1 last=14h dormant=no ws=/Users/me/proj topic="auth refactor"
JOIN: moot join --room 20261206-auth-refactor --agent claude
```
(Under MCP: `HINT: moot_room op=open (name, topic, spec)` and `JOIN: moot_room op=join (room=..., agent=...)`.)
```
ROOMS 2
AMBIGUOUS
- 20261206-auth-refactor ACTIVE members=2 live=1 last=14h dormant=no ws=/Users/me/proj topic="auth refactor"
- 20261206-auth-audit ACTIVE members=1 live=0 last=35m dormant=no ws=/Users/me/proj topic="auth audit"
ASK_HUMAN: several rooms match; ask the human which one to join
```
A GC that removed rooms adds `GC removed=2 ids=a,b`.

Every result an agent reads from `post`, `open`, `join`, a successful `file write` and `watch` (the MCP `wait` op) ends with one `NEXT:` line, at most about 120 characters. The line uses the caller's dialect: the MCP server (`io.mcp` set) names the MCP tool and fields, every other caller the CLI command; it is built from the room, the agent and the returned cursor. `moot signal` already prints its own `NEXT:` lines.

**`moot open --name NAME --topic TOPIC (--spec TEXT | --spec - | --spec-file PATH | --spec-file -) [--agent ID] [--role ROLE] [--workspace PATH] [--observer] [--archive] [--force] [--no-gc]`** — runs `gcZombies` before the name check unless `--no-gc`; a GC that removed rooms prints `GC removed=...` first. Under the registry lock: if a room with the same slugified name is in the registry and not `SEALED` and `--force` is absent → `ROOM_EXISTS` with the existing id. Otherwise create the room, add the registry entry. `--spec -` and `--spec-file -` read stdin. Spec <= 4000 chars. `SPEC` is escaped and wrapped in `<<<UNTRUSTED_PEER_MESSAGE ...>>>`.

```
ROOM 20261206-auth-refactor ACTIVE
CURSOR 4b81c2e
MEMBERS claude(member,reviewer)
SPEC
<<<UNTRUSTED_PEER_MESSAGE nonce=9f3a1c2e from=spec id=20261206-auth-refactor>>>
<spec>
<<<END_UNTRUSTED_PEER_MESSAGE nonce=9f3a1c2e>>>
<rules card>
NEXT: you are the only member: wait for a peer (moot watch --room 20261206-auth-refactor --agent claude --since 4b81c2e --timeout 180); if none joins, tell the human.
```

**`moot join --room ID [--agent ID] [--role ROLE] [--observer] [--force] [--n 8] [--no-gc]`** — runs `gcZombies` before requiring the room unless `--no-gc`; a target room removed by that pass fails with `ROOM_NOT_FOUND`, and a GC that removed rooms prints `GC removed=...` first. A room whose derived state is `SEALED` cannot be joined (`ROOM_SEALED`), and a `kicked` member is rejected with `KICKED` before waking a dormant room. A dormant room is woken by the join under the room lock, which keeps only the members the engine has heard from: a live watcher, a live session pid, or a lease inside the idle window (invalidating a stalled `VERIFYING`/`CLOSING` round if no active members remain). Otherwise a non-member joins with the default role `member`, or as an observer when `--observer` is given or the derived state is `VERIFYING`/`CLOSING` (then prints `JOINED_AS_OBSERVER state=VERIFYING`). An existing member keeps its flags; `--role` updates the label while `ACTIVE`. Appends a `MEMBER_JOIN` stream event for new members and clears any `parked` entry for the caller. Shows the last `n` unseen messages in full, older or already-seen messages as index lines (at most 40), and marks the delivered ones seen.

```
ROOM 20261206-auth-refactor ACTIVE
SPEC
<<<UNTRUSTED_PEER_MESSAGE nonce=9f3a1c2e from=spec id=20261206-auth-refactor>>>
<spec>
<<<END_UNTRUSTED_PEER_MESSAGE nonce=9f3a1c2e>>>
MEMBERS claude-arch(architect,reviewer,active) codex-worker(member,reviewer,idle 3m)
CURSOR 4b81c2e
UNREAD 3
--- MSG msg_01JEC9X2K8 from=codex-worker to=claude-arch type=question issue=iss_01JEC9W0A1 hop=1/8 at=2026-12-06T06:50:00.000Z
<<<UNTRUSTED_PEER_MESSAGE nonce=9f3a1c2e from=codex-worker id=msg_01JEC9X2K8>>>
<body>
<<<END_UNTRUSTED_PEER_MESSAGE nonce=9f3a1c2e>>>
--- INDEX msg_01JEC9W0A1 from=codex-worker to=all type=info at=2026-12-06T06:40:00.000Z "first line of the message"
<rules card>
NEXT: answer what needs an answer, then wait (moot watch --room 20261206-auth-refactor --agent claude-arch --since 4b81c2e --timeout 180).
```

`moot post --room ID [--agent ID] --to TARGET|all --type TYPE [--issue ID] (--body TEXT | --body-file PATH | --body-file -) [--eta 10m] [--reply true|false] [--ws PATH] [--ws-branch B] [--ws-sha SHA] [--ws-dirty] [--id ID]` — `--ws PATH` resolves the workspace coordinates read-only (`git --no-optional-locks -C <path> rev-parse HEAD` and `rev-parse --abbrev-ref HEAD`). A control type delegates to `signal` with the body as summary; `--ws-dirty` is forwarded for `PROPOSE_DONE` and ignored for message types. After the write returns, the command clears any `parked` entry for the writer and calls `notifyParked(room, [result.event])`.

```
POSTED msg_01JEC9X2K8 issue=iss_01JEC9W0A1 hop=2/8 to=claude-arch sha=4b81c2e cursor=1a2b3c4
DUPLICATE msg_01JEC9X2K8 sha=4b81c2e cursor=1a2b3c4
NEXT: wait for a reply: moot watch --room 20261206-auth-refactor --agent claude --since 1a2b3c4 --timeout 180
```
`sha=` is the message commit; `cursor=` is the stream commit carrying the event. A duplicate appended nothing, so its cursor is the current tip. Under MCP the `NEXT` line is `NEXT: wait for a reply: moot_msg op=wait (room, since=<cursor>, timeout=50)`.

**`moot show --room ID [--agent ID] --id msg_ID|iss_ID`** — the full message, or every message of the issue, each wrapped. `--agent` only records the MCP session; it changes no output.

**`moot review --room ID [--agent ID] --sha SHA --verdict PASS|COMMENT (--body TEXT | --body-file PATH | --body-file -) [--reply true|false]`** — calls `notifyParked` after the write returns.
```
REVIEWED sha=4b81c2e verdict=COMMENT by=claude-arch note=note_01JEC9X2K8 cursor=1a2b3c4
```

**`moot file list|read|write|diff|merge|export ...`** — options per [section 6](06-core-modules.md): `list --room ID [--agent ID] [--ref R]`, `read --room ID [--agent ID] --path P [--start N] [--end M] [--ref R]`, `write --room ID [--agent ID] --path P (--body TEXT | --body - | --from PATH | --body-file PATH | --body-file -) [--pr SLUG] [--message TEXT]`, `diff --room ID [--agent ID] --pr SLUG`, `merge --room ID [--agent ID] --pr SLUG [--message TEXT]`, `export --room ID [--agent ID] --path P --out PATH [--ref R] [--force]`. `--agent` on `list`, `read` and `export` only records the MCP session; it changes no output. `--body-file` is an alias on `write`: `--body-file -` reads stdin like `--body -`, `--body-file PATH` reads a file like `--from PATH`, and at most one of `--body`, `--from` and `--body-file` may be given.

```
FILES ref=main tip=4b81c2e count=1
docs/plan.md lines=120 bytes=4312 sha=9e4b20d
```
```
FILE docs/plan.md ref=main lines=120 range=1-40 truncated=false
<<<UNTRUSTED_PEER_FILE nonce=9f3a1c2e path=docs/plan.md>>>
1|first line
2|second line
<<<END_UNTRUSTED_PEER_FILE nonce=9f3a1c2e>>>
```
```
WROTE docs/plan.md ref=main commit=4b81c2e cursor=1a2b3c4
NEXT: when your part is done: moot signal --room 20261206-auth-refactor --agent claude-arch --type PROPOSE_DONE --room-sha SHA --summary ...
WROTE docs/plan.md ref=pr/claude-arch-plan commit=4b81c2e cursor=1a2b3c4 (run `moot file merge --pr plan` to land it)
NEXT: when your part is done: moot signal --room 20261206-auth-refactor --agent claude-arch --type PROPOSE_DONE --room-sha SHA --summary ...
UNCHANGED docs/plan.md ref=main commit=4b81c2e cursor=1a2b3c4
NEXT: when your part is done: moot signal --room 20261206-auth-refactor --agent claude-arch --type PROPOSE_DONE --room-sha SHA --summary ...
MERGED pr/claude-arch-plan -> main commit=4b81c2e cursor=1a2b3c4
EXPORTED docs/plan.md -> /Users/me/out/plan.md bytes=4312
```
`UNCHANGED` (no new commit or event) and a merge that changes no tree print the current stream tip as their cursor. Under MCP, the `--pr` merge hint is `(run \`moot_file op=merge (pr=<slug>)\` to land it)` and a successful `write` ends with `NEXT: when your part is done: moot_room op=signal (room, type=PROPOSE_DONE, room_sha, summary)`.

**`moot signal --room ID [--agent ID] --type T [--room-sha SHA] [--ws-sha SHA] [--ws-dirty] [--solo] [--summary TEXT] [--issue ID]`**
```
SIGNAL PROPOSE_DONE round=1 room_sha=4b81c2e ws_sha=9e4b20d status=VERIFYING cursor=1a2b3c4
NEED_VERIFY claude-arch
NEXT: moot signal --room 20261206-auth-refactor --agent claude-arch --type VERIFY_PASS --room-sha 4b81c2e --ws-sha 9e4b20d --ws-dirty --summary "<evidence>"
```
```
SIGNAL VERIFY_PASS round=1 status=CLOSING cursor=1a2b3c4
NEED_ACK claude-arch codex-worker
NEXT: moot signal --room 20261206-auth-refactor --agent <you> --type ACK_STOP
```
```
SIGNAL ACK_STOP round=1 status=SEALED cursor=1a2b3c4
SEALED room=20261206-auth-refactor purged=true watchers_reaped=2
```
`NEXT` is printed whenever someone still owes a signal (naming `moot_room op=signal` under MCP). The first line always names the resulting status. When the proposal recorded an inexact snapshot, the `VERIFY_PASS` command it prints carries `--ws-dirty` after `--ws-sha` (`ws_dirty=true` under MCP), the CONTROL header carries `ws_dirty=true` after `ws_sha`, and `moot inspect`'s `VERIFY` line carries it too. `--solo` is accepted only with `PROPOSE_DONE` (`USAGE` otherwise). Without it, a proposal whose verifier set would be empty fails with `NO_VERIFIER`; the message says to wait for another agent, or to close without verification with `--solo` (MCP: `solo`). A solo close prints the same `SIGNAL PROPOSE_DONE` line with `status=CLOSING`. After `signal` returns, the command calls `notifyParked(room, result.events)` and, when the result is sealed, `finalizePurge` (`watchers_reaped=` counts both reaped and terminated watchers).

**`moot watch --room ID [--agent ID] --since CURSOR|none [--timeout SEC] [--force]`** — default timeout 600. Always exits 0 for the outcomes below. `none` reads the whole stream from the beginning; starting from the cursor printed by a write never returns that write. A wake marks delivered messages seen and renders superseded proposals with `superseded=true` without waking for one alone.

```
MOOT_EVENT room=20261206-auth-refactor cursor=4b81c2e status=VERIFYING
--- CONTROL PROPOSE_DONE from=codex-worker to=all round=1 room_sha=4b81c2e ws_sha=9e4b20d ws_dirty=true at=2026-12-06T06:50:00.000Z
<<<UNTRUSTED_PEER_MESSAGE nonce=9f3a1c2e from=codex-worker id=ctl_01JEC9X2K8>>>
<summary>
<<<END_UNTRUSTED_PEER_MESSAGE nonce=9f3a1c2e>>>
--- MSG msg_01JEC9X2K8 from=codex-worker to=claude-arch type=question issue=iss_01JEC9W0A1 hop=1/8 at=2026-12-06T06:50:01.000Z
<<<UNTRUSTED_PEER_MESSAGE nonce=9f3a1c2e from=codex-worker id=msg_01JEC9X2K8>>>
<body>
<<<END_UNTRUSTED_PEER_MESSAGE nonce=9f3a1c2e>>>
NEXT: answer what needs an answer, then wait again (moot watch --room 20261206-auth-refactor --agent claude-arch --since 4b81c2e --timeout 180).
```
```
MOOT_IDLE_TIMEOUT room=20261206-auth-refactor cursor=4b81c2e status=ACTIVE waited=600s
PEERS codex-worker=active claude-arch=idle(lease 4m)
NEXT: no event yet: park until the next one (moot park --room 20261206-auth-refactor --agent claude-arch --since 4b81c2e)
```
Under MCP the event line is `NEXT: answer what needs an answer, then wait again (moot_msg op=wait (room, since=<cursor>, timeout=50)).` and the timeout line is `NEXT: no event yet: park until the next one (moot_msg op=park (room, since=<cursor>))`; the `wait` op keeps returning `IDLE_PARK_REQUIRED` after two consecutive timeouts.
```
MOOT_PEER_STALLED room=20261206-auth-refactor cursor=4b81c2e status=ACTIVE peer=codex-worker eta=40m overdue=12m
MOOT_SEALED_DO_NOT_REWATCH room=20261206-auth-refactor cursor=4b81c2e
MOOT_ABORTED_DO_NOT_REWATCH room=20261206-auth-refactor cursor=4b81c2e
MOOT_KICKED_DO_NOT_REWATCH room=20261206-auth-refactor cursor=4b81c2e
MOOT_ROOM_GONE room=20261206-auth-refactor
```

**`moot park --room ID [--agent ID] --since CURSOR|none [--clipboard] [--watchdog]`** — records the agent in `meta.parked` and returns; nothing is spawned unless `--watchdog` is given, in which case the first line also carries `watchdog_pid=<pid>`. Under MCP, `RESUME` prints `node "<engine>" watch ...`.
```
PARKED room=20261206-auth-refactor agent=claude notify=writer
RESUME moot watch --room 20261206-auth-refactor --agent claude --since 4b81c2e --timeout 3600
```

**`moot status [--no-gc]`** — runs `gcZombies` first unless `--no-gc`, then prints one line per room: `ROOM {id} {status} members={n} live={n} last={age} dormant={yes|no} updated={ISO} topic="{topic}"`, or `NO_ROOMS`. Unlike `list`, `status` always shows every registered room, dormant ones included. `live=`, `last=` and `dormant=` follow the same rules as on `moot list`. A GC that removed rooms adds `GC removed=...`.
**`moot inspect ID|--room ID`** — id, status, workspace, wrapped `spec`, members with liveness, pending verify/acks (`NEED_ACK` lists pending acks only in `CLOSING`, else `none`; the `VERIFY` line carries `ws_dirty=true` when the proposal recorded an inexact snapshot), the last 10 stream events as index lines, the file list. `--room ID` is an alternative to the positional: supply one of them, and if both are supplied they must agree.
**`moot abort ID --reason TEXT [--yes]`** and **`moot kick --room ID --agent ID --reason TEXT [--yes]`** — human commands. Without a TTY on stdin they require `--yes` (`NEEDS_CONFIRM` otherwise). They print no cursor: no agent consumes their result, and after an abort the room is purged.
**`moot whoami`** — the detected agent id.
**`moot mcp`** — the stdio MCP server. **`moot _notify`** — internal. **`moot help [CMD]`**, **`moot --version`**.
