import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { CallToolResult, GetPromptResult, Prompt } from '@modelcontextprotocol/sdk/types.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListToolsRequestSchema,
  McpError,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import skillText from '../../skills/moot/SKILL.md';
import * as fileCmd from '../commands/file';
import * as inspectCmd from '../commands/inspect';
import * as joinCmd from '../commands/join';
import * as listCmd from '../commands/list';
import * as openCmd from '../commands/open';
import * as parkCmd from '../commands/park';
import * as postCmd from '../commands/post';
import * as reviewCmd from '../commands/review';
import * as showCmd from '../commands/show';
import * as signalCmd from '../commands/signal';
import * as watchCmd from '../commands/watch';
import { isMootError, MootError } from '../core/errors';
import { FILE_LIMITS } from '../core/files';
import { withRoomLock } from '../core/lock';
import { waitStreakPath } from '../core/paths';
import { assertAgentId, assertRoomId } from '../core/room';
import { resolveAgent } from '../core/state';
import { readPackageVersion } from '../core/version';
import type { Io } from '../types';

const S_STRING = { type: 'string' };
const S_BOOLEAN = { type: 'boolean' };
const S_INTEGER = { type: 'integer' };
const OP_DESCRIPTION = 'Operation to perform.';
const SINCE_DESCRIPTION = 'Cursor from the last join or watch.';
const PR_DESCRIPTION = 'PR branch slug, without the agent prefix.';
const REF_DESCRIPTION = 'main or pr/<agent>-<slug>.';

/**
 * The whole field list of an operation, appended to a missing-field error.
 * One table keyed by tool and op keeps every usage hint in one place; a field
 * the MCP layer does not enforce (spec, body) is still named here because the
 * command needs it.
 */
const OP_HINTS: Record<string, Record<string, string | undefined>> = {
  moot_room: {
    open: 'open requires name, topic, spec',
    join: 'join requires room',
    inspect: 'inspect requires room',
    signal: 'signal requires room, type, summary',
  },
  moot_msg: {
    post: 'post requires room, to, type, body',
    show: 'show requires id; join prints the messages you missed',
    review: 'review requires room, sha, verdict, body',
    wait: 'wait requires room',
    park: 'park requires room',
  },
  moot_file: {
    list: 'list requires room',
    read: 'read requires room, path',
    write: 'write requires room, path, content or from',
    diff: 'diff requires room, pr',
    merge: 'merge requires room, pr',
    export: 'export requires room, path, out',
  },
};

function opHint(tool: string, op: string): string | undefined {
  return OP_HINTS[tool]?.[op];
}

/**
 * The tool list is a static constant: `tools/list` must stay byte-identical
 * across calls and across rooms, so nothing here may depend on runtime state.
 */
export const TOOLS: Tool[] = [
  {
    name: 'moot_room',
    description:
      'Moot rooms: list, open, join, inspect, signal (PROPOSE_DONE/VERIFY_PASS/VERIFY_REJECT/ACK_STOP).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['op'],
      properties: {
        op: {
          type: 'string',
          enum: ['list', 'open', 'join', 'inspect', 'signal'],
          description: OP_DESCRIPTION,
        },
        room: S_STRING,
        agent: S_STRING,
        role: S_STRING,
        observer: S_BOOLEAN,
        name: S_STRING,
        topic: S_STRING,
        spec: S_STRING,
        workspace: S_STRING,
        q: S_STRING,
        dormant: S_BOOLEAN,
        type: S_STRING,
        room_sha: S_STRING,
        ws_sha: S_STRING,
        ws_dirty: S_BOOLEAN,
        summary: S_STRING,
        issue: S_STRING,
        solo: S_BOOLEAN,
      },
    },
  },
  {
    name: 'moot_msg',
    description:
      'Moot messages: post, show, review, wait (blocks briefly), park (OS notification on the next relevant event).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['op'],
      properties: {
        op: {
          type: 'string',
          enum: ['post', 'show', 'review', 'wait', 'park'],
          description: OP_DESCRIPTION,
        },
        room: S_STRING,
        agent: S_STRING,
        issue: S_STRING,
        to: S_STRING,
        type: S_STRING,
        body: S_STRING,
        eta: S_STRING,
        reply: S_BOOLEAN,
        id: S_STRING,
        sha: S_STRING,
        verdict: S_STRING,
        since: { type: 'string', description: SINCE_DESCRIPTION },
        timeout: S_INTEGER,
        notify: S_BOOLEAN,
        ws: S_STRING,
      },
    },
  },
  {
    name: 'moot_file',
    description: 'Moot room files: list, read (line range), write, diff, merge, export.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['op'],
      properties: {
        op: {
          type: 'string',
          enum: ['list', 'read', 'write', 'diff', 'merge', 'export'],
          description: OP_DESCRIPTION,
        },
        room: S_STRING,
        agent: S_STRING,
        path: S_STRING,
        start: S_INTEGER,
        end: S_INTEGER,
        content: S_STRING,
        from: S_STRING,
        pr: { type: 'string', description: PR_DESCRIPTION },
        out: S_STRING,
        ref: { type: 'string', description: REF_DESCRIPTION },
        force: S_BOOLEAN,
      },
    },
  },
];

const PROMPT_NAME = 'moot';
const PROMPT_REQUEST_DESCRIPTION = 'Room id, task, or both';

interface SkillText {
  description: string;
  body: string;
}

/** The build embeds the skill text, so the engine is one self-contained file. */
function parseSkill(raw: string): SkillText {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(raw);
  if (frontmatter === null) return { description: '', body: raw.trim() };
  const descriptionLine = (frontmatter[1] ?? '')
    .split(/\r?\n/)
    .find((line) => line.startsWith('description:'));
  const value = descriptionLine?.slice('description:'.length).trim() ?? '';
  const quoted = /^"(.*)"$/.exec(value) ?? /^'(.*)'$/.exec(value);
  return {
    description: quoted === null ? value : (quoted[1] ?? ''),
    body: raw.slice(frontmatter[0].length).trim(),
  };
}

function skillPrompt(description: string): Prompt {
  return {
    name: PROMPT_NAME,
    description,
    arguments: [
      {
        name: 'request',
        description: PROMPT_REQUEST_DESCRIPTION,
        required: false,
      },
    ],
  };
}

type Fields = Record<string, unknown>;

interface Collector extends Io {
  readonly lines: string[];
}

function collector(engine: string): Collector {
  const lines: string[] = [];
  return {
    lines,
    mcp: { engine },
    sessionPid: process.pid,
    out(line: string): void {
      lines.push(line);
    },
  };
}

function asFields(value: unknown): Fields {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
  return value as Fields;
}

function optionalString(fields: Fields, key: string): string | undefined {
  const value = fields[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new MootError('USAGE', `field ${key} expects a string`);
  return value;
}

/** One default id per server process; an explicit `agent` field always wins. */
function newServerAgent(): string {
  return `${resolveAgent()}-${randomBytes(2).toString('hex')}`;
}

function effectiveAgent(fields: Fields, fallback: string): string {
  const explicit = optionalString(fields, 'agent');
  return explicit === undefined ? fallback : resolveAgent(explicit);
}

function requiredString(fields: Fields, key: string, hint?: string): string {
  const value = optionalString(fields, key);
  if (value === undefined || value === '') {
    const suffix = hint === undefined ? '' : ` (${hint})`;
    throw new MootError('USAGE', `field ${key} is required${suffix}`);
  }
  return value;
}

function optionalBoolean(fields: Fields, key: string): boolean | undefined {
  const value = fields[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') throw new MootError('USAGE', `field ${key} expects a boolean`);
  return value;
}

function optionalInteger(fields: Fields, key: string): number | undefined {
  const value = fields[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new MootError('USAGE', `field ${key} expects an integer`);
  }
  return value;
}

/**
 * Every value is passed as `--key=value`: a separate `--key value` token would
 * be rejected when the value starts with `--`, and the commands treat a bare
 * `-` body as stdin, which here is the protocol stream.
 */
function pushString(argv: string[], key: string, value: string | number | undefined): void {
  if (value === undefined) return;
  argv.push(`--${key}=${String(value)}`);
}

function pushBoolean(argv: string[], key: string, value: boolean | undefined): void {
  if (value === undefined) return;
  argv.push(`--${key}=${value ? 'true' : 'false'}`);
}

/** A body of exactly `-` (or text argv cannot carry) travels through a file. */
function needsFile(value: string): boolean {
  return value === '-' || value.includes('\0');
}

async function withTempText(
  content: string,
  fn: (file: string) => Promise<number>,
): Promise<number> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'moot-mcp-'));
  const file = path.join(dir, 'text');
  try {
    await writeFile(file, content, { mode: 0o600 });
    return await fn(file);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function ensureInline(value: string, code: 'BODY_TOO_LARGE' | 'FILE_TOO_LARGE'): void {
  if (Buffer.byteLength(value, 'utf8') <= FILE_LIMITS.maxInlineBytes) return;
  const hint =
    code === 'FILE_TOO_LARGE' ? 'use the from field' : 'messages are limited to 16000 characters';
  throw new MootError(
    code,
    `inline ${code === 'FILE_TOO_LARGE' ? 'content' : 'body'} exceeds ${FILE_LIMITS.maxInlineBytes} bytes (${hint})`,
  );
}

const WAIT_STREAK_LIMIT = 2;

const RESETS_WAIT_STREAK: Record<string, ReadonlySet<string>> = {
  moot_room: new Set(['open', 'join', 'signal']),
  moot_msg: new Set(['post', 'review', 'park']),
  moot_file: new Set(['write', 'merge']),
};

async function readWaitStreak(room: string, agent: string): Promise<number> {
  assertRoomId(room);
  assertAgentId(agent);
  try {
    const raw = await readFile(waitStreakPath(room, agent), 'utf8');
    const count = Number.parseInt(raw.trim(), 10);
    return Number.isFinite(count) && count > 0 ? count : 0;
  } catch {
    return 0;
  }
}

async function writeWaitStreak(room: string, agent: string, count: number): Promise<void> {
  try {
    assertRoomId(room);
    assertAgentId(agent);
    await withRoomLock(room, async () => {
      const target = waitStreakPath(room, agent);
      await mkdir(path.dirname(target), { recursive: true });
      const tmp = path.join(
        path.dirname(target),
        `.${path.basename(target)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`,
      );
      try {
        await writeFile(tmp, `${count}\n`, 'utf8');
        await rename(tmp, target);
      } catch (err) {
        await rm(tmp, { force: true });
        throw err;
      }
    });
  } catch {
    // The streak is an optimisation; a purged room must not fail a wait.
  }
}

async function clearWaitStreak(room: string, agent: string): Promise<void> {
  try {
    assertRoomId(room);
    assertAgentId(agent);
    await withRoomLock(room, async () => {
      await rm(waitStreakPath(room, agent), { force: true });
    });
  } catch {
    // Likewise: an invalid or vanished room is reported by the operation itself.
  }
}

/** A successful non-readonly operation or `park` resets the idle streak (DESIGN 10). */
async function resetWaitStreak(fields: Fields, defaultAgent: string): Promise<void> {
  const room = fields.room;
  if (typeof room !== 'string') return;
  let agent: string;
  try {
    agent = effectiveAgent(fields, defaultAgent);
  } catch {
    return;
  }
  await clearWaitStreak(room, agent);
}

function clampWaitTimeout(value: number | undefined): number {
  if (value === undefined) return 50;
  return Math.min(50, Math.max(1, Math.trunc(value)));
}

async function runRoom(fields: Fields, io: Io, defaultAgent: string): Promise<number> {
  const op = requiredString(fields, 'op');
  const hint = opHint('moot_room', op);
  const req = (key: string): string => requiredString(fields, key, hint);
  switch (op) {
    case 'list': {
      const argv: string[] = [];
      pushString(argv, 'workspace', optionalString(fields, 'workspace'));
      pushString(argv, 'q', optionalString(fields, 'q'));
      pushBoolean(argv, 'dormant', optionalBoolean(fields, 'dormant'));
      pushString(argv, 'agent', effectiveAgent(fields, defaultAgent));
      return listCmd.run(argv, io);
    }
    case 'open': {
      const argv: string[] = [];
      pushString(argv, 'name', req('name'));
      pushString(argv, 'topic', req('topic'));
      pushString(argv, 'agent', effectiveAgent(fields, defaultAgent));
      pushString(argv, 'role', optionalString(fields, 'role'));
      pushString(argv, 'workspace', optionalString(fields, 'workspace'));
      pushBoolean(argv, 'observer', optionalBoolean(fields, 'observer'));
      const spec = optionalString(fields, 'spec');
      if (spec !== undefined && needsFile(spec)) {
        return withTempText(spec, (file) => {
          argv.push(`--spec-file=${file}`);
          return openCmd.run(argv, io);
        });
      }
      pushString(argv, 'spec', spec);
      return openCmd.run(argv, io);
    }
    case 'join': {
      const argv: string[] = [];
      pushString(argv, 'room', req('room'));
      pushString(argv, 'agent', effectiveAgent(fields, defaultAgent));
      pushString(argv, 'role', optionalString(fields, 'role'));
      pushBoolean(argv, 'observer', optionalBoolean(fields, 'observer'));
      return joinCmd.run(argv, io);
    }
    case 'inspect': {
      const argv: string[] = [];
      pushString(argv, 'room', req('room'));
      pushString(argv, 'agent', effectiveAgent(fields, defaultAgent));
      return inspectCmd.run(argv, io);
    }
    case 'signal': {
      const argv: string[] = [];
      pushString(argv, 'room', req('room'));
      pushString(argv, 'agent', effectiveAgent(fields, defaultAgent));
      pushString(argv, 'type', req('type'));
      pushString(argv, 'room-sha', optionalString(fields, 'room_sha'));
      pushString(argv, 'ws-sha', optionalString(fields, 'ws_sha'));
      pushBoolean(argv, 'ws-dirty', optionalBoolean(fields, 'ws_dirty'));
      pushString(argv, 'summary', optionalString(fields, 'summary'));
      pushString(argv, 'issue', optionalString(fields, 'issue'));
      pushBoolean(argv, 'solo', optionalBoolean(fields, 'solo'));
      return signalCmd.run(argv, io);
    }
    default:
      throw new MootError('USAGE', `unknown op for moot_room: ${op}`);
  }
}

async function runMsg(fields: Fields, io: Collector, defaultAgent: string): Promise<number> {
  const op = requiredString(fields, 'op');
  const hint = opHint('moot_msg', op);
  const req = (key: string): string => requiredString(fields, key, hint);
  switch (op) {
    case 'post': {
      const argv = [`--room=${req('room')}`, `--to=${req('to')}`, `--type=${req('type')}`];
      pushString(argv, 'agent', effectiveAgent(fields, defaultAgent));
      pushString(argv, 'issue', optionalString(fields, 'issue'));
      pushString(argv, 'eta', optionalString(fields, 'eta'));
      pushBoolean(argv, 'reply', optionalBoolean(fields, 'reply'));
      pushString(argv, 'id', optionalString(fields, 'id'));
      pushString(argv, 'ws', optionalString(fields, 'ws'));
      const body = optionalString(fields, 'body');
      if (body !== undefined) {
        ensureInline(body, 'BODY_TOO_LARGE');
        if (needsFile(body)) {
          return withTempText(body, (file) => {
            argv.push(`--body-file=${file}`);
            return postCmd.run(argv, io);
          });
        }
        pushString(argv, 'body', body);
      }
      return postCmd.run(argv, io);
    }
    case 'show': {
      const argv: string[] = [];
      pushString(argv, 'room', req('room'));
      pushString(argv, 'agent', effectiveAgent(fields, defaultAgent));
      pushString(argv, 'id', req('id'));
      return showCmd.run(argv, io);
    }
    case 'review': {
      const argv = [`--room=${req('room')}`, `--sha=${req('sha')}`, `--verdict=${req('verdict')}`];
      pushString(argv, 'agent', effectiveAgent(fields, defaultAgent));
      pushBoolean(argv, 'reply', optionalBoolean(fields, 'reply'));
      const body = optionalString(fields, 'body');
      if (body !== undefined) {
        ensureInline(body, 'BODY_TOO_LARGE');
        if (needsFile(body)) {
          return withTempText(body, (file) => {
            argv.push(`--body-file=${file}`);
            return reviewCmd.run(argv, io);
          });
        }
        pushString(argv, 'body', body);
      }
      return reviewCmd.run(argv, io);
    }
    case 'wait': {
      const room = req('room');
      const agent = effectiveAgent(fields, defaultAgent);
      const streak = await readWaitStreak(room, agent);
      if (streak >= WAIT_STREAK_LIMIT) {
        throw new MootError(
          'IDLE_PARK_REQUIRED',
          'two consecutive waits timed out; use moot_msg op=park instead',
        );
      }
      const argv = [
        `--room=${room}`,
        `--agent=${agent}`,
        `--timeout=${clampWaitTimeout(optionalInteger(fields, 'timeout'))}`,
      ];
      pushString(argv, 'since', optionalString(fields, 'since'));
      const code = await watchCmd.run(argv, io);
      const timedOut = io.lines.some((line) => line.startsWith('MOOT_IDLE_TIMEOUT'));
      await writeWaitStreak(room, agent, timedOut ? streak + 1 : 0);
      return code;
    }
    case 'park': {
      const argv: string[] = [];
      pushString(argv, 'room', req('room'));
      pushString(argv, 'agent', effectiveAgent(fields, defaultAgent));
      pushString(argv, 'since', optionalString(fields, 'since'));
      // The writer-side notification always fires; notify asks for the richer
      // variant that also puts the RESUME command on the clipboard.
      pushBoolean(argv, 'clipboard', optionalBoolean(fields, 'notify'));
      return parkCmd.run(argv, io);
    }
    default:
      throw new MootError('USAGE', `unknown op for moot_msg: ${op}`);
  }
}

async function runFile(fields: Fields, io: Io, defaultAgent: string): Promise<number> {
  const op = requiredString(fields, 'op');
  const hint = opHint('moot_file', op);
  const req = (key: string): string => requiredString(fields, key, hint);
  switch (op) {
    case 'list': {
      const argv = ['list'];
      pushString(argv, 'room', req('room'));
      pushString(argv, 'agent', effectiveAgent(fields, defaultAgent));
      pushString(argv, 'ref', optionalString(fields, 'ref'));
      return fileCmd.run(argv, io);
    }
    case 'read': {
      const argv = ['read'];
      pushString(argv, 'room', req('room'));
      pushString(argv, 'agent', effectiveAgent(fields, defaultAgent));
      pushString(argv, 'path', req('path'));
      pushString(argv, 'start', optionalInteger(fields, 'start'));
      pushString(argv, 'end', optionalInteger(fields, 'end'));
      pushString(argv, 'ref', optionalString(fields, 'ref'));
      return fileCmd.run(argv, io);
    }
    case 'write': {
      const argv = ['write', `--room=${req('room')}`, `--path=${req('path')}`];
      pushString(argv, 'agent', effectiveAgent(fields, defaultAgent));
      pushString(argv, 'pr', optionalString(fields, 'pr'));
      const content = optionalString(fields, 'content');
      const from = optionalString(fields, 'from');
      if (content !== undefined && from !== undefined) {
        throw new MootError('USAGE', 'use only one of content and from');
      }
      if (content !== undefined) {
        ensureInline(content, 'FILE_TOO_LARGE');
        if (needsFile(content)) {
          return withTempText(content, (file) => {
            argv.push(`--from=${file}`);
            return fileCmd.run(argv, io);
          });
        }
        argv.push(`--body=${content}`);
      } else if (from !== undefined) {
        pushString(argv, 'from', from);
      }
      return fileCmd.run(argv, io);
    }
    case 'diff': {
      const argv = ['diff'];
      pushString(argv, 'room', req('room'));
      pushString(argv, 'agent', effectiveAgent(fields, defaultAgent));
      pushString(argv, 'pr', req('pr'));
      return fileCmd.run(argv, io);
    }
    case 'merge': {
      const argv = ['merge'];
      pushString(argv, 'room', req('room'));
      pushString(argv, 'agent', effectiveAgent(fields, defaultAgent));
      pushString(argv, 'pr', req('pr'));
      return fileCmd.run(argv, io);
    }
    case 'export': {
      const argv = ['export'];
      pushString(argv, 'room', req('room'));
      pushString(argv, 'agent', effectiveAgent(fields, defaultAgent));
      pushString(argv, 'path', req('path'));
      pushString(argv, 'out', req('out'));
      pushString(argv, 'ref', optionalString(fields, 'ref'));
      pushBoolean(argv, 'force', optionalBoolean(fields, 'force'));
      return fileCmd.run(argv, io);
    }
    default:
      throw new MootError('USAGE', `unknown op for moot_file: ${op}`);
  }
}

async function dispatch(
  name: string,
  fields: Fields,
  io: Collector,
  defaultAgent: string,
): Promise<number> {
  switch (name) {
    case 'moot_room':
      return runRoom(fields, io, defaultAgent);
    case 'moot_msg':
      return runMsg(fields, io, defaultAgent);
    case 'moot_file':
      return runFile(fields, io, defaultAgent);
    default:
      throw new MootError('USAGE', `unknown tool: ${name}`);
  }
}

function errorLine(err: unknown): string {
  if (isMootError(err)) return `ERR ${err.code} ${err.message}`;
  const message = err instanceof Error ? err.message : String(err);
  return `ERR INTERNAL ${message}`;
}

async function callTool(
  name: string,
  argumentsValue: unknown,
  defaultAgent: string,
  engine: string,
): Promise<CallToolResult> {
  const fields = asFields(argumentsValue);
  const op = typeof fields.op === 'string' ? fields.op : '';

  const io = collector(engine);
  try {
    const code = await dispatch(name, fields, io, defaultAgent);
    if (code === 0 && RESETS_WAIT_STREAK[name]?.has(op) === true) {
      await resetWaitStreak(fields, defaultAgent);
    }
    const text = io.lines.join('\n');
    return code === 0
      ? { content: [{ type: 'text', text }] }
      : { content: [{ type: 'text', text }], isError: true };
  } catch (err) {
    return { content: [{ type: 'text', text: errorLine(err) }], isError: true };
  }
}

/**
 * The absolute path of the engine script this server is running from. The MCP
 * rules card prints it in the long-wait command, so that command works from
 * every install route (plugin cache, global install, a clone).
 */
function enginePath(): string {
  return path.resolve(process.argv[1] ?? process.execPath);
}

/** Serves MCP over stdio until the client closes the transport. */
export async function runMcp(): Promise<void> {
  const defaultAgent = newServerAgent();
  const engine = enginePath();
  const skill = parseSkill(skillText);
  const prompt = skillPrompt(skill.description);
  const server = new Server(
    { name: 'moot', version: readPackageVersion() },
    { capabilities: { tools: {}, prompts: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
  server.setRequestHandler(CallToolRequestSchema, async (request) =>
    callTool(request.params.name, request.params.arguments, defaultAgent, engine),
  );
  server.setRequestHandler(ListPromptsRequestSchema, async () => ({ prompts: [prompt] }));
  server.setRequestHandler(GetPromptRequestSchema, async (request) => {
    if (request.params.name !== PROMPT_NAME) {
      throw new McpError(ErrorCode.InvalidParams, `unknown prompt: ${request.params.name}`);
    }
    const requestArg = request.params.arguments?.request;
    const text = requestArg === undefined ? skill.body : `${skill.body}\n\nRequest: ${requestArg}`;
    const result: GetPromptResult = {
      description: skill.description,
      messages: [{ role: 'user', content: { type: 'text', text } }],
    };
    return result;
  });
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
