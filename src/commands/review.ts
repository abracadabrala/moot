import type { ParsedArgs } from '../args';
import {
  assertKnownOpts,
  optBool,
  optString,
  parseArgs,
  rejectUnexpectedPositional,
} from '../args';
import { MootError } from '../core/errors';
import { short } from '../core/ids';
import { reviewCommit } from '../core/messages';
import { notifyParked } from '../core/notify';
import { registryRequire } from '../core/registry';
import { recordSession } from '../core/room';
import { resolveAgent } from '../core/state';
import type { Io } from '../types';
import { readFileBounded, readStdinBounded } from './_input';

const MAX_BODY_CHARS = 16_000;
const MAX_BODY_BYTES = MAX_BODY_CHARS * 4;

async function readBody(parsed: ParsedArgs): Promise<string> {
  const inline = optString(parsed, 'body');
  const file = optString(parsed, 'body-file');
  if (inline === undefined && file === undefined) {
    throw new MootError('USAGE', 'one of --body or --body-file is required');
  }
  if (inline !== undefined && file !== undefined) {
    throw new MootError('USAGE', '--body and --body-file are mutually exclusive');
  }
  const limit = {
    maxBytes: MAX_BODY_BYTES,
    errorCode: 'BODY_TOO_LARGE' as const,
    errorMessage: `review body must be at most ${MAX_BODY_CHARS} characters`,
  };
  if (file === undefined) {
    if (inline === undefined) return '';
    return inline === '-' ? (await readStdinBounded(limit)).toString('utf8') : inline;
  }
  if (file === '-') return (await readStdinBounded(limit)).toString('utf8');
  return (
    await readFileBounded(file, { ...limit, notFoundMessage: `cannot read ${file}` })
  ).toString('utf8');
}

function requireOpt(parsed: ParsedArgs, key: string): string {
  const value = optString(parsed, key);
  if (value === undefined || value === '') {
    throw new MootError('USAGE', `option --${key} is required`);
  }
  return value;
}

function replyOpt(parsed: ParsedArgs): boolean | undefined {
  if (parsed.opts.reply === undefined) return undefined;
  return optBool(parsed, 'reply');
}

export async function run(argv: string[], io: Io): Promise<number> {
  const parsed = parseArgs(argv);
  assertKnownOpts(parsed, ['room', 'agent', 'sha', 'verdict', 'body', 'body-file', 'reply']);
  rejectUnexpectedPositional(parsed, {
    hint: 'quote text that contains spaces, or pipe it with --body-file -',
  });

  const room = requireOpt(parsed, 'room');
  const agent = resolveAgent(optString(parsed, 'agent'));
  const sha = requireOpt(parsed, 'sha');
  const verdict = requireOpt(parsed, 'verdict');
  if (verdict !== 'PASS' && verdict !== 'COMMENT') {
    throw new MootError('USAGE', 'option --verdict expects PASS or COMMENT');
  }
  const reply = replyOpt(parsed);

  await registryRequire(room);
  const body = await readBody(parsed);

  const result = await reviewCommit({ room, agent, sha, verdict, body, reply });
  if (io.sessionPid !== undefined) await recordSession(room, agent, io.sessionPid);
  await notifyParked(room, [result.event]);

  io.out(
    `REVIEWED sha=${short(result.target)} verdict=${verdict} by=${agent} note=${result.id} cursor=${short(result.event.sha)}`,
  );
  return 0;
}
