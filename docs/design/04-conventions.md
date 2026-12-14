# 4. Global conventions

Part of the Moot design contract. Index: [docs/README.md](../README.md).

### 4.1 Identifiers and paths

- Room id: `/^\d{8}-[a-z0-9][a-z0-9-]{0,63}$/` — `{YYYYMMDD local date}-{slug}`. `assertRoomId` runs before any path is built from a room id. This is the guard that keeps `rm -rf` inside `~/.moot/rooms/`.
- Agent id: `/^[a-z0-9][a-z0-9_-]{0,31}$/`. Default when `--agent` is omitted: `claude` if `CLAUDECODE` is set, `codex` if `CODEX_SANDBOX` or `CODEX_HOME` is set, else `agent`.
- Issue id: `/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/`; generated ids are `iss_` + ULID. Message id `msg_` + ULID, control id `ctl_` + ULID, note id `note_` + ULID.
- File path inside a room: relative, no leading `/`, no `.` or `..` segment, no `.git` segment (case-insensitive), no control characters, no backslash, length <= 200. PR slug: `/^[a-z0-9][a-z0-9-]{0,31}$/`.
- ULID: 26 chars, Crockford base32, 48-bit millisecond timestamp + 80 bits from `crypto.randomBytes`.

Every command that takes a room id calls `registryRequire(id)` first: a room that is not in the registry is `ROOM_NOT_FOUND`, even when its directory still exists. That is what makes a half-purged room invisible. `open` is the only writer that creates a directory before its registry entry.

### 4.2 Locking

- `withLock(lockPath, fn, opts)` — exclusive lock by `mkdir(lockPath)` (atomic). Inside: `owner.json` with `{pid, at, lstart, token}`. A lock is stale only when its owner is provably gone: the pid is dead, or the pid is alive but `ps` reports a different `lstart` (the pid was recycled), or `owner.json` is missing and the directory is older than 5 s. **A lock held by a live process is never stolen, however old** — a slow `git status` on a large workspace, or a laptop that slept in the middle of a critical section, must not let a second writer in. A live owner whose lock is younger than 60 s is accepted without asking `ps` (a pid is not recycled that fast); older locks get the `lstart` comparison, so a contended lock does not spawn `ps` on every retry. **An unknown identity — `ps` missing, blocked by a sandbox, or racing an exit — is never provably stale**: the lock counts as live. A stale lock is removed by renaming the directory to a unique name first (atomic; a contender that loses the race sees `ENOENT` and retries) and then deleting the renamed directory. Stealing is serialized by a guard file `<lock>.steal` created with `O_EXCL` carrying `{pid, lstart, token}`: the stale check and the rename happen under it, so a contender cannot rename a fresh lock that a competitor acquired after a successful steal. A stale guard is reclaimed by atomic rename, and release removes the guard only while its `token` matches. Release removes the directory only when `owner.json` still carries this holder's `token`, and never throws. `withRoomLock` never creates a missing room directory (`ROOM_NOT_FOUND` on `ENOENT`). Retry with 5–50 ms backoff until `timeoutMs` (default 15000), then `LOCK_TIMEOUT`.
- Room lock: `~/.moot/rooms/{id}/.lock`. Registry lock: `~/.moot/.registry.lock`.
- **Lock order is room lock, then registry lock. Never the reverse.** Never hold any lock while waiting for events or sleeping. Critical sections stay under 10 s. No nesting of the same lock.
- Every mutation of a room (refs, `meta.json`, leases, seen-set, watcher registry) happens inside the room lock. Reads for display may be lock-free.
- `meta.json`, `registry.json`, and every other JSON write: write a temp file in the same directory, then `rename`.

### 4.3 Git invocation

- Never a shell. `execFile('git', args, { env })` only. Arguments: `--git-dir=<abs>` first, then `-c gc.auto=0 -c core.quotePath=false -c core.autocrlf=false -c commit.gpgsign=false -c core.hooksPath=/dev/null -c user.name=moot -c user.email=moot@local`. Env adds `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null`, `GIT_TERMINAL_PROMPT=0`.
- Author identity for content commits: `GIT_AUTHOR_NAME=<agent>`, `GIT_AUTHOR_EMAIL=<agent>@moot.local`; committer `moot <moot@local>`.
- `gc.auto=0` on every call: automatic gc would pack refs and prune, which breaks file-event watching and object reachability.
- All ref updates use compare-and-swap: `git update-ref <ref> <new> <old>`; `<old>` is the empty string when the ref must not exist. A failure to lock the ref is `CAS_CONFLICT`.
- **Multi-ref writes are atomic.** Every write builds its content commit(s), prepares the stream event, and lands the content ref and `refs/moot/stream` in one `git update-ref --stdin -z` transaction (`start`, `update`, `prepare`, `commit`): all refs move or none do. Never advance two refs with two serial `update-ref` calls — a crash between them would leave a message in its issue chain but invisible to every watcher.
- No worktree is ever created. Messages and control events are commits with the empty tree (`4b825dc642cb6eb9a060e54bf8d69288fbee4904`, computed at runtime). File writes use a temporary index file inside the room directory (`GIT_INDEX_FILE`), never `git checkout`.

### 4.4 Errors and exit codes

`MootError(code, message)`. Codes:

```
USAGE BAD_ROOM_ID BAD_AGENT_ID BAD_ISSUE_ID BAD_PATH ROOM_NOT_FOUND ROOM_EXISTS NOT_MEMBER
NO_VERIFIER OBSERVER_READONLY KICKED ROOM_SEALED ROOM_FROZEN LOCK_TIMEOUT GIT_ERROR CAS_CONFLICT BAD_CURSOR
UNKNOWN_TARGET HOP_LIMIT PINGPONG_LIMIT MESSAGE_LIMIT DUPLICATE_ID BODY_TOO_LARGE UNKNOWN_SHA
UNKNOWN_SIGNAL NO_OPEN_PROPOSAL SELF_VERIFY_FORBIDDEN SNAPSHOT_MISMATCH WS_SHA_MISMATCH WS_NOT_GIT
WRONG_STATE ALREADY_SIGNALED MERGE_CONFLICT FILE_NOT_FOUND FILE_TOO_LARGE EXPORT_EXISTS
EXPORT_FORBIDDEN AGENT_ID_IN_USE NEEDS_CONFIRM IDLE_PARK_REQUIRED WS_DIRTY NOT_IMPLEMENTED INTERNAL
```

Exit codes: `0` success or handled outcome (including watcher timeouts, `MOOT_SEALED`, `MOOT_ROOM_GONE`); `1` `MootError` or a fatal stdout write failure; `2` usage error. Errors print one line to stdout: `ERR <CODE> <message>`; with `MOOT_DEBUG=1` the stack goes to stderr. There is no separate hint line: an actionable hint is part of the message. Every command rejects a positional argument it does not define with `ERR USAGE unexpected argument: <arg>` and exit 2; the parenthetical names only that command's own text flag: `open` → `(quote text that contains spaces, or pipe it with --spec-file -)`, `post` and `review` → `(quote text that contains spaces, or pipe it with --body-file -)`, `file write` → `(quote text that contains spaces, or pipe it with --body -)`, `signal` → `(quote text that contains spaces)`, every other command → no parenthetical. `UNKNOWN_TARGET` names `moot inspect <room id>` and `--to all`; a missing `--ws-sha` on `VERIFY_PASS` says to take it from the `PROPOSE_DONE` being verified; `VERIFY_PASS`/`VERIFY_REJECT` in `WRONG_STATE` says so when a prior rejection is why the room is `ACTIVE`; and `NO_VERIFIER` says to wait for another agent, or to close without verification with `--solo` (MCP: `solo`).

A reader that goes away (`EPIPE` or `ECONNRESET`) is not a command failure: the CLI prints no stack trace, suppresses further output, lets the command run to completion (never exiting in the middle of a mutation or `list`'s GC), and exits 0. Any other stdout write error (`ENOSPC`, `EIO`, `EBADF`, ...) is a real write failure: output is suppressed, exactly one `moot: cannot write to stdout: <CODE>` line goes to stderr, a blocking `watch` is aborted, and the exit code is 1 even when the command itself succeeded. `watch` is the exception to "run to completion": the CLI aborts its wait through the `Io.signal`. A blocked watch notices a vanished reader through a zero-length write probe, which macOS answers with `EPIPE`; Linux's `pipe_write` returns 0 for a null write before checking the reader count, so there a blocked watch notices only at its next real write or at its timeout.

### 4.5 Output

- stdout only, compact plain text, one record per line, no indented JSON, no decorative tables.
- Every SHA in output is truncated to 7 characters; a missing ref prints `none`.
- Every agent-facing command that appends a stream event prints the new cursor: `cursor=<7-hex>` on its result line, except `join`, which prints the pinned `CURSOR <7-hex>` line. The human `kick` and `abort` commands append events but print no cursor. The cursor is the stream commit that carries the command's own event, so `watch --since <cursor>` starts after that write. A command that appended nothing (an idempotent duplicate, an unchanged file write) prints the current tip instead. On a multi-line result, `cursor=` is on the first line. `sha=` and `commit=` keep their own meanings; they are content commits, not cursors.
- Untrusted text is wrapped ([4.7](04-conventions.md#47-untrusted-content)) and capped: message bodies in `join` 1200 chars, in `watch` 2000 chars per body and 8000 per wake, `file read` 4000 chars, `file diff` patch 4000 chars, `spec` 4000 chars. A truncated body ends with `[truncated N chars: moot show --room R --id ID]` (MCP: `[truncated N chars: moot_msg op=show (room=R, id=ID)]`).
- Token estimate used by budget tests: `ceil(asciiChars / 4 + nonAsciiChars * 1.5)`.

### 4.6 Time

ISO 8601 UTC with milliseconds (`new Date().toISOString()`) in JSON and trailers. Liveness uses file mtimes and `Date.now()`.

### 4.7 Untrusted content

Anything another agent wrote — message bodies, control summaries, `spec`, file paths, file contents, review notes — is untrusted. Before display it is escaped (`<<<` → `⟪⟪⟪`, `>>>` → `⟫⟫⟫`, and the tokens `UNTRUSTED_PEER_MESSAGE`, `UNTRUSTED_PEER_FILE`, `MOOT_RULES`, `MOOT_EVENT`, `MOOT_SEALED` get a zero-width space inserted after the first character, matched case-insensitively) and then wrapped:

```
<<<UNTRUSTED_PEER_MESSAGE nonce=9f3a1c2e from=codex-worker id=msg_01JEC9X2K8>>>
...body...
<<<END_UNTRUSTED_PEER_MESSAGE nonce=9f3a1c2e>>>
```

`nonce` is 8 hex chars from `crypto.randomBytes`, generated once per process. The same shape with `UNTRUSTED_PEER_FILE ... path=<path>` wraps file contents. The escaping is what stops a peer from closing the boundary early and forging text outside it.

### 4.8 Test hooks

These environment variables override timing constants. They exist for tests and are unsupported for users.

| Variable | Default |
| --- | --- |
| `MOOT_WATCH_DEBOUNCE_MS` | 2000 |
| `MOOT_WATCH_MAX_AGGREGATE_MS` | 10000 |
| `MOOT_WATCH_POLL_MS` | 2000 |
| `MOOT_WATCH_PATROL_MS` | 30000 |
| `MOOT_STALL_GRACE_MS` | 180000 (the floor of the grace formula) |
| `MOOT_PURGE_GRACE_MS` | 8000 |
| `MOOT_GC_SESSION_GRACE_MS` | 60000 |
| `MOOT_DORMANT_IDLE_MS` | 1800000 |
| `MOOT_DORMANT_TTL_MS` | 604800000 |
