import path from 'node:path';
import {
  assertKnownOpts,
  optBool,
  optString,
  parseArgs,
  rejectUnexpectedPositional,
} from '../args';
import { gcZombies } from '../core/gc';
import { type RegistryEntry, readRegistry } from '../core/registry';
import { escapeUntrusted } from '../core/render';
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

function keywordMatches(keyword: string, name: string, topic: string, spec: string): boolean {
  const needle = keyword.toLowerCase();
  return [name, topic, spec].some((text) => text.toLowerCase().includes(needle));
}

/** Peer text is escaped before display; a line break never splits a record. */
function field(value: string): string {
  return escapeUntrusted(value).replace(/\r\n|\n|\r/g, ' ');
}

interface Candidate {
  entry: RegistryEntry;
  meta: RoomMeta | null;
}

function memberCount(meta: RoomMeta | null): number {
  if (meta === null) return 0;
  return Object.values(meta.members).filter((member) => !member.kicked).length;
}

function matchLine(candidate: Candidate): string {
  const { entry, meta } = candidate;
  const ws = entry.workspace === null ? 'none' : field(entry.workspace);
  return (
    `${field(entry.id)} ${entry.status} members=${memberCount(meta)} ` +
    `ws=${ws} topic="${field(entry.topic)}"`
  );
}

export async function run(argv: string[], io: Io): Promise<number> {
  const parsed = parseArgs(argv, ['gc']);
  assertKnownOpts(parsed, ['workspace', 'q', 'agent', 'gc']);
  rejectUnexpectedPositional(parsed);

  const agent = resolveAgent(optString(parsed, 'agent'));
  const workspace = optString(parsed, 'workspace');
  const keyword = optString(parsed, 'q');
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

    if (workspace !== undefined && !workspaceMatches(workspace, entry.workspace)) continue;
    if (keyword !== undefined && !keywordMatches(keyword, entry.name, entry.topic, spec)) continue;
    candidates.push({ entry, meta });
  }

  io.out(`ROOMS ${candidates.length}`);

  if (candidates.length === 0) {
    io.out('NO_ROOMS');
    io.out('HINT: moot open --help');
  } else if (candidates.length === 1) {
    io.out(`MATCH ${matchLine(candidates[0])}`);
    io.out(`JOIN: moot join --room ${candidates[0].entry.id} --agent ${agent}`);
  } else {
    io.out('AMBIGUOUS');
    for (const candidate of candidates) io.out(`- ${matchLine(candidate)}`);
    io.out('ASK_HUMAN: several rooms match; ask the human which one to join');
  }

  if (removed.length > 0) {
    io.out(`GC removed=${removed.length} ids=${removed.join(',')}`);
  }
  return 0;
}
