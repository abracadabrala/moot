import {
  assertKnownOpts,
  optBool,
  optString,
  parseArgs,
  rejectUnexpectedPositional,
} from '../args';
import { isMootError, MootError } from '../core/errors';
import { runWatchdog } from '../core/notify';
import type { Io } from '../types';

/**
 * Internal: the detached `park --watchdog` child. Watches for one STALLED
 * result, sends one OS notification and exits (DESIGN 6). It prints nothing;
 * the parent runs it with stdio ignored.
 */
export async function run(argv: string[], _io: Io): Promise<number> {
  const parsed = parseArgs(argv, ['clipboard']);
  assertKnownOpts(parsed, ['room', 'agent', 'since', 'clipboard']);
  rejectUnexpectedPositional(parsed);

  const room = optString(parsed, 'room');
  const agent = optString(parsed, 'agent');
  if (room === undefined) throw new MootError('USAGE', 'missing --room');
  if (agent === undefined) throw new MootError('USAGE', 'missing --agent');

  try {
    await runWatchdog({
      room,
      agent,
      since: optString(parsed, 'since') ?? null,
      clipboard: optBool(parsed, 'clipboard', false),
    });
  } catch (err) {
    // A watchdog whose room is already gone has nothing left to do.
    if (!isMootError(err) || err.code !== 'ROOM_NOT_FOUND') throw err;
  }
  return 0;
}
