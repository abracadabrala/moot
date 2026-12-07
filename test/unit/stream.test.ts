import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MootError } from '../../src/core/errors';
import { Git } from '../../src/core/git';
import { withLock } from '../../src/core/lock';
import {
  appendEvent,
  findEvent,
  prepareEvent,
  REFS,
  readEvents,
  shouldWake,
  streamTip,
} from '../../src/core/stream';
import type { StreamEvent } from '../../src/types';

let root: string;
let serial = 0;

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'moot-stream-'));
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

function bareRepo(): Promise<Git> {
  serial += 1;
  return Git.initBare(path.join(root, `stream-${serial}.git`));
}

async function errorOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
    return null;
  } catch (err) {
    return err;
  }
}

type EventData = Omit<StreamEvent, 'sha'>;

function eventData(over: Partial<EventData> = {}): EventData {
  return {
    kind: 'msg',
    id: 'msg_01JEC9X2K8',
    ref: REFS.issue('iss_01JEC9W0A1'),
    commit: 'a'.repeat(40),
    type: 'question',
    from: 'alice',
    to: 'bob',
    reply: true,
    eta: null,
    at: '2026-12-06T00:00:00.000Z',
    summary: 'a message',
    issue: 'iss_01JEC9W0A1',
    hop: 1,
    room_sha: null,
    ws_sha: null,
    ws_dirty: false,
    ...over,
  };
}

function fiveEvents(): EventData[] {
  return [
    eventData({
      kind: 'msg',
      id: 'msg_1',
      type: 'question',
      from: 'alice',
      to: 'bob',
      reply: true,
      eta: '10m',
      at: '2026-12-06T00:00:01.000Z',
      summary: 'question from alice',
      issue: 'iss_1',
      hop: 1,
      room_sha: '1'.repeat(40),
      ws_sha: '2'.repeat(40),
      commit: '3'.repeat(40),
      ref: REFS.issue('iss_1'),
    }),
    eventData({
      kind: 'control',
      id: 'ctl_1',
      type: 'PROPOSE_DONE',
      from: 'engine',
      to: 'all',
      reply: true,
      eta: null,
      at: '2026-12-06T00:00:02.000Z',
      summary: 'PROPOSE_DONE round 1',
      issue: null,
      hop: null,
      room_sha: '1'.repeat(40),
      ws_sha: null,
      commit: '4'.repeat(40),
      ref: REFS.control,
    }),
    eventData({
      kind: 'note',
      id: 'note_1',
      type: 'PASS',
      from: 'bob',
      to: 'alice',
      reply: false,
      eta: null,
      at: '2026-12-06T00:00:03.000Z',
      summary: 'review note',
      issue: null,
      hop: null,
      room_sha: null,
      ws_sha: null,
      commit: '5'.repeat(40),
      ref: REFS.notes,
    }),
    eventData({
      kind: 'file',
      id: 'msg_2',
      type: 'file',
      from: 'alice',
      to: 'all',
      reply: false,
      eta: null,
      at: '2026-12-06T00:00:04.000Z',
      summary: 'wrote plan.md',
      issue: null,
      hop: null,
      room_sha: null,
      ws_sha: null,
      commit: '6'.repeat(40),
      ref: REFS.main,
    }),
    eventData({
      kind: 'member',
      id: 'ctl_2',
      type: 'MEMBER_JOIN',
      from: 'bob',
      to: 'all',
      reply: false,
      eta: null,
      at: '2026-12-06T00:00:05.000Z',
      summary: 'bob joined',
      issue: null,
      hop: null,
      room_sha: null,
      ws_sha: null,
      commit: '7'.repeat(40),
      ref: REFS.control,
    }),
  ];
}

async function appendAll(git: Git, events: EventData[], lockPath: string): Promise<string[]> {
  const shas: string[] = [];
  await withLock(lockPath, async () => {
    for (const event of events) {
      shas.push(await appendEvent(git, event));
    }
  });
  return shas;
}

describe('REFS', () => {
  it('names every ref the stream and content writes use', () => {
    expect(REFS.main).toBe('refs/heads/main');
    expect(REFS.control).toBe('refs/moot/control');
    expect(REFS.stream).toBe('refs/moot/stream');
    expect(REFS.notes).toBe('refs/notes/moot-review');
    expect(REFS.issue('iss_1')).toBe('refs/moot/issues/iss_1');
    expect(REFS.pr('alice', 'plan')).toBe('refs/heads/pr/alice-plan');
  });
});

describe('appendEvent and readEvents', () => {
  it('appends five events under the lock and reads them back', async () => {
    const git = await bareRepo();
    const events = fiveEvents();
    const shas = await appendAll(git, events, path.join(root, 'five.lock'));

    expect(new Set(shas).size).toBe(5);
    expect(await streamTip(git)).toBe(shas[4]);

    const all = await readEvents(git, 'ALL');
    expect(all.map((event) => event.sha)).toEqual(shas);
    for (let i = 0; i < events.length; i += 1) {
      expect(all[i]).toEqual({ ...events[i], sha: shas[i] });
    }

    expect(await readEvents(git, null)).toEqual([]);
    expect((await readEvents(git, shas[0])).map((event) => event.id)).toEqual(
      events.slice(1).map((event) => event.id),
    );
    expect((await readEvents(git, shas[1].slice(0, 7))).map((event) => event.id)).toEqual(
      events.slice(2).map((event) => event.id),
    );
    expect(await readEvents(git, shas[4])).toEqual([]);

    expect(await git.revList(REFS.stream)).toEqual([...shas].reverse());
    expect(await git.catFile(shas[0])).not.toContain('\nparent ');
  });

  it('round-trips ws_dirty through the Moot-Workspace-Dirty trailer', async () => {
    const git = await bareRepo();
    const dirty = eventData({
      kind: 'control',
      id: 'ctl_dirty',
      ref: REFS.control,
      type: 'PROPOSE_DONE',
      ws_sha: 'b'.repeat(40),
      ws_dirty: true,
    });
    const clean = eventData({ id: 'msg_clean' });
    const shas = await appendAll(git, [dirty, clean], path.join(root, 'dirty.lock'));

    const all = await readEvents(git, 'ALL');
    expect(all[0]?.ws_dirty).toBe(true);
    expect(all[1]?.ws_dirty).toBe(false);
    expect(await git.catFile(shas[0])).toContain('Moot-Workspace-Dirty: true');
    expect(await git.catFile(shas[1])).not.toContain('Moot-Workspace-Dirty');
  });

  it('rejects a cursor that is not a stream commit', async () => {
    const git = await bareRepo();
    const events = fiveEvents().slice(0, 2);
    const shas = await appendAll(git, events, path.join(root, 'cursor.lock'));
    const content = await git.commitTree({
      tree: await git.emptyTree(),
      parents: [],
      message: 'a content commit outside the stream',
      author: 'alice',
    });

    expect((await readEvents(git, shas[0])).map((event) => event.id)).toEqual([events[1].id]);

    for (const cursor of [content, 'f'.repeat(40), 'abc', '']) {
      const err = await errorOf(readEvents(git, cursor));
      expect(err, cursor).toBeInstanceOf(MootError);
      expect((err as MootError).code, cursor).toBe('BAD_CURSOR');
    }
  });

  it('returns exactly the events appended after a since cursor', async () => {
    const git = await bareRepo();
    const first = fiveEvents().slice(0, 3);
    const shas = await appendAll(git, first, path.join(root, 'since-a.lock'));

    expect((await readEvents(git, shas[1])).map((event) => event.sha)).toEqual(shas.slice(2));
    // A cursor that is still the tip is the cheap watcher path.
    expect(await readEvents(git, shas[2])).toEqual([]);

    const newer = await appendAll(git, fiveEvents().slice(3), path.join(root, 'since-b.lock'));
    expect((await readEvents(git, shas[2])).map((event) => event.sha)).toEqual(newer);
    expect((await readEvents(git, shas[2].toUpperCase())).map((event) => event.sha)).toEqual(newer);
    expect((await readEvents(git, shas[0].slice(0, 7))).map((event) => event.sha)).toEqual([
      ...shas.slice(1),
      ...newer,
    ]);
  });

  it('rejects a cursor the stream never pointed at, even with a parent', async () => {
    const git = await bareRepo();
    const shas = await appendAll(git, fiveEvents().slice(0, 2), path.join(root, 'offstream.lock'));
    const empty = await git.emptyTree();
    const offstream = await git.commitTree({
      tree: empty,
      parents: [],
      message: 'unrelated commit',
      author: 'alice',
    });
    const descendant = await git.commitTree({
      tree: empty,
      parents: [shas[1]],
      message: 'child of the tip, not the stream',
      author: 'alice',
    });

    for (const cursor of [offstream, descendant]) {
      const err = await errorOf(readEvents(git, cursor));
      expect(err, cursor).toBeInstanceOf(MootError);
      expect((err as MootError).code, cursor).toBe('BAD_CURSOR');
    }
    expect((await readEvents(git, shas[0])).map((event) => event.sha)).toEqual([shas[1]]);
  });

  it('returns nothing when the stream ref does not exist', async () => {
    const git = await bareRepo();
    expect(await streamTip(git)).toBeNull();
    expect(await readEvents(git, 'ALL')).toEqual([]);
    expect(await readEvents(git, 'none')).toEqual([]);
    expect(await findEvent(git, 'msg_1')).toBeNull();
  });

  it('treats none as the whole chain, exactly like ALL', async () => {
    const git = await bareRepo();
    const events = fiveEvents();
    const shas = await appendAll(git, events, path.join(root, 'none.lock'));

    expect((await readEvents(git, 'none')).map((event) => event.sha)).toEqual(shas);
    expect(await readEvents(git, 'none')).toEqual(await readEvents(git, 'ALL'));
  });

  it('finds an event by id', async () => {
    const git = await bareRepo();
    const events = fiveEvents();
    const shas = await appendAll(git, events, path.join(root, 'find.lock'));

    expect(await findEvent(git, events[2].id)).toEqual({ ...events[2], sha: shas[2] });
    expect(await findEvent(git, 'msg_missing')).toBeNull();
  });
});

describe('prepareEvent', () => {
  it('stores a single-line summary of at most 160 characters', async () => {
    const git = await bareRepo();
    const events = [
      eventData({ id: 'msg_multiline', summary: 'first line\nsecond line\r\nthird' }),
      eventData({ id: 'msg_long', summary: 'a'.repeat(200) }),
      eventData({ id: 'msg_astral', summary: '\u{1f600}'.repeat(200) }),
    ];
    const shas = await appendAll(git, events, path.join(root, 'summary.lock'));
    const all = await readEvents(git, 'ALL');

    expect(all.map((event) => event.sha)).toEqual(shas);
    expect(all[0]?.summary).toBe('first line');
    expect(all[1]?.summary).toBe('a'.repeat(160));
    expect(all[2]?.summary).toBe('\u{1f600}'.repeat(160));
  });

  it('lands the content ref and the stream index in one transaction', async () => {
    const git = await bareRepo();
    const tree = await git.emptyTree();
    const content = await git.commitTree({
      tree,
      parents: [],
      message: 'content',
      author: 'alice',
    });
    const event = eventData({
      id: 'msg_tx',
      commit: content,
      ref: REFS.issue('iss_tx'),
      summary: 'transactional write',
    });

    const prepared = await prepareEvent(git, event);
    expect(prepared.update).toEqual({
      ref: REFS.stream,
      next: prepared.sha,
      expected: null,
    });
    expect(await streamTip(git)).toBeNull();

    const raw = await git.catFile(prepared.sha);
    expect(raw).toContain('transactional write');
    expect(raw).toContain('Moot-Event: msg');

    await git.updateRefs([
      { ref: REFS.issue('iss_tx'), next: content, expected: null },
      prepared.update,
    ]);

    expect(await git.revParse(REFS.issue('iss_tx'))).toBe(content);
    expect(await streamTip(git)).toBe(prepared.sha);
    expect(await readEvents(git, 'ALL')).toEqual([{ ...event, sha: prepared.sha }]);

    const secondContent = await git.commitTree({
      tree,
      parents: [content],
      message: 'second content',
      author: 'alice',
    });
    const second = await prepareEvent(
      git,
      eventData({
        id: 'msg_tx2',
        commit: secondContent,
        ref: REFS.issue('iss_tx'),
        summary: 'second write',
      }),
    );

    const failure = await errorOf(
      git.updateRefs([
        { ref: REFS.issue('iss_tx'), next: secondContent, expected: null },
        second.update,
      ]),
    );
    expect(failure).toBeInstanceOf(MootError);
    expect((failure as MootError).code).toBe('CAS_CONFLICT');
    expect(await streamTip(git)).toBe(prepared.sha);
    expect(await git.revParse(REFS.issue('iss_tx'))).toBe(content);
    expect(await readEvents(git, 'ALL')).toEqual([{ ...event, sha: prepared.sha }]);
  });
});

describe('shouldWake', () => {
  const me = 'alice';

  function wakeEvent(over: Partial<EventData>): StreamEvent {
    return { ...eventData(over), sha: 'e'.repeat(40) };
  }

  it('wakes on every control event except passes, acks and joins', () => {
    const waking = [
      'PROPOSE_DONE',
      'VERIFY_REJECT',
      'CLOSING',
      'SEALED',
      'ABORT',
      'ROUND_INVALIDATED',
    ];
    for (const type of waking) {
      expect(
        shouldWake(wakeEvent({ kind: 'control', type, from: 'engine', to: 'all' }), me),
        type,
      ).toBe(true);
    }

    const silent = ['VERIFY_PASS', 'ACK_STOP', 'MEMBER_JOIN', 'UNKNOWN'];
    for (const type of silent) {
      expect(
        shouldWake(wakeEvent({ kind: 'control', type, from: 'engine', to: 'all' }), me),
        type,
      ).toBe(false);
    }
  });

  it('wakes the kicked agent only', () => {
    const kick = wakeEvent({ kind: 'control', type: 'MEMBER_KICK', from: 'human', reply: true });
    expect(shouldWake({ ...kick, to: me }, me)).toBe(true);
    expect(shouldWake({ ...kick, to: 'bob' }, me)).toBe(false);
  });

  it('wakes on messages addressed to me or all that need an answer', () => {
    const msg = (over: Partial<EventData>) =>
      wakeEvent({ kind: 'msg', from: 'bob', type: 'question', reply: true, ...over });

    expect(shouldWake(msg({ to: me }), me)).toBe(true);
    expect(shouldWake(msg({ to: 'all' }), me)).toBe(true);
    expect(shouldWake(msg({ to: 'carol' }), me)).toBe(false);
    expect(shouldWake(msg({ to: me, reply: false }), me)).toBe(false);
    expect(shouldWake(msg({ to: me, type: 'ack', reply: true }), me)).toBe(false);
    expect(shouldWake(msg({ to: me, type: 'blocked', reply: false }), me)).toBe(true);
    expect(shouldWake(msg({ to: 'all', type: 'blocked', reply: false }), me)).toBe(true);
    expect(shouldWake(msg({ to: 'carol', type: 'blocked', reply: false }), me)).toBe(false);
  });

  it('wakes on notes only when addressed and requiring a reply', () => {
    const note = (over: Partial<EventData>) =>
      wakeEvent({ kind: 'note', from: 'bob', to: me, reply: true, ...over });

    expect(shouldWake(note({}), me)).toBe(true);
    expect(shouldWake(note({ to: 'all' }), me)).toBe(true);
    expect(shouldWake(note({ to: 'carol' }), me)).toBe(false);
    expect(shouldWake(note({ reply: false }), me)).toBe(false);
  });

  it('never wakes on file or member events', () => {
    expect(shouldWake(wakeEvent({ kind: 'file', from: 'bob', to: 'all' }), me)).toBe(false);
    expect(shouldWake(wakeEvent({ kind: 'file', from: 'bob', to: me }), me)).toBe(false);
    expect(
      shouldWake(wakeEvent({ kind: 'member', type: 'MEMBER_JOIN', from: 'bob', to: me }), me),
    ).toBe(false);
  });

  it('does not wake on my own messages or notes', () => {
    expect(
      shouldWake(
        wakeEvent({ kind: 'msg', from: me, to: 'all', type: 'question', reply: true }),
        me,
      ),
    ).toBe(false);
    expect(
      shouldWake(
        wakeEvent({ kind: 'msg', from: me, to: 'all', type: 'blocked', reply: false }),
        me,
      ),
    ).toBe(false);
    expect(shouldWake(wakeEvent({ kind: 'note', from: me, to: 'bob', reply: true }), me)).toBe(
      false,
    );
  });
});
