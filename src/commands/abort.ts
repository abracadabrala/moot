import {
  assertKnownOpts,
  optBool,
  optString,
  parseArgs,
  rejectUnexpectedPositional,
} from '../args';
import { MootError } from '../core/errors';
import { finalizePurge } from '../core/gc';
import { nowIso } from '../core/ids';
import { notifyParked } from '../core/notify';
import { registryRequire, registryUpdate } from '../core/registry';
import { roomExists } from '../core/room';
import { abortRoom, resolveAgent } from '../core/state';
import type { Io } from '../types';

export async function run(argv: string[], io: Io): Promise<number> {
  const parsed = parseArgs(argv, ['yes']);
  assertKnownOpts(parsed, ['yes', 'reason']);
  rejectUnexpectedPositional(parsed, { allowed: 1 });

  const room = parsed.positional[0];
  if (room === undefined)
    throw new MootError('USAGE', 'usage: moot abort ID --reason TEXT [--yes]');
  const reason = optString(parsed, 'reason');
  if (reason === undefined) throw new MootError('USAGE', '--reason is required');

  await registryRequire(room);
  if (!optBool(parsed, 'yes') && process.stdin.isTTY !== true) {
    throw new MootError('NEEDS_CONFIRM', 'run interactively or pass --yes');
  }
  const by = resolveAgent();
  const result = await abortRoom(room, by, reason);

  await registryUpdate(room, { status: result.status, updated_at: nowIso() }).catch(
    () => undefined,
  );
  await notifyParked(room, result.events);
  const purge = await finalizePurge(room);
  const purged = !(await roomExists(room));
  const totalReaped = purge.reaped.length + purge.terminated.length;
  io.out(`ABORTED room=${room} by=${by} purged=${purged} watchers_reaped=${totalReaped}`);
  return 0;
}
