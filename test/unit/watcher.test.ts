import { mkdir, rm, utimes } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MootError } from '../../src/core/errors';
import { Git } from '../../src/core/git';
import { nowIso } from '../../src/core/ids';
import { withRoomLock } from '../../src/core/lock';
import { notifyParked, park, runWatchdog } from '../../src/core/notify';
import { leasePath, roomDir, roomGitDir } from '../../src/core/paths';
import { registryAdd, registryRemove } from '../../src/core/registry';
import {
  addMember,
  createRoom,
  isMember,
  leaseAgeSec,
  loadMeta,
  procIdentity,
  registerWatcher,
  saveMeta,
  setParked,
  touchLease,
} from '../../src/core/room';
import { abortRoom, kick } from '../../src/core/state';
import { appendEvent, REFS } from '../../src/core/stream';
import { watch } from '../../src/core/watcher';
import type { StreamEvent } from '../../src/types';
import { sleep, useTempHome, waitFor } from '../helpers';

const observed = vi.hoisted(() => ({
  files: [] as { file: string; args: string[]; child: { text: string } }[],
  spawns: [] as { command: string; args: string[]; options: unknown }[],
  spawnPid: 424242,
}));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const notificationTools = new Set(['osascript', 'pbcopy', 'notify-send', 'wl-copy', 'xclip']);
  const execFileMock = (file: string, args: readonly string[], ...rest: unknown[]): unknown => {
    // Everything but the desktop-notification tools keeps its real behaviour:
    // git and ps are load-bearing for the room, the stream and procIdentity.
    if (!notificationTools.has(file)) {
      return (actual.execFile as unknown as (...all: unknown[]) => unknown)(file, args, ...rest);
    }
    const child = {
      text: '',
      stdin: {
        end(text?: string): void {
          if (typeof text === 'string') child.text += text;
        },
        on(): void {},
      },
    };
    observed.files.push({ file, args: [...args], child });
    const callback = rest.find((entry) => typeof entry === 'function') as
      | ((error: unknown) => void)
      | undefined;
    callback?.(null);
    return child;
  };
  const spawnMock = (command: string, args: readonly string[], options?: unknown): unknown => {
    observed.spawns.push({ command, args: [...args], options });
    return { pid: observed.spawnPid, unref(): void {}, on(): void {}, kill(): void {} };
  };
  return { ...actual, execFile: execFileMock, spawn: spawnMock };
});

const registrationRace = vi.hoisted(() => ({
  removeRoom: '',
  removeRepo: '',
  gutObjects: '',
}));

vi.mock('../../src/core/room', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/room')>();
  const { mkdir: makeDir, rm: remove } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { roomDir: dirOf, roomGitDir: gitDirOf } = await import('../../src/core/paths');
  return {
    ...actual,
    registerWatcher: async (
      id: string,
      watcher: Parameters<typeof actual.registerWatcher>[1],
    ): Promise<void> => {
      await actual.registerWatcher(id, watcher);
      if (registrationRace.removeRoom === id) {
        registrationRace.removeRoom = '';
        await remove(dirOf(id), { recursive: true, force: true });
      }
      if (registrationRace.removeRepo === id) {
        registrationRace.removeRepo = '';
        await remove(gitDirOf(id), { recursive: true, force: true });
      }
      if (registrationRace.gutObjects === id) {
        registrationRace.gutObjects = '';
        const objects = join(gitDirOf(id), 'objects');
        await remove(objects, { recursive: true, force: true });
        // Keep the directory skeleton: the repository still looks present.
        await makeDir(objects, { recursive: true });
      }
    },
  };
});

useTempHome();

const WATCH_ENV = [
  'MOOT_WATCH_DEBOUNCE_MS',
  'MOOT_WATCH_MAX_AGGREGATE_MS',
  'MOOT_WATCH_POLL_MS',
  'MOOT_WATCH_PATROL_MS',
  'MOOT_STALL_GRACE_MS',
];

function setWatchEnv(overrides: Record<string, number> = {}): void {
  const values: Record<string, number> = {
    MOOT_WATCH_DEBOUNCE_MS: 40,
    MOOT_WATCH_MAX_AGGREGATE_MS: 200,
    MOOT_WATCH_POLL_MS: 20,
    MOOT_WATCH_PATROL_MS: 100,
    MOOT_STALL_GRACE_MS: 50,
    ...overrides,
  };
  for (const [key, value] of Object.entries(values)) process.env[key] = String(value);
}

beforeEach(() => {
  setWatchEnv();
  observed.files.length = 0;
  observed.spawns.length = 0;
  registrationRace.removeRoom = '';
  registrationRace.removeRepo = '';
  registrationRace.gutObjects = '';
});

afterEach(() => {
  for (const key of WATCH_ENV) delete process.env[key];
});

let roomSerial = 0;

async function makeRoom(extraMembers: string[] = [], opener = 'alice'): Promise<string> {
  roomSerial += 1;
  const meta = await createRoom({
    name: `watch-room-${roomSerial}`,
    topic: 'watcher topic',
    spec: 'watcher spec',
    workspace: null,
    agent: opener,
    role: 'architect',
    observer: false,
    archive: false,
  });
  if (extraMembers.length > 0) {
    await withRoomLock(meta.id, async () => {
      const fresh = await loadMeta(meta.id);
      for (const member of extraMembers) {
        if (!isMember(fresh, member)) addMember(fresh, member, 'worker', false);
      }
      await saveMeta(fresh);
    });
  }
  return meta.id;
}

let eventSerial = 0;

type EmitInput = Partial<Omit<StreamEvent, 'sha'>> & { body?: string };

async function emit(room: string, input: EmitInput = {}): Promise<StreamEvent> {
  eventSerial += 1;
  const git = new Git(roomGitDir(room));
  const body = input.body ?? 'a body';
  const firstLine = body.split(/\r\n|\n|\r/)[0] ?? '';
  const content = await git.commitTree({
    tree: await git.emptyTree(),
    parents: [],
    message: body,
    author: input.from ?? 'bob',
  });
  const ev: Omit<StreamEvent, 'sha'> = {
    kind: input.kind ?? 'msg',
    id: input.id ?? `msg_${String(eventSerial).padStart(4, '0')}`,
    ref: input.ref ?? REFS.issue(input.issue ?? 'iss_1'),
    commit: content,
    type: input.type ?? 'info',
    from: input.from ?? 'bob',
    to: input.to ?? 'alice',
    reply: input.reply ?? false,
    eta: input.eta ?? null,
    at: input.at ?? nowIso(),
    summary: input.summary ?? firstLine.slice(0, 160),
    issue: input.issue === undefined ? 'iss_1' : input.issue,
    hop: input.hop === undefined ? 1 : input.hop,
    room_sha: input.room_sha ?? null,
    ws_sha: input.ws_sha ?? null,
    ws_dirty: input.ws_dirty ?? false,
  };
  const sha = await withRoomLock(room, () => appendEvent(git, ev));
  return { ...ev, sha };
}

function control(room: string, type: string, input: EmitInput = {}): Promise<StreamEvent> {
  return emit(room, {
    kind: 'control',
    ref: REFS.control,
    type,
    from: 'engine',
    to: 'all',
    reply: false,
    issue: null,
    hop: null,
    ...input,
  });
}

async function errorOf(promise: Promise<unknown>): Promise<MootError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(MootError);
    return err as MootError;
  }
  throw new Error('expected a MootError');
}

async function waitForOwnWatcher(room: string, agent: string): Promise<void> {
  await waitFor(
    async () => {
      const meta = await loadMeta(room);
      return meta.watchers.some((record) => record.pid === process.pid && record.agent === agent);
    },
    { timeoutMs: 5000, what: 'watcher registration' },
  );
}

async function registerRoom(room: string): Promise<void> {
  const meta = await loadMeta(room);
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

describe('watch wake rules', () => {
  it('wakes on a message addressed to me and carries its body', async () => {
    const room = await makeRoom(['bob']);
    const ev = await emit(room, {
      from: 'bob',
      to: 'alice',
      type: 'question',
      reply: true,
      body: 'please review the plan\nsecond line',
    });

    const result = await watch({ room, agent: 'alice', since: 'ALL', timeoutSec: 3 });

    expect(result.reason).toBe('EVENT');
    expect(result.events.map((event) => event.id)).toEqual([ev.id]);
    expect(result.bodies.get(ev.id)).toBe('please review the plan\nsecond line');
    expect(result.cursor).toBe(ev.sha);
    expect(result.waitedSec).toBeGreaterThanOrEqual(0);
  });

  it('advances the cursor without waking over a private message, an ack, a silent message, a file and a member event', async () => {
    const room = await makeRoom(['bob', 'carol']);
    const privateMessage = await emit(room, {
      from: 'bob',
      to: 'carol',
      type: 'question',
      reply: true,
    });
    await emit(room, { from: 'bob', to: 'alice', type: 'ack', reply: false });
    await emit(room, { from: 'bob', to: 'alice', type: 'info', reply: false });
    const fileEvent = await emit(room, {
      from: 'bob',
      to: 'all',
      kind: 'file',
      type: 'file',
      ref: REFS.main,
      issue: null,
      hop: null,
    });
    const memberEvent = await emit(room, {
      from: 'carol',
      to: 'all',
      kind: 'member',
      type: 'MEMBER_JOIN',
      ref: REFS.control,
      issue: null,
      hop: null,
    });

    const result = await watch({ room, agent: 'alice', since: 'ALL', timeoutSec: 0.4 });

    expect(result.reason).toBe('TIMEOUT');
    expect(result.cursor).toBe(memberEvent.sha);
    expect(result.events.map((event) => event.id)).not.toContain(privateMessage.id);
    expect(result.events.map((event) => event.id)).toContain(fileEvent.id);
  });

  it('collapses a burst of three events inside the debounce window into one wake', async () => {
    setWatchEnv({ MOOT_WATCH_DEBOUNCE_MS: 150, MOOT_WATCH_MAX_AGGREGATE_MS: 1000 });
    const room = await makeRoom(['bob']);
    const burst = [
      await emit(room, { from: 'bob', to: 'alice', type: 'info', reply: true, body: 'one' }),
      await emit(room, { from: 'bob', to: 'alice', type: 'info', reply: true, body: 'two' }),
      await emit(room, { from: 'bob', to: 'alice', type: 'info', reply: true, body: 'three' }),
    ];

    const result = await watch({ room, agent: 'alice', since: 'ALL', timeoutSec: 3 });

    expect(result.reason).toBe('EVENT');
    expect(result.events.map((event) => event.id)).toEqual(burst.map((event) => event.id));
    expect(result.cursor).toBe(burst[2].sha);
  });

  it('returns only the 40 most recent visible events and counts the omitted ones', async () => {
    const room = await makeRoom(['bob']);
    const silent: StreamEvent[] = [];
    for (let i = 0; i < 60; i++) {
      silent.push(await emit(room, { from: 'bob', to: 'alice', type: 'info', reply: false }));
    }
    const waking = await emit(room, { from: 'bob', to: 'alice', type: 'question', reply: true });

    const result = await watch({ room, agent: 'alice', since: 'ALL', timeoutSec: 3 });

    expect(result.reason).toBe('EVENT');
    expect(result.events).toHaveLength(40);
    expect(result.omitted).toBe(21);
    expect(result.events.map((event) => event.id)).toEqual([
      ...silent.slice(-39).map((event) => event.id),
      waking.id,
    ]);
    expect(result.events[0]?.id).toBe(silent[21]?.id);
  });
});

describe('control wake rules', () => {
  const waking: [string, string][] = [
    ['PROPOSE_DONE', 'EVENT'],
    ['VERIFY_REJECT', 'EVENT'],
    ['CLOSING', 'EVENT'],
    ['SEALED', 'SEALED'],
    ['ABORT', 'ABORTED'],
    ['ROUND_INVALIDATED', 'EVENT'],
  ];

  for (const [type, reason] of waking) {
    it(`wakes on ${type}`, async () => {
      const room = await makeRoom(['bob']);
      const ev = await control(room, type);

      const result = await watch({ room, agent: 'alice', since: 'ALL', timeoutSec: 3 });

      expect(result.reason).toBe(reason);
      expect(result.events.map((event) => event.id)).toContain(ev.id);
    });
  }

  for (const type of ['VERIFY_PASS', 'ACK_STOP']) {
    it(`does not wake on ${type}`, async () => {
      const room = await makeRoom(['bob']);
      await control(room, type);

      const result = await watch({ room, agent: 'alice', since: 'ALL', timeoutSec: 0.3 });

      expect(result.reason).toBe('TIMEOUT');
    });
  }

  it('returns SEALED about 500 ms after the seal, faster than the debounce', async () => {
    // The fast path waits about 500 ms; the normal path would wait the debounce.
    // Keep the upper bound at half the debounce so a loaded CI runner cannot
    // turn scheduling delay into a false failure.
    setWatchEnv({ MOOT_WATCH_DEBOUNCE_MS: 10000, MOOT_WATCH_MAX_AGGREGATE_MS: 20000 });
    const room = await makeRoom(['bob']);
    await control(room, 'SEALED');

    const started = Date.now();
    const result = await watch({ room, agent: 'alice', since: 'ALL', timeoutSec: 20 });
    const elapsed = Date.now() - started;

    expect(result.reason).toBe('SEALED');
    expect(elapsed).toBeGreaterThanOrEqual(450);
    expect(elapsed).toBeLessThan(5000);
  });
});

describe('kick', () => {
  it('returns KICKED for a kick addressed to me, even with a long debounce', async () => {
    // Same 500 ms fast path as SEALED; keep the bound at half the debounce.
    setWatchEnv({ MOOT_WATCH_DEBOUNCE_MS: 10000, MOOT_WATCH_MAX_AGGREGATE_MS: 20000 });
    const room = await makeRoom(['bob']);
    await control(room, 'MEMBER_KICK', { from: 'human', to: 'alice', reply: true });

    const started = Date.now();
    const result = await watch({ room, agent: 'alice', since: 'ALL', timeoutSec: 20 });

    expect(result.reason).toBe('KICKED');
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('does not wake me for a kick addressed to another agent', async () => {
    const room = await makeRoom(['bob']);
    await control(room, 'MEMBER_KICK', { from: 'human', to: 'bob', reply: true });

    const result = await watch({ room, agent: 'alice', since: 'ALL', timeoutSec: 0.3 });

    expect(result.reason).toBe('TIMEOUT');
  });
});

describe('timeout, room loss and registration', () => {
  it('returns TIMEOUT with the cursor and the peers', async () => {
    const room = await makeRoom(['bob']);
    const fileEvent = await emit(room, {
      from: 'bob',
      to: 'all',
      kind: 'file',
      type: 'file',
      ref: REFS.main,
      issue: null,
      hop: null,
    });

    const result = await watch({ room, agent: 'alice', since: 'ALL', timeoutSec: 0.35 });

    expect(result.reason).toBe('TIMEOUT');
    expect(result.cursor).toBe(fileEvent.sha);
    const alice = result.peers.find((peer) => peer.agent === 'alice');
    const bob = result.peers.find((peer) => peer.agent === 'bob');
    expect(alice?.state).toBe('active');
    expect(bob?.state).toBe('gone');
    expect(bob?.leaseAgeSec).toBeNull();
  });

  it('returns ROOM_GONE when the room directory disappears', async () => {
    const room = await makeRoom(['bob']);
    // A loaded runner can delay removal and detection well past the poll
    // interval; keep the deadline generous so this does not become a timeout.
    const running = watch({ room, agent: 'alice', since: null, timeoutSec: 20 });
    await waitForOwnWatcher(room, 'alice');

    // A patrol may be touching the lease while the directory is removed, so a
    // removal can race a recreated leases/ directory; retry until it sticks.
    await waitFor(
      async () => {
        try {
          await rm(roomDir(room), { recursive: true, force: true });
          return true;
        } catch {
          return false;
        }
      },
      { timeoutMs: 5000, intervalMs: 50, what: 'room removal' },
    );
    const result = await running;

    expect(result.reason).toBe('ROOM_GONE');
  });

  it('returns ROOM_GONE when the room vanishes right after registration', async () => {
    const room = await makeRoom(['bob']);
    registrationRace.removeRoom = room;

    const result = await watch({ room, agent: 'alice', since: null, timeoutSec: 20 });

    expect(result.reason).toBe('ROOM_GONE');
  });

  it('returns ROOM_GONE when the repository vanishes after registration but meta.json remains', async () => {
    const room = await makeRoom(['bob']);
    registrationRace.removeRepo = room;

    const result = await watch({ room, agent: 'alice', since: null, timeoutSec: 0.5 });

    expect(result.reason).toBe('ROOM_GONE');
    // The room directory and meta.json are still there: only moot.git went.
    const meta = await loadMeta(room);
    expect(meta.watchers.some((record) => record.pid === process.pid)).toBe(false);
  });

  it('throws ROOM_NOT_FOUND when the repository is already gone before registration', async () => {
    const room = await makeRoom(['bob']);
    await rm(roomGitDir(room), { recursive: true, force: true });

    const err = await errorOf(watch({ room, agent: 'alice', since: null, timeoutSec: 0.3 }));

    expect(err.code).toBe('ROOM_NOT_FOUND');
  });

  it('throws ROOM_NOT_FOUND when a pre-registration read fails in an unregistered room', async () => {
    const room = await makeRoom(['bob']);
    await emit(room, { from: 'bob', to: 'alice' });
    // HEAD and refs stay; the object database is gone, which git reports as
    // an error rather than as a missing repository.
    const objects = path.join(roomGitDir(room), 'objects');
    await rm(objects, { recursive: true, force: true });
    await mkdir(objects, { recursive: true });

    const err = await errorOf(watch({ room, agent: 'alice', since: 'ALL', timeoutSec: 0.3 }));

    expect(err.code).toBe('ROOM_NOT_FOUND');
  });

  it('returns ROOM_GONE when a git call fails after the purge removed the registry entry', async () => {
    const room = await makeRoom(['bob']);
    await emit(room, { from: 'bob', to: 'alice' });
    await registerRoom(room);
    registrationRace.gutObjects = room;
    // finalizePurge drops the index entry before it deletes any file.
    await registryRemove(room);

    const result = await watch({ room, agent: 'alice', since: 'ALL', timeoutSec: 2 });

    expect(result.reason).toBe('ROOM_GONE');
  });

  it('reports GIT_ERROR when the repository and the registry entry are intact', async () => {
    const room = await makeRoom(['bob']);
    await emit(room, { from: 'bob', to: 'alice' });
    await registerRoom(room);
    registrationRace.gutObjects = room;

    const err = await errorOf(watch({ room, agent: 'alice', since: 'ALL', timeoutSec: 2 }));

    expect(err.code).toBe('GIT_ERROR');
  });

  it('unregisters its watcher entry when it returns', async () => {
    const room = await makeRoom(['bob']);
    const result = await watch({ room, agent: 'alice', since: null, timeoutSec: 0.2 });
    expect(result.reason).toBe('TIMEOUT');

    const meta = await loadMeta(room);
    expect(meta.watchers.some((record) => record.pid === process.pid)).toBe(false);
  });

  it('refreshes its own lease on patrol', async () => {
    const room = await makeRoom(['bob']);
    const running = watch({ room, agent: 'alice', since: null, timeoutSec: 1.2 });
    await waitForOwnWatcher(room, 'alice');
    await sleep(120);

    const old = new Date(Date.now() - 5000);
    await utimes(leasePath(room, 'alice'), old, old);
    expect(await leaseAgeSec(room, 'alice')).toBeGreaterThanOrEqual(4);

    await waitFor(async () => ((await leaseAgeSec(room, 'alice')) ?? 99) < 3, {
      timeoutMs: 2000,
      intervalMs: 20,
      what: 'lease refreshed by patrol',
    });

    const result = await running;
    expect(result.reason).toBe('TIMEOUT');
  });

  it('rejects a second watcher for the same agent unless forced', async () => {
    const room = await makeRoom(['bob']);
    const identity = await procIdentity(process.ppid);
    expect(identity).not.toBeNull();
    await registerWatcher(room, {
      pid: process.ppid,
      agent: 'alice',
      kind: 'watch',
      started_at: nowIso(),
      lstart: identity?.lstart ?? '',
    });

    const err = await errorOf(watch({ room, agent: 'alice', since: null, timeoutSec: 0.2 }));
    expect(err.code).toBe('AGENT_ID_IN_USE');

    const result = await watch({ room, agent: 'alice', since: null, timeoutSec: 0.2, force: true });
    expect(result.reason).toBe('TIMEOUT');
  });
});

describe('stalls', () => {
  async function staleLease(room: string, agent: string): Promise<void> {
    await touchLease(room, agent);
    const old = new Date(Date.now() - 600_000);
    await utimes(leasePath(room, agent), old, old);
  }

  it('returns STALLED for an overdue ETA whose debtor has a stale lease', async () => {
    const room = await makeRoom(['bob']);
    // Alice is the one who asked and set the ETA; the debtor is the recipient.
    await emit(room, {
      from: 'alice',
      to: 'bob',
      type: 'request',
      reply: true,
      eta: '1s',
      at: new Date(Date.now() - 60_000).toISOString(),
      body: 'long running task',
    });
    await staleLease(room, 'bob');

    const result = await watch({ room, agent: 'alice', since: 'ALL', timeoutSec: 3 });

    expect(result.reason).toBe('STALLED');
    expect(result.stalled).toHaveLength(1);
    expect(result.stalled[0]?.agent).toBe('bob');
    expect(result.stalled[0]?.eta).toBe('1s');
    expect(result.stalled[0]?.overdueSec ?? 0).toBeGreaterThanOrEqual(59);
  });

  it('never reports a stall before the horizon', async () => {
    const room = await makeRoom(['bob']);
    await emit(room, {
      from: 'alice',
      to: 'bob',
      type: 'request',
      reply: true,
      eta: '1h',
      body: 'still far away',
    });
    await staleLease(room, 'bob');

    const result = await watch({ room, agent: 'alice', since: 'ALL', timeoutSec: 0.3 });

    expect(result.reason).toBe('TIMEOUT');
    expect(result.stalled).toEqual([]);
  });

  it('does not report a stall while the debtor has a live watcher', async () => {
    const room = await makeRoom(['bob']);
    // Alice is the one who asked and set the ETA; the debtor is the recipient.
    await emit(room, {
      from: 'alice',
      to: 'bob',
      type: 'request',
      reply: true,
      eta: '1s',
      at: new Date(Date.now() - 60_000).toISOString(),
      body: 'long running task',
    });
    await staleLease(room, 'bob');

    const identity = await procIdentity(process.ppid);
    expect(identity).not.toBeNull();
    await registerWatcher(room, {
      pid: process.ppid,
      agent: 'bob',
      kind: 'watch',
      started_at: nowIso(),
      lstart: identity?.lstart ?? '',
    });

    const result = await watch({ room, agent: 'alice', since: 'ALL', timeoutSec: 0.3 });

    expect(result.reason).toBe('TIMEOUT');
  });
});

describe('park and notifyParked', () => {
  it('records the parked agent and returns the RESUME command', async () => {
    const room = await makeRoom(['bob']);
    const ev = await emit(room, { from: 'bob', to: 'alice' });

    const result = await park({ room, agent: 'alice', since: null });

    expect(result.watchdogPid).toBeNull();
    expect(result.resume).toBe(
      `moot watch --room ${room} --agent alice --since ${ev.sha.slice(0, 7)} --timeout 3600`,
    );
    const meta = await loadMeta(room);
    expect(meta.parked).toEqual([
      { agent: 'alice', since: ev.sha, at: expect.any(String), clipboard: false },
    ]);
    expect(observed.spawns).toHaveLength(0);
  });

  it('spawns one detached _notify watchdog and registers it as kind park', async () => {
    const room = await makeRoom(['bob']);
    const ev = await emit(room, { from: 'bob', to: 'alice' });

    const result = await park({ room, agent: 'alice', since: null, watchdog: true });

    expect(result.watchdogPid).toBe(observed.spawnPid);
    expect(observed.spawns).toHaveLength(1);
    const spawn = observed.spawns[0];
    expect(spawn?.command).toBe(process.execPath);
    expect(spawn?.args).toEqual([
      process.argv[1],
      '_notify',
      '--room',
      room,
      '--agent',
      'alice',
      '--since',
      ev.sha.slice(0, 7),
    ]);
    expect(spawn?.options).toEqual({ detached: true, stdio: 'ignore' });

    const meta = await loadMeta(room);
    const record = meta.watchers.find((entry) => entry.pid === observed.spawnPid);
    expect(record).toMatchObject({ pid: observed.spawnPid, agent: 'alice', kind: 'park' });
  });

  it('sends one notification per parked agent and honors the 10 s stamp', async () => {
    const room = await makeRoom(['bob']);
    await setParked(room, {
      agent: 'alice',
      since: 'a'.repeat(40),
      at: nowIso(),
      clipboard: false,
    });
    const ev = await emit(room, {
      from: 'bob',
      to: 'alice',
      type: 'request',
      reply: true,
      body: 'work is done',
    });

    expect(await notifyParked(room, [ev])).toEqual(['alice']);
    expect(observed.files).toHaveLength(1);
    expect(observed.files[0]?.args.join(' ')).toContain('Moot');
    expect(observed.files[0]?.args.join(' ')).toContain('work is done');

    expect(await notifyParked(room, [ev])).toEqual([]);
    expect(observed.files).toHaveLength(1);

    const stamp = path.join(roomDir(room), 'notify', 'alice');
    const old = new Date(Date.now() - 11_000);
    await utimes(stamp, old, old);
    expect(await notifyParked(room, [ev])).toEqual(['alice']);
    expect(observed.files).toHaveLength(2);
  });

  it('ignores events that do not wake the parked agent', async () => {
    const room = await makeRoom(['bob', 'carol']);
    await setParked(room, { agent: 'alice', since: null, at: nowIso(), clipboard: false });
    const privateMessage = await emit(room, {
      from: 'bob',
      to: 'carol',
      type: 'question',
      reply: true,
    });
    const ack = await emit(room, { from: 'bob', to: 'alice', type: 'ack', reply: false });

    expect(await notifyParked(room, [privateMessage, ack])).toEqual([]);
    expect(observed.files).toHaveLength(0);
  });

  it('copies the RESUME command when the parked entry asks for the clipboard', async () => {
    const room = await makeRoom(['bob']);
    await setParked(room, {
      agent: 'alice',
      since: 'b'.repeat(40),
      at: nowIso(),
      clipboard: true,
    });
    const ev = await emit(room, { from: 'bob', to: 'alice', type: 'question', reply: true });

    await notifyParked(room, [ev]);

    const copy = observed.files.find(
      (entry) => entry.file === 'pbcopy' || entry.file === 'wl-copy' || entry.file === 'xclip',
    );
    expect(copy?.child.text).toBe(
      `moot watch --room ${room} --agent alice --since ${'b'.repeat(7)} --timeout 3600`,
    );
  });
});

describe('runWatchdog', () => {
  it('notifies once on a stall and exits without an event wake', async () => {
    const room = await makeRoom(['bob']);
    await emit(room, {
      from: 'alice',
      to: 'bob',
      type: 'request',
      reply: true,
      eta: '1s',
      at: new Date(Date.now() - 60_000).toISOString(),
      body: 'stalled work',
    });
    await touchLease(room, 'bob');
    const old = new Date(Date.now() - 600_000);
    await utimes(leasePath(room, 'bob'), old, old);

    await runWatchdog({ room, agent: 'alice', since: null });

    const notifications = observed.files.filter(
      (entry) => entry.file === 'osascript' || entry.file === 'notify-send',
    );
    expect(notifications).toHaveLength(1);
    expect(notifications[0]?.args.join(' ')).toContain('stalled');
  });
});

describe('watch startup and park coordination', () => {
  it('returns ABORTED immediately when the room was already aborted', async () => {
    const room = await makeRoom(['bob']);
    await abortRoom(room, 'alice', 'stop now');

    const result = await watch({ room, agent: 'bob', since: null, timeoutSec: 1 });
    expect(result.reason).toBe('ABORTED');
    expect(result.status).toBe('SEALED');
  });

  it('returns KICKED without registering when called by a kicked member', async () => {
    const room = await makeRoom(['bob']);
    await kick(room, 'bob', 'alice', 'removed');

    const result = await watch({ room, agent: 'bob', since: null, timeoutSec: 1 });
    expect(result.reason).toBe('KICKED');
    expect((await loadMeta(room)).watchers).toEqual([]);
  });

  it('ignores a live kind=park watcher on regular watch and clears parked entry', async () => {
    const room = await makeRoom(['bob']);
    const identity = await procIdentity(process.ppid);
    expect(identity).not.toBeNull();
    await registerWatcher(room, {
      pid: process.ppid,
      agent: 'bob',
      kind: 'park',
      started_at: nowIso(),
      lstart: identity?.lstart ?? '',
    });
    await setParked(room, { agent: 'bob', since: null, at: nowIso(), clipboard: false });

    const result = await watch({ room, agent: 'bob', since: null, timeoutSec: 0, pollMs: 10 });
    expect(result.reason).toBe('TIMEOUT');
    const after = await loadMeta(room);
    expect(after.parked.some((entry) => entry.agent === 'bob')).toBe(false);
    expect(after.watchers.some((watcher) => watcher.kind === 'park')).toBe(true);
  });
});
