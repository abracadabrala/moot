import type { RoomMeta } from '../types';
import type { Git } from './git';
import { isPidAlive, procIdentity } from './proc';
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
