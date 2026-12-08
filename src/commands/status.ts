import { assertKnownOpts, optBool, parseArgs, rejectUnexpectedPositional } from '../args';
import { gcZombies } from '../core/gc';
import { Git } from '../core/git';
import { roomGitDir } from '../core/paths';
import { isPidAlive, procIdentity } from '../core/proc';
import { readRegistry } from '../core/registry';
import { escapeUntrusted } from '../core/render';
import { loadMeta } from '../core/room';
import { deriveState } from '../core/state';
import type { Io, RoomMeta } from '../types';

function oneLine(text: string): string {
  return escapeUntrusted(text).replace(/\r\n|\n|\r/g, ' ');
}

/** `live` counts members whose registered watcher pid still matches `ps`. */
async function liveCount(meta: RoomMeta): Promise<number> {
  const live = new Set<string>();
  for (const watcher of meta.watchers) {
    if (live.has(watcher.agent)) continue;
    if (meta.members[watcher.agent] === undefined) continue;
    if (!isPidAlive(watcher.pid)) continue;
    // An unknown identity is counted as live: the safe direction for a
    // display that must never declare a running watcher dead.
    if (watcher.lstart === '') {
      live.add(watcher.agent);
      continue;
    }
    const identity = await procIdentity(watcher.pid);
    if (identity === null || identity.lstart === watcher.lstart) live.add(watcher.agent);
  }
  return live.size;
}

export async function run(argv: string[], io: Io): Promise<number> {
  const parsed = parseArgs(argv, ['gc']);
  assertKnownOpts(parsed, ['gc']);
  rejectUnexpectedPositional(parsed);

  const removed = optBool(parsed, 'gc', true) ? await gcZombies() : [];

  const registry = await readRegistry();
  const rooms = [...registry.rooms].sort((a, b) => a.id.localeCompare(b.id));
  let printed = 0;

  for (const entry of rooms) {
    try {
      const meta = await loadMeta(entry.id);
      const git = new Git(roomGitDir(entry.id));
      const state = await deriveState(git, meta);
      const members = Object.values(meta.members).filter((member) => !member.kicked).length;
      const live = await liveCount(meta);
      io.out(
        `ROOM ${entry.id} ${state.status} members=${members} live=${live} updated=${meta.updated_at} topic="${oneLine(meta.topic)}"`,
      );
      printed += 1;
    } catch {
      // A dangling entry is gcZombies' business; status stays read-only.
    }
  }

  if (printed === 0) io.out('NO_ROOMS');
  if (removed.length > 0) {
    io.out(`GC removed=${removed.length} ids=${removed.join(',')}`);
  }
  return 0;
}
