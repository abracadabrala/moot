import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cliEntryPath, useTempHome } from '../helpers';

interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: string;
    additionalProperties: boolean;
    required: string[];
    properties: Record<string, { type?: string; enum?: string[]; description?: string }>;
  };
}

interface ToolResult {
  content: { type: string; text?: string }[];
  isError?: boolean;
}

interface JsonRpcResponse {
  id?: number;
  result?: unknown;
  error?: { code: number; message: string };
}

interface Pending {
  resolve: (response: JsonRpcResponse) => void;
  reject: (error: Error) => void;
}

const REQUEST_TIMEOUT_MS = 20_000;

class McpClient {
  private readonly proc: ChildProcess;
  private buffer = '';
  private readonly pending = new Map<number, Pending>();
  private nextId = 0;
  readonly stderr: string[] = [];

  constructor(home: string) {
    this.proc = spawn(process.execPath, [cliEntryPath(), 'mcp'], {
      env: { ...process.env, MOOT_HOME: home },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.proc.stdout?.setEncoding('utf8');
    this.proc.stdout?.on('data', (chunk: string) => {
      this.onData(chunk);
    });
    this.proc.stderr?.setEncoding('utf8');
    this.proc.stderr?.on('data', (chunk: string) => {
      this.stderr.push(chunk);
    });
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    for (;;) {
      const newline = this.buffer.indexOf('\n');
      if (newline < 0) break;
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (line.trim() === '') continue;
      const message = JSON.parse(line) as JsonRpcResponse;
      if (message.id === undefined) continue;
      const pending = this.pending.get(message.id);
      if (pending === undefined) continue;
      this.pending.delete(message.id);
      pending.resolve(message);
    }
  }

  request(method: string, params: unknown): Promise<JsonRpcResponse> {
    const id = ++this.nextId;
    return new Promise<JsonRpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request timed out: ${method}`));
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(id, {
        resolve: (response) => {
          clearTimeout(timer);
          resolve(response);
        },
        reject,
      });
      this.proc.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  notify(method: string, params?: unknown): void {
    const message: Record<string, unknown> = { jsonrpc: '2.0', method };
    if (params !== undefined) message.params = params;
    this.proc.stdin?.write(`${JSON.stringify(message)}\n`);
  }

  async initialize(): Promise<void> {
    const response = await this.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'moot-mcp-test', version: '0.0.0' },
    });
    expect(response.error).toBeUndefined();
    this.notify('notifications/initialized');
  }

  async listTools(): Promise<ToolDefinition[]> {
    const response = await this.request('tools/list', {});
    expect(response.error).toBeUndefined();
    return (response.result as { tools: ToolDefinition[] }).tools;
  }

  async call(name: string, args: Record<string, unknown>): Promise<ToolResult> {
    const response = await this.request('tools/call', { name, arguments: args });
    expect(response.error).toBeUndefined();
    return response.result as ToolResult;
  }

  async close(): Promise<void> {
    if (this.proc.exitCode !== null || this.proc.signalCode !== null) return;
    this.proc.kill('SIGTERM');
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.proc.kill('SIGKILL');
        resolve();
      }, 2_000);
      this.proc.on('close', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

function text(result: ToolResult): string {
  return result.content.map((item) => item.text ?? '').join('\n');
}

function expectOk(result: ToolResult): string {
  expect(result.isError ?? false).toBe(false);
  return text(result);
}

function roomIdOf(output: string): string {
  const match = /^ROOM (\S+)/m.exec(output);
  expect(match).not.toBeNull();
  return match?.[1] ?? '';
}

function messageIdOf(output: string): string {
  const match = /^POSTED (msg_\S+)/m.exec(output);
  expect(match).not.toBeNull();
  return match?.[1] ?? '';
}

function commitOf(output: string): string {
  const match = /commit=([0-9a-f]+)/.exec(output);
  expect(match).not.toBeNull();
  return match?.[1] ?? '';
}

function cursorOf(output: string): string {
  const match = /^CURSOR (\S+)/m.exec(output);
  expect(match).not.toBeNull();
  return match?.[1] ?? '';
}

useTempHome();

const exec = promisify(execFile);
const workspaceDirs: string[] = [];

afterEach(async () => {
  for (const dir of workspaceDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function dirtyWorkspace(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'moot-mcp-ws-'));
  workspaceDirs.push(dir);
  await exec('git', ['-C', dir, 'init', '-q', '-b', 'main']);
  await writeFile(path.join(dir, 'base.txt'), 'base\n');
  await exec('git', ['-C', dir, 'add', 'base.txt']);
  await exec('git', [
    '-C',
    dir,
    '-c',
    'user.name=test',
    '-c',
    'user.email=test@local',
    'commit',
    '-q',
    '-m',
    'base',
  ]);
  await writeFile(path.join(dir, 'uncommitted.txt'), 'dirty\n');
  return dir;
}

describe('mcp server', () => {
  let client: McpClient | undefined;

  beforeEach(async () => {
    const home = process.env.MOOT_HOME;
    if (home === undefined) throw new Error('useTempHome did not set MOOT_HOME');
    client = new McpClient(home);
    await client.initialize();
  });

  afterEach(async () => {
    await client?.close();
    client = undefined;
  });

  function mcp(): McpClient {
    if (client === undefined) throw new Error('client is not initialized');
    return client;
  }

  it('lists the three static tools byte-identically, also with two rooms open', async () => {
    const first = await mcp().listTools();
    const second = await mcp().listTools();
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));

    expect(first.map((tool) => tool.name)).toEqual(['moot_room', 'moot_msg', 'moot_file']);
    expect(first[0]?.description).toBe(
      'Moot rooms: list, open, join, inspect, signal (PROPOSE_DONE/VERIFY_PASS/VERIFY_REJECT/ACK_STOP).',
    );
    expect(first[1]?.description).toBe(
      'Moot messages: post, show, review, wait (blocks briefly), park (OS notification on the next relevant event).',
    );
    expect(first[2]?.description).toBe(
      'Moot room files: list, read (line range), write, diff, merge, export.',
    );

    const opEnums = first.map((tool) => tool.inputSchema.properties.op?.enum);
    expect(opEnums).toEqual([
      ['list', 'open', 'join', 'inspect', 'signal'],
      ['post', 'show', 'review', 'wait', 'park'],
      ['list', 'read', 'write', 'diff', 'merge', 'export'],
    ]);
    for (const tool of first) {
      expect(tool.inputSchema.type).toBe('object');
      expect(tool.inputSchema.additionalProperties).toBe(false);
      expect(tool.inputSchema.required).toEqual(['op']);
      expect(tool.inputSchema.properties.op?.description).toBe('Operation to perform.');
    }
    expect(first[1]?.inputSchema.properties.since?.description).toBe(
      'Cursor from the last join or watch.',
    );
    expect(first[2]?.inputSchema.properties.pr?.description).toBe(
      'PR branch slug, without the agent prefix.',
    );
    expect(first[2]?.inputSchema.properties.ref?.description).toBe('main or pr/<agent>-<slug>.');

    expect(first[0]?.inputSchema.properties.observer?.type).toBe('boolean');
    expect(first[0]?.inputSchema.properties.dormant?.type).toBe('boolean');
    expect(first[0]?.inputSchema.properties.ws_dirty?.type).toBe('boolean');
    expect(first[0]?.inputSchema.properties.solo?.type).toBe('boolean');
    expect(first[1]?.inputSchema.properties.reply?.type).toBe('boolean');
    expect(first[1]?.inputSchema.properties.notify?.type).toBe('boolean');
    expect(first[1]?.inputSchema.properties.timeout?.type).toBe('integer');
    expect(first[2]?.inputSchema.properties.start?.type).toBe('integer');
    expect(first[2]?.inputSchema.properties.end?.type).toBe('integer');
    expect(first[2]?.inputSchema.properties.force?.type).toBe('boolean');
    expect(first[0]?.inputSchema.properties.room?.type).toBe('string');

    const roomA = roomIdOf(
      expectOk(
        await mcp().call('moot_room', {
          op: 'open',
          name: 'schema-one',
          topic: 'first',
          spec: 'First room',
          agent: 'alice',
        }),
      ),
    );
    const roomB = roomIdOf(
      expectOk(
        await mcp().call('moot_room', {
          op: 'open',
          name: 'schema-two',
          topic: 'second',
          spec: 'Second room',
          agent: 'bob',
        }),
      ),
    );
    expect(roomA).not.toBe(roomB);

    const third = await mcp().listTools();
    const fourth = await mcp().listTools();
    expect(JSON.stringify(third)).toBe(JSON.stringify(first));
    expect(JSON.stringify(fourth)).toBe(JSON.stringify(first));
  });

  it('routes list, open, join, post, file write, file read and signal through the commands', async () => {
    const opened = expectOk(
      await mcp().call('moot_room', {
        op: 'open',
        name: 'mcp-flow',
        topic: 'mcp integration',
        spec: 'Exercise every MCP routing path.',
        agent: 'alice',
        role: 'architect',
      }),
    );
    expect(opened).toContain('ROOM ');
    expect(opened).toContain('ACTIVE');
    expect(opened).toContain('== MOOT RULES');
    const room = roomIdOf(opened);
    const openCursor = cursorOf(opened);
    expect(opened).toContain(
      `NEXT: you are the only member: wait for a peer (moot_msg op=wait (room, since=${openCursor}, timeout=50)); if none joins, tell the human.`,
    );

    const listed = expectOk(await mcp().call('moot_room', { op: 'list' }));
    expect(listed).toContain('ROOMS 1');
    expect(listed).toContain(`MATCH ${room} ACTIVE`);

    const joined = expectOk(
      await mcp().call('moot_room', { op: 'join', room, agent: 'bob', role: 'worker' }),
    );
    expect(joined).toContain(`ROOM ${room} ACTIVE`);
    expect(joined).toContain('bob(worker,reviewer');
    expect(joined).toContain(
      `NEXT: answer what needs an answer, then wait (moot_msg op=wait (room, since=${cursorOf(joined)}, timeout=50)).`,
    );

    const posted = expectOk(
      await mcp().call('moot_msg', {
        op: 'post',
        room,
        agent: 'alice',
        to: 'all',
        type: 'info',
        body: 'hello from mcp',
      }),
    );
    expect(posted).toContain('POSTED ');
    expect(posted).toContain('hop=1/8');
    expect(posted).toContain(
      `NEXT: wait for a reply: moot_msg op=wait (room, since=${/cursor=([0-9a-f]{7})/.exec(posted)?.[1] ?? ''}, timeout=50)`,
    );
    const message = messageIdOf(posted);

    const shown = expectOk(await mcp().call('moot_msg', { op: 'show', room, id: message }));
    expect(shown).toContain('hello from mcp');
    expect(shown).toContain('UNTRUSTED_PEER_MESSAGE');

    const wrote = expectOk(
      await mcp().call('moot_file', {
        op: 'write',
        room,
        agent: 'alice',
        path: 'notes/plan.md',
        content: 'line one\nline two\n',
      }),
    );
    expect(wrote).toContain('WROTE notes/plan.md ref=main commit=');
    expect(wrote).toContain(
      'NEXT: when your part is done: moot_room op=signal (room, type=PROPOSE_DONE, room_sha, summary)',
    );
    const commit = commitOf(wrote);

    const read = expectOk(
      await mcp().call('moot_file', { op: 'read', room, path: 'notes/plan.md' }),
    );
    expect(read).toContain('FILE notes/plan.md ref=main lines=2 range=1-2 truncated=false');
    expect(read).toContain('1|line one');
    expect(read).toContain('2|line two');

    const filed = expectOk(await mcp().call('moot_file', { op: 'list', room }));
    expect(filed).toContain('FILES ref=main');
    expect(filed).toContain('notes/plan.md');

    const signalled = expectOk(
      await mcp().call('moot_room', {
        op: 'signal',
        room,
        agent: 'alice',
        type: 'PROPOSE_DONE',
        room_sha: commit,
        summary: 'work is done',
      }),
    );
    expect(signalled).toContain('SIGNAL PROPOSE_DONE round=1 room_sha=');
    expect(signalled).toContain('status=VERIFYING');
    expect(signalled).toContain('NEED_VERIFY bob');

    const duplicate = expectOk(
      await mcp().call('moot_msg', {
        op: 'post',
        room,
        agent: 'alice',
        to: 'all',
        type: 'info',
        body: 'hello from mcp',
        id: message,
      }),
    );
    expect(duplicate).toContain(`DUPLICATE ${message}`);
  });

  it('maps the signal op ws_dirty field to --ws-dirty', async () => {
    const workspace = await dirtyWorkspace();
    const opened = expectOk(
      await mcp().call('moot_room', {
        op: 'open',
        name: 'mcp-dirty-workspace',
        topic: 'dirty workspace',
        spec: 'Propose an inexact snapshot.',
        agent: 'alice',
        workspace,
      }),
    );
    const room = roomIdOf(opened);
    expectOk(await mcp().call('moot_room', { op: 'join', room, agent: 'bob' }));

    const refused = await mcp().call('moot_room', {
      op: 'signal',
      room,
      agent: 'alice',
      type: 'PROPOSE_DONE',
      summary: 'done',
    });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toMatch(/^ERR WS_DIRTY /);

    const proposed = expectOk(
      await mcp().call('moot_room', {
        op: 'signal',
        room,
        agent: 'alice',
        type: 'PROPOSE_DONE',
        summary: 'done',
        ws_dirty: true,
      }),
    );
    expect(proposed).toContain('SIGNAL PROPOSE_DONE');
    expect(proposed).toContain('status=VERIFYING');
    expect(proposed).toContain('ws_dirty=true');
  });

  it('returns tool errors as ERR lines with isError', async () => {
    const opened = expectOk(
      await mcp().call('moot_room', {
        op: 'open',
        name: 'mcp-errors',
        topic: 'errors',
        spec: 'Error paths.',
        agent: 'alice',
      }),
    );
    const room = roomIdOf(opened);

    const unknownMessage = await mcp().call('moot_msg', {
      op: 'show',
      room,
      id: 'msg_00000000000000000000000000',
    });
    expect(unknownMessage.isError).toBe(true);
    expect(text(unknownMessage)).toMatch(/^ERR UNKNOWN_TARGET /);

    const missingRoom = await mcp().call('moot_room', {
      op: 'join',
      room: '20261206-does-not-exist',
      agent: 'bob',
    });
    expect(missingRoom.isError).toBe(true);
    expect(text(missingRoom)).toMatch(/^ERR ROOM_NOT_FOUND /);

    const largeBody = await mcp().call('moot_msg', {
      op: 'post',
      room,
      agent: 'alice',
      to: 'all',
      type: 'info',
      body: 'x'.repeat(70_000),
    });
    expect(largeBody.isError).toBe(true);
    expect(text(largeBody)).toMatch(/^ERR BODY_TOO_LARGE /);

    const invalidRoom = await mcp().call('moot_file', { op: 'list', room: '../../etc' });
    expect(invalidRoom.isError).toBe(true);
    expect(text(invalidRoom)).toMatch(/^ERR BAD_ROOM_ID /);
  });

  it('accepts since none and reports cursor=none on an empty room', async () => {
    const opened = expectOk(
      await mcp().call('moot_room', {
        op: 'open',
        name: 'mcp-none',
        topic: 'none cursor',
        spec: 'The empty stream cursor is valid.',
        agent: 'alice',
      }),
    );
    const room = roomIdOf(opened);
    const waited = expectOk(
      await mcp().call('moot_msg', {
        op: 'wait',
        room,
        agent: 'alice',
        since: 'none',
        timeout: 1,
      }),
    );
    expect(waited).toMatch(/^MOOT_IDLE_TIMEOUT room=\S+ cursor=none status=ACTIVE waited=\d+s$/m);
    expect(waited).toContain(
      'NEXT: no event yet: park until the next one (moot_msg op=park (room, since=none))',
    );
  });

  it('returns IDLE_PARK_REQUIRED on the third consecutive idle wait', async () => {
    const opened = expectOk(
      await mcp().call('moot_room', {
        op: 'open',
        name: 'mcp-wait',
        topic: 'waiting',
        spec: 'Idle streak.',
        agent: 'alice',
      }),
    );
    const room = roomIdOf(opened);
    expectOk(await mcp().call('moot_room', { op: 'join', room, agent: 'bob', role: 'worker' }));

    const first = expectOk(
      await mcp().call('moot_msg', { op: 'wait', room, agent: 'bob', timeout: 1 }),
    );
    expect(first).toContain('MOOT_IDLE_TIMEOUT');
    expect(first).toContain(
      'NEXT: no event yet: park until the next one (moot_msg op=park (room, since=',
    );
    const second = expectOk(
      await mcp().call('moot_msg', { op: 'wait', room, agent: 'bob', timeout: 1 }),
    );
    expect(second).toContain('MOOT_IDLE_TIMEOUT');
    expect(second).toContain(
      'NEXT: no event yet: park until the next one (moot_msg op=park (room, since=',
    );

    const third = await mcp().call('moot_msg', { op: 'wait', room, agent: 'bob', timeout: 1 });
    expect(third.isError).toBe(true);
    expect(text(third)).toMatch(/^ERR IDLE_PARK_REQUIRED /);

    // Read-only and failing calls do not reset the idle streak.
    expectOk(await mcp().call('moot_room', { op: 'list', room, agent: 'bob' }));
    const blockedAfterList = await mcp().call('moot_msg', {
      op: 'wait',
      room,
      agent: 'bob',
      timeout: 1,
    });
    expect(blockedAfterList.isError).toBe(true);
    expect(text(blockedAfterList)).toMatch(/^ERR IDLE_PARK_REQUIRED /);

    const failedPost = await mcp().call('moot_msg', {
      op: 'post',
      room,
      agent: 'bob',
      to: 'all',
      type: 'info',
    });
    expect(failedPost.isError).toBe(true);
    const blockedAfterError = await mcp().call('moot_msg', {
      op: 'wait',
      room,
      agent: 'bob',
      timeout: 1,
    });
    expect(blockedAfterError.isError).toBe(true);
    expect(text(blockedAfterError)).toMatch(/^ERR IDLE_PARK_REQUIRED /);

    // A successful action operation (or park) resets the streak.
    expectOk(await mcp().call('moot_msg', { op: 'park', room, agent: 'bob' }));
    const afterReset = expectOk(
      await mcp().call('moot_msg', { op: 'wait', room, agent: 'bob', timeout: 1 }),
    );
    expect(afterReset).toContain('MOOT_IDLE_TIMEOUT');
  });

  it('rejects moot_file write when both content and from are given', async () => {
    const opened = expectOk(
      await mcp().call('moot_room', {
        op: 'open',
        name: 'mcp-both-content-from',
        topic: 'conflict',
        spec: 'Reject content and from together.',
        agent: 'alice',
      }),
    );
    const room = roomIdOf(opened);
    const res = await mcp().call('moot_file', {
      op: 'write',
      room,
      agent: 'alice',
      path: 'a.txt',
      content: 'inline',
      from: '/tmp/some-file',
    });
    expect(res.isError).toBe(true);
    expect(text(res)).toMatch(/^ERR USAGE /);
  });

  it('keeps stdout protocol-only across a tool round trip', async () => {
    expectOk(
      await mcp().call('moot_room', {
        op: 'open',
        name: 'mcp-purity',
        topic: 'purity',
        spec: 'No stray output.',
        agent: 'alice',
      }),
    );
    expect(mcp().stderr.join('')).toBe('');
  });
});
