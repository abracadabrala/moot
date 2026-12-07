import { spawn } from 'node:child_process';
import { mkdir, readFile, stat, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { MootError } from '../../src/core/errors';
import { leasePath, metaPath, roomDir, roomGitDir, roomsDir } from '../../src/core/paths';
import { readRegistry } from '../../src/core/registry';
import {
  activeMembers,
  addMember,
  assertRoomId,
  clearParked,
  createRoom,
  isMember,
  isPidAlive,
  leaseAgeSec,
  listRoomIds,
  loadMeta,
  procIdentity,
  registerWatcher,
  roomExists,
  setParked,
  touchLease,
  unregisterWatcher,
} from '../../src/core/room';
import type { Parked, RoomMeta, Watcher } from '../../src/types';
import { useTempHome, waitFor } from '../helpers';

useTempHome();

function openInput(name: string) {
  return {
    name,
    topic: 'auth topic',
    spec: 'the spec',
    workspace: null,
    agent: 'claude',
    role: 'architect',
    observer: false,
    archive: false,
  };
}

async function open(name = 'Auth Refactor'): Promise<RoomMeta> {
  return createRoom(openInput(name));
}

function watcher(pid: number, agent = 'claude', kind: Watcher['kind'] = 'watch'): Watcher {
  return {
    pid,
    agent,
    kind,
    started_at: '2026-12-06T00:00:00.000Z',
    lstart: 'Sun Dec  6 00:00:00 2026',
  };
}

function parked(agent: string, since: string | null, clipboard = false): Parked {
  return { agent, since, at: '2026-12-06T00:00:00.000Z', clipboard };
}

function spawnExited(): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code === 0 && child.pid !== undefined) resolve(child.pid);
      else reject(new Error(`child exited with ${String(code)}`));
    });
  });
}

describe('assertRoomId', () => {
  it('accepts a dated slug', () => {
    expect(() => assertRoomId('20261206-auth-refactor')).not.toThrow();
    expect(() => assertRoomId('20261206-a')).not.toThrow();
  });

  it('rejects traversal, wrong shape and overlong slugs', () => {
    for (const bad of [
      '../x',
      '20261206-',
      '20261206-Auth',
      '2026120-auth',
      '20261206-auth_refactor',
      'auth-refactor',
      `20261206-${'a'.repeat(65)}`,
      '',
    ]) {
      expect(() => assertRoomId(bad)).toThrow(MootError);
      try {
        assertRoomId(bad);
      } catch (err) {
        expect((err as MootError).code).toBe('BAD_ROOM_ID');
      }
    }
  });
});

describe('createRoom', () => {
  it('lays out moot.git, leases/ and meta.json under rooms/<id>', async () => {
    const meta = await open();
    expect(meta.id).toMatch(/^\d{8}-auth-refactor$/);

    expect((await stat(roomDir(meta.id))).isDirectory()).toBe(true);
    expect((await stat(path.join(roomDir(meta.id), 'leases'))).isDirectory()).toBe(true);
    expect((await stat(roomGitDir(meta.id))).isDirectory()).toBe(true);
    expect(await readFile(path.join(roomGitDir(meta.id), 'HEAD'), 'utf8')).toContain(
      'refs/heads/main',
    );
    expect((await stat(metaPath(meta.id))).isFile()).toBe(true);
    expect((await stat(leasePath(meta.id, 'claude'))).isFile()).toBe(true);
    expect(await roomExists(meta.id)).toBe(true);
  });

  it('writes the opener as the first member and starts empty', async () => {
    const meta = await open();
    const loaded = await loadMeta(meta.id);

    expect(loaded).toEqual(meta);
    expect(loaded.version).toBe(1);
    expect(loaded.id).toBe(meta.id);
    expect(loaded.name).toBe('Auth Refactor');
    expect(loaded.topic).toBe('auth topic');
    expect(loaded.spec).toBe('the spec');
    expect(loaded.workspace).toBeNull();
    expect(loaded.status).toBe('ACTIVE');
    expect(loaded.sealed_at).toBeNull();
    expect(loaded.archive).toBe(false);
    expect(loaded.max_hops).toBe(8);
    expect(loaded.created_at).toBe(loaded.updated_at);
    expect(loaded.watchers).toEqual([]);
    expect(loaded.parked).toEqual([]);
    expect(Object.keys(loaded.members)).toEqual(['claude']);
    expect(loaded.members.claude).toEqual({
      role: 'architect',
      observer: false,
      kicked: false,
      joined_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
    });
  });

  it('accepts an explicit final id without changing the display name', async () => {
    const meta = await createRoom({
      ...openInput('Auth Refactor'),
      id: '20261206-auth-refactor-2',
    });

    expect(meta.id).toBe('20261206-auth-refactor-2');
    expect(meta.name).toBe('Auth Refactor');
    expect((await loadMeta(meta.id)).id).toBe(meta.id);
  });

  it('rejects an explicit id that is not a room id', async () => {
    await expect(
      createRoom({ ...openInput('Auth Refactor'), id: '../escape' }),
    ).rejects.toMatchObject({ code: 'BAD_ROOM_ID' });
  });

  it('keeps the opener flags and resolves the workspace to an absolute path', async () => {
    const meta = await createRoom({
      ...openInput('Observer Room'),
      agent: 'codex',
      role: 'observer',
      observer: true,
      archive: true,
      workspace: path.join(process.cwd(), 'business'),
    });

    expect(meta.members.codex.observer).toBe(true);
    expect(meta.archive).toBe(true);
    expect(path.isAbsolute(meta.workspace ?? '')).toBe(true);
    expect(meta.workspace).toBe(path.join(process.cwd(), 'business'));
  });

  it('does not touch the registry', async () => {
    const meta = await open();
    expect((await readRegistry()).rooms).toEqual([]);
    await expect(readRegistry()).resolves.toEqual({ version: 1, rooms: [] });
    expect(meta.id).toBe((await loadMeta(meta.id)).id);
  });

  it('refuses to clobber an existing room directory', async () => {
    await open();
    await expect(open()).rejects.toMatchObject({ code: 'ROOM_EXISTS' });
  });
});

describe('loadMeta', () => {
  it('answers ROOM_NOT_FOUND for a valid id with no directory', async () => {
    await expect(loadMeta('20261206-missing')).rejects.toMatchObject({ code: 'ROOM_NOT_FOUND' });
  });

  it('answers BAD_ROOM_ID for a traversal id', async () => {
    await expect(loadMeta('../x')).rejects.toMatchObject({ code: 'BAD_ROOM_ID' });
  });

  it('answers ROOM_NOT_FOUND for a corrupt meta.json', async () => {
    const meta = await open();
    await writeFile(metaPath(meta.id), '{ not json', 'utf8');
    await expect(loadMeta(meta.id)).rejects.toMatchObject({ code: 'ROOM_NOT_FOUND' });
  });
});

describe('leases', () => {
  it('creates the lease on first touch and refreshes it afterwards', async () => {
    const meta = await open();
    expect(await leaseAgeSec(meta.id, 'claude')).not.toBeNull();

    const old = new Date(Date.now() - 120_000);
    await utimes(leasePath(meta.id, 'claude'), old, old);
    expect(await leaseAgeSec(meta.id, 'claude')).toBeGreaterThanOrEqual(120);

    await touchLease(meta.id, 'claude');
    expect(await leaseAgeSec(meta.id, 'claude')).toBeLessThanOrEqual(2);
  });

  it('answers null when the lease file is missing', async () => {
    const meta = await open();
    expect(await leaseAgeSec(meta.id, 'nobody')).toBeNull();

    await touchLease(meta.id, 'bob');
    expect(await leaseAgeSec(meta.id, 'bob')).not.toBeNull();
  });

  it('validates both ids', async () => {
    const meta = await open();
    await expect(touchLease('../x', 'claude')).rejects.toMatchObject({ code: 'BAD_ROOM_ID' });
    await expect(touchLease(meta.id, 'Bad Agent')).rejects.toMatchObject({ code: 'BAD_AGENT_ID' });
    await expect(leaseAgeSec('../x', 'claude')).rejects.toMatchObject({ code: 'BAD_ROOM_ID' });
  });
});

describe('members', () => {
  it('adds members and reports the active ones sorted', async () => {
    const meta = await open();
    addMember(meta, 'zoe', 'worker', false);
    addMember(meta, 'bob', 'worker', false);
    addMember(meta, 'carol', 'architect', true);
    addMember(meta, 'dave', 'worker', false);
    meta.members.dave.kicked = true;

    expect(activeMembers(meta)).toEqual(['bob', 'claude', 'zoe']);
    expect(isMember(meta, 'carol')).toBe(true);
    expect(isMember(meta, 'dave')).toBe(true);
    expect(isMember(meta, 'nobody')).toBe(false);
  });

  it('keeps the join time and the kicked flag of an existing member', async () => {
    const meta = await open();
    const joined = meta.members.claude.joined_at;
    meta.members.claude.kicked = true;

    addMember(meta, 'claude', 'architect', true);

    expect(meta.members.claude.role).toBe('architect');
    expect(meta.members.claude.observer).toBe(true);
    expect(meta.members.claude.kicked).toBe(true);
    expect(meta.members.claude.joined_at).toBe(joined);
    expect(activeMembers(meta)).toEqual([]);
  });

  it('rejects a malformed agent id', async () => {
    const meta = await open();
    expect(() => addMember(meta, 'Bad Agent', 'worker', false)).toThrow(MootError);
  });
});

describe('watchers', () => {
  it('registers and unregisters by pid', async () => {
    const meta = await open();
    await registerWatcher(meta.id, watcher(4242, 'claude'));
    await registerWatcher(meta.id, watcher(4243, 'bob', 'park'));

    expect((await loadMeta(meta.id)).watchers).toEqual([
      watcher(4242, 'claude'),
      watcher(4243, 'bob', 'park'),
    ]);

    await unregisterWatcher(meta.id, 4242);
    expect((await loadMeta(meta.id)).watchers).toEqual([watcher(4243, 'bob', 'park')]);

    await unregisterWatcher(meta.id, 4242);
    expect((await loadMeta(meta.id)).watchers).toEqual([watcher(4243, 'bob', 'park')]);
  });

  it('keeps one entry per pid', async () => {
    const meta = await open();
    await registerWatcher(meta.id, watcher(4242, 'claude'));
    await registerWatcher(meta.id, {
      ...watcher(4242, 'claude'),
      lstart: 'Mon Dec  7 00:00:00 2026',
    });

    expect((await loadMeta(meta.id)).watchers).toEqual([
      { ...watcher(4242, 'claude'), lstart: 'Mon Dec  7 00:00:00 2026' },
    ]);
  });

  it('is a no-op when the room no longer exists', async () => {
    await expect(registerWatcher('20261206-gone', watcher(4242))).resolves.toBeUndefined();
    await expect(unregisterWatcher('20261206-gone', 4242)).resolves.toBeUndefined();
  });

  it('validates the room id', async () => {
    await expect(registerWatcher('../x', watcher(4242))).rejects.toMatchObject({
      code: 'BAD_ROOM_ID',
    });
    await expect(unregisterWatcher('../x', 4242)).rejects.toMatchObject({ code: 'BAD_ROOM_ID' });
  });
});

describe('parked', () => {
  it('records a parked agent and replaces the entry for the same agent', async () => {
    const meta = await open();
    expect((await loadMeta(meta.id)).parked).toEqual([]);

    await setParked(meta.id, parked('claude', '4b81c2e'));
    await setParked(meta.id, parked('bob', null, true));
    expect((await loadMeta(meta.id)).parked).toEqual([
      parked('claude', '4b81c2e'),
      parked('bob', null, true),
    ]);

    await setParked(meta.id, parked('claude', '9e4b20d', true));
    expect((await loadMeta(meta.id)).parked).toEqual([
      parked('bob', null, true),
      parked('claude', '9e4b20d', true),
    ]);
  });

  it('clears one agent and ignores an agent that is not parked', async () => {
    const meta = await open();
    await setParked(meta.id, parked('claude', '4b81c2e'));
    await setParked(meta.id, parked('bob', null));

    await clearParked(meta.id, 'claude');
    expect((await loadMeta(meta.id)).parked).toEqual([parked('bob', null)]);

    await clearParked(meta.id, 'claude');
    expect((await loadMeta(meta.id)).parked).toEqual([parked('bob', null)]);

    await clearParked(meta.id, 'bob');
    expect((await loadMeta(meta.id)).parked).toEqual([]);
  });

  it('answers ROOM_NOT_FOUND when the room is gone', async () => {
    await expect(setParked('20261206-gone', parked('claude', null))).rejects.toMatchObject({
      code: 'ROOM_NOT_FOUND',
    });
    await expect(clearParked('20261206-gone', 'claude')).rejects.toMatchObject({
      code: 'ROOM_NOT_FOUND',
    });
  });
});

describe('processes', () => {
  it('sees itself as alive', () => {
    expect(isPidAlive(process.pid)).toBe(true);
  });

  it('sees an exited pid as dead', async () => {
    const pid = await spawnExited();
    await waitFor(() => !isPidAlive(pid), { what: `pid ${pid} to disappear` });
    expect(isPidAlive(pid)).toBe(false);
  });

  it('never signals a process group', () => {
    expect(isPidAlive(0)).toBe(false);
    expect(isPidAlive(-1)).toBe(false);
    expect(isPidAlive(1.5)).toBe(false);
  });

  it('reads its own identity', async () => {
    const identity = await procIdentity(process.pid);
    expect(identity).not.toBeNull();
    expect(identity?.lstart).toMatch(
      /^[A-Z][a-z]{2} [A-Z][a-z]{2} [ \d]\d \d{2}:\d{2}:\d{2} \d{4}$/,
    );
    expect(identity?.command.length).toBeGreaterThan(0);
  });

  it('returns the same lstart across ambient locales', async () => {
    const ambient = process.env.LC_ALL;
    try {
      process.env.LC_ALL = 'C';
      const first = await procIdentity(process.pid);
      process.env.LC_ALL = 'zh_CN.UTF-8';
      const second = await procIdentity(process.pid);

      expect(first).not.toBeNull();
      expect(second).not.toBeNull();
      expect(second?.lstart).toBe(first?.lstart);
      expect(second?.command).toBe(first?.command);
    } finally {
      if (ambient === undefined) delete process.env.LC_ALL;
      else process.env.LC_ALL = ambient;
    }
  });

  it('answers null for a pid that is gone', async () => {
    const pid = await spawnExited();
    await waitFor(() => !isPidAlive(pid), { what: `pid ${pid} to disappear` });
    expect(await procIdentity(pid)).toBeNull();
  });
});

describe('listRoomIds', () => {
  it('lists room directories only, sorted', async () => {
    expect(await listRoomIds()).toEqual([]);

    const first = await open('Auth Refactor');
    const second = await open('Auth Audit');
    await mkdir(path.join(roomsDir(), 'not-a-room'), { recursive: true });
    await writeFile(path.join(roomsDir(), '20261206-a-file'), '', 'utf8');

    expect(await listRoomIds()).toEqual([first.id, second.id].sort());
  });
});
