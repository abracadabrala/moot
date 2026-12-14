# 8. Wake rules

Part of the Moot design contract. Index: [docs/README.md](../README.md).

`shouldWake(ev, me)`:

- `control`: `type ∈ {PROPOSE_DONE, VERIFY_REJECT, CLOSING, SEALED, ABORT, ROUND_INVALIDATED}` → true; `MEMBER_KICK` → true when `to === me`.
- `msg`: `from !== me` and `to ∈ {me, all}` and (`type === 'blocked'` or (`reply` and `type !== 'ack'`)).
- `note`: `from !== me` and `to ∈ {me, all}` and `reply`.
- `file`, `member`: false.

A watcher only wakes on an event it can see: its own events are never rendered and never wake it. A `PROPOSE_DONE` is **superseded** when the control chain contains a `VERIFY_REJECT` or `ROUND_INVALIDATED` for the same or a later round that is newer than the event in the stream (`Moot-Hop` carries the round). A superseded proposal does not by itself wake a watcher: a batch that contains only superseded proposals keeps the watcher waiting, and its cursor advances past them. If the same batch contains something else that wakes the agent, the superseded proposal is rendered too, with `superseded=true` appended to its `--- CONTROL PROPOSE_DONE ...` header.

Watcher algorithm:

1. Load the room and meta; the agent must be a member. A room whose `meta.json` or bare repository is already gone is `ROOM_NOT_FOUND`, because nothing has registered yet. If the room is already `SEALED`, return `ABORTED` (when `state.aborted`) or `SEALED` at once; if the member is already `kicked`, return `KICKED` at once without registering a watcher. Otherwise register `{pid, agent, kind: 'watch', started_at, lstart}` and re-read `meta.json` to confirm the record; if the room disappeared in that window, return `ROOM_GONE`, exactly as for a later removal. Touch the lease and clear any `parked` entry for the agent (`kind: 'watch'`). A second live `watch` watcher for the same agent (`kind: 'park'` watchdogs do not conflict) is `AGENT_ID_IN_USE` unless the caller passed `--force`. An unknown identity registers with `lstart: ''`; such a watcher is never killed on a guess.
2. `cursor = since ?? streamTip`. `none` is a valid `since` and reads the whole chain, including before the stream exists. The cursor advances over every event, including ones that do not wake.
3. Event sources: `fs.watch(<git>/refs, { recursive: true })` for immediacy, plus a 2 s poll as a fallback (loose refs, packed refs, missed FSEvents). Any source triggers the same check.
4. On a visible, wake-worthy, non-superseded event, aggregate: keep collecting until the stream has been quiet for `debounceMs` (2000) or `maxAggregateMs` (10000) since the first pending event, then return `EVENT`. While aggregating, a proposal that becomes superseded drops out of the pending wake (if nothing else wakes, the watcher keeps waiting). A `SEALED`, `ABORT` or `MEMBER_KICK`-to-me control event returns `SEALED` / `ABORTED` / `KICKED` after 500 ms so the purge's grace period is never the binding constraint and a kicked agent stops watching at once.
5. Output contains only events that are public (`to === 'all'`), addressed to `me`, or control events — never another pair's private messages — and never the agent's own events. At most the 40 most recent such events are returned; older ones are dropped and counted in a final `... N older events omitted` line, so a long wait in a busy room cannot inflate one wake.
6. Patrol every 30 s: touch the agent's own lease; compute peer liveness; check stalls.
7. Timeout → `TIMEOUT`. The room directory or its bare repository disappearing → `ROOM_GONE`, including between registration and its confirmation; a repository that lacks `HEAD`, `objects` or `refs` is gone even while `meta.json` remains. A git call that fails in a room whose registry entry the purge already removed is also `ROOM_GONE`, while one in a room whose repository and registry entry are intact stays `GIT_ERROR`. An aborted `opts.signal` (the CLI's stdout-failure abort) also ends the wait immediately, without registering a watcher when the abort is already known. A blocked watch learns of a vanished reader through the CLI's zero-length write probe on macOS; Linux always succeeds a null write, so there it learns at its next real write or at the timeout.
8. Always unregister the watcher pid on exit, including `SIGINT`/`SIGTERM` and an abort.

Liveness: `active` = a registered watcher pid of that agent is alive and its identity matches; `recent` = lease age <= 90 s; `idle` = older lease; `gone` = no lease file.

Stall: an event carrying `Moot-ETA` and `Requires-Reply: true` sets a horizon `at + eta` (the ETA means "the next message on this thread is expected within this long"). The debtor is the sender when the event is addressed to `me`/`all`, or the recipient when I sent it to a specific peer. If no room event has arrived by `horizon + grace`, where `grace = max(180 s, 0.5 × eta)`, and the debtor has no live watcher and a lease older than `grace`, return `STALLED` once for those debtors.
