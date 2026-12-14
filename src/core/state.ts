import { execFile } from 'node:child_process';
import type { RoomMeta, RoomState, RoomStatus, StreamEvent, VerifyRound } from '../types';
import { MootError } from './errors';
import { Git } from './git';
import { newUlid, nowIso, shaMatches, short } from './ids';
import { withRoomLock } from './lock';
import { roomGitDir } from './paths';
import { activeMembers, assertAgentId, assertRoomId, loadMeta, saveMeta, touchLease } from './room';
import { REFS, streamTip } from './stream';
import { formatCommit, parseCommit } from './trailers';

export interface SignalInput {
  room: string;
  agent: string;
  type: 'PROPOSE_DONE' | 'VERIFY_PASS' | 'VERIFY_REJECT' | 'ACK_STOP';
  roomSha?: string;
  wsSha?: string;
  wsTarget?: string;
  wsBranch?: string;
  wsDirty?: boolean;
  summary: string;
  issue?: string;
  /** Explicit opt-in to close a room whose proposal has no verifier. */
  solo?: boolean;
}

export interface SignalResult {
  type: string;
  status: RoomStatus;
  round: number;
  sealed: boolean;
  passes: string[];
  acks: string[];
  needVerify: string[];
  needAck: string[];
  roomSha: string | null;
  wsSha: string | null;
  wsDirty: boolean;
  events: StreamEvent[];
  message: string;
}

const SIGNAL_TYPES = ['PROPOSE_DONE', 'VERIFY_PASS', 'VERIFY_REJECT', 'ACK_STOP'] as const;
type SignalType = (typeof SIGNAL_TYPES)[number];

const MAX_SUMMARY_CHARS = 4000;
const MAX_EVENT_SUMMARY_CHARS = 160;
const ISSUE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const WS_SHA_RE = /^[0-9a-f]{40,64}$/i;

/** Control commit and stream trailers (DESIGN 7). */
const CONTROL = {
  id: 'Moot-Id',
  type: 'Moot-Type',
  from: 'Moot-From',
  to: 'Moot-To',
  round: 'Moot-Round',
  roomSha: 'Moot-Room-SHA',
  wsSha: 'Moot-Ws-SHA',
  wsBranch: 'Moot-Ws-Branch',
  wsTarget: 'Moot-Ws-Target',
  dirty: 'Moot-Workspace-Dirty',
  issue: 'Moot-Issue',
  at: 'Moot-At',
  statusAfter: 'Moot-Status-After',
} as const;

/** An ambient environment must never redirect a read of the business repository. */
const SCRUBBED_ENV = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE',
];

interface ControlRecord {
  sha: string;
  type: string;
  from: string;
  round: number | null;
  roomSha: string | null;
  wsSha: string | null;
  wsBranch: string | null;
  wsTarget: string | null;
  dirty: boolean;
  at: string;
  summary: string;
}

interface Folded {
  state: RoomState;
  drifted: boolean;
  /** The newest rejection/invalidation, for a precise WRONG_STATE message. */
  lastRejection: { type: 'VERIFY_REJECT' | 'ROUND_INVALIDATED'; round: number } | null;
}

function isSignalType(value: string): value is SignalType {
  return (SIGNAL_TYPES as readonly string[]).includes(value);
}

function orNull(value: string | undefined): string | null {
  return value === undefined || value === '' ? null : value;
}

/** `summary` in a stream event is the first line, at most 160 chars. */
function eventSummary(text: string): string {
  const first = text.split(/\r\n|\n|\r/)[0] ?? '';
  const chars = [...first];
  return chars.length <= MAX_EVENT_SUMMARY_CHARS
    ? first
    : chars.slice(0, MAX_EVENT_SUMMARY_CHARS).join('');
}

function requireSummary(summary: string | undefined): string {
  const text = summary ?? '';
  if (text.trim() === '') throw new MootError('USAGE', '--summary is required');
  if ([...text].length > MAX_SUMMARY_CHARS) {
    throw new MootError('BODY_TOO_LARGE', `summary is longer than ${MAX_SUMMARY_CHARS} chars`);
  }
  return text;
}

function fullRoomSha(verify: VerifyRound | null): string | null {
  if (verify === null || verify.room_sha === 'none') return null;
  return verify.room_sha;
}

/**
 * The default agent id of DESIGN 4.1, and the one place the rule lives: every
 * command and `moot whoami` resolve `--agent` through this function. An empty
 * explicit value is a BAD_AGENT_ID, never a silent fallback.
 */
export function resolveAgent(explicit?: string): string {
  if (explicit !== undefined) {
    assertAgentId(explicit);
    return explicit;
  }
  if (process.env.CLAUDECODE !== undefined) return 'claude';
  if (process.env.CODEX_SANDBOX !== undefined || process.env.CODEX_HOME !== undefined) {
    return 'codex';
  }
  return 'agent';
}

function requireSha(
  flag: string,
  supplied: string | undefined,
  expected: string,
  hint?: string,
): void {
  if (supplied === undefined) {
    const detail = hint === undefined ? '' : ` (${hint})`;
    throw new MootError('USAGE', `--${flag} is required${detail}`);
  }
  if (expected === 'none') {
    if (supplied !== 'none') {
      throw new MootError('SNAPSHOT_MISMATCH', `--${flag} ${supplied} does not match the proposal`);
    }
    return;
  }
  if (!shaMatches(expected, supplied)) {
    throw new MootError(
      'SNAPSHOT_MISMATCH',
      `--${flag} ${supplied} does not match the proposal ${short(expected)}`,
    );
  }
}

function businessEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of SCRUBBED_ENV) delete env[key];
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_TERMINAL_PROMPT = '0';
  return env;
}

/**
 * Reads inside a business repository never take optional locks: `status` must
 * not refresh and rewrite the user's index (DESIGN 12).
 */
function businessGit(
  workspace: string,
  args: string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      ['--no-optional-locks', '-C', workspace, ...args],
      { env: businessEnv(), encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err === null) {
          resolve({ code: 0, stdout, stderr });
          return;
        }
        const code = (err as { code?: unknown }).code;
        if (typeof code === 'number') {
          resolve({ code, stdout, stderr });
          return;
        }
        reject(err);
      },
    );
  });
}

async function readWorkspaceHead(
  workspace: string,
): Promise<{ sha: string; branch: string | null } | null> {
  const head = await businessGit(workspace, ['rev-parse', 'HEAD']);
  const sha = head.stdout.trim();
  if (head.code !== 0 || !WS_SHA_RE.test(sha)) return null;
  const branchResult = await businessGit(workspace, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const branch = branchResult.code === 0 ? branchResult.stdout.trim() : '';
  return { sha, branch: branch === '' ? null : branch };
}

async function readWorkspaceDirty(workspace: string): Promise<boolean> {
  const result = await businessGit(workspace, ['status', '--porcelain']);
  if (result.code !== 0) {
    throw new MootError('WS_NOT_GIT', `cannot read the workspace status: ${workspace}`);
  }
  return result.stdout.trim() !== '';
}

function parseControlRecord(sha: string, content: Buffer): ControlRecord {
  const text = content.toString('utf8');
  const separator = text.indexOf('\n\n');
  const { body, trailers } = parseCommit(separator < 0 ? '' : text.slice(separator + 2));
  const roundText = trailers[CONTROL.round] ?? '';
  return {
    sha,
    type: trailers[CONTROL.type] ?? '',
    from: trailers[CONTROL.from] ?? '',
    round: /^\d+$/.test(roundText) ? Number(roundText) : null,
    roomSha: orNull(trailers[CONTROL.roomSha]),
    wsSha: orNull(trailers[CONTROL.wsSha]),
    wsBranch: orNull(trailers[CONTROL.wsBranch]),
    wsTarget: orNull(trailers[CONTROL.wsTarget]),
    dirty: trailers[CONTROL.dirty] === 'true',
    at: trailers[CONTROL.at] ?? '',
    summary: body,
  };
}

async function readControlRecords(git: Git): Promise<ControlRecord[]> {
  if ((await git.revParse(REFS.control)) === null) return [];
  const newestFirst = await git.revList(REFS.control);
  if (newestFirst.length === 0) return [];
  const objects = await git.catFileBatch(newestFirst.slice().reverse());
  return objects.map((object) => parseControlRecord(object.sha, object.content));
}

/** Folds the control chain (DESIGN 7). Nothing else decides the status. */
function foldRecords(records: ControlRecord[]): {
  state: RoomState;
  lastRejection: Folded['lastRejection'];
} {
  let status: RoomStatus = 'ACTIVE';
  let round = 0;
  let verify: VerifyRound | null = null;
  let acks: string[] = [];
  let aborted = false;
  let last: string | null = null;
  let lastRejection: Folded['lastRejection'] = null;

  for (const record of records) {
    last = record.sha;
    switch (record.type) {
      case 'PROPOSE_DONE':
        round = record.round ?? round + 1;
        verify = {
          round,
          proposer: record.from,
          room_sha: record.roomSha ?? 'none',
          ws_sha: record.wsSha,
          ws_branch: record.wsBranch,
          ws_target: record.wsTarget,
          ws_dirty: record.dirty,
          passes: [],
          summary: record.summary,
          proposed_at: record.at,
        };
        acks = [];
        status = 'VERIFYING';
        break;
      case 'VERIFY_PASS':
        if (verify !== null && !verify.passes.includes(record.from))
          verify.passes.push(record.from);
        break;
      case 'VERIFY_REJECT':
      case 'ROUND_INVALIDATED':
        verify = null;
        acks = [];
        status = 'ACTIVE';
        lastRejection = { type: record.type, round: record.round ?? round };
        break;
      case 'CLOSING':
        status = 'CLOSING';
        break;
      case 'ACK_STOP':
        if (!acks.includes(record.from)) acks.push(record.from);
        break;
      case 'SEALED':
        status = 'SEALED';
        break;
      case 'ABORT':
        aborted = true;
        status = 'SEALED';
        break;
      default:
        // MEMBER_JOIN and MEMBER_KICK change no state.
        break;
    }
  }

  return { state: { status, round, verify, acks, aborted, last_control: last }, lastRejection };
}

/**
 * Both fingerprints are locked: a VERIFYING round whose room main or bound
 * workspace HEAD moved is no longer the round the verifiers agreed on.
 */
async function isDrifted(git: Git, meta: RoomMeta, state: RoomState): Promise<boolean> {
  if (state.status !== 'VERIFYING' || state.verify === null) return false;
  const mainTip = await git.revParse(REFS.main);
  const expected = state.verify.room_sha === 'none' ? null : state.verify.room_sha;
  if (mainTip !== expected) return true;
  if (meta.workspace !== null && state.verify.ws_sha !== null) {
    const head = await readWorkspaceHead(meta.workspace);
    if (head === null || head.sha !== state.verify.ws_sha) return true;
  }
  return false;
}

async function foldControl(git: Git, meta: RoomMeta): Promise<Folded> {
  const folded = foldRecords(await readControlRecords(git));
  return {
    ...folded,
    drifted: await isDrifted(git, meta, folded.state),
  };
}

export async function deriveState(git: Git, meta: RoomMeta): Promise<RoomState> {
  const { state, drifted } = await foldControl(git, meta);
  if (drifted) return { ...state, status: 'ACTIVE', verify: null };
  return state;
}

export function requiredVerifiers(meta: RoomMeta, state: RoomState): string[] {
  if (state.verify === null) return [];
  const proposer = state.verify.proposer;
  return activeMembers(meta).filter((agent) => agent !== proposer);
}

export function requiredAcks(meta: RoomMeta): string[] {
  return activeMembers(meta);
}

interface ControlEventInput {
  type: string;
  from: string;
  to: string;
  reply: boolean;
  summary: string;
  round: number;
  roomSha: string | null;
  wsSha: string | null;
  wsBranch: string | null;
  wsTarget: string | null;
  dirty: boolean;
  issue: string | null;
  statusAfter: RoomStatus;
}

function streamTrailers(input: ControlEventInput, id: string, commit: string, at: string) {
  const trailers: Record<string, string> = {
    'Moot-Event': 'control',
    'Moot-Id': id,
    'Moot-Ref': REFS.control,
    'Moot-Commit': commit,
    'Moot-Type': input.type,
    'Moot-From': input.from,
    'Moot-To': input.to,
    'Moot-Requires-Reply': input.reply ? 'true' : 'false',
    'Moot-ETA': '',
    'Moot-At': at,
    'Moot-Issue': input.issue ?? '',
    'Moot-Hop': String(input.round),
    'Moot-Room-SHA': input.roomSha ?? '',
    'Moot-Ws-SHA': input.wsSha ?? '',
  };
  // stream.prepareEvent cannot express the workspace mark, so control stream
  // commits are built here; the key is absent unless the snapshot is inexact.
  if (input.dirty) trailers['Moot-Workspace-Dirty'] = 'true';
  return trailers;
}

/**
 * Appends control commits and their stream events. Nothing moves until
 * `land`, which publishes both refs in one `update-ref` transaction.
 */
class ControlLog {
  readonly events: StreamEvent[] = [];
  private readonly git: Git;
  private baseControl: string | null = null;
  private baseStream: string | null = null;
  private controlTip: string | null = null;
  private streamTipSha: string | null = null;
  private loaded = false;

  constructor(git: Git) {
    this.git = git;
  }

  private async load(): Promise<void> {
    if (this.loaded) return;
    this.baseControl = await this.git.revParse(REFS.control);
    this.baseStream = await streamTip(this.git);
    this.controlTip = this.baseControl;
    this.streamTipSha = this.baseStream;
    this.loaded = true;
  }

  async append(input: ControlEventInput): Promise<StreamEvent> {
    await this.load();
    const tree = await this.git.emptyTree();
    const at = nowIso();
    const id = `ctl_${newUlid()}`;
    const controlMessage = formatCommit(input.summary, {
      [CONTROL.id]: id,
      [CONTROL.type]: input.type,
      [CONTROL.from]: input.from,
      [CONTROL.to]: input.to,
      [CONTROL.round]: String(input.round),
      [CONTROL.roomSha]: input.roomSha ?? '',
      [CONTROL.wsSha]: input.wsSha ?? '',
      [CONTROL.wsBranch]: input.wsBranch ?? '',
      [CONTROL.wsTarget]: input.wsTarget ?? '',
      [CONTROL.dirty]: input.dirty ? 'true' : 'false',
      [CONTROL.issue]: input.issue ?? '',
      [CONTROL.at]: at,
      [CONTROL.statusAfter]: input.statusAfter,
    });
    const commit = await this.git.commitTree({
      tree,
      parents: this.controlTip === null ? [] : [this.controlTip],
      message: controlMessage,
      author: input.from,
    });

    const summary = eventSummary(input.summary);
    const streamMessage = formatCommit(summary, streamTrailers(input, id, commit, at));
    const sha = await this.git.commitTree({
      tree,
      parents: this.streamTipSha === null ? [] : [this.streamTipSha],
      message: streamMessage,
      author: input.from,
    });

    this.controlTip = commit;
    this.streamTipSha = sha;
    const event: StreamEvent = {
      sha,
      kind: 'control',
      id,
      ref: REFS.control,
      commit,
      type: input.type,
      from: input.from,
      to: input.to,
      reply: input.reply,
      eta: null,
      at,
      summary,
      issue: input.issue,
      hop: input.round,
      room_sha: input.roomSha,
      ws_sha: input.wsSha,
      ws_dirty: input.dirty,
    };
    this.events.push(event);
    return event;
  }

  async land(): Promise<void> {
    if (this.events.length === 0) return;
    if (this.controlTip === null || this.streamTipSha === null) {
      throw new MootError('INTERNAL', 'a control log has no tip to land');
    }
    await this.git.updateRefs([
      { ref: REFS.control, next: this.controlTip, expected: this.baseControl },
      { ref: REFS.stream, next: this.streamTipSha, expected: this.baseStream },
    ]);
  }
}

interface SignalResultInput {
  type: string;
  status: RoomStatus;
  round: number;
  passes: string[];
  acks: string[];
  needVerify: string[];
  needAck: string[];
  roomSha: string | null;
  wsSha: string | null;
  wsDirty: boolean;
  events: StreamEvent[];
  message?: string;
}

function makeResult(input: SignalResultInput): SignalResult {
  return {
    type: input.type,
    status: input.status,
    round: input.round,
    sealed: input.status === 'SEALED',
    passes: input.passes,
    acks: input.acks,
    needVerify: input.needVerify,
    needAck: input.needAck,
    roomSha: input.roomSha,
    wsSha: input.wsSha,
    wsDirty: input.wsDirty,
    events: input.events,
    message: input.message ?? '',
  };
}

function currentResult(
  type: string,
  meta: RoomMeta,
  state: RoomState,
  message: string,
): SignalResult {
  const verify = state.verify;
  return makeResult({
    type,
    status: state.status,
    round: state.round,
    passes: verify?.passes ?? [],
    acks: state.acks,
    needVerify:
      state.status === 'VERIFYING'
        ? requiredVerifiers(meta, state).filter(
            (agent) => !(verify?.passes.includes(agent) ?? false),
          )
        : [],
    needAck:
      state.status === 'CLOSING'
        ? requiredAcks(meta).filter((agent) => !state.acks.includes(agent))
        : [],
    roomSha: fullRoomSha(verify),
    wsSha: verify?.ws_sha ?? null,
    wsDirty: false,
    events: [],
    message,
  });
}

function guardMember(meta: RoomMeta, agent: string): void {
  const member = meta.members[agent];
  if (member === undefined) {
    throw new MootError('NOT_MEMBER', `${agent} is not a member of ${meta.id}`);
  }
  if (member.kicked) throw new MootError('KICKED', `${agent} was kicked from ${meta.id}`);
  if (member.observer) {
    throw new MootError('OBSERVER_READONLY', `${agent} is an observer of ${meta.id}`);
  }
}

/**
 * A verification signal in a room with no live round. When the newest
 * rejection is why the room is ACTIVE, say so: re-sending the same signal can
 * never succeed, and the agent must wait for the next PROPOSE_DONE.
 */
function wrongVerifyState(
  needs: 'VERIFY_PASS' | 'VERIFY_REJECT',
  status: RoomStatus,
  state: RoomState,
  lastRejection: Folded['lastRejection'],
): MootError {
  let hint = '';
  if (status === 'ACTIVE' && state.verify === null && lastRejection !== null) {
    const what = lastRejection.type === 'VERIFY_REJECT' ? 'rejected' : 'invalidated';
    hint = ` (round ${lastRejection.round} was already ${what}; wait for the next PROPOSE_DONE)`;
  }
  return new MootError('WRONG_STATE', `${needs} needs VERIFYING, the room is ${status}${hint}`);
}

export async function signal(input: SignalInput): Promise<SignalResult> {
  assertRoomId(input.room);
  assertAgentId(input.agent);
  if (!isSignalType(input.type)) {
    throw new MootError('UNKNOWN_SIGNAL', `unknown signal type: ${String(input.type)}`);
  }
  if (input.solo === true && input.type !== 'PROPOSE_DONE') {
    throw new MootError('USAGE', '--solo is only valid with PROPOSE_DONE (MCP: solo)');
  }

  return withRoomLock(input.room, async () => {
    const meta = await loadMeta(input.room);
    const git = new Git(roomGitDir(input.room));
    const { state, drifted, lastRejection } = await foldControl(git, meta);

    if (state.status === 'SEALED') {
      throw new MootError('ROOM_SEALED', `room ${input.room} is sealed`);
    }
    guardMember(meta, input.agent);
    const effective: RoomStatus = drifted ? 'ACTIVE' : state.status;

    switch (input.type) {
      case 'PROPOSE_DONE':
        return proposeDone(git, meta, state, effective, drifted, input);
      case 'VERIFY_PASS':
        return verifyPass(git, meta, state, drifted, input, lastRejection);
      case 'VERIFY_REJECT':
        return verifyReject(git, meta, state, effective, drifted, input, lastRejection);
      case 'ACK_STOP':
        return ackStop(git, meta, state, effective, input);
    }
  });
}

async function proposeDone(
  git: Git,
  meta: RoomMeta,
  state: RoomState,
  effective: RoomStatus,
  drifted: boolean,
  input: SignalInput,
): Promise<SignalResult> {
  if (effective !== 'ACTIVE') {
    throw new MootError('WRONG_STATE', `PROPOSE_DONE needs ACTIVE, the room is ${effective}`);
  }
  const summary = requireSummary(input.summary);
  const verifiers = activeMembers(meta).filter((agent) => agent !== input.agent);
  if (verifiers.length === 0 && input.solo !== true) {
    throw new MootError(
      'NO_VERIFIER',
      `you are the only active member of ${input.room}; a proposal needs another member to verify it. Wait until another agent has joined, then propose again, or close without verification with --solo (MCP: solo)`,
    );
  }
  const mainTip = await git.revParse(REFS.main);
  if (input.roomSha !== undefined) {
    // `none` names the absence of main exactly; anything else is a prefix of it.
    const matches =
      mainTip === null ? input.roomSha === 'none' : shaMatches(mainTip, input.roomSha);
    if (!matches) {
      throw new MootError(
        'SNAPSHOT_MISMATCH',
        `--room-sha ${input.roomSha} does not match main ${short(mainTip)}`,
      );
    }
  }

  let wsSha = input.wsSha ?? null;
  let wsBranch = input.wsBranch ?? null;
  const wsTarget = input.wsTarget ?? null;
  let wsDirty = false;

  if (meta.workspace !== null) {
    const head = await readWorkspaceHead(meta.workspace);
    if (head === null) {
      throw new MootError('WS_NOT_GIT', `workspace is not a git repository: ${meta.workspace}`);
    }
    if (input.wsSha !== undefined && !shaMatches(head.sha, input.wsSha)) {
      throw new MootError(
        'WS_SHA_MISMATCH',
        `--ws-sha ${input.wsSha} does not match the workspace HEAD ${short(head.sha)}`,
      );
    }
    if ((await readWorkspaceDirty(meta.workspace)) && input.wsDirty !== true) {
      throw new MootError(
        'WS_DIRTY',
        'the workspace has uncommitted changes; commit them or pass --ws-dirty (MCP: ws_dirty)',
      );
    }
    wsSha = head.sha;
    wsBranch = head.branch;
    wsDirty = input.wsDirty === true;
  }

  const round = state.round + 1;
  const log = new ControlLog(git);
  if (drifted && state.verify !== null) {
    await log.append({
      type: 'ROUND_INVALIDATED',
      from: 'engine',
      to: state.verify.proposer,
      reply: true,
      summary: `round ${state.round} invalidated: the proposed snapshot changed`,
      round: state.round,
      roomSha: fullRoomSha(state.verify),
      wsSha: state.verify.ws_sha,
      wsBranch: state.verify.ws_branch,
      wsTarget: state.verify.ws_target,
      dirty: false,
      issue: null,
      statusAfter: 'ACTIVE',
    });
  }
  const base = {
    round,
    roomSha: mainTip,
    wsSha,
    wsBranch,
    wsTarget,
    dirty: wsDirty,
    issue: input.issue ?? null,
  };
  await log.append({
    ...base,
    type: 'PROPOSE_DONE',
    from: input.agent,
    to: 'all',
    reply: true,
    summary,
    statusAfter: 'VERIFYING',
  });

  // Reaching this branch with no verifier means the caller opted into `solo`.
  let status: RoomStatus = 'VERIFYING';
  if (verifiers.length === 0) {
    await log.append({
      ...base,
      type: 'CLOSING',
      from: 'engine',
      to: 'all',
      reply: true,
      summary: `round ${round} has no verifiers; the room is closing`,
      statusAfter: 'CLOSING',
    });
    status = 'CLOSING';
  }

  await log.land();
  meta.status = status;
  meta.updated_at = nowIso();
  await saveMeta(meta);
  await touchLease(input.room, input.agent);

  return makeResult({
    type: 'PROPOSE_DONE',
    status,
    round,
    passes: [],
    acks: [],
    needVerify: status === 'VERIFYING' ? verifiers : [],
    needAck: status === 'CLOSING' ? requiredAcks(meta) : [],
    roomSha: mainTip,
    wsSha,
    wsDirty,
    events: log.events,
  });
}

async function invalidateRound(
  git: Git,
  meta: RoomMeta,
  state: RoomState,
  input: SignalInput,
  reason: string,
): Promise<SignalResult> {
  const verify = state.verify;
  if (verify === null) throw new MootError('INTERNAL', 'no round to invalidate');
  const log = new ControlLog(git);
  await log.append({
    type: 'ROUND_INVALIDATED',
    from: 'engine',
    to: verify.proposer,
    reply: true,
    summary: reason,
    round: state.round,
    roomSha: fullRoomSha(verify),
    wsSha: verify.ws_sha,
    wsBranch: verify.ws_branch,
    wsTarget: verify.ws_target,
    dirty: false,
    issue: input.issue ?? null,
    statusAfter: 'ACTIVE',
  });
  await log.land();
  meta.status = 'ACTIVE';
  meta.updated_at = nowIso();
  await saveMeta(meta);
  await touchLease(input.room, input.agent);

  return makeResult({
    type: input.type,
    status: 'ACTIVE',
    round: state.round,
    passes: [],
    acks: [],
    needVerify: [],
    needAck: [],
    roomSha: fullRoomSha(verify),
    wsSha: verify.ws_sha,
    wsDirty: false,
    events: log.events,
  });
}

async function verifyPass(
  git: Git,
  meta: RoomMeta,
  state: RoomState,
  drifted: boolean,
  input: SignalInput,
  lastRejection: Folded['lastRejection'],
): Promise<SignalResult> {
  if (drifted && state.verify !== null) {
    return invalidateRound(
      git,
      meta,
      state,
      input,
      `round ${state.round} invalidated: the proposed snapshot changed`,
    );
  }
  const verify = state.verify;
  if (verify !== null) {
    if (input.agent === verify.proposer) {
      throw new MootError('SELF_VERIFY_FORBIDDEN', 'the proposer cannot verify its own round');
    }
    const verifiers = requiredVerifiers(meta, state);
    if (!verifiers.includes(input.agent)) {
      throw new MootError('NOT_MEMBER', `${input.agent} is not a required verifier`);
    }
    // A repeat pass is idempotent even once the round has moved to CLOSING.
    if (verify.passes.includes(input.agent)) {
      return currentResult('VERIFY_PASS', meta, state, 'ALREADY_SIGNALED');
    }
  }
  if (state.status !== 'VERIFYING' || verify === null) {
    throw wrongVerifyState('VERIFY_PASS', state.status, state, lastRejection);
  }
  const verifiers = requiredVerifiers(meta, state);

  const summary = requireSummary(input.summary);
  requireSha('room-sha', input.roomSha, verify.room_sha);
  if (verify.ws_sha !== null) {
    requireSha(
      'ws-sha',
      input.wsSha,
      verify.ws_sha,
      'take ws_sha from the PROPOSE_DONE event you are verifying',
    );
  }
  let recordedDirty = false;
  if (meta.workspace !== null && verify.ws_sha !== null) {
    const dirty = await readWorkspaceDirty(meta.workspace);
    if (dirty && !verify.ws_dirty) {
      throw new MootError(
        'WS_DIRTY',
        'the workspace has uncommitted changes since the proposal; commit or stash them, or VERIFY_REJECT and ask for a new PROPOSE_DONE with --ws-dirty (MCP: ws_dirty)',
      );
    }
    if (dirty && input.wsDirty !== true) {
      throw new MootError(
        'WS_DIRTY',
        'the proposal was made with --ws-dirty; pass --ws-dirty as well to confirm you verified an inexact snapshot (MCP: ws_dirty)',
      );
    }
    recordedDirty = dirty && verify.ws_dirty && input.wsDirty === true;
  }

  const passes = [...verify.passes, input.agent];
  const missing = verifiers.filter((agent) => !passes.includes(agent));
  const log = new ControlLog(git);
  await log.append({
    type: 'VERIFY_PASS',
    from: input.agent,
    to: 'all',
    reply: false,
    summary,
    round: state.round,
    roomSha: fullRoomSha(verify),
    wsSha: verify.ws_sha,
    wsBranch: verify.ws_branch,
    wsTarget: verify.ws_target,
    dirty: recordedDirty,
    issue: input.issue ?? null,
    statusAfter: 'VERIFYING',
  });

  let status: RoomStatus = 'VERIFYING';
  if (missing.length === 0) {
    await log.append({
      type: 'CLOSING',
      from: 'engine',
      to: 'all',
      reply: true,
      summary: `every required verifier passed for round ${state.round}`,
      round: state.round,
      roomSha: fullRoomSha(verify),
      wsSha: verify.ws_sha,
      wsBranch: verify.ws_branch,
      wsTarget: verify.ws_target,
      dirty: false,
      issue: null,
      statusAfter: 'CLOSING',
    });
    status = 'CLOSING';
  }

  await log.land();
  meta.status = status;
  meta.updated_at = nowIso();
  await saveMeta(meta);
  await touchLease(input.room, input.agent);

  return makeResult({
    type: 'VERIFY_PASS',
    status,
    round: state.round,
    passes,
    acks: state.acks,
    needVerify: missing,
    needAck:
      status === 'CLOSING' ? requiredAcks(meta).filter((agent) => !state.acks.includes(agent)) : [],
    roomSha: fullRoomSha(verify),
    wsSha: verify.ws_sha,
    wsDirty: recordedDirty,
    events: log.events,
  });
}

async function verifyReject(
  git: Git,
  meta: RoomMeta,
  state: RoomState,
  effective: RoomStatus,
  drifted: boolean,
  input: SignalInput,
  lastRejection: Folded['lastRejection'],
): Promise<SignalResult> {
  if (drifted && state.verify !== null) {
    await invalidateRound(
      git,
      meta,
      state,
      input,
      `round ${state.round} invalidated: the proposed snapshot changed`,
    );
    throw wrongVerifyState(
      'VERIFY_REJECT',
      'ACTIVE',
      { ...state, status: 'ACTIVE', verify: null },
      { type: 'ROUND_INVALIDATED', round: state.round },
    );
  }
  if (effective !== 'VERIFYING' || state.verify === null) {
    throw wrongVerifyState('VERIFY_REJECT', effective, state, lastRejection);
  }
  const verify = state.verify;
  if (input.agent === verify.proposer) {
    throw new MootError('SELF_VERIFY_FORBIDDEN', 'the proposer cannot reject its own round');
  }
  const verifiers = requiredVerifiers(meta, state);
  if (!verifiers.includes(input.agent)) {
    throw new MootError('NOT_MEMBER', `${input.agent} is not a required verifier`);
  }
  const summary = requireSummary(input.summary);
  if (input.issue === undefined) {
    throw new MootError('USAGE', '--issue is required for VERIFY_REJECT');
  }
  if (!ISSUE_ID_RE.test(input.issue)) {
    throw new MootError('BAD_ISSUE_ID', `invalid issue id: ${input.issue}`);
  }

  const log = new ControlLog(git);
  await log.append({
    type: 'VERIFY_REJECT',
    from: input.agent,
    to: verify.proposer,
    reply: true,
    summary,
    round: state.round,
    roomSha: fullRoomSha(verify),
    wsSha: verify.ws_sha,
    wsBranch: verify.ws_branch,
    wsTarget: verify.ws_target,
    dirty: false,
    issue: input.issue,
    statusAfter: 'ACTIVE',
  });
  await log.land();
  meta.status = 'ACTIVE';
  meta.updated_at = nowIso();
  await saveMeta(meta);
  await touchLease(input.room, input.agent);

  return makeResult({
    type: 'VERIFY_REJECT',
    status: 'ACTIVE',
    round: state.round,
    passes: [],
    acks: [],
    needVerify: [],
    needAck: [],
    roomSha: fullRoomSha(verify),
    wsSha: verify.ws_sha,
    wsDirty: false,
    events: log.events,
  });
}

async function ackStop(
  git: Git,
  meta: RoomMeta,
  state: RoomState,
  effective: RoomStatus,
  input: SignalInput,
): Promise<SignalResult> {
  if (effective !== 'CLOSING') {
    throw new MootError('WRONG_STATE', `ACK_STOP needs CLOSING, the room is ${effective}`);
  }
  const required = requiredAcks(meta);
  if (!required.includes(input.agent)) {
    throw new MootError('NOT_MEMBER', `${input.agent} is not required to ack`);
  }
  if (state.acks.includes(input.agent)) {
    return currentResult('ACK_STOP', meta, state, 'ALREADY_SIGNALED');
  }

  const verify = state.verify;
  const summary = (input.summary ?? '').trim() === '' ? 'ACK_STOP' : requireSummary(input.summary);
  const acks = [...state.acks, input.agent];
  const missing = required.filter((agent) => !acks.includes(agent));
  const log = new ControlLog(git);
  await log.append({
    type: 'ACK_STOP',
    from: input.agent,
    to: 'all',
    reply: false,
    summary,
    round: state.round,
    roomSha: fullRoomSha(verify),
    wsSha: verify?.ws_sha ?? null,
    wsBranch: verify?.ws_branch ?? null,
    wsTarget: verify?.ws_target ?? null,
    dirty: false,
    issue: input.issue ?? null,
    statusAfter: 'CLOSING',
  });

  let status: RoomStatus = 'CLOSING';
  if (missing.length === 0) {
    await log.append({
      type: 'SEALED',
      from: 'engine',
      to: 'all',
      reply: false,
      summary: 'every required ack is in; the room is sealed',
      round: state.round,
      roomSha: null,
      wsSha: null,
      wsBranch: null,
      wsTarget: null,
      dirty: false,
      issue: null,
      statusAfter: 'SEALED',
    });
    status = 'SEALED';
    meta.sealed_at = nowIso();
  }

  await log.land();
  meta.status = status;
  meta.updated_at = nowIso();
  await saveMeta(meta);
  await touchLease(input.room, input.agent);

  return makeResult({
    type: 'ACK_STOP',
    status,
    round: state.round,
    passes: verify?.passes ?? [],
    acks,
    needVerify: [],
    needAck: missing,
    roomSha: fullRoomSha(verify),
    wsSha: verify?.ws_sha ?? null,
    wsDirty: false,
    events: log.events,
  });
}

export async function kick(
  room: string,
  agent: string,
  by: string,
  reason: string,
): Promise<SignalResult> {
  assertRoomId(room);
  assertAgentId(agent);
  assertAgentId(by);

  return withRoomLock(room, async () => {
    const meta = await loadMeta(room);
    const git = new Git(roomGitDir(room));
    const { state, drifted } = await foldControl(git, meta);
    if (state.status === 'SEALED') {
      throw new MootError('ROOM_SEALED', `room ${room} is sealed`);
    }
    const member = meta.members[agent];
    if (member === undefined) {
      throw new MootError('NOT_MEMBER', `${agent} is not a member of ${room}`);
    }
    if (member.kicked) return currentResult('MEMBER_KICK', meta, state, 'ALREADY_SIGNALED');

    member.kicked = true;
    const verify = state.verify;
    const summary = reason.trim() === '' ? `member ${agent} removed by a human` : reason;
    const log = new ControlLog(git);

    let status: RoomStatus = state.status;
    let effectiveVerify = verify;
    if (drifted && status === 'VERIFYING' && verify !== null) {
      await log.append({
        type: 'ROUND_INVALIDATED',
        from: 'engine',
        to: verify.proposer,
        reply: true,
        summary: `round ${state.round} invalidated: the proposed snapshot changed`,
        round: state.round,
        roomSha: fullRoomSha(verify),
        wsSha: verify.ws_sha,
        wsBranch: verify.ws_branch,
        wsTarget: verify.ws_target,
        dirty: false,
        issue: null,
        statusAfter: 'ACTIVE',
      });
      status = 'ACTIVE';
      effectiveVerify = null;
    }

    await log.append({
      type: 'MEMBER_KICK',
      from: by,
      to: agent,
      reply: true,
      summary,
      round: state.round,
      roomSha: null,
      wsSha: null,
      wsBranch: null,
      wsTarget: null,
      dirty: false,
      issue: null,
      statusAfter: status,
    });

    if (status === 'VERIFYING' && effectiveVerify !== null) {
      const currentVerify = effectiveVerify;
      const verifiers = requiredVerifiers(meta, { ...state, verify: currentVerify });
      const allPassed = verifiers.every((name) => currentVerify.passes.includes(name));
      if (verifiers.length === 0 && currentVerify.passes.length === 0) {
        await log.append({
          type: 'ROUND_INVALIDATED',
          from: 'engine',
          to: currentVerify.proposer,
          reply: true,
          summary: `round ${state.round} invalidated: no required verifier remains after kicking ${agent}`,
          round: state.round,
          roomSha: fullRoomSha(currentVerify),
          wsSha: currentVerify.ws_sha,
          wsBranch: currentVerify.ws_branch,
          wsTarget: currentVerify.ws_target,
          dirty: false,
          issue: null,
          statusAfter: 'ACTIVE',
        });
        status = 'ACTIVE';
        effectiveVerify = null;
      } else if (allPassed) {
        await log.append({
          type: 'CLOSING',
          from: 'engine',
          to: 'all',
          reply: true,
          summary: `every remaining verifier passed for round ${state.round}`,
          round: state.round,
          roomSha: fullRoomSha(currentVerify),
          wsSha: currentVerify.ws_sha,
          wsBranch: currentVerify.ws_branch,
          wsTarget: currentVerify.ws_target,
          dirty: false,
          issue: null,
          statusAfter: 'CLOSING',
        });
        status = 'CLOSING';
      }
    }

    const required = requiredAcks(meta);
    if (status === 'CLOSING' && required.every((name) => state.acks.includes(name))) {
      await log.append({
        type: 'SEALED',
        from: 'engine',
        to: 'all',
        reply: false,
        summary: 'every required ack is in; the room is sealed',
        round: state.round,
        roomSha: null,
        wsSha: null,
        wsBranch: null,
        wsTarget: null,
        dirty: false,
        issue: null,
        statusAfter: 'SEALED',
      });
      status = 'SEALED';
      meta.sealed_at = nowIso();
    }

    await log.land();
    meta.status = status;
    meta.updated_at = nowIso();
    await saveMeta(meta);
    await touchLease(room, by);

    return makeResult({
      type: 'MEMBER_KICK',
      status,
      round: state.round,
      passes: effectiveVerify?.passes ?? [],
      acks: state.acks,
      needVerify:
        status === 'VERIFYING' && effectiveVerify !== null
          ? requiredVerifiers(meta, { ...state, verify: effectiveVerify }).filter(
              (name) => !effectiveVerify.passes.includes(name),
            )
          : [],
      needAck: status === 'CLOSING' ? required.filter((name) => !state.acks.includes(name)) : [],
      roomSha: fullRoomSha(effectiveVerify),
      wsSha: effectiveVerify?.ws_sha ?? null,
      wsDirty: false,
      events: log.events,
    });
  });
}

/**
 * Invalidates an uncloseable VERIFYING/CLOSING round when a dormant room is
 * woken with no active members left. Caller holds the room lock.
 */
export async function invalidateDormantRound(
  git: Git,
  meta: RoomMeta,
  state: RoomState,
): Promise<RoomStatus> {
  if (state.status !== 'VERIFYING' && state.status !== 'CLOSING') return state.status;
  const verify = state.verify;
  const log = new ControlLog(git);
  await log.append({
    type: 'ROUND_INVALIDATED',
    from: 'engine',
    to: verify?.proposer ?? 'all',
    reply: true,
    summary: `round ${state.round} invalidated: room resumed after dormancy with no active members`,
    round: state.round,
    roomSha: fullRoomSha(verify),
    wsSha: verify?.ws_sha ?? null,
    wsBranch: verify?.ws_branch ?? null,
    wsTarget: verify?.ws_target ?? null,
    dirty: false,
    issue: null,
    statusAfter: 'ACTIVE',
  });
  await log.land();
  meta.status = 'ACTIVE';
  meta.updated_at = nowIso();
  return 'ACTIVE';
}

export async function abortRoom(room: string, by: string, reason: string): Promise<SignalResult> {
  assertRoomId(room);
  assertAgentId(by);

  return withRoomLock(room, async () => {
    const meta = await loadMeta(room);
    const git = new Git(roomGitDir(room));
    const { state } = await foldControl(git, meta);
    if (state.status === 'SEALED') {
      throw new MootError('ROOM_SEALED', `room ${room} is already sealed`);
    }
    const summary = reason.trim() === '' ? `room aborted by ${by}` : reason;
    const log = new ControlLog(git);
    const base = {
      round: state.round,
      roomSha: null,
      wsSha: null,
      wsBranch: null,
      wsTarget: null,
      dirty: false,
      issue: null,
      from: by,
      to: 'all',
      reply: false,
    };
    await log.append({ ...base, type: 'ABORT', summary, statusAfter: 'SEALED' });
    await log.append({
      ...base,
      type: 'SEALED',
      from: 'engine',
      summary: `aborted by ${by}; the room is sealed`,
      statusAfter: 'SEALED',
    });
    await log.land();
    meta.status = 'SEALED';
    meta.sealed_at = nowIso();
    meta.updated_at = nowIso();
    await saveMeta(meta);
    await touchLease(room, by);

    const verify = state.verify;
    return makeResult({
      type: 'ABORT',
      status: 'SEALED',
      round: state.round,
      passes: verify?.passes ?? [],
      acks: state.acks,
      needVerify: [],
      needAck: [],
      roomSha: fullRoomSha(verify),
      wsSha: verify?.ws_sha ?? null,
      wsDirty: false,
      events: log.events,
    });
  });
}
