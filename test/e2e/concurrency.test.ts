import { execFile } from 'node:child_process';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { expect, it } from 'vitest';
import { type CliProcess, type CliResult, cli, startCli, useTempHome, waitFor } from '../helpers';

useTempHome();

/** DESIGN 4.8 timing hooks, small enough that every scenario stays under a few seconds. */
const TIMING: Record<string, string> = {
  MOOT_WATCH_DEBOUNCE_MS: '200',
  MOOT_WATCH_MAX_AGGREGATE_MS: '2000',
  MOOT_WATCH_POLL_MS: '100',
  MOOT_WATCH_PATROL_MS: '500',
  MOOT_STALL_GRACE_MS: '1000',
  MOOT_PURGE_GRACE_MS: '2000',
};

/**
 * One watcher deliberately waits 500 ms for its terminal event instead of
 * 200 ms, which widens the purge's reap window: that window is where the
 * second watcher of the purge test enters, a few hundred milliseconds after
 * the seal and before the directory is removed.
 */
const SLOW_WATCH: Record<string, string> = {
  ...TIMING,
  MOOT_WATCH_DEBOUNCE_MS: '1000',
  MOOT_WATCH_MAX_AGGREGATE_MS: '2000',
};

/** A hung CLI is killed instead of hanging the suite; no process outlives a test. */
const CLI_TIMEOUT_MS = 25_000;

function mootHome(): string {
  const home = process.env.MOOT_HOME;
  if (home === undefined || home === '') throw new Error('MOOT_HOME is not set');
  return home;
}

function roomDir(id: string): string {
  return path.join(mootHome(), 'rooms', id);
}

function gitDir(id: string): string {
  return path.join(roomDir(id), 'moot.git');
}

function format(result: CliResult): string {
  return `exit=${String(result.code)} stdout=${JSON.stringify(result.stdout)} stderr=${JSON.stringify(
    result.stderr,
  )}`;
}

function run(args: string[], env: Record<string, string> = TIMING): Promise<CliResult> {
  return cli(args, env, { timeoutMs: CLI_TIMEOUT_MS });
}

function start(args: string[], env: Record<string, string> = TIMING): CliProcess {
  return startCli(args, env, { timeoutMs: CLI_TIMEOUT_MS });
}

interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

function execGit(args: string[]): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      args,
      {
        env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' },
        encoding: 'utf8',
        maxBuffer: 32 * 1024 * 1024,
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
        reject(error);
      },
    );
  });
}

function gitArgs(room: string, args: string[]): string[] {
  return [`--git-dir=${gitDir(room)}`, '-c', 'gc.auto=0', '-c', 'core.quotePath=false', ...args];
}

async function gitText(room: string, args: string[]): Promise<string> {
  const result = await execGit(gitArgs(room, args));
  if (result.code !== 0) {
    throw new Error(`git ${args.join(' ')} failed (${result.code}): ${result.stderr}`);
  }
  return result.stdout;
}

async function gitExitCode(room: string, args: string[]): Promise<number> {
  return (await execGit(gitArgs(room, args))).code;
}

async function revParse(room: string, ref: string): Promise<string | null> {
  const result = await execGit(gitArgs(room, ['rev-parse', '--verify', '--quiet', ref]));
  if (result.code !== 0) return null;
  const sha = result.stdout.trim();
  return sha === '' ? null : sha;
}

/** Full shas of the ref's chain, oldest first. The ref must exist. */
async function revListOldest(room: string, ref: string): Promise<string[]> {
  const text = (await gitText(room, ['rev-list', ref])).trim();
  if (text === '') return [];
  return text.split('\n').reverse();
}

/** Everything after the commit header's first blank line. */
function commitMessage(raw: string): string {
  const separator = raw.indexOf('\n\n');
  return separator < 0 ? '' : raw.slice(separator + 2);
}

const TRAILER_LINE = /^[A-Za-z][A-Za-z0-9-]*: .*$/;

/** The trailer rule of src/core/trailers.ts, reimplemented so the test stays black-box. */
function parseCommitText(message: string): { body: string; trailers: Record<string, string> } {
  const normalized = message.replace(/\r\n?/g, '\n').replace(/\n+$/, '');
  const paragraphs = normalized.split(/\n{2,}/);
  const last = paragraphs[paragraphs.length - 1] ?? '';
  const lines = last.split('\n');
  const isTrailerBlock =
    lines.every((line) => TRAILER_LINE.test(line)) &&
    lines.some((line) => line.startsWith('Moot-'));
  if (!isTrailerBlock) return { body: normalized, trailers: {} };
  const trailers: Record<string, string> = {};
  for (const line of lines) {
    const separator = line.indexOf(': ');
    trailers[line.slice(0, separator)] = line.slice(separator + 2);
  }
  return { body: paragraphs.slice(0, -1).join('\n\n'), trailers };
}

interface StreamRecord {
  sha: string;
  kind: string;
  id: string;
  ref: string;
  commit: string;
  type: string;
  from: string;
  to: string;
  reply: boolean;
  issue: string | null;
  hop: number | null;
  summary: string;
}

async function streamRecords(room: string): Promise<StreamRecord[]> {
  const records: StreamRecord[] = [];
  for (const sha of await revListOldest(room, 'refs/moot/stream')) {
    const raw = await gitText(room, ['cat-file', 'commit', sha]);
    const { body, trailers } = parseCommitText(commitMessage(raw));
    const issue = trailers['Moot-Issue'] ?? '';
    const hop = trailers['Moot-Hop'] ?? '';
    records.push({
      sha,
      kind: trailers['Moot-Event'] ?? '',
      id: trailers['Moot-Id'] ?? '',
      ref: trailers['Moot-Ref'] ?? '',
      commit: trailers['Moot-Commit'] ?? '',
      type: trailers['Moot-Type'] ?? '',
      from: trailers['Moot-From'] ?? '',
      to: trailers['Moot-To'] ?? '',
      reply: trailers['Moot-Requires-Reply'] === 'true',
      issue: issue === '' ? null : issue,
      hop: hop === '' ? null : Number(hop),
      summary: body,
    });
  }
  return records;
}

interface ControlRecord {
  sha: string;
  type: string;
  from: string;
  to: string;
  round: number | null;
  roomSha: string | null;
  summary: string;
}

async function controlRecords(room: string): Promise<ControlRecord[]> {
  const records: ControlRecord[] = [];
  for (const sha of await revListOldest(room, 'refs/moot/control')) {
    const raw = await gitText(room, ['cat-file', 'commit', sha]);
    const { body, trailers } = parseCommitText(commitMessage(raw));
    const round = trailers['Moot-Round'] ?? '';
    const roomSha = trailers['Moot-Room-SHA'] ?? '';
    records.push({
      sha,
      type: trailers['Moot-Type'] ?? '',
      from: trailers['Moot-From'] ?? '',
      to: trailers['Moot-To'] ?? '',
      round: /^\d+$/.test(round) ? Number(round) : null,
      roomSha: roomSha === '' ? null : roomSha,
      summary: body,
    });
  }
  return records;
}

/** A ref is a single parent-linked chain: root, then one parent each. */
async function expectLinearChain(room: string, ref: string): Promise<string[]> {
  const shas = await revListOldest(room, ref);
  expect(shas.length).toBeGreaterThan(0);
  for (let index = 0; index < shas.length; index += 1) {
    const raw = await gitText(room, ['cat-file', 'commit', shas[index]]);
    const parents = raw
      .split('\n')
      .filter((line) => line.startsWith('parent '))
      .map((line) => line.slice('parent '.length));
    if (index === 0) expect(parents).toEqual([]);
    else expect(parents).toEqual([shas[index - 1]]);
  }
  return shas;
}

/**
 * DESIGN 4.3's no-half-commit rule, checked from the filesystem: every stream
 * event names a commit that exists and is reachable from the ref it names, and
 * every commit in a content ref is indexed by exactly one stream event.
 */
async function expectRefsAgree(room: string): Promise<StreamRecord[]> {
  const events = await streamRecords(room);

  for (const event of events) {
    if (event.commit === '') continue;
    const type = (await gitText(room, ['cat-file', '-t', event.commit])).trim();
    expect(type, `object of ${event.id}`).toBe('commit');
    if (event.kind === 'msg' || event.kind === 'control') {
      const raw = await gitText(room, ['cat-file', 'commit', event.commit]);
      expect(parseCommitText(commitMessage(raw)).trailers['Moot-Id']).toBe(event.id);
    }
    const reachable = await gitExitCode(room, [
      'merge-base',
      '--is-ancestor',
      event.commit,
      event.ref,
    ]);
    expect(reachable, `${event.commit} is reachable from ${event.ref}`).toBe(0);
  }

  const refs = (await gitText(room, ['for-each-ref', '--format=%(refname)']))
    .split('\n')
    .filter(
      (ref) =>
        ref === 'refs/heads/main' ||
        ref === 'refs/moot/control' ||
        ref.startsWith('refs/moot/issues/'),
    );
  for (const ref of refs) {
    for (const commit of await revListOldest(room, ref)) {
      const indexed = events.filter((event) => event.commit === commit && event.ref === ref);
      expect(indexed, `${commit} from ${ref} is indexed exactly once`).toHaveLength(1);
    }
  }

  return events;
}

interface MetaFile {
  watchers: { pid: number; agent: string }[];
}

async function readMeta(id: string): Promise<MetaFile | null> {
  try {
    const raw = await readFile(path.join(roomDir(id), 'meta.json'), 'utf8');
    const parsed = JSON.parse(raw) as Partial<MetaFile>;
    return Array.isArray(parsed.watchers) ? { watchers: parsed.watchers } : null;
  } catch {
    return null;
  }
}

interface RegistryRoom {
  id: string;
  name: string;
  status: string;
}

async function registeredRooms(): Promise<RegistryRoom[]> {
  try {
    const raw = await readFile(path.join(mootHome(), 'registry.json'), 'utf8');
    const parsed = JSON.parse(raw) as { rooms?: unknown };
    if (!Array.isArray(parsed.rooms)) return [];
    return parsed.rooms.filter(
      (room): room is RegistryRoom =>
        typeof room === 'object' &&
        room !== null &&
        typeof (room as RegistryRoom).id === 'string' &&
        typeof (room as RegistryRoom).name === 'string' &&
        typeof (room as RegistryRoom).status === 'string',
    );
  } catch {
    return [];
  }
}

async function roomDirs(): Promise<string[]> {
  try {
    const entries = await readdir(path.join(mootHome(), 'rooms'), { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

async function openRoom(
  name: string,
  agent: string,
): Promise<{ id: string; cursor: string | null }> {
  const result = await run([
    'open',
    '--name',
    name,
    '--topic',
    `topic for ${name}`,
    '--spec',
    `spec for ${name}`,
    '--agent',
    agent,
  ]);
  expect(result.code, format(result)).toBe(0);
  const room = /^ROOM (\S+) ACTIVE$/m.exec(result.stdout);
  if (room === null) throw new Error(`open printed no room line: ${format(result)}`);
  const cursor = /^CURSOR (\S+)$/m.exec(result.stdout)?.[1];
  return { id: room[1], cursor: cursor === undefined || cursor === 'none' ? null : cursor };
}

async function joinRoom(id: string, agent: string, extra: string[] = []): Promise<void> {
  const result = await run(['join', '--room', id, '--agent', agent, ...extra]);
  expect(result.code, format(result)).toBe(0);
}

function signal(
  room: string,
  agent: string,
  type: string,
  extra: string[] = [],
): Promise<CliResult> {
  return run(['signal', '--room', room, '--agent', agent, '--type', type, ...extra]);
}

it('20 parallel posts never hit LOCK_TIMEOUT and land 20 distinct hops in one linear stream', async () => {
  const { id: room } = await openRoom('parallel-posts', 'alice');
  await joinRoom(room, 'bob');
  await joinRoom(room, 'carol');

  const agents = ['alice', 'bob', 'carol'];
  const issues = ['iss_conc0', 'iss_conc1', 'iss_conc2', 'iss_conc3'];
  const handles: CliProcess[] = [];
  for (let index = 0; index < 20; index += 1) {
    handles.push(
      start([
        'post',
        '--room',
        room,
        '--agent',
        agents[index % agents.length],
        '--to',
        'all',
        '--type',
        'info',
        '--issue',
        issues[index % issues.length],
        '--body',
        `parallel message ${index} token=${index}`,
      ]),
    );
  }
  const results = await Promise.all(handles.map((handle) => handle.exited));

  const posted: { id: string; issue: string; hop: number; sha: string; cursor: string }[] = [];
  for (const result of results) {
    expect(result.code, format(result)).toBe(0);
    expect(result.stdout).not.toContain('LOCK_TIMEOUT');
    expect(result.stderr).not.toContain('LOCK_TIMEOUT');
    const line = result.stdout.split('\n').find((candidate) => candidate.startsWith('POSTED '));
    if (line === undefined) throw new Error(`post printed no POSTED line: ${format(result)}`);
    const match =
      /^POSTED (\S+) issue=(\S+) hop=(\d+)\/(\d+) to=all sha=([0-9a-f]{7}) cursor=([0-9a-f]{7})$/.exec(
        line,
      );
    if (match === null) throw new Error(`unexpected POSTED line: ${line}`);
    expect(match[4]).toBe('8');
    posted.push({
      id: match[1],
      issue: match[2],
      hop: Number(match[3]),
      sha: match[5],
      cursor: match[6],
    });
  }

  expect(new Set(posted.map((entry) => entry.id)).size).toBe(20);
  expect(new Set(posted.map((entry) => entry.sha)).size).toBe(20);
  // Five messages per issue: the 20 (issue, hop) coordinates are all distinct.
  expect(new Set(posted.map((entry) => `${entry.issue}:${entry.hop}`)).size).toBe(20);

  // Two member events (bob, carol) plus the 20 messages, in one parent-linked chain.
  const streamShas = await expectLinearChain(room, 'refs/moot/stream');
  expect(streamShas).toHaveLength(22);
  const records = await expectRefsAgree(room);
  expect(records).toHaveLength(22);
  const messages = records.filter((record) => record.kind === 'msg');
  expect(messages).toHaveLength(20);

  const byId = new Map(messages.map((record) => [record.id, record]));
  for (let index = 0; index < posted.length; index += 1) {
    const entry = posted[index];
    const record = byId.get(entry.id);
    if (record === undefined) throw new Error(`message ${entry.id} is missing from the stream`);
    expect(record.issue).toBe(entry.issue);
    expect(record.hop).toBe(entry.hop);
    expect(record.commit.startsWith(entry.sha)).toBe(true);
    expect(record.sha.slice(0, 7)).toBe(entry.cursor);
    expect(record.ref).toBe(`refs/moot/issues/${entry.issue}`);
    expect(record.to).toBe('all');
    expect(record.from).toBe(agents[index % agents.length]);
  }

  for (const issue of issues) {
    const hops = messages.filter((record) => record.issue === issue).map((record) => record.hop);
    expect(hops).toEqual([1, 2, 3, 4, 5]);
    const chain = await revListOldest(room, `refs/moot/issues/${issue}`);
    const eventCommits = messages
      .filter((record) => record.issue === issue)
      .map((record) => record.commit);
    expect(chain).toEqual(eventCommits);
  }

  const shows = await Promise.all(
    posted.map((entry) => run(['show', '--room', room, '--id', entry.id])),
  );
  shows.forEach((show, index) => {
    expect(show.code, format(show)).toBe(0);
    expect(show.stdout).toContain(`--- MSG ${posted[index].id}`);
    expect(show.stdout).toContain(`parallel message ${index} token=${index}`);
  });

  const status = await run(['status']);
  expect(status.code, format(status)).toBe(0);
  expect(status.stdout).toContain(`ROOM ${room} ACTIVE members=3`);
});

it('three simultaneous VERIFY_PASS calls produce one CLOSING and lose no pass', async () => {
  const { id: room } = await openRoom('verify-race', 'alice');
  await joinRoom(room, 'bob');
  await joinRoom(room, 'carol');
  await joinRoom(room, 'dave');

  const written = await run([
    'file',
    'write',
    '--room',
    room,
    '--agent',
    'alice',
    '--path',
    'docs/result.md',
    '--body',
    'result body',
  ]);
  expect(written.code, format(written)).toBe(0);
  const mainSha = await revParse(room, 'refs/heads/main');
  if (mainSha === null) throw new Error('main tip missing after the file write');

  const proposed = await signal(room, 'alice', 'PROPOSE_DONE', [
    '--room-sha',
    mainSha,
    '--summary',
    'implementation ready',
  ]);
  expect(proposed.code, format(proposed)).toBe(0);
  expect(proposed.stdout).toContain('status=VERIFYING');
  expect(proposed.stdout).toContain('NEED_VERIFY bob carol dave');

  const verifiers = ['bob', 'carol', 'dave'];
  const handles = verifiers.map((agent) =>
    start([
      'signal',
      '--room',
      room,
      '--agent',
      agent,
      '--type',
      'VERIFY_PASS',
      '--room-sha',
      mainSha,
      '--summary',
      `evidence from ${agent}`,
    ]),
  );
  const results = await Promise.all(handles.map((handle) => handle.exited));

  const statuses: string[] = [];
  for (const result of results) {
    expect(result.code, format(result)).toBe(0);
    const status =
      /^SIGNAL VERIFY_PASS round=1 status=(VERIFYING|CLOSING) cursor=[0-9a-f]{7}$/m.exec(
        result.stdout,
      )?.[1];
    if (status === undefined) throw new Error(`unexpected VERIFY_PASS output: ${format(result)}`);
    statuses.push(status);
  }
  expect(statuses.filter((status) => status === 'CLOSING')).toHaveLength(1);

  const control = await controlRecords(room);
  expect(control.filter((record) => record.type === 'PROPOSE_DONE')).toHaveLength(1);
  expect(control.filter((record) => record.type === 'CLOSING')).toHaveLength(1);
  expect(control.filter((record) => record.type === 'SEALED')).toHaveLength(0);
  const passes = control.filter((record) => record.type === 'VERIFY_PASS');
  expect(passes.map((record) => record.from).sort()).toEqual(['bob', 'carol', 'dave']);
  for (const pass of passes) expect(pass.summary).toBe(`evidence from ${pass.from}`);
  await expectLinearChain(room, 'refs/moot/control');

  const records = await expectRefsAgree(room);
  expect(records.filter((record) => record.kind === 'member')).toHaveLength(3);
  expect(records.filter((record) => record.kind === 'file')).toHaveLength(1);
  const controlTypes = records
    .filter((record) => record.kind === 'control')
    .map((record) => record.type);
  expect(controlTypes).toEqual([
    'PROPOSE_DONE',
    'VERIFY_PASS',
    'VERIFY_PASS',
    'VERIFY_PASS',
    'CLOSING',
  ]);

  const status = await run(['status']);
  expect(status.code, format(status)).toBe(0);
  expect(status.stdout).toContain(`ROOM ${room} CLOSING members=4`);
});

it('two simultaneous ACK_STOP calls produce exactly one SEALED and one purge', async () => {
  const { id: room } = await openRoom('ack-race', 'alice');
  await joinRoom(room, 'bob');

  const written = await run([
    'file',
    'write',
    '--room',
    room,
    '--agent',
    'alice',
    '--path',
    'notes/summary.md',
    '--body',
    'summary body',
  ]);
  expect(written.code, format(written)).toBe(0);
  const mainSha = await revParse(room, 'refs/heads/main');
  if (mainSha === null) throw new Error('main tip missing after the file write');

  const proposed = await signal(room, 'alice', 'PROPOSE_DONE', [
    '--room-sha',
    mainSha,
    '--summary',
    'ready to close',
  ]);
  expect(proposed.code, format(proposed)).toBe(0);
  const verified = await signal(room, 'bob', 'VERIFY_PASS', [
    '--room-sha',
    mainSha,
    '--summary',
    'verified',
  ]);
  expect(verified.code, format(verified)).toBe(0);
  expect(verified.stdout).toContain('status=CLOSING');

  // The two ACKs race; before the seal the content refs and the stream agree.
  await expectRefsAgree(room);

  const handles = [
    start(['signal', '--room', room, '--agent', 'alice', '--type', 'ACK_STOP']),
    start(['signal', '--room', room, '--agent', 'bob', '--type', 'ACK_STOP']),
  ];
  const results = await Promise.all(handles.map((handle) => handle.exited));
  for (const result of results) {
    expect(result.code, format(result)).toBe(0);
    expect(result.stdout).not.toMatch(/^ERR /m);
  }

  const sealedSignals = results.filter((result) =>
    /^SIGNAL ACK_STOP round=1 status=SEALED cursor=[0-9a-f]{7}$/m.test(result.stdout),
  );
  expect(sealedSignals).toHaveLength(1);
  const closingSignals = results.filter((result) =>
    /^SIGNAL ACK_STOP round=1 status=CLOSING cursor=[0-9a-f]{7}$/m.test(result.stdout),
  );
  expect(closingSignals).toHaveLength(1);
  const purges = results.filter((result) =>
    new RegExp(`^SEALED room=${room} purged=true watchers_reaped=\\d+$`, 'm').test(result.stdout),
  );
  expect(purges).toHaveLength(1);

  await waitFor(
    async () => (await registeredRooms()).length === 0 && (await roomDirs()).length === 0,
    { timeoutMs: 10_000, what: 'the sealed room is purged' },
  );
});

it('parallel main writes from two agents keep both files', async () => {
  const { id: room } = await openRoom('file-race', 'alice');
  await joinRoom(room, 'bob');

  const handles = [
    start([
      'file',
      'write',
      '--room',
      room,
      '--agent',
      'alice',
      '--path',
      'shared/alice.md',
      '--body',
      'written by alice',
    ]),
    start([
      'file',
      'write',
      '--room',
      room,
      '--agent',
      'bob',
      '--path',
      'shared/bob.md',
      '--body',
      'written by bob',
    ]),
  ];
  const results = await Promise.all(handles.map((handle) => handle.exited));
  for (const result of results) {
    expect(result.code, format(result)).toBe(0);
    expect(result.stdout).toMatch(/^WROTE \S+ ref=main commit=[0-9a-f]{7} cursor=[0-9a-f]{7}$/m);
  }

  const listing = await run(['file', 'list', '--room', room]);
  expect(listing.code, format(listing)).toBe(0);
  expect(listing.stdout).toContain('FILES ref=main tip=');
  expect(listing.stdout).toContain('count=2');
  expect(listing.stdout).toContain('shared/alice.md');
  expect(listing.stdout).toContain('shared/bob.md');

  for (const fixture of [
    { file: 'shared/alice.md', body: 'written by alice' },
    { file: 'shared/bob.md', body: 'written by bob' },
  ]) {
    const read = await run(['file', 'read', '--room', room, '--path', fixture.file]);
    expect(read.code, format(read)).toBe(0);
    expect(read.stdout).toContain(`FILE ${fixture.file} ref=main`);
    expect(read.stdout).toContain(`1|${fixture.body}`);
  }

  const mainCommits = await revListOldest(room, 'refs/heads/main');
  expect(mainCommits).toHaveLength(2);
  const tree = (await gitText(room, ['ls-tree', '-r', '--name-only', 'refs/heads/main']))
    .split('\n')
    .filter((line) => line !== '');
  expect(tree).toEqual(['shared/alice.md', 'shared/bob.md']);

  const records = await expectRefsAgree(room);
  const files = records.filter((record) => record.kind === 'file');
  expect(files).toHaveLength(2);
  expect(files.map((record) => record.commit).sort()).toEqual(mainCommits.slice().sort());
  expect(files.map((record) => record.ref)).toEqual(['refs/heads/main', 'refs/heads/main']);
  expect(files.map((record) => record.from).sort()).toEqual(['alice', 'bob']);
});

it('a watcher starting while the purge runs exits 0 with SEALED or ROOM_GONE', async () => {
  const handles: CliProcess[] = [];
  try {
    const { id: room } = await openRoom('purge-watch', 'alice');
    await joinRoom(room, 'bob');
    await joinRoom(room, 'carol');
    await joinRoom(room, 'dave', ['--observer']);

    const written = await run([
      'file',
      'write',
      '--room',
      room,
      '--agent',
      'alice',
      '--path',
      'docs/final.md',
      '--body',
      'final body',
    ]);
    expect(written.code, format(written)).toBe(0);
    const mainSha = await revParse(room, 'refs/heads/main');
    if (mainSha === null) throw new Error('main tip missing after the file write');

    const proposed = await signal(room, 'alice', 'PROPOSE_DONE', [
      '--room-sha',
      mainSha,
      '--summary',
      'ready',
    ]);
    expect(proposed.code, format(proposed)).toBe(0);
    const verifiedBob = await signal(room, 'bob', 'VERIFY_PASS', [
      '--room-sha',
      mainSha,
      '--summary',
      'bob checked',
    ]);
    expect(verifiedBob.code, format(verifiedBob)).toBe(0);
    const verifiedCarol = await signal(room, 'carol', 'VERIFY_PASS', [
      '--room-sha',
      mainSha,
      '--summary',
      'carol checked',
    ]);
    expect(verifiedCarol.code, format(verifiedCarol)).toBe(0);
    expect(verifiedCarol.stdout).toContain('status=CLOSING');

    const cursor = await revParse(room, 'refs/moot/stream');
    if (cursor === null) throw new Error('stream tip missing before the watcher starts');
    await expectRefsAgree(room);

    // Watcher one is registered before the seal. Its slower debounce keeps the
    // purge reaping it for ~0.5 s, the window in which watcher two enters.
    const watcherOne = start(
      ['watch', '--room', room, '--agent', 'bob', '--since', cursor, '--timeout', '60'],
      SLOW_WATCH,
    );
    handles.push(watcherOne);
    const watcherPid = watcherOne.proc.pid;
    if (watcherPid === undefined) throw new Error('watcher one has no pid');
    await waitFor(
      async () => {
        const meta = await readMeta(room);
        return meta?.watchers.some((watcher) => watcher.pid === watcherPid) === true;
      },
      { timeoutMs: 10_000, what: 'watcher one registers itself' },
    );

    const ackAlice = await signal(room, 'alice', 'ACK_STOP');
    expect(ackAlice.code, format(ackAlice)).toBe(0);
    expect(ackAlice.stdout).toContain('status=CLOSING');
    const ackBob = await signal(room, 'bob', 'ACK_STOP');
    expect(ackBob.code, format(ackBob)).toBe(0);
    expect(ackBob.stdout).toContain('status=CLOSING');

    // The final ACK lands SEALED and then runs finalizePurge. Its first SIGNAL
    // line marks the moment the purge is running, so watcher two starts here.
    const sealer = start(['signal', '--room', room, '--agent', 'carol', '--type', 'ACK_STOP']);
    handles.push(sealer);
    await waitFor(() => sealer.stdout.includes('status=SEALED'), {
      timeoutMs: 10_000,
      what: 'the final ACK seals the room',
    });
    const watcherTwo = start([
      'watch',
      '--room',
      room,
      '--agent',
      'dave',
      '--since',
      cursor,
      '--timeout',
      '60',
    ]);
    handles.push(watcherTwo);

    const sealResult = await sealer.exited;
    expect(sealResult.code, format(sealResult)).toBe(0);
    expect(sealResult.stdout).toMatch(
      new RegExp(`^SEALED room=${room} purged=true watchers_reaped=\\d+$`, 'm'),
    );

    const one = await watcherOne.exited;
    expect(one.code, format(one)).toBe(0);
    expect(one.stdout).toMatch(
      new RegExp(`^MOOT_SEALED_DO_NOT_REWATCH room=${room} cursor=[0-9a-f]{7}$`, 'm'),
    );

    const two = await watcherTwo.exited;
    expect(two.code, format(two)).toBe(0);
    const first = two.stdout.split('\n')[0] ?? '';
    const sealedLine = new RegExp(`^MOOT_SEALED_DO_NOT_REWATCH room=${room} cursor=[0-9a-f]{7}$`);
    const goneLine = new RegExp(`^MOOT_ROOM_GONE room=${room}$`);
    expect(
      sealedLine.test(first) || goneLine.test(first),
      `watcher two must report SEALED or ROOM_GONE: ${format(two)}`,
    ).toBe(true);

    await waitFor(
      async () => (await registeredRooms()).length === 0 && (await roomDirs()).length === 0,
      { timeoutMs: 10_000, what: 'the room is purged' },
    );
  } finally {
    for (const handle of handles) {
      if (handle.proc.exitCode === null) handle.kill('SIGKILL');
    }
  }
});

it('two simultaneous open calls with the same name create exactly one room', async () => {
  const args = (agent: string): string[] => [
    'open',
    '--name',
    'same-name',
    '--topic',
    'same topic',
    '--spec',
    'same spec',
    '--agent',
    agent,
  ];
  const [first, second] = await Promise.all([run(args('alice')), run(args('bob'))]);
  const results = [first, second];

  const winners = results.filter((result) => result.code === 0);
  const losers = results.filter((result) => result.code !== 0);
  expect(winners).toHaveLength(1);
  expect(losers).toHaveLength(1);

  const winner = /^ROOM (\S+) ACTIVE$/m.exec(winners[0].stdout);
  if (winner === null) throw new Error(`winning open printed no room: ${format(winners[0])}`);
  const room = winner[1];
  expect(losers[0].code).toBe(1);
  expect(losers[0].stdout).toContain(`ERR ROOM_EXISTS room already open: ${room}`);

  const registered = await registeredRooms();
  expect(registered).toHaveLength(1);
  expect(registered[0].id).toBe(room);
  expect(registered[0].name).toBe('same-name');
  expect(await roomDirs()).toEqual([room]);

  const listed = await run(['list', '--q', 'same-name']);
  expect(listed.code, format(listed)).toBe(0);
  expect(listed.stdout).toContain('ROOMS 1');
  expect(listed.stdout).toContain(`MATCH ${room} ACTIVE`);
});

it('list GC racing room creation never removes a live room', async () => {
  const names = Array.from({ length: 6 }, (_, index) => `gc-race-${index}`);
  const calls: Promise<CliResult>[] = [];
  for (const name of names) {
    calls.push(
      run([
        'open',
        '--name',
        name,
        '--topic',
        `topic ${name}`,
        '--spec',
        `spec ${name}`,
        '--agent',
        'alice',
      ]),
    );
    calls.push(run(['list', '--q', name]));
  }
  const results = await Promise.all(calls);

  for (let index = 0; index < names.length; index += 1) {
    const opened = results[index * 2];
    const listed = results[index * 2 + 1];
    expect(opened.code, `open ${names[index]}: ${format(opened)}`).toBe(0);
    expect(listed.code, `list ${names[index]}: ${format(listed)}`).toBe(0);
    expect(listed.stdout).not.toContain('GC removed=');
    expect(listed.stdout.split('\n')[0]).toMatch(/^ROOMS \d+$/);
  }

  const listed = await run(['list', '--no-gc', '--q', 'gc-race']);
  expect(listed.code, format(listed)).toBe(0);
  expect(listed.stdout).toContain('ROOMS 6');
  expect(listed.stdout).toContain('AMBIGUOUS');

  const registered = await registeredRooms();
  expect(registered).toHaveLength(6);
  expect(registered.every((entry) => entry.status === 'ACTIVE')).toBe(true);
  const dirs = await roomDirs();
  expect(dirs).toEqual(registered.map((entry) => entry.id).sort());
  for (const id of dirs) {
    expect((await stat(path.join(roomDir(id), 'meta.json'))).isFile(), `meta.json of ${id}`).toBe(
      true,
    );
  }
});
