import {
  assertKnownOpts,
  optBool,
  optInt,
  optString,
  parseArgs,
  rejectUnexpectedPositional,
} from '../args';
import { MootError } from '../core/errors';
import { dormantIdleMs, dropUnheardMembers, gcZombies } from '../core/gc';
import { Git } from '../core/git';
import { joinNext } from '../core/hints';
import { newUlid, nowIso, short } from '../core/ids';
import { withRoomLock } from '../core/lock';
import { markSeen, readSeen } from '../core/messages';
import { roomGitDir } from '../core/paths';
import { isPidAlive, procIdentity } from '../core/proc';
import { registryRequire, registryUpdate } from '../core/registry';
import { escapeUntrusted, formatAge, newNonce, renderEvents, wrapUntrusted } from '../core/render';
import {
  activeMembers,
  addMember,
  isMember,
  leaseAgeSec,
  loadMeta,
  recordSession,
  saveMeta,
  touchLease,
} from '../core/room';
import { rulesCard } from '../core/rules';
import { deriveState, invalidateDormantRound, resolveAgent } from '../core/state';
import { appendEvent, REFS, readEvents, streamTip } from '../core/stream';
import { parseCommit } from '../core/trailers';
import type { Io, Member, RoomMeta, Watcher } from '../types';

const NONCE = newNonce();
const DEFAULT_N = 8;
const JOIN_BODY_CHARS = 1200;
const INDEX_LIMIT = 40;
const RECENT_SEC = 90;

function usage(message: string): never {
  throw new MootError('USAGE', message);
}

/** Peer text is escaped before display; a line break never splits a record. */
function field(value: string): string {
  return escapeUntrusted(value).replace(/\r\n|\n|\r/g, ' ');
}

async function isLiveWatcher(watcher: Watcher): Promise<boolean> {
  if (!isPidAlive(watcher.pid)) return false;
  // An empty recorded lstart, or a `ps` that cannot answer, leaves the
  // identity unknown: unknown counts as live, so a keep decision never
  // mistakes a blocked `ps` for a dead watcher.
  if (watcher.lstart === '') return true;
  const identity = await procIdentity(watcher.pid);
  return identity === null || identity.lstart === watcher.lstart;
}

/** DESIGN 8: a watcher pid counts only while its `lstart` still matches. */
async function hasLiveWatcher(watchers: Watcher[], agent: string): Promise<boolean> {
  for (const watcher of watchers) {
    if (watcher.agent !== agent) continue;
    if (await isLiveWatcher(watcher)) return true;
  }
  return false;
}

async function livenessCell(room: string, watchers: Watcher[], agent: string): Promise<string> {
  if (await hasLiveWatcher(watchers, agent)) return 'active';
  const age = await leaseAgeSec(room, agent);
  if (age === null) return 'gone';
  return age <= RECENT_SEC ? 'recent' : `idle ${formatAge(age)}`;
}

async function memberCell(
  room: string,
  watchers: Watcher[],
  agent: string,
  member: Member,
): Promise<string> {
  const flags = [field(member.role), member.observer ? 'observer' : 'reviewer'];
  if (member.kicked) flags.push('kicked');
  flags.push(await livenessCell(room, watchers, agent));
  return `${agent}(${flags.join(',')})`;
}

/** A content commit's message is everything after the header's blank line. */
function commitBody(raw: string): string {
  const separator = raw.indexOf('\n\n');
  return separator < 0 ? '' : parseCommit(raw.slice(separator + 2)).body;
}

interface JoinOutcome {
  meta: RoomMeta;
  status: RoomMeta['status'];
  invalidated: boolean;
  observer: boolean;
  cursor: string;
  unread: number;
  recap: string[];
  delivered: string[];
}

export async function run(argv: string[], io: Io): Promise<number> {
  const parsed = parseArgs(argv, ['observer', 'force', 'gc']);
  assertKnownOpts(parsed, ['room', 'agent', 'role', 'observer', 'force', 'n', 'gc']);
  rejectUnexpectedPositional(parsed);

  const room = optString(parsed, 'room');
  if (room === undefined || room === '') usage('missing --room');

  // Opportunistic GC (DESIGN 9) runs before the room is required, so a room
  // collected by this pass fails below with the normal ROOM_NOT_FOUND.
  const removed = optBool(parsed, 'gc', true) ? await gcZombies() : [];
  if (removed.length > 0) {
    io.out(`GC removed=${removed.length} ids=${removed.join(',')}`);
  }

  // DESIGN 4.1: an unregistered room is ROOM_NOT_FOUND even if its directory
  // still exists, so this is the first thing every room command does.
  await registryRequire(room);

  const agent = resolveAgent(optString(parsed, 'agent'));
  const roleOpt = optString(parsed, 'role');
  if (roleOpt !== undefined && roleOpt.trim() === '') usage('option --role must not be empty');
  const asObserver = optBool(parsed, 'observer');
  const force = optBool(parsed, 'force');
  const n = optInt(parsed, 'n') ?? DEFAULT_N;
  if (n < 1) usage('option --n expects a positive integer');

  const git = new Git(roomGitDir(room));

  const outcome = await withRoomLock(room, async (): Promise<JoinOutcome> => {
    const meta = await loadMeta(room);

    if (!force && (await hasLiveWatcher(meta.watchers, agent))) {
      throw new MootError(
        'AGENT_ID_IN_USE',
        `agent ${agent} already has a live watcher (pass --force to ignore)`,
      );
    }

    const state = await deriveState(git, meta);
    if (state.status === 'SEALED') {
      throw new MootError('ROOM_SEALED', `room ${room} is sealed`);
    }
    if (meta.members[agent]?.kicked === true) {
      throw new MootError('KICKED', `agent ${agent} was kicked from room ${room}`);
    }

    // join is the only way into a dormant room. When it wakes one, it keeps
    // only the members the engine has heard from, so the resumed room can
    // still gather the acknowledgements it needs to seal. If that drops every
    // active member of a verifying/closing room, invalidate the stalled round
    // so the waking joiner can resume work instead of becoming a read-only observer.
    let changed = false;
    let invalidated = false;
    const wasDormant = meta.dormant_at !== null;
    if (wasDormant) {
      changed = await dropUnheardMembers(room, meta, dormantIdleMs());
      meta.dormant_at = null;
      changed = true;
      if (
        activeMembers(meta).length === 0 &&
        (state.status === 'VERIFYING' || state.status === 'CLOSING')
      ) {
        state.status = await invalidateDormantRound(git, meta, state);
        invalidated = true;
      }
    }

    const existing = isMember(meta, agent);
    const observer = existing
      ? meta.members[agent].observer
      : asObserver || state.status === 'VERIFYING' || state.status === 'CLOSING';
    const role =
      roleOpt ?? (existing ? meta.members[agent].role : observer ? 'observer' : 'member');

    let joined = false;
    if (!existing) {
      addMember(meta, agent, role, observer);
      joined = true;
      changed = true;
    } else if (
      roleOpt !== undefined &&
      roleOpt !== meta.members[agent].role &&
      state.status === 'ACTIVE'
    ) {
      meta.members[agent].role = roleOpt;
      changed = true;
    }
    if (meta.parked.some((entry) => entry.agent === agent)) {
      meta.parked = meta.parked.filter((entry) => entry.agent !== agent);
      changed = true;
    }
    if (changed) await saveMeta(meta);

    if (joined) {
      await appendEvent(git, {
        kind: 'member',
        id: `ctl_${newUlid()}`,
        ref: REFS.stream,
        commit: '',
        type: 'MEMBER_JOIN',
        from: agent,
        to: 'all',
        reply: false,
        eta: null,
        at: nowIso(),
        summary: `joined as ${observer ? 'observer' : field(role)}`,
        issue: null,
        hop: null,
        room_sha: null,
        ws_sha: null,
        ws_dirty: false,
      });
    }

    await touchLease(room, agent);

    const cursor = short(await streamTip(git));
    const events = await readEvents(git, 'ALL');
    const seen = await readSeen(room, agent);

    // Only messages that concern this agent: another pair's private traffic
    // and the agent's own messages are not part of the recap.
    const visible = events.filter(
      (ev) => ev.kind === 'msg' && ev.from !== agent && (ev.to === 'all' || ev.to === agent),
    );
    const unseen = visible.filter((ev) => !seen.has(ev.id));
    const full = unseen.slice(-n).reverse();
    const fullIds = new Set(full.map((ev) => ev.id));
    const older = visible
      .filter((ev) => !fullIds.has(ev.id))
      .slice(-INDEX_LIMIT)
      .reverse();
    const displayed = [...full, ...older];

    const bodies = new Map<string, string>();
    if (full.length > 0) {
      const commits = full.map((ev) => ev.commit).filter((commit) => commit !== '');
      const objects = await git.catFileBatch([...new Set(commits)]);
      const bySha = new Map(objects.map((object) => [object.sha, object.content.toString('utf8')]));
      for (const ev of full) {
        bodies.set(ev.id, ev.commit === '' ? '' : commitBody(bySha.get(ev.commit) ?? ''));
      }
    }

    const recap = renderEvents(
      displayed,
      bodies,
      { maxBodyChars: JOIN_BODY_CHARS, maxTotalChars: Number.MAX_SAFE_INTEGER },
      { room, maxHops: meta.max_hops, mcp: io.mcp !== undefined },
    );

    // Only what the recap actually delivered is marked seen; messages beyond
    // the n + 40 cap stay unseen for the next join. markSeen takes the room
    // lock itself, so it runs after this section releases it.
    return {
      meta,
      status: state.status,
      invalidated,
      observer: meta.members[agent].observer,
      cursor,
      unread: unseen.length,
      recap,
      delivered: displayed.map((ev) => ev.id),
    };
  });

  if (outcome.invalidated) {
    await registryUpdate(room, {
      status: outcome.status,
      updated_at: outcome.meta.updated_at,
    });
  }

  if (outcome.delivered.length > 0) {
    await markSeen(room, agent, outcome.delivered);
  }
  if (io.sessionPid !== undefined) {
    await recordSession(room, agent, io.sessionPid, { wake: false });
  }

  io.out(`ROOM ${room} ${outcome.status}`);
  if (outcome.observer) io.out(`JOINED_AS_OBSERVER state=${outcome.status}`);
  io.out('SPEC');
  for (const line of wrapUntrusted(
    'MESSAGE',
    { from: 'spec', id: room },
    outcome.meta.spec,
    NONCE,
  )) {
    io.out(line);
  }

  const cells: string[] = [];
  for (const name of Object.keys(outcome.meta.members).sort()) {
    cells.push(await memberCell(room, outcome.meta.watchers, name, outcome.meta.members[name]));
  }
  io.out(`MEMBERS ${cells.join(' ')}`);
  io.out(`CURSOR ${outcome.cursor}`);
  io.out(`UNREAD ${outcome.unread}`);
  for (const line of outcome.recap) io.out(line);
  for (const line of rulesCard(
    {
      room,
      agent,
      cursor: outcome.cursor,
      status: outcome.status,
    },
    io.mcp,
  )) {
    io.out(line);
  }
  io.out(joinNext(io, room, agent, outcome.cursor));
  return 0;
}
