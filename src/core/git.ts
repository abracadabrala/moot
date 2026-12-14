import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { MootError } from './errors';

const CONFIG_ARGS = [
  '-c',
  'gc.auto=0',
  '-c',
  'core.quotePath=false',
  '-c',
  'core.autocrlf=false',
  '-c',
  'commit.gpgsign=false',
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'user.name=moot',
  '-c',
  'user.email=moot@local',
];

const MAX_BUFFER = 64 * 1024 * 1024;
const SHA = /^[0-9a-f]{40,64}$/;
const NOTES_REF = 'refs/notes/moot-review';
/**
 * In `update-ref --stdin -z` an empty <oldvalue> field means "no expectation",
 * so the null oid is what encodes "this ref must not exist yet".
 */
const NULL_OID = '0'.repeat(40);
/** `merge-tree --write-tree` lists every conflicted path as `<mode> <oid> <stage>\t<path>`. */
const STAGE_LINE = /^(\d{6}) ([0-9a-f]{40,64}) (\d)\t(.+)$/;
const CONFLICT_LINE = /^CONFLICT .*: Merge conflict in (.+)$/;

/** An ambient git environment must never redirect our objects or index. */
const SCRUBBED_ENV = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE',
];

interface RawResult {
  code: number;
  stdout: Buffer;
  stderr: Buffer;
}

export interface GitRunOptions {
  input?: string | Buffer;
  env?: Record<string, string>;
}

export interface RefUpdate {
  ref: string;
  next: string;
  expected: string | null;
}

export interface BatchObject {
  sha: string;
  type: string;
  content: Buffer;
}

export interface TreeEntry {
  path: string;
  mode: string;
  sha: string;
  size: number;
}

export type MergeResult = { ok: true; tree: string } | { ok: false; conflicts: string[] };

export interface PreparedNotes {
  sha: string;
  update: RefUpdate;
}

const cachedEmptyTrees = new Map<string, string>();

function oneLine(text: string): string {
  return (
    text
      .split('\n')
      .find((line) => line.trim() !== '')
      ?.trim() ?? ''
  );
}

function gitError(command: string, detail: string): MootError {
  const line = oneLine(detail);
  return new MootError(
    'GIT_ERROR',
    line === '' ? `git ${command} failed` : `git ${command}: ${line}`,
  );
}

function gitEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of SCRUBBED_ENV) delete env[key];
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = '/dev/null';
  env.GIT_TERMINAL_PROMPT = '0';
  if (extra !== undefined) Object.assign(env, extra);
  return env;
}

function execGit(args: string[], opts: GitRunOptions = {}): Promise<RawResult> {
  return new Promise<RawResult>((resolve, reject) => {
    const child = execFile(
      'git',
      args,
      { env: gitEnv(opts.env), encoding: 'buffer', maxBuffer: MAX_BUFFER, windowsHide: true },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve({ code: 0, stdout, stderr });
          return;
        }
        const code: number | string | undefined = error.code;
        if (typeof code === 'number') {
          resolve({ code, stdout, stderr });
          return;
        }
        if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
          reject(
            new MootError(
              'GIT_ERROR',
              `git ${args[0] ?? ''} produced more than ${MAX_BUFFER} bytes`,
            ),
          );
          return;
        }
        if (code === 'ENOENT' || error.syscall === 'spawn git') {
          reject(new MootError('GIT_ERROR', `cannot run git: ${error.message}`));
          return;
        }
        // Killed by a signal: report it as a failure without losing the output.
        resolve({ code: 1, stdout, stderr });
      },
    );
    // A git that exits before reading its input closes the pipe; that is not an error.
    child.stdin?.on('error', () => {});
    child.stdin?.end(opts.input ?? '');
  });
}

function parseConflicts(text: string): string[] {
  const paths: string[] = [];
  for (const line of text.split('\n')) {
    const match = STAGE_LINE.exec(line);
    if (match === null) continue;
    const file = match[4];
    if (!paths.includes(file)) paths.push(file);
  }
  if (paths.length > 0) return paths;

  for (const line of text.split('\n')) {
    const match = CONFLICT_LINE.exec(line.trim());
    if (match === null) continue;
    const file = match[1];
    if (!paths.includes(file)) paths.push(file);
  }
  return paths;
}

export class Git {
  readonly dir: string;

  constructor(dir: string) {
    this.dir = path.resolve(dir);
  }

  static async initBare(dir: string): Promise<Git> {
    const abs = path.resolve(dir);
    const { code, stderr } = await execGit([
      ...CONFIG_ARGS,
      'init',
      '--bare',
      '--initial-branch=main',
      abs,
    ]);
    if (code !== 0) throw gitError('init', stderr.toString('utf8'));
    return new Git(abs);
  }

  /** Never rejects for a non-zero exit: the caller decides what a code means. */
  async run(
    args: string[],
    opts?: GitRunOptions,
  ): Promise<{ code: number; stdout: string; stderr: string }> {
    const raw = await this.exec(args, opts);
    return {
      code: raw.code,
      stdout: raw.stdout.toString('utf8'),
      stderr: raw.stderr.toString('utf8'),
    };
  }

  private exec(args: string[], opts?: GitRunOptions): Promise<RawResult> {
    return execGit([`--git-dir=${this.dir}`, ...CONFIG_ARGS, ...args], opts);
  }

  /** The empty tree, written into this repository's object database and cached per repo. */
  async emptyTree(): Promise<string> {
    const cached = cachedEmptyTrees.get(this.dir);
    if (cached !== undefined) return cached;
    const { code, stdout, stderr } = await this.run(
      ['hash-object', '-t', 'tree', '-w', '--stdin'],
      {
        input: '',
      },
    );
    const sha = stdout.trim();
    if (code !== 0 || !SHA.test(sha)) throw gitError('hash-object -t tree', stderr || stdout);
    cachedEmptyTrees.set(this.dir, sha);
    return sha;
  }

  async revParse(ref: string): Promise<string | null> {
    const { code, stdout } = await this.run(['rev-parse', '--verify', '--quiet', ref]);
    if (code !== 0) return null;
    const sha = stdout.trim();
    return SHA.test(sha) ? sha : null;
  }

  /** The committer time of the commit a ref names, or null for a missing ref. */
  async committerTime(ref: string): Promise<Date | null> {
    const { code, stdout } = await this.run(['log', '-1', '--format=%ct', ref]);
    if (code !== 0) return null;
    const seconds = Number.parseInt(stdout.trim(), 10);
    if (!Number.isInteger(seconds) || seconds < 0) return null;
    return new Date(seconds * 1000);
  }

  async commitTree(opts: {
    tree: string;
    parents: string[];
    message: string;
    author: string;
  }): Promise<string> {
    const args = ['commit-tree', opts.tree];
    for (const parent of opts.parents) args.push('-p', parent);
    const message = opts.message.endsWith('\n') ? opts.message : `${opts.message}\n`;
    const { code, stdout, stderr } = await this.run(args, {
      input: message,
      env: {
        GIT_AUTHOR_NAME: opts.author,
        GIT_AUTHOR_EMAIL: `${opts.author}@moot.local`,
        GIT_COMMITTER_NAME: 'moot',
        GIT_COMMITTER_EMAIL: 'moot@local',
      },
    });
    const sha = stdout.trim();
    if (code !== 0 || !SHA.test(sha)) throw gitError('commit-tree', stderr || stdout);
    return sha;
  }

  async updateRef(ref: string, next: string, expected: string | null): Promise<void> {
    await this.updateRefs([{ ref, next, expected }]);
  }

  /** One transaction: every ref moves, or none does. */
  async updateRefs(updates: RefUpdate[]): Promise<void> {
    if (updates.length === 0) return;
    const chunks = ['start\0'];
    for (const update of updates) {
      chunks.push(`update ${update.ref}\0${update.next}\0${update.expected ?? NULL_OID}\0`);
    }
    chunks.push('prepare\0', 'commit\0');

    const { code, stderr } = await this.run(['update-ref', '--stdin', '-z'], {
      input: chunks.join(''),
    });
    if (code === 0) return;
    const detail = stderr.trim();
    if (/cannot lock ref/i.test(detail)) {
      throw new MootError('CAS_CONFLICT', `ref update rejected: ${oneLine(detail)}`);
    }
    throw gitError('update-ref', detail);
  }

  async catFile(spec: string): Promise<string> {
    const { code, stdout, stderr } = await this.run(['cat-file', '-p', spec]);
    if (code !== 0) throw gitError(`cat-file ${spec}`, stderr);
    return stdout;
  }

  async catFileBatch(shas: string[]): Promise<BatchObject[]> {
    if (shas.length === 0) return [];
    const raw = await this.exec(['cat-file', '--batch'], { input: `${shas.join('\n')}\n` });
    if (raw.code !== 0) throw gitError('cat-file --batch', raw.stderr.toString('utf8'));

    const objects: BatchObject[] = [];
    let pos = 0;
    for (const spec of shas) {
      const headerEnd = raw.stdout.indexOf(0x0a, pos);
      if (headerEnd < 0) {
        throw new MootError('GIT_ERROR', `cat-file --batch output ended before ${spec}`);
      }
      const header = raw.stdout.subarray(pos, headerEnd).toString('utf8');
      pos = headerEnd + 1;

      const [sha, type, sizeText, ...rest] = header.split(' ');
      if (rest.length > 0 || type === undefined || sizeText === undefined || type === 'missing') {
        throw new MootError('GIT_ERROR', `object not found: ${spec}`);
      }
      const size = Number(sizeText);
      if (!Number.isInteger(size) || size < 0) {
        throw new MootError('GIT_ERROR', `cat-file --batch reported a bad size for ${spec}`);
      }
      const end = pos + size;
      if (raw.stdout.length < end + 1 || raw.stdout[end] !== 0x0a) {
        throw new MootError('GIT_ERROR', `cat-file --batch output truncated for ${spec}`);
      }
      objects.push({ sha, type, content: Buffer.from(raw.stdout.subarray(pos, end)) });
      pos = end + 1;
    }
    return objects;
  }

  async hashObject(content: string | Buffer): Promise<string> {
    const { code, stdout, stderr } = await this.run(['hash-object', '-w', '--stdin'], {
      input: content,
    });
    const sha = stdout.trim();
    if (code !== 0 || !SHA.test(sha)) throw gitError('hash-object', stderr || stdout);
    return sha;
  }

  async lsTree(ref: string): Promise<TreeEntry[]> {
    const { code, stdout, stderr } = await this.run(['ls-tree', '-r', '-l', '-z', ref]);
    if (code !== 0) throw gitError(`ls-tree ${ref}`, stderr);

    const entries: TreeEntry[] = [];
    for (const record of stdout.split('\0')) {
      if (record === '') continue;
      const tab = record.indexOf('\t');
      const meta = record
        .slice(0, tab < 0 ? record.length : tab)
        .trim()
        .split(/\s+/);
      if (tab < 0 || meta.length < 4) {
        throw gitError('ls-tree', `unparsable entry: ${record}`);
      }
      entries.push({
        path: record.slice(tab + 1),
        mode: meta[0],
        sha: meta[2],
        size: Number.parseInt(meta[3], 10) || 0,
      });
    }
    return entries;
  }

  async revList(ref: string): Promise<string[]> {
    const { code, stdout, stderr } = await this.run(['rev-list', ref]);
    if (code !== 0) throw gitError(`rev-list ${ref}`, stderr);
    return stdout
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '');
  }

  async revListCount(ref: string): Promise<number> {
    const { code, stdout, stderr } = await this.run(['rev-list', '--count', ref]);
    if (code !== 0) throw gitError(`rev-list --count ${ref}`, stderr);
    const count = Number(stdout.trim());
    if (!Number.isInteger(count)) throw gitError('rev-list --count', stdout);
    return count;
  }

  async mergeTree(a: string, b: string): Promise<MergeResult> {
    const { code, stdout, stderr } = await this.run(['merge-tree', '--write-tree', a, b]);
    const firstLine = stdout.split('\n')[0].trim();
    if (code === 0) {
      if (!SHA.test(firstLine)) throw gitError('merge-tree', stdout);
      return { ok: true, tree: firstLine };
    }
    // `--write-tree` exits 1 both for conflicts (stdout starts with the
    // conflicted tree OID) and for fatal inputs such as an unknown revision
    // (stdout is empty). Only the former is a conflict; the latter must not
    // reach the caller as MERGE_CONFLICT with an empty path list.
    if (SHA.test(firstLine))
      return { ok: false, conflicts: parseConflicts(`${stdout}\n${stderr}`) };
    throw gitError('merge-tree', stderr || stdout);
  }

  /**
   * Builds the notes commit that appends `message` to `target` without moving
   * refs/notes/moot-review; the caller lands `update` together with its own
   * content ref in one `git.updateRefs` transaction (DESIGN 4.3, 6). `git notes`
   * can only compute such a commit through a ref, so a private temporary ref is
   * used and removed before returning; the returned commit is identical to what
   * `git notes append` would create against the real ref.
   */
  async prepareNotes(target: string, message: string, author: string): Promise<PreparedNotes> {
    const base = await this.revParse(NOTES_REF);
    const tempRef = `refs/notes/moot-tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
    if (base !== null) await this.updateRef(tempRef, base, null);

    try {
      const env = {
        GIT_AUTHOR_NAME: author,
        GIT_AUTHOR_EMAIL: `${author}@moot.local`,
        GIT_COMMITTER_NAME: 'moot',
        GIT_COMMITTER_EMAIL: 'moot@local',
      };
      const text = message.endsWith('\n') ? message : `${message}\n`;
      const baseArgs = ['notes', `--ref=${tempRef}`];

      const appended = await this.run([...baseArgs, 'append', '-F', '-', target], {
        input: text,
        env,
      });
      if (appended.code !== 0) {
        if (!/no note found/i.test(appended.stderr)) {
          throw gitError('notes append', appended.stderr);
        }
        const added = await this.run([...baseArgs, 'add', '-F', '-', target], { input: text, env });
        if (added.code !== 0) throw gitError('notes add', added.stderr);
      }

      const sha = await this.revParse(tempRef);
      if (sha === null) throw gitError('notes', `${tempRef} was not created`);
      return { sha, update: { ref: NOTES_REF, next: sha, expected: base } };
    } finally {
      await this.deleteRef(tempRef);
    }
  }

  /** Appends to the note of `target`, creating it when the target has none. */
  async notesAppend(target: string, message: string, author: string): Promise<string> {
    const { sha, update } = await this.prepareNotes(target, message, author);
    await this.updateRef(update.ref, update.next, update.expected);
    return sha;
  }

  /** Best effort: a leftover private ref cannot affect any reader. */
  private async deleteRef(ref: string): Promise<void> {
    try {
      await this.run(['update-ref', '-d', ref]);
    } catch {
      // Nothing to do; the ref lives under refs/notes and dies with the room.
    }
  }

  async notesShow(target: string): Promise<string | null> {
    const { code, stdout, stderr } = await this.run(['notes', '--ref=moot-review', 'show', target]);
    if (code !== 0) {
      if (/no note found/i.test(stderr)) return null;
      throw gitError('notes show', stderr);
    }
    return stdout;
  }
}
