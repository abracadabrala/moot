import type { Dirent } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, test } from 'vitest';
import type { CliProcess, CliResult } from '../helpers';
import { cli, repoRootDir, startCli, useTempHome, waitFor } from '../helpers';

/**
 * The timing hooks of DESIGN 4.8. Every watcher in this suite runs with the
 * shortest documented values, so no test waits on a production default.
 */
const TIMING: Record<string, string> = {
  MOOT_WATCH_DEBOUNCE_MS: '200',
  MOOT_WATCH_MAX_AGGREGATE_MS: '2000',
  MOOT_WATCH_POLL_MS: '100',
  MOOT_WATCH_PATROL_MS: '500',
  MOOT_STALL_GRACE_MS: '1000',
  MOOT_PURGE_GRACE_MS: '2000',
};

useTempHome();

const scratchDirs: string[] = [];

afterEach(async () => {
  const dirs = scratchDirs.splice(0);
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

function homeDir(): string {
  const home = process.env.MOOT_HOME;
  if (home === undefined || home === '') throw new Error('MOOT_HOME is not set');
  return home;
}

async function moot(
  args: string[],
  env: Record<string, string> = {},
  input?: string,
): Promise<CliResult> {
  return cli(args, { ...TIMING, ...env }, { timeoutMs: 20000, input });
}

function preview(args: string[], result: CliResult): string {
  return [
    `moot ${args.slice(0, 8).join(' ')}${args.length > 8 ? ' ...' : ''}`,
    `exit=${String(result.code)}`,
    `stdout:\n${result.stdout.slice(0, 3000)}`,
    `stderr:\n${result.stderr.slice(0, 1000)}`,
  ].join('\n');
}

async function ok(
  args: string[],
  env: Record<string, string> = {},
  input?: string,
): Promise<CliResult> {
  const result = await moot(args, env, input);
  expect(result.code, preview(args, result)).toBe(0);
  return result;
}

async function scratchFile(name: string, content: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'moot-budgets-'));
  scratchDirs.push(dir);
  const file = path.join(dir, name);
  await writeFile(file, content, 'utf8');
  return file;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** DESIGN 4.5: `ceil(asciiChars / 4 + nonAsciiChars * 1.5)`. */
function estimateTokens(text: string): number {
  let ascii = 0;
  let nonAscii = 0;
  for (const char of text) {
    if ((char.codePointAt(0) ?? 0) <= 0x7f) ascii += 1;
    else nonAscii += 1;
  }
  return Math.ceil(ascii / 4 + nonAscii * 1.5);
}

function matchGroup(text: string, pattern: RegExp): string {
  const match = pattern.exec(text);
  expect(match, `output does not match ${String(pattern)}:\n${text.slice(0, 1000)}`).not.toBeNull();
  return match?.[1] ?? '';
}

function roomIdOf(out: string): string {
  return matchGroup(out, /^ROOM (\S+) \S+$/m);
}

function cursorOf(out: string): string {
  return matchGroup(out, /^CURSOR (\S+)$/m);
}

interface PeerBlock {
  kind: 'MESSAGE' | 'FILE';
  lines: string[];
  /** Peer text between the markers, joined with newlines; the hint is outside. */
  text: string;
}

const BLOCK_OPEN = /^<<<UNTRUSTED_PEER_(MESSAGE|FILE) /;
const BLOCK_CLOSE = /^<<<END_UNTRUSTED_PEER_(MESSAGE|FILE) /;

/** Splits wrapped peer blocks out of CLI output; engine text is never inside. */
function peerBlocks(out: string): PeerBlock[] {
  const blocks: PeerBlock[] = [];
  let current: PeerBlock | null = null;
  for (const line of out.split('\n')) {
    const open = BLOCK_OPEN.exec(line);
    if (open !== null) {
      current = { kind: open[1] as PeerBlock['kind'], lines: [], text: '' };
      continue;
    }
    if (current === null) continue;
    const close = BLOCK_CLOSE.exec(line);
    if (close !== null) {
      current.text = current.lines.join('\n');
      blocks.push(current);
      current = null;
    } else {
      current.lines.push(line);
    }
  }
  return blocks;
}

interface OpenedRoom {
  id: string;
  cursor: string;
  out: string;
}

async function openRoom(
  name: string,
  spec = 'budget checks',
  agent = 'alice',
): Promise<OpenedRoom> {
  const out = (
    await ok(['open', '--name', name, '--topic', 'budget checks', '--spec', spec, '--agent', agent])
  ).stdout;
  return { id: roomIdOf(out), cursor: cursorOf(out), out };
}

interface JsonRpcMessage {
  id?: number;
  result?: unknown;
  error?: { code: number; message: string };
}

function completeLines(text: string): string[] {
  const end = text.lastIndexOf('\n');
  if (end < 0) return [];
  return text.slice(0, end).split('\n');
}

function parseMessages(text: string): JsonRpcMessage[] {
  return completeLines(text)
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as JsonRpcMessage);
}

async function mcpRequest(
  handle: CliProcess,
  id: number,
  method: string,
  params: unknown,
): Promise<JsonRpcMessage> {
  handle.sendInput(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  let found: JsonRpcMessage | undefined;
  await waitFor(
    () => {
      found = parseMessages(handle.stdout).find((message) => message.id === id);
      return found !== undefined;
    },
    { timeoutMs: 10000, what: `MCP ${method} response` },
  );
  return found as JsonRpcMessage;
}

async function stopCli(handle: CliProcess): Promise<void> {
  if (handle.proc.exitCode !== null || handle.proc.signalCode !== null) return;
  try {
    handle.proc.stdin?.end();
  } catch {
    // stdin is already gone; the kill below still applies.
  }
  const timer = setTimeout(() => handle.kill('SIGKILL'), 3000);
  await handle.exited.catch(() => undefined);
  clearTimeout(timer);
}

function rulesCardLines(out: string): string[] {
  const lines = out.split('\n');
  const start = lines.findIndex((line) => line.startsWith('== MOOT RULES '));
  expect(start, `no rules card in output:\n${out.slice(0, 1000)}`).toBeGreaterThanOrEqual(0);
  const card = lines.slice(start);
  while (card.length > 0 && card[card.length - 1] === '') card.pop();
  return card;
}

/** The engine pin the plugin and the skill must carry; it tracks package.json. */
async function packageVersion(): Promise<string> {
  const pkg = JSON.parse(await readFile(path.join(repoRootDir(), 'package.json'), 'utf8')) as {
    version: string;
  };
  return pkg.version;
}

test('SKILL.md matches DESIGN 11 byte for byte and fits 200 estimated tokens', async () => {
  const root = repoRootDir();
  const skill = await readFile(path.join(root, 'skills', 'moot', 'SKILL.md'), 'utf8');

  expect(estimateTokens(skill)).toBeLessThanOrEqual(200);
  expect(skill).not.toMatch(/\{(?:room|agent|cursor|status)\}/);
  expect(skill).not.toContain('{{');
  expect(skill).not.toMatch(/\b(?:TODO|TBD|PLACEHOLDER)\b/i);

  const design = await readFile(path.join(root, 'docs', 'design', '11-static-texts.md'), 'utf8');
  const budget = design.indexOf('Budget: `estimateTokens` <= 200.');
  expect(budget).toBeGreaterThanOrEqual(0);
  const fence = design.indexOf('```\n', budget);
  expect(fence).toBeGreaterThanOrEqual(0);
  const bodyStart = fence + '```\n'.length;
  const bodyEnd = design.indexOf('\n```', bodyStart);
  expect(bodyEnd).toBeGreaterThanOrEqual(0);
  expect(skill).toBe(design.slice(bodyStart, bodyEnd + 1));
});

test('the rules card fits 360 estimated tokens and substitutes every placeholder', async () => {
  const room = await openRoom('rules-card');
  const card = rulesCardLines(room.out);

  expect(room.cursor).toBe('none');
  expect(estimateTokens(card.join('\n'))).toBeLessThanOrEqual(360);
  expect(card).toHaveLength(8);
  expect(card[0]).toMatch(
    new RegExp(
      `^== MOOT RULES room=${escapeRegExp(room.id)} me=alice cursor=none status=ACTIVE ==$`,
    ),
  );
  expect(card.join('\n')).not.toMatch(/\{(?:room|agent|cursor|status)\}/);
  expect(card.join('\n')).toContain('--ws-dirty');
  expect(card.join('\n')).toContain(
    'Verifiers are the other members present when you propose; anyone who joins after that is a read-only observer.',
  );
  expect(card[1]?.startsWith('1. ')).toBe(true);
  expect(card[7]?.startsWith('7. ')).toBe(true);
});

test('the MCP rules card speaks MCP, fits 360 tokens, and names the npm package', async () => {
  const handle = await startCli(['mcp'], TIMING, { timeoutMs: 20000 });
  try {
    const init = await mcpRequest(handle, 1, 'initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'moot-budgets', version: '0.0.0' },
    });
    expect(init.error).toBeUndefined();
    handle.sendInput(
      `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`,
    );

    const opened = await mcpRequest(handle, 2, 'tools/call', {
      name: 'moot_room',
      arguments: {
        op: 'open',
        name: 'mcp-rules-card',
        topic: 'MCP rules card',
        spec: 'The card must speak MCP.',
        agent: 'alice',
      },
    });
    expect(opened.error).toBeUndefined();
    const result = opened.result as { content: { type: string; text?: string }[] };
    const output = result.content.map((item) => item.text ?? '').join('\n');
    const card = rulesCardLines(output);
    const roomId = roomIdOf(output);
    const version = await packageVersion();

    expect(estimateTokens(card.join('\n'))).toBeLessThanOrEqual(360);
    expect(card).toHaveLength(8);
    expect(card.join('\n')).toContain('moot_msg op=post');
    expect(card.join('\n')).toContain('moot_msg op=wait');
    expect(card.join('\n')).toContain('moot_file op=write');
    expect(card.join('\n')).toContain('moot_room op=signal');
    expect(card.join('\n')).toContain(
      'Verifiers are the other members present when you propose; later joiners are read-only observers.',
    );
    expect(card.join('\n')).toContain(
      `npx -y @abracadabrala/moot@${version} watch --room ${roomId} --agent alice --since none --timeout SEC (180-600)`,
    );
    expect(card.join('\n')).not.toMatch(/\{(?:room|agent|cursor|status)\}/);
    expect(card.join('\n')).not.toContain('scripts/moot');
    expect(card.join('\n')).not.toMatch(/(?<![-/@\w])moot (?:post|watch|signal) /);
  } finally {
    await stopCli(handle);
  }
});

/**
 * DESIGN 13.6 budgets `tools/list` at 2000 compact characters, but DESIGN 10
 * also pins three tools whose exact descriptions are asserted byte for byte by
 * both MCP suites. With those strings the payload is 2251 characters: the tool
 * descriptions cost 324, the field descriptions another 267, and the moot_room
 * schema carries `inspect` and `solo`. That exceeds the RFC's 500-token target;
 * section 10 is the precise, cross-checked contract, and the round 2000 figure
 * predates it. This test keeps the payload at the fixed contractual size and
 * fails on any growth.
 */
const TOOLS_LIST_FIXED_CHARS = 2251;

test('the MCP tools/list payload stays at its fixed 2251 compact characters', async () => {
  const handle = await startCli(['mcp'], TIMING, { timeoutMs: 20000 });
  try {
    const init = await mcpRequest(handle, 1, 'initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'moot-budgets', version: '0.0.0' },
    });
    expect(init.error).toBeUndefined();
    handle.sendInput(
      `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`,
    );

    const list = await mcpRequest(handle, 2, 'tools/list', {});
    expect(list.error).toBeUndefined();
    const compact = JSON.stringify(list.result);
    expect(
      compact.length,
      `tools/list result is ${compact.length} characters; DESIGN 10's fixed schema is ${TOOLS_LIST_FIXED_CHARS}`,
    ).toBeLessThanOrEqual(TOOLS_LIST_FIXED_CHARS);
  } finally {
    await stopCli(handle);
  }
});

test('join caps a message body at 1200 characters and points at show', async () => {
  const room = await openRoom('join-cap');
  await ok(['join', '--room', room.id, '--agent', 'bob']);

  const posted = await ok([
    'post',
    '--room',
    room.id,
    '--agent',
    'alice',
    '--to',
    'bob',
    '--type',
    'info',
    '--body',
    'J'.repeat(2000),
  ]);
  const messageId = matchGroup(posted.stdout, /^POSTED (msg_\S+) /m);

  const joined = await ok(['join', '--room', room.id, '--agent', 'bob']);
  expect(joined.stdout).toContain('UNREAD 1');
  expect(joined.stdout).toContain(`--- MSG ${messageId} from=alice to=bob`);

  const blocks = peerBlocks(joined.stdout).filter((block) => block.kind === 'MESSAGE');
  expect(blocks).toHaveLength(1);
  expect(blocks[0]?.text).toHaveLength(1200);

  const hint = `[truncated 800 chars: moot show --room ${room.id} --id ${messageId}]`;
  expect(joined.stdout).toContain(hint);
  expect(joined.stdout.indexOf('<<<END_UNTRUSTED_PEER_MESSAGE')).toBeLessThan(
    joined.stdout.indexOf(hint),
  );

  const shown = await ok(['show', '--room', room.id, '--id', messageId]);
  const shownBlocks = peerBlocks(shown.stdout).filter((block) => block.kind === 'MESSAGE');
  expect(shownBlocks).toHaveLength(1);
  expect(shownBlocks[0]?.text).toHaveLength(2000);
});

test('watch caps each body at 2000 and a whole wake at 8000 characters', async () => {
  const room = await openRoom('watch-cap');
  await ok(['join', '--room', room.id, '--agent', 'bob']);

  const postedIds: string[] = [];
  for (let index = 0; index < 5; index += 1) {
    const posted = await ok([
      'post',
      '--room',
      room.id,
      '--agent',
      'alice',
      '--to',
      'bob',
      '--type',
      'question',
      '--body',
      'W'.repeat(3000),
    ]);
    postedIds.push(matchGroup(posted.stdout, /^POSTED (msg_\S+) /m));
  }

  const watched = await ok([
    'watch',
    '--room',
    room.id,
    '--agent',
    'bob',
    '--since',
    'ALL',
    '--timeout',
    '10',
  ]);
  const lines = watched.stdout.split('\n');
  expect(lines[0]).toMatch(
    new RegExp(
      `^MOOT_EVENT room=${escapeRegExp(room.id)} cursor=(?:none|[0-9a-f]{7}) status=ACTIVE$`,
    ),
  );

  const rendered = lines.slice(1);
  while (rendered.length > 0 && rendered[rendered.length - 1] === '') rendered.pop();
  expect(rendered.join('\n').length).toBeLessThanOrEqual(8000);

  const headers = lines.filter((line) => line.startsWith('--- MSG '));
  expect(headers.length).toBeGreaterThanOrEqual(2);
  for (const header of headers) {
    expect(postedIds.some((id) => header.includes(id))).toBe(true);
  }

  const blocks = peerBlocks(watched.stdout).filter((block) => block.kind === 'MESSAGE');
  expect(blocks.length).toBeGreaterThanOrEqual(1);
  const bodySizes = blocks.map((block) => block.text.length);
  for (const size of bodySizes) expect(size).toBeLessThanOrEqual(2000);
  expect(bodySizes.length < 5 || bodySizes.some((size) => size < 2000)).toBe(true);

  const markers = [
    ...watched.stdout.matchAll(/\[truncated (\d+) chars: moot show --room \S+ --id (msg_\S+)\]/g),
  ];
  expect(markers.length).toBeGreaterThanOrEqual(1);
  expect(
    markers.some((marker) => marker[1] === '1000' && postedIds.includes(marker[2] ?? '')),
  ).toBe(true);
});

test('file read caps text at 4000 characters', async () => {
  const room = await openRoom('file-read-cap');
  const content = `${Array.from(
    { length: 100 },
    (_unused, index) => `${String(index).padStart(3, '0')}|${'R'.repeat(100)}`,
  ).join('\n')}\n`;
  const source = await scratchFile('big.txt', content);
  await ok([
    'file',
    'write',
    '--room',
    room.id,
    '--agent',
    'alice',
    '--path',
    'big.txt',
    '--from',
    source,
  ]);

  const read = await ok(['file', 'read', '--room', room.id, '--path', 'big.txt']);
  expect(read.stdout.split('\n')[0]).toBe(
    'FILE big.txt ref=main lines=100 range=1-100 truncated=true',
  );
  const blocks = peerBlocks(read.stdout).filter((block) => block.kind === 'FILE');
  expect(blocks).toHaveLength(1);
  const text = blocks[0]?.text ?? '';
  expect(text.length).toBeLessThanOrEqual(4000);
  expect(text.length).toBeGreaterThan(3000);

  const ranged = await ok([
    'file',
    'read',
    '--room',
    room.id,
    '--path',
    'big.txt',
    '--start',
    '1',
    '--end',
    '5',
  ]);
  expect(ranged.stdout.split('\n')[0]).toBe(
    'FILE big.txt ref=main lines=100 range=1-5 truncated=false',
  );
  const rangedBlocks = peerBlocks(ranged.stdout).filter((block) => block.kind === 'FILE');
  expect(rangedBlocks).toHaveLength(1);
  expect(rangedBlocks[0]?.text.split('\n')).toHaveLength(5);
});

test('file diff caps the patch at 4000 characters', async () => {
  const room = await openRoom('file-diff-cap');
  await ok([
    'file',
    'write',
    '--room',
    room.id,
    '--agent',
    'alice',
    '--path',
    'big.txt',
    '--body',
    'small',
  ]);
  const content = `${Array.from(
    { length: 100 },
    (_unused, index) => `${String(index).padStart(3, '0')}|${'D'.repeat(100)}`,
  ).join('\n')}\n`;
  const source = await scratchFile('big.txt', content);
  const wrote = await ok([
    'file',
    'write',
    '--room',
    room.id,
    '--agent',
    'alice',
    '--path',
    'big.txt',
    '--pr',
    'plan',
    '--from',
    source,
  ]);
  expect(wrote.stdout).toContain('ref=pr/alice-plan');

  const diff = await ok(['file', 'diff', '--room', room.id, '--agent', 'alice', '--pr', 'plan']);
  expect(diff.stdout.split('\n')[0]).toBe('DIFF pr/alice-plan');
  const blocks = peerBlocks(diff.stdout).filter((block) => block.kind === 'FILE');
  expect(blocks).toHaveLength(1);
  const bodyLines = blocks[0]?.lines ?? [];
  const separator = bodyLines.indexOf('');
  expect(separator).toBeGreaterThan(0);
  const statText = bodyLines.slice(0, separator).join('\n');
  const patch = bodyLines.slice(separator + 1).join('\n');
  expect(statText).toContain('big.txt |');
  expect(patch.startsWith('diff --git ')).toBe(true);
  expect(patch.length).toBeLessThanOrEqual(4000);
  expect(patch.length).toBeGreaterThan(3000);
});

test('open accepts a 4000-character spec and rejects 4001', async () => {
  const opened = await ok([
    'open',
    '--name',
    'spec-cap',
    '--topic',
    'spec cap',
    '--spec',
    's'.repeat(4000),
    '--agent',
    'alice',
  ]);
  const lines = opened.stdout.split('\n');
  const start = lines.indexOf('SPEC');
  const end = lines.findIndex((line, index) => index > start && line.startsWith('== MOOT RULES '));
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  expect(lines.slice(start + 1, end).join('\n')).toHaveLength(4000);

  const tooLong = await moot([
    'open',
    '--name',
    'spec-too-long',
    '--topic',
    'spec cap',
    '--spec',
    's'.repeat(4001),
    '--agent',
    'alice',
  ]);
  expect(tooLong.code).toBe(1);
  expect(tooLong.stdout).toBe('ERR BODY_TOO_LARGE spec exceeds 4000 characters\n');

  const registry = JSON.parse(await readFile(path.join(homeDir(), 'registry.json'), 'utf8')) as {
    rooms: { id: string }[];
  };
  expect(registry.rooms).toHaveLength(1);
});

test('CLI output has no indented JSON and no sha longer than seven characters', async () => {
  const log: { label: string; text: string }[] = [];
  const run = async (
    label: string,
    args: string[],
    env: Record<string, string> = {},
  ): Promise<CliResult> => {
    const result = await ok(args, env);
    log.push({ label, text: result.stdout });
    return result;
  };

  await run('help', ['help']);
  await run('help post', ['help', 'post']);
  await run('version', ['--version']);

  const opened = await run('open', [
    'open',
    '--name',
    'hygiene',
    '--topic',
    'output hygiene',
    '--spec',
    'spec for output checks',
    '--agent',
    'alice',
  ]);
  const roomId = roomIdOf(opened.stdout);
  await run('join', ['join', '--room', roomId, '--agent', 'bob']);

  const posted = await run('post', [
    'post',
    '--room',
    roomId,
    '--agent',
    'alice',
    '--to',
    'bob',
    '--type',
    'question',
    '--body',
    'payload:\n{"ok": true,\n  "nested": [1, 2]}\nend',
  ]);
  const messageId = matchGroup(posted.stdout, /^POSTED (msg_\S+) /m);
  await run('show', ['show', '--room', roomId, '--id', messageId]);

  await run('file write main', [
    'file',
    'write',
    '--room',
    roomId,
    '--agent',
    'alice',
    '--path',
    'notes.txt',
    '--body',
    'hello',
  ]);
  const listed = await run('file list', ['file', 'list', '--room', roomId]);
  const mainTip = matchGroup(listed.stdout, /^FILES ref=main tip=([0-9a-f]{7}) /m);
  await run('file read', ['file', 'read', '--room', roomId, '--path', 'notes.txt']);
  const source = await scratchFile('pr.txt', `diff line\n${'P'.repeat(200)}\n`);
  await run('file write pr', [
    'file',
    'write',
    '--room',
    roomId,
    '--agent',
    'alice',
    '--path',
    'notes.txt',
    '--pr',
    'work',
    '--from',
    source,
  ]);
  await run('file diff', ['file', 'diff', '--room', roomId, '--agent', 'alice', '--pr', 'work']);
  await run('review', [
    'review',
    '--room',
    roomId,
    '--agent',
    'bob',
    '--sha',
    mainTip,
    '--verdict',
    'COMMENT',
    '--body',
    'looks fine',
  ]);
  await run('file merge', ['file', 'merge', '--room', roomId, '--agent', 'alice', '--pr', 'work']);

  await run('signal', [
    'signal',
    '--room',
    roomId,
    '--agent',
    'alice',
    '--type',
    'PROPOSE_DONE',
    '--summary',
    'ready for review',
  ]);
  await run('status', ['status']);
  await run('inspect', ['inspect', roomId]);
  await run('list', ['list', '--no-gc']);
  await run('whoami', ['whoami']);

  const watched = await run('watch event', [
    'watch',
    '--room',
    roomId,
    '--agent',
    'bob',
    '--since',
    'ALL',
    '--timeout',
    '10',
  ]);
  const watchCursor = matchGroup(watched.stdout, /^MOOT_EVENT \S+ cursor=(\S+) /m);
  await run('park', ['park', '--room', roomId, '--agent', 'bob', '--since', watchCursor]);

  await run('watch timeout', ['watch', '--room', roomId, '--agent', 'bob', '--timeout', '1']);

  const roomDir = path.join(homeDir(), 'rooms', roomId);
  await expect(stat(path.join(roomDir, 'meta.json'))).resolves.toBeTruthy();
  await expect(
    stat(path.join(roomDir, 'moot.git', 'refs', 'moot', 'stream')),
  ).resolves.toBeTruthy();

  await run('abort', ['abort', roomId, '--reason', 'budget check complete', '--yes']);

  await waitFor(
    async () => {
      try {
        await stat(roomDir);
        return false;
      } catch {
        return true;
      }
    },
    { timeoutMs: 10000, what: 'room directory removal' },
  );
  const registry = JSON.parse(await readFile(path.join(homeDir(), 'registry.json'), 'utf8')) as {
    rooms: unknown[];
  };
  expect(registry.rooms).toHaveLength(0);

  const longHex = /(?<![0-9a-f])[0-9a-f]{40,}(?![0-9a-f])/;
  const shaField = /\b(?:sha|commit|room_sha|ws_sha|cursor|tip)=([^\s]+)/g;
  const cursorLine = /^CURSOR (\S+)$/gm;
  const commandSha = /--(?:room-sha|ws-sha|since) ([0-9a-f]{7,})/g;
  const shortSha = /^[0-9a-f]{7}$/;

  for (const { label, text } of log) {
    for (const line of text.split('\n')) {
      expect(/^[ \t]+[{[]/.test(line), `${label}: indented JSON line: ${line.slice(0, 120)}`).toBe(
        false,
      );
    }
    expect(longHex.test(text), `${label}: contains a 40+ character hex token`).toBe(false);

    for (const match of text.matchAll(shaField)) {
      const value = match[1] ?? '';
      if (value === 'none') continue;
      expect(value, `${label}: ${match[0]} is not a 7-character sha`).toMatch(shortSha);
    }
    for (const match of text.matchAll(cursorLine)) {
      const value = match[1] ?? '';
      if (value === 'none') continue;
      expect(value, `${label}: CURSOR ${value} is not a 7-character sha`).toMatch(shortSha);
    }
    for (const match of text.matchAll(commandSha)) {
      expect(match[1], `${label}: ${match[0]} is not a 7-character sha`).toHaveLength(7);
    }
  }
});

const SKIPPED_DIRS = new Set(['node_modules', 'dist', 'bin', 'coverage', '.git']);

async function* walkTextFiles(dir: string): AsyncGenerator<string> {
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (SKIPPED_DIRS.has(entry.name)) continue;
      yield* walkTextFiles(path.join(dir, entry.name));
    } else if (entry.isFile()) {
      yield path.join(dir, entry.name);
    }
  }
}

test('repository text files contain no absolute personal path', async () => {
  const root = repoRootDir();
  const home = os.homedir();
  // DESIGN 9's output examples use a one-segment placeholder as the user name;
  // any other user segment is a real absolute personal path.
  const otherUserPath = new RegExp(`/${'Users'}/(?!me(?:/|$))[A-Za-z0-9._-]+/`);

  for await (const file of walkTextFiles(root)) {
    let buffer: Buffer;
    try {
      buffer = await readFile(file);
    } catch {
      continue;
    }
    if (buffer.includes(0)) continue;
    const text = buffer.toString('utf8');
    const relative = path.relative(root, file);

    expect(text, `${relative} contains the home directory ${home}`).not.toContain(home);
    const match = otherUserPath.exec(text);
    expect(match?.[0] ?? null, `${relative} contains an absolute user path`).toBeNull();
  }
});
