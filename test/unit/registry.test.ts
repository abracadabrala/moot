import { readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { withRegistryLock } from '../../src/core/lock';
import { registryPath } from '../../src/core/paths';
import {
  type RegistryEntry,
  readRegistry,
  registryAdd,
  registryAddLocked,
  registryFindByName,
  registryRemove,
  registryRequire,
  registryUpdate,
} from '../../src/core/registry';
import { useTempHome } from '../helpers';

useTempHome();

function entry(id: string, name: string, over: Partial<RegistryEntry> = {}): RegistryEntry {
  return {
    id,
    name,
    topic: `${name} topic`,
    workspace: null,
    status: 'ACTIVE',
    created_at: '2026-12-06T00:00:00.000Z',
    updated_at: '2026-12-06T00:00:00.000Z',
    ...over,
  };
}

describe('readRegistry', () => {
  it('is empty when registry.json does not exist', async () => {
    expect(await readRegistry()).toEqual({ version: 1, rooms: [] });
  });

  it('is empty when registry.json is corrupt', async () => {
    await writeFile(registryPath(), '{ not json', 'utf8');
    expect(await readRegistry()).toEqual({ version: 1, rooms: [] });

    await writeFile(registryPath(), '[]', 'utf8');
    expect(await readRegistry()).toEqual({ version: 1, rooms: [] });

    await writeFile(registryPath(), JSON.stringify({ version: 1, rooms: 'nope' }), 'utf8');
    expect(await readRegistry()).toEqual({ version: 1, rooms: [] });
  });

  it('drops an unusable entry and keeps the rest', async () => {
    await writeFile(
      registryPath(),
      JSON.stringify({ version: 1, rooms: [entry('20261206-auth', 'Auth'), 42, { id: 7 }] }),
      'utf8',
    );
    expect(await readRegistry()).toEqual({ version: 1, rooms: [entry('20261206-auth', 'Auth')] });
  });
});

describe('registryAdd', () => {
  it('adds an entry and replaces the entry with the same id', async () => {
    await registryAdd(entry('20261206-auth', 'Auth Refactor'));
    await registryAdd(entry('20261206-audit', 'Auth Audit'));
    expect((await readRegistry()).rooms.map((room) => room.id)).toEqual([
      '20261206-auth',
      '20261206-audit',
    ]);

    await registryAdd(entry('20261206-auth', 'Auth Refactor', { status: 'SEALED' }));
    const rooms = (await readRegistry()).rooms;
    expect(rooms).toHaveLength(2);
    expect(rooms[0]).toEqual(entry('20261206-auth', 'Auth Refactor', { status: 'SEALED' }));
  });

  it('lands 20 concurrent adds', async () => {
    const ids = Array.from({ length: 20 }, (_, i) => `20261206-room-${i + 1}`);
    await Promise.all(ids.map((id) => registryAdd(entry(id, `Room ${id}`))));

    const rooms = (await readRegistry()).rooms;
    expect(rooms).toHaveLength(20);
    expect(rooms.map((room) => room.id).sort()).toEqual([...ids].sort());
  });

  it('overwrites a corrupt registry.json', async () => {
    await writeFile(registryPath(), '{ not json', 'utf8');
    await registryAdd(entry('20261206-auth', 'Auth Refactor'));
    expect(await readRegistry()).toEqual({
      version: 1,
      rooms: [entry('20261206-auth', 'Auth Refactor')],
    });
  });

  it('validates the id of the entry', async () => {
    await expect(registryAdd(entry('../x', 'Auth Refactor'))).rejects.toMatchObject({
      code: 'BAD_ROOM_ID',
    });
    expect(await readRegistry()).toEqual({ version: 1, rooms: [] });
  });

  it('creates the data root when it does not exist yet', async () => {
    const home = process.env.MOOT_HOME ?? '';
    process.env.MOOT_HOME = path.join(home, 'fresh');
    try {
      await registryAdd(entry('20261206-auth', 'Auth Refactor'));
      expect((await readRegistry()).rooms).toEqual([entry('20261206-auth', 'Auth Refactor')]);
      expect((await stat(registryPath())).isFile()).toBe(true);
    } finally {
      process.env.MOOT_HOME = home;
    }
  });
});

describe('registryAddLocked', () => {
  it('adds an entry inside a registry lock the caller already holds', async () => {
    const done = withRegistryLock(async () => {
      const name = 'Auth Refactor';
      const existing = (await readRegistry()).rooms.find(
        (room) => room.name === name && room.status !== 'SEALED',
      );
      expect(existing).toBeUndefined();
      await registryAddLocked(entry('20261206-auth', name));
    });

    await expect(done).resolves.toBeUndefined();
    expect((await readRegistry()).rooms).toEqual([entry('20261206-auth', 'Auth Refactor')]);
  });
});

describe('registryUpdate', () => {
  it('patches fields and keeps the id', async () => {
    await registryAdd(entry('20261206-auth', 'Auth Refactor'));

    await registryUpdate('20261206-auth', {
      status: 'VERIFYING',
      workspace: '/tmp/business',
      updated_at: '2026-12-06T01:00:00.000Z',
      id: '20261206-other',
    });

    const room = await registryRequire('20261206-auth');
    expect(room.status).toBe('VERIFYING');
    expect(room.workspace).toBe('/tmp/business');
    expect(room.updated_at).toBe('2026-12-06T01:00:00.000Z');
    expect(room.id).toBe('20261206-auth');
    expect(room.name).toBe('Auth Refactor');
  });

  it('answers ROOM_NOT_FOUND for an unregistered id', async () => {
    await expect(registryUpdate('20261206-gone', { status: 'SEALED' })).rejects.toMatchObject({
      code: 'ROOM_NOT_FOUND',
    });
  });

  it('validates the room id', async () => {
    await expect(registryUpdate('../x', { status: 'SEALED' })).rejects.toMatchObject({
      code: 'BAD_ROOM_ID',
    });
  });
});

describe('registryRemove', () => {
  it('removes an entry and tolerates a second removal', async () => {
    await registryAdd(entry('20261206-auth', 'Auth Refactor'));
    await registryAdd(entry('20261206-audit', 'Auth Audit'));

    await registryRemove('20261206-auth');
    expect((await readRegistry()).rooms.map((room) => room.id)).toEqual(['20261206-audit']);

    await registryRemove('20261206-auth');
    expect((await readRegistry()).rooms.map((room) => room.id)).toEqual(['20261206-audit']);

    await registryRemove('20261206-audit');
    expect(await readRegistry()).toEqual({ version: 1, rooms: [] });
  });
});

describe('registryFindByName', () => {
  it('matches on the slugified name', async () => {
    await registryAdd(entry('20261206-auth', 'Auth Refactor'));

    expect((await registryFindByName('Auth Refactor'))?.id).toBe('20261206-auth');
    expect((await registryFindByName('auth refactor'))?.id).toBe('20261206-auth');
    expect((await registryFindByName('auth-refactor'))?.id).toBe('20261206-auth');
    expect(await registryFindByName('Auth Audit')).toBeNull();
  });
});

describe('registryRequire', () => {
  it('resolves with the entry of a registered room', async () => {
    await registryAdd(entry('20261206-auth', 'Auth Refactor'));
    expect(await registryRequire('20261206-auth')).toEqual(entry('20261206-auth', 'Auth Refactor'));
  });

  it('answers ROOM_NOT_FOUND when the id is not registered', async () => {
    await registryAdd(entry('20261206-auth', 'Auth Refactor'));
    await expect(registryRequire('20261206-gone')).rejects.toMatchObject({
      code: 'ROOM_NOT_FOUND',
    });
  });

  it('answers BAD_ROOM_ID for a traversal id', async () => {
    await expect(registryRequire('../x')).rejects.toMatchObject({ code: 'BAD_ROOM_ID' });
  });
});

describe('registry file', () => {
  it('is written atomically and stays readable', async () => {
    await registryAdd(entry('20261206-auth', 'Auth Refactor'));
    const raw = await readFile(registryPath(), 'utf8');
    expect(JSON.parse(raw)).toEqual({
      version: 1,
      rooms: [entry('20261206-auth', 'Auth Refactor')],
    });
  });
});
