import path from 'node:path';
import {
  assertKnownOpts,
  optBool,
  optString,
  parseArgs,
  rejectUnexpectedPositional,
} from '../args';
import { liveWatcherCount, newestActivityMs } from '../core/activity';
import { gcZombies } from '../core/gc';
import { Git } from '../core/git';
import { listEmptyHint, listJoinHint } from '../core/hints';
import { isTermMatch, matchTerms, type TermMatch } from '../core/matching';
import { roomGitDir } from '../core/paths';
import { type RegistryEntry, readRegistry } from '../core/registry';
import { escapeUntrusted, formatLastActivity } from '../core/render';
import { loadMeta } from '../core/room';
import { resolveAgent } from '../core/state';
import type { Io, RoomMeta } from '../types';

/** Paths that are equal, or where one is an ancestor of the other. */
function workspaceMatches(query: string, roomWorkspace: string | null): boolean {
  if (roomWorkspace === null) return false;
  const a = path.resolve(query);
  const b = path.resolve(roomWorkspace);
  if (a === b) return true;
  return b.startsWith(`${a}${path.sep}`) || a.startsWith(`${b}${path.sep}`);
}

/** Peer text is escaped before display; a line break never splits a record. */
function field(value: string): string {
  return escapeUntrusted(value).replace(/\r\n|\n|\r/g, ' ');
}

interface Candidate {
  entry: RegistryEntry;
  meta: RoomMeta | null;
  score: TermMatch;
  activityMs: number;
}

function memberCount(meta: RoomMeta | null): number {
  if (meta === null) return 0;
  return Object.values(meta.members).filter((member) => !member.kicked).length;
}

function updatedMs(entry: RegistryEntry): number {
  const parsed = Date.parse(entry.updated_at);
  return Number.isNaN(parsed) ? 0 : parsed;
}

async function computeActivityMs(entry: RegistryEntry, meta: RoomMeta | null): Promise<number> {
  return meta === null
    ? updatedMs(entry)
    : await newestActivityMs(new Git(roomGitDir(entry.id)), meta);
}

async function matchLine(candidate: Candidate): Promise<string> {
  const { entry, meta, activityMs } = candidate;
  const ws = entry.workspace === null ? 'none' : field(entry.workspace);
  const live = meta === null ? 0 : await liveWatcherCount(meta);
  const last = formatLastActivity(Date.now() - activityMs);
  const dormant = meta !== null && meta.dormant_at !== null ? 'yes' : 'no';
  return (
    `${field(entry.id)} ${entry.status} members=${memberCount(meta)} live=${live} last=${last} ` +
    `dormant=${dormant} ws=${ws} topic="${field(entry.topic)}"`
  );
}

export async function run(argv: string[], io: Io): Promise<number> {
  const parsed = parseArgs(argv, ['dormant', 'gc']);
  assertKnownOpts(parsed, ['workspace', 'q', 'dormant', 'agent', 'gc']);
  rejectUnexpectedPositional(parsed);

  const agent = resolveAgent(optString(parsed, 'agent'));
  const workspace = optString(parsed, 'workspace');
  const keyword = optString(parsed, 'q');
  const includeDormant = optBool(parsed, 'dormant');
  const collect = optBool(parsed, 'gc', true);

  // Opportunistic GC (DESIGN 9). --no-gc exists for tests and for a caller who
  // must not mutate the data root while listing.
  const removed = collect ? await gcZombies() : [];

  const registry = await readRegistry();
  const candidates: Candidate[] = [];
  for (const entry of registry.rooms) {
    if (entry.status === 'SEALED') continue;

    // A broken meta.json must not abort a lock-free listing: the registry
    // entry still names the room, and members=0 is an honest answer.
    const meta = await loadMeta(entry.id).catch(() => null);
    const spec = meta?.spec ?? '';

    // Dormant rooms stay out of the normal discovery path; --dormant brings
    // them back so a human can resume an interrupted task by its description.
    if (!includeDormant && meta !== null && meta.dormant_at !== null) continue;

    if (workspace !== undefined && !workspaceMatches(workspace, entry.workspace)) continue;
    const score =
      keyword === undefined
        ? { matched: 0, total: 0 }
        : matchTerms(keyword, [entry.name, entry.topic, spec]);
    if (keyword !== undefined && !isTermMatch(score)) continue;
    const activityMs = await computeActivityMs(entry, meta);
    candidates.push({ entry, meta, score, activityMs });
  }

  // More shared terms first, then the most recently active room.
  candidates.sort(
    (a, b) =>
      b.score.matched - a.score.matched ||
      b.activityMs - a.activityMs ||
      a.entry.id.localeCompare(b.entry.id),
  );

  io.out(`ROOMS ${candidates.length}`);

  if (candidates.length === 0) {
    io.out('NO_ROOMS');
    io.out(listEmptyHint(io));
  } else if (candidates.length === 1) {
    io.out(`MATCH ${await matchLine(candidates[0])}`);
    io.out(listJoinHint(io, candidates[0].entry.id, agent));
  } else {
    io.out('AMBIGUOUS');
    for (const candidate of candidates) io.out(`- ${await matchLine(candidate)}`);
    io.out('ASK_HUMAN: several rooms match; ask the human which one to join');
  }

  if (removed.length > 0) {
    io.out(`GC removed=${removed.length} ids=${removed.join(',')}`);
  }
  return 0;
}
