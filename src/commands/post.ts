import { execFile } from 'node:child_process';
import path from 'node:path';
import type { ParsedArgs } from '../args';
import {
  assertKnownOpts,
  optBool,
  optString,
  parseArgs,
  rejectUnexpectedPositional,
} from '../args';
import { MootError } from '../core/errors';
import { Git } from '../core/git';
import { postNext } from '../core/hints';
import { parseEta, short } from '../core/ids';
import { CONTROL_TYPES, postMessage } from '../core/messages';
import { notifyParked } from '../core/notify';
import { roomGitDir } from '../core/paths';
import { registryRequire } from '../core/registry';
import { clearParked, recordSession } from '../core/room';
import { resolveAgent, signal } from '../core/state';
import { streamTip } from '../core/stream';
import type { Io } from '../types';
import { readFileBounded, readStdinBounded } from './_input';
import { finishSignal } from './signal';

const MAX_BODY_CHARS = 16_000;
const MAX_BODY_BYTES = MAX_BODY_CHARS * 4;

const OPTIONS = [
  'room',
  'agent',
  'to',
  'type',
  'issue',
  'body',
  'body-file',
  'eta',
  'reply',
  'ws',
  'ws-branch',
  'ws-sha',
  'ws-dirty',
  'id',
];
const SHA_RE = /^[0-9a-f]{40,64}$/;

/** An ambient git environment must never redirect a read of the workspace. */
const SCRUBBED_ENV = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE',
];

function businessEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of SCRUBBED_ENV) delete env[key];
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_TERMINAL_PROMPT = '0';
  return env;
}

interface WorkspaceCoordinates {
  dir: string;
  sha: string;
  branch: string;
}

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
    errorMessage: `message body must be 1..${MAX_BODY_CHARS} characters`,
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

function isControlType(value: string): value is (typeof CONTROL_TYPES)[number] {
  return CONTROL_TYPES.includes(value as (typeof CONTROL_TYPES)[number]);
}

function runGit(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      args,
      {
        env: businessEnv(),
        encoding: 'utf8',
        maxBuffer: 1 << 20,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve({ code: 0, stdout, stderr });
          return;
        }
        const code = (error as { code?: unknown }).code;
        if (typeof code === 'number') {
          resolve({ code, stdout, stderr });
          return;
        }
        reject(new MootError('WS_NOT_GIT', `cannot run git: ${error.message}`));
      },
    );
  });
}

/**
 * Reads the business repository without writing to it: no optional locks, no
 * checkout, only `rev-parse` (DESIGN 9 and section 12).
 */
async function resolveWorkspace(dir: string): Promise<WorkspaceCoordinates> {
  const root = path.resolve(dir);
  const head = await runGit(['--no-optional-locks', '-C', root, 'rev-parse', 'HEAD']);
  const sha = head.stdout.trim();
  if (head.code !== 0 || !SHA_RE.test(sha)) {
    throw new MootError('WS_NOT_GIT', `workspace has no commit: ${root}`);
  }
  const branchResult = await runGit([
    '--no-optional-locks',
    '-C',
    root,
    'rev-parse',
    '--abbrev-ref',
    'HEAD',
  ]);
  const branch = branchResult.code === 0 ? branchResult.stdout.trim() : 'HEAD';
  return { dir: root, sha, branch };
}

export async function run(argv: string[], io: Io): Promise<number> {
  const parsed = parseArgs(argv, ['ws-dirty']);
  assertKnownOpts(parsed, OPTIONS);
  rejectUnexpectedPositional(parsed, {
    hint: 'quote text that contains spaces, or pipe it with --body-file -',
  });

  const room = requireOpt(parsed, 'room');
  const agent = resolveAgent(optString(parsed, 'agent'));
  const type = requireOpt(parsed, 'type');
  const issue = optString(parsed, 'issue');
  const eta = optString(parsed, 'eta');
  if (eta !== undefined && parseEta(eta) === null) {
    throw new MootError('USAGE', 'option --eta expects 30s, 10m or 2h');
  }
  const reply = replyOpt(parsed);
  const id = optString(parsed, 'id');

  await registryRequire(room);

  const control = isControlType(type);
  const to = optString(parsed, 'to');
  if (!control && (to === undefined || to === '')) {
    throw new MootError('USAGE', 'option --to is required');
  }

  const wsDir = optString(parsed, 'ws');
  const workspace = wsDir === undefined ? null : await resolveWorkspace(wsDir);
  const wsSha = optString(parsed, 'ws-sha') ?? workspace?.sha;
  const wsBranch = optString(parsed, 'ws-branch') ?? workspace?.branch;

  const body = await readBody(parsed);

  if (control) {
    const result = await signal({
      room,
      agent,
      type,
      summary: body,
      issue,
      wsSha,
      wsBranch,
      wsDirty: optBool(parsed, 'ws-dirty'),
      wsTarget: workspace?.dir,
    });
    if (!result.sealed) {
      await clearParked(room, agent).catch(() => {});
      if (io.sessionPid !== undefined) await recordSession(room, agent, io.sessionPid);
    }
    await finishSignal(room, result, io);
    return 0;
  }

  const result = await postMessage({
    room,
    agent,
    to: to ?? 'all',
    type,
    body,
    issue,
    eta,
    reply,
    id,
    wsTarget: workspace?.dir,
    wsBranch,
    wsSha,
  });
  await clearParked(room, agent).catch(() => {});
  if (io.sessionPid !== undefined) await recordSession(room, agent, io.sessionPid);
  await notifyParked(room, [result.event]);

  // The cursor is the stream commit carrying this write, so a watcher started
  // from it begins after the message. A duplicate wrote nothing: its cursor
  // is the current tip.
  const cursor = short(
    result.duplicate ? await streamTip(new Git(roomGitDir(room))) : result.event.sha,
  );
  if (result.duplicate) {
    io.out(`DUPLICATE ${result.id} sha=${short(result.sha)} cursor=${cursor}`);
  } else {
    io.out(
      `POSTED ${result.id} issue=${result.issue} hop=${result.hop}/${result.maxHops} to=${
        result.event.to
      } sha=${short(result.sha)} cursor=${cursor}`,
    );
  }
  io.out(postNext(io, room, agent, cursor));
  return 0;
}
