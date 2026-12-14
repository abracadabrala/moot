import {
  assertKnownOpts,
  optBool,
  optInt,
  optString,
  parseArgs,
  rejectUnexpectedPositional,
} from '../args';
import { isMootError, MootError } from '../core/errors';
import { eventNext, timeoutNext } from '../core/hints';
import { short } from '../core/ids';
import { markSeen } from '../core/messages';
import { registryRequire } from '../core/registry';
import { escapeUntrusted, formatAge, renderEvents, renderPeers } from '../core/render';
import { isMember, loadMeta, recordSession } from '../core/room';
import { resolveAgent } from '../core/state';
import { watch } from '../core/watcher';
import type { Io } from '../types';

function oneLine(text: string): string {
  return escapeUntrusted(text).replace(/[\r\n]+/g, ' ');
}

export async function run(argv: string[], io: Io): Promise<number> {
  const parsed = parseArgs(argv, ['force']);
  assertKnownOpts(parsed, ['room', 'agent', 'since', 'timeout', 'force']);
  rejectUnexpectedPositional(parsed);

  const room = optString(parsed, 'room');
  if (room === undefined) throw new MootError('USAGE', 'missing --room');
  const agent = resolveAgent(optString(parsed, 'agent'));
  const since = optString(parsed, 'since') ?? null;
  const timeoutSec = optInt(parsed, 'timeout') ?? 600;
  if (timeoutSec < 0) throw new MootError('USAGE', '--timeout expects a non-negative integer');
  const force = optBool(parsed, 'force', false);

  try {
    await registryRequire(room);
  } catch (err) {
    if (isMootError(err) && err.code === 'ROOM_NOT_FOUND') {
      io.out(`MOOT_ROOM_GONE room=${room}`);
      return 0;
    }
    throw err;
  }

  if (io.sessionPid !== undefined) {
    try {
      const meta = await loadMeta(room);
      if (isMember(meta, agent) && !meta.members[agent].kicked) {
        await recordSession(room, agent, io.sessionPid, { wake: false });
      }
    } catch (err) {
      if (isMootError(err) && err.code === 'ROOM_NOT_FOUND') {
        io.out(`MOOT_ROOM_GONE room=${room}`);
        return 0;
      }
      throw err;
    }
  }

  let result: Awaited<ReturnType<typeof watch>>;
  try {
    result = await watch({ room, agent, since, timeoutSec, force, signal: io.signal });
  } catch (err) {
    if (isMootError(err) && err.code === 'ROOM_NOT_FOUND') {
      io.out(`MOOT_ROOM_GONE room=${room}`);
      return 0;
    }
    throw err;
  }

  const cursor = short(result.cursor);
  switch (result.reason) {
    case 'EVENT': {
      const deliveredMsgIds = result.events
        .filter((event) => event.kind === 'msg')
        .map((event) => event.id);
      if (deliveredMsgIds.length > 0) {
        await markSeen(room, agent, deliveredMsgIds).catch(() => {});
      }
      io.out(`MOOT_EVENT room=${room} cursor=${cursor} status=${result.status}`);
      const lines = renderEvents(
        result.events,
        result.bodies,
        { maxBodyChars: 2000, maxTotalChars: 8000 },
        { room, superseded: result.superseded, mcp: io.mcp !== undefined },
      );
      for (const line of lines) io.out(line);
      if (result.omitted > 0) {
        io.out(`... ${result.omitted} older events omitted`);
      }
      io.out(eventNext(io, room, agent, cursor));
      break;
    }
    case 'TIMEOUT':
      io.out(
        `MOOT_IDLE_TIMEOUT room=${room} cursor=${cursor} status=${result.status} waited=${result.waitedSec}s`,
      );
      io.out(renderPeers(result.peers));
      io.out(timeoutNext(io, room, agent, cursor));
      break;
    case 'STALLED':
      for (const stalled of result.stalled) {
        io.out(
          `MOOT_PEER_STALLED room=${room} cursor=${cursor} status=${result.status} peer=${oneLine(stalled.agent)} eta=${oneLine(stalled.eta)} overdue=${formatAge(stalled.overdueSec)}`,
        );
      }
      break;
    case 'SEALED':
      io.out(`MOOT_SEALED_DO_NOT_REWATCH room=${room} cursor=${cursor}`);
      break;
    case 'ABORTED':
      io.out(`MOOT_ABORTED_DO_NOT_REWATCH room=${room} cursor=${cursor}`);
      break;
    case 'KICKED':
      io.out(`MOOT_KICKED_DO_NOT_REWATCH room=${room} cursor=${cursor}`);
      break;
    case 'ROOM_GONE':
      io.out(`MOOT_ROOM_GONE room=${room}`);
      break;
  }
  return 0;
}
