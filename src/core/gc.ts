import { appendFile, lstat, mkdir, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import type { RoomMeta, RoomState, Watcher } from '../types';
import { newestRoomActivityMs } from './activity';
import { isMootError, MootError } from './errors';
import { Git } from './git';
import { nowIso } from './ids';
import { withRoomLock } from './lock';
import { historyPath, mootHome, roomDir, roomGitDir, roomsDir, sessionPath } from './paths';
import { isPidAlive, procIdentity } from './proc';
import { readRegistry, registryRemove } from './registry';
import {
  assertAgentId,
  assertRoomId,
  leaseAgeSec,
  listRoomIds,
  loadMeta,
  roomExists,
  saveMeta,
} from './room';
import { deriveState } from './state';
import { REFS } from './stream';
import { parseCommit } from './trailers';

const ORPHAN_GRACE_MS = 60_000;
const PURGE_POLL_MS = 200;
const PURGE_GRACE_DEFAULT_MS = 8000;
const GC_SESSION_GRACE_DEFAULT_MS = 60_000;
const DORMANT_IDLE_DEFAULT_MS = 1_800_000;
const DORMANT_TTL_DEFAULT_MS = 604_800_000;
const HISTORY_SUMMARY_CHARS = 200;

function envMs(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

/** The idle window, read like every other GC window so callers agree. */
export function dormantIdleMs(): number {
  return envMs('MOOT_DORMANT_IDLE_MS', DORMANT_IDLE_DEFAULT_MS);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** A room id can only ever address `<home>/rooms/<id>`; anything else is a bug. */
function safeRoomDir(id: string): string {
  assertRoomId(id);
  const dir = path.resolve(roomDir(id));
  if (path.dirname(dir) !== path.resolve(roomsDir())) {
    throw new MootError('INTERNAL', `refusing to touch a path outside the rooms directory: ${dir}`);
  }
  return dir;
}

async function dirAgeMs(id: string): Promise<number | null> {
  try {
    return Date.now() - (await stat(safeRoomDir(id))).mtimeMs;
  } catch {
    return null;
  }
}

/**
 * GC errs toward keeping a room: any registered watcher pid that is still
 * alive blocks collection, even when `ps` cannot confirm the recorded
 * identity. Identity is what authorizes a SIGTERM, not a keep decision.
 */
function liveWatchers(meta: RoomMeta): Watcher[] {
  return meta.watchers.filter((watcher) => isPidAlive(watcher.pid));
}

interface SessionScan {
  /** Every valid pid (an integer greater than 1) in the members' session files. */
  pids: Set<number>;
  /** Each member's own recorded pids, for a per-member liveness decision. */
  byAgent: Map<string, number[]>;
  /** The newest mtime among the session files that exist, or null. */
  newestMtimeMs: number | null;
  /** Non-kicked members. */
  members: number;
  /** Non-kicked members with a session file. */
  withSession: number;
}

/**
 * Reads `<room>/leases/<agent>.session` for every non-kicked member. A file
 * with no valid pid still counts as a session file; when no file holds a
 * valid pid, the room falls back to the inactivity rule.
 */
async function scanSessions(room: string, meta: RoomMeta): Promise<SessionScan> {
  const pids = new Set<number>();
  const byAgent = new Map<string, number[]>();
  let newestMtimeMs: number | null = null;
  let members = 0;
  let withSession = 0;

  for (const [agent, member] of Object.entries(meta.members)) {
    if (member.kicked) continue;
    members += 1;
    let file: string;
    try {
      assertAgentId(agent);
      file = sessionPath(room, agent);
    } catch {
      continue; // a hostile or corrupt member key never builds a path
    }
    let raw: string;
    try {
      raw = await readFile(file, 'utf8');
    } catch {
      continue;
    }
    withSession += 1;
    const mine: number[] = [];
    for (const line of raw.split(/\r?\n/)) {
      const text = line.trim();
      if (!/^\d+$/.test(text)) continue;
      const pid = Number(text);
      if (Number.isSafeInteger(pid) && pid > 1) {
        pids.add(pid);
        mine.push(pid);
      }
    }
    byAgent.set(agent, mine);
    try {
      const mtimeMs = (await stat(file)).mtimeMs;
      if (newestMtimeMs === null || mtimeMs > newestMtimeMs) newestMtimeMs = mtimeMs;
    } catch {
      // The file vanished after the read; its pids still count.
    }
  }

  return { pids, byAgent, newestMtimeMs, members, withSession };
}

/**
 * The purge path of DESIGN 6: `assertRoomId`, a direct child of `roomsDir()`,
 * a real directory, and a `meta.json`. The last check distinguishes a room
 * from a directory that `gcZombies` has already broken down.
 */
async function removeRoomDir(id: string): Promise<void> {
  const dir = safeRoomDir(id);
  let info: Awaited<ReturnType<typeof lstat>>;
  try {
    info = await lstat(dir);
  } catch {
    return;
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new MootError('INTERNAL', `refusing to remove ${dir}: not a plain directory`);
  }
  try {
    await stat(path.join(dir, 'meta.json'));
  } catch {
    throw new MootError('INTERNAL', `refusing to remove ${dir}: meta.json is missing`);
  }
  await rm(dir, { recursive: true, force: true });
}

/** A directory that never became a room: same path guard, no meta.json needed. */
async function removeBrokenDir(id: string): Promise<void> {
  const dir = safeRoomDir(id);
  try {
    if ((await lstat(dir)).isSymbolicLink()) {
      throw new MootError('INTERNAL', `refusing to remove ${dir}: it is a symbolic link`);
    }
  } catch (err) {
    if (isMootError(err)) throw err;
    return; // already gone
  }
  await rm(dir, { recursive: true, force: true });
}

interface WatcherReport {
  reaped: number[];
  terminated: number[];
}

/**
 * Waits up to the purge grace period for registered watcher pids to exit, then
 * SIGTERMs a survivor only when `ps` still reports the same `lstart` and a
 * command line that mentions both moot and this room (DESIGN 12).
 */
async function reapWatchers(room: string, meta: RoomMeta): Promise<WatcherReport> {
  const grace = envMs('MOOT_PURGE_GRACE_MS', PURGE_GRACE_DEFAULT_MS);
  const pending = new Map<number, Watcher>();
  for (const watcher of meta.watchers) pending.set(watcher.pid, watcher);

  const reaped: number[] = [];
  const deadline = Date.now() + grace;
  for (;;) {
    for (const pid of [...pending.keys()]) {
      if (!isPidAlive(pid)) {
        pending.delete(pid);
        reaped.push(pid);
      }
    }
    if (pending.size === 0 || Date.now() >= deadline) break;
    await sleep(PURGE_POLL_MS);
  }

  const terminated: number[] = [];
  for (const [pid, watcher] of pending) {
    const identity = await procIdentity(pid);
    // An unknown identity (no `ps`, a sandbox, a race with exit) never
    // authorizes a signal and is not counted as reaped: the purge below still
    // removes the room, and the watcher exits by itself with MOOT_ROOM_GONE.
    if (identity === null) continue;
    if (identity.lstart !== watcher.lstart) continue;
    if (!identity.command.includes('moot') || !identity.command.includes(room)) continue;
    try {
      process.kill(pid, 'SIGTERM');
      terminated.push(pid);
    } catch {
      reaped.push(pid);
    }
  }

  return { reaped, terminated };
}

interface ControlFacts {
  lastVerifySummary: string | null;
  actor: string;
}

/** The history line needs the last proposal body and who completed the room. */
async function lastControlFacts(git: Git): Promise<ControlFacts> {
  if ((await git.revParse(REFS.control)) === null) {
    return { lastVerifySummary: null, actor: 'engine' };
  }
  const newestFirst = await git.revList(REFS.control);
  if (newestFirst.length === 0) return { lastVerifySummary: null, actor: 'engine' };
  const objects = await git.catFileBatch(newestFirst.slice().reverse());

  let lastVerifySummary: string | null = null;
  let actor = 'engine';
  for (const object of objects) {
    const text = object.content.toString('utf8');
    const separator = text.indexOf('\n\n');
    const { body, trailers } = parseCommit(separator < 0 ? '' : text.slice(separator + 2));
    const type = trailers['Moot-Type'] ?? '';
    if (type === 'PROPOSE_DONE') lastVerifySummary = body;
    if (type === 'ABORT' || type === 'ACK_STOP' || type === 'MEMBER_KICK') {
      const from = trailers['Moot-From'] ?? '';
      if (from !== '') actor = from;
    }
  }
  return { lastVerifySummary, actor };
}

function clampChars(text: string, max: number): string {
  const chars = [...text];
  return chars.length <= max ? text : chars.slice(0, max).join('');
}

function historyLine(
  meta: RoomMeta,
  event: 'SEALED' | 'ABORTED' | 'EXPIRED',
  actor: string,
  summaryText: string | null,
): string {
  const summary = clampChars(summaryText ?? '', HISTORY_SUMMARY_CHARS);
  // JSON.stringify keeps quotes, newlines and control characters inert.
  return `${nowIso()} room=${meta.id} event=${event} by=${actor} topic=${JSON.stringify(
    meta.topic,
  )} summary=${JSON.stringify(summary)}`;
}

export async function appendHistory(line: string): Promise<void> {
  await mkdir(mootHome(), { recursive: true });
  const text = line.endsWith('\n') ? line : `${line}\n`;
  await appendFile(historyPath(), text, 'utf8');
}

/**
 * The engine-side halt of DESIGN 6. Callers run it after their room lock is
 * released; the purge takes the lock itself and never deletes a room whose
 * control chain is not SEALED.
 */
export async function finalizePurge(
  room: string,
): Promise<{ reaped: number[]; terminated: number[] }> {
  assertRoomId(room);
  if (!(await roomExists(room))) return { reaped: [], terminated: [] };

  let meta: RoomMeta;
  try {
    meta = await loadMeta(room);
  } catch {
    return { reaped: [], terminated: [] };
  }

  // A purge may only reap watchers of a sealed room; the confirmation under
  // the room lock below is the one that authorizes the deletion itself.
  const git = new Git(roomGitDir(room));
  if ((await deriveState(git, meta)).status !== 'SEALED') {
    return { reaped: [], terminated: [] };
  }
  const report = await reapWatchers(room, meta);

  try {
    await withRoomLock(room, async () => {
      let current: RoomMeta;
      try {
        current = await loadMeta(room);
      } catch {
        return;
      }
      const state = await deriveState(git, current);
      if (state.status !== 'SEALED') return;

      if (current.archive || state.aborted) {
        const facts = await lastControlFacts(git);
        await appendHistory(
          historyLine(
            current,
            state.aborted ? 'ABORTED' : 'SEALED',
            facts.actor,
            facts.lastVerifySummary,
          ),
        );
      }
      // Index first, directory second: a half-purged room is never visible.
      await registryRemove(room);
      await removeRoomDir(room);
    });
  } catch (err) {
    if (!(isMootError(err) && err.code === 'ROOM_NOT_FOUND')) throw err;
  }

  return report;
}

/**
 * The session rule: every non-kicked member has a session file, and at least
 * one recorded pid exists, so the sessions are the room's liveness. A room
 * with no non-kicked member left is vacuously covered: nobody can act on it.
 */
function sessionRuleApplies(scan: SessionScan): boolean {
  if (scan.members === 0) return true;
  return scan.withSession === scan.members && scan.pids.size > 0;
}

/**
 * The idle rule: liveness is unknown because a member has no session file, or
 * because a session file holds no valid pid. Activity decides instead.
 */
function idleRuleApplies(scan: SessionScan): boolean {
  if (scan.members === 0) return false;
  return scan.withSession < scan.members || scan.pids.size === 0;
}

/**
 * Drops every non-kicked member nobody has heard from when a dormant room is
 * woken: no live watcher (the GC keep rule), no live pid in its own session
 * file, and no lease inside the idle window. Its `parked` and `watchers`
 * entries go with it. The caller holds the room lock, saves `meta` when this
 * returns true, and emits no event: the stream keeps the history.
 */
export async function dropUnheardMembers(
  room: string,
  meta: RoomMeta,
  idleMs: number,
): Promise<boolean> {
  const liveWatcherAgents = new Set(liveWatchers(meta).map((watcher) => watcher.agent));
  const sessions = await scanSessions(room, meta);
  let changed = false;

  for (const [agent, member] of Object.entries(meta.members)) {
    if (member.kicked) continue;
    if (liveWatcherAgents.has(agent)) continue;
    if ((sessions.byAgent.get(agent) ?? []).some((pid) => isPidAlive(pid))) continue;
    let lease: number | null;
    try {
      lease = await leaseAgeSec(room, agent);
    } catch {
      lease = null; // an invalid member key can never have been heard from
    }
    if (lease !== null && lease * 1000 < idleMs) continue;

    delete meta.members[agent];
    meta.parked = meta.parked.filter((entry) => entry.agent !== agent);
    meta.watchers = meta.watchers.filter((watcher) => watcher.agent !== agent);
    changed = true;
  }

  return changed;
}

interface DormantWindows {
  sessionGraceMs: number;
  idleMs: number;
}

/**
 * Marks a registered, awake, non-SEALED room dormant. The decision is made
 * again under the room lock: a watcher that registered or a session that
 * started since the first look keeps the room awake. A room that vanished is
 * a no-op. Only the session rule clears the members, because only it proves
 * every session is dead; the idle rule cannot know who is gone.
 */
async function markRoomDormant(
  room: string,
  rule: 'session' | 'idle',
  windows: DormantWindows,
): Promise<boolean> {
  let marked = false;
  try {
    await withRoomLock(room, async () => {
      let meta: RoomMeta;
      try {
        meta = await loadMeta(room);
      } catch {
        return;
      }
      if (meta.dormant_at !== null) return;
      if (liveWatchers(meta).length > 0) return;

      const sessions = await scanSessions(room, meta);
      if ([...sessions.pids].some((pid) => isPidAlive(pid))) return;

      if (rule === 'session') {
        if (!sessionRuleApplies(sessions)) return;
        const newest = sessions.newestMtimeMs ?? 0;
        if (Date.now() - newest < windows.sessionGraceMs) return;
      } else {
        if (!idleRuleApplies(sessions)) return;
        const activity = await newestRoomActivityMs(room, new Git(roomGitDir(room)), meta);
        if (Date.now() - activity < windows.idleMs) return;
      }

      meta.dormant_at = nowIso();
      if (rule === 'session') {
        // Those sessions can never return. Keeping active members would make a
        // resumed room unable to gather the acknowledgements it needs to seal;
        // preserve kicked records so banned members cannot silently rejoin.
        const keptMembers: RoomMeta['members'] = {};
        for (const [agent, member] of Object.entries(meta.members)) {
          if (member.kicked) keptMembers[agent] = member;
        }
        meta.members = keptMembers;
        meta.parked = [];
        meta.watchers = [];
      }
      await saveMeta(meta);
      marked = true;
    });
  } catch (err) {
    if (!(isMootError(err) && err.code === 'ROOM_NOT_FOUND')) throw err;
  }
  return marked;
}

/**
 * Removes a dormant room once `dormant_at` is older than the retention. The
 * expiry is re-checked under the room lock, and the history line is written
 * before the registry entry disappears, so the record survives the purge.
 */
async function purgeDormantRoom(room: string, retentionMs: number): Promise<boolean> {
  let purged = false;
  try {
    await withRoomLock(room, async () => {
      let meta: RoomMeta;
      try {
        meta = await loadMeta(room);
      } catch {
        return;
      }
      if (liveWatchers(meta).length > 0) return;
      if (meta.dormant_at === null) return;
      const dormantAt = Date.parse(meta.dormant_at);
      if (Number.isNaN(dormantAt) || Date.now() - dormantAt <= retentionMs) return;

      const git = new Git(roomGitDir(room));
      let facts: ControlFacts = { lastVerifySummary: null, actor: 'engine' };
      try {
        facts = await lastControlFacts(git);
      } catch {
        // The room still expires; only the summary falls back to empty.
      }
      await appendHistory(historyLine(meta, 'EXPIRED', 'engine', facts.lastVerifySummary));
      await registryRemove(room);
      await removeRoomDir(room);
      purged = true;
    });
  } catch (err) {
    if (!(isMootError(err) && err.code === 'ROOM_NOT_FOUND')) throw err;
  }
  return purged;
}

/**
 * Collects zombies (DESIGN 6) and returns the ids of the rooms it purged.
 * A room with a live watcher is never touched, whatever its age or state.
 * An awake room whose agents are all gone becomes dormant instead of being
 * deleted; a dormant room is only purged by the retention.
 */
export async function gcZombies(): Promise<string[]> {
  const windows: DormantWindows = {
    sessionGraceMs: envMs('MOOT_GC_SESSION_GRACE_MS', GC_SESSION_GRACE_DEFAULT_MS),
    idleMs: dormantIdleMs(),
  };
  const retentionMs = envMs('MOOT_DORMANT_TTL_MS', DORMANT_TTL_DEFAULT_MS);
  const removed = new Set<string>();

  const registry = await readRegistry();
  const dirs = new Set(await listRoomIds());
  const registered = new Set<string>();

  for (const entry of registry.rooms) {
    if (!dirs.has(entry.id)) {
      await registryRemove(entry.id);
      removed.add(entry.id);
      continue;
    }
    registered.add(entry.id);
  }

  for (const id of dirs) {
    if (removed.has(id)) continue;

    let meta: RoomMeta | null = null;
    try {
      meta = await loadMeta(id);
    } catch (err) {
      if (!isMootError(err) || err.code !== 'ROOM_NOT_FOUND') throw err;
    }
    const age = await dirAgeMs(id);

    if (meta === null) {
      if (age !== null && age > ORPHAN_GRACE_MS) {
        await removeBrokenDir(id);
        await registryRemove(id);
        removed.add(id);
      }
      continue;
    }

    if (liveWatchers(meta).length > 0) continue;

    const git = new Git(roomGitDir(id));
    let state: RoomState;
    try {
      state = await deriveState(git, meta);
    } catch {
      continue; // an unreadable chain is left for a later pass
    }

    if (state.status === 'SEALED') {
      await finalizePurge(id);
      if (!(await roomExists(id))) removed.add(id);
      continue;
    }

    if (!registered.has(id)) {
      if (age !== null && age > ORPHAN_GRACE_MS) {
        await removeBrokenDir(id);
        removed.add(id);
      }
      continue;
    }

    if (meta.dormant_at !== null) {
      if (await purgeDormantRoom(id, retentionMs)) removed.add(id);
      continue;
    }

    const sessions = await scanSessions(id, meta);
    if ([...sessions.pids].some((pid) => isPidAlive(pid))) continue;

    if (sessionRuleApplies(sessions)) {
      const newest = sessions.newestMtimeMs ?? 0;
      if (Date.now() - newest < windows.sessionGraceMs) continue;
      await markRoomDormant(id, 'session', windows);
      continue;
    }

    if (idleRuleApplies(sessions)) {
      const activity = await newestRoomActivityMs(id, git, meta);
      if (Date.now() - activity < windows.idleMs) continue;
      await markRoomDormant(id, 'idle', windows);
    }
  }

  return [...removed].sort();
}
