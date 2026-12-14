import type { ParsedArgs } from '../args';
import {
  assertKnownOpts,
  optBool,
  optString,
  parseArgs,
  rejectUnexpectedPositional,
} from '../args';
import { isMootError, MootError } from '../core/errors';
import { gcZombies } from '../core/gc';
import { Git } from '../core/git';
import { openNext } from '../core/hints';
import { short, slugify } from '../core/ids';
import { withRegistryLock } from '../core/lock';
import { roomGitDir } from '../core/paths';
import { type RegistryEntry, readRegistry, registryAddLocked } from '../core/registry';
import { escapeUntrusted, newNonce, wrapUntrusted } from '../core/render';
import { createRoom, recordSession, roomExists } from '../core/room';
import { rulesCard } from '../core/rules';
import { resolveAgent } from '../core/state';
import { streamTip } from '../core/stream';
import type { Io, Member, RoomMeta } from '../types';
import { readFileBounded, readStdinBounded } from './_input';

const NONCE = newNonce();
const SPEC_MAX_CHARS = 4000;
const SPEC_MAX_BYTES = SPEC_MAX_CHARS * 4;
const ROOM_SLUG_MAX = 48;
const MAX_ID_ATTEMPTS = 100;

function usage(message: string): never {
  throw new MootError('USAGE', message);
}

/** Same local date stamp `createRoom` uses for `{YYYYMMDD}` in the room id. */
function localDateStamp(date = new Date()): string {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}${month}${day}`;
}

/**
 * `-2`, `-3` ... appended while the slug stays inside `slugify`'s 48-character
 * limit. DESIGN 6 leaves the final id to `open`; the display name never changes.
 */
function suffixSlug(base: string, n: number): string {
  const suffix = `-${n}`;
  const head = base.slice(0, Math.max(0, ROOM_SLUG_MAX - suffix.length)).replace(/-+$/, '');
  return `${head === '' ? 'room' : head}${suffix}`;
}

/** Peer text is escaped before display; a line break never splits a record. */
function field(value: string): string {
  return escapeUntrusted(value).replace(/\r\n|\n|\r/g, ' ');
}

async function readSpec(parsed: ParsedArgs): Promise<string> {
  const inline = optString(parsed, 'spec');
  const file = optString(parsed, 'spec-file');
  if (inline !== undefined && file !== undefined) {
    usage('use only one of --spec and --spec-file');
  }
  const specLimit = {
    maxBytes: SPEC_MAX_BYTES,
    errorCode: 'BODY_TOO_LARGE' as const,
    errorMessage: `spec exceeds ${SPEC_MAX_CHARS} characters`,
  };
  if (inline !== undefined) {
    if (inline === '-') return (await readStdinBounded(specLimit)).toString('utf8');
    return inline;
  }
  if (file === undefined) usage('missing --spec or --spec-file');
  if (file === '-') return (await readStdinBounded(specLimit)).toString('utf8');
  const buf = await readFileBounded(file, {
    ...specLimit,
    notFoundMessage: `cannot read spec file: ${file}`,
  });
  return buf.toString('utf8');
}

function memberLabel(agent: string, member: Member): string {
  const flags = [field(member.role), member.observer ? 'observer' : 'reviewer'];
  if (member.kicked) flags.push('kicked');
  return `${agent}(${flags.join(',')})`;
}

export async function run(argv: string[], io: Io): Promise<number> {
  const parsed = parseArgs(argv, ['observer', 'archive', 'force', 'gc']);
  assertKnownOpts(parsed, [
    'name',
    'topic',
    'spec',
    'spec-file',
    'agent',
    'role',
    'workspace',
    'observer',
    'archive',
    'force',
    'gc',
  ]);
  rejectUnexpectedPositional(parsed, {
    hint: 'quote text that contains spaces, or pipe it with --spec-file -',
  });

  const name = optString(parsed, 'name');
  if (name === undefined || name === '') usage('missing --name');
  const topic = optString(parsed, 'topic');
  if (topic === undefined) usage('missing --topic');

  const spec = await readSpec(parsed);
  if ([...spec].length > SPEC_MAX_CHARS) {
    throw new MootError('BODY_TOO_LARGE', `spec exceeds ${SPEC_MAX_CHARS} characters`);
  }

  const agent = resolveAgent(optString(parsed, 'agent'));
  const role = optString(parsed, 'role') ?? 'member';
  const workspace = optString(parsed, 'workspace') ?? null;
  const observer = optBool(parsed, 'observer');
  const archive = optBool(parsed, 'archive');
  const force = optBool(parsed, 'force');

  const baseSlug = slugify(name);

  // Opportunistic GC (DESIGN 9): the collection runs before the name check, so
  // a dead room that still holds this name no longer blocks the open.
  const removed = optBool(parsed, 'gc', true) ? await gcZombies() : [];
  if (removed.length > 0) {
    io.out(`GC removed=${removed.length} ids=${removed.join(',')}`);
  }

  // DESIGN 9: the name check and the new entry share one registry critical
  // section, so two simultaneous opens of the same name cannot both win.
  const created = await withRegistryLock(async (): Promise<RoomMeta> => {
    const registry = await readRegistry();
    if (!force) {
      const wanted = slugify(name);
      const existing = registry.rooms.find(
        (entry) => entry.status !== 'SEALED' && slugify(entry.name) === wanted,
      );
      if (existing !== undefined) {
        throw new MootError(
          'ROOM_EXISTS',
          `room already open: ${existing.id} (pass --force to open another)`,
        );
      }
    }

    const taken = new Set(registry.rooms.map((entry) => entry.id));
    const stamp = localDateStamp();
    let meta: RoomMeta | null = null;

    for (let attempt = 1; attempt <= MAX_ID_ATTEMPTS; attempt += 1) {
      const slug = attempt === 1 ? baseSlug : suffixSlug(baseSlug, attempt);
      const id = `${stamp}-${slug}`;
      if (taken.has(id) || (await roomExists(id))) continue;
      try {
        meta = await createRoom({
          id,
          name,
          topic,
          spec,
          workspace,
          agent,
          role,
          observer,
          archive,
        });
        break;
      } catch (err) {
        if (isMootError(err) && err.code === 'ROOM_EXISTS') continue;
        throw err;
      }
    }

    if (meta === null) {
      throw new MootError('ROOM_EXISTS', `no free room id for ${baseSlug}`);
    }

    const entry: RegistryEntry = {
      id: meta.id,
      name,
      topic,
      workspace: meta.workspace,
      status: meta.status,
      created_at: meta.created_at,
      updated_at: meta.updated_at,
    };
    await registryAddLocked(entry);
    return meta;
  });

  const cursor = short(await streamTip(new Git(roomGitDir(created.id))));
  if (io.sessionPid !== undefined) await recordSession(created.id, agent, io.sessionPid);
  io.out(`ROOM ${created.id} ${created.status}`);
  io.out(`CURSOR ${cursor}`);
  io.out(`MEMBERS ${memberLabel(agent, created.members[agent])}`);
  io.out('SPEC');
  for (const line of wrapUntrusted('MESSAGE', { from: 'spec', id: created.id }, spec, NONCE)) {
    io.out(line);
  }
  for (const line of rulesCard(
    { room: created.id, agent, cursor, status: created.status },
    io.mcp,
  )) {
    io.out(line);
  }
  io.out(openNext(io, created.id, agent, cursor));
  return 0;
}
