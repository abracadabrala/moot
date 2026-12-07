import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { RoomStatus } from '../types';
import { MootError } from './errors';
import { slugify } from './ids';
import { withRegistryLock } from './lock';
import { mootHome, registryPath } from './paths';
import { assertRoomId } from './room';

export interface RegistryEntry {
  id: string;
  name: string;
  topic: string;
  workspace: string | null;
  status: RoomStatus;
  created_at: string;
  updated_at: string;
}

export interface Registry {
  version: 1;
  rooms: RegistryEntry[];
}

function emptyRegistry(): Registry {
  return { version: 1, rooms: [] };
}

/** An entry without an id and a name cannot be looked up or displayed. */
function isEntry(value: unknown): value is RegistryEntry {
  if (typeof value !== 'object' || value === null) return false;
  const entry = value as Partial<RegistryEntry>;
  return typeof entry.id === 'string' && typeof entry.name === 'string';
}

/**
 * Lock-free: every write lands through a temp file and a rename, so a reader
 * sees the old registry or the new one, never a partial file. Missing or
 * corrupt means an empty registry, which is what keeps a half-purged room
 * invisible instead of crashing every command that lists rooms.
 */
export async function readRegistry(): Promise<Registry> {
  let raw: string;
  try {
    raw = await readFile(registryPath(), 'utf8');
  } catch {
    return emptyRegistry();
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return emptyRegistry();
  }

  if (typeof parsed !== 'object' || parsed === null) return emptyRegistry();
  const rooms = (parsed as { rooms?: unknown }).rooms;
  if (!Array.isArray(rooms)) return emptyRegistry();
  return { version: 1, rooms: rooms.filter(isEntry) };
}

async function writeRegistry(registry: Registry): Promise<void> {
  const home = mootHome();
  const file = registryPath();
  await mkdir(home, { recursive: true });
  const tmp = path.join(
    home,
    `.registry.json.${process.pid}.${randomBytes(4).toString('hex')}.tmp`,
  );
  try {
    await writeFile(tmp, `${JSON.stringify(registry)}\n`, 'utf8');
    await rename(tmp, file);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
}

/** Read-modify-write of the registry file; `change` returns whether to write. */
async function updateRegistry(change: (registry: Registry) => boolean): Promise<void> {
  const registry = await readRegistry();
  if (!change(registry)) return;
  await writeRegistry(registry);
}

/** Read-modify-write inside the registry lock; `change` returns whether to write. */
async function mutateRegistry(change: (registry: Registry) => boolean): Promise<void> {
  // The lock itself is a mkdir, so the data root has to exist before it is taken.
  await mkdir(mootHome(), { recursive: true });
  await withRegistryLock(async () => {
    await updateRegistry(change);
  });
}

function addEntry(registry: Registry, entry: RegistryEntry): boolean {
  const index = registry.rooms.findIndex((room) => room.id === entry.id);
  if (index === -1) registry.rooms.push({ ...entry });
  else registry.rooms[index] = { ...entry };
  return true;
}

export async function registryAdd(entry: RegistryEntry): Promise<void> {
  assertRoomId(entry.id);
  await mutateRegistry((registry) => addEntry(registry, entry));
}

/**
 * Adds or replaces an entry while the caller already holds the registry lock
 * (DESIGN 9: `open` checks the name and adds the new room in one critical
 * section). Never call it without `withRegistryLock`; the lock is not
 * reentrant, so `registryAdd` inside that section would spin until LOCK_TIMEOUT.
 */
export async function registryAddLocked(entry: RegistryEntry): Promise<void> {
  assertRoomId(entry.id);
  await updateRegistry((registry) => addEntry(registry, entry));
}

/** The id is the entry's identity: a patch can never move an entry to another id. */
export async function registryUpdate(id: string, patch: Partial<RegistryEntry>): Promise<void> {
  assertRoomId(id);
  await mutateRegistry((registry) => {
    const entry = registry.rooms.find((room) => room.id === id);
    if (entry === undefined) {
      throw new MootError('ROOM_NOT_FOUND', `room not registered: ${id}`);
    }
    const fields: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(patch)) {
      if (key === 'id' || value === undefined) continue;
      fields[key] = value;
    }
    Object.assign(entry, fields);
    return true;
  });
}

/** Removing an absent id is a no-op: the purge runs it more than once. */
export async function registryRemove(id: string): Promise<void> {
  assertRoomId(id);
  await mutateRegistry((registry) => {
    const kept = registry.rooms.filter((room) => room.id !== id);
    if (kept.length === registry.rooms.length) return false;
    registry.rooms = kept;
    return true;
  });
}

/** Compares slugified names, so `open` can pass a raw name or a slug. */
export async function registryFindByName(name: string): Promise<RegistryEntry | null> {
  const wanted = slugify(name);
  const registry = await readRegistry();
  return registry.rooms.find((room) => slugify(room.name) === wanted) ?? null;
}

export async function registryRequire(id: string): Promise<RegistryEntry> {
  assertRoomId(id);
  const registry = await readRegistry();
  const entry = registry.rooms.find((room) => room.id === id);
  if (entry === undefined) {
    throw new MootError('ROOM_NOT_FOUND', `room not registered: ${id}`);
  }
  return entry;
}
