import { randomBytes } from 'node:crypto';
import { lstat, mkdir, readlink, realpath, rm, stat, writeFile as writeFs } from 'node:fs/promises';
import nodePath from 'node:path';
import type { RoomMeta, RoomStatus, StreamEvent } from '../types';
import { MootError } from './errors';
import { Git, type TreeEntry } from './git';
import { newUlid, nowIso } from './ids';
import { withRoomLock } from './lock';
import { mootHome, roomDir, roomGitDir } from './paths';
import { assertAgentId, assertRoomId, loadMeta, saveMeta, touchLease } from './room';
import { deriveState } from './state';
import { prepareEvent, REFS, streamTip } from './stream';

export const FILE_LIMITS = {
  maxWriteBytes: 1_048_576,
  maxInlineBytes: 65_536,
  readChars: 4000,
  maxPathLen: 200,
  maxFilesPerRef: 200,
  maxRefBytes: 67_108_864,
} as const;

export interface FileEntry {
  path: string;
  bytes: number;
  lines: number;
  sha: string;
}

const PR_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const PR_REF_RE = /^pr\/[a-z0-9][a-z0-9_-]{0,31}-[a-z0-9][a-z0-9-]{0,31}$/;
const SHA_RE = /^[0-9a-f]{40,64}$/;
const FILE_MODE = '100644';
const NEWLINE = 0x0a;

interface ResolvedRef {
  display: string;
  full: string;
}

function quoted(value: string): string {
  return JSON.stringify(value);
}

function gitFailure(command: string, detail: string): MootError {
  const line =
    detail
      .split('\n')
      .find((candidate) => candidate.trim() !== '')
      ?.trim() ?? '';
  return new MootError(
    'GIT_ERROR',
    line === '' ? `git ${command} failed` : `git ${command}: ${line}`,
  );
}

/** A ref is either `main` or `pr/<agent>-<slug>`; nothing else ever reaches git. */
function resolveRef(ref: string | undefined): ResolvedRef {
  if (ref === undefined || ref === 'main') return { display: 'main', full: REFS.main };
  if (PR_REF_RE.test(ref)) return { display: ref, full: `refs/heads/${ref}` };
  throw new MootError(
    'BAD_PATH',
    `invalid ref ${quoted(ref)} (a ref is main or pr/<agent>-<slug>; main is the default)`,
  );
}

function assertPrSlug(slug: string): void {
  if (!PR_SLUG_RE.test(slug)) {
    throw new MootError('BAD_PATH', `invalid pr slug ${quoted(slug)}`);
  }
}

/** DESIGN 4.1: relative, no `..` or `.git` segment, no control chars, no backslash. */
function assertFilePath(filePath: string): void {
  const reject = (why: string): never => {
    throw new MootError('BAD_PATH', `invalid file path ${quoted(filePath)}: ${why}`);
  };

  if (filePath === '') reject('empty');
  if (filePath.length > FILE_LIMITS.maxPathLen) {
    reject(`longer than ${FILE_LIMITS.maxPathLen} characters`);
  }
  if (filePath.startsWith('/')) reject('must be relative');
  if (filePath.includes('\\')) reject('must not contain a backslash');
  for (const char of filePath) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) reject('must not contain control characters');
  }
  for (const segment of filePath.split('/')) {
    if (segment === '') reject('must not contain an empty segment');
    if (segment === '.') reject('must not contain a "." segment');
    if (segment === '..') reject('must not contain a ".." segment');
    if (segment.toLowerCase() === '.git') reject('must not contain a ".git" segment');
  }
}

function gitFor(room: string): Git {
  return new Git(roomGitDir(room));
}

/**
 * `deriveState` replays `refs/moot/control`; an empty chain is exactly ACTIVE
 * (round 0, no verify round), so the fast path never changes the answer and
 * lets file writes work in a room that has not seen a control event yet.
 */
async function derivedStatus(git: Git, meta: RoomMeta): Promise<RoomStatus> {
  if ((await git.revParse(REFS.control)) === null) return 'ACTIVE';
  return (await deriveState(git, meta)).status;
}

/** Message rules of DESIGN 7: SEALED first, then membership, then writes to main. */
function assertWritable(
  meta: RoomMeta,
  agent: string,
  target: 'main' | 'pr',
  status: RoomStatus,
): void {
  if (status === 'SEALED') throw new MootError('ROOM_SEALED', `room is sealed: ${meta.id}`);

  const member = meta.members[agent];
  if (member === undefined)
    throw new MootError('NOT_MEMBER', `not a member of ${meta.id}: ${agent}`);
  if (member.kicked) throw new MootError('KICKED', `kicked from ${meta.id}: ${agent}`);
  if (member.observer) {
    throw new MootError('OBSERVER_READONLY', `observer cannot write: ${agent}`);
  }

  if (target === 'main' && status !== 'ACTIVE') {
    throw new MootError('ROOM_FROZEN', `writes to main are frozen while the room is ${status}`);
  }
}

function totalBytes(entries: TreeEntry[]): number {
  let bytes = 0;
  for (const entry of entries) bytes += entry.size;
  return bytes;
}

/** DESIGN 6: rooms hold intermediate files, not a disk dump. */
function assertRefLimits(files: number, bytes: number): void {
  if (files > FILE_LIMITS.maxFilesPerRef) {
    throw new MootError(
      'FILE_TOO_LARGE',
      `ref would hold ${files} files; the limit is ${FILE_LIMITS.maxFilesPerRef}`,
    );
  }
  if (bytes > FILE_LIMITS.maxRefBytes) {
    throw new MootError(
      'FILE_TOO_LARGE',
      `ref would hold ${bytes} bytes; the limit is ${FILE_LIMITS.maxRefBytes}`,
    );
  }
}

/** Checks the whole tree a merge would install on `main`. */
async function assertTreeWithinLimits(git: Git, tree: string): Promise<void> {
  const entries = await git.lsTree(tree);
  assertRefLimits(entries.length, totalBytes(entries));
}

/** Line count with the same rules `readFile` uses: a trailing newline ends a line. */
function countLines(content: Buffer): number {
  if (content.length === 0) return 0;
  let count = 0;
  for (const byte of content) {
    if (byte === NEWLINE) count++;
  }
  if (content[content.length - 1] !== NEWLINE) count++;
  return count;
}

function splitLines(text: string): string[] {
  if (text === '') return [];
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** Never cut between the halves of a surrogate pair. */
function cutChars(text: string, max: number): string {
  if (text.length <= max) return text;
  const before = text.charCodeAt(max - 1);
  const after = text.charCodeAt(max);
  const splitsPair = before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
  return text.slice(0, splitsPair ? max - 1 : max);
}

function validateRange(start: number | undefined, end: number | undefined): void {
  if (start !== undefined && (!Number.isInteger(start) || start < 1)) {
    throw new MootError('USAGE', '--start must be a positive integer');
  }
  if (end !== undefined && (!Number.isInteger(end) || end < 1)) {
    throw new MootError('USAGE', '--end must be a positive integer');
  }
  if (start !== undefined && end !== undefined && end < start) {
    throw new MootError('USAGE', '--end must be greater than or equal to --start');
  }
}

async function findBlob(
  git: Git,
  tip: string,
  filePath: string,
): Promise<{ sha: string; content: Buffer }> {
  const entry = (await git.lsTree(tip)).find((candidate) => candidate.path === filePath);
  if (entry === undefined) throw new MootError('FILE_NOT_FOUND', `no such file: ${filePath}`);
  const [object] = await git.catFileBatch([entry.sha]);
  if (object === undefined) throw new MootError('GIT_ERROR', `missing blob for ${filePath}`);
  return { sha: entry.sha, content: object.content };
}

function fileEvent(input: {
  ref: string;
  commit: string;
  type: string;
  from: string;
  summary: string;
  roomSha: string | null;
}): Omit<StreamEvent, 'sha'> {
  return {
    kind: 'file',
    id: `file_${newUlid()}`,
    ref: input.ref,
    commit: input.commit,
    type: input.type,
    from: input.from,
    to: 'all',
    reply: false,
    eta: null,
    at: nowIso(),
    summary: input.summary,
    issue: null,
    hop: null,
    room_sha: input.roomSha,
    ws_sha: null,
    ws_dirty: false,
  };
}

async function diffStat(git: Git, from: string, to: string): Promise<string> {
  const result = await git.run(['diff', '--stat', '--no-color', '--no-ext-diff', from, to]);
  if (result.code !== 0) throw gitFailure('diff --stat', result.stderr);
  return result.stdout.replace(/\n+$/, '');
}

export async function listFiles(
  room: string,
  ref?: string,
): Promise<{ ref: string; tip: string | null; files: FileEntry[] }> {
  assertRoomId(room);
  const resolved = resolveRef(ref);
  const git = gitFor(room);

  const tip = await git.revParse(resolved.full);
  if (tip === null) return { ref: resolved.display, tip: null, files: [] };

  const entries = await git.lsTree(tip);
  const objects = await git.catFileBatch(entries.map((entry) => entry.sha));
  const files = entries.map((entry, index) => ({
    path: entry.path,
    bytes: entry.size,
    lines: countLines(objects[index]?.content ?? Buffer.alloc(0)),
    sha: entry.sha,
  }));
  return { ref: resolved.display, tip, files };
}

export async function readFile(
  room: string,
  filePath: string,
  opts: { ref?: string; start?: number; end?: number } = {},
): Promise<{
  ref: string;
  path: string;
  totalLines: number;
  start: number;
  end: number;
  text: string;
  truncated: boolean;
}> {
  assertRoomId(room);
  assertFilePath(filePath);
  const resolved = resolveRef(opts.ref);
  validateRange(opts.start, opts.end);

  const git = gitFor(room);
  const tip = await git.revParse(resolved.full);
  if (tip === null) throw new MootError('FILE_NOT_FOUND', `no such file: ${filePath}`);

  const { content } = await findBlob(git, tip, filePath);
  const lines = splitLines(content.toString('utf8'));
  const totalLines = lines.length;
  const start = Math.max(1, opts.start ?? 1);
  const end = Math.min(opts.end ?? totalLines, totalLines);
  const selected = start <= end ? lines.slice(start - 1, end) : [];
  const numbered = selected.map((line, index) => `${start + index}|${line}`).join('\n');
  const truncated = numbered.length > FILE_LIMITS.readChars;

  return {
    ref: resolved.display,
    path: filePath,
    totalLines,
    start,
    end,
    text: truncated ? cutChars(numbered, FILE_LIMITS.readChars) : numbered,
    truncated,
  };
}

export async function writeFile(
  room: string,
  agent: string,
  filePath: string,
  content: Buffer,
  opts: { pr?: string; message?: string },
): Promise<{ ref: string; commit: string; unchanged: boolean; cursor: string | null }> {
  assertRoomId(room);
  assertAgentId(agent);
  assertFilePath(filePath);
  if (content.length > FILE_LIMITS.maxWriteBytes) {
    throw new MootError(
      'FILE_TOO_LARGE',
      `file is ${content.length} bytes; the limit is ${FILE_LIMITS.maxWriteBytes} bytes`,
    );
  }
  const pr = opts.pr;
  if (pr !== undefined) assertPrSlug(pr);

  return withRoomLock(room, async () => {
    const meta = await loadMeta(room);
    const git = gitFor(room);
    const status = await derivedStatus(git, meta);
    const target = pr === undefined ? 'main' : 'pr';
    assertWritable(meta, agent, target, status);

    const fullRef = pr === undefined ? REFS.main : REFS.pr(agent, pr);
    const display = pr === undefined ? 'main' : `pr/${agent}-${pr}`;
    const existing = await git.revParse(fullRef);
    const base = existing ?? (pr === undefined ? null : await git.revParse(REFS.main));
    const baseTree = base === null ? null : await git.revParse(`${base}^{tree}`);
    if (base !== null && baseTree === null) {
      throw new MootError('GIT_ERROR', `cannot resolve the tree of ${base}`);
    }

    // The result is the base tree plus this blob, minus the blob it replaces.
    let baseFiles = 0;
    let baseBytes = 0;
    let replacedBytes: number | null = null;
    if (baseTree !== null) {
      const entries = await git.lsTree(baseTree);
      baseFiles = entries.length;
      baseBytes = totalBytes(entries);
      for (const entry of entries) {
        if (entry.path === filePath) replacedBytes = entry.size;
      }
    }
    assertRefLimits(
      baseFiles + (replacedBytes === null ? 1 : 0),
      baseBytes - (replacedBytes ?? 0) + content.length,
    );

    // DESIGN 4.3: a temporary index inside the room, seeded from the base
    // tree; no worktree and no checkout. The index is removed in any case.
    const indexFile = nodePath.join(
      roomDir(room),
      `.index-${process.pid}-${randomBytes(6).toString('hex')}`,
    );
    const env = { GIT_INDEX_FILE: indexFile };
    let tree: string;
    try {
      const seeded =
        base === null
          ? await git.run(['read-tree', '--empty'], { env })
          : await git.run(['read-tree', base], { env });
      if (seeded.code !== 0) throw gitFailure('read-tree', seeded.stderr);

      const blob = await git.hashObject(content);
      const updated = await git.run(
        ['update-index', '--add', '--cacheinfo', FILE_MODE, blob, filePath],
        { env },
      );
      if (updated.code !== 0) throw gitFailure('update-index', updated.stderr);

      const written = await git.run(['write-tree'], { env });
      tree = written.stdout.trim();
      if (written.code !== 0 || !SHA_RE.test(tree)) throw gitFailure('write-tree', written.stderr);
    } finally {
      await rm(indexFile, { force: true }).catch(() => {});
    }

    if (base !== null && tree === baseTree) {
      // No commit and no event: the cursor is simply the current stream tip.
      return { ref: display, commit: base, unchanged: true, cursor: await streamTip(git) };
    }

    const commit = await git.commitTree({
      tree,
      parents: base === null ? [] : [base],
      message: opts.message ?? `moot file write ${filePath}`,
      author: agent,
    });
    const roomSha = pr === undefined ? commit : await git.revParse(REFS.main);
    const prepared = await prepareEvent(
      git,
      fileEvent({
        ref: fullRef,
        commit,
        type: 'write',
        from: agent,
        summary: filePath,
        roomSha,
      }),
    );
    await git.updateRefs([{ ref: fullRef, next: commit, expected: existing }, prepared.update]);
    await touchLease(room, agent);
    meta.updated_at = nowIso();
    await saveMeta(meta);

    return { ref: display, commit, unchanged: false, cursor: prepared.sha };
  });
}

export async function diffPr(
  room: string,
  agent: string,
  pr: string,
): Promise<{ stat: string; patch: string }> {
  assertRoomId(room);
  assertAgentId(agent);
  assertPrSlug(pr);

  const git = gitFor(room);
  const display = `pr/${agent}-${pr}`;
  const prTip = await git.revParse(REFS.pr(agent, pr));
  if (prTip === null) throw new MootError('FILE_NOT_FOUND', `no such PR branch: ${display}`);

  const mainTip = await git.revParse(REFS.main);
  const base = mainTip ?? (await git.emptyTree());
  const stat = await diffStat(git, base, prTip);
  const diff = await git.run(['diff', '--no-color', '--no-ext-diff', base, prTip]);
  if (diff.code !== 0) throw gitFailure('diff', diff.stderr);
  const patch = cutChars(diff.stdout.replace(/\n+$/, ''), FILE_LIMITS.readChars);
  return { stat, patch };
}

export async function mergePr(
  room: string,
  agent: string,
  pr: string,
  message?: string,
): Promise<{ commit: string; stat: string; cursor: string | null }> {
  assertRoomId(room);
  assertAgentId(agent);
  assertPrSlug(pr);

  return withRoomLock(room, async () => {
    const meta = await loadMeta(room);
    const git = gitFor(room);
    const status = await derivedStatus(git, meta);
    assertWritable(meta, agent, 'main', status);

    const fullRef = REFS.pr(agent, pr);
    const display = `pr/${agent}-${pr}`;
    const prTip = await git.revParse(fullRef);
    if (prTip === null) throw new MootError('FILE_NOT_FOUND', `no such PR branch: ${display}`);

    const mainTip = await git.revParse(REFS.main);
    const mergeMessage = message ?? `moot file merge ${display}`;

    // A merge into an empty main is a fast-forward; there is no second commit
    // for merge-tree to combine. The PR commit becomes the main tip.
    if (mainTip === null) {
      const empty = await git.emptyTree();
      const prTree = await git.revParse(`${prTip}^{tree}`);
      if (prTree === null) throw new MootError('GIT_ERROR', `cannot resolve the tree of ${prTip}`);
      await assertTreeWithinLimits(git, prTree);
      const stat = await diffStat(git, empty, prTip);
      const prepared = await prepareEvent(
        git,
        fileEvent({
          ref: REFS.main,
          commit: prTip,
          type: 'merge',
          from: agent,
          summary: `merge ${display}`,
          roomSha: prTip,
        }),
      );
      await git.updateRefs([{ ref: REFS.main, next: prTip, expected: null }, prepared.update]);
      await touchLease(room, agent);
      meta.updated_at = nowIso();
      await saveMeta(meta);
      return { commit: prTip, stat, cursor: prepared.sha };
    }

    const merged = await git.mergeTree(mainTip, prTip);
    if (!merged.ok) {
      throw new MootError('MERGE_CONFLICT', `merge conflict: ${merged.conflicts.join(', ')}`);
    }
    const mainTree = await git.revParse(`${mainTip}^{tree}`);
    if (mainTree === null)
      throw new MootError('GIT_ERROR', `cannot resolve the tree of ${mainTip}`);

    // The PR is already contained in main: nothing to write, nothing to announce.
    if (merged.tree === mainTree) {
      return { commit: mainTip, stat: '', cursor: await streamTip(git) };
    }
    await assertTreeWithinLimits(git, merged.tree);

    const commit = await git.commitTree({
      tree: merged.tree,
      parents: [mainTip, prTip],
      message: mergeMessage,
      author: agent,
    });
    const prepared = await prepareEvent(
      git,
      fileEvent({
        ref: REFS.main,
        commit,
        type: 'merge',
        from: agent,
        summary: `merge ${display}`,
        roomSha: commit,
      }),
    );
    await git.updateRefs([{ ref: REFS.main, next: commit, expected: mainTip }, prepared.update]);
    const stat = await diffStat(git, mainTree, commit);
    await touchLease(room, agent);
    meta.updated_at = nowIso();
    await saveMeta(meta);
    return { commit, stat, cursor: prepared.sha };
  });
}

function isErrno(err: unknown, code: string): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === code;
}

function within(parent: string, child: string): boolean {
  return child === parent || child.startsWith(`${parent}${nodePath.sep}`);
}

/**
 * Resolves symlinks across every existing ancestor, so a multi-level non-existent
 * path under a symlinked parent still resolves to its real target directory.
 */
async function canonical(target: string): Promise<string> {
  const abs = nodePath.resolve(target);
  const tail: string[] = [];
  let current = abs;
  for (;;) {
    try {
      const resolved = await realpath(current);
      return tail.length === 0 ? resolved : nodePath.join(resolved, ...tail.reverse());
    } catch {
      const parent = nodePath.dirname(current);
      if (parent === current) return abs;
      tail.push(nodePath.basename(current));
      current = parent;
    }
  }
}

/** Resolves a symlink target chain (including dangling symlinks) up to 40 hops. */
async function resolveDestination(destination: string): Promise<string> {
  let current = await canonical(destination);
  for (let depth = 0; depth < 40; depth += 1) {
    let info: Awaited<ReturnType<typeof lstat>>;
    try {
      info = await lstat(current);
    } catch {
      return canonical(current);
    }
    if (!info.isSymbolicLink()) return canonical(current);
    const linkTarget = await readlink(current);
    const next = nodePath.isAbsolute(linkTarget)
      ? linkTarget
      : nodePath.resolve(nodePath.dirname(current), linkTarget);
    current = await canonical(next);
  }
  throw new MootError(
    'EXPORT_FORBIDDEN',
    `refusing to export through excessive symlink depth: ${destination}`,
  );
}

async function assertExportAllowed(
  home: string,
  roomPath: string,
  destination: string,
): Promise<void> {
  const target = await resolveDestination(destination);
  if (within(home, target) || within(roomPath, target)) {
    throw new MootError(
      'EXPORT_FORBIDDEN',
      `refusing to export into the moot data directory: ${target}`,
    );
  }
}

export async function exportFile(
  room: string,
  filePath: string,
  out: string,
  opts: { ref?: string; force?: boolean } = {},
): Promise<{ out: string; bytes: number }> {
  assertRoomId(room);
  assertFilePath(filePath);
  const resolved = resolveRef(opts.ref);
  const git = gitFor(room);

  const tip = await git.revParse(resolved.full);
  if (tip === null) throw new MootError('FILE_NOT_FOUND', `no such file: ${filePath}`);
  const { content } = await findBlob(git, tip, filePath);

  const base = nodePath.resolve(out);
  const info = await stat(base).catch(() => null);
  const destination =
    info?.isDirectory() === true
      ? nodePath.join(base, nodePath.basename(filePath))
      : out.endsWith(nodePath.sep)
        ? nodePath.join(base, nodePath.basename(filePath))
        : base;

  const home = await canonical(mootHome());
  const roomPath = await canonical(roomDir(room));
  await assertExportAllowed(home, roomPath, destination);

  if (!opts.force) {
    const exists = await lstat(destination).catch(() => null);
    if (exists !== null) {
      throw new MootError('EXPORT_EXISTS', `destination exists: ${destination} (use --force)`);
    }
  }

  await mkdir(nodePath.dirname(destination), { recursive: true });
  await assertExportAllowed(home, roomPath, destination);
  try {
    await writeFs(destination, content, { flag: opts.force === true ? 'w' : 'wx' });
  } catch (err) {
    if (isErrno(err, 'EEXIST')) {
      throw new MootError('EXPORT_EXISTS', `destination exists: ${destination} (use --force)`);
    }
    throw err;
  }

  return { out: destination, bytes: content.length };
}
