import { assertKnownOpts, optBool, parseArgs, rejectUnexpectedPositional } from '../args';
import { liveWatcherCount, newestActivityMs } from '../core/activity';
import { gcZombies } from '../core/gc';
import { Git } from '../core/git';
import { roomGitDir } from '../core/paths';
import { readRegistry } from '../core/registry';
import { escapeUntrusted, formatLastActivity } from '../core/render';
import { loadMeta } from '../core/room';
import { deriveState } from '../core/state';
import type { Io } from '../types';

function oneLine(text: string): string {
  return escapeUntrusted(text).replace(/\r\n|\n|\r/g, ' ');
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
      const live = await liveWatcherCount(meta);
      const last = formatLastActivity(Date.now() - (await newestActivityMs(git, meta)));
      const dormant = meta.dormant_at !== null ? 'yes' : 'no';
      io.out(
        `ROOM ${entry.id} ${state.status} members=${members} live=${live} last=${last} dormant=${dormant} updated=${meta.updated_at} topic="${oneLine(meta.topic)}"`,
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
