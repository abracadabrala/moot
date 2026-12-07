import { describe, expect, it } from 'vitest';
import { cli, useTempHome } from '../helpers';

const TIMING = {
  MOOT_WATCH_DEBOUNCE_MS: '100',
  MOOT_WATCH_MAX_AGGREGATE_MS: '500',
  MOOT_WATCH_POLL_MS: '50',
  MOOT_WATCH_PATROL_MS: '500',
  MOOT_PURGE_GRACE_MS: '100',
} as const;

const CLI_TIMEOUT_MS = 20_000;

useTempHome();

function moot(args: string[]): ReturnType<typeof cli> {
  return cli(args, TIMING, { timeoutMs: CLI_TIMEOUT_MS });
}

function field(output: string, pattern: RegExp): string {
  const match = pattern.exec(output);
  if (match?.[1] === undefined) {
    throw new Error(`no match for ${String(pattern)} in:\n${output}`);
  }
  return match[1];
}

async function openRoom(name: string): Promise<string> {
  const opened = await moot([
    'open',
    '--name',
    name,
    '--topic',
    `${name} topic`,
    '--spec',
    `${name} spec`,
    '--agent',
    'alice',
  ]);
  expect(opened.code, opened.stdout).toBe(0);
  return field(opened.stdout, /^ROOM (\S+) ACTIVE$/m);
}

async function joinRoom(room: string, agent: string): Promise<string> {
  const joined = await moot(['join', '--room', room, '--agent', agent]);
  expect(joined.code, joined.stdout).toBe(0);
  return field(joined.stdout, /^CURSOR (\S+)$/m);
}

/**
 * The cursor must be the stream commit carrying the command's own event, so
 * watching from it waits instead of immediately returning that event (a
 * content commit would instead fail with BAD_CURSOR).
 */
async function expectIdle(room: string, agent: string, cursor: string): Promise<void> {
  const result = await moot([
    'watch',
    '--room',
    room,
    '--agent',
    agent,
    '--since',
    cursor,
    '--timeout',
    '1',
  ]);
  expect(result.code, result.stdout).toBe(0);
  expect(result.stdout).toMatch(
    /^MOOT_IDLE_TIMEOUT room=\S+ cursor=[0-9a-f]{7} status=\S+ waited=\d+s$/m,
  );
  expect(result.stdout).not.toMatch(/^MOOT_EVENT/m);
}

describe('every writer prints a usable cursor', () => {
  it('post, duplicate, review, file write, merge and join', async () => {
    const room = await openRoom('cursor-writers');
    const joinCursor = await joinRoom(room, 'bob');
    await expectIdle(room, 'bob', joinCursor);

    const first = await moot([
      'post',
      '--room',
      room,
      '--agent',
      'bob',
      '--to',
      'alice',
      '--type',
      'question',
      '--id',
      'msg_cursor0001',
      '--body',
      'cursor first',
    ]);
    expect(first.code, first.stdout).toBe(0);
    const firstSha = field(first.stdout, /sha=([0-9a-f]{7})/);
    const firstCursor = field(first.stdout, /cursor=([0-9a-f]{7})/);
    await expectIdle(room, 'alice', firstCursor);

    const second = await moot([
      'post',
      '--room',
      room,
      '--agent',
      'bob',
      '--to',
      'alice',
      '--type',
      'info',
      '--body',
      'cursor second',
    ]);
    expect(second.code, second.stdout).toBe(0);
    const secondCursor = field(second.stdout, /cursor=([0-9a-f]{7})/);

    const duplicate = await moot([
      'post',
      '--room',
      room,
      '--agent',
      'bob',
      '--to',
      'alice',
      '--type',
      'question',
      '--id',
      'msg_cursor0001',
      '--body',
      'cursor first',
    ]);
    expect(duplicate.code, duplicate.stdout).toBe(0);
    // A duplicate wrote nothing: its cursor is the current tip, not its old
    // event, so a watch from it cannot replay the newer message.
    expect(field(duplicate.stdout, /cursor=([0-9a-f]{7})/)).toBe(secondCursor);
    await expectIdle(room, 'alice', secondCursor);

    const review = await moot([
      'review',
      '--room',
      room,
      '--agent',
      'bob',
      '--sha',
      firstSha,
      '--verdict',
      'COMMENT',
      '--body',
      'needs a second look',
    ]);
    expect(review.code, review.stdout).toBe(0);
    const reviewCursor = field(review.stdout, /cursor=([0-9a-f]{7})/);
    await expectIdle(room, 'alice', reviewCursor);

    const written = await moot([
      'file',
      'write',
      '--room',
      room,
      '--agent',
      'bob',
      '--path',
      'docs/a.md',
      '--body',
      'alpha\n',
    ]);
    expect(written.code, written.stdout).toBe(0);
    const writeCursor = field(written.stdout, /cursor=([0-9a-f]{7})/);
    await expectIdle(room, 'alice', writeCursor);

    const pr = await moot([
      'file',
      'write',
      '--room',
      room,
      '--agent',
      'bob',
      '--path',
      'b.txt',
      '--pr',
      'fix',
      '--body',
      'b\n',
    ]);
    expect(pr.code, pr.stdout).toBe(0);
    await expectIdle(room, 'alice', field(pr.stdout, /cursor=([0-9a-f]{7})/));

    const merged = await moot(['file', 'merge', '--room', room, '--agent', 'bob', '--pr', 'fix']);
    expect(merged.code, merged.stdout).toBe(0);
    const mergeCursor = field(merged.stdout, /cursor=([0-9a-f]{7})/);
    await expectIdle(room, 'alice', mergeCursor);

    const unchanged = await moot([
      'file',
      'write',
      '--room',
      room,
      '--agent',
      'bob',
      '--path',
      'docs/a.md',
      '--body',
      'alpha\n',
    ]);
    expect(unchanged.code, unchanged.stdout).toBe(0);
    expect(unchanged.stdout).toMatch(/^UNCHANGED docs\/a\.md /m);
    const unchangedCursor = field(unchanged.stdout, /cursor=([0-9a-f]{7})/);
    expect(unchangedCursor).toBe(mergeCursor);
    await expectIdle(room, 'alice', unchangedCursor);
  });

  it('signal prints the cursor of the event it appended', async () => {
    const room = await openRoom('cursor-signal');
    await joinRoom(room, 'bob');

    const proposed = await moot([
      'signal',
      '--room',
      room,
      '--agent',
      'bob',
      '--type',
      'PROPOSE_DONE',
      '--summary',
      'cursor proposal',
    ]);
    expect(proposed.code, proposed.stdout).toBe(0);
    const signalCursor = field(proposed.stdout, /cursor=([0-9a-f]{7})/);
    // The proposal itself wakes alice; starting from its own cursor must not.
    await expectIdle(room, 'alice', signalCursor);
  });

  it('kick and abort are human commands and print no cursor', async () => {
    const kickedRoom = await openRoom('cursor-kick');
    await joinRoom(kickedRoom, 'bob');
    const kicked = await moot([
      'kick',
      '--room',
      kickedRoom,
      '--agent',
      'bob',
      '--reason',
      'cursor test',
      '--yes',
    ]);
    expect(kicked.code, kicked.stdout).toBe(0);
    expect(kicked.stdout).toBe(`KICKED agent=bob room=${kickedRoom} status=ACTIVE\n`);

    const abortedRoom = await openRoom('cursor-abort');
    const aborted = await moot(['abort', abortedRoom, '--reason', 'cursor test', '--yes']);
    expect(aborted.code, aborted.stdout).toBe(0);
    expect(aborted.stdout).toMatch(/^ABORTED room=\S+ by=\S+ purged=true watchers_reaped=\d+$/m);
    expect(aborted.stdout).not.toContain('cursor=');

    const watched = await moot([
      'watch',
      '--room',
      abortedRoom,
      '--agent',
      'alice',
      '--since',
      'none',
      '--timeout',
      '1',
    ]);
    expect(watched.code, watched.stdout).toBe(0);
    expect(watched.stdout).toBe(`MOOT_ROOM_GONE room=${abortedRoom}\n`);
  });
});
