import {
  assertKnownOpts,
  optBool,
  optString,
  parseArgs,
  rejectUnexpectedPositional,
} from '../args';
import { MootError } from '../core/errors';
import { finalizePurge } from '../core/gc';
import { Git } from '../core/git';
import { signalAckNext, signalVerifyNext } from '../core/hints';
import { nowIso, short } from '../core/ids';
import { notifyParked } from '../core/notify';
import { roomGitDir } from '../core/paths';
import { registryRequire, registryUpdate } from '../core/registry';
import { clearParked, recordSession, roomExists } from '../core/room';
import { resolveAgent, type SignalInput, type SignalResult, signal } from '../core/state';
import { streamTip } from '../core/stream';
import type { Io } from '../types';

const KNOWN_OPTS = [
  'room',
  'agent',
  'type',
  'room-sha',
  'ws-sha',
  'ws-dirty',
  'summary',
  'issue',
  'solo',
];

function usage(message: string): never {
  throw new MootError('USAGE', message);
}

/**
 * The shared tail of every control write: cache the status for `list`, print
 * the SIGNAL block, wake parked agents and purge when the room sealed. `post`
 * delegates its control types here so both commands cannot drift apart.
 */
export async function finishSignal(room: string, result: SignalResult, io: Io): Promise<void> {
  // The registry entry is a cache for `list`; the control chain is the truth.
  await registryUpdate(room, { status: result.status, updated_at: nowIso() }).catch(
    () => undefined,
  );

  // The last event this command appended carries the new cursor; an
  // idempotent no-op reports the current tip. Read before a purge.
  const appended = result.events.at(-1)?.sha;
  const cursor = short(appended ?? (await streamTip(new Git(roomGitDir(room)))));

  if (result.type === 'PROPOSE_DONE') {
    io.out(
      `SIGNAL ${result.type} round=${result.round} room_sha=${short(result.roomSha)} ws_sha=${short(
        result.wsSha,
      )} status=${result.status} cursor=${cursor}`,
    );
  } else {
    io.out(`SIGNAL ${result.type} round=${result.round} status=${result.status} cursor=${cursor}`);
  }
  if (result.message !== '') io.out(result.message);

  if (result.needVerify.length > 0) {
    io.out(`NEED_VERIFY ${result.needVerify.join(' ')}`);
    io.out(
      signalVerifyNext(
        io,
        room,
        result.needVerify[0],
        result.roomSha,
        result.wsSha,
        result.wsDirty,
      ),
    );
  }
  if (result.needAck.length > 0) {
    io.out(`NEED_ACK ${result.needAck.join(' ')}`);
    io.out(signalAckNext(io, room));
  }

  await notifyParked(room, result.events);
  if (result.sealed) {
    const purge = await finalizePurge(room);
    const purged = !(await roomExists(room));
    const totalReaped = purge.reaped.length + purge.terminated.length;
    io.out(`SEALED room=${room} purged=${purged} watchers_reaped=${totalReaped}`);
  }
}

export async function run(argv: string[], io: Io): Promise<number> {
  const parsed = parseArgs(argv, ['ws-dirty', 'solo']);
  assertKnownOpts(parsed, KNOWN_OPTS);
  rejectUnexpectedPositional(parsed, { hint: 'quote text that contains spaces' });

  const room = optString(parsed, 'room') ?? usage('--room is required');
  const type = optString(parsed, 'type') ?? usage('--type is required');
  const agent = resolveAgent(optString(parsed, 'agent'));
  const solo = optBool(parsed, 'solo');
  if (solo && type !== 'PROPOSE_DONE') {
    throw new MootError('USAGE', '--solo is only valid with PROPOSE_DONE (MCP: solo)');
  }

  await registryRequire(room);
  const result = await signal({
    room,
    agent,
    type: type as SignalInput['type'],
    roomSha: optString(parsed, 'room-sha'),
    wsSha: optString(parsed, 'ws-sha'),
    wsDirty: optBool(parsed, 'ws-dirty'),
    summary: optString(parsed, 'summary') ?? '',
    issue: optString(parsed, 'issue'),
    solo,
  });
  if (!result.sealed) {
    await clearParked(room, agent).catch(() => {});
    if (io.sessionPid !== undefined) await recordSession(room, agent, io.sessionPid);
  }

  await finishSignal(room, result, io);
  return 0;
}
