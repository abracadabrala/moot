import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MootError } from '../../src/core/errors';
import { Git } from '../../src/core/git';
import { prepareEvent, REFS, readEvents, streamTip } from '../../src/core/stream';
import type { StreamEvent } from '../../src/types';

let root: string;
let serial = 0;

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'moot-git-'));
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

function bareRepo(): Promise<Git> {
  serial += 1;
  return Git.initBare(path.join(root, `repo-${serial}.git`));
}

async function errorOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
    return null;
  } catch (err) {
    return err;
  }
}

async function treeOf(git: Git, files: Record<string, string>): Promise<string> {
  const entries: string[] = [];
  const names = Object.keys(files).sort();
  for (const name of names) {
    const sha = await git.hashObject(files[name] ?? '');
    entries.push(`100644 blob ${sha}\t${name}`);
  }
  const { code, stdout, stderr } = await git.run(['mktree'], {
    input: `${entries.join('\n')}\n`,
  });
  expect(code, stderr).toBe(0);
  return stdout.trim();
}

function commit(
  git: Git,
  tree: string,
  parents: string[],
  message: string,
  author = 'alice',
): Promise<string> {
  return git.commitTree({ tree, parents, message, author });
}

describe('Git.initBare', () => {
  it('creates a bare repository with HEAD on main and no refs', async () => {
    const git = await bareRepo();
    const head = await git.run(['symbolic-ref', 'HEAD']);
    expect(head.code).toBe(0);
    expect(head.stdout.trim()).toBe('refs/heads/main');
    expect(await git.revParse('refs/heads/main')).toBeNull();
    expect(await git.revParse('refs/moot/stream')).toBeNull();
  });
});

describe('Git.emptyTree', () => {
  it('returns the canonical empty tree and caches it', async () => {
    const git = await bareRepo();
    const tree = await git.emptyTree();
    expect(tree).toBe('4b825dc642cb6eb9a060e54bf8d69288fbee4904');
    expect(await git.emptyTree()).toBe(tree);

    const type = await git.run(['cat-file', '-t', tree]);
    expect(type.code).toBe(0);
    expect(type.stdout.trim()).toBe('tree');
  });
});

describe('commitTree and updateRef', () => {
  it('uses the agent as author and the engine as committer', async () => {
    const git = await bareRepo();
    const tree = await git.emptyTree();
    const sha = await commit(git, tree, [], 'first message');

    const raw = await git.catFile(sha);
    expect(raw).toContain('author alice <alice@moot.local>');
    expect(raw).toContain('committer moot <moot@local>');
    expect(raw).toContain('first message');
  });

  it('creates a ref from a null expectation and enforces compare-and-swap', async () => {
    const git = await bareRepo();
    const tree = await git.emptyTree();
    const first = await commit(git, tree, [], 'first');
    const second = await commit(git, tree, [first], 'second');

    await git.updateRef('refs/heads/main', first, null);
    expect(await git.revParse('refs/heads/main')).toBe(first);

    const createAgain = await errorOf(git.updateRef('refs/heads/main', second, null));
    expect(createAgain).toBeInstanceOf(MootError);
    expect((createAgain as MootError).code).toBe('CAS_CONFLICT');
    expect(await git.revParse('refs/heads/main')).toBe(first);

    const stale = await errorOf(git.updateRef('refs/heads/main', first, 'f'.repeat(40)));
    expect(stale).toBeInstanceOf(MootError);
    expect((stale as MootError).code).toBe('CAS_CONFLICT');
    expect(await git.revParse('refs/heads/main')).toBe(first);

    await git.updateRef('refs/heads/main', second, first);
    expect(await git.revParse('refs/heads/main')).toBe(second);
  });

  it('reports a non-lock failure as GIT_ERROR', async () => {
    const git = await bareRepo();
    const err = await errorOf(git.updateRef('refs/heads/main', 'not-a-sha', null));
    expect(err).toBeInstanceOf(MootError);
    expect((err as MootError).code).toBe('GIT_ERROR');
  });
});

describe('updateRefs', () => {
  it('moves several refs in one transaction', async () => {
    const git = await bareRepo();
    const tree = await git.emptyTree();
    const content = await commit(git, tree, [], 'content', 'alice');
    const event = await commit(git, tree, [], 'event', 'engine');

    await git.updateRefs([
      { ref: 'refs/heads/main', next: content, expected: null },
      { ref: 'refs/moot/stream', next: event, expected: null },
    ]);

    expect(await git.revParse('refs/heads/main')).toBe(content);
    expect(await git.revParse('refs/moot/stream')).toBe(event);
  });

  it('leaves every ref untouched when one expectation fails', async () => {
    const git = await bareRepo();
    const tree = await git.emptyTree();
    const one = await commit(git, tree, [], 'one');
    const two = await commit(git, tree, [], 'two');
    const three = await commit(git, tree, [], 'three');

    await git.updateRefs([
      { ref: 'refs/heads/left', next: one, expected: null },
      { ref: 'refs/heads/right', next: two, expected: null },
    ]);

    const err = await errorOf(
      git.updateRefs([
        { ref: 'refs/heads/left', next: three, expected: one },
        { ref: 'refs/heads/right', next: three, expected: one },
      ]),
    );

    expect(err).toBeInstanceOf(MootError);
    expect((err as MootError).code).toBe('CAS_CONFLICT');
    expect(await git.revParse('refs/heads/left')).toBe(one);
    expect(await git.revParse('refs/heads/right')).toBe(two);
  });
});

describe('hashObject and lsTree', () => {
  it('hashes content and lists the flat tree of a commit', async () => {
    const git = await bareRepo();
    const blob = await git.hashObject('hello\n');
    expect(blob).toMatch(/^[0-9a-f]{40}$/);
    expect(await git.catFile(blob)).toBe('hello\n');

    const tree = await treeOf(git, { 'a.txt': 'hello\n' });
    const head = await commit(git, tree, [], 'a tree');
    await git.updateRef('refs/heads/main', head, null);

    expect(await git.lsTree('refs/heads/main')).toEqual([
      { path: 'a.txt', mode: '100644', sha: blob, size: 6 },
    ]);
    expect(await git.revList('refs/heads/main')).toEqual([head]);
    expect(await git.revListCount('refs/heads/main')).toBe(1);
  });
});

describe('catFileBatch', () => {
  it('reads blobs and commits with exact sizes', async () => {
    const git = await bareRepo();
    const text = await git.hashObject('alpha\nbeta\n');
    const binary = Buffer.from([0x00, 0x01, 0x0a, 0xff, 0x0a]);
    const binarySha = await git.hashObject(binary);
    const tree = await treeOf(git, { 'a.txt': 'alpha\nbeta\n' });
    const head = await commit(git, tree, [], 'batch commit');

    const objects = await git.catFileBatch([text, binarySha, head]);

    expect(objects.map((object) => object.sha)).toEqual([text, binarySha, head]);
    expect(objects.map((object) => object.type)).toEqual(['blob', 'blob', 'commit']);
    expect(objects[0]?.content.toString('utf8')).toBe('alpha\nbeta\n');
    expect(objects[1]?.content.equals(binary)).toBe(true);
    expect(objects[2]?.content.toString('utf8')).toContain('batch commit');
    expect(await git.catFileBatch([])).toEqual([]);
  });

  it('raises GIT_ERROR for a missing object', async () => {
    const git = await bareRepo();
    const err = await errorOf(git.catFileBatch(['f'.repeat(40)]));
    expect(err).toBeInstanceOf(MootError);
    expect((err as MootError).code).toBe('GIT_ERROR');
  });
});

describe('notes', () => {
  it('appends twice and shows both notes in a bare repository', async () => {
    const git = await bareRepo();
    const tree = await git.emptyTree();
    const target = await commit(git, tree, [], 'target');
    const other = await commit(git, tree, [], 'other');

    expect(await git.notesShow(target)).toBeNull();

    const first = await git.notesAppend(target, '[PASS] bob: looks right', 'bob');
    expect(first).toBe(await git.revParse('refs/notes/moot-review'));

    const second = await git.notesAppend(target, '[COMMENT] bob: one nit', 'bob');
    expect(second).not.toBe(first);
    expect(await git.revParse('refs/notes/moot-review')).toBe(second);

    const note = await git.notesShow(target);
    expect(note).toContain('[PASS] bob: looks right');
    expect(note).toContain('[COMMENT] bob: one nit');
    expect(await git.notesShow(other)).toBeNull();
  });
});

describe('prepareNotes', () => {
  it('builds the notes commit without moving the ref', async () => {
    const git = await bareRepo();
    const tree = await git.emptyTree();
    const target = await commit(git, tree, [], 'target');

    const prepared = await git.prepareNotes(target, 'first note', 'bob');
    expect(prepared.update).toEqual({
      ref: 'refs/notes/moot-review',
      next: prepared.sha,
      expected: null,
    });
    expect(await git.revParse('refs/notes/moot-review')).toBeNull();
    expect(await git.notesShow(target)).toBeNull();

    await git.updateRefs([prepared.update]);
    expect(await git.revParse('refs/notes/moot-review')).toBe(prepared.sha);
    expect(await git.notesShow(target)).toContain('first note');

    const second = await git.prepareNotes(target, 'second note', 'bob');
    expect(second.update.expected).toBe(prepared.sha);
    expect(await git.revParse('refs/notes/moot-review')).toBe(prepared.sha);
  });

  it('lands a note and its stream event in one transaction', async () => {
    const git = await bareRepo();
    const tree = await git.emptyTree();
    const target = await commit(git, tree, [], 'target');
    const note = await git.prepareNotes(target, '[PASS] bob: done', 'bob');
    const event: Omit<StreamEvent, 'sha'> = {
      kind: 'note',
      id: 'note_01JEC9X2K8',
      ref: REFS.notes,
      commit: target,
      type: 'PASS',
      from: 'bob',
      to: 'all',
      reply: false,
      eta: null,
      at: '2026-12-06T00:00:00.000Z',
      summary: '[PASS] bob: done',
      issue: null,
      hop: null,
      room_sha: null,
      ws_sha: null,
      ws_dirty: false,
    };
    const preparedEvent = await prepareEvent(git, event);

    await git.updateRefs([note.update, preparedEvent.update]);

    expect(await git.revParse(REFS.notes)).toBe(note.sha);
    expect(await streamTip(git)).toBe(preparedEvent.sha);
    expect((await readEvents(git, 'ALL')).map((ev) => ev.id)).toEqual([event.id]);
    expect(await git.notesShow(target)).toContain('[PASS] bob: done');
  });

  it('fails the transaction when the notes ref moved after preparing', async () => {
    const git = await bareRepo();
    const tree = await git.emptyTree();
    const target = await commit(git, tree, [], 'target');

    const prepared = await git.prepareNotes(target, 'prepared note', 'bob');
    const landed = await git.prepareNotes(target, 'landed note', 'bob');
    await git.updateRefs([landed.update]);

    const err = await errorOf(
      git.updateRefs([
        { ref: 'refs/heads/main', next: landed.sha, expected: null },
        prepared.update,
      ]),
    );

    expect(err).toBeInstanceOf(MootError);
    expect((err as MootError).code).toBe('CAS_CONFLICT');
    expect(await git.revParse('refs/heads/main')).toBeNull();
    expect(await git.revParse(REFS.notes)).toBe(landed.sha);
    expect(await git.notesShow(target)).not.toContain('prepared note');
  });

  it('leaves no temporary refs behind', async () => {
    const git = await bareRepo();
    const tree = await git.emptyTree();
    const target = await commit(git, tree, [], 'target');

    await git.prepareNotes(target, 'note', 'bob');

    const refs = await git.run(['for-each-ref', '--format=%(refname)']);
    expect(refs.code).toBe(0);
    expect(refs.stdout).not.toContain('moot-tmp');
  });
});

describe('mergeTree', () => {
  it('returns the merged tree for a clean merge', async () => {
    const git = await bareRepo();
    const base = await commit(git, await treeOf(git, { 'f.txt': 'base\n' }), [], 'base');
    const main = await commit(git, await treeOf(git, { 'f.txt': 'main\n' }), [base], 'main');
    const clean = await commit(
      git,
      await treeOf(git, { 'f.txt': 'base\n', 'g.txt': 'added\n' }),
      [base],
      'clean',
    );

    const merged = await git.mergeTree(main, clean);
    expect(merged.ok).toBe(true);
    if (!merged.ok) throw new Error('expected a clean merge');

    expect(merged.tree).toMatch(/^[0-9a-f]{40}$/);
    const paths = (await git.lsTree(merged.tree)).map((entry) => entry.path);
    expect(paths.sort()).toEqual(['f.txt', 'g.txt']);
  });

  it('reports the conflicting paths', async () => {
    const git = await bareRepo();
    const base = await commit(git, await treeOf(git, { 'f.txt': 'base\n' }), [], 'base');
    const main = await commit(git, await treeOf(git, { 'f.txt': 'main\n' }), [base], 'main');
    const side = await commit(git, await treeOf(git, { 'f.txt': 'side\n' }), [base], 'side');

    expect(await git.mergeTree(main, side)).toEqual({ ok: false, conflicts: ['f.txt'] });
  });

  it('raises GIT_ERROR when merge-tree fails for a reason other than a conflict', async () => {
    const git = await bareRepo();
    const base = await commit(git, await treeOf(git, { 'f.txt': 'base\n' }), [], 'base');

    const err = await errorOf(git.mergeTree(base, 'f'.repeat(40)));
    expect(err).toBeInstanceOf(MootError);
    expect((err as MootError).code).toBe('GIT_ERROR');
  });
});
