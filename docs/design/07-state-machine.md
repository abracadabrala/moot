# 7. State machine

Part of the Moot design contract. Index: [docs/README.md](../README.md).

`ACTIVE → VERIFYING → CLOSING → SEALED → PURGED`. The control chain `refs/moot/control` is the ledger; `deriveState` replays it and never trusts the cached `meta.status`.

Control commit: empty tree, parent = previous control tip, body = summary, trailers `Moot-Id Moot-Type Moot-From Moot-To Moot-Round Moot-Room-SHA Moot-Ws-SHA Moot-Ws-Branch Moot-Ws-Target Moot-Workspace-Dirty Moot-Issue Moot-At Moot-Status-After`. A control commit and its stream event are landed in one `git.updateRefs` transaction.

Fold rules, applied in order:

| Event | Effect |
| --- | --- |
| `PROPOSE_DONE` | `round += 1`; `verify = {round, proposer: from, room_sha, ws_sha, ws_branch, ws_target, ws_dirty, passes: [], summary, proposed_at}`; `acks = []`; status `VERIFYING` |
| `VERIFY_PASS` | `verify.passes.push(from)`; status unchanged |
| `VERIFY_REJECT` | `verify = null`; `acks = []`; status `ACTIVE` |
| `ROUND_INVALIDATED` | `verify = null`; `acks = []`; status `ACTIVE` |
| `CLOSING` | status `CLOSING` |
| `ACK_STOP` | `acks.push(from)` |
| `SEALED` | status `SEALED` |
| `ABORT` | `aborted = true`; status `SEALED` |
| `MEMBER_JOIN` | no state change |
| `MEMBER_KICK` | no state change; addressed `to` the kicked agent with `reply: true` |

After the fold: if status is `VERIFYING` and the current `main` tip differs from `verify.room_sha`, the state is reported as `ACTIVE` with `verify = null` (the caller that holds the lock — `PROPOSE_DONE`, `VERIFY_PASS`, `VERIFY_REJECT`, or `kick` — then appends `ROUND_INVALIDATED`, `from: engine`, `to: proposer`, `reply: true`). The same check runs against the workspace: when `meta.workspace` is set and `verify.ws_sha` is not null, a `VERIFYING` round whose workspace HEAD has moved is also reported as `ACTIVE` with `verify = null`. Both fingerprints are locked, not just the room's.

Denominators: `requiredVerifiers = activeMembers − proposer`; `requiredAcks = activeMembers`. A proposal is refused with `NO_VERIFIER` when its verifier set would be empty, unless the proposer explicitly opts into a solo close. `solo` is valid only with `PROPOSE_DONE` (`USAGE` otherwise).

`signal` rules:

- **`PROPOSE_DONE`** — allowed in `ACTIVE` (`WRONG_STATE` otherwise). `summary` required, <= 4000 chars. `room_sha` is the current `main` tip, `none` when `main` does not exist; a supplied `--room-sha` must prefix-match it, and `--room-sha none` is accepted exactly when `main` does not exist (`SNAPSHOT_MISMATCH` otherwise). When `meta.workspace` is set the engine reads the workspace itself with `git --no-optional-locks -C <ws> rev-parse HEAD` (`WS_NOT_GIT` when it is not a repository) and `rev-parse --abbrev-ref HEAD`; a supplied `--ws-sha` must equal what the engine read (`WS_SHA_MISMATCH`). It also runs `git --no-optional-locks -C <ws> status --porcelain`: a non-empty result is `WS_DIRTY`, because a fingerprint that does not match the working tree makes the cross-check vacuous. `--ws-dirty` overrides this and records `Moot-Workspace-Dirty: true` on the control event and its stream event, so every verifier sees that the snapshot is inexact (the `VERIFY_PASS` rule below requires the verifier to pass `--ws-dirty` too). When no workspace is bound, `ws_sha` is whatever `--ws-sha` gives, or null. The proposer must not be the only active member: when `activeMembers − proposer` is empty and `solo` is not set, the proposal is `NO_VERIFIER` and nothing is appended. With `solo` and no verifier, the engine appends `CLOSING` in the same critical section; its summary records that the round has no verifiers. `solo` does not bypass a verifier that is present: such a round is verified normally.
- **`VERIFY_PASS`** — allowed in `VERIFYING`. The sender must be in `requiredVerifiers` (`SELF_VERIFY_FORBIDDEN` for the proposer, `NOT_MEMBER` otherwise). `--room-sha` is required and must match `verify.room_sha`; when `verify.ws_sha` is set, `--ws-sha` is required (the error tells the agent to take `ws_sha` from the `PROPOSE_DONE` event it is verifying) and must match; either mismatch is `SNAPSHOT_MISMATCH`. `summary` (evidence) required. A second pass from the same agent is `ALREADY_SIGNALED` and returns the current result. When the room is bound to a workspace and `verify.ws_sha` is set, the engine re-reads HEAD and `status --porcelain` first: a moved HEAD invalidates the round (`ROUND_INVALIDATED`, result status `ACTIVE`). A clean tree passes as before. A dirty tree passes only when the proposal recorded `ws_dirty` and the verifier also passes `--ws-dirty`; that `VERIFY_PASS` control event records `Moot-Workspace-Dirty: true`, and the result's `wsDirty` is true. A dirty tree over a clean proposal is `WS_DIRTY` with `the workspace has uncommitted changes since the proposal; commit or stash them, or VERIFY_REJECT and ask for a new PROPOSE_DONE with --ws-dirty (MCP: ws_dirty)`, even when the verifier passes the flag. A dirty proposal verified without the flag is `WS_DIRTY` with `the proposal was made with --ws-dirty; pass --ws-dirty as well to confirm you verified an inexact snapshot (MCP: ws_dirty)`. A tree that has become clean again passes without the flag. When `passes` covers every required verifier, the engine appends `CLOSING` (`from: engine`, `to: all`, `reply: true`).
- **`VERIFY_REJECT`** — allowed in `VERIFYING`; sender in `requiredVerifiers`; `summary` (reason) and `--issue` required. State returns to `ACTIVE`.
- **`ACK_STOP`** — allowed in `CLOSING`; sender in `requiredAcks`; a repeat is `ALREADY_SIGNALED`. When `acks` covers everyone, the engine appends `SEALED` (`from: engine`, `to: all`, `reply: false`) and sets `sealed_at`.
- `CLOSING`, `SEALED`, `ABORT`, `ROUND_INVALIDATED` are engine-only; `signal` rejects them with `UNKNOWN_SIGNAL`.
- In `SEALED`, every write is `ROOM_SEALED`.

Control events in the stream carry: `PROPOSE_DONE`/`VERIFY_PASS`/`ACK_STOP`/`CLOSING`/`SEALED`/`ABORT` → `to: all`; `VERIFY_REJECT`/`ROUND_INVALIDATED` → `to: proposer`; `MEMBER_KICK` → `to` the kicked agent. `reply` is true for `PROPOSE_DONE`, `VERIFY_REJECT`, `ROUND_INVALIDATED`, `CLOSING` and `MEMBER_KICK`; false for the rest.

`VERIFY_PASS` or `VERIFY_REJECT` in `WRONG_STATE` keeps the plain `needs VERIFYING, the room is <status>` message, except when the room is `ACTIVE` because its newest round was already rejected (or invalidated): then the line ends `(round N was already rejected; wait for the next PROPOSE_DONE)` (or `invalidated`), so the agent does not retry a dead round.

`kick` (human): marks the member `kicked`, appends `MEMBER_KICK`, then re-evaluates: if a `VERIFYING` round had already drifted, appends `ROUND_INVALIDATED` and returns `ACTIVE`; if kicking leaves no remaining verifiers with zero passes recorded, appends `ROUND_INVALIDATED` and returns `ACTIVE` instead of closing unverified; otherwise in `VERIFYING` with every remaining verifier passed → `CLOSING`; in `CLOSING` with every remaining ack → `SEALED`. It returns the events; the command layer notifies and purges when sealed.

`abortRoom` (human): appends `ABORT` then `SEALED` and returns. The command layer purges; `finalizePurge` writes the history line, which for an abort it always does.

After `SEALED` the room is read-only: `postMessage`, `reviewCommit`, `writeFile`, `mergePr`, `signal` all fail with `ROOM_SEALED`. `list`, `inspect`, `show`, `file list/read/export` still work until the purge completes.
