import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { run as postRun } from '../../src/commands/post';
import { run as reviewRun } from '../../src/commands/review';
import { run as showRun } from '../../src/commands/show';
import { MootError } from '../../src/core/errors';
import { Git } from '../../src/core/git';
import { nowIso } from '../../src/core/ids';
import { withRoomLock } from '../../src/core/lock';
import {
  markSeen,
  postMessage,
  readSeen,
  reviewCommit,
  showMessage,
} from '../../src/core/messages';
import { roomGitDir, seenPath } from '../../src/core/paths';
import { registryAdd } from '../../src/core/registry';
import { addMember, createRoom, loadMeta, saveMeta } from '../../src/core/room';
import { signal } from '../../src/core/state';
import { appendEvent, REFS, readEvents } from '../../src/core/stream';
import { parseCommit } from '../../src/core/trailers';
import type { Io, RoomMeta, StreamEvent } from '../../src/types';
import { useTempHome } from '../helpers';

useTempHome();

let serial = 0;

async function makeRoom(agent = 'alice'): Promise<RoomMeta> {
  serial += 1;
  return createRoom({
    name: `room ${serial}`,
    topic: 'a topic',
    spec: 'a spec',
    workspace: null,
    agent,
    role: 'architect',
    observer: false,
    archive: false,
  });
}

async function addMemberTo(room: string, agent: string, observer = false): Promise<void> {
  await withRoomLock(room, async () => {
    const meta = await loadMeta(room);
    addMember(meta, agent, observer ? 'observer' : 'worker', observer);
    await saveMeta(meta);
  });
}

async function register(room: RoomMeta): Promise<void> {
  await registryAdd({
    id: room.id,
    name: room.name,
    topic: room.topic,
    workspace: room.workspace,
    status: room.status,
    created_at: room.created_at,
    updated_at: room.updated_at,
  });
}

function gitOf(room: string): Git {
  return new Git(roomGitDir(room));
}

async function errorOf(promise: Promise<unknown>): Promise<MootError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(MootError);
    return err as MootError;
  }
  throw new Error('expected a MootError');
}

function captureIo(): { io: Io; lines: string[] } {
  const lines: string[] = [];
  return { io: { out: (line: string) => lines.push(line) }, lines };
}

async function expectAgreement(room: string, event: StreamEvent): Promise<void> {
  const git = gitOf(room);
  expect(await git.revParse(event.ref)).toBe(event.commit);
  const events = await readEvents(git, 'ALL');
  expect(events[events.length - 1]?.sha).toBe(event.sha);
  expect(events.some((candidate) => candidate.sha === event.sha)).toBe(true);
}

function seedEvent(over: Partial<Omit<StreamEvent, 'sha'>> = {}): Omit<StreamEvent, 'sha'> {
  return {
    kind: 'msg',
    id: 'msg_seed',
    ref: REFS.issue('iss_seed'),
    commit: 'a'.repeat(40),
    type: 'info',
    from: 'alice',
    to: 'all',
    reply: false,
    eta: null,
    at: nowIso(),
    summary: 'seed',
    issue: null,
    hop: null,
    room_sha: null,
    ws_sha: null,
    ws_dirty: false,
    ...over,
  };
}

describe('postMessage', () => {
  it('numbers hops 1, 2, 3 in one issue and keeps the chain linear', async () => {
    const room = await makeRoom();
    await addMemberTo(room.id, 'bob');

    const first = await postMessage({
      room: room.id,
      agent: 'alice',
      to: 'all',
      type: 'info',
      body: 'first',
    });
    await expectAgreement(room.id, first.event);
    const second = await postMessage({
      room: room.id,
      agent: 'alice',
      to: 'bob',
      type: 'question',
      body: 'second',
      issue: first.issue,
    });
    await expectAgreement(room.id, second.event);
    const third = await postMessage({
      room: room.id,
      agent: 'bob',
      to: 'alice',
      type: 'answer',
      body: 'third',
      issue: first.issue,
    });
    await expectAgreement(room.id, third.event);

    expect([first.hop, second.hop, third.hop]).toEqual([1, 2, 3]);
    expect(first.issue).toMatch(/^iss_/);
    expect(second.issue).toBe(first.issue);
    expect(third.issue).toBe(first.issue);
    expect(first.event.ref).toBe(REFS.issue(first.issue));

    const git = gitOf(room.id);
    expect(await git.revList(REFS.issue(first.issue))).toEqual([third.sha, second.sha, first.sha]);
    expect(await git.catFile(first.sha)).not.toMatch(/^parent /m);
    expect(await git.catFile(second.sha)).toContain(`parent ${first.sha}`);
    expect(await git.catFile(third.sha)).toContain(`parent ${second.sha}`);

    const events = await readEvents(git, 'ALL');
    expect(events.map((event) => event.id)).toEqual([first.id, second.id, third.id]);
    expect(events.map((event) => event.hop)).toEqual([1, 2, 3]);
  });

  it('writes the message trailers onto the content commit', async () => {
    const room = await makeRoom();
    const result = await postMessage({
      room: room.id,
      agent: 'alice',
      to: 'all',
      type: 'request',
      body: 'please review',
      eta: '10m',
      wsTarget: '/tmp/a workspace',
      wsBranch: 'feature/x',
      wsSha: 'a'.repeat(40),
    });

    const raw = await gitOf(room.id).catFile(result.sha);
    const message = raw.slice(raw.indexOf('\n\n') + 2);
    const parsed = parseCommit(message);

    expect(parsed.body).toBe('please review');
    expect(parsed.trailers['Moot-Id']).toBe(result.id);
    expect(parsed.trailers['Moot-Type']).toBe('request');
    expect(parsed.trailers['Moot-From']).toBe('alice');
    expect(parsed.trailers['Moot-To']).toBe('all');
    expect(parsed.trailers['Moot-Requires-Reply']).toBe('true');
    expect(parsed.trailers['Moot-ETA']).toBe('10m');
    expect(parsed.trailers['Moot-Hop']).toBe('1');
    expect(parsed.trailers['Moot-Max-Hops']).toBe('8');
    expect(parsed.trailers['Moot-Issue']).toBe(result.issue);
    expect(parsed.trailers['Moot-Room-SHA']).toBe('none');
    expect(parsed.trailers['Moot-Workspace-Target']).toBe('/tmp/a workspace');
    expect(parsed.trailers['Moot-Workspace-Branch']).toBe('feature/x');
    expect(parsed.trailers['Moot-Workspace-SHA']).toBe('a'.repeat(40));
    expect(parsed.trailers['Moot-At']).toBe(result.event.at);
    expect(result.event.room_sha).toBeNull();
    expect(result.event.ws_sha).toBe('a'.repeat(40));
  });

  it('starts a second issue at hop 1', async () => {
    const room = await makeRoom();
    const first = await postMessage({
      room: room.id,
      agent: 'alice',
      to: 'all',
      type: 'info',
      body: 'one',
    });
    const second = await postMessage({
      room: room.id,
      agent: 'alice',
      to: 'all',
      type: 'info',
      body: 'two',
      issue: first.issue,
    });
    const other = await postMessage({
      room: room.id,
      agent: 'alice',
      to: 'all',
      type: 'info',
      body: 'another thread',
    });

    expect(second.hop).toBe(2);
    expect(other.issue).not.toBe(first.issue);
    expect(other.hop).toBe(1);
    expect(await gitOf(room.id).revList(REFS.issue(other.issue))).toEqual([other.sha]);
  });

  it('rejects the message after max_hops messages in one issue', async () => {
    const room = await makeRoom();
    await withRoomLock(room.id, async () => {
      const meta = await loadMeta(room.id);
      meta.max_hops = 2;
      await saveMeta(meta);
    });

    await postMessage({
      room: room.id,
      agent: 'alice',
      to: 'all',
      type: 'info',
      body: 'one',
      issue: 'iss_limit',
    });
    await postMessage({
      room: room.id,
      agent: 'alice',
      to: 'all',
      type: 'info',
      body: 'two',
      issue: 'iss_limit',
    });

    const error = await errorOf(
      postMessage({
        room: room.id,
        agent: 'alice',
        to: 'all',
        type: 'info',
        body: 'three',
        issue: 'iss_limit',
      }),
    );
    expect(error.code).toBe('HOP_LIMIT');
    expect(error.message).toBe('ESCALATE_TO_HUMAN: issue hop limit reached');
    expect(await gitOf(room.id).revList(REFS.issue('iss_limit'))).toHaveLength(2);
  });

  it('rejects an unknown recipient, a non-member, and an observer', async () => {
    const room = await makeRoom();
    await addMemberTo(room.id, 'carol', true);

    const unknown = await errorOf(
      postMessage({ room: room.id, agent: 'alice', to: 'nobody', type: 'info', body: 'hi' }),
    );
    expect(unknown.code).toBe('UNKNOWN_TARGET');

    const outsider = await errorOf(
      postMessage({ room: room.id, agent: 'mallory', to: 'all', type: 'info', body: 'hi' }),
    );
    expect(outsider.code).toBe('NOT_MEMBER');

    const observer = await errorOf(
      postMessage({ room: room.id, agent: 'carol', to: 'all', type: 'info', body: 'hi' }),
    );
    expect(observer.code).toBe('OBSERVER_READONLY');
  });

  it('rejects a kicked member', async () => {
    const room = await makeRoom();
    await addMemberTo(room.id, 'bob');
    await withRoomLock(room.id, async () => {
      const meta = await loadMeta(room.id);
      const member = meta.members.bob;
      expect(member).toBeDefined();
      if (member !== undefined) member.kicked = true;
      await saveMeta(meta);
    });

    const error = await errorOf(
      postMessage({ room: room.id, agent: 'bob', to: 'all', type: 'info', body: 'hi' }),
    );
    expect(error.code).toBe('KICKED');
  });

  it('returns the existing event for a duplicate --id and writes nothing', async () => {
    const room = await makeRoom();
    const first = await postMessage({
      room: room.id,
      agent: 'alice',
      to: 'all',
      type: 'info',
      body: 'only once',
      issue: 'iss_dup',
      id: 'msg_retry01',
    });
    const again = await postMessage({
      room: room.id,
      agent: 'alice',
      to: 'all',
      type: 'info',
      body: 'only once',
      issue: 'iss_dup',
      id: 'msg_retry01',
    });

    expect(again.duplicate).toBe(true);
    expect(again.id).toBe(first.id);
    expect(again.sha).toBe(first.sha);
    expect(again.event.sha).toBe(first.event.sha);
    expect(await gitOf(room.id).revList(REFS.issue('iss_dup'))).toHaveLength(1);
    expect(await readEvents(gitOf(room.id), 'ALL')).toHaveLength(1);
  });

  it('enforces the body size bounds', async () => {
    const room = await makeRoom();
    const empty = await errorOf(
      postMessage({ room: room.id, agent: 'alice', to: 'all', type: 'info', body: '' }),
    );
    expect(empty.code).toBe('BODY_TOO_LARGE');

    const tooBig = await errorOf(
      postMessage({
        room: room.id,
        agent: 'alice',
        to: 'all',
        type: 'info',
        body: 'x'.repeat(16_001),
      }),
    );
    expect(tooBig.code).toBe('BODY_TOO_LARGE');

    const atLimit = await postMessage({
      room: room.id,
      agent: 'alice',
      to: 'all',
      type: 'info',
      body: 'x'.repeat(16_000),
    });
    expect(atLimit.hop).toBe(1);
  });

  it('stops eight consecutive reply-required messages between one pair', async () => {
    const room = await makeRoom();
    await addMemberTo(room.id, 'bob');

    for (let i = 0; i < 8; i++) {
      const from = i % 2 === 0 ? 'alice' : 'bob';
      await postMessage({
        room: room.id,
        agent: from,
        to: from === 'alice' ? 'bob' : 'alice',
        type: 'question',
        body: `round ${i}`,
        issue: `iss_pp${i}`,
      });
    }

    const error = await errorOf(
      postMessage({
        room: room.id,
        agent: 'alice',
        to: 'bob',
        type: 'question',
        body: 'one too many',
        issue: 'iss_pp8',
      }),
    );
    expect(error.code).toBe('PINGPONG_LIMIT');
    expect(error.message).toContain('ESCALATE_TO_HUMAN');

    // A message that requires no reply breaks the run.
    await postMessage({
      room: room.id,
      agent: 'alice',
      to: 'bob',
      type: 'info',
      body: 'reset',
      issue: 'iss_pp_reset',
    });
    const fresh = await postMessage({
      room: room.id,
      agent: 'alice',
      to: 'bob',
      type: 'question',
      body: 'fresh start',
      issue: 'iss_pp_fresh',
    });
    expect(fresh.hop).toBe(1);
  });

  it('resets the ping-pong fuse on a file event', async () => {
    const room = await makeRoom();
    await addMemberTo(room.id, 'bob');

    for (let i = 0; i < 8; i++) {
      const from = i % 2 === 0 ? 'alice' : 'bob';
      await postMessage({
        room: room.id,
        agent: from,
        to: from === 'alice' ? 'bob' : 'alice',
        type: 'request',
        body: `request ${i}`,
        issue: `iss_fp${i}`,
      });
    }

    const git = gitOf(room.id);
    await withRoomLock(room.id, async () => {
      await appendEvent(git, seedEvent({ kind: 'file', id: 'msg_file1', summary: 'wrote plan' }));
    });

    const allowed = await postMessage({
      room: room.id,
      agent: 'alice',
      to: 'bob',
      type: 'request',
      body: 'after the file',
      issue: 'iss_after_file',
    });
    expect(allowed.hop).toBe(1);
  });

  it('refuses a room with 200 messages', async () => {
    const room = await makeRoom();
    const git = gitOf(room.id);
    await withRoomLock(room.id, async () => {
      for (let i = 0; i < 199; i++) {
        await appendEvent(
          git,
          seedEvent({ id: `msg_seed${i}`, summary: `seed ${i}`, at: nowIso() }),
        );
      }
    });

    const last = await postMessage({
      room: room.id,
      agent: 'alice',
      to: 'all',
      type: 'info',
      body: 'the two hundredth message',
      issue: 'iss_cap',
    });
    expect(last.hop).toBe(1);
    expect(await readEvents(git, 'ALL')).toHaveLength(200);

    const error = await errorOf(
      postMessage({
        room: room.id,
        agent: 'alice',
        to: 'all',
        type: 'info',
        body: 'the two hundred and first message',
        issue: 'iss_cap',
      }),
    );
    expect(error.code).toBe('MESSAGE_LIMIT');
    expect(await readEvents(git, 'ALL')).toHaveLength(200);
    expect(await gitOf(room.id).revList(REFS.issue('iss_cap'))).toHaveLength(1);
  });
});

describe('showMessage', () => {
  it('returns one message by id and a whole issue oldest first', async () => {
    const room = await makeRoom();
    await addMemberTo(room.id, 'bob');

    const first = await postMessage({
      room: room.id,
      agent: 'alice',
      to: 'bob',
      type: 'question',
      body: 'first line\n\nsecond paragraph',
    });
    const second = await postMessage({
      room: room.id,
      agent: 'bob',
      to: 'alice',
      type: 'answer',
      body: 'reply body',
      issue: first.issue,
    });
    await postMessage({
      room: room.id,
      agent: 'alice',
      to: 'all',
      type: 'info',
      body: 'another issue',
    });

    const single = await showMessage(room.id, first.id);
    expect(single).toHaveLength(1);
    expect(single[0]?.ev.id).toBe(first.id);
    expect(single[0]?.body).toBe('first line\n\nsecond paragraph');

    const thread = await showMessage(room.id, first.issue);
    expect(thread.map((entry) => entry.ev.id)).toEqual([first.id, second.id]);
    expect(thread.map((entry) => entry.body)).toEqual([
      'first line\n\nsecond paragraph',
      'reply body',
    ]);

    const unknownMessage = await errorOf(showMessage(room.id, 'msg_missing'));
    expect(unknownMessage.code).toBe('UNKNOWN_TARGET');
    expect(unknownMessage.message).toBe(
      'unknown message: msg_missing (moot show takes msg_ID or iss_ID; control and file events appear in moot watch and moot inspect)',
    );
    const unknownIssue = await errorOf(showMessage(room.id, 'iss_missing'));
    expect(unknownIssue.code).toBe('UNKNOWN_TARGET');
  });
});

describe('reviewCommit', () => {
  it('appends a note and one note event in the same transaction', async () => {
    const room = await makeRoom();
    await addMemberTo(room.id, 'bob');
    const delivered = await postMessage({
      room: room.id,
      agent: 'alice',
      to: 'bob',
      type: 'info',
      body: 'deliverable',
    });

    const git = gitOf(room.id);
    const reviewed = await reviewCommit({
      room: room.id,
      agent: 'bob',
      sha: delivered.sha.slice(0, 7),
      verdict: 'COMMENT',
      body: 'needs tests',
    });

    expect(reviewed.target).toBe(delivered.sha);
    expect(reviewed.event.kind).toBe('note');
    expect(reviewed.event.ref).toBe(REFS.notes);
    expect(reviewed.event.commit).toBe(reviewed.sha);
    expect(reviewed.event.from).toBe('bob');
    expect(reviewed.event.to).toBe('alice');
    expect(reviewed.event.reply).toBe(true);
    expect(reviewed.event.type).toBe('COMMENT');
    expect(await git.revParse(REFS.notes)).toBe(reviewed.sha);
    expect(await git.notesShow(delivered.sha)).toContain('[COMMENT] bob: needs tests');

    const events = await readEvents(git, 'ALL');
    expect(events[events.length - 1]?.id).toBe(reviewed.id);
    expect(events[events.length - 1]?.sha).toBe(reviewed.event.sha);

    const passed = await reviewCommit({
      room: room.id,
      agent: 'bob',
      sha: delivered.sha,
      verdict: 'PASS',
      body: 'looks right',
    });
    expect(passed.event.reply).toBe(false);
    expect(passed.event.to).toBe('alice');
    expect(await git.notesShow(delivered.sha)).toContain('[PASS] bob: looks right');
  });

  it('rejects a target that is not a commit in the room', async () => {
    const room = await makeRoom();
    await addMemberTo(room.id, 'bob');

    for (const sha of ['abc', 'deadbeefdeadbeef', 'f'.repeat(40)]) {
      const error = await errorOf(
        reviewCommit({ room: room.id, agent: 'bob', sha, verdict: 'PASS', body: 'ok' }),
      );
      expect(error.code, sha).toBe('UNKNOWN_SHA');
    }
    expect(await gitOf(room.id).revParse(REFS.notes)).toBeNull();
    expect(await readEvents(gitOf(room.id), 'ALL')).toEqual([]);
  });
});

describe('seen set', () => {
  it('stores ids per agent as newline-delimited text', async () => {
    const room = await makeRoom();

    expect(await readSeen(room.id, 'alice')).toEqual(new Set());
    await markSeen(room.id, 'alice', ['msg_a', 'msg_b']);
    await markSeen(room.id, 'alice', ['msg_b', 'msg_c']);

    const seen = await readSeen(room.id, 'alice');
    expect([...seen]).toEqual(['msg_a', 'msg_b', 'msg_c']);
    const raw = await readFile(seenPath(room.id, 'alice'), 'utf8');
    expect(raw.trimEnd().split('\n')).toEqual(['msg_a', 'msg_b', 'msg_c']);
    expect(await readSeen(room.id, 'bob')).toEqual(new Set());
  });
});

describe('post command', () => {
  it('prints POSTED and DUPLICATE lines', async () => {
    const room = await makeRoom();
    await register(room);

    const first = captureIo();
    const code = await postRun(
      [
        '--room',
        room.id,
        '--agent',
        'alice',
        '--to',
        'all',
        '--type',
        'info',
        '--body',
        'hello from the cli',
      ],
      first.io,
    );
    expect(code).toBe(0);
    expect(first.lines).toHaveLength(2);

    const line = first.lines[0] ?? '';
    const match =
      /^POSTED (msg_\S+) issue=(iss_\S+) hop=1\/8 to=all sha=([0-9a-f]{7}) cursor=([0-9a-f]{7})$/.exec(
        line,
      );
    expect(match, line).not.toBeNull();
    if (match === null) throw new Error('unreachable');
    const [, id, issue, sha, cursor] = match;
    expect(first.lines[1]).toBe(
      `NEXT: wait for a reply: moot watch --room ${room.id} --agent alice --since ${cursor} --timeout 180`,
    );

    const git = gitOf(room.id);
    const events = await readEvents(git, 'ALL');
    expect(events).toHaveLength(1);
    expect(events[0]?.id).toBe(id);
    expect(events[0]?.commit.slice(0, 7)).toBe(sha);
    expect(events[0]?.sha.slice(0, 7)).toBe(cursor);
    expect(await git.revParse(REFS.issue(issue))).toBe(events[0]?.commit);

    const again = captureIo();
    const duplicateCode = await postRun(
      [
        '--room',
        room.id,
        '--agent',
        'alice',
        '--to',
        'all',
        '--type',
        'info',
        '--issue',
        issue,
        '--id',
        id,
        '--body',
        'hello from the cli',
      ],
      again.io,
    );
    expect(duplicateCode).toBe(0);
    expect(again.lines).toEqual([
      `DUPLICATE ${id} sha=${sha} cursor=${events[0]?.sha.slice(0, 7)}`,
      `NEXT: wait for a reply: moot watch --room ${room.id} --agent alice --since ${events[0]?.sha.slice(0, 7)} --timeout 180`,
    ]);
    expect(await readEvents(git, 'ALL')).toHaveLength(1);
  });

  it('prints the signal block for a control type', async () => {
    const room = await makeRoom();
    await addMemberTo(room.id, 'bob');
    await register(room);

    const propose = captureIo();
    await postRun(
      ['--room', room.id, '--agent', 'alice', '--type', 'PROPOSE_DONE', '--body', 'done'],
      propose.io,
    );
    const proposeCursor = (await readEvents(gitOf(room.id), 'ALL')).at(-1)?.sha.slice(0, 7);
    expect(propose.lines).toEqual([
      `SIGNAL PROPOSE_DONE round=1 room_sha=none ws_sha=none status=VERIFYING cursor=${proposeCursor}`,
      'NEED_VERIFY bob',
      `NEXT: moot signal --room ${room.id} --agent bob --type VERIFY_PASS --room-sha none --summary "<evidence>"`,
    ]);

    await signal({
      room: room.id,
      agent: 'bob',
      type: 'VERIFY_PASS',
      roomSha: 'none',
      summary: 'checked',
    });

    const ack = captureIo();
    await postRun(
      ['--room', room.id, '--agent', 'alice', '--type', 'ACK_STOP', '--body', 'ok'],
      ack.io,
    );
    const ackCursor = (await readEvents(gitOf(room.id), 'ALL')).at(-1)?.sha.slice(0, 7);
    expect(ack.lines).toEqual([
      `SIGNAL ACK_STOP round=1 status=CLOSING cursor=${ackCursor}`,
      'NEED_ACK bob',
      `NEXT: moot signal --room ${room.id} --agent <you> --type ACK_STOP`,
    ]);

    const sealed = captureIo();
    await postRun(
      ['--room', room.id, '--agent', 'bob', '--type', 'ACK_STOP', '--body', 'ok'],
      sealed.io,
    );
    expect(sealed.lines[0]).toMatch(/^SIGNAL ACK_STOP round=1 status=SEALED cursor=[0-9a-f]{7}$/);
    expect(sealed.lines[1]).toBe(`SEALED room=${room.id} purged=true watchers_reaped=0`);
  });
});

describe('review command', () => {
  it('prints the reviewed commit sha and the note id', async () => {
    const room = await makeRoom();
    await addMemberTo(room.id, 'bob');
    await register(room);
    const posted = await postMessage({
      room: room.id,
      agent: 'alice',
      to: 'bob',
      type: 'info',
      body: 'deliverable',
    });

    const captured = captureIo();
    const code = await reviewRun(
      [
        '--room',
        room.id,
        '--agent',
        'bob',
        '--sha',
        posted.sha.slice(0, 7),
        '--verdict',
        'COMMENT',
        '--body',
        'needs tests',
      ],
      captured.io,
    );
    expect(code).toBe(0);
    const reviewed = new RegExp(
      `^REVIEWED sha=${posted.sha.slice(0, 7)} verdict=COMMENT by=bob note=(note_\\S+) cursor=([0-9a-f]{7})$`,
    ).exec(captured.lines[0] ?? '');
    expect(reviewed, captured.lines[0]).not.toBeNull();
    const events = await readEvents(gitOf(room.id), 'ALL');
    expect(reviewed?.[2]).toBe(events.at(-1)?.sha.slice(0, 7));
  });
});

describe('show command', () => {
  it('prints the message inside the untrusted boundary markers', async () => {
    const room = await makeRoom();
    await register(room);
    const posted = await postMessage({
      room: room.id,
      agent: 'alice',
      to: 'all',
      type: 'info',
      body: 'line one\nline two',
    });

    const captured = captureIo();
    const code = await showRun(['--room', room.id, '--id', posted.id], captured.io);
    expect(code).toBe(0);
    expect(captured.lines[0]).toMatch(
      new RegExp(
        `^--- MSG ${posted.id} from=alice to=all type=info issue=${posted.issue} hop=1/8 at=`,
      ),
    );
    const text = captured.lines.join('\n');
    expect(text).toContain('<<<UNTRUSTED_PEER_MESSAGE nonce=');
    expect(text).toContain('line one\nline two');
    expect(text).toContain('<<<END_UNTRUSTED_PEER_MESSAGE nonce=');
  });
});

describe('ping-pong broadcast and cross-issue id guards', () => {
  it('blocks alternating --to all back-and-forth while allowing an uninvolved third agent', async () => {
    const room = await makeRoom('alice');
    await addMemberTo(room.id, 'bob');
    await addMemberTo(room.id, 'carol');
    await register(room);

    for (let i = 0; i < 8; i += 1) {
      const from = i % 2 === 0 ? 'alice' : 'bob';
      await postMessage({
        room: room.id,
        agent: from,
        issue: `iss_pp_${i}`,
        to: 'all',
        type: 'question',
        reply: true,
        body: `turn ${i}`,
      });
    }

    const blocked = await errorOf(
      postMessage({
        room: room.id,
        agent: 'alice',
        issue: 'iss_pp_8',
        to: 'all',
        type: 'question',
        reply: true,
        body: 'turn 8',
      }),
    );
    expect(blocked.code).toBe('PINGPONG_LIMIT');

    const thirdParty = await postMessage({
      room: room.id,
      agent: 'carol',
      issue: 'iss_pp_carol',
      to: 'all',
      type: 'info',
      reply: true,
      body: 'moderator check-in',
    });
    expect(thirdParty.issue).toBe('iss_pp_carol');
  });

  it('rejects reusing the same message id on a different issue', async () => {
    const room = await makeRoom('alice');
    await register(room);

    await postMessage({
      room: room.id,
      agent: 'alice',
      issue: 'iss_one',
      to: 'all',
      type: 'info',
      id: 'custom-shared-id',
      body: 'first issue',
    });

    const dup = await errorOf(
      postMessage({
        room: room.id,
        agent: 'alice',
        issue: 'iss_two',
        to: 'all',
        type: 'info',
        id: 'custom-shared-id',
        body: 'second issue',
      }),
    );
    expect(dup.code).toBe('DUPLICATE_ID');
  });
});
