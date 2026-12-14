import { type FSWatcher, watch as fsWatch } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import type { PeerLiveness, RoomMeta, RoomStatus, StreamEvent, Watcher } from '../types';
import { isMootError, MootError } from './errors';
import { Git } from './git';
import { nowIso, parseEta } from './ids';
import { metaPath, roomGitDir } from './paths';
import { isPidAlive, procIdentity } from './proc';
import { readRegistry } from './registry';
import {
  assertAgentId,
  assertRoomId,
  clearParked,
  isMember,
  leaseAgeSec,
  loadMeta,
  registerWatcher,
  touchLease,
  unregisterWatcher,
} from './room';
import { deriveState } from './state';
import { readEvents, readSingleEvent, shouldWake, streamTip, validateCursor } from './stream';
import { parseCommit } from './trailers';

export type WakeReason =
  | 'EVENT'
  | 'TIMEOUT'
  | 'SEALED'
  | 'ABORTED'
  | 'KICKED'
  | 'STALLED'
  | 'ROOM_GONE';

export interface WatchOptions {
  room: string;
  agent: string;
  since: string | null;
  timeoutSec: number;
  debounceMs?: number;
  maxAggregateMs?: number;
  pollMs?: number;
  patrolMs?: number;
  /** `--force`: start a second watcher although one is already alive for this agent. */
  force?: boolean;
  /** A `park --watchdog` process registers itself as kind `park`. */
  kind?: 'watch' | 'park';
  /** Fires when the caller no longer needs the result (for example, EPIPE). */
  signal?: AbortSignal;
}

export interface WatchResult {
  reason: WakeReason;
  cursor: string | null;
  status: RoomStatus;
  events: StreamEvent[];
  /** PROPOSE_DONE ids a newer VERIFY_REJECT/ROUND_INVALIDATED has superseded. */
  superseded: Set<string>;
  /** Visible events dropped because only the 40 most recent are returned. */
  omitted: number;
  bodies: Map<string, string>;
  peers: PeerLiveness[];
  stalled: { agent: string; eta: string; overdueSec: number }[];
  waitedSec: number;
}

interface StallEntry {
  agent: string;
  eta: string;
  overdueSec: number;
}

const DEFAULT_DEBOUNCE_MS = 2000;
const DEFAULT_MAX_AGGREGATE_MS = 10_000;
const DEFAULT_POLL_MS = 2000;
const DEFAULT_PATROL_MS = 30_000;
const DEFAULT_STALL_GRACE_MS = 180_000;
/** A terminal control event must beat the purge grace period, never the debounce. */
const TERMINAL_DELAY_MS = 500;
const RECENT_LEASE_SEC = 90;
const MIN_POLL_MS = 5;
/** DESIGN 8.5: one wake carries at most this many visible events. */
const MAX_VISIBLE_EVENTS = 40;
const BODY_KINDS: ReadonlySet<string> = new Set(['msg', 'control']);
const TERMINAL_PRIORITY: Record<string, number> = { SEALED: 1, ABORTED: 2, KICKED: 3 };
/** Thrown only to unwind the loop once a signal has been recorded. */
const STOP = Symbol('moot-watch-stop');

function envMs(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return fallback;
  return Math.floor(value);
}

function nonNegative(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value < 0) return fallback;
  return value;
}

/**
 * A room exists while its `meta.json` does. A lease touch during a purge can
 * recreate the directory, so the directory alone is not evidence of a room.
 */
async function roomPresent(room: string): Promise<boolean> {
  try {
    await stat(metaPath(room));
    return true;
  } catch {
    return false;
  }
}

/**
 * A bare repository is still there while its HEAD, objects and refs are. The
 * purge removes the room directory recursively, so any of the three can go
 * before `meta.json`; statting them recognizes that without running git and
 * turning the removal into GIT_ERROR.
 */
async function repoPresent(room: string): Promise<boolean> {
  const dir = roomGitDir(room);
  try {
    const [head, objects, refs] = await Promise.all([
      stat(path.join(dir, 'HEAD')),
      stat(path.join(dir, 'objects')),
      stat(path.join(dir, 'refs')),
    ]);
    return head.isFile() && objects.isDirectory() && refs.isDirectory();
  } catch {
    return false;
  }
}

/** Gone = `meta.json` missing, or the bare repository no longer looks like one. */
async function roomGone(room: string): Promise<boolean> {
  return !(await roomPresent(room)) || !(await repoPresent(room));
}

/**
 * A git call can fail while HEAD, objects and refs still exist because the
 * purge already deleted the objects underneath. The purge removes the
 * registry entry before it touches any file, so a room whose id is no longer
 * in the index is gone, not broken.
 */
async function goneAfterGitFailure(room: string): Promise<boolean> {
  if (await roomGone(room)) return true;
  const registry = await readRegistry();
  return !registry.rooms.some((entry) => entry.id === room);
}

async function watcherIsAlive(record: Watcher): Promise<boolean> {
  if (!isPidAlive(record.pid)) return false;
  // An empty recorded lstart, or a `ps` that cannot answer, leaves the
  // identity unknown: unknown counts as live, as it does everywhere a
  // decision keeps a watcher rather than signalling it.
  if (record.lstart === '') return true;
  const identity = await procIdentity(record.pid);
  return identity === null || identity.lstart === record.lstart;
}

async function hasLiveWatcher(meta: RoomMeta, agent: string): Promise<boolean> {
  for (const record of meta.watchers) {
    if (record.agent !== agent) continue;
    if (await watcherIsAlive(record)) return true;
  }
  return false;
}

/**
 * Live `watch` watcher for duplicate-watcher detection (`AGENT_ID_IN_USE`).
 * `kind === 'park'` watchdogs do not block a resuming `watch` command.
 */
async function liveWatcherOf(meta: RoomMeta, agent: string): Promise<Watcher | null> {
  for (const record of meta.watchers) {
    if (record.agent !== agent || record.kind === 'park') continue;
    if (await watcherIsAlive(record)) return record;
  }
  return null;
}

/** DESIGN 8: active is a live registered watcher; otherwise lease age decides. */
function liveness(agent: string, live: boolean, leaseAge: number | null): PeerLiveness {
  let state: PeerLiveness['state'] = 'gone';
  if (live) state = 'active';
  else if (leaseAge !== null && leaseAge <= RECENT_LEASE_SEC) state = 'recent';
  else if (leaseAge !== null) state = 'idle';
  return { agent, state, leaseAgeSec: leaseAge, watcher: live };
}

async function computePeers(room: string, meta: RoomMeta): Promise<PeerLiveness[]> {
  const peers: PeerLiveness[] = [];
  for (const agent of Object.keys(meta.members).sort()) {
    const live = await hasLiveWatcher(meta, agent);
    const leaseAge = await leaseAgeSec(room, agent);
    peers.push(liveness(agent, live, leaseAge));
  }
  return peers;
}

/** Public, addressed to me, or a control event; never my own events (DESIGN 8.5). */
function visibleToMe(ev: StreamEvent, me: string): boolean {
  if (ev.from === me) return false;
  return ev.to === 'all' || ev.to === me || ev.kind === 'control';
}

/**
 * DESIGN 8: a PROPOSE_DONE is superseded when a newer VERIFY_REJECT or
 * ROUND_INVALIDATED in the control chain names the same or a later round.
 * Scanning backwards tracks the newest rejection round seen so far; a
 * proposal older than that rejection and at or below its round is dead.
 */
function supersededProposals(controlEvents: StreamEvent[]): Set<string> {
  const superseded = new Set<string>();
  let rejectionRound = Number.NEGATIVE_INFINITY;
  for (let i = controlEvents.length - 1; i >= 0; i--) {
    const ev = controlEvents[i];
    if (ev.kind !== 'control') continue;
    const round = ev.hop ?? 0;
    if (ev.type === 'VERIFY_REJECT' || ev.type === 'ROUND_INVALIDATED') {
      if (round > rejectionRound) rejectionRound = round;
      continue;
    }
    if (ev.type === 'PROPOSE_DONE' && round <= rejectionRound) superseded.add(ev.id);
  }
  return superseded;
}

function terminalReason(events: StreamEvent[], me: string): WakeReason | null {
  let best: WakeReason | null = null;
  for (const ev of events) {
    if (ev.kind !== 'control') continue;
    let reason: WakeReason | null = null;
    if (ev.type === 'MEMBER_KICK' && ev.to === me) reason = 'KICKED';
    else if (ev.type === 'ABORT') reason = 'ABORTED';
    else if (ev.type === 'SEALED') reason = 'SEALED';
    if (reason === null) continue;
    if (best === null || TERMINAL_PRIORITY[reason] > TERMINAL_PRIORITY[best]) best = reason;
  }
  return best;
}

/** Sender when the promise is addressed to me or all; recipient when I made it. */
function debtorOf(ev: StreamEvent, me: string, meta: RoomMeta): string | null {
  if (ev.to === me || ev.to === 'all') return ev.from === me ? null : ev.from;
  if (ev.from === me && isMember(meta, ev.to)) return ev.to;
  return null;
}

/**
 * DESIGN 8: an event that carries an ETA and requires a reply sets a horizon.
 * Only the newest room event can still be unanswered, so only it is checked.
 */
async function detectStall(
  room: string,
  meta: RoomMeta,
  me: string,
  newest: StreamEvent | null,
  now: number,
  graceFloorMs: number,
): Promise<StallEntry[]> {
  if (newest === null || newest.eta === null || !newest.reply) return [];
  const etaSec = parseEta(newest.eta);
  if (etaSec === null) return [];
  const debtor = debtorOf(newest, me, meta);
  if (debtor === null || debtor === me) return [];
  const at = Date.parse(newest.at);
  if (Number.isNaN(at)) return [];

  const horizon = at + etaSec * 1000;
  const graceMs = Math.max(graceFloorMs, etaSec * 500);
  if (now < horizon + graceMs) return [];
  if (await hasLiveWatcher(meta, debtor)) return [];
  const leaseAge = await leaseAgeSec(room, debtor);
  if (leaseAge !== null && leaseAge * 1000 <= graceMs) return [];

  return [
    {
      agent: debtor,
      eta: newest.eta,
      overdueSec: Math.max(0, Math.floor((now - horizon) / 1000)),
    },
  ];
}

/**
 * Bodies are the commit messages without their trailer paragraph. Only messages
 * and control events carry one: a note's text lives in the notes tree, not in
 * its commit message. A missing object must not kill the watcher; the event
 * then renders as an index line instead.
 */
async function readBodies(git: Git, events: StreamEvent[]): Promise<Map<string, string>> {
  const bodies = new Map<string, string>();
  for (const ev of events) {
    if (!BODY_KINDS.has(ev.kind) || ev.commit === '') continue;
    try {
      const raw = await git.catFile(ev.commit);
      const separator = raw.indexOf('\n\n');
      const message = separator < 0 ? '' : raw.slice(separator + 2);
      bodies.set(ev.id, parseCommit(message).body);
    } catch {
      // Header-only rendering is the safe degradation.
    }
  }
  return bodies;
}

function secondsSince(start: number): number {
  return Math.max(0, Math.floor((Date.now() - start) / 1000));
}

export async function watch(opts: WatchOptions): Promise<WatchResult> {
  const room = opts.room;
  const agent = opts.agent;
  assertRoomId(room);
  assertAgentId(agent);

  const kind = opts.kind ?? 'watch';
  const startedAt = Date.now();
  const debounceMs = nonNegative(
    opts.debounceMs ?? envMs('MOOT_WATCH_DEBOUNCE_MS', DEFAULT_DEBOUNCE_MS),
    DEFAULT_DEBOUNCE_MS,
  );
  const maxAggregateMs = Math.max(
    debounceMs,
    nonNegative(
      opts.maxAggregateMs ?? envMs('MOOT_WATCH_MAX_AGGREGATE_MS', DEFAULT_MAX_AGGREGATE_MS),
      DEFAULT_MAX_AGGREGATE_MS,
    ),
  );
  const pollMs = Math.max(
    MIN_POLL_MS,
    nonNegative(opts.pollMs ?? envMs('MOOT_WATCH_POLL_MS', DEFAULT_POLL_MS), DEFAULT_POLL_MS),
  );
  const patrolMs = Math.max(
    MIN_POLL_MS,
    nonNegative(
      opts.patrolMs ?? envMs('MOOT_WATCH_PATROL_MS', DEFAULT_PATROL_MS),
      DEFAULT_PATROL_MS,
    ),
  );
  const stallGraceFloorMs = nonNegative(
    envMs('MOOT_STALL_GRACE_MS', DEFAULT_STALL_GRACE_MS),
    DEFAULT_STALL_GRACE_MS,
  );
  const terminalDelayMs = Math.min(TERMINAL_DELAY_MS, debounceMs, maxAggregateMs);
  const timeoutSec = Number.isFinite(opts.timeoutSec) ? Math.max(0, opts.timeoutSec) : 0;
  const deadline = startedAt + timeoutSec * 1000;

  const git = new Git(roomGitDir(room));
  const meta = await loadMeta(room);
  if (!isMember(meta, agent)) {
    throw new MootError('NOT_MEMBER', `${agent} is not a member of room ${room}`);
  }
  // The purge can remove moot.git before meta.json. Nothing is registered yet,
  // so a room that is already gone is ROOM_NOT_FOUND, as before.
  if (await roomGone(room)) {
    throw new MootError('ROOM_NOT_FOUND', `no such room: ${room}`);
  }

  let status: RoomStatus;
  let aborted = false;
  let cursor: string | null;
  let tip: string | null;
  try {
    const state = await deriveState(git, meta);
    status = state.status;
    aborted = state.aborted;
    tip = await streamTip(git);
    cursor = opts.since ?? tip;
  } catch (err) {
    if (await goneAfterGitFailure(room)) {
      throw new MootError('ROOM_NOT_FOUND', `no such room: ${room}`);
    }
    throw err;
  }

  let newest: StreamEvent | null = null;
  try {
    newest = await readSingleEvent(git, tip);
    // An invalid cursor must fail before the watcher registers itself.
    if (opts.since !== null) await validateCursor(git, opts.since);
  } catch (err) {
    if (await goneAfterGitFailure(room)) {
      throw new MootError('ROOM_NOT_FOUND', `no such room: ${room}`);
    }
    throw err;
  }

  if (status === 'SEALED') {
    return {
      reason: aborted ? 'ABORTED' : 'SEALED',
      cursor,
      status,
      events: [],
      superseded: new Set(),
      omitted: 0,
      bodies: new Map(),
      peers: await computePeers(room, meta),
      stalled: [],
      waitedSec: secondsSince(startedAt),
    };
  }

  if (meta.members[agent]?.kicked === true) {
    return {
      reason: 'KICKED',
      cursor: tip,
      status,
      events: [],
      superseded: new Set(),
      omitted: 0,
      bodies: new Map(),
      peers: await computePeers(room, meta),
      stalled: [],
      waitedSec: secondsSince(startedAt),
    };
  }

  // The caller's reader is gone (EPIPE): do not register or wait at all.
  const abortSignal = opts.signal;
  const callerGone = (): boolean => abortSignal?.aborted === true;
  if (callerGone()) {
    return {
      reason: 'TIMEOUT',
      cursor,
      status,
      events: [],
      superseded: new Set(),
      omitted: 0,
      bodies: new Map(),
      peers: [],
      stalled: [],
      waitedSec: secondsSince(startedAt),
    };
  }

  if (kind === 'watch' && opts.force !== true) {
    const live = await liveWatcherOf(meta, agent);
    if (live !== null) {
      throw new MootError(
        'AGENT_ID_IN_USE',
        `agent ${agent} already has a watcher (pid ${live.pid}); pass --force to watch anyway`,
      );
    }
  }

  const identity = await procIdentity(process.pid);
  const self: Watcher = {
    pid: process.pid,
    agent,
    kind,
    started_at: nowIso(),
    lstart: identity?.lstart ?? '',
  };

  let registered = false;
  let fsWatcher: FSWatcher | null = null;
  let wake: () => void = () => {};
  let terminating: NodeJS.Signals | null = null;

  const onSigint = (): void => {
    terminating = 'SIGINT';
    wake();
  };
  const onSigterm = (): void => {
    terminating = 'SIGTERM';
    wake();
  };

  // The CLI aborts this signal when stdout's pipe breaks. Waking the sleep is
  // enough: the loop checks the signal and returns without touching the room.
  const abort = abortSignal;
  const onAbort = (): void => wake();
  abort?.addEventListener('abort', onAbort, { once: true });

  const sleepFor = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      let settled = false;
      let timer: NodeJS.Timeout | null = null;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        if (timer !== null) clearTimeout(timer);
        if (wake === finish) wake = () => {};
        resolve();
      };
      timer = setTimeout(finish, Math.max(0, Math.min(ms, 2_147_483_647)));
      wake = finish;
    });

  process.once('SIGINT', onSigint);
  process.once('SIGTERM', onSigterm);

  const pendingEvents: StreamEvent[] = [];
  // Every control event since the cursor, including this agent's own: a
  // proposal is superseded by a rejection even when this agent wrote it.
  const controlEvents: StreamEvent[] = [];
  let superseded: Set<string> = new Set();
  let firstPendingAt: number | null = null;
  let lastActivityAt = 0;
  let terminal: WakeReason | null = null;
  let stalled: StallEntry[] = [];
  let livePeers: PeerLiveness[] = [];
  let nextPatrolAt = startedAt;

  const finish = async (reason: WakeReason): Promise<WatchResult> => {
    try {
      const fresh = await loadMeta(room);
      livePeers = await computePeers(room, fresh);
      status = (await deriveState(git, fresh)).status;
    } catch {
      // The room is gone (or unreadable): report the last snapshot we had.
    }
    // Only the newest visible events fit one wake; the rest are counted.
    const kept = pendingEvents.slice(-MAX_VISIBLE_EVENTS);
    return {
      reason,
      cursor,
      status,
      events: kept,
      superseded,
      omitted: pendingEvents.length - kept.length,
      bodies: await readBodies(git, kept),
      peers: livePeers,
      stalled,
      waitedSec: secondsSince(startedAt),
    };
  };

  try {
    await registerWatcher(room, self);
    // registerWatcher is a silent no-op when the room vanished; either way our
    // pid must be cleaned up on exit, so mark it registered before confirming.
    registered = true;
    let confirmed: RoomMeta;
    try {
      confirmed = await loadMeta(room);
    } catch (err) {
      if (!isMootError(err) || err.code !== 'ROOM_NOT_FOUND') throw err;
      // The room can vanish between registration and this confirmation; treat
      // that like any later removal rather than failing the watch.
      return await finish('ROOM_GONE');
    }
    if (!confirmed.watchers.some((record) => record.pid === self.pid)) {
      throw new MootError('ROOM_NOT_FOUND', `no such room: ${room}`);
    }
    if (terminating !== null) throw STOP;
    if (await roomGone(room)) return await finish('ROOM_GONE');
    await touchLease(room, agent);
    if (kind === 'watch') {
      await clearParked(room, agent).catch(() => {});
    }

    try {
      fsWatcher = fsWatch(path.join(roomGitDir(room), 'refs'), { recursive: true }, () => wake());
      fsWatcher.on('error', () => {});
    } catch {
      // The 2 s poll is the documented fallback for refs that cannot be watched.
      fsWatcher = null;
    }

    for (;;) {
      if (terminating !== null) throw STOP;
      if (callerGone()) return await finish('TIMEOUT');
      if (await roomGone(room)) return await finish('ROOM_GONE');

      let fresh: StreamEvent[];
      try {
        fresh = await readEvents(git, cursor === null ? 'ALL' : cursor);
      } catch (err) {
        if (await goneAfterGitFailure(room)) return await finish('ROOM_GONE');
        throw err;
      }

      if (fresh.length > 0) {
        const latest = fresh[fresh.length - 1];
        cursor = latest.sha;
        newest = latest;
        for (const ev of fresh) {
          if (ev.kind === 'control') controlEvents.push(ev);
          if (visibleToMe(ev, agent)) pendingEvents.push(ev);
        }
        lastActivityAt = Date.now();
      }

      // Wake on what this agent can see: its own events are never rendered,
      // so they never wake it, and a superseded proposal is dead traffic.
      superseded = supersededProposals(controlEvents);
      const waking = pendingEvents.filter((ev) => !superseded.has(ev.id) && shouldWake(ev, agent));
      if (waking.length > 0) {
        if (firstPendingAt === null) {
          firstPendingAt = lastActivityAt > 0 ? lastActivityAt : Date.now();
        }
        terminal = terminalReason(waking, agent);
      } else {
        // The only candidates were superseded or our own: keep waiting and
        // let the cursor stand past them.
        firstPendingAt = null;
        terminal = null;
      }

      const afterRead = Date.now();
      if (terminal !== null && firstPendingAt !== null) {
        if (afterRead - firstPendingAt >= terminalDelayMs || afterRead >= deadline) {
          return await finish(terminal);
        }
      }
      if (afterRead >= deadline) {
        if (firstPendingAt !== null) return await finish('EVENT');
        return await finish('TIMEOUT');
      }
      if (firstPendingAt !== null) {
        const quiet = afterRead - lastActivityAt;
        const aggregate = afterRead - firstPendingAt;
        if (quiet >= debounceMs || aggregate >= maxAggregateMs) return await finish('EVENT');
      }

      if (afterRead >= nextPatrolAt) {
        let patrolMeta: RoomMeta;
        try {
          patrolMeta = await loadMeta(room);
        } catch {
          return await finish('ROOM_GONE');
        }
        try {
          await touchLease(room, agent);
        } catch {
          if (await roomGone(room)) return await finish('ROOM_GONE');
        }
        livePeers = await computePeers(room, patrolMeta);
        const stall = await detectStall(
          room,
          patrolMeta,
          agent,
          newest,
          Date.now(),
          stallGraceFloorMs,
        );
        if (stall.length > 0) {
          stalled = stall;
          return await finish('STALLED');
        }
        try {
          status = (await deriveState(git, patrolMeta)).status;
        } catch {
          // Keep the previous status when the control plane cannot answer.
        }
        nextPatrolAt = afterRead + patrolMs;
      }

      const now = Date.now();
      let delay = pollMs;
      if (firstPendingAt !== null) {
        delay = Math.min(
          delay,
          Math.max(0, debounceMs - (now - lastActivityAt)),
          Math.max(0, maxAggregateMs - (now - firstPendingAt)),
        );
        if (terminal !== null) {
          delay = Math.min(delay, Math.max(0, terminalDelayMs - (now - firstPendingAt)));
        }
      }
      delay = Math.min(delay, Math.max(0, nextPatrolAt - now), Math.max(0, deadline - now));
      const sleeping = sleepFor(Math.max(0, delay));
      // An abort that raced the sleep setup may have called the previous
      // wake; re-check now that `wake` points at this sleep.
      if (callerGone()) wake();
      await sleeping;
    }
  } catch (err) {
    if (err !== STOP) throw err;
  } finally {
    fsWatcher?.close();
    process.removeListener('SIGINT', onSigint);
    process.removeListener('SIGTERM', onSigterm);
    abort?.removeEventListener('abort', onAbort);
    if (registered) {
      try {
        await unregisterWatcher(room, process.pid);
      } catch {
        // The room is already gone, so there is nothing left to unregister.
      }
    }
    if (terminating !== null) {
      // Handlers are gone: terminate the way the signal would have.
      process.exit(terminating === 'SIGINT' ? 130 : 143);
    }
  }

  throw new MootError('INTERNAL', 'watch loop ended without a result');
}
