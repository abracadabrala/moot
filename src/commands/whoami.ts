import { assertKnownOpts, parseArgs, rejectUnexpectedPositional } from '../args';
import { resolveAgent } from '../core/state';
import type { Io } from '../types';

/** `moot whoami`: the id every other command would use when --agent is omitted. */
export async function run(argv: string[], io: Io): Promise<number> {
  const parsed = parseArgs(argv);
  assertKnownOpts(parsed, []);
  rejectUnexpectedPositional(parsed);
  io.out(resolveAgent());
  return 0;
}
