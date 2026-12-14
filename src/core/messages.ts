import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { RoomMeta, StreamEvent } from '../types';
import { MootError } from './errors';
import { Git } from './git';
import { newUlid, nowIso, short } from './ids';
import { withRoomLock } from './lock';
import { roomGitDir, seenPath } from './paths';
import { assertAgentId, assertRoomId, isMember, loadMeta, saveMeta, touchLease } from './room';
import { deriveState } from './state';
import { prepareEvent, REFS, readEvents } from './stream';
import { formatCommit, parseCommit } from './trailers';

export const MSG_TYPES = ['info', 'question', 'answer', 'request', 'blocked', 'ack'] as const;
export const CONTROL_TYPES = ['PROPOSE_DONE', 'VERIFY_PASS', 'VERIFY_REJECT', 'ACK_STOP'] as const;

const MAX_BODY_CHARS = 16_000;
const MESSAGE_LIMIT = 200;
const PINGPONG_LIMIT = 8;
const MAX_SUMMARY_CHARS = 160;
const ISSUE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MESSAGE_ID_RE = /^\S{1,128}$/;

export interface PostInput {
  room: string;
  agent: string;
  issue?: string;
  to: string;
  type: string;
  body: string;
  eta?: string;
  reply?: boolean;
  wsTarget?: string;
  wsBranch?: string;
  wsSha?: string;
  id?: string;
}

export interface PostResult {
  id: string;
  sha: string;
  issue: string;
  hop: number;
  maxHops: number;
  duplicate: boolean;
  event: StreamEvent;
}

export interface ReviewResult {
  id: string;
  sha: string;
  target: string;
  event: StreamEvent;
}

export function defaultReply(type: string): boolean {
  return type === 'question' || type === 'request' || type === 'blocked';
}

function isMsgType(type: string): type is (typeof MSG_TYPES)[number] {
  return MSG_TYPES.includes(type as (typeof MSG_TYPES)[number]);
}

function assertIssueId(id: string): void {
  if (!ISSUE_ID_RE.test(id)) {
    throw new MootError('BAD_ISSUE_ID', `invalid issue id: ${JSON.stringify(id)}`);
  }
}

function assertMessageBody(body: string): void {
  const size = [...body].length;
  if (size < 1 || size > MAX_BODY_CHARS) {
    throw new MootError('BODY_TOO_LARGE', `message body must be 1..${MAX_BODY_CHARS} characters`);
  }
}

function assertNoteBody(body: string): void {
  if ([...body].length > MAX_BODY_CHARS) {
    throw new MootError(
      'BODY_TOO_LARGE',
      `review body must be at most ${MAX_BODY_CHARS} characters`,
    );
  }
}

/** The control chain is authoritative; the cached status is a display cache. */
async function assertRoomWritable(git: Git, meta: RoomMeta): Promise<void> {
  const state = await deriveState(git, meta);
  if (state.status === 'SEALED') {
    throw new MootError('ROOM_SEALED', `room ${meta.id} is sealed`);
  }
}

function assertWriter(room: string, meta: RoomMeta, agent: string): void {
  const member = meta.members[agent];
  if (member === undefined) {
    throw new MootError('NOT_MEMBER', `agent ${agent} is not a member of room ${room}`);
  }
  if (member.observer) {
    throw new MootError('OBSERVER_READONLY', `agent ${agent} is an observer of room ${room}`);
  }
  if (member.kicked) {
    throw new MootError('KICKED', `agent ${agent} was kicked from room ${room}`);
  }
}

/** The first line of the content, capped: the value `prepareEvent` stores. */
function summaryOf(text: string): string {
  const first = text.split(/\r\n|\n|\r/)[0] ?? '';
  const chars = [...first];
  return chars.length <= MAX_SUMMARY_CHARS ? first : chars.slice(0, MAX_SUMMARY_CHARS).join('');
}

/** Everything after the first blank line of a raw commit object. */
function commitMessage(raw: string): string {
  const separator = raw.indexOf('\n\n');
  return separator < 0 ? '' : raw.slice(separator + 2);
}

/**
 * DESIGN 6: count the newest consecutive reply-required messages of one
 * pair (including `--to all` back-and-forth between two participants). Any
 * non-message event, any message that requires no reply, or any message that
 * widens the active pair past two distinct agents ends the run.
 */
function pingpongReached(events: StreamEvent[], from: string, to: string): boolean {
  const participants = new Set<string>([from]);
  if (to !== 'all') participants.add(to);
  let count = 0;
  let fromSeenInRun = false;
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event.kind !== 'msg' || !event.reply) break;
    const nextParticipants = new Set(participants);
    nextParticipants.add(event.from);
    if (event.to !== 'all') nextParticipants.add(event.to);
    if (nextParticipants.size > 2) break;
    participants.clear();
    for (const participant of nextParticipants) participants.add(participant);
    if (event.from === from || event.to === from) fromSeenInRun = true;
    count += 1;
  }
  return count >= PINGPONG_LIMIT && fromSeenInRun;
}

function messageCount(events: StreamEvent[]): number {
  let count = 0;
  for (const event of events) if (event.kind === 'msg') count += 1;
  return count;
}

async function resolveTargetCommit(git: Git, input: string): Promise<string> {
  if (!/^[0-9a-fA-F]{7,64}$/.test(input)) {
    throw new MootError('UNKNOWN_SHA', `unknown commit: ${input}`);
  }
  const target = await git.revParse(input);
  if (target === null) throw new MootError('UNKNOWN_SHA', `unknown commit: ${input}`);
  // `rev-parse --verify` echoes a full 40-hex name even when no such object
  // exists, so the object itself is required to exist and to be a commit.
  const type = await git.run(['cat-file', '-t', target]);
  if (type.code !== 0 || type.stdout.trim() !== 'commit') {
    throw new MootError('UNKNOWN_SHA', `not a commit: ${input}`);
  }
  return target;
}

export async function postMessage(input: PostInput): Promise<PostResult> {
  assertAgentId(input.agent);
  if (!isMsgType(input.type)) {
    throw new MootError('USAGE', `unknown message type: ${input.type}`);
  }
  if (input.issue !== undefined) assertIssueId(input.issue);
  if (input.id !== undefined && !MESSAGE_ID_RE.test(input.id)) {
    throw new MootError('USAGE', `invalid message id: ${JSON.stringify(input.id)}`);
  }
  const reply = input.reply ?? defaultReply(input.type);

  return withRoomLock(input.room, async () => {
    const meta = await loadMeta(input.room);
    const git = new Git(roomGitDir(input.room));

    await assertRoomWritable(git, meta);
    assertWriter(input.room, meta, input.agent);
    if (input.to !== 'all' && !isMember(meta, input.to)) {
      throw new MootError(
        'UNKNOWN_TARGET',
        `unknown target: ${input.to} (not a member yet; see moot inspect ${input.room}, or send --to all)`,
      );
    }
    assertMessageBody(input.body);

    const events = await readEvents(git, 'ALL');

    // An idempotent retry must win over every fuse: it writes nothing.
    // Reusing the same id under a different issue is DUPLICATE_ID.
    if (input.id !== undefined) {
      const existing = events.find((event) => event.kind === 'msg' && event.id === input.id);
      if (existing !== undefined) {
        if (input.issue !== undefined && existing.issue !== input.issue) {
          throw new MootError(
            'DUPLICATE_ID',
            `message id ${input.id} already exists on issue ${existing.issue ?? 'unknown'}`,
          );
        }
        return {
          id: existing.id,
          sha: existing.commit,
          issue: existing.issue ?? input.issue ?? '',
          hop: existing.hop ?? 1,
          maxHops: meta.max_hops,
          duplicate: true,
          event: existing,
        };
      }
    }

    const issue = input.issue ?? `iss_${newUlid()}`;
    const issueRef = REFS.issue(issue);
    const issueTip = await git.revParse(issueRef);
    const hop = issueTip === null ? 1 : (await git.revListCount(issueRef)) + 1;
    if (hop > meta.max_hops) {
      throw new MootError('HOP_LIMIT', 'ESCALATE_TO_HUMAN: issue hop limit reached');
    }

    if (reply && pingpongReached(events, input.agent, input.to)) {
      throw new MootError(
        'PINGPONG_LIMIT',
        'ESCALATE_TO_HUMAN: ping-pong limit reached; stop and ask the human',
      );
    }
    if (messageCount(events) >= MESSAGE_LIMIT) {
      throw new MootError(
        'MESSAGE_LIMIT',
        'ESCALATE_TO_HUMAN: room message limit reached; stop and ask the human',
      );
    }

    const id = input.id ?? `msg_${newUlid()}`;
    const at = nowIso();
    const roomSha = await git.revParse(REFS.main);
    const message = formatCommit(input.body, {
      'Moot-Id': id,
      'Moot-Type': input.type,
      'Moot-From': input.agent,
      'Moot-To': input.to,
      'Moot-Requires-Reply': reply ? 'true' : 'false',
      'Moot-ETA': input.eta ?? '',
      'Moot-Hop': String(hop),
      'Moot-Max-Hops': String(meta.max_hops),
      'Moot-Issue': issue,
      'Moot-Room-SHA': short(roomSha),
      'Moot-Workspace-Target': input.wsTarget ?? '',
      'Moot-Workspace-Branch': input.wsBranch ?? '',
      'Moot-Workspace-SHA': input.wsSha ?? '',
      'Moot-At': at,
    });
    const commit = await git.commitTree({
      tree: await git.emptyTree(),
      parents: issueTip === null ? [] : [issueTip],
      message,
      author: input.agent,
    });

    const data: Omit<StreamEvent, 'sha'> = {
      kind: 'msg',
      id,
      ref: issueRef,
      commit,
      type: input.type,
      from: input.agent,
      to: input.to,
      reply,
      eta: input.eta ?? null,
      at,
      summary: summaryOf(input.body),
      issue,
      hop,
      room_sha: roomSha,
      ws_sha: input.wsSha ?? null,
      ws_dirty: false,
    };
    const prepared = await prepareEvent(git, data);
    await git.updateRefs([{ ref: issueRef, next: commit, expected: issueTip }, prepared.update]);

    await touchLease(input.room, input.agent);
    meta.updated_at = at;
    await saveMeta(meta);

    return {
      id,
      sha: commit,
      issue,
      hop,
      maxHops: meta.max_hops,
      duplicate: false,
      event: { ...data, sha: prepared.sha },
    };
  });
}

export async function showMessage(
  room: string,
  id: string,
): Promise<{ ev: StreamEvent; body: string }[]> {
  await loadMeta(room);
  const git = new Git(roomGitDir(room));
  const events = await readEvents(git, 'ALL');

  let selected: StreamEvent[];
  if (id.startsWith('iss_')) {
    selected = events.filter((event) => event.kind === 'msg' && event.issue === id);
    if (selected.length === 0) {
      throw new MootError('UNKNOWN_TARGET', `unknown issue: ${id}`);
    }
  } else {
    const event = events.find((candidate) => candidate.kind === 'msg' && candidate.id === id);
    if (event === undefined) {
      throw new MootError(
        'UNKNOWN_TARGET',
        `unknown message: ${id} (moot show takes msg_ID or iss_ID; control and file events appear in moot watch and moot inspect)`,
      );
    }
    selected = [event];
  }

  const objects = await git.catFileBatch(selected.map((event) => event.commit));
  const out: { ev: StreamEvent; body: string }[] = [];
  for (let i = 0; i < selected.length; i++) {
    const event = selected[i];
    const object = objects[i];
    if (object === undefined) {
      throw new MootError('INTERNAL', `missing content commit for ${event.id}`);
    }
    out.push({
      ev: event,
      body: parseCommit(commitMessage(object.content.toString('utf8'))).body,
    });
  }
  return out;
}

export async function reviewCommit(input: {
  room: string;
  agent: string;
  sha: string;
  verdict: 'PASS' | 'COMMENT';
  body: string;
  reply?: boolean;
}): Promise<ReviewResult> {
  assertAgentId(input.agent);
  if (input.verdict !== 'PASS' && input.verdict !== 'COMMENT') {
    throw new MootError('USAGE', `invalid verdict: ${input.verdict}`);
  }
  assertNoteBody(input.body);

  return withRoomLock(input.room, async () => {
    const meta = await loadMeta(input.room);
    const git = new Git(roomGitDir(input.room));

    await assertRoomWritable(git, meta);
    assertWriter(input.room, meta, input.agent);
    const target = await resolveTargetCommit(git, input.sha);

    const targetMessage = commitMessage(await git.catFile(target));
    const author = parseCommit(targetMessage).trailers['Moot-From'];
    const to = author !== undefined && author !== '' ? author : 'all';
    const reply = input.reply ?? input.verdict === 'COMMENT';

    const note = `[${input.verdict}] ${input.agent}: ${input.body}`;
    const notes = await git.prepareNotes(target, note, input.agent);

    const id = `note_${newUlid()}`;
    const at = nowIso();
    const data: Omit<StreamEvent, 'sha'> = {
      kind: 'note',
      id,
      ref: REFS.notes,
      commit: notes.sha,
      type: input.verdict,
      from: input.agent,
      to,
      reply,
      eta: null,
      at,
      summary: summaryOf(note),
      issue: null,
      hop: null,
      room_sha: await git.revParse(REFS.main),
      ws_sha: null,
      ws_dirty: false,
    };
    const prepared = await prepareEvent(git, data);
    await git.updateRefs([notes.update, prepared.update]);

    await touchLease(input.room, input.agent);
    meta.updated_at = at;
    await saveMeta(meta);

    return {
      id,
      sha: notes.sha,
      target,
      event: { ...data, sha: prepared.sha },
    };
  });
}

export async function readSeen(room: string, agent: string): Promise<Set<string>> {
  assertRoomId(room);
  assertAgentId(agent);
  let raw: string;
  try {
    raw = await readFile(seenPath(room, agent), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return new Set();
    throw err;
  }
  const seen = new Set<string>();
  for (const line of raw.split('\n')) {
    const id = line.trim();
    if (id !== '') seen.add(id);
  }
  return seen;
}

export async function markSeen(room: string, agent: string, ids: string[]): Promise<void> {
  assertRoomId(room);
  assertAgentId(agent);
  if (ids.length === 0) return;
  await withRoomLock(room, async () => {
    const seen = await readSeen(room, agent);
    const before = seen.size;
    for (const id of ids) {
      const value = id.trim();
      if (value !== '') seen.add(value);
    }
    if (seen.size === before) return;

    const file = seenPath(room, agent);
    await mkdir(path.dirname(file), { recursive: true });
    const tmp = path.join(
      path.dirname(file),
      `.${path.basename(file)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`,
    );
    try {
      await writeFile(tmp, `${[...seen].join('\n')}\n`, 'utf8');
      await rename(tmp, file);
    } catch (err) {
      await rm(tmp, { force: true });
      throw err;
    }
  });
}
