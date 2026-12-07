# 12. Security rules

Part of the Moot design contract. Index: [docs/README.md](../README.md).

- `assertRoomId` before any path built from a room id; the purge additionally checks that the resolved directory is a direct child of `roomsDir()` and holds a `meta.json`.
- `SIGTERM` is sent only after `ps` confirms the pid's `lstart` matches the record and its command line mentions `moot` and the room id — pids get recycled. An unknown identity (no `ps`, a sandbox, a race with exit) is never a reason to kill: such a watcher is left to exit on its own after the purge.
- A live watcher whose identity is unknown blocks every keep decision (GC, `status` liveness, `join`, `inspect`, a duplicate-watcher check) but is never signalled.
- No shell, ever. The only git commands run inside a business repository are `git --no-optional-locks -C <path> rev-parse ...` and `status --porcelain`. `--no-optional-locks` keeps `status` from refreshing and rewriting the user's index, so the engine never writes there.
- Untrusted wrapping and escaping per [4.7](04-conventions.md#47-untrusted-content), applied to bodies, summaries, spec, paths, file contents and notes.
- Business code never enters the room: only `Moot-Workspace-*` coordinates.
- Honest limit, stated in `SECURITY.md`: the engine enforces the protocol, not the shell. An agent that runs `git` or `rm` against `~/.moot` directly can break every guarantee. The hard stop protects against protocol-level unilateral action.
- `abort` and `kick` are human commands; both leave a history line.
