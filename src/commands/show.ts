import type { ParsedArgs } from '../args';
import { assertKnownOpts, optString, parseArgs, rejectUnexpectedPositional } from '../args';
import { MootError } from '../core/errors';
import { showMessage } from '../core/messages';
import { registryRequire } from '../core/registry';
import { renderEvents } from '../core/render';
import { isMember, loadMeta, recordSession } from '../core/room';
import { resolveAgent } from '../core/state';
import type { Io } from '../types';

function requireOpt(parsed: ParsedArgs, key: string): string {
  const value = optString(parsed, key);
  if (value === undefined || value === '') {
    throw new MootError('USAGE', `option --${key} is required`);
  }
  return value;
}

/** `moot show` is the untruncated view: message bodies are printed in full. */
const FULL = { maxBodyChars: Number.POSITIVE_INFINITY, maxTotalChars: Number.POSITIVE_INFINITY };

export async function run(argv: string[], io: Io): Promise<number> {
  const parsed = parseArgs(argv);
  assertKnownOpts(parsed, ['room', 'id', 'agent']);
  rejectUnexpectedPositional(parsed);

  const room = requireOpt(parsed, 'room');
  const agent = resolveAgent(optString(parsed, 'agent'));
  const id = requireOpt(parsed, 'id');
  await registryRequire(room);
  const meta = await loadMeta(room);
  if (io.sessionPid !== undefined && isMember(meta, agent)) {
    await recordSession(room, agent, io.sessionPid, { wake: false });
  }

  const entries = await showMessage(room, id);
  const bodies = new Map(entries.map((entry) => [entry.ev.id, entry.body]));
  const events = entries.map((entry) => entry.ev);
  const lines = renderEvents(events, bodies, FULL, {
    room,
    maxHops: meta.max_hops,
    mcp: io.mcp !== undefined,
  });
  for (const line of lines) io.out(line);
  return 0;
}
