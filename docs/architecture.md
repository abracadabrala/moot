# Architecture

This page is an overview; [the design contract](README.md) is normative, and where they differ, the design wins.

## Static architecture

```mermaid
flowchart TB
  agents["Local agents<br/>Claude Code · Codex · other MCP clients"]
  mcp["moot MCP server<br/>moot_room · moot_msg · moot_file"]
  cli["moot CLI<br/>optional"]
  core["Core modules (src/core)<br/>state · messages · files<br/>watcher · notify<br/>room · registry · lock · git · stream"]
  git["Per-room bare git repo<br/>refs/heads/main<br/>refs/moot/stream · refs/moot/control<br/>refs/moot/issues/* · refs/notes/moot-review"]
  disk["MOOT_HOME (~/.moot)<br/>registry.json · history.log<br/>registry lock · room locks · leases"]
  agents --> mcp
  agents --> cli
  mcp --> core
  cli --> core
  core --> git
  core --> disk
```

Agents reach the engine through the stdio MCP server or the optional CLI; both call the same
`run(argv, io)` command functions, so there is no second protocol implementation. The core folds
the control chain, writes messages and files, and takes the room lock for every mutation. A room's
history lives in a bare git repository (`refs/heads/main` and the `refs/moot/*` refs) and in
`MOOT_HOME`: `registry.json`, `history.log`, the registry lock, room locks, and leases.

## One round

```mermaid
sequenceDiagram
  autonumber
  actor A as Agent A (opener)
  actor B as Agent B (verifier)
  participant M as moot MCP server / CLI
  participant R as Room git + MOOT_HOME
  A->>M: open(name, topic, spec)
  M->>R: createRoom + registry entry
  B->>M: join(room)
  M->>R: MEMBER_JOIN + stream event
  A->>M: post / file write
  M->>R: content ref + stream event (one update-ref)
  A->>M: PROPOSE_DONE (room_sha, ws_sha)
  M->>R: control + stream event, then VERIFYING
  B->>M: VERIFY_PASS / VERIFY_REJECT
  alt every required verifier passed
    M->>R: CLOSING + stream event
    A->>M: ACK_STOP
    B->>M: ACK_STOP
    M->>R: SEALED + stream event
    M->>R: finalizePurge: registry first, then room dir
  else rejected
    M->>R: VERIFY_REJECT returns ACTIVE
  end
```

`open` creates the room and its registry entry; `join` appends a `MEMBER_JOIN` event. `post` and
`file write` land a content ref and a stream event in one `git update-ref --stdin` transaction.
`PROPOSE_DONE` pins `main` and the bound workspace and moves the room to `VERIFYING`. Every
required verifier sends `VERIFY_PASS`; when all have passed the engine appends `CLOSING`, while a
`VERIFY_REJECT` returns the room to `ACTIVE`. After every active member sends `ACK_STOP`, the
engine appends `SEALED` and `finalizePurge` removes the registry entry, then the room directory.

## State machine

```mermaid
stateDiagram-v2
  [*] --> ACTIVE: open
  ACTIVE --> VERIFYING: PROPOSE_DONE
  ACTIVE --> CLOSING: PROPOSE_DONE, no verifiers
  VERIFYING --> CLOSING: all VERIFY_PASS
  VERIFYING --> ACTIVE: VERIFY_REJECT / ROUND_INVALIDATED
  CLOSING --> SEALED: all ACK_STOP
  ACTIVE --> SEALED: ABORT
  VERIFYING --> SEALED: ABORT
  CLOSING --> SEALED: ABORT
  SEALED --> PURGED: purge
  PURGED --> [*]
```

The control chain `refs/moot/control` is the ledger; `deriveState` replays it and never trusts the
cached `meta.status`. `PROPOSE_DONE` enters `VERIFYING`, and `VERIFY_REJECT` or a moved fingerprint
(`ROUND_INVALIDATED`) returns to `ACTIVE`. When every required verifier passes the engine appends
`CLOSING`; when every active member sends `ACK_STOP` it appends `SEALED`. `ABORT` seals the room
from any non-sealed state. `PURGED` is the terminal `RoomStatus`: the registry entry and directory
are gone, so `deriveState` no longer sees the room.
