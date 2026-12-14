import { randomBytes } from 'node:crypto';
import type { FileHandle } from 'node:fs/promises';
import { mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { MootError } from './errors';
import { registryLockPath, roomLockPath } from './paths';
import { isPidAlive, procIdentity, selfLstart } from './proc';

const DEFAULT_TIMEOUT_MS = 15_000;
/** A pid is not recycled this fast, so a younger live lock is trusted without `ps`. */
const LIVE_OWNER_TRUST_MS = 60_000;
/** How long a lock directory may exist without its readable `owner.json`. */
const OWNER_GRACE_MS = 5_000;
/** How long a crash may leave the serialized-steal guard behind. */
const STEAL_GUARD_STALE_MS = 5_000;
const BACKOFF_MIN_MS = 5;
const BACKOFF_MAX_MS = 50;
const OWNER_FILE = 'owner.json';
/** The room id shape of DESIGN 4.1; assertRoomId lives in room.ts, which imports this module. */
const ROOM_ID_RE = /^\d{8}-[a-z0-9][a-z0-9-]{0,63}$/;

export interface LockOptions {
  timeoutMs?: number;
  createParent?: boolean;
}

interface Owner {
  pid: number;
  at: string;
  lstart: string | null;
  token: string;
}

function isErrno(err: unknown, code: string): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === code;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function backoffMs(): number {
  return BACKOFF_MIN_MS + Math.floor(Math.random() * (BACKOFF_MAX_MS - BACKOFF_MIN_MS + 1));
}

function parseOwner(value: unknown): Owner | null {
  if (typeof value !== 'object' || value === null) return null;
  const { pid, at, lstart, token } = value as Partial<Owner>;
  if (!Number.isInteger(pid) || (pid as number) <= 0) return null;
  if (typeof at !== 'string' || typeof token !== 'string' || token === '') return null;
  if (lstart !== null && typeof lstart !== 'string') return null;
  return { pid: pid as number, at, lstart: lstart ?? null, token };
}

async function readOwner(lockPath: string): Promise<Owner | null> {
  try {
    return parseOwner(JSON.parse(await readFile(path.join(lockPath, OWNER_FILE), 'utf8')));
  } catch {
    return null;
  }
}

async function ageMs(target: string): Promise<number | null> {
  try {
    return Date.now() - (await stat(target)).mtimeMs;
  } catch {
    return null;
  }
}

/**
 * DESIGN 4.2: a lock is stale only when its owner is provably gone. A live
 * owner is never stolen, however old the lock is: a slow critical section and
 * a sleeping laptop must not let a second writer in. A lock younger than
 * 60 s is trusted without `ps`; older locks compare `lstart` to catch a
 * recycled pid.
 */
async function ownerProvablyGone(lockPath: string): Promise<boolean> {
  const owner = await readOwner(lockPath);
  if (owner === null) {
    const age = await ageMs(lockPath);
    return age !== null && age > OWNER_GRACE_MS;
  }
  if (!isPidAlive(owner.pid)) return true;
  const recordedAt = Date.parse(owner.at);
  if (Number.isFinite(recordedAt) && Date.now() - recordedAt < LIVE_OWNER_TRUST_MS) {
    return false;
  }
  if (owner.lstart === null || owner.lstart === '') return false;
  // A different lstart means the pid now belongs to another process. An
  // unknown identity (no `ps`, a sandbox, a race with exit) is not proof, so
  // the owner counts as live.
  const identity = await procIdentity(owner.pid);
  return identity !== null && identity.lstart !== owner.lstart;
}

async function writeOwner(lockPath: string, token: string, lstart: string | null): Promise<void> {
  const target = path.join(lockPath, OWNER_FILE);
  const temp = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  const owner: Owner = { pid: process.pid, at: new Date().toISOString(), lstart, token };
  await writeFile(temp, `${JSON.stringify(owner)}\n`);
  await rename(temp, target);
}

/** Returns this holder's token, or null when another holder owns the directory. */
async function acquire(lockPath: string, createParent: boolean): Promise<string | null> {
  // Resolved before `mkdir`: a lock directory without `owner.json` is exactly
  // the shape a contender may reclaim after five seconds.
  const lstart = await selfLstart();
  try {
    await mkdir(lockPath);
  } catch (err) {
    if (isErrno(err, 'EEXIST')) return null;
    if (isErrno(err, 'ENOENT') && !createParent) {
      throw new MootError('ROOM_NOT_FOUND', `room lock parent missing: ${path.dirname(lockPath)}`);
    }
    throw err;
  }
  const token = randomBytes(16).toString('hex');
  try {
    await writeOwner(lockPath, token, lstart);
  } catch (err) {
    await discardFailedAcquire(lockPath, token);
    if (isErrno(err, 'ENOENT') && !createParent) {
      throw new MootError('ROOM_NOT_FOUND', `room lock parent missing: ${path.dirname(lockPath)}`);
    }
    throw err;
  }
  return token;
}

/** The directory is ours but untagged; remove it while that is still true. */
async function discardFailedAcquire(lockPath: string, token: string): Promise<void> {
  try {
    const owner = await readOwner(lockPath);
    if (owner !== null && owner.token !== token) return;
    await rm(lockPath, { recursive: true, force: true });
  } catch {
    // Best effort: a directory left behind ages out through the owner grace.
  }
}

/**
 * DESIGN 4.2: release removes the directory only while `owner.json` still
 * carries this holder's token. It never throws.
 */
async function release(lockPath: string, token: string): Promise<void> {
  try {
    const owner = await readOwner(lockPath);
    if (owner === null || owner.token !== token) return;
    await rm(lockPath, { recursive: true, force: true });
  } catch {
    // Nothing left to remove, or another process is already cleaning up.
  }
}

function stealGuardPath(lockPath: string): string {
  return `${lockPath}.steal`;
}

interface GuardOwner {
  pid: number;
  lstart: string | null;
  token: string;
}

function parseGuard(value: unknown): GuardOwner | null {
  if (typeof value !== 'object' || value === null) return null;
  const { pid, lstart, token } = value as Partial<GuardOwner>;
  if (!Number.isInteger(pid) || (pid as number) <= 0) return null;
  if (lstart !== null && typeof lstart !== 'string') return null;
  if (token !== undefined && typeof token !== 'string') return null;
  return { pid: pid as number, lstart: lstart ?? null, token: token ?? '' };
}

async function readGuard(guardPath: string): Promise<GuardOwner | null> {
  try {
    return parseGuard(JSON.parse(await readFile(guardPath, 'utf8')));
  } catch {
    return null;
  }
}

async function guardProvablyGone(guardPath: string): Promise<boolean> {
  const holder = await readGuard(guardPath);
  if (holder === null) {
    const age = await ageMs(guardPath);
    return age !== null && age > STEAL_GUARD_STALE_MS;
  }
  if (!isPidAlive(holder.pid)) return true;
  if (holder.lstart === null || holder.lstart === '') return false;
  const identity = await procIdentity(holder.pid);
  return identity !== null && identity.lstart !== holder.lstart;
}

/**
 * Serializes the stale-check-and-rename pair across contenders. Without it,
 * one contender could rename a fresh lock that a competitor acquired after a
 * successful steal but before the loser's stale check was acted on.
 */
async function takeStealGuard(lockPath: string): Promise<string | null> {
  const guard = stealGuardPath(lockPath);
  const lstart = await selfLstart();
  let handle: FileHandle;
  try {
    handle = await open(guard, 'wx');
  } catch (err) {
    if (!isErrno(err, 'EEXIST')) throw err;
    if (await guardProvablyGone(guard)) {
      const aside = `${guard}.stale-${process.pid}-${randomBytes(6).toString('hex')}`;
      try {
        await rename(guard, aside);
        await rm(aside, { force: true });
      } catch {
        // Lost the reclaim race or already removed; the next round retries.
      }
    }
    return null;
  }
  const token = randomBytes(16).toString('hex');
  try {
    const holder: GuardOwner = { pid: process.pid, lstart, token };
    await handle.writeFile(`${JSON.stringify(holder)}\n`, 'utf8');
    return token;
  } catch (err) {
    await rm(guard, { force: true }).catch(() => {});
    throw err;
  } finally {
    await handle.close();
  }
}

async function dropStealGuard(lockPath: string, token: string): Promise<void> {
  const guard = stealGuardPath(lockPath);
  try {
    const holder = await readGuard(guard);
    if (holder === null || holder.token !== token) return;
    await rm(guard, { force: true });
  } catch {
    // A guard that cannot be removed is reclaimed by age later.
  }
}

/**
 * DESIGN 4.2: rename the stale directory to a unique name (atomic; a
 * contender that loses the race sees ENOENT and retries), then delete it.
 */
async function stealStaleLock(lockPath: string): Promise<boolean> {
  if (!(await ownerProvablyGone(lockPath))) return false;
  const guardToken = await takeStealGuard(lockPath);
  if (guardToken === null) return false;
  try {
    // Re-check under the guard: no other contender can steal while we hold
    // it, so a fresh lock cannot appear between this check and the rename.
    if (!(await ownerProvablyGone(lockPath))) return false;
    const aside = `${lockPath}.stale-${process.pid}-${randomBytes(6).toString('hex')}`;
    try {
      await rename(lockPath, aside);
    } catch (err) {
      // A release removed the directory while we were checking.
      if (isErrno(err, 'ENOENT')) return true;
      throw err;
    }
    try {
      await rm(aside, { recursive: true, force: true });
    } catch {
      // The stale lock is already out of the way; the aside is inert.
    }
    return true;
  } finally {
    await dropStealGuard(lockPath, guardToken);
  }
}

export async function withLock<T>(
  lockPath: string,
  fn: () => Promise<T>,
  opts: LockOptions = {},
): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const createParent = opts.createParent !== false;
  if (createParent) {
    await mkdir(path.dirname(lockPath), { recursive: true });
  }

  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const token = await acquire(lockPath, createParent);
    if (token !== null) {
      try {
        return await fn();
      } finally {
        await release(lockPath, token);
      }
    }
    if (Date.now() >= deadline) {
      throw new MootError('LOCK_TIMEOUT', `lock is busy: ${lockPath}`);
    }
    if (!(await stealStaleLock(lockPath))) await sleep(backoffMs());
  }
}

export async function withRoomLock<T>(
  roomId: string,
  fn: () => Promise<T>,
  opts?: LockOptions,
): Promise<T> {
  const lockPath = roomLockPath(roomId);
  // A room id must never reach outside <home>/rooms, not even for a lock.
  if (!ROOM_ID_RE.test(roomId)) {
    throw new MootError('BAD_ROOM_ID', `invalid room id: ${roomId}`);
  }
  try {
    await stat(path.dirname(lockPath));
  } catch {
    throw new MootError('ROOM_NOT_FOUND', `room ${roomId} does not exist`);
  }
  return withLock(lockPath, fn, { ...opts, createParent: false });
}

export function withRegistryLock<T>(fn: () => Promise<T>, opts?: LockOptions): Promise<T> {
  return withLock(registryLockPath(), fn, opts);
}
