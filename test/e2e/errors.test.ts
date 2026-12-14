import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { cli, useTempHome } from '../helpers';

const exec = promisify(execFile);
const TIMING = { MOOT_PURGE_GRACE_MS: '100' } as const;
const workspaces: string[] = [];

useTempHome();

afterEach(async () => {
  for (const dir of workspaces.splice(0)) await rm(dir, { recursive: true, force: true });
});

function moot(args: string[]) {
  return cli(args, TIMING, { timeoutMs: 20_000 });
}

async function openRoom(name: string, extra: string[] = []): Promise<string> {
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
    ...extra,
  ]);
  expect(opened.code, opened.stdout).toBe(0);
  const room = /^ROOM (\S+) ACTIVE$/m.exec(opened.stdout)?.[1];
  if (room === undefined) throw new Error(`unexpected open output:\n${opened.stdout}`);
  return room;
}

async function joinRoom(room: string, agent: string): Promise<void> {
  const joined = await moot(['join', '--room', room, '--agent', agent]);
  expect(joined.code, joined.stdout).toBe(0);
}

async function cleanWorkspace(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'moot-err-ws-'));
  workspaces.push(dir);
  await exec('git', ['init', '-q', dir]);
  await exec('git', [
    '-C',
    dir,
    '-c',
    'user.name=test',
    '-c',
    'user.email=test@local',
    'commit',
    '-q',
    '--allow-empty',
    '-m',
    'init',
  ]);
  return dir;
}

describe('actionable one-line errors', () => {
  it('explains an unquoted positional argument', async () => {
    const room = await openRoom('error-positional');
    await joinRoom(room, 'bob');
    const result = await moot([
      'post',
      '--room',
      room,
      '--agent',
      'alice',
      '--to',
      'bob',
      '--type',
      'info',
      '--body',
      'summary.md',
      'is',
      'in',
      'the',
      'room',
    ]);
    expect(result.code).toBe(2);
    expect(result.stdout).toBe(
      'ERR USAGE unexpected argument: is (quote text that contains spaces, or pipe it with --body-file -)\n',
    );
  });

  it('names the valid refs for an invalid --ref', async () => {
    const room = await openRoom('error-ref');
    const out = path.join(os.tmpdir(), 'moot-ref-guard.txt');
    const expected =
      'ERR BAD_PATH invalid ref "0dee124" (a ref is main or pr/<agent>-<slug>; main is the default)\n';

    const read = await moot([
      'file',
      'read',
      '--room',
      room,
      '--path',
      'notes.txt',
      '--ref',
      '0dee124',
    ]);
    expect(read.code).toBe(1);
    expect(read.stdout).toBe(expected);

    const exported = await moot([
      'file',
      'export',
      '--room',
      room,
      '--path',
      'notes.txt',
      '--out',
      out,
      '--ref',
      '0dee124',
    ]);
    expect(exported.code).toBe(1);
    expect(exported.stdout).toBe(expected);
  });

  const base = 'ERR USAGE unexpected argument: stray';
  const strayCases: { name: string; args: string[]; line: string }[] = [
    { name: 'abort', args: ['abort', '20260101-room', 'stray'], line: base },
    { name: 'file list', args: ['file', 'list', 'stray'], line: base },
    {
      name: 'file write',
      args: ['file', 'write', '--room', 'r', '--path', 'p', '--body', 'x', 'stray'],
      line: `${base} (quote text that contains spaces, or pipe it with --body -)`,
    },
    { name: 'inspect', args: ['inspect', '20260101-room', 'stray'], line: base },
    { name: 'join', args: ['join', 'stray'], line: base },
    { name: 'kick', args: ['kick', 'stray'], line: base },
    { name: 'list', args: ['list', 'stray'], line: base },
    { name: 'mcp', args: ['mcp', 'stray'], line: base },
    {
      name: 'open',
      args: ['open', 'stray'],
      line: `${base} (quote text that contains spaces, or pipe it with --spec-file -)`,
    },
    { name: 'park', args: ['park', 'stray'], line: base },
    {
      name: 'post',
      args: ['post', 'stray'],
      line: `${base} (quote text that contains spaces, or pipe it with --body-file -)`,
    },
    {
      name: 'review',
      args: ['review', 'stray'],
      line: `${base} (quote text that contains spaces, or pipe it with --body-file -)`,
    },
    { name: 'show', args: ['show', 'stray'], line: base },
    {
      name: 'signal',
      args: ['signal', 'stray'],
      line: `${base} (quote text that contains spaces)`,
    },
    { name: 'status', args: ['status', 'stray'], line: base },
    { name: 'watch', args: ['watch', 'stray'], line: base },
    { name: 'whoami', args: ['whoami', 'stray'], line: base },
    { name: '_notify', args: ['_notify', 'stray'], line: base },
    { name: 'help', args: ['help', 'post', 'stray'], line: base },
  ];

  it.each(strayCases)('rejects a stray positional: $name', async (candidate) => {
    const result = await moot(candidate.args);
    expect(result.code, `${candidate.name}: ${result.stdout}`).toBe(2);
    expect(result.stdout, candidate.name).toBe(`${candidate.line}\n`);
    expect(result.stderr, candidate.name).toBe('');
  });

  it('rejects a stray word after --summary and writes nothing', async () => {
    const room = await openRoom('error-signal-positional');
    await joinRoom(room, 'bob');
    const before = await moot(['inspect', room]);
    expect(before.stdout).toContain('EVENTS 1');

    const result = await moot([
      'signal',
      '--room',
      room,
      '--agent',
      'alice',
      '--type',
      'PROPOSE_DONE',
      '--summary',
      'a b',
      'c',
    ]);
    expect(result.code).toBe(2);
    expect(result.stdout).toBe(
      'ERR USAGE unexpected argument: c (quote text that contains spaces)\n',
    );

    const after = await moot(['inspect', room]);
    expect(after.stdout).toContain('EVENTS 1');
    expect(after.stdout).not.toContain('PROPOSE_DONE');
    expect((await moot(['status'])).stdout).toMatch(new RegExp(`^ROOM ${room} ACTIVE `, 'm'));
  });

  it('names the inspect command and --to all for an unknown target', async () => {
    const room = await openRoom('error-target');
    const result = await moot([
      'post',
      '--room',
      room,
      '--agent',
      'alice',
      '--to',
      'claude-b',
      '--type',
      'info',
      '--body',
      'hello',
    ]);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe(
      `ERR UNKNOWN_TARGET unknown target: claude-b (not a member yet; see moot inspect ${room}, or send --to all)\n`,
    );
  });

  it('keeps a plain wrong-state message plain', async () => {
    const room = await openRoom('error-wrong-state');
    await joinRoom(room, 'bob');

    const ack = await moot(['signal', '--room', room, '--agent', 'bob', '--type', 'ACK_STOP']);
    expect(ack.code).toBe(1);
    expect(ack.stdout).toBe('ERR WRONG_STATE ACK_STOP needs CLOSING, the room is ACTIVE\n');

    // No round was ever rejected, so a verification signal gets no hint.
    const pass = await moot([
      'signal',
      '--room',
      room,
      '--agent',
      'bob',
      '--type',
      'VERIFY_PASS',
      '--room-sha',
      'none',
      '--summary',
      'nothing to verify',
    ]);
    expect(pass.code).toBe(1);
    expect(pass.stdout).toBe('ERR WRONG_STATE VERIFY_PASS needs VERIFYING, the room is ACTIVE\n');
    expect(pass.stdout).not.toContain('already');
  });

  it('refuses a proposal with no verifier until --solo opts in', async () => {
    const room = await openRoom('error-no-verifier');
    const refused = await moot([
      'signal',
      '--room',
      room,
      '--agent',
      'alice',
      '--type',
      'PROPOSE_DONE',
      '--summary',
      'done',
    ]);
    expect(refused.code).toBe(1);
    expect(refused.stdout).toBe(
      `ERR NO_VERIFIER you are the only active member of ${room}; a proposal needs another member to verify it. Wait until another agent has joined, then propose again, or close without verification with --solo (MCP: solo)\n`,
    );
    expect((await moot(['status'])).stdout).toMatch(new RegExp(`^ROOM ${room} ACTIVE `, 'm'));

    const solo = await moot([
      'signal',
      '--room',
      room,
      '--agent',
      'alice',
      '--type',
      'PROPOSE_DONE',
      '--summary',
      'done',
      '--solo',
    ]);
    expect(solo.code, solo.stdout).toBe(0);
    expect(solo.stdout).toContain('SIGNAL PROPOSE_DONE');
    expect(solo.stdout).toContain('status=CLOSING');
    expect(solo.stdout).toContain('NEED_ACK alice');

    const sealed = await moot(['signal', '--room', room, '--agent', 'alice', '--type', 'ACK_STOP']);
    expect(sealed.code, sealed.stdout).toBe(0);
    expect(sealed.stdout).toContain('status=SEALED');
  });

  it('rejects --solo for a signal other than PROPOSE_DONE', async () => {
    const room = await openRoom('error-solo-type');
    await joinRoom(room, 'bob');
    const result = await moot([
      'signal',
      '--room',
      room,
      '--agent',
      'alice',
      '--type',
      'ACK_STOP',
      '--solo',
    ]);
    expect(result.code).toBe(2);
    expect(result.stdout).toBe('ERR USAGE --solo is only valid with PROPOSE_DONE (MCP: solo)\n');
    expect(result.stderr).toBe('');
  });

  it('treats a kicked partner as leaving the proposer without a verifier', async () => {
    const room = await openRoom('error-kicked-verifier');
    await joinRoom(room, 'bob');
    const kicked = await moot([
      'kick',
      '--room',
      room,
      '--agent',
      'bob',
      '--reason',
      'no longer needed',
      '--yes',
    ]);
    expect(kicked.code, kicked.stdout).toBe(0);

    const refused = await moot([
      'signal',
      '--room',
      room,
      '--agent',
      'alice',
      '--type',
      'PROPOSE_DONE',
      '--summary',
      'done',
    ]);
    expect(refused.code).toBe(1);
    expect(refused.stdout).toMatch(/^ERR NO_VERIFIER /);
  });

  it('explains that the round was already rejected', async () => {
    const room = await openRoom('error-rejected');
    await joinRoom(room, 'bob');
    expect(
      (
        await moot([
          'signal',
          '--room',
          room,
          '--agent',
          'alice',
          '--type',
          'PROPOSE_DONE',
          '--summary',
          'proposal',
        ])
      ).code,
    ).toBe(0);
    expect(
      (
        await moot([
          'signal',
          '--room',
          room,
          '--agent',
          'bob',
          '--type',
          'VERIFY_REJECT',
          '--summary',
          'not yet',
          '--issue',
          'iss_error1',
        ])
      ).code,
    ).toBe(0);

    const rejected = await moot([
      'signal',
      '--room',
      room,
      '--agent',
      'bob',
      '--type',
      'VERIFY_REJECT',
      '--summary',
      'again',
      '--issue',
      'iss_error1',
    ]);
    expect(rejected.code).toBe(1);
    expect(rejected.stdout).toBe(
      'ERR WRONG_STATE VERIFY_REJECT needs VERIFYING, the room is ACTIVE (round 1 was already rejected; wait for the next PROPOSE_DONE)\n',
    );

    const passed = await moot([
      'signal',
      '--room',
      room,
      '--agent',
      'bob',
      '--type',
      'VERIFY_PASS',
      '--room-sha',
      'none',
      '--summary',
      'late pass',
    ]);
    expect(passed.code).toBe(1);
    expect(passed.stdout).toBe(
      'ERR WRONG_STATE VERIFY_PASS needs VERIFYING, the room is ACTIVE (round 1 was already rejected; wait for the next PROPOSE_DONE)\n',
    );
  });

  it('says where to take a missing --ws-sha', async () => {
    const workspace = await cleanWorkspace();
    const room = await openRoom('error-ws-sha', ['--workspace', workspace]);
    await joinRoom(room, 'bob');
    expect(
      (
        await moot([
          'signal',
          '--room',
          room,
          '--agent',
          'alice',
          '--type',
          'PROPOSE_DONE',
          '--summary',
          'proposal',
        ])
      ).code,
    ).toBe(0);

    const result = await moot([
      'signal',
      '--room',
      room,
      '--agent',
      'bob',
      '--type',
      'VERIFY_PASS',
      '--room-sha',
      'none',
      '--summary',
      'evidence',
    ]);
    expect(result.code).toBe(2);
    expect(result.stdout).toBe(
      'ERR USAGE --ws-sha is required (take ws_sha from the PROPOSE_DONE event you are verifying)\n',
    );
  });

  it('reads open --spec - from stdin and rejects oversized stdin with BODY_TOO_LARGE', async () => {
    const ok = await cli(
      ['open', '--name', 'stdin-spec', '--topic', 'stdin topic', '--spec', '-', '--agent', 'alice'],
      TIMING,
      { timeoutMs: 20_000, input: 'stdin spec body' },
    );
    expect(ok.code, ok.stdout).toBe(0);
    expect(ok.stdout).toMatch(/^ROOM \S+ ACTIVE$/m);

    const oversized = await cli(
      ['open', '--name', 'stdin-big', '--topic', 'stdin topic', '--spec', '-', '--agent', 'alice'],
      TIMING,
      { timeoutMs: 20_000, input: 'x'.repeat(4001) },
    );
    expect(oversized.code).not.toBe(0);
    expect(oversized.stdout).toMatch(/^ERR BODY_TOO_LARGE /);
  });

  it('does not treat --help after -- as command help', async () => {
    const room = await openRoom('double-dash-help');
    const res = await moot([
      'post',
      '--room',
      room,
      '--agent',
      'alice',
      '--to',
      'all',
      '--type',
      'info',
      '--body',
      'hello',
      '--',
      '--help',
    ]);
    expect(res.code).toBe(2);
    expect(res.stdout).toMatch(/^ERR USAGE /);
  });
});
