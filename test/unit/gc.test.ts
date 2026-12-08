import { type ChildProcess, spawn } from 'node:child_process';
import { mkdir, readFile, utimes } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { appendHistory, finalizePurge, gcZombies } from '../../src/core/gc';
import { withRoomLock } from '../../src/core/lock';
import { historyPath, roomsDir, sessionPath } from '../../src/core/paths';
import { readRegistry, registryAdd } from '../../src/core/registry';
import {
  addMember,
  createRoom,
  loadMeta,
  procIdentity,
  recordSession,
  registerWatcher,
  roomExists,
  saveMeta,
} from '../../src/core/room';
import { abortRoom, signal } from '../../src/core/state';
import type { RoomMeta } from '../../src/types';
import { sleep, useTempHome, waitFor } from '../helpers';

const OLD = new Date(Date.now() - 120_000).toISOString();
const children: ChildProcess[] = [];
let serial = 0;

useTempHome();

afterEach(() => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
});

async function makeRoom(name?: string, archive = false): Promise<RoomMeta> {
  serial += 1;
  return createRoom({
    name: name ?? `Room ${serial}`,
    topic: 'auth topic',
    spec: 'the spec',
    workspace: null,
    agent: 'alice',
    role: 'architect',
    observer: false,
    archive,
  });
}

async function register(meta: RoomMeta): Promise<void> {
  await registryAdd({
    id: meta.id,
    name: meta.name,
    topic: meta.topic,
    workspace: meta.workspace,
    status: meta.status,
    created_at: meta.created_at,
    updated_at: meta.updated_at,
  });
}

async function setUpdated(meta: RoomMeta, updatedAt: string): Promise<void> {
  const current = await loadMeta(meta.id);
  current.updated_at = updatedAt;
  await saveMeta(current);
}

/** A pid the kernel has already reaped: a child that exits before returning. */
async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  const pid = child.pid;
  if (pid === undefined) throw new Error('the child has no pid');
  await new Promise<void>((resolve) => child.once('close', () => resolve()));
  return pid;
}

async function withSessionGrace<T>(ms: string, fn: () => Promise<T>): Promise<T> {
  const previous = process.env.MOOT_GC_SESSION_GRACE_MS;
  process.env.MOOT_GC_SESSION_GRACE_MS = ms;
  try {
    return await fn();
  } finally {
    if (previous === undefined) delete process.env.MOOT_GC_SESSION_GRACE_MS;
    else process.env.MOOT_GC_SESSION_GRACE_MS = previous;
  }
}

async function addBob(meta: RoomMeta): Promise<RoomMeta> {
  const current = await loadMeta(meta.id);
  addMember(current, 'bob', 'worker', false);
  await saveMeta(current);
  return current;
}

describe('finalizePurge', () => {
  it('refuses a room id that fails the pattern before touching any path', async () => {
    await expect(finalizePurge('../escape')).rejects.toMatchObject({ code: 'BAD_ROOM_ID' });
    await expect(finalizePurge('not-a-room-id')).rejects.toMatchObject({ code: 'BAD_ROOM_ID' });
  });

  it('is a no-op when the room is already gone', async () => {
    expect(await finalizePurge('20260101-ghost')).toEqual({ reaped: [], terminated: [] });
  });

  it('never deletes a room whose control chain is not SEALED', async () => {
    const meta = await makeRoom();
    await register(meta);
    await finalizePurge(meta.id);
    expect(await roomExists(meta.id)).toBe(true);
    expect((await readRegistry()).rooms.map((room) => room.id)).toEqual([meta.id]);
  });

  it('purges an aborted room, drops the registry entry first and logs the abort', async () => {
    const meta = await makeRoom();
    await register(meta);
    await abortRoom(meta.id, 'alice', 'changed my mind');

    const report = await finalizePurge(meta.id);
    expect(report).toEqual({ reaped: [], terminated: [] });
    expect(await roomExists(meta.id)).toBe(false);
    expect((await readRegistry()).rooms).toEqual([]);

    const history = await readFile(historyPath(), 'utf8');
    expect(history).toContain(`room=${meta.id} event=ABORTED by=alice`);
    expect(history).toContain('topic="auth topic"');
    expect(history.trim().split('\n')).toHaveLength(1);
  });

  it('logs a sealed room when the room asks for an archive', async () => {
    const meta = await makeRoom('Archived', true);
    const withBob = await loadMeta(meta.id);
    addMember(withBob, 'bob', 'worker', false);
    await saveMeta(withBob);
    await register(withBob);

    await signal({
      room: meta.id,
      agent: 'alice',
      type: 'PROPOSE_DONE',
      summary: 'the summary line',
    });
    await signal({
      room: meta.id,
      agent: 'bob',
      type: 'VERIFY_PASS',
      roomSha: 'none',
      summary: 'verified',
    });
    await signal({ room: meta.id, agent: 'alice', type: 'ACK_STOP', summary: '' });
    await signal({ room: meta.id, agent: 'bob', type: 'ACK_STOP', summary: '' });
    await finalizePurge(meta.id);

    const history = await readFile(historyPath(), 'utf8');
    expect(history).toContain(`room=${meta.id} event=SEALED by=bob`);
    expect(history).toContain('topic="auth topic"');
    expect(history).toContain('summary="the summary line"');
  });

  it('waits for a watcher, then SIGTERMs a survivor after confirming its identity', async () => {
    const meta = await makeRoom();
    await register(meta);
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)', 'moot', meta.id], {
      stdio: 'ignore',
    });
    children.push(child);
    const pid = child.pid;
    if (pid === undefined) throw new Error('the child has no pid');

    await waitFor(async () => (await procIdentity(pid)) !== null);
    const identity = await procIdentity(pid);
    if (identity === null) throw new Error('cannot read the child identity');
    await registerWatcher(meta.id, {
      pid,
      agent: 'alice',
      kind: 'watch',
      started_at: new Date().toISOString(),
      lstart: identity.lstart,
    });

    await abortRoom(meta.id, 'alice', 'stop');
    const previous = process.env.MOOT_PURGE_GRACE_MS;
    process.env.MOOT_PURGE_GRACE_MS = '250';
    try {
      const report = await finalizePurge(meta.id);
      expect(report.terminated).toEqual([pid]);
      expect(report.reaped).toEqual([]);
    } finally {
      if (previous === undefined) delete process.env.MOOT_PURGE_GRACE_MS;
      else process.env.MOOT_PURGE_GRACE_MS = previous;
    }

    await waitFor(() => child.exitCode !== null || child.signalCode !== null);
    expect(await roomExists(meta.id)).toBe(false);
  });
});

describe('gcZombies', () => {
  it('collects an orphan directory, a stale room and a dangling entry, never a live room', async () => {
    const orphan = '20260101-orphan';
    await mkdir(path.join(roomsDir(), orphan), { recursive: true });
    const old = new Date(Date.now() - 120_000);
    await utimes(path.join(roomsDir(), orphan), old, old);

    const ghost = '20260101-ghost';
    await registryAdd({
      id: ghost,
      name: 'Ghost',
      topic: 'gone',
      workspace: null,
      status: 'ACTIVE',
      created_at: OLD,
      updated_at: OLD,
    });

    const stale = await makeRoom('Stale');
    await register(stale);
    await setUpdated(stale, OLD);

    const live = await makeRoom('Live');
    await register(live);
    await registerWatcher(live.id, {
      pid: process.pid,
      agent: 'alice',
      kind: 'watch',
      started_at: OLD,
      // A stale record must still block collection: the pid is alive.
      lstart: 'Sun Dec  6 00:00:00 2026',
    });
    await setUpdated(live, OLD);

    const removed = await gcZombies({ ttlMs: 1000 });
    expect(removed).toEqual([ghost, orphan, stale.id].sort());
    expect(await roomExists(orphan)).toBe(false);
    expect(await roomExists(stale.id)).toBe(false);
    expect(await roomExists(live.id)).toBe(true);
    expect((await readRegistry()).rooms.map((room) => room.id)).toEqual([live.id]);
  });

  it('re-checks the watcher registry under the room lock before a TTL purge', async () => {
    const meta = await makeRoom('Recheck');
    await register(meta);
    await setUpdated(meta, OLD);

    let release: () => void = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let acquired: () => void = () => {};
    const locked = new Promise<void>((resolve) => {
      acquired = resolve;
    });

    const holder = withRoomLock(meta.id, async () => {
      acquired();
      await released;
      // This watcher registers after gcZombies' first look but before its
      // purge takes the lock; the re-check under the lock must see it.
      const fresh = await loadMeta(meta.id);
      fresh.watchers.push({
        pid: process.pid,
        agent: 'alice',
        kind: 'watch',
        started_at: new Date().toISOString(),
        lstart: '',
      });
      await saveMeta(fresh);
    });

    await locked;
    const collecting = gcZombies({ ttlMs: 1000 });
    // Give the collector time to pass its lock-free first look and queue on
    // the room lock the holder above is still holding.
    await sleep(500);
    release();
    await holder;

    expect(await collecting).toEqual([]);
    expect(await roomExists(meta.id)).toBe(true);
    expect((await readRegistry()).rooms.map((room) => room.id)).toEqual([meta.id]);
  });

  it('collects a SEALED room through finalizePurge', async () => {
    const meta = await makeRoom();
    await register(meta);
    await abortRoom(meta.id, 'alice', 'stop');

    const removed = await gcZombies();
    expect(removed).toEqual([meta.id]);
    expect(await roomExists(meta.id)).toBe(false);
    expect((await readRegistry()).rooms).toEqual([]);
  });

  it('leaves a recently created directory alone while open may still register it', async () => {
    const meta = await makeRoom();
    // A directory without a registry entry is an orphan only after the grace period.
    const removed = await gcZombies();
    expect(removed).toEqual([]);
    expect(await roomExists(meta.id)).toBe(true);
  });
});

describe('gcZombies sessions', () => {
  it('keeps a stale room whose only member has a live session', async () => {
    const meta = await makeRoom('Session Live');
    await register(meta);
    await setUpdated(meta, OLD);
    await recordSession(meta.id, 'alice', process.pid);

    const removed = await withSessionGrace('0', () => gcZombies({ ttlMs: 1 }));
    expect(removed).toEqual([]);
    expect(await roomExists(meta.id)).toBe(true);
  });

  it('collects a room once every session pid is dead and the grace has passed', async () => {
    const meta = await makeRoom('Session Dead');
    await register(meta);
    await setUpdated(meta, OLD);
    await recordSession(meta.id, 'alice', await deadPid());

    // A one-day TTL proves the session rule, not the inactivity rule, collected it.
    const removed = await withSessionGrace('0', () => gcZombies({ ttlMs: 86_400_000 }));
    expect(removed).toEqual([meta.id]);
    expect(await roomExists(meta.id)).toBe(false);
    expect((await readRegistry()).rooms).toEqual([]);
  });

  it('leaves a room with a member without a session file on the inactivity rule', async () => {
    const meta = await makeRoom('Session Missing');
    await register(await addBob(meta));
    await setUpdated(meta, OLD);
    await recordSession(meta.id, 'alice', await deadPid());

    const removed = await withSessionGrace('0', () => gcZombies({ ttlMs: 86_400_000 }));
    expect(removed).toEqual([]);
    expect(await roomExists(meta.id)).toBe(true);
  });

  it('keeps a room while any recorded session pid is alive', async () => {
    const meta = await makeRoom('Session Mixed');
    await register(await addBob(meta));
    await setUpdated(meta, OLD);
    await recordSession(meta.id, 'alice', await deadPid());
    await recordSession(meta.id, 'bob', process.pid);

    const removed = await withSessionGrace('0', () => gcZombies({ ttlMs: 1 }));
    expect(removed).toEqual([]);
    expect(await roomExists(meta.id)).toBe(true);
  });
});

describe('recordSession', () => {
  it('appends a pid once and keeps the 16 most recent', async () => {
    const meta = await makeRoom('Session File');
    const file = sessionPath(meta.id, 'alice');

    await recordSession(meta.id, 'alice', 100);
    await recordSession(meta.id, 'alice', 100);
    expect((await readFile(file, 'utf8')).trim().split('\n')).toEqual(['100']);

    for (let pid = 101; pid <= 116; pid += 1) {
      await recordSession(meta.id, 'alice', pid);
    }
    const kept = (await readFile(file, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => Number(line));
    expect(kept).toEqual(Array.from({ length: 16 }, (_, index) => 101 + index));
  });

  it('is best effort when the room directory is gone', async () => {
    await expect(recordSession('20260101-ghost', 'alice', process.pid)).resolves.toBeUndefined();
  });

  it('validates both ids before building a path', async () => {
    await expect(recordSession('../escape', 'alice', 123)).rejects.toMatchObject({
      code: 'BAD_ROOM_ID',
    });
    await expect(recordSession('20260101-alice', '../escape', 123)).rejects.toMatchObject({
      code: 'BAD_AGENT_ID',
    });
  });
});

describe('appendHistory', () => {
  it('appends one line per call', async () => {
    await appendHistory('one');
    await appendHistory('two\n');
    expect(await readFile(historyPath(), 'utf8')).toBe('one\ntwo\n');
  });
});
