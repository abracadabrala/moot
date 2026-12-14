# 6. Core module interfaces

Part of the Moot design contract. Index: [docs/README.md](../README.md).

Signatures are binding. Stubs with these signatures exist from the start; owners replace the bodies.

### paths.ts
```ts
export function mootHome(): string;                       // MOOT_HOME or ~/.moot
export function registryPath(): string;                   // <home>/registry.json
export function registryLockPath(): string;               // <home>/.registry.lock
export function roomsDir(): string;                       // <home>/rooms
export function roomDir(id: string): string;              // <home>/rooms/<id>
export function roomGitDir(id: string): string;           // <home>/rooms/<id>/moot.git
export function metaPath(id: string): string;             // <home>/rooms/<id>/meta.json
export function roomLockPath(id: string): string;         // <home>/rooms/<id>/.lock
export function leasePath(id: string, agent: string): string;   // <home>/rooms/<id>/leases/<agent>.alive
export function sessionPath(id: string, agent: string): string; // <home>/rooms/<id>/leases/<agent>.session
export function seenPath(id: string, agent: string): string;    // <home>/rooms/<id>/seen/<agent>
export function waitStreakPath(id: string, agent: string): string;
export function notifyStampPath(id: string, agent: string): string;  // <home>/rooms/<id>/notify/<agent>
export function historyPath(): string;                    // <home>/history.log
```

### errors.ts
```ts
export class MootError extends Error { readonly code: string; constructor(code: string, message: string); }
export function isMootError(e: unknown): e is MootError;
export type StdoutErrorKind = 'reader-gone' | 'write-failure';
export function classifyStdoutError(err: unknown): { kind: StdoutErrorKind; code: string };   // EPIPE/ECONNRESET -> reader-gone; anything else -> write-failure
```

### ids.ts
```ts
export function newUlid(): string;
export function short(sha: string | null | undefined): string;       // 7 chars or 'none'
export function shaMatches(full: string, prefix: string): boolean;   // prefix length >= 7
export function nowIso(): string;
export function slugify(name: string): string;                        // [a-z0-9-], <= 48 chars, never empty
export function parseEta(eta: string): number | null;                 // '30s' | '10m' | '2h' -> seconds, max 86400
```

### lock.ts
```ts
export interface LockOptions { timeoutMs?: number; }
export function withLock<T>(lockPath: string, fn: () => Promise<T>, opts?: LockOptions): Promise<T>;
export function withRoomLock<T>(roomId: string, fn: () => Promise<T>, opts?: LockOptions): Promise<T>;
export function withRegistryLock<T>(fn: () => Promise<T>, opts?: LockOptions): Promise<T>;
```

### git.ts
```ts
export class Git {
  readonly dir: string;
  constructor(dir: string);
  static initBare(dir: string): Promise<Git>;                 // git init --bare --initial-branch=main
  run(args: string[], opts?: { input?: string | Buffer; env?: Record<string, string> }): Promise<{ code: number; stdout: string; stderr: string }>;
  emptyTree(): Promise<string>;                               // cached per repository
  revParse(ref: string): Promise<string | null>;              // null when the ref does not exist
  commitTree(opts: { tree: string; parents: string[]; message: string; author: string }): Promise<string>;
  updateRef(ref: string, next: string, expected: string | null): Promise<void>;   // CAS; throws CAS_CONFLICT
  updateRefs(updates: { ref: string; next: string; expected: string | null }[]): Promise<void>;   // one atomic transaction; CAS_CONFLICT when any expectation fails
  catFile(spec: string): Promise<string>;                     // throws GIT_ERROR when missing
  catFileBatch(shas: string[]): Promise<{ sha: string; type: string; content: Buffer }[]>;
  hashObject(content: string | Buffer): Promise<string>;       // writes a blob, returns its sha
  lsTree(ref: string): Promise<{ path: string; mode: string; sha: string; size: number }[]>;
  revList(ref: string): Promise<string[]>;                    // newest first
  revListCount(ref: string): Promise<number>;
  mergeTree(a: string, b: string): Promise<{ ok: true; tree: string } | { ok: false; conflicts: string[] }>;
  notesAppend(target: string, message: string, author: string): Promise<string>;   // refs/notes/moot-review, returns the notes commit sha
  notesShow(target: string): Promise<string | null>;
}
```

### trailers.ts
```ts
export function formatCommit(body: string, trailers: Record<string, string>): string;   // body, blank line, "Key: value" lines, trailing newline
export function parseCommit(text: string): { body: string; trailers: Record<string, string> };
```
`parseCommit` reads the last blank-line-separated paragraph only if every line in it matches `/^[A-Za-z][A-Za-z0-9-]*: .*$/` and at least one key starts with `Moot-`. Otherwise the whole text is the body.

### stream.ts
```ts
export const REFS: {
  main: 'refs/heads/main'; control: 'refs/moot/control'; stream: 'refs/moot/stream'; notes: 'refs/notes/moot-review';
  issue(id: string): string; pr(agent: string, slug: string): string;
};
export function streamTip(git: Git): Promise<string | null>;
export function prepareEvent(git: Git, ev: Omit<StreamEvent, 'sha'>): Promise<{ sha: string; update: { ref: string; next: string; expected: string | null } }>;   // builds the stream commit without moving the ref
export function appendEvent(git: Git, ev: Omit<StreamEvent, 'sha'>): Promise<string>;   // prepareEvent + updateRefs; only for writes that move no other ref
export function readEvents(git: Git, since: string | null): Promise<StreamEvent[]>;      // oldest first
export function findEvent(git: Git, id: string): Promise<StreamEvent | null>;
export function shouldWake(ev: StreamEvent, me: string): boolean;
```
`refs/moot/stream` is the unified, append-only event index that makes a single cursor possible. Every write to the room appends exactly one stream commit (empty tree, one parent = previous tip, CAS) whose trailers carry the metadata. A write that also moves a content ref puts `prepareEvent(...).update` and its own ref update into one `git.updateRefs([...])` call, so the content and its index entry appear together or not at all.

```
<summary>
Moot-Event: msg|control|note|file|member
Moot-Id: Moot-Ref: Moot-Commit: Moot-Type: Moot-From: Moot-To: Moot-Requires-Reply: Moot-ETA: Moot-At: Moot-Issue: Moot-Hop: Moot-Room-SHA: Moot-Ws-SHA:
```

`readEvents(git, since)`: `null` → `[]` (only future events); `'ALL'` or `'none'` → the whole chain, `[]` while the stream ref does not exist; otherwise `git rev-list --reverse <since>..<tip>` and a batch read of just those commits (7+ char prefix accepted; a `since` that is neither `none`, `ALL` nor a stream commit is `BAD_CURSOR`). The watcher calls this every poll, so it must cost nothing when nothing changed.

`shouldWake`: see [section 8](08-wake-rules.md).

### proc.ts
```ts
export function isPidAlive(pid: number): boolean;                 // process.kill(pid, 0); EPERM counts as alive
export function procIdentity(pid: number): Promise<{ lstart: string; command: string } | null>;
export function selfLstart(): Promise<string | null>;               // this process's lstart, resolved once and cached
```
`procIdentity` runs `ps -p <pid> -o lstart=,command=` with the environment forced to `LC_ALL=C` and `TZ=UTC` and returns null when the process is gone. It never rejects: an invalid pid, a non-zero `ps` exit, no usable output line, and a `ps` that cannot be spawned or fails abnormally (`EPERM`, `ENOENT`, `EACCES`, `EAGAIN`, a timeout, a signal) all return null. `lstart` is locale- and timezone-dependent, so the fixed environment is what makes a verbatim comparison between two calls reliable. A null identity for a pid that is still alive means **unknown**, and unknown is handled conservatively everywhere: it never authorizes a `SIGTERM` or any other kill, and a keep decision (watcher liveness, lock staleness) counts it as live. `room.ts` re-exports both functions for its existing importers.

### room.ts
```ts
export function assertRoomId(id: string): void;
export function assertAgentId(id: string): void;
export function roomExists(id: string): Promise<boolean>;
export function loadMeta(id: string): Promise<RoomMeta>;            // ROOM_NOT_FOUND, BAD_ROOM_ID
export function saveMeta(meta: RoomMeta): Promise<void>;            // caller holds the room lock
export function createRoom(input: { name: string; topic: string; spec: string; workspace: string | null; agent: string; role: string; observer: boolean; archive: boolean }): Promise<RoomMeta>;
export function touchLease(id: string, agent: string): Promise<void>;
export function leaseAgeSec(id: string, agent: string): Promise<number | null>;
export function recordSession(id: string, agent: string, pid: number, opts?: { wake?: boolean }): Promise<void>;
export function addMember(meta: RoomMeta, agent: string, role: string, observer: boolean): void;
export function isMember(meta: RoomMeta, agent: string): boolean;
export function activeMembers(meta: RoomMeta): string[];            // not observer, not kicked, sorted
export function registerWatcher(id: string, w: Watcher): Promise<void>;   // takes the room lock itself
export function unregisterWatcher(id: string, pid: number): Promise<void>;
export function setParked(id: string, p: Parked): Promise<void>;          // replaces the entry for the same agent; takes the room lock itself
export function clearParked(id: string, agent: string): Promise<void>;    // takes the room lock itself
export function listRoomIds(): Promise<string[]>;
```
`createRoom` creates `moot.git`, `leases/`, writes `meta.json` with the opener as the first member, and does **not** touch the registry (the caller adds the entry under the registry lock). It does not choose the final id; `open` handles collisions by appending `-2`, `-3`. A new room starts with `parked: []`, and `setParked` / `clearParked` maintain it. Process identity comes from proc.ts.

`recordSession` validates both ids, appends `pid` to `<room>/leases/<agent>.session` once (or refreshes its mtime when already recorded), and keeps the 16 most recent pids. The file holds one decimal pid per line; the rewrite goes through a temp file in the same directory and a rename. Every filesystem failure is swallowed: the session file is a GC hint, never a reason for a room operation to fail. Unless `wake: false` is passed, the call wakes a dormant room under the room lock when the caller is a non-kicked member. Read-only commands (`inspect`, `show`, `file list/read/diff/export`, `watch`) pass `wake: false` so they do not wake a dormant room ahead of `join`'s member pruning; mutating commands record the session after their validation/mutation succeeds.

### registry.ts
```ts
export interface RegistryEntry { id: string; name: string; topic: string; workspace: string | null; status: RoomStatus; created_at: string; updated_at: string; }
export interface Registry { version: 1; rooms: RegistryEntry[]; }
export function readRegistry(): Promise<Registry>;                  // empty registry when missing or corrupt
export function registryAdd(entry: RegistryEntry): Promise<void>;
export function registryUpdate(id: string, patch: Partial<RegistryEntry>): Promise<void>;
export function registryRemove(id: string): Promise<void>;
export function registryFindByName(name: string): Promise<RegistryEntry | null>;
export function registryRequire(id: string): Promise<RegistryEntry>;   // ROOM_NOT_FOUND when the id is not registered
```

### messages.ts
```ts
export const MSG_TYPES = ['info', 'question', 'answer', 'request', 'blocked', 'ack'] as const;
export const CONTROL_TYPES = ['PROPOSE_DONE', 'VERIFY_PASS', 'VERIFY_REJECT', 'ACK_STOP'] as const;
export function defaultReply(type: string): boolean;                // true for question, request, blocked; false otherwise
export interface PostInput { room: string; agent: string; issue?: string; to: string; type: string; body: string; eta?: string; reply?: boolean; wsTarget?: string; wsBranch?: string; wsSha?: string; id?: string; }
export interface PostResult { id: string; sha: string; issue: string; hop: number; maxHops: number; duplicate: boolean; event: StreamEvent; }
export function postMessage(input: PostInput): Promise<PostResult>;  // takes the room lock itself
export function showMessage(room: string, id: string): Promise<{ ev: StreamEvent; body: string }[]>;   // one entry, or the whole issue when id starts with iss_
export function reviewCommit(input: { room: string; agent: string; sha: string; verdict: 'PASS' | 'COMMENT'; body: string; reply?: boolean }): Promise<{ id: string; sha: string; target: string; event: StreamEvent }>;
export function readSeen(room: string, agent: string): Promise<Set<string>>;
export function markSeen(room: string, agent: string, ids: string[]): Promise<void>;
```
`postMessage` (inside the room lock): reject when the room is `SEALED` (`ROOM_SEALED`), the sender is not a member (`NOT_MEMBER`), or is observer/kicked (`OBSERVER_READONLY` / `KICKED`). `to` must be a member or `all` (`UNKNOWN_TARGET`). Body is 1..16000 chars (`BODY_TOO_LARGE`). The issue ref is `refs/moot/issues/{issue}`; a new issue id is generated when `issue` is omitted. Hop = commits in the issue chain + 1; hop > `max_hops` → `HOP_LIMIT` with the message `ESCALATE_TO_HUMAN: issue hop limit reached`. If `id` is given and already present in the room on the same issue (or when `issue` is omitted) → return the existing event with `duplicate: true`; if `id` already exists on a different issue → `DUPLICATE_ID`. Then: content commit (empty tree, parent = issue tip) → prepare the stream event → one `git.updateRefs` transaction for the issue ref and `refs/moot/stream` → touch lease → update `meta.updated_at`. The result carries the appended event so the command layer can notify parked agents once the lock is released. `reviewCommit` lands `refs/notes/moot-review` and the stream event in one transaction the same way.

Message trailers: `Moot-Id Moot-Type Moot-From Moot-To Moot-Requires-Reply Moot-ETA Moot-Hop Moot-Max-Hops Moot-Issue Moot-Room-SHA Moot-Workspace-Target Moot-Workspace-Branch Moot-Workspace-SHA Moot-At`. `Moot-Room-SHA` is the current `main` tip (short).

Room-level fuses, both `ESCALATE_TO_HUMAN`:
- `PINGPONG_LIMIT`: walk the stream backwards from the newest event; count `msg` events with `reply === true` whose participants (including `--to all` back-and-forth) remain at most two distinct agents and include the incoming sender; stop at any non-`msg` event, any `msg` with `reply === false`, or a `msg` that widens the participant set past two. If the count is >= 8 and the new message is a `reply === true` `msg` whose sender appeared in that run, reject.
- `MESSAGE_LIMIT`: 200 `msg` events in the room.

`reviewCommit`: the target must be a commit that exists in the room (`UNKNOWN_SHA`). The note text is `[{verdict}] {agent}: {body}`, appended to `refs/notes/moot-review`. Stream event `kind: 'note'`, `to` = the `Moot-From` trailer of the target commit when present, else `all`; `reply` defaults to `verdict === 'COMMENT'`.

### state.ts
```ts
export interface SignalInput { room: string; agent: string; type: 'PROPOSE_DONE' | 'VERIFY_PASS' | 'VERIFY_REJECT' | 'ACK_STOP'; roomSha?: string; wsSha?: string; wsTarget?: string; wsBranch?: string; wsDirty?: boolean; summary: string; issue?: string; }
export interface SignalResult { type: string; status: RoomStatus; round: number; sealed: boolean; passes: string[]; acks: string[]; needVerify: string[]; needAck: string[]; roomSha: string | null; wsSha: string | null; wsDirty: boolean; events: StreamEvent[]; message: string; }
export function deriveState(git: Git, meta: RoomMeta): Promise<RoomState>;
export function requiredVerifiers(meta: RoomMeta, state: RoomState): string[];
export function requiredAcks(meta: RoomMeta): string[];
export function signal(input: SignalInput): Promise<SignalResult>;       // takes the room lock itself
export function kick(room: string, agent: string, by: string, reason: string): Promise<SignalResult>;
export function abortRoom(room: string, by: string, reason: string): Promise<SignalResult>;
```
`deriveState` replays `refs/moot/control` oldest-to-newest and is the single source of truth for status ([section 7](07-state-machine.md)). `signal`, `kick` and `abortRoom` only append events and return them in `events`; they never purge. The command layer, once the room lock is released, calls `notifyParked(room, result.events)` and then `finalizePurge(room)` when `result.sealed` is true.

### gc.ts
```ts
export function finalizePurge(room: string): Promise<{ reaped: number[]; terminated: number[] }>;
export function gcZombies(): Promise<string[]>;
export function appendHistory(line: string): Promise<void>;
```
`finalizePurge`: wait up to 8 s (poll every 200 ms) for every registered watcher pid to exit; for each survivor send `SIGTERM` only if `procIdentity(pid)` still matches the recorded `lstart` **and** the command line contains `moot` and the room id; then, under the room lock: confirm the state is `SEALED`; write the history line when `meta.archive` is set; remove the registry entry (registry lock, taken inside the room lock); and only then remove the room directory (after `assertRoomId` and after checking that the resolved path is a direct child of `roomsDir()` and contains `meta.json`). Index first, directory second: a concurrent `list` or `join` must never see a half-deleted room, and a crash between the two steps leaves an unregistered directory that `gcZombies` removes.

`gcZombies` removes, and returns the ids of: registry entries whose directory no longer exists (the entry is dropped); directories without a readable `meta.json` older than 60 s; directories not present in the registry and older than 60 s; and rooms whose derived state is `SEALED` (via `finalizePurge`). It never touches a room with a live watcher. A registered, non-`SEALED` room with no live watcher is never deleted for being idle: it becomes dormant, and only the retention purges it.

Dormancy has two rules. The **session rule** applies when at least one non-kicked member has a session file and every non-kicked member has one (or when no non-kicked member is left): the sessions are the room's liveness. A live recorded pid keeps the room awake; when none is alive, the room becomes dormant once the newest session-file mtime is at least `MOOT_GC_SESSION_GRACE_MS` old (default 60 000 ms). Those sessions can never return, so this rule drops non-kicked members while preserving any `kicked` entries and clears `parked` and `watchers`; the event stream keeps the record, and only `join` can admit an agent again. The **idle rule** applies when liveness is unknown — some non-kicked member has no session file, or no session file holds a valid pid. It marks the room dormant when there has been no activity for `MOOT_DORMANT_IDLE_MS` (default 1 800 000 ms). Activity is the newest of `meta.updated_at`, the committer time of the `refs/moot/stream` tip, and the newest lease mtime under `<room>/leases/`. This rule cannot know who is gone, so it leaves the member list alone.

When `join` wakes a dormant room, it keeps only the members the engine has heard from — a live watcher, a live pid in the member's session file, or a lease inside `MOOT_DORMANT_IDLE_MS` — and drops the others together with their `parked` and `watchers` entries, so the resumed room can still gather the acknowledgements it needs to seal. If waking leaves no active members while the room is `VERIFYING` or `CLOSING`, `join` invalidates the stalled round back to `ACTIVE` so the resuming agent joins as a reviewer rather than an observer.

Marking a room dormant runs under the room lock and re-checks that no watcher is live and no recorded session pid is alive; a room that vanished is a no-op. A dormant room stays hidden from discovery and is purged once `dormant_at` is older than `MOOT_DORMANT_TTL_MS` (default 604 800 000 ms, seven days); that purge is also re-checked under the room lock, and it appends one history line with `event=EXPIRED by=engine` before removing the registry entry and the directory. A room that only became dormant is not returned by `gcZombies`; only a purge is.

The session scan reads `<room>/leases/<agent>.session` for every non-kicked member and treats every integer greater than 1 in those files as a session pid. A file with no valid pid still counts as a session file, so such a room falls under the idle rule.

History line: `{ISO} room={id} event=SEALED|ABORTED|EXPIRED by={agent} topic="{topic}" summary="{first 200 chars of the last verify summary}"`. Aborts are always logged, whatever `archive` says; a dormant room's expiry is always logged with `by=engine`.

### files.ts
```ts
export const FILE_LIMITS = { maxWriteBytes: 1_048_576, maxInlineBytes: 65_536, readChars: 4000, maxPathLen: 200, maxFilesPerRef: 200, maxRefBytes: 67_108_864 } as const;
export interface FileEntry { path: string; bytes: number; lines: number; sha: string; }
export function listFiles(room: string, ref?: string): Promise<{ ref: string; tip: string | null; files: FileEntry[] }>;
export function readFile(room: string, path: string, opts?: { ref?: string; start?: number; end?: number }): Promise<{ ref: string; path: string; totalLines: number; start: number; end: number; text: string; truncated: boolean }>;
export function writeFile(room: string, agent: string, path: string, content: Buffer, opts: { pr?: string; message?: string }): Promise<{ ref: string; commit: string; unchanged: boolean; cursor: string | null }>;
export function diffPr(room: string, agent: string, pr: string): Promise<{ stat: string; patch: string }>;
export function mergePr(room: string, agent: string, pr: string, message?: string): Promise<{ commit: string; stat: string; cursor: string | null }>;
export function exportFile(room: string, path: string, out: string, opts?: { ref?: string; force?: boolean }): Promise<{ out: string; bytes: number }>;
```
- Default ref is `main`. With `pr`, the ref is `refs/heads/pr/{agent}-{slug}`; its base is the existing PR tip, else the `main` tip.
- Writes to `main` are allowed only while the derived state is `ACTIVE`; otherwise `ROOM_FROZEN`. PR-branch writes are allowed in any state except `SEALED`.
- A write whose resulting tree equals the current tip's tree creates no commit (`unchanged: true`).
- `mergePr` uses `git merge-tree --write-tree main pr`; on conflict it throws `MERGE_CONFLICT` listing the paths and leaves `main` untouched.
- Each write/merge appends a `file` stream event (`from: agent`, `to: 'all'`, `reply: false`), landing the file ref and `refs/moot/stream` in one `git.updateRefs` transaction, and refreshes the writer's lease.
- `readFile` takes a 1-based inclusive line range and caps output at 4000 characters.
- `exportFile`: `out` may be a directory (the file keeps its basename) or a file path. It refuses to overwrite (`EXPORT_EXISTS`) without `force`, resolves symlinks across all existing ancestors and any symlink destination (including dangling symlinks) to refuse any destination inside `MOOT_HOME` or inside the room (`EXPORT_FORBIDDEN`), creates missing parent directories, and re-verifies before writing.
- Content limits: more than `maxWriteBytes` → `FILE_TOO_LARGE`; inline content (`--body`, MCP `content`) over `maxInlineBytes` → `FILE_TOO_LARGE` with the hint to use `--from`. A write that would take the target ref past `maxFilesPerRef` files or `maxRefBytes` total bytes is `FILE_TOO_LARGE`: rooms hold intermediate files, not a disk dump.

### watcher.ts
```ts
export type WakeReason = 'EVENT' | 'TIMEOUT' | 'SEALED' | 'ABORTED' | 'KICKED' | 'STALLED' | 'ROOM_GONE';
export interface WatchOptions { room: string; agent: string; since: string | null; timeoutSec: number; debounceMs?: number; maxAggregateMs?: number; pollMs?: number; patrolMs?: number; signal?: AbortSignal; }
export interface WatchResult { reason: WakeReason; cursor: string | null; status: RoomStatus; events: StreamEvent[]; superseded: Set<string>; bodies: Map<string, string>; peers: PeerLiveness[]; stalled: { agent: string; eta: string; overdueSec: number }[]; omitted: number; waitedSec: number; }
export function watch(opts: WatchOptions): Promise<WatchResult>;
```
See [section 8](08-wake-rules.md) for the algorithm. After registering, the watcher re-reads `meta.json` to confirm its record; if the room disappears between registration and that confirmation, it returns `ROOM_GONE`, the same result as a later removal, and the exit cleanup still unregisters its pid.

### notify.ts
```ts
export function park(input: { room: string; agent: string; since: string | null; clipboard?: boolean; watchdog?: boolean }): Promise<{ resume: string; watchdogPid: number | null }>;
export function notifyParked(room: string, events: StreamEvent[]): Promise<string[]>;                  // called by writers once the room lock is released
export function sendOsNotification(title: string, subtitle: string, body: string): Promise<boolean>;   // osascript on macOS, notify-send on Linux
export function copyToClipboard(text: string): Promise<boolean>;                                       // pbcopy / wl-copy / xclip
export function runWatchdog(input: { room: string; agent: string; since: string | null }): Promise<void>;
```
`park` spawns nothing. It records `{agent, since, at, clipboard}` in `meta.parked` (replacing any entry for that agent) and returns the RESUME command. The notification is sent by whoever writes the next relevant event: `notifyParked` reads `meta.parked` without a lock and, for each parked agent, takes the newest event for which `shouldWake(ev, agent)` holds; when the stamp file `notifyStampPath(room, agent)` is older than 10 s it sends one notification — title `Moot`, subtitle `{room} · {agent}`, body `{summary} — {from} → {to}` — copies the RESUME command when `clipboard` is set, touches the stamp, and returns the notified agents. Commands `post`, `review` and `signal` call it after their write returns; `signal` calls it before `finalizePurge`, so a SEALED notification is not lost to the purge. A writer-side notification needs no background process, nothing to reap, and works when a desktop sandbox would kill or mute a detached child.

`park --watchdog` additionally spawns `process.execPath <this script> _notify --room ... --agent ... --since ...` detached with ignored stdio, registers it as a watcher of kind `park`, and returns its pid. `runWatchdog` is `watch` with a 6 h timeout that sends one OS notification only on `STALLED` (events are the writer's job) and then exits. The watchdog is best-effort: a sandbox may kill it or block `osascript`, and nothing depends on it.

### render.ts and rules.ts
```ts
export function newNonce(): string;
export function escapeUntrusted(text: string): string;
export function wrapUntrusted(kind: 'MESSAGE' | 'FILE', attrs: Record<string, string>, body: string, nonce: string): string[];
export function renderEvents(evs: StreamEvent[], bodies: Map<string, string>, caps: { maxBodyChars: number; maxTotalChars: number }, ctx?: { room?: string; maxHops?: number; superseded?: ReadonlySet<string> }): string[];
export function renderPeers(peers: PeerLiveness[]): string;
export function estimateTokens(text: string): number;
export const RULES_CARD_TEMPLATE: string;      // CLI card, static, section 11
export const MCP_RULES_CARD_TEMPLATE: string;  // MCP card, static, section 11
export function rulesCard(ctx: { room: string; agent: string; cursor: string; status: RoomStatus }, mcp?: { engine: string }): string[];
```

### args.ts
```ts
export interface ParsedArgs { opts: Record<string, string | true>; positional: string[]; }
export function parseArgs(argv: string[], booleans?: string[]): ParsedArgs;   // --k v, --k=v, --flag, --no-flag; unknown option -> USAGE
export function optString(p: ParsedArgs, key: string): string | undefined;
export function optBool(p: ParsedArgs, key: string, fallback?: boolean): boolean;
export function optInt(p: ParsedArgs, key: string): number | undefined;
export function rejectUnexpectedPositional(p: ParsedArgs, opts?: { allowed?: number; hint?: string }): void;   // USAGE with the command's own hint
```
