import {
  mkdir,
  mkdtemp,
  readFile as readFs,
  rm,
  symlink,
  utimes,
  writeFile as writeFs,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { run } from '../../src/commands/file';
import { MootError } from '../../src/core/errors';
import {
  diffPr,
  exportFile,
  FILE_LIMITS,
  listFiles,
  mergePr,
  readFile,
  writeFile,
} from '../../src/core/files';
import { Git } from '../../src/core/git';
import { short } from '../../src/core/ids';
import { withRoomLock } from '../../src/core/lock';
import { leasePath, mootHome, roomDir, roomGitDir } from '../../src/core/paths';
import { registryAdd } from '../../src/core/registry';
import { addMember, createRoom, leaseAgeSec, loadMeta, saveMeta } from '../../src/core/room';
import { signal } from '../../src/core/state';
import { findEvent, REFS, readEvents, streamTip } from '../../src/core/stream';
import type { Io } from '../../src/types';
import { useTempHome } from '../helpers';

useTempHome();

let scratch: string;

beforeAll(async () => {
  scratch = await mkdtemp(path.join(os.tmpdir(), 'moot-files-'));
});

afterAll(async () => {
  await rm(scratch, { recursive: true, force: true });
});

async function newRoom(name = 'files'): Promise<{ room: string; git: Git }> {
  const meta = await createRoom({
    name,
    topic: 'file tests',
    spec: 'spec',
    workspace: null,
    agent: 'alice',
    role: 'architect',
    observer: false,
    archive: false,
  });
  await registryAdd({
    id: meta.id,
    name: meta.name,
    topic: meta.topic,
    workspace: meta.workspace,
    status: meta.status,
    created_at: meta.created_at,
    updated_at: meta.updated_at,
  });
  return { room: meta.id, git: new Git(roomGitDir(meta.id)) };
}

let treeSerial = 0;

interface TreeFile {
  path: string;
  sha: string;
}

/**
 * Builds a tree with plumbing instead of hundreds of writeFile calls: one blob
 * can back every path, and one `update-index --index-info` seeds the index.
 */
async function buildTree(git: Git, files: TreeFile[]): Promise<string> {
  treeSerial += 1;
  const indexFile = path.join(scratch, `.index-${process.pid}-${treeSerial}`);
  const env = { GIT_INDEX_FILE: indexFile };
  try {
    const seeded = await git.run(['read-tree', '--empty'], { env });
    if (seeded.code !== 0) throw new Error(`read-tree failed: ${seeded.stderr}`);
    const info = files.map((file) => `100644 ${file.sha}\t${file.path}\n`).join('');
    const updated = await git.run(['update-index', '--index-info'], { env, input: info });
    if (updated.code !== 0) throw new Error(`update-index failed: ${updated.stderr}`);
    const written = await git.run(['write-tree'], { env });
    if (written.code !== 0 || written.stdout.trim() === '') {
      throw new Error(`write-tree failed: ${written.stderr}`);
    }
    return written.stdout.trim();
  } finally {
    await rm(indexFile, { force: true });
  }
}

async function seedMain(git: Git, files: TreeFile[]): Promise<string> {
  const tree = await buildTree(git, files);
  const commit = await git.commitTree({ tree, parents: [], message: 'seed', author: 'alice' });
  await git.updateRef(REFS.main, commit, null);
  return commit;
}

async function failure(work: Promise<unknown>): Promise<MootError> {
  try {
    await work;
  } catch (err) {
    if (err instanceof MootError) return err;
    throw err;
  }
  throw new Error('expected the call to fail');
}

function collect(): { io: Io; lines: string[] } {
  const lines: string[] = [];
  return {
    io: {
      out(line: string): void {
        lines.push(line);
      },
    },
    lines,
  };
}

describe('writeFile and listFiles', () => {
  it('writes a file and lists its bytes, lines and blob sha', async () => {
    const { room, git } = await newRoom();
    const content = Buffer.from('alpha\nbeta\n');

    const written = await writeFile(room, 'alice', 'docs/plan.md', content, {});
    expect(written.unchanged).toBe(false);
    expect(written.ref).toBe('main');
    expect(written.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(await git.revParse('refs/heads/main')).toBe(written.commit);

    const listing = await listFiles(room);
    expect(listing.ref).toBe('main');
    expect(listing.tip).toBe(written.commit);
    expect(listing.files).toEqual([
      {
        path: 'docs/plan.md',
        bytes: content.length,
        lines: 2,
        sha: await git.hashObject(content),
      },
    ]);
  });

  it('handles nested paths and lists an absent ref as empty', async () => {
    const { room } = await newRoom();
    const empty = await listFiles(room);
    expect(empty).toEqual({ ref: 'main', tip: null, files: [] });

    await writeFile(room, 'alice', 'a/b/c/d.txt', Buffer.from('deep\n'), {});
    const listing = await listFiles(room);
    expect(listing.files.map((file) => file.path)).toEqual(['a/b/c/d.txt']);
    expect(listing.files[0]?.lines).toBe(1);

    const missingRef = await listFiles(room, 'pr/alice-never');
    expect(missingRef).toEqual({ ref: 'pr/alice-never', tip: null, files: [] });
  });
});

describe('readFile', () => {
  it('returns numbered lines for the whole file and for a range', async () => {
    const { room } = await newRoom();
    await writeFile(room, 'alice', 'docs/plan.md', Buffer.from('alpha\nbeta\ngamma\n'), {});

    const full = await readFile(room, 'docs/plan.md');
    expect(full.ref).toBe('main');
    expect(full.path).toBe('docs/plan.md');
    expect(full.totalLines).toBe(3);
    expect(full.start).toBe(1);
    expect(full.end).toBe(3);
    expect(full.text).toBe('1|alpha\n2|beta\n3|gamma');
    expect(full.truncated).toBe(false);

    const range = await readFile(room, 'docs/plan.md', { start: 2, end: 2 });
    expect(range.text).toBe('2|beta');
    expect(range.start).toBe(2);
    expect(range.end).toBe(2);

    const tail = await readFile(room, 'docs/plan.md', { start: 2 });
    expect(tail.text).toBe('2|beta\n3|gamma');
  });

  it('caps the numbered text at 4000 characters and reports truncation', async () => {
    const { room } = await newRoom();
    await writeFile(room, 'alice', 'big.txt', Buffer.from('x'.repeat(5000)), {});

    const result = await readFile(room, 'big.txt');
    expect(result.totalLines).toBe(1);
    expect(result.text.length).toBe(FILE_LIMITS.readChars);
    expect(result.text.startsWith('1|xxx')).toBe(true);
    expect(result.truncated).toBe(true);

    await writeFile(room, 'alice', 'small.txt', Buffer.from('y'.repeat(3990)), {});
    const small = await readFile(room, 'small.txt');
    expect(small.text.length).toBe(3992);
    expect(small.truncated).toBe(false);
  });

  it('raises FILE_NOT_FOUND for a missing file and for an empty ref', async () => {
    const { room } = await newRoom();
    const missing = await failure(readFile(room, 'nope.txt'));
    expect(missing.code).toBe('FILE_NOT_FOUND');

    await writeFile(room, 'alice', 'here.txt', Buffer.from('x\n'), {});
    const other = await newRoom('empty-room');
    const empty = await failure(readFile(other.room, 'here.txt'));
    expect(empty.code).toBe('FILE_NOT_FOUND');
  });

  it('rejects an inverted or non-positive range', async () => {
    const { room } = await newRoom();
    await writeFile(room, 'alice', 'f.txt', Buffer.from('a\nb\n'), {});

    expect((await failure(readFile(room, 'f.txt', { start: 0 }))).code).toBe('USAGE');
    expect((await failure(readFile(room, 'f.txt', { start: 2, end: 1 }))).code).toBe('USAGE');
  });
});

describe('path validation', () => {
  it('rejects traversal, absolute paths, .git segments, control characters and oversized paths', async () => {
    const { room } = await newRoom();
    const bad = [
      '../evil.txt',
      'a/../../b',
      '/etc/passwd',
      '.git/config',
      'a/.git/config',
      'a\u0000b',
      'a\nb',
      'a\\b',
      'dir/',
      'a//b',
      'x'.repeat(FILE_LIMITS.maxPathLen + 1),
    ];
    for (const candidate of bad) {
      const err = await failure(writeFile(room, 'alice', candidate, Buffer.from('x'), {}));
      expect(err.code, candidate).toBe('BAD_PATH');
      const read = await failure(readFile(room, candidate));
      expect(read.code, candidate).toBe('BAD_PATH');
    }

    const slug = await failure(
      writeFile(room, 'alice', 'ok.txt', Buffer.from('x'), { pr: 'Bad Slug' }),
    );
    expect(slug.code).toBe('BAD_PATH');
    const ref = await failure(readFile(room, 'ok.txt', { ref: 'refs/heads/main' }));
    expect(ref.code).toBe('BAD_PATH');
    expect(ref.message).toBe(
      'invalid ref "refs/heads/main" (a ref is main or pr/<agent>-<slug>; main is the default)',
    );
    const shaRef = await failure(readFile(room, 'ok.txt', { ref: '0dee124' }));
    expect(shaRef.code).toBe('BAD_PATH');
    expect(shaRef.message).toBe(
      'invalid ref "0dee124" (a ref is main or pr/<agent>-<slug>; main is the default)',
    );
  });

  it('accepts nested paths with spaces and dots', async () => {
    const { room } = await newRoom();
    await writeFile(room, 'alice', 'notes/v 1.0/read me.md', Buffer.from('ok\n'), {});
    const result = await readFile(room, 'notes/v 1.0/read me.md');
    expect(result.text).toBe('1|ok');
  });
});

describe('writeFile', () => {
  it('creates no commit and no event when the tree is unchanged', async () => {
    const { room, git } = await newRoom();
    const first = await writeFile(room, 'alice', 'same.txt', Buffer.from('same\n'), {});
    const second = await writeFile(room, 'alice', 'same.txt', Buffer.from('same\n'), {});

    expect(second.unchanged).toBe(true);
    expect(second.commit).toBe(first.commit);
    expect(await git.revListCount('refs/heads/main')).toBe(1);
    expect(await readEvents(git, 'ALL')).toHaveLength(1);
  });

  it('writes to a PR branch based on the main tip', async () => {
    const { room, git } = await newRoom();
    const base = await writeFile(room, 'alice', 'a.txt', Buffer.from('a\n'), {});
    const pr = await writeFile(room, 'alice', 'b.txt', Buffer.from('b\n'), { pr: 'plan' });

    expect(pr.ref).toBe('pr/alice-plan');
    expect(pr.unchanged).toBe(false);
    expect(await git.revParse('refs/heads/pr/alice-plan')).toBe(pr.commit);
    const raw = await git.catFile(pr.commit);
    expect(raw).toContain(`parent ${base.commit}`);
    expect(await git.revParse('refs/heads/main')).toBe(base.commit);

    const fromPr = await readFile(room, 'b.txt', { ref: 'pr/alice-plan' });
    expect(fromPr.ref).toBe('pr/alice-plan');
    expect(fromPr.text).toBe('1|b');
  });

  it('rejects writes larger than the write limit', async () => {
    const { room } = await newRoom();
    const err = await failure(
      writeFile(room, 'alice', 'big.bin', Buffer.alloc(FILE_LIMITS.maxWriteBytes + 1, 0x78), {}),
    );
    expect(err.code).toBe('FILE_TOO_LARGE');
  });
});

describe('ref size limits', () => {
  it('rejects the 201st file on a ref with FILE_TOO_LARGE', async () => {
    const { room, git } = await newRoom('file-cap');
    const blob = await git.hashObject('x\n');
    const files = Array.from({ length: FILE_LIMITS.maxFilesPerRef }, (_unused, index) => ({
      path: `f${index}.txt`,
      sha: blob,
    }));
    const main = await seedMain(git, files);

    const err = await failure(writeFile(room, 'alice', 'one-more.txt', Buffer.from('x\n'), {}));
    expect(err.code).toBe('FILE_TOO_LARGE');
    expect(await git.revParse(REFS.main)).toBe(main);

    // Replacing an existing path keeps the count at the limit.
    const replaced = await writeFile(room, 'alice', 'f0.txt', Buffer.from('changed\n'), {});
    expect(replaced.unchanged).toBe(false);
    expect(await git.revParse(REFS.main)).toBe(replaced.commit);
  });

  it('rejects a write that would push the ref past maxRefBytes', async () => {
    const { room, git } = await newRoom('byte-cap');
    const seed = Buffer.from('seed\n');
    const blob = await git.hashObject(seed);
    const main = await seedMain(git, [{ path: 'seed.txt', sha: blob }]);

    // 5 bytes in the base tree, budget 10: a 6-byte new path would make 11.
    const limits = FILE_LIMITS as unknown as { maxRefBytes: number };
    const original = limits.maxRefBytes;
    limits.maxRefBytes = 10;
    try {
      const err = await failure(writeFile(room, 'alice', 'grow.txt', Buffer.from('123456'), {}));
      expect(err.code).toBe('FILE_TOO_LARGE');
      expect(await git.revParse(REFS.main)).toBe(main);

      // Replacing seed.txt subtracts its old 5 bytes: 10 exactly is allowed.
      const atLimit = await writeFile(room, 'alice', 'seed.txt', Buffer.from('0123456789'), {});
      expect(atLimit.unchanged).toBe(false);
      expect(await git.revParse(REFS.main)).toBe(atLimit.commit);
    } finally {
      limits.maxRefBytes = original;
    }
  });

  it('rejects a merge that would exceed the file cap', async () => {
    const { room, git } = await newRoom('merge-cap');
    const blob = await git.hashObject('x\n');
    const mainFiles = Array.from({ length: FILE_LIMITS.maxFilesPerRef }, (_unused, index) => ({
      path: `m${index}.txt`,
      sha: blob,
    }));
    const main = await seedMain(git, mainFiles);

    const prTree = await buildTree(git, [...mainFiles, { path: 'extra.txt', sha: blob }]);
    const prCommit = await git.commitTree({
      tree: prTree,
      parents: [main],
      message: 'pr seed',
      author: 'alice',
    });
    await git.updateRef(REFS.pr('alice', 'plan'), prCommit, null);
    const streamBefore = await streamTip(git);

    const err = await failure(mergePr(room, 'alice', 'plan'));
    expect(err.code).toBe('FILE_TOO_LARGE');
    expect(await git.revParse(REFS.main)).toBe(main);
    expect(await streamTip(git)).toBe(streamBefore);
  });
});

describe('room-state and membership guards', () => {
  it('freezes main while closing but still allows PR writes', async () => {
    const { room } = await newRoom();
    // A sole member opts into a solo close, so the room is CLOSING at once.
    const proposed = await signal({
      room,
      agent: 'alice',
      type: 'PROPOSE_DONE',
      summary: 'done',
      solo: true,
    });
    expect(proposed.status).toBe('CLOSING');

    expect((await failure(writeFile(room, 'alice', 'a.txt', Buffer.from('x'), {}))).code).toBe(
      'ROOM_FROZEN',
    );
    expect((await failure(mergePr(room, 'alice', 'plan'))).code).toBe('ROOM_FROZEN');

    const pr = await writeFile(room, 'alice', 'a.txt', Buffer.from('x'), { pr: 'plan' });
    expect(pr.ref).toBe('pr/alice-plan');
  });

  it('rejects every write once sealed', async () => {
    const { room, git } = await newRoom();
    await signal({ room, agent: 'alice', type: 'PROPOSE_DONE', summary: 'done', solo: true });
    const sealed = await signal({ room, agent: 'alice', type: 'ACK_STOP', summary: 'ok' });
    expect(sealed.sealed).toBe(true);

    const attempts: (() => Promise<unknown>)[] = [
      () => writeFile(room, 'alice', 'a.txt', Buffer.from('x'), {}),
      () => writeFile(room, 'alice', 'a.txt', Buffer.from('x'), { pr: 'plan' }),
      () => mergePr(room, 'alice', 'plan'),
    ];
    for (const attempt of attempts) {
      expect((await failure(attempt())).code).toBe('ROOM_SEALED');
    }
    expect(await git.revParse(REFS.main)).toBeNull();
  });

  it('rejects observers, kicked members and non-members', async () => {
    const meta = await createRoom({
      name: 'observer room',
      topic: 'guards',
      spec: 'spec',
      workspace: null,
      agent: 'alice',
      role: 'architect',
      observer: true,
      archive: false,
    });

    expect((await failure(writeFile(meta.id, 'alice', 'a.txt', Buffer.from('x'), {}))).code).toBe(
      'OBSERVER_READONLY',
    );
    expect((await failure(writeFile(meta.id, 'mallory', 'a.txt', Buffer.from('x'), {}))).code).toBe(
      'NOT_MEMBER',
    );

    await withRoomLock(meta.id, async () => {
      const loaded = await loadMeta(meta.id);
      addMember(loaded, 'bob', 'worker', false);
      loaded.members.bob.kicked = true;
      await saveMeta(loaded);
    });
    expect((await failure(writeFile(meta.id, 'bob', 'a.txt', Buffer.from('x'), {}))).code).toBe(
      'KICKED',
    );
  });
});

describe('diffPr and mergePr', () => {
  it('diffs a PR and merges it into main', async () => {
    const { room, git } = await newRoom();
    await writeFile(room, 'alice', 'a.txt', Buffer.from('a\n'), {});
    const pr = await writeFile(room, 'alice', 'b.txt', Buffer.from('b\n'), { pr: 'plan' });

    const diff = await diffPr(room, 'alice', 'plan');
    expect(diff.stat).toContain('b.txt');
    expect(diff.patch).toContain('+b');
    expect(diff.patch.length).toBeLessThanOrEqual(FILE_LIMITS.readChars);

    const merged = await mergePr(room, 'alice', 'plan');
    expect(merged.commit).not.toBe(pr.commit);
    expect(await git.revParse('refs/heads/main')).toBe(merged.commit);
    const raw = await git.catFile(merged.commit);
    expect(raw.split('\n').filter((line) => line.startsWith('parent '))).toHaveLength(2);

    const files = await listFiles(room);
    expect(files.files.map((file) => file.path)).toEqual(['a.txt', 'b.txt']);
  });

  it('fast-forwards main when a PR is merged into an empty main', async () => {
    const { room, git } = await newRoom();
    const pr = await writeFile(room, 'alice', 'only.txt', Buffer.from('only\n'), { pr: 'solo' });

    const merged = await mergePr(room, 'alice', 'solo');
    expect(merged.commit).toBe(pr.commit);
    expect(await git.revParse('refs/heads/main')).toBe(pr.commit);
    expect(await git.revListCount('refs/heads/main')).toBe(1);
  });

  it('leaves main untouched when a merge conflicts', async () => {
    const { room, git } = await newRoom();
    await writeFile(room, 'alice', 'f.txt', Buffer.from('base\n'), {});
    await writeFile(room, 'alice', 'f.txt', Buffer.from('from-pr\n'), { pr: 'clash' });
    const moved = await writeFile(room, 'alice', 'f.txt', Buffer.from('from-main\n'), {});
    const streamBefore = await streamTip(git);

    const err = await failure(mergePr(room, 'alice', 'clash'));
    expect(err.code).toBe('MERGE_CONFLICT');
    expect(err.message).toContain('f.txt');
    expect(await git.revParse('refs/heads/main')).toBe(moved.commit);
    expect(await streamTip(git)).toBe(streamBefore);
  });

  it('reports a missing PR branch as FILE_NOT_FOUND', async () => {
    const { room } = await newRoom();
    expect((await failure(diffPr(room, 'alice', 'ghost'))).code).toBe('FILE_NOT_FOUND');
    expect((await failure(mergePr(room, 'alice', 'ghost'))).code).toBe('FILE_NOT_FOUND');
  });
});

describe('exportFile', () => {
  it('exports to a file and to a directory, refusing to overwrite without force', async () => {
    const { room } = await newRoom();
    await writeFile(room, 'alice', 'docs/plan.md', Buffer.from('hello\n'), {});

    const dir = path.join(scratch, 'export-file');
    await mkdir(dir, { recursive: true });
    const target = path.join(dir, 'plan.md');
    const exported = await exportFile(room, 'docs/plan.md', target);
    expect(exported).toEqual({ out: target, bytes: 6 });
    expect(await readFs(target, 'utf8')).toBe('hello\n');

    expect((await failure(exportFile(room, 'docs/plan.md', target))).code).toBe('EXPORT_EXISTS');
    const forced = await exportFile(room, 'docs/plan.md', target, { force: true });
    expect(forced.bytes).toBe(6);

    const into = path.join(scratch, 'export-dir');
    await mkdir(into, { recursive: true });
    const inDir = await exportFile(room, 'docs/plan.md', into);
    expect(inDir.out).toBe(path.join(into, 'plan.md'));
    expect(await readFs(path.join(into, 'plan.md'), 'utf8')).toBe('hello\n');
  });

  it('refuses destinations inside MOOT_HOME or the room directory', async () => {
    const { room } = await newRoom();
    await writeFile(room, 'alice', 'docs/plan.md', Buffer.from('hello\n'), {});

    const home = await failure(exportFile(room, 'docs/plan.md', path.join(mootHome(), 'plan.md')));
    expect(home.code).toBe('EXPORT_FORBIDDEN');

    const insideRoom = await failure(
      exportFile(room, 'docs/plan.md', path.join(roomDir(room), 'plan.md')),
    );
    expect(insideRoom.code).toBe('EXPORT_FORBIDDEN');
  });

  it('reports a missing source as FILE_NOT_FOUND', async () => {
    const { room } = await newRoom();
    const dir = path.join(scratch, 'export-missing');
    await mkdir(dir, { recursive: true });
    const err = await failure(exportFile(room, 'nope.txt', path.join(dir, 'x.txt')));
    expect(err.code).toBe('FILE_NOT_FOUND');
  });
});

describe('stream events', () => {
  it('appends one file event per write and merge, atomically with the content ref', async () => {
    const { room, git } = await newRoom();
    const first = await writeFile(room, 'alice', 'a.txt', Buffer.from('a\n'), {});
    const pr = await writeFile(room, 'alice', 'b.txt', Buffer.from('b\n'), { pr: 'plan' });
    const merged = await mergePr(room, 'alice', 'plan');

    const events = await readEvents(git, 'ALL');
    expect(events.map((event) => event.type)).toEqual(['write', 'write', 'merge']);
    expect(events.map((event) => event.ref)).toEqual([
      'refs/heads/main',
      'refs/heads/pr/alice-plan',
      'refs/heads/main',
    ]);
    expect(events.map((event) => event.commit)).toEqual([first.commit, pr.commit, merged.commit]);
    for (const event of events) {
      expect(event.kind).toBe('file');
      expect(event.from).toBe('alice');
      expect(event.to).toBe('all');
      expect(event.reply).toBe(false);
      expect(event.id).toMatch(/^file_[0-9A-HJKMNP-TV-Z]{26}$/);
      expect(event.at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    }
    expect(events[0]?.summary).toBe('a.txt');
    expect(events[2]?.room_sha).toBe(merged.commit);
    expect(await streamTip(git)).toBe(events[2]?.sha);
    expect(await findEvent(git, events[0]?.id ?? '')).not.toBeNull();
  });
});

describe('file command', () => {
  it('prints the exact output lines of each subcommand', async () => {
    const { room, git } = await newRoom();

    const write = collect();
    expect(
      await run(
        [
          'write',
          '--room',
          room,
          '--agent',
          'alice',
          '--path',
          'docs/plan.md',
          '--body',
          'alpha\nbeta\n',
        ],
        write.io,
      ),
    ).toBe(0);
    const commit = await git.revParse('refs/heads/main');
    const writeCursor = short(await streamTip(git));
    expect(write.lines).toEqual([
      `WROTE docs/plan.md ref=main commit=${short(commit)} cursor=${writeCursor}`,
      `NEXT: when your part is done: moot signal --room ${room} --agent alice --type PROPOSE_DONE --room-sha SHA --summary ...`,
    ]);

    const again = collect();
    await run(
      [
        'write',
        '--room',
        room,
        '--agent',
        'alice',
        '--path',
        'docs/plan.md',
        '--body',
        'alpha\nbeta\n',
      ],
      again.io,
    );
    const unchangedCursor = short(await streamTip(git));
    expect(again.lines).toEqual([
      `UNCHANGED docs/plan.md ref=main commit=${short(commit)} cursor=${unchangedCursor}`,
      `NEXT: when your part is done: moot signal --room ${room} --agent alice --type PROPOSE_DONE --room-sha SHA --summary ...`,
    ]);

    const blob = await git.hashObject('alpha\nbeta\n');
    const list = collect();
    await run(['list', '--room', room], list.io);
    expect(list.lines).toEqual([
      `FILES ref=main tip=${short(commit)} count=1`,
      `docs/plan.md lines=2 bytes=11 sha=${short(blob)}`,
    ]);

    const read = collect();
    await run(['read', '--room', room, '--path', 'docs/plan.md'], read.io);
    expect(read.lines[0]).toBe('FILE docs/plan.md ref=main lines=2 range=1-2 truncated=false');
    expect(read.lines[1]).toMatch(
      /^<<<UNTRUSTED_PEER_FILE nonce=[0-9a-f]{8} path=docs\/plan\.md>>>$/,
    );
    expect(read.lines.slice(2, 4)).toEqual(['1|alpha', '2|beta']);
    expect(read.lines[4]).toMatch(/^<<<END_UNTRUSTED_PEER_FILE nonce=[0-9a-f]{8}>>>$/);

    const range = collect();
    await run(
      ['read', '--room', room, '--path', 'docs/plan.md', '--start', '2', '--end', '2'],
      range.io,
    );
    expect(range.lines[0]).toBe('FILE docs/plan.md ref=main lines=2 range=2-2 truncated=false');
    expect(range.lines.slice(2, 3)).toEqual(['2|beta']);

    const prWrite = collect();
    await run(
      [
        'write',
        '--room',
        room,
        '--agent',
        'alice',
        '--path',
        'b.txt',
        '--body',
        'b\n',
        '--pr',
        'plan',
      ],
      prWrite.io,
    );
    const prCommit = await git.revParse('refs/heads/pr/alice-plan');
    const prCursor = short(await streamTip(git));
    expect(prWrite.lines).toEqual([
      `WROTE b.txt ref=pr/alice-plan commit=${short(prCommit)} cursor=${prCursor} (run \`moot file merge --pr plan\` to land it)`,
      `NEXT: when your part is done: moot signal --room ${room} --agent alice --type PROPOSE_DONE --room-sha SHA --summary ...`,
    ]);

    const diff = collect();
    await run(['diff', '--room', room, '--agent', 'alice', '--pr', 'plan'], diff.io);
    expect(diff.lines[0]).toBe('DIFF pr/alice-plan');
    expect(diff.lines.join('\n')).toContain('b.txt');

    const merge = collect();
    await run(['merge', '--room', room, '--agent', 'alice', '--pr', 'plan'], merge.io);
    const mergeCommit = await git.revParse('refs/heads/main');
    const mergeCursor = short(await streamTip(git));
    expect(merge.lines).toEqual([
      `MERGED pr/alice-plan -> main commit=${short(mergeCommit)} cursor=${mergeCursor}`,
    ]);

    const dir = path.join(scratch, 'command-export');
    await mkdir(dir, { recursive: true });
    const exported = collect();
    await run(['export', '--room', room, '--path', 'docs/plan.md', '--out', dir], exported.io);
    expect(exported.lines).toEqual([
      `EXPORTED docs/plan.md -> ${path.join(dir, 'plan.md')} bytes=11`,
    ]);
  });

  it('caps inline content and oversized --from files with FILE_TOO_LARGE', async () => {
    const { room } = await newRoom();

    const inline = await failure(
      run(
        [
          'write',
          '--room',
          room,
          '--agent',
          'alice',
          '--path',
          'i.txt',
          '--body',
          'x'.repeat(FILE_LIMITS.maxInlineBytes + 1),
        ],
        collect().io,
      ),
    );
    expect(inline.code).toBe('FILE_TOO_LARGE');
    expect(inline.message).toContain('--from');

    const exact = collect();
    expect(
      await run(
        [
          'write',
          '--room',
          room,
          '--agent',
          'alice',
          '--path',
          'ok.txt',
          '--body',
          'y'.repeat(FILE_LIMITS.maxInlineBytes),
        ],
        exact.io,
      ),
    ).toBe(0);

    const huge = path.join(scratch, 'huge.bin');
    await writeFs(huge, Buffer.alloc(FILE_LIMITS.maxWriteBytes + 1, 0x78));
    const from = await failure(
      run(
        ['write', '--room', room, '--agent', 'alice', '--path', 'h.bin', '--from', huge],
        collect().io,
      ),
    );
    expect(from.code).toBe('FILE_TOO_LARGE');
  });

  it('accepts --body-file PATH as an alias for --from PATH', async () => {
    const { room } = await newRoom();
    const source = path.join(scratch, 'alias-source.txt');
    await writeFs(source, 'alias\n');

    const from = collect();
    expect(
      await run(
        ['write', '--room', room, '--agent', 'alice', '--path', 'a.txt', '--from', source],
        from.io,
      ),
    ).toBe(0);

    const alias = collect();
    expect(
      await run(
        ['write', '--room', room, '--agent', 'alice', '--path', 'a.txt', '--body-file', source],
        alias.io,
      ),
    ).toBe(0);
    expect(alias.lines[0]).toContain('UNCHANGED a.txt');
    expect((await readFile(room, 'a.txt')).text).toBe('1|alias');

    const combined = [
      ['--body', 'x', '--body-file', source],
      ['--from', source, '--body-file', source],
      ['--body', 'x', '--from', source, '--body-file', source],
    ];
    for (const flags of combined) {
      const err = await failure(
        run(
          ['write', '--room', room, '--agent', 'alice', '--path', 'b.txt', ...flags],
          collect().io,
        ),
      );
      expect(err.code, flags.join(' ')).toBe('USAGE');
    }
  });

  it('rejects usage errors and rooms that are not registered', async () => {
    const { room } = await newRoom();

    const both = await failure(
      run(
        ['write', '--room', room, '--agent', 'alice', '--path', 'x', '--body', 'a', '--from', 'b'],
        collect().io,
      ),
    );
    expect(both.code).toBe('USAGE');

    const unknown = await failure(run(['list', '--room', room, '--bogus', 'x'], collect().io));
    expect(unknown.code).toBe('USAGE');

    const noSub = await failure(run([], collect().io));
    expect(noSub.code).toBe('USAGE');

    const missingRoom = await failure(run(['list', '--room', '20260101-nope'], collect().io));
    expect(missingRoom.code).toBe('ROOM_NOT_FOUND');
  });

  it('rejects symlink traversal and loops in exportFile', async () => {
    const { room } = await newRoom('export-symlink');
    await writeFile(room, 'alice', 'secret.txt', Buffer.from('hello'), {});

    const linkHome = path.join(scratch, 'to-home');
    await symlink(mootHome(), linkHome);
    const multiLevel = path.join(linkHome, 'deep', 'nested', 'out.txt');
    expect((await failure(exportFile(room, 'secret.txt', multiLevel))).code).toBe(
      'EXPORT_FORBIDDEN',
    );
    expect((await failure(exportFile(room, 'secret.txt', multiLevel, { force: true }))).code).toBe(
      'EXPORT_FORBIDDEN',
    );

    const dangling = path.join(scratch, 'dangling-room-link');
    await symlink(path.join(roomDir(room), 'dangling-target.txt'), dangling);
    expect((await failure(exportFile(room, 'secret.txt', dangling))).code).toBe('EXPORT_FORBIDDEN');
    expect((await failure(exportFile(room, 'secret.txt', dangling, { force: true }))).code).toBe(
      'EXPORT_FORBIDDEN',
    );

    const loopA = path.join(scratch, 'loop-a');
    const loopB = path.join(scratch, 'loop-b');
    await symlink(loopB, loopA);
    await symlink(loopA, loopB);
    expect((await failure(exportFile(room, 'secret.txt', loopA, { force: true }))).code).toBe(
      'EXPORT_FORBIDDEN',
    );
  });

  it('rejects dot and case-variant .git path segments in writeFile', async () => {
    const { room } = await newRoom('bad-segments');
    expect(
      (await failure(writeFile(room, 'alice', 'dir/./a.txt', Buffer.from('x'), {}))).code,
    ).toBe('BAD_PATH');
    expect(
      (await failure(writeFile(room, 'alice', '.GIT/config', Buffer.from('x'), {}))).code,
    ).toBe('BAD_PATH');
  });

  it('refreshes lease timestamps on writeFile and both mergePr paths', async () => {
    const { room: fresh } = await newRoom('lease-fresh');
    const past = new Date(Date.now() - 120_000);
    await writeFile(fresh, 'alice', 'a.txt', Buffer.from('v1'), { pr: 'first' });
    await utimes(leasePath(fresh, 'alice'), past, past);
    expect((await leaseAgeSec(fresh, 'alice')) ?? 0).toBeGreaterThanOrEqual(100);
    await mergePr(fresh, 'alice', 'first');
    expect((await leaseAgeSec(fresh, 'alice')) ?? 999).toBeLessThanOrEqual(5);

    const { room } = await newRoom('lease-write');
    await writeFile(room, 'alice', 'main.txt', Buffer.from('m1'), {});
    await utimes(leasePath(room, 'alice'), past, past);
    expect((await leaseAgeSec(room, 'alice')) ?? 0).toBeGreaterThanOrEqual(100);
    await writeFile(room, 'alice', 'main.txt', Buffer.from('m2'), {});
    expect((await leaseAgeSec(room, 'alice')) ?? 999).toBeLessThanOrEqual(5);

    await writeFile(room, 'alice', 'feature.txt', Buffer.from('f1'), { pr: 'second' });
    await utimes(leasePath(room, 'alice'), past, past);
    expect((await leaseAgeSec(room, 'alice')) ?? 0).toBeGreaterThanOrEqual(100);
    await mergePr(room, 'alice', 'second');
    expect((await leaseAgeSec(room, 'alice')) ?? 999).toBeLessThanOrEqual(5);
  });
});
