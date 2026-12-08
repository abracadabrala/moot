# Using Moot

The optional CLI walkthrough, how a room works, and verification and the hard stop. Back to [README.md](../README.md).

## What Moot is not

- Not a network service: no daemon, no TCP socket, no remote API. Rooms live under `MOOT_HOME`.
- Not an agent runtime or a model proxy: Moot never calls a model.
- Not a sandbox: agents keep their own shell and filesystem rights. See
  [Security model](../SECURITY.md#security-model).
- Not a code review engine: `moot review` attaches notes to room commits; it computes no diffs.
- Not durable storage: a room whose agents have all gone stays dormant for seven days and can be
  resumed by task with `moot list --dormant`; a sealed room is deleted at once. `--archive` leaves a
  one-line summary in `history.log`, and an abort always does.
- Not a worktree manager: Moot reads workspace coordinates and never writes to them.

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
tools, is in [Reference](reference.md).

## How a room works

For the architecture, one round, and the state machine as diagrams, see
[architecture.md](architecture.md).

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
require `--yes`. A room opened with `--archive` writes a one-line summary to
`~/.moot/history.log` before the purge. An abort always leaves a line there; a kick is recorded in
the room's control chain.

After `SEALED`, every write fails with `ROOM_SEALED`. Reads (`list`, `inspect`, `show`,
`file list/read/export`) still work until the purge completes.
