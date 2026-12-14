import { assertKnownOpts, optString, parseArgs, rejectUnexpectedPositional } from '../args';
import { MootError } from '../core/errors';
import { listFiles } from '../core/files';
import { Git } from '../core/git';
import { short } from '../core/ids';
import { roomGitDir } from '../core/paths';
import { isPidAlive, procIdentity } from '../core/proc';
import { registryRequire } from '../core/registry';
import { escapeUntrusted, formatAge, newNonce, renderEvents, wrapUntrusted } from '../core/render';
import { isMember, leaseAgeSec, loadMeta, recordSession } from '../core/room';
import { deriveState, requiredAcks, requiredVerifiers, resolveAgent } from '../core/state';
import { readEvents } from '../core/stream';
import type { Io, RoomMeta } from '../types';

const NONCE = newNonce();
const RECENT_EVENTS = 10;
const RECENT_LEASE_SEC = 90;

function oneLine(text: string): string {
  return escapeUntrusted(text).replace(/\r\n|\n|\r/g, ' ');
}

type Liveness = 'active' | 'recent' | 'idle' | 'gone';

async function liveness(meta: RoomMeta, agent: string): Promise<Liveness> {
  for (const watcher of meta.watchers) {
    if (watcher.agent !== agent) continue;
    if (!isPidAlive(watcher.pid)) continue;
    // Unknown identity (empty lstart, or no usable `ps`) counts as active:
    // inspect never reports a running watcher as gone on a guess.
    if (watcher.lstart === '') return 'active';
    const identity = await procIdentity(watcher.pid);
    if (identity === null || identity.lstart === watcher.lstart) return 'active';
  }
  const age = await leaseAgeSec(meta.id, agent);
  if (age === null) return 'gone';
  return age <= RECENT_LEASE_SEC ? 'recent' : 'idle';
}

async function memberField(meta: RoomMeta, agent: string): Promise<string> {
  const member = meta.members[agent];
  if (member === undefined) return `${agent}(gone)`;
  const labels = [oneLine(member.role)];
  if (member.observer) labels.push('observer');
  if (member.kicked) labels.push('kicked');
  const state = await liveness(meta, agent);
  if (state === 'recent' || state === 'idle') {
    const age = await leaseAgeSec(meta.id, agent);
    labels.push(age === null ? state : `${state} ${formatAge(age)}`);
  } else {
    labels.push(state);
  }
  return `${agent}(${labels.filter((label) => label !== '').join(',')})`;
}

export async function run(argv: string[], io: Io): Promise<number> {
  const parsed = parseArgs(argv);
  // The MCP server forwards an explicit caller agent for symmetry with the
  // other room ops; inspect is read-only and shows every member, so the value
  // does not change the output.
  assertKnownOpts(parsed, ['room', 'agent']);
  rejectUnexpectedPositional(parsed, { allowed: 1 });
  const positional = parsed.positional[0];
  const room = optString(parsed, 'room');
  if (positional !== undefined && room !== undefined && positional !== room) {
    throw new MootError('USAGE', '--room and the positional ID disagree');
  }
  const id = positional ?? room;
  if (id === undefined) throw new MootError('USAGE', 'usage: moot inspect ID|--room ID');

  const agent = resolveAgent(optString(parsed, 'agent'));
  await registryRequire(id);
  const meta = await loadMeta(id);
  if (io.sessionPid !== undefined && isMember(meta, agent)) {
    await recordSession(id, agent, io.sessionPid, { wake: false });
  }
  const git = new Git(roomGitDir(id));
  const state = await deriveState(git, meta);

  io.out(`ROOM ${meta.id} ${state.status}`);
  io.out(`WORKSPACE ${meta.workspace === null ? 'none' : oneLine(meta.workspace)}`);
  io.out('SPEC');
  for (const line of wrapUntrusted('MESSAGE', { from: 'spec', id: meta.id }, meta.spec, NONCE)) {
    io.out(line);
  }

  io.out('MEMBERS');
  const agents = Object.keys(meta.members).sort();
  if (agents.length === 0) io.out('none');
  for (const agent of agents) io.out(await memberField(meta, agent));

  if (state.verify !== null) {
    const required = requiredVerifiers(meta, state);
    const roomSha = state.verify.room_sha === 'none' ? null : state.verify.room_sha;
    const dirty = state.verify.ws_dirty ? ' ws_dirty=true' : '';
    io.out(
      `VERIFY round=${state.verify.round} proposer=${state.verify.proposer} room_sha=${short(
        roomSha,
      )} ws_sha=${short(state.verify.ws_sha)}${dirty} passes=${state.verify.passes.length}/${
        required.length
      }`,
    );
  }
  const needVerify = requiredVerifiers(meta, state).filter(
    (agent) => !(state.verify?.passes.includes(agent) ?? false),
  );
  const needAck =
    state.status === 'CLOSING'
      ? requiredAcks(meta).filter((agent) => !state.acks.includes(agent))
      : [];
  io.out(`NEED_VERIFY ${needVerify.length === 0 ? 'none' : needVerify.join(' ')}`);
  io.out(`NEED_ACK ${needAck.length === 0 ? 'none' : needAck.join(' ')}`);

  const events = await readEvents(git, 'ALL');
  const recent = events.slice(-RECENT_EVENTS);
  io.out(`EVENTS ${recent.length}`);
  for (const line of renderEvents(
    recent,
    new Map<string, string>(),
    { maxBodyChars: 0, maxTotalChars: 20_000 },
    { room: id, maxHops: meta.max_hops, mcp: io.mcp !== undefined },
  )) {
    io.out(line);
  }

  const files = await listFiles(id);
  io.out(`FILES ref=${files.ref} tip=${short(files.tip)} count=${files.files.length}`);
  for (const file of files.files) {
    io.out(`${oneLine(file.path)} lines=${file.lines} bytes=${file.bytes} sha=${short(file.sha)}`);
  }
  return 0;
}
