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
import { recordSession, roomExists } from '../core/room';
import { kick, resolveAgent } from '../core/state';
import type { Io } from '../types';

export async function run(argv: string[], io: Io): Promise<number> {
  const parsed = parseArgs(argv, ['yes']);
  assertKnownOpts(parsed, ['room', 'agent', 'reason', 'yes']);
  rejectUnexpectedPositional(parsed);

  const room = optString(parsed, 'room');
  if (room === undefined) throw new MootError('USAGE', '--room is required');
  const target = optString(parsed, 'agent');
  if (target === undefined) throw new MootError('USAGE', '--agent is required');
  const reason = optString(parsed, 'reason');
  if (reason === undefined) throw new MootError('USAGE', '--reason is required');

  await registryRequire(room);
  if (!optBool(parsed, 'yes') && process.stdin.isTTY !== true) {
    throw new MootError('NEEDS_CONFIRM', 'run interactively or pass --yes');
  }
  const by = resolveAgent();
  const result = await kick(room, target, by, reason);

  await registryUpdate(room, { status: result.status, updated_at: nowIso() }).catch(
    () => undefined,
  );
  if (!result.sealed && io.sessionPid !== undefined) {
    await recordSession(room, by, io.sessionPid);
  }
  await notifyParked(room, result.events);
  io.out(`KICKED agent=${target} room=${room} status=${result.status}`);
  if (result.sealed) {
    const purge = await finalizePurge(room);
    const purged = !(await roomExists(room));
    const totalReaped = purge.reaped.length + purge.terminated.length;
    io.out(`SEALED room=${room} purged=${purged} watchers_reaped=${totalReaped}`);
  }
  return 0;
}
