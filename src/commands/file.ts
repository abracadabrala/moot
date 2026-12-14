import {
  assertKnownOpts,
  optBool,
  optInt,
  optString,
  type ParsedArgs,
  parseArgs,
  rejectUnexpectedPositional,
} from '../args';
import { MootError } from '../core/errors';
import {
  diffPr,
  exportFile,
  FILE_LIMITS,
  listFiles,
  mergePr,
  readFile,
  writeFile,
} from '../core/files';
import { filePrMergeHint, fileWriteNext } from '../core/hints';
import { short } from '../core/ids';
import { registryRequire } from '../core/registry';
import { escapeUntrusted, newNonce, wrapUntrusted } from '../core/render';
import { isMember, loadMeta, recordSession } from '../core/room';
import { resolveAgent } from '../core/state';
import type { Io } from '../types';
import { readFileBounded, readStdinBounded } from './_input';

const NONCE = newNonce();

const SUBCOMMAND_OPTS: Record<string, string[]> = {
  list: ['room', 'agent', 'ref'],
  read: ['room', 'agent', 'path', 'start', 'end', 'ref'],
  write: ['room', 'agent', 'path', 'body', 'from', 'body-file', 'pr', 'message'],
  diff: ['room', 'agent', 'pr'],
  merge: ['room', 'agent', 'pr', 'message'],
  export: ['room', 'agent', 'path', 'out', 'ref', 'force'],
};

function usage(message: string): never {
  throw new MootError('USAGE', message);
}

function quoted(value: string): string {
  return JSON.stringify(value);
}

function required(parsed: ParsedArgs, key: string): string {
  const value = optString(parsed, key);
  if (value === undefined) usage(`missing --${key}`);
  return value;
}

/**
 * `--body TEXT`, `--body -` (stdin), `--from PATH`, or their `--body-file`
 * aliases; inline and file content are both bounded before buffering.
 */
async function contentSource(parsed: ParsedArgs): Promise<Buffer> {
  const body = optString(parsed, 'body');
  const from = optString(parsed, 'from');
  const bodyFile = optString(parsed, 'body-file');
  if ([body, from, bodyFile].filter((value) => value !== undefined).length > 1) {
    usage('choose one of --body, --from or --body-file');
  }

  const inline = body ?? (bodyFile === '-' ? '-' : undefined);
  if (inline !== undefined) {
    const limitMessage = `inline content exceeds ${FILE_LIMITS.maxInlineBytes} bytes (use --from PATH or --body-file PATH)`;
    const content =
      inline === '-'
        ? await readStdinBounded({
            maxBytes: FILE_LIMITS.maxInlineBytes,
            errorCode: 'FILE_TOO_LARGE',
            errorMessage: limitMessage,
          })
        : Buffer.from(inline, 'utf8');
    if (content.length > FILE_LIMITS.maxInlineBytes) {
      throw new MootError(
        'FILE_TOO_LARGE',
        `inline content is ${content.length} bytes; the limit is ${FILE_LIMITS.maxInlineBytes} bytes (use --from PATH or --body-file PATH)`,
      );
    }
    return content;
  }

  const fromPath = from ?? (bodyFile === '-' ? undefined : bodyFile);
  if (fromPath !== undefined) {
    const flag = from !== undefined ? '--from' : '--body-file';
    return readFileBounded(fromPath, {
      maxBytes: FILE_LIMITS.maxWriteBytes,
      errorCode: 'FILE_TOO_LARGE',
      errorMessage: `file exceeds ${FILE_LIMITS.maxWriteBytes} bytes; the limit is ${FILE_LIMITS.maxWriteBytes} bytes`,
      notFoundMessage: `cannot read ${flag} ${quoted(fromPath)}`,
    });
  }

  usage('missing --body, --from or --body-file');
}

function printFiles(io: Io, result: Awaited<ReturnType<typeof listFiles>>): void {
  io.out(
    `FILES ref=${escapeUntrusted(result.ref)} tip=${short(result.tip)} count=${result.files.length}`,
  );
  for (const file of result.files) {
    io.out(
      `${escapeUntrusted(file.path)} lines=${file.lines} bytes=${file.bytes} sha=${short(file.sha)}`,
    );
  }
}

async function recordReadonlySession(room: string, agent: string, io: Io): Promise<void> {
  if (io.sessionPid === undefined) return;
  const meta = await loadMeta(room);
  if (isMember(meta, agent)) {
    await recordSession(room, agent, io.sessionPid, { wake: false });
  }
}

async function runList(parsed: ParsedArgs, io: Io): Promise<number> {
  const room = required(parsed, 'room');
  const agent = resolveAgent(optString(parsed, 'agent'));
  const ref = optString(parsed, 'ref');
  await registryRequire(room);
  await recordReadonlySession(room, agent, io);
  printFiles(io, await listFiles(room, ref));
  return 0;
}

async function runRead(parsed: ParsedArgs, io: Io): Promise<number> {
  const room = required(parsed, 'room');
  const agent = resolveAgent(optString(parsed, 'agent'));
  const filePath = required(parsed, 'path');
  const ref = optString(parsed, 'ref');
  const start = optInt(parsed, 'start');
  const end = optInt(parsed, 'end');
  await registryRequire(room);
  await recordReadonlySession(room, agent, io);

  const result = await readFile(room, filePath, { ref, start, end });
  io.out(
    `FILE ${escapeUntrusted(result.path)} ref=${escapeUntrusted(result.ref)} lines=${result.totalLines} range=${result.start}-${result.end} truncated=${result.truncated}`,
  );
  for (const line of wrapUntrusted('FILE', { path: result.path }, result.text, NONCE)) {
    io.out(line);
  }
  return 0;
}

async function runWrite(parsed: ParsedArgs, io: Io): Promise<number> {
  const room = required(parsed, 'room');
  const agent = resolveAgent(optString(parsed, 'agent'));
  const filePath = required(parsed, 'path');
  const pr = optString(parsed, 'pr');
  const message = optString(parsed, 'message');
  await registryRequire(room);
  const content = await contentSource(parsed);

  const result = await writeFile(room, agent, filePath, content, { pr, message });
  if (io.sessionPid !== undefined) await recordSession(room, agent, io.sessionPid);
  const prefix = result.unchanged ? 'UNCHANGED' : 'WROTE';
  const hint = pr === undefined ? '' : filePrMergeHint(io, pr);
  io.out(
    `${prefix} ${escapeUntrusted(filePath)} ref=${escapeUntrusted(result.ref)} commit=${short(result.commit)} cursor=${short(result.cursor)}${hint}`,
  );
  io.out(fileWriteNext(io, room, agent));
  return 0;
}

async function runDiff(parsed: ParsedArgs, io: Io): Promise<number> {
  const room = required(parsed, 'room');
  const agent = resolveAgent(optString(parsed, 'agent'));
  const pr = required(parsed, 'pr');
  await registryRequire(room);
  await recordReadonlySession(room, agent, io);

  const { stat, patch } = await diffPr(room, agent, pr);
  const display = `pr/${agent}-${pr}`;
  io.out(`DIFF ${escapeUntrusted(display)}`);
  const body = stat === '' ? patch : patch === '' ? stat : `${stat}\n\n${patch}`;
  for (const line of wrapUntrusted('FILE', { ref: display }, body, NONCE)) io.out(line);
  return 0;
}

async function runMerge(parsed: ParsedArgs, io: Io): Promise<number> {
  const room = required(parsed, 'room');
  const agent = resolveAgent(optString(parsed, 'agent'));
  const pr = required(parsed, 'pr');
  const message = optString(parsed, 'message');
  await registryRequire(room);

  const result = await mergePr(room, agent, pr, message);
  if (io.sessionPid !== undefined) await recordSession(room, agent, io.sessionPid);
  io.out(
    `MERGED pr/${escapeUntrusted(agent)}-${escapeUntrusted(pr)} -> main commit=${short(result.commit)} cursor=${short(result.cursor)}`,
  );
  return 0;
}

async function runExport(parsed: ParsedArgs, io: Io): Promise<number> {
  const room = required(parsed, 'room');
  const agent = resolveAgent(optString(parsed, 'agent'));
  const filePath = required(parsed, 'path');
  const out = required(parsed, 'out');
  const ref = optString(parsed, 'ref');
  const force = optBool(parsed, 'force');
  await registryRequire(room);
  await recordReadonlySession(room, agent, io);

  const result = await exportFile(room, filePath, out, { ref, force });
  io.out(
    `EXPORTED ${escapeUntrusted(filePath)} -> ${escapeUntrusted(result.out)} bytes=${result.bytes}`,
  );
  return 0;
}

export async function run(argv: string[], io: Io): Promise<number> {
  const [subcommand, ...rest] = argv;
  if (subcommand === undefined) {
    usage('missing file subcommand (list, read, write, diff, merge, export)');
  }
  const declared = SUBCOMMAND_OPTS[subcommand];
  if (declared === undefined) usage(`unknown file subcommand: ${quoted(subcommand)}`);

  const parsed = parseArgs(rest, ['force']);
  assertKnownOpts(parsed, declared);
  rejectUnexpectedPositional(
    parsed,
    subcommand === 'write'
      ? { hint: 'quote text that contains spaces, or pipe it with --body -' }
      : {},
  );

  switch (subcommand) {
    case 'list':
      return runList(parsed, io);
    case 'read':
      return runRead(parsed, io);
    case 'write':
      return runWrite(parsed, io);
    case 'diff':
      return runDiff(parsed, io);
    case 'merge':
      return runMerge(parsed, io);
    default:
      return runExport(parsed, io);
  }
}
