import { randomBytes } from 'node:crypto';
import {
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import type { Parked, RoomMeta, Watcher } from '../types';
import { isMootError, MootError } from './errors';
import { Git } from './git';
import { nowIso, slugify } from './ids';
import { withRoomLock } from './lock';
import { leasePath, metaPath, roomDir, roomGitDir, roomsDir, sessionPath } from './paths';

const ROOM_ID_RE = /^\d{8}-[a-z0-9][a-z0-9-]{0,63}$/;
const AGENT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const DEFAULT_MAX_HOPS = 8;
const SESSION_PID_LIMIT = 16;

/** Process identity lives in proc.ts so lock.ts can use it without importing room.ts. */
export { isPidAlive, procIdentity } from './proc';

function isErrno(err: unknown, code: string): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === code;
}

/** JSON.stringify keeps a hostile id from injecting a newline into `ERR ...` output. */
function quoted(value: string): string {
  return JSON.stringify(value);
}

export function assertRoomId(id: string): void {
  if (typeof id !== 'string' || !ROOM_ID_RE.test(id)) {
    throw new MootError('BAD_ROOM_ID', `invalid room id: ${quoted(String(id))}`);
  }
}

export function assertAgentId(id: string): void {
  if (typeof id !== 'string' || !AGENT_ID_RE.test(id)) {
    throw new MootError('BAD_AGENT_ID', `invalid agent id: ${quoted(String(id))}`);
  }
}

export async function roomExists(id: string): Promise<boolean> {
  assertRoomId(id);
  try {
    return (await stat(roomDir(id))).isDirectory();
  } catch {
    return false;
  }
}

/** Temp file in the same directory, then rename: a reader never sees half a file. */
async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  const dir = path.dirname(file);
  const tmp = path.join(
    dir,
    `.${path.basename(file)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`,
  );
  try {
    await writeFile(tmp, `${JSON.stringify(value)}\n`, 'utf8');
    await rename(tmp, file);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
}

function isRoomMeta(value: unknown): value is RoomMeta {
  if (typeof value !== 'object' || value === null) return false;
  const meta = value as Partial<RoomMeta>;
  if (meta.version !== 1) return false;
  if (typeof meta.id !== 'string') return false;
  if (typeof meta.name !== 'string') return false;
  if (typeof meta.members !== 'object' || meta.members === null) return false;
  if (Array.isArray(meta.members)) return false;
  return true;
}

/**
 * An unreadable or mismatched `meta.json` answers ROOM_NOT_FOUND: a broken room
 * is invisible to every command and collectable by `gcZombies`, never a
 * half-loaded room that a later `saveMeta` would write somewhere else.
 */
export async function loadMeta(id: string): Promise<RoomMeta> {
  assertRoomId(id);
  const file = metaPath(id);

  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch {
    throw new MootError('ROOM_NOT_FOUND', `no such room: ${id}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new MootError('ROOM_NOT_FOUND', `unreadable meta.json for room ${id}`);
  }

  if (!isRoomMeta(parsed)) {
    throw new MootError('ROOM_NOT_FOUND', `unreadable meta.json for room ${id}`);
  }
  if (parsed.id !== id) {
    throw new MootError('ROOM_NOT_FOUND', `meta.json of room ${id} belongs to ${parsed.id}`);
  }

  const meta = parsed as RoomMeta;
  // Tolerate a meta.json written before these fields existed; nothing else is repaired.
  if (!Array.isArray(meta.watchers)) meta.watchers = [];
  if (!Array.isArray(meta.parked)) meta.parked = [];
  if (typeof meta.dormant_at !== 'string') meta.dormant_at = null;
  return meta;
}

/** The caller holds the room lock; every mutation of meta.json goes through here. */
export async function saveMeta(meta: RoomMeta): Promise<void> {
  assertRoomId(meta.id);
  await writeJsonAtomic(metaPath(meta.id), meta);
}

function localDateStamp(date = new Date()): string {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}${month}${day}`;
}

/**
 * Creates `moot.git`, `leases/` and `meta.json` with the opener as the first
 * member. It touches neither the registry nor id collisions. `open` passes the
 * final id (DESIGN 6: "does not choose the final id; open handles collisions");
 * without one the id is derived from the name.
 */
export async function createRoom(input: {
  id?: string;
  name: string;
  topic: string;
  spec: string;
  workspace: string | null;
  agent: string;
  role: string;
  observer: boolean;
  archive: boolean;
}): Promise<RoomMeta> {
  assertAgentId(input.agent);
  const id = input.id ?? `${localDateStamp()}-${slugify(input.name)}`;
  assertRoomId(id);

  await mkdir(roomsDir(), { recursive: true });
  try {
    await mkdir(roomDir(id));
  } catch (err) {
    if (isErrno(err, 'EEXIST')) {
      throw new MootError('ROOM_EXISTS', `room directory already exists: ${id}`);
    }
    throw err;
  }

  try {
    await mkdir(path.join(roomDir(id), 'leases'), { recursive: true });
    await Git.initBare(roomGitDir(id));

    const now = nowIso();
    const meta: RoomMeta = {
      version: 1,
      id,
      name: input.name,
      topic: input.topic,
      spec: input.spec,
      workspace: input.workspace === null ? null : path.resolve(input.workspace),
      status: 'ACTIVE',
      created_at: now,
      updated_at: now,
      sealed_at: null,
      dormant_at: null,
      members: {},
      watchers: [],
      parked: [],
      archive: input.archive,
      max_hops: DEFAULT_MAX_HOPS,
    };
    addMember(meta, input.agent, input.role, input.observer);
    await saveMeta(meta);
    await touchLease(id, input.agent);
    return meta;
  } catch (err) {
    // A half-built room would answer ROOM_EXISTS to every later attempt.
    await rm(roomDir(id), { recursive: true, force: true });
    throw err;
  }
}

export async function touchLease(id: string, agent: string): Promise<void> {
  assertRoomId(id);
  assertAgentId(agent);
  const file = leasePath(id, agent);
  await mkdir(path.dirname(file), { recursive: true });
  const handle = await open(file, 'a');
  await handle.close();
  // Opening for append does not move mtime on every filesystem; utimes does.
  const now = new Date();
  await utimes(file, now, now);
}

export async function leaseAgeSec(id: string, agent: string): Promise<number | null> {
  assertRoomId(id);
  assertAgentId(agent);
  try {
    const info = await stat(leasePath(id, agent));
    return Math.max(0, Math.floor((Date.now() - info.mtimeMs) / 1000));
  } catch {
    return null;
  }
}

/** The decimal pid lines of a session file; junk lines are ignored. */
function sessionPids(raw: string): number[] {
  const pids: number[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const text = line.trim();
    if (!/^\d+$/.test(text)) continue;
    const pid = Number(text);
    if (Number.isSafeInteger(pid) && pid > 0) pids.push(pid);
  }
  return pids;
}

/**
 * Records `pid` as a session of `agent` in `<room>/leases/<agent>.session`.
 * The file is a GC hint: the write is atomic and best effort, so a failure
 * never fails the room operation that recorded it. At most the 16 most recent
 * pids are kept. The same call wakes a dormant room; because every MCP room
 * operation records a session, any activity by a member wakes it.
 */
export async function recordSession(
  id: string,
  agent: string,
  pid: number,
  opts?: { wake?: boolean },
): Promise<void> {
  assertRoomId(id);
  assertAgentId(agent);
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (!(await roomExists(id))) return;

  try {
    const file = sessionPath(id, agent);
    const pids = sessionPids(await readFile(file, 'utf8').catch(() => ''));
    if (!pids.includes(pid)) {
      pids.push(pid);
      const tmp = path.join(
        path.dirname(file),
        `.${path.basename(file)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`,
      );
      try {
        await writeFile(tmp, `${pids.slice(-SESSION_PID_LIMIT).join('\n')}\n`, 'utf8');
        await rename(tmp, file);
      } catch (err) {
        await rm(tmp, { force: true });
        throw err;
      }
    } else {
      const now = new Date();
      await utimes(file, now, now);
    }
  } catch {
    // The session file only decides when GC may mark the room dormant.
  }

  if (opts?.wake !== false) {
    await wakeRoom(id, agent);
  }
}

/**
 * Clearing `dormant_at` is best effort and always runs under the room lock,
 * so it never races a GC pass that is marking the room dormant. A missing
 * room or non-member caller is a no-op: the caller's operation reports that itself.
 */
async function wakeRoom(id: string, agent: string): Promise<void> {
  try {
    await withRoomLock(id, async () => {
      let meta: RoomMeta;
      try {
        meta = await loadMeta(id);
      } catch {
        return;
      }
      if (meta.dormant_at === null) return;
      const member = meta.members[agent];
      if (member === undefined || member.kicked) return;
      meta.dormant_at = null;
      await saveMeta(meta);
    });
  } catch {
    // Waking is part of the session hint, never a reason to fail an operation.
  }
}

/** Re-adding an existing member refreshes its label and flags, never its history. */
export function addMember(meta: RoomMeta, agent: string, role: string, observer: boolean): void {
  assertAgentId(agent);
  const existing = meta.members[agent];
  meta.members[agent] = {
    role,
    observer,
    kicked: existing?.kicked ?? false,
    joined_at: existing?.joined_at ?? nowIso(),
  };
}

/** A kicked agent is still a member: writes fail with KICKED, not NOT_MEMBER. */
export function isMember(meta: RoomMeta, agent: string): boolean {
  return Object.hasOwn(meta.members, agent);
}

export function activeMembers(meta: RoomMeta): string[] {
  return Object.entries(meta.members)
    .filter(([, member]) => !member.observer && !member.kicked)
    .map(([agent]) => agent)
    .sort();
}

/**
 * Every mutation of meta.json happens inside the room lock. Returns false when
 * the room disappeared first; a caller that mutates a live room treats that as
 * ROOM_NOT_FOUND, a watcher registry treats it as a no-op.
 */
async function mutateMeta(id: string, change: (meta: RoomMeta) => boolean): Promise<boolean> {
  if (!(await roomExists(id))) return false;
  try {
    await withRoomLock(id, async () => {
      if (!(await roomExists(id))) return;
      const meta = await loadMeta(id);
      if (change(meta)) await saveMeta(meta);
    });
    return true;
  } catch (err) {
    if (isMootError(err) && err.code === 'ROOM_NOT_FOUND') return false;
    throw err;
  }
}

export async function registerWatcher(id: string, w: Watcher): Promise<void> {
  assertRoomId(id);
  assertAgentId(w.agent);
  await mutateMeta(id, (meta) => {
    const existing = meta.watchers.find((other) => other.pid === w.pid);
    const entry =
      existing !== undefined && w.lstart === '' && existing.lstart !== ''
        ? { ...w, lstart: existing.lstart }
        : { ...w };
    meta.watchers = [...meta.watchers.filter((other) => other.pid !== w.pid), entry];
    return true;
  });
}

export async function unregisterWatcher(id: string, pid: number): Promise<void> {
  assertRoomId(id);
  await mutateMeta(id, (meta) => {
    const kept = meta.watchers.filter((other) => other.pid !== pid);
    if (kept.length === meta.watchers.length) return false;
    meta.watchers = kept;
    return true;
  });
}

export async function setParked(id: string, p: Parked): Promise<void> {
  assertRoomId(id);
  assertAgentId(p.agent);
  const applied = await mutateMeta(id, (meta) => {
    meta.parked = [...meta.parked.filter((other) => other.agent !== p.agent), { ...p }];
    return true;
  });
  if (!applied) throw new MootError('ROOM_NOT_FOUND', `no such room: ${id}`);
}

export async function clearParked(id: string, agent: string): Promise<void> {
  assertRoomId(id);
  assertAgentId(agent);
  const applied = await mutateMeta(id, (meta) => {
    const kept = meta.parked.filter((other) => other.agent !== agent);
    if (kept.length === meta.parked.length) return false;
    meta.parked = kept;
    return true;
  });
  if (!applied) throw new MootError('ROOM_NOT_FOUND', `no such room: ${id}`);
}

export async function listRoomIds(): Promise<string[]> {
  try {
    const entries = await readdir(roomsDir(), { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory() && ROOM_ID_RE.test(entry.name))
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}
