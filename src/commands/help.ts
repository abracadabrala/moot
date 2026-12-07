import { MootError } from '../core/errors';
import type { Io } from '../types';

/** The CLI handles `help` before dispatch; this stub remains for completeness. */
export async function run(argv: string[], io: Io): Promise<number> {
  if (argv.length > 0) {
    const shown = (argv[0] ?? '').replace(/\r\n|\n|\r/g, ' ');
    throw new MootError('USAGE', `unexpected argument: ${shown}`);
  }
  io.out('ERR NOT_IMPLEMENTED help');
  return 1;
}
