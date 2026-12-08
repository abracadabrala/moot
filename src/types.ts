export type RoomStatus = 'ACTIVE' | 'VERIFYING' | 'CLOSING' | 'SEALED' | 'PURGED';

export interface Member {
  role: string; // free-form label: architect, worker, member, observer ...
  observer: boolean; // read-only; excluded from consensus denominators
  kicked: boolean; // removed from denominators by a human
  joined_at: string;
}

export interface Watcher {
  pid: number;
  agent: string;
  kind: 'watch' | 'park';
  started_at: string;
  lstart: string; // opaque `ps -o lstart=` string, used to confirm pid identity
}

export interface Parked {
  agent: string;
  since: string | null; // cursor at park time, for the RESUME command
  at: string;
  clipboard: boolean;
}

export interface RoomMeta {
  version: 1;
  id: string;
  name: string;
  topic: string;
  spec: string;
  workspace: string | null; // absolute path of the business repo this room is about
  status: RoomStatus; // cache for list/status; the control chain is authoritative
  created_at: string;
  updated_at: string;
  sealed_at: string | null;
  dormant_at: string | null; // ISO time the room went dormant; null while awake
  members: Record<string, Member>;
  watchers: Watcher[];
  parked: Parked[]; // agents waiting for a writer-side OS notification; no process
  archive: boolean; // append a one-line summary to history.log before purge
  max_hops: number; // default 8
}

export interface VerifyRound {
  round: number;
  proposer: string;
  room_sha: string; // full sha of refs/heads/main at proposal time, or 'none'
  ws_sha: string | null; // full sha of the business workspace commit, null when unbound
  ws_branch: string | null;
  ws_target: string | null;
  ws_dirty: boolean; // the proposal recorded an inexact snapshot (--ws-dirty)
  passes: string[];
  summary: string;
  proposed_at: string;
}

export interface RoomState {
  status: RoomStatus;
  round: number; // proposals so far
  verify: VerifyRound | null;
  acks: string[];
  aborted: boolean;
  last_control: string | null;
}

export type EventKind = 'msg' | 'control' | 'note' | 'file' | 'member';

export interface StreamEvent {
  sha: string; // full sha of the stream commit
  kind: EventKind;
  id: string; // Moot-Id
  ref: string; // ref that was updated
  commit: string; // full sha of the content commit
  type: string;
  from: string;
  to: string; // agent id or 'all'
  reply: boolean;
  eta: string | null;
  at: string;
  summary: string; // first line of the content, <= 160 chars
  issue: string | null;
  hop: number | null;
  room_sha: string | null;
  ws_sha: string | null;
  ws_dirty: boolean; // the event recorded Moot-Workspace-Dirty: true
}

export interface Io {
  out(line: string): void;
  /**
   * Aborts when stdout's reader goes away (EPIPE). A long-blocking command
   * such as `watch` uses it to stop waiting instead of running out its
   * timeout; commands that mutate state ignore it and run to completion.
   */
  signal?: AbortSignal;
  /**
   * Set by the MCP server: `open` and `join` append the MCP rules card, whose
   * long-wait command names this absolute engine path. The CLI leaves it unset
   * and appends the CLI card.
   */
  mcp?: { engine: string };
  /**
   * Set by the MCP server to its own pid. Every command that resolves a room
   * and an agent records it as that agent's session; when the server process
   * exits, GC can mark a room whose members all have ended sessions dormant.
   */
  sessionPid?: number;
}
export type CommandRun = (argv: string[], io: Io) => Promise<number>;

export interface PeerLiveness {
  agent: string;
  state: 'active' | 'recent' | 'idle' | 'gone';
  leaseAgeSec: number | null;
  watcher: boolean;
}
