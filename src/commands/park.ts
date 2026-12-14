import {
  assertKnownOpts,
  optBool,
  optString,
  parseArgs,
  rejectUnexpectedPositional,
} from '../args';
import { MootError } from '../core/errors';
import { park } from '../core/notify';
import { registryRequire } from '../core/registry';
import { recordSession } from '../core/room';
import { resolveAgent } from '../core/state';
import type { Io } from '../types';

export async function run(argv: string[], io: Io): Promise<number> {
  const parsed = parseArgs(argv, ['clipboard', 'watchdog']);
  assertKnownOpts(parsed, ['room', 'agent', 'since', 'clipboard', 'watchdog']);
  rejectUnexpectedPositional(parsed);

  const room = optString(parsed, 'room');
  if (room === undefined) throw new MootError('USAGE', 'missing --room');
  const agent = resolveAgent(optString(parsed, 'agent'));
  const since = optString(parsed, 'since') ?? null;

  await registryRequire(room);
  const result = await park({
    room,
    agent,
    since,
    clipboard: optBool(parsed, 'clipboard', false),
    watchdog: optBool(parsed, 'watchdog', false),
    engine: io.mcp?.engine,
  });
  if (io.sessionPid !== undefined) await recordSession(room, agent, io.sessionPid);

  const watchdog = result.watchdogPid === null ? '' : ` watchdog_pid=${result.watchdogPid}`;
  io.out(`PARKED room=${room} agent=${agent} notify=writer${watchdog}`);
  io.out(`RESUME ${result.resume}`);
  return 0;
}
