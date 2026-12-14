import { type ChildProcess, spawn } from 'node:child_process';
import { mkdir, readdir, readFile, stat, utimes } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { run as inspectRun } from '../../src/commands/inspect';
import { run as joinRun } from '../../src/commands/join';
import { run as listRun } from '../../src/commands/list';
import { appendHistory, finalizePurge, gcZombies } from '../../src/core/gc';
import { withRoomLock } from '../../src/core/lock';
import { historyPath, roomDir, roomsDir, sessionPath } from '../../src/core/paths';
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
  setParked,
  touchLease,
} from '../../src/core/room';
import { abortRoom, kick, signal } from '../../src/core/state';
import type { Io, RoomMeta } from '../../src/types';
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
  return withEnv({ MOOT_GC_SESSION_GRACE_MS: ms }, fn);
}

async function withEnv<T>(values: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const saved = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(values)) {
    saved.set(key, process.env[key]);
    process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** Moves every lease and session file of a room into the past. */
async function ageLeases(room: string, when: Date): Promise<void> {
  const dir = path.join(roomDir(room), 'leases');
  for (const entry of await readdir(dir)) {
    await utimes(path.join(dir, entry), when, when);
  }
}

async function commandLines(
  run: (argv: string[], io: Io) => Promise<number>,
  argv: string[],
): Promise<string[]> {
  const lines: string[] = [];
  const code = await run(argv, { out: (line: string) => lines.push(line) });
  expect(code).toBe(0);
  return lines;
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
  it('collects orphans and dangling entries, marks a stale room dormant, never a live room', async () => {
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
    await ageLeases(stale.id, old);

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
    await ageLeases(live.id, old);

    const removed = await withEnv({ MOOT_DORMANT_IDLE_MS: '1000' }, () => gcZombies());
    expect(removed).toEqual([ghost, orphan].sort());
    expect(await roomExists(orphan)).toBe(false);
    expect(await roomExists(stale.id)).toBe(true);
    expect((await loadMeta(stale.id)).dormant_at).not.toBeNull();
    expect(await roomExists(live.id)).toBe(true);
    expect((await loadMeta(live.id)).dormant_at).toBeNull();
    expect((await readRegistry()).rooms.map((room) => room.id).sort()).toEqual(
      [live.id, stale.id].sort(),
    );
  });

  it('re-checks the watcher registry under the room lock before marking a room dormant', async () => {
    const meta = await makeRoom('Recheck');
    await register(meta);
    await setUpdated(meta, OLD);
    await ageLeases(meta.id, new Date(Date.now() - 120_000));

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
      // dormancy takes the lock; the re-check under the lock must see it.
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
    const collecting = withEnv({ MOOT_DORMANT_IDLE_MS: '1000' }, () => gcZombies());
    // Give the collector time to pass its lock-free first look and queue on
    // the room lock the holder above is still holding.
    await sleep(500);
    release();
    await holder;

    expect(await collecting).toEqual([]);
    expect(await roomExists(meta.id)).toBe(true);
    expect((await loadMeta(meta.id)).dormant_at).toBeNull();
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
    await ageLeases(meta.id, new Date(Date.now() - 120_000));
    await recordSession(meta.id, 'alice', process.pid);

    const removed = await withEnv(
      { MOOT_GC_SESSION_GRACE_MS: '0', MOOT_DORMANT_IDLE_MS: '0' },
      () => gcZombies(),
    );
    expect(removed).toEqual([]);
    expect(await roomExists(meta.id)).toBe(true);
    expect((await loadMeta(meta.id)).dormant_at).toBeNull();
  });

  it('marks a room dormant once every session pid is dead and the grace has passed', async () => {
    const meta = await makeRoom('Session Dead');
    await register(meta);
    await setUpdated(meta, OLD);
    await recordSession(meta.id, 'alice', await deadPid());
    await registerWatcher(meta.id, {
      pid: await deadPid(),
      agent: 'alice',
      kind: 'watch',
      started_at: OLD,
      lstart: '',
    });
    await setParked(meta.id, {
      agent: 'alice',
      since: null,
      at: new Date().toISOString(),
      clipboard: false,
    });

    const removed = await withSessionGrace('0', () => gcZombies());
    expect(removed).toEqual([]);
    expect(await roomExists(meta.id)).toBe(true);
    const dormant = await loadMeta(meta.id);
    expect(dormant.dormant_at).not.toBeNull();
    expect(dormant.members).toEqual({});
    expect(dormant.watchers).toEqual([]);
    expect(dormant.parked).toEqual([]);
    expect((await readRegistry()).rooms.map((room) => room.id)).toEqual([meta.id]);
  });

  it('hides the dormant room from list and shows it with dormant=yes under --dormant', async () => {
    const meta = await makeRoom('Session Hidden');
    await register(meta);
    await setUpdated(meta, OLD);
    await recordSession(meta.id, 'alice', await deadPid());
    await withSessionGrace('0', () => gcZombies());

    const hidden = await commandLines(listRun, ['--no-gc']);
    expect(hidden).toEqual(['ROOMS 0', 'NO_ROOMS', 'HINT: moot open --help']);

    const shown = await commandLines(listRun, ['--no-gc', '--dormant']);
    expect(shown[0]).toBe('ROOMS 1');
    expect(shown[1]).toMatch(
      new RegExp(
        `^MATCH ${meta.id} ACTIVE members=0 live=0 last=\\S+ dormant=yes ws=none topic="auth topic"$`,
      ),
    );
  });

  it('leaves members in place on the idle rule, which cannot know who is gone', async () => {
    const meta = await addBob(await makeRoom('Session Missing'));
    await register(meta);
    await setUpdated(meta, OLD);
    await ageLeases(meta.id, new Date(Date.now() - 120_000));

    const removed = await withEnv({ MOOT_DORMANT_IDLE_MS: '1000' }, () => gcZombies());
    expect(removed).toEqual([]);
    expect(await roomExists(meta.id)).toBe(true);
    const dormant = await loadMeta(meta.id);
    expect(dormant.dormant_at).not.toBeNull();
    expect(Object.keys(dormant.members).sort()).toEqual(['alice', 'bob']);
  });

  it('keeps a room with a member without a session file awake while activity is recent', async () => {
    const meta = await addBob(await makeRoom('Session Recent'));
    await register(meta);
    await setUpdated(meta, OLD);
    await ageLeases(meta.id, new Date(Date.now() - 120_000));
    await touchLease(meta.id, 'bob');

    const removed = await withEnv({ MOOT_DORMANT_IDLE_MS: '1000' }, () => gcZombies());
    expect(removed).toEqual([]);
    expect((await loadMeta(meta.id)).dormant_at).toBeNull();
  });

  it('keeps a room while any recorded session pid is alive', async () => {
    const meta = await makeRoom('Session Mixed');
    await register(await addBob(meta));
    await setUpdated(meta, OLD);
    await ageLeases(meta.id, new Date(Date.now() - 120_000));
    await recordSession(meta.id, 'alice', await deadPid());
    await recordSession(meta.id, 'bob', process.pid);

    const removed = await withEnv(
      { MOOT_GC_SESSION_GRACE_MS: '0', MOOT_DORMANT_IDLE_MS: '0' },
      () => gcZombies(),
    );
    expect(removed).toEqual([]);
    expect(await roomExists(meta.id)).toBe(true);
    expect((await loadMeta(meta.id)).dormant_at).toBeNull();
  });
});

describe('gcZombies retention', () => {
  async function dormantRoom(name: string, dormantAt: string): Promise<RoomMeta> {
    const meta = await makeRoom(name);
    await register(meta);
    const current = await loadMeta(meta.id);
    current.dormant_at = dormantAt;
    await saveMeta(current);
    return meta;
  }

  it('purges a dormant room past the retention and writes one EXPIRED line', async () => {
    const meta = await dormantRoom('Expired', new Date(Date.now() - 120_000).toISOString());

    const removed = await withEnv({ MOOT_DORMANT_TTL_MS: '1000' }, () => gcZombies());
    expect(removed).toEqual([meta.id]);
    expect(await roomExists(meta.id)).toBe(false);
    expect((await readRegistry()).rooms).toEqual([]);

    const history = await readFile(historyPath(), 'utf8');
    expect(history.trim().split('\n')).toHaveLength(1);
    expect(history).toContain(`room=${meta.id} event=EXPIRED by=engine`);
    expect(history).toContain('topic="auth topic"');
    expect(history).toContain('summary=""');
  });

  it('keeps a dormant room younger than the retention', async () => {
    const meta = await dormantRoom('Dormant Young', new Date().toISOString());

    const removed = await withEnv({ MOOT_DORMANT_TTL_MS: '60000' }, () => gcZombies());
    expect(removed).toEqual([]);
    expect(await roomExists(meta.id)).toBe(true);
    expect((await loadMeta(meta.id)).dormant_at).not.toBeNull();
    const history = await readFile(historyPath(), 'utf8').catch(() => '');
    expect(history).not.toContain('event=EXPIRED');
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

  it('clears dormant_at even when the pid is already recorded', async () => {
    const meta = await makeRoom('Session Wake');
    await recordSession(meta.id, 'alice', process.pid);

    const dormant = await loadMeta(meta.id);
    dormant.dormant_at = new Date().toISOString();
    await saveMeta(dormant);

    // The same MCP server calling again must wake the room too: its pid is
    // already in the file, which must not short-circuit the wake.
    await recordSession(meta.id, 'alice', process.pid);
    expect((await loadMeta(meta.id)).dormant_at).toBeNull();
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

describe('waking a dormant room', () => {
  /** An idle-dormant room whose only member, alice, has been silent for 120 s. */
  async function idleDormantRoom(name: string): Promise<RoomMeta> {
    const meta = await makeRoom(name);
    await register(meta);
    await setUpdated(meta, OLD);
    await ageLeases(meta.id, new Date(Date.now() - 120_000));
    await withEnv({ MOOT_DORMANT_IDLE_MS: '1000' }, () => gcZombies());
    const dormant = await loadMeta(meta.id);
    expect(dormant.dormant_at).not.toBeNull();
    expect(Object.keys(dormant.members)).toEqual(['alice']);
    return meta;
  }

  it('drops a member nobody has heard from when join wakes an idle-dormant room', async () => {
    const meta = await idleDormantRoom('Idle Wake');
    await setParked(meta.id, {
      agent: 'alice',
      since: null,
      at: new Date().toISOString(),
      clipboard: false,
    });
    await registerWatcher(meta.id, {
      pid: await deadPid(),
      agent: 'alice',
      kind: 'watch',
      started_at: OLD,
      lstart: '',
    });

    await withEnv({ MOOT_DORMANT_IDLE_MS: '1000' }, async () => {
      const lines = await commandLines(joinRun, ['--room', meta.id, '--agent', 'bob', '--no-gc']);
      expect(lines[0]).toBe(`ROOM ${meta.id} ACTIVE`);
      expect(lines.some((line) => line.startsWith('MEMBERS ') && line.includes('bob('))).toBe(true);
      expect(lines.some((line) => line.includes('alice('))).toBe(false);
    });

    const after = await loadMeta(meta.id);
    expect(after.dormant_at).toBeNull();
    expect(Object.keys(after.members)).toEqual(['bob']);
    expect(after.parked).toEqual([]);
    expect(after.watchers).toEqual([]);
  });

  it('keeps a member whose lease is inside the idle window when the room is woken', async () => {
    const meta = await idleDormantRoom('Idle Lease');
    await touchLease(meta.id, 'alice');

    await withEnv({ MOOT_DORMANT_IDLE_MS: '60000' }, async () => {
      const lines = await commandLines(joinRun, ['--room', meta.id, '--agent', 'bob', '--no-gc']);
      expect(lines[0]).toBe(`ROOM ${meta.id} ACTIVE`);
    });

    const after = await loadMeta(meta.id);
    expect(after.dormant_at).toBeNull();
    expect(Object.keys(after.members).sort()).toEqual(['alice', 'bob']);
  });

  it('keeps a member with a live watcher when the room is woken', async () => {
    const meta = await idleDormantRoom('Idle Watcher');
    await registerWatcher(meta.id, {
      pid: process.pid,
      agent: 'alice',
      kind: 'watch',
      started_at: OLD,
      lstart: '',
    });

    await withEnv({ MOOT_DORMANT_IDLE_MS: '1000' }, async () => {
      const lines = await commandLines(joinRun, ['--room', meta.id, '--agent', 'bob', '--no-gc']);
      expect(lines[0]).toBe(`ROOM ${meta.id} ACTIVE`);
    });

    const after = await loadMeta(meta.id);
    expect(after.dormant_at).toBeNull();
    expect(Object.keys(after.members).sort()).toEqual(['alice', 'bob']);
  });

  it('lets a member who was dropped by the session rule join again', async () => {
    const meta = await makeRoom('Session Rejoin');
    await register(meta);
    await recordSession(meta.id, 'alice', await deadPid());
    await withSessionGrace('0', () => gcZombies());
    expect((await loadMeta(meta.id)).members).toEqual({});

    const lines = await commandLines(joinRun, ['--room', meta.id, '--agent', 'alice', '--no-gc']);
    expect(lines[0]).toBe(`ROOM ${meta.id} ACTIVE`);

    const after = await loadMeta(meta.id);
    expect(after.dormant_at).toBeNull();
    expect(Object.keys(after.members)).toEqual(['alice']);
  });

  it('leaves an awake room alone even when a member has a stale lease', async () => {
    const meta = await makeRoom('Awake Stale');
    await register(meta);
    await ageLeases(meta.id, new Date(Date.now() - 120_000));

    await withEnv({ MOOT_DORMANT_IDLE_MS: '1000' }, async () => {
      const lines = await commandLines(joinRun, ['--room', meta.id, '--agent', 'bob', '--no-gc']);
      expect(lines[0]).toBe(`ROOM ${meta.id} ACTIVE`);
    });

    const after = await loadMeta(meta.id);
    expect(after.dormant_at).toBeNull();
    expect(Object.keys(after.members).sort()).toEqual(['alice', 'bob']);
  });

  it('prunes when the MCP session hint wakes the room before the lock', async () => {
    const meta = await idleDormantRoom('Idle Session Hint');

    await withEnv({ MOOT_DORMANT_IDLE_MS: '1000' }, async () => {
      const lines: string[] = [];
      const code = await joinRun(['--room', meta.id, '--agent', 'bob', '--no-gc'], {
        out: (line) => lines.push(line),
        sessionPid: process.pid,
      });
      expect(code).toBe(0);
      expect(lines[0]).toBe(`ROOM ${meta.id} ACTIVE`);
    });

    const after = await loadMeta(meta.id);
    expect(after.dormant_at).toBeNull();
    expect(Object.keys(after.members)).toEqual(['bob']);
  });

  it('lets join into a dormant room whose member list was emptied and wakes it', async () => {
    const meta = await makeRoom('Wake Join');
    await register(meta);
    await recordSession(meta.id, 'alice', await deadPid());
    await withSessionGrace('0', () => gcZombies());

    const before = await loadMeta(meta.id);
    expect(before.dormant_at).not.toBeNull();
    expect(before.members).toEqual({});

    const lines = await commandLines(joinRun, ['--room', meta.id, '--agent', 'bob', '--no-gc']);
    expect(lines[0]).toBe(`ROOM ${meta.id} ACTIVE`);
    expect(lines.some((line) => line.startsWith('MEMBERS ') && line.includes('bob('))).toBe(true);

    const after = await loadMeta(meta.id);
    expect(after.dormant_at).toBeNull();
    expect(Object.keys(after.members)).toEqual(['bob']);
    expect(after.members.alice).toBeUndefined();
  });

  it('preserves kicked members across session dormancy and invalidates stalled VERIFYING/CLOSING rounds on wake', async () => {
    for (const stage of ['VERIFYING', 'CLOSING'] as const) {
      const meta = await makeRoom(`Dormant ${stage}`);
      await addBob(meta);
      await withRoomLock(meta.id, async () => {
        const current = await loadMeta(meta.id);
        addMember(current, 'carol', 'reviewer', false);
        await saveMeta(current);
      });
      await register(meta);
      await kick(meta.id, 'carol', 'alice', 'banned before dormancy');
      await signal({ room: meta.id, agent: 'alice', type: 'PROPOSE_DONE', summary: 'round 1' });
      if (stage === 'CLOSING') {
        await signal({
          room: meta.id,
          agent: 'bob',
          type: 'VERIFY_PASS',
          roomSha: 'none',
          summary: 'looks good',
        });
      }

      await recordSession(meta.id, 'alice', await deadPid());
      await recordSession(meta.id, 'bob', await deadPid());
      await withSessionGrace('0', () => gcZombies());

      const dormant = await loadMeta(meta.id);
      expect(dormant.dormant_at).not.toBeNull();
      expect(dormant.status).toBe(stage);
      expect(Object.keys(dormant.members)).toEqual(['carol']);
      expect(dormant.members.carol?.kicked).toBe(true);

      await expect(
        joinRun(['--room', meta.id, '--agent', 'carol', '--no-gc'], { out: () => {} }),
      ).rejects.toMatchObject({ code: 'KICKED' });
      expect((await loadMeta(meta.id)).dormant_at).not.toBeNull();

      const lines = await commandLines(joinRun, ['--room', meta.id, '--agent', 'dave', '--no-gc']);
      expect(lines[0]).toBe(`ROOM ${meta.id} ACTIVE`);
      expect(lines.some((line) => line.startsWith('JOINED_AS_OBSERVER'))).toBe(false);

      const woken = await loadMeta(meta.id);
      expect(woken.dormant_at).toBeNull();
      expect(woken.status).toBe('ACTIVE');
      expect(woken.members.dave?.observer).toBe(false);
      expect(woken.members.carol?.kicked).toBe(true);

      const regEntry = (await readRegistry()).rooms.find((entry) => entry.id === meta.id);
      expect(regEntry?.status).toBe('ACTIVE');

      await expect(
        joinRun(['--room', meta.id, '--agent', 'carol', '--no-gc'], { out: () => {} }),
      ).rejects.toMatchObject({ code: 'KICKED' });
    }
  });

  it('refreshes .session mtime when recordSession sees the same pid again', async () => {
    const meta = await makeRoom('Refresh Session');
    await register(meta);
    await recordSession(meta.id, 'alice', process.pid);
    const file = sessionPath(meta.id, 'alice');
    const past = new Date(Date.now() - 120_000);
    await utimes(file, past, past);
    const before = (await stat(file)).mtimeMs;

    await recordSession(meta.id, 'alice', process.pid);
    const after = (await stat(file)).mtimeMs;
    expect(after).toBeGreaterThan(before + 60_000);
  });

  it('does not wake an idle-dormant room on read-only inspect with sessionPid', async () => {
    const meta = await makeRoom('Idle Inspect');
    await addBob(meta);
    await register(meta);
    await touchLease(meta.id, 'alice');
    await touchLease(meta.id, 'bob');
    await setUpdated(meta, OLD);
    await withEnv({ MOOT_DORMANT_IDLE_MS: '0' }, () => gcZombies());
    expect((await loadMeta(meta.id)).dormant_at).not.toBeNull();

    const past = new Date(Date.now() - 120_000);
    await ageLeases(meta.id, past);
    await commandLines(inspectRun, ['--room', meta.id, '--agent', 'alice']);
    // Simulate MCP read-only inspect passing sessionPid.
    const inspected = await inspectRun(['--room', meta.id, '--agent', 'alice'], {
      out: () => {},
      sessionPid: process.pid,
    });
    expect(inspected).toBe(0);
    expect((await loadMeta(meta.id)).dormant_at).not.toBeNull();

    await withEnv({ MOOT_DORMANT_IDLE_MS: '60000' }, () =>
      commandLines(joinRun, ['--room', meta.id, '--agent', 'carol', '--no-gc']),
    );
    const after = await loadMeta(meta.id);
    expect(after.dormant_at).toBeNull();
    expect(after.members.bob).toBeUndefined();
    expect(after.members.carol).toBeDefined();
  });
});

describe('appendHistory', () => {
  it('appends one line per call', async () => {
    await appendHistory('one');
    await appendHistory('two\n');
    expect(await readFile(historyPath(), 'utf8')).toBe('one\ntwo\n');
  });
});
