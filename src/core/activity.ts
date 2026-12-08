import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import type { RoomMeta } from '../types';
import type { Git } from './git';
import { roomDir } from './paths';
import { isPidAlive, procIdentity } from './proc';
import { assertRoomId } from './room';
import { REFS } from './stream';

/**
 * The number of agents with a live watcher. A watcher counts while its pid is
 * alive and its `lstart` still matches; an unknown identity counts as live, the
 * safe direction for a display that must never declare a running watcher dead.
 */
export async function liveWatcherCount(meta: RoomMeta): Promise<number> {
  const live = new Set<string>();
  for (const watcher of meta.watchers) {
    if (live.has(watcher.agent)) continue;
    if (meta.members[watcher.agent] === undefined) continue;
    if (!isPidAlive(watcher.pid)) continue;
    if (watcher.lstart === '') {
      live.add(watcher.agent);
      continue;
    }
    const identity = await procIdentity(watcher.pid);
    if (identity === null || identity.lstart === watcher.lstart) live.add(watcher.agent);
  }
  return live.size;
}

/**
 * The newest activity in the room, in milliseconds: the later of
 * `meta.updated_at` and the committer time of the stream tip. A missing or
 * unreadable stream leaves `meta.updated_at` as the only source.
 */
export async function newestActivityMs(git: Git, meta: RoomMeta): Promise<number> {
  const updated = Date.parse(meta.updated_at);
  let newest = Number.isNaN(updated) ? 0 : updated;
  const stream = await git.committerTime(REFS.stream);
  if (stream !== null) newest = Math.max(newest, stream.getTime());
  return newest;
}

/**
 * The newest lease mtime under `<room>/leases/`, or null when the directory
 * is empty or unreadable. Both `.alive` and `.session` files count: an agent
 * touching its lease or its session is recent activity even when its liveness
 * cannot be read from a session file.
 */
export async function newestLeaseMs(room: string): Promise<number | null> {
  assertRoomId(room);
  const dir = path.join(roomDir(room), 'leases');
  let newest: number | null = null;
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return null;
  }
  for (const name of names) {
    try {
      const { mtimeMs } = await stat(path.join(dir, name));
      if (newest === null || mtimeMs > newest) newest = mtimeMs;
    } catch {
      // A lease that vanished between readdir and stat has no mtime to offer.
    }
  }
  return newest;
}

/**
 * Dormancy activity: the later of `newestActivityMs` and the newest lease
 * mtime. `list` and `status` keep printing `last=` from `newestActivityMs`;
 * GC uses this wider view because a lease touch is activity even when the
 * room has no stream event yet.
 */
export async function newestRoomActivityMs(
  room: string,
  git: Git,
  meta: RoomMeta,
): Promise<number> {
  let newest = await newestActivityMs(git, meta);
  const lease = await newestLeaseMs(room);
  if (lease !== null) newest = Math.max(newest, lease);
  return newest;
}
