import type { EventKind, StreamEvent } from '../types';
import { MootError } from './errors';
import type { Git } from './git';
import { shaMatches, short } from './ids';
import { formatCommit, parseCommit } from './trailers';

export const REFS: {
  main: 'refs/heads/main';
  control: 'refs/moot/control';
  stream: 'refs/moot/stream';
  notes: 'refs/notes/moot-review';
  issue(id: string): string;
  pr(agent: string, slug: string): string;
} = {
  main: 'refs/heads/main',
  control: 'refs/moot/control',
  stream: 'refs/moot/stream',
  notes: 'refs/notes/moot-review',
  issue: (id: string): string => `refs/moot/issues/${id}`,
  pr: (agent: string, slug: string): string => `refs/heads/pr/${agent}-${slug}`,
};

const TRAILER = {
  kind: 'Moot-Event',
  id: 'Moot-Id',
  ref: 'Moot-Ref',
  commit: 'Moot-Commit',
  type: 'Moot-Type',
  from: 'Moot-From',
  to: 'Moot-To',
  reply: 'Moot-Requires-Reply',
  eta: 'Moot-ETA',
  at: 'Moot-At',
  issue: 'Moot-Issue',
  hop: 'Moot-Hop',
  roomSha: 'Moot-Room-SHA',
  wsSha: 'Moot-Ws-SHA',
  dirty: 'Moot-Workspace-Dirty',
} as const;

const EVENT_KINDS: readonly EventKind[] = ['msg', 'control', 'note', 'file', 'member'];
const MAX_SUMMARY_CHARS = 160;
/** A cursor is `none`, `ALL`, or a 7+ character hex prefix of a stream commit. */
const HEX_PREFIX = /^[0-9a-f]{7,64}$/i;

const WAKE_CONTROL_TYPES = new Set([
  'PROPOSE_DONE',
  'VERIFY_REJECT',
  'CLOSING',
  'SEALED',
  'ABORT',
  'ROUND_INVALIDATED',
]);

export interface PreparedEvent {
  sha: string;
  update: { ref: string; next: string; expected: string | null };
}

export function streamTip(git: Git): Promise<string | null> {
  return git.revParse(REFS.stream);
}

/** Reads a single stream commit by sha in O(1); null when `sha` is null. */
export async function readSingleEvent(git: Git, sha: string | null): Promise<StreamEvent | null> {
  if (sha === null) return null;
  const objects = await git.catFileBatch([sha]);
  const object = objects[0];
  if (object === undefined) return null;
  return eventFromCommit(object.sha, commitMessage(object.content));
}

/**
 * Validates that `since` is a usable stream cursor (`none`, `ALL`, or an
 * ancestor commit of `refs/moot/stream`) in O(1) without reading all bodies.
 */
export async function validateCursor(git: Git, since: string): Promise<void> {
  if (since === 'ALL' || since === 'none') return;
  const tip = await streamTip(git);
  if (tip === null) throw badCursor(since);

  const normalized = since.toLowerCase();
  if (normalized === tip) return;
  if (!HEX_PREFIX.test(normalized)) throw badCursor(since);

  const cursor = await git.revParse(`${normalized}^{commit}`);
  if (cursor === null || !shaMatches(cursor, normalized)) {
    const events = await readChain(git);
    if (!events.some((event) => shaMatches(event.sha, since))) throw badCursor(since);
    return;
  }

  if (cursor === tip) return;
  const check = await git.run(['merge-base', '--is-ancestor', cursor, tip]);
  if (check.code === 0) return;
  if (check.code === 1) throw badCursor(since);
  throw gitFailure('merge-base', check.stderr);
}

function eventTrailers(ev: Omit<StreamEvent, 'sha'>): Record<string, string> {
  const trailers: Record<string, string> = {
    [TRAILER.kind]: ev.kind,
    [TRAILER.id]: ev.id,
    [TRAILER.ref]: ev.ref,
    [TRAILER.commit]: ev.commit,
    [TRAILER.type]: ev.type,
    [TRAILER.from]: ev.from,
    [TRAILER.to]: ev.to,
    [TRAILER.reply]: ev.reply ? 'true' : 'false',
    [TRAILER.eta]: ev.eta ?? '',
    [TRAILER.at]: ev.at,
    [TRAILER.issue]: ev.issue ?? '',
    [TRAILER.hop]: ev.hop === null ? '' : String(ev.hop),
    [TRAILER.roomSha]: ev.room_sha ?? '',
    [TRAILER.wsSha]: ev.ws_sha ?? '',
  };
  // The key is absent unless the event records an inexact workspace snapshot.
  if (ev.ws_dirty) trailers[TRAILER.dirty] = 'true';
  return trailers;
}

function orNull(value: string | undefined): string | null {
  return value === undefined || value === '' ? null : value;
}

/** DESIGN 5: `summary` is the first line of the content, at most 160 chars. */
function summaryLine(text: string): string {
  const first = text.split(/\r\n|\n|\r/)[0] ?? '';
  const chars = [...first];
  return chars.length <= MAX_SUMMARY_CHARS ? first : chars.slice(0, MAX_SUMMARY_CHARS).join('');
}

/** The message of a raw commit object is everything after its first blank line. */
function commitMessage(content: Buffer): string {
  const text = content.toString('utf8');
  const separator = text.indexOf('\n\n');
  return separator < 0 ? '' : text.slice(separator + 2);
}

function eventFromCommit(sha: string, message: string): StreamEvent {
  const { body, trailers } = parseCommit(message);
  const kind = trailers[TRAILER.kind] as EventKind | undefined;
  if (kind === undefined || !EVENT_KINDS.includes(kind)) {
    throw new MootError('INTERNAL', `stream commit ${short(sha)} carries no valid Moot-Event`);
  }

  const hopText = trailers[TRAILER.hop] ?? '';
  const hop = hopText === '' ? null : Number(hopText);
  if (hop !== null && !Number.isInteger(hop)) {
    throw new MootError('INTERNAL', `stream commit ${short(sha)} carries a bad Moot-Hop`);
  }

  return {
    sha,
    kind,
    id: trailers[TRAILER.id] ?? '',
    ref: trailers[TRAILER.ref] ?? '',
    commit: trailers[TRAILER.commit] ?? '',
    type: trailers[TRAILER.type] ?? '',
    from: trailers[TRAILER.from] ?? '',
    to: trailers[TRAILER.to] ?? '',
    reply: trailers[TRAILER.reply] === 'true',
    eta: orNull(trailers[TRAILER.eta]),
    at: trailers[TRAILER.at] ?? '',
    summary: body,
    issue: orNull(trailers[TRAILER.issue]),
    hop,
    room_sha: orNull(trailers[TRAILER.roomSha]),
    ws_sha: orNull(trailers[TRAILER.wsSha]),
    ws_dirty: trailers[TRAILER.dirty] === 'true',
  };
}

async function readCommits(git: Git, shas: string[]): Promise<StreamEvent[]> {
  if (shas.length === 0) return [];
  const objects = await git.catFileBatch(shas);
  return objects.map((object) => eventFromCommit(object.sha, commitMessage(object.content)));
}

async function readChain(git: Git): Promise<StreamEvent[]> {
  const newestFirst = await git.revList(REFS.stream);
  if (newestFirst.length === 0) return [];
  return readCommits(git, newestFirst.slice().reverse());
}

function badCursor(since: string): MootError {
  return new MootError('BAD_CURSOR', `cursor ${since} is not a stream commit`);
}

function gitFailure(command: string, stderr: string): MootError {
  const line =
    stderr
      .split('\n')
      .find((candidate) => candidate.trim() !== '')
      ?.trim() ?? '';
  return new MootError(
    'GIT_ERROR',
    line === '' ? `git ${command} failed` : `git ${command}: ${line}`,
  );
}

/** True when a raw commit object lists `parent` among its header parents. */
function hasParent(content: Buffer, parent: string): boolean {
  const text = content.toString('utf8');
  const separator = text.indexOf('\n\n');
  const header = separator < 0 ? text : text.slice(0, separator);
  return header.split('\n').includes(`parent ${parent}`);
}

/**
 * Builds the stream commit and returns the ref update that would publish it.
 * The ref is not moved: the caller lands this update together with its own
 * content ref in a single `git.updateRefs` transaction.
 */
export async function prepareEvent(git: Git, ev: Omit<StreamEvent, 'sha'>): Promise<PreparedEvent> {
  const parent = await streamTip(git);
  const tree = await git.emptyTree();
  const sha = await git.commitTree({
    tree,
    parents: parent === null ? [] : [parent],
    message: formatCommit(summaryLine(ev.summary), eventTrailers(ev)),
    author: ev.from === '' ? 'engine' : ev.from,
  });
  return { sha, update: { ref: REFS.stream, next: sha, expected: parent } };
}

/** Only for writes that move no other ref. */
export async function appendEvent(git: Git, ev: Omit<StreamEvent, 'sha'>): Promise<string> {
  const { sha, update } = await prepareEvent(git, ev);
  await git.updateRefs([update]);
  return sha;
}

export async function readEvents(git: Git, since: string | null): Promise<StreamEvent[]> {
  if (since === null) return [];
  const tip = await streamTip(git);
  // `none` is the empty-room cursor printed by `open`; it means "read the
  // whole chain", exactly like `ALL`, including before the stream exists.
  if (since === 'ALL' || since === 'none') return tip === null ? [] : readChain(git);
  if (tip === null) throw badCursor(since);

  const normalized = since.toLowerCase();
  // The watcher's common case: its cursor is still the tip, so nothing is new.
  if (normalized === tip) return [];
  if (!HEX_PREFIX.test(normalized)) throw badCursor(since);

  const cursor = await git.revParse(`${normalized}^{commit}`);
  if (cursor === null || !shaMatches(cursor, normalized)) {
    // Git cannot resolve the abbreviation (ambiguous, or not a commit). Fall
    // back to the full scan so unusual cursors keep the meaning they always
    // had; the watcher never takes this path.
    const events = await readChain(git);
    const index = events.findIndex((event) => shaMatches(event.sha, since));
    if (index < 0) throw badCursor(since);
    return events.slice(index + 1);
  }

  const range = await git.run(['rev-list', '--reverse', `${cursor}..${tip}`]);
  if (range.code !== 0) throw gitFailure('rev-list', range.stderr);
  const shas = range.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
  const objects = await git.catFileBatch(shas);

  // The stream is a linear chain: the oldest commit after the cursor is its
  // child. When it is not, the cursor was never a stream commit.
  if (cursor !== tip) {
    const oldest = objects[0];
    if (oldest === undefined || !hasParent(oldest.content, cursor)) {
      throw badCursor(since);
    }
  }
  return objects.map((object) => eventFromCommit(object.sha, commitMessage(object.content)));
}

export async function findEvent(git: Git, id: string): Promise<StreamEvent | null> {
  const events = await readEvents(git, 'ALL');
  return events.find((ev) => ev.id === id) ?? null;
}

export function shouldWake(ev: StreamEvent, me: string): boolean {
  switch (ev.kind) {
    case 'control':
      if (WAKE_CONTROL_TYPES.has(ev.type)) return true;
      return ev.type === 'MEMBER_KICK' && ev.to === me;
    case 'msg':
      if (ev.from === me) return false;
      if (ev.to !== me && ev.to !== 'all') return false;
      return ev.type === 'blocked' || (ev.reply && ev.type !== 'ack');
    case 'note':
      return ev.from !== me && (ev.to === me || ev.to === 'all') && ev.reply;
    default:
      return false;
  }
}
