import { assertKnownOpts, parseArgs, rejectUnexpectedPositional } from '../args';
import { runMcp } from '../mcp/server';
import type { Io } from '../types';

export async function run(argv: string[], _io: Io): Promise<number> {
  const parsed = parseArgs(argv);
  assertKnownOpts(parsed, []);
  rejectUnexpectedPositional(parsed);
  await runMcp();
  return 0;
}
