import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { run as signalCommand } from '../../src/commands/signal';
import { MootError } from '../../src/core/errors';
import { Git } from '../../src/core/git';
import { roomGitDir } from '../../src/core/paths';
import { readRegistry, registryAdd } from '../../src/core/registry';
import { addMember, createRoom, loadMeta, roomExists, saveMeta } from '../../src/core/room';
import {
  abortRoom,
  deriveState,
  kick,
  requiredAcks,
  requiredVerifiers,
  type SignalInput,
  signal,
} from '../../src/core/state';
import { REFS, readEvents } from '../../src/core/stream';
import { formatCommit } from '../../src/core/trailers';
import type { Io, RoomMeta, RoomState } from '../../src/types';
import { useTempHome } from '../helpers';

const exec = promisify(execFile);
const workspaceDirs: string[] = [];
let serial = 0;

useTempHome();

afterEach(async () => {
  for (const dir of workspaceDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

function collector(): { io: Io; lines: string[] } {
  const lines: string[] = [];
  const io: Io = {
    out(line: string): void {
      lines.push(line);
    },
  };
  return { io, lines };
}

async function makeRoom(
  over: {
    members?: [string, string, boolean][];
    workspace?: string | null;
    archive?: boolean;
    topic?: string;
  } = {},
): Promise<RoomMeta> {
  serial += 1;
  const meta = await createRoom({
    name: `Room ${serial}`,
    topic: over.topic ?? 'auth refactor',
    spec: 'the spec',
    workspace: over.workspace ?? null,
    agent: 'alice',
    role: 'architect',
    observer: false,
    archive: over.archive ?? false,
  });
  for (const [agent, role, observer] of over.members ?? []) addMember(meta, agent, role, observer);
  await saveMeta(meta);
  return meta;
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

async function addMain(git: Git, message = 'init'): Promise<string> {
  const tree = await git.emptyTree();
  const parent = await git.revParse(REFS.main);
  const sha = await git.commitTree({
    tree,
    parents: parent === null ? [] : [parent],
    message,
    author: 'alice',
  });
  await git.updateRef(REFS.main, sha, parent);
  return sha;
}

async function errorCode(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof MootError) return err.code;
    throw err;
  }
  return 'NO_ERROR';
}

async function errorMessage(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof MootError) return err.message;
    throw err;
  }
  return 'NO_ERROR';
}

async function roomGit(meta: RoomMeta): Promise<Git> {
  return new Git(roomGitDir(meta.id));
}

async function stateOf(meta: RoomMeta): Promise<RoomState> {
  return deriveState(await roomGit(meta), await loadMeta(meta.id));
}

async function businessRepo(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'moot-ws-'));
  workspaceDirs.push(dir);
  await exec('git', ['-C', dir, 'init', '-b', 'main']);
  await exec('git', [
    '-C',
    dir,
    '-c',
    'user.name=test',
    '-c',
    'user.email=test@local',
    'commit',
    '--allow-empty',
    '-m',
    'init',
  ]);
  return dir;
}

async function wsHead(dir: string): Promise<string> {
  const { stdout } = await exec('git', ['-C', dir, 'rev-parse', 'HEAD']);
  return stdout.trim();
}

async function wsMove(dir: string): Promise<void> {
  await exec('git', [
    '-C',
    dir,
    '-c',
    'user.name=test',
    '-c',
    'user.email=test@local',
    'commit',
    '--allow-empty',
    '-m',
    'moved',
  ]);
}

function twoMembers(): [string, string, boolean][] {
  return [['bob', 'worker', false]];
}

describe('state machine', () => {
  it('walks a room to SEALED through the signal command', async () => {
    const meta = await makeRoom({ members: twoMembers() });
    const git = await roomGit(meta);
    const main = await addMain(git);
    const sha = main.slice(0, 7);
    await register(meta);

    const out = collector();
    expect(
      await signalCommand(
        ['--room', meta.id, '--agent', 'alice', '--type', 'PROPOSE_DONE', '--summary', 'done'],
        out.io,
      ),
    ).toBe(0);
    const proposeCursor = (await readEvents(git, 'ALL')).at(-1)?.sha.slice(0, 7);
    expect(out.lines).toEqual([
      `SIGNAL PROPOSE_DONE round=1 room_sha=${sha} ws_sha=none status=VERIFYING cursor=${proposeCursor}`,
      'NEED_VERIFY bob',
      `NEXT: moot signal --room ${meta.id} --agent bob --type VERIFY_PASS --room-sha ${sha} --summary "<evidence>"`,
    ]);

    out.lines.length = 0;
    expect(
      await signalCommand(
        [
          '--room',
          meta.id,
          '--agent',
          'bob',
          '--type',
          'VERIFY_PASS',
          '--room-sha',
          sha,
          '--summary',
          'verified',
        ],
        out.io,
      ),
    ).toBe(0);
    const passCursor = (await readEvents(git, 'ALL')).at(-1)?.sha.slice(0, 7);
    expect(out.lines).toEqual([
      `SIGNAL VERIFY_PASS round=1 status=CLOSING cursor=${passCursor}`,
      'NEED_ACK alice bob',
      `NEXT: moot signal --room ${meta.id} --agent <you> --type ACK_STOP`,
    ]);

    out.lines.length = 0;
    await signalCommand(['--room', meta.id, '--agent', 'alice', '--type', 'ACK_STOP'], out.io);
    const ackCursor = (await readEvents(git, 'ALL')).at(-1)?.sha.slice(0, 7);
    expect(out.lines).toEqual([
      `SIGNAL ACK_STOP round=1 status=CLOSING cursor=${ackCursor}`,
      'NEED_ACK bob',
      `NEXT: moot signal --room ${meta.id} --agent <you> --type ACK_STOP`,
    ]);

    out.lines.length = 0;
    expect(
      await signalCommand(['--room', meta.id, '--agent', 'bob', '--type', 'ACK_STOP'], out.io),
    ).toBe(0);
    expect(out.lines[0]).toMatch(/^SIGNAL ACK_STOP round=1 status=SEALED cursor=[0-9a-f]{7}$/);
    expect(out.lines[1]).toBe(`SEALED room=${meta.id} purged=true watchers_reaped=0`);

    expect(await roomExists(meta.id)).toBe(false);
    expect((await readRegistry()).rooms).toEqual([]);
  });

  it('closes a solo room only when PROPOSE_DONE opts into solo', async () => {
    const meta = await makeRoom();
    const refused = await errorCode(
      signal({
        room: meta.id,
        agent: 'alice',
        type: 'PROPOSE_DONE',
        summary: 'done',
      }),
    );
    expect(refused).toBe('NO_VERIFIER');
    const hint = await errorMessage(
      signal({
        room: meta.id,
        agent: 'alice',
        type: 'PROPOSE_DONE',
        summary: 'done',
      }),
    );
    expect(hint).toContain(`only active member of ${meta.id}`);
    expect(hint).toContain('--solo');
    expect(hint).toContain('MCP: solo');
    expect((await stateOf(meta)).status).toBe('ACTIVE');
    expect(
      (await readEvents(await roomGit(meta), 'ALL')).filter(
        (event) => event.type === 'PROPOSE_DONE',
      ),
    ).toHaveLength(0);

    const result = await signal({
      room: meta.id,
      agent: 'alice',
      type: 'PROPOSE_DONE',
      summary: 'done',
      solo: true,
    });
    expect(result.status).toBe('CLOSING');
    expect(result.needVerify).toEqual([]);
    expect(result.needAck).toEqual(['alice']);
    expect(result.events.map((event) => event.type)).toEqual(['PROPOSE_DONE', 'CLOSING']);
    expect(result.events[1].from).toBe('engine');
    expect((await stateOf(meta)).status).toBe('CLOSING');
  });

  it('rejects solo for a signal other than PROPOSE_DONE', async () => {
    const meta = await makeRoom({ members: twoMembers() });
    expect(
      await errorCode(
        signal({
          room: meta.id,
          agent: 'alice',
          type: 'ACK_STOP',
          summary: '',
          solo: true,
        }),
      ),
    ).toBe('USAGE');
    expect(
      await errorMessage(
        signal({
          room: meta.id,
          agent: 'alice',
          type: 'ACK_STOP',
          summary: '',
          solo: true,
        }),
      ),
    ).toBe('--solo is only valid with PROPOSE_DONE (MCP: solo)');
  });

  it('refuses a proposal when the only other member is an observer', async () => {
    const meta = await makeRoom({ members: [['bob', 'observer', true]] });
    expect(
      await errorCode(
        signal({
          room: meta.id,
          agent: 'alice',
          type: 'PROPOSE_DONE',
          summary: 'done',
        }),
      ),
    ).toBe('NO_VERIFIER');
    const solo = await signal({
      room: meta.id,
      agent: 'alice',
      type: 'PROPOSE_DONE',
      summary: 'done',
      solo: true,
    });
    expect(solo.status).toBe('CLOSING');
    expect(solo.needAck).toEqual(['alice']);
  });

  it('refuses a proposal whose only partner was kicked', async () => {
    const meta = await makeRoom({ members: twoMembers() });
    await kick(meta.id, 'bob', 'human', 'no longer needed');
    expect(
      await errorCode(
        signal({
          room: meta.id,
          agent: 'alice',
          type: 'PROPOSE_DONE',
          summary: 'done',
        }),
      ),
    ).toBe('NO_VERIFIER');

    const result = await signal({
      room: meta.id,
      agent: 'alice',
      type: 'PROPOSE_DONE',
      summary: 'done',
      solo: true,
    });
    expect(result.status).toBe('CLOSING');
    expect(result.needAck).toEqual(['alice']);
  });

  it('forbids the proposer from verifying its own round', async () => {
    const meta = await makeRoom({ members: twoMembers() });
    await signal({ room: meta.id, agent: 'alice', type: 'PROPOSE_DONE', summary: 'done' });
    expect(
      await errorCode(
        signal({ room: meta.id, agent: 'alice', type: 'VERIFY_PASS', summary: 'looks good' }),
      ),
    ).toBe('SELF_VERIFY_FORBIDDEN');
  });

  it('rejects a room sha that does not prefix-match the proposal', async () => {
    const meta = await makeRoom({ members: twoMembers() });
    const git = await roomGit(meta);
    const main = await addMain(git);
    const sha = main.slice(0, 7);
    await signal({
      room: meta.id,
      agent: 'alice',
      type: 'PROPOSE_DONE',
      summary: 'done',
      roomSha: sha,
    });
    expect(
      await errorCode(
        signal({
          room: meta.id,
          agent: 'bob',
          type: 'VERIFY_PASS',
          roomSha: 'f'.repeat(7),
          summary: 'looks good',
        }),
      ),
    ).toBe('SNAPSHOT_MISMATCH');
  });

  it('rejects a proposed room sha that does not match main', async () => {
    const meta = await makeRoom({ members: twoMembers() });
    await addMain(await roomGit(meta));
    expect(
      await errorCode(
        signal({
          room: meta.id,
          agent: 'alice',
          type: 'PROPOSE_DONE',
          summary: 'done',
          roomSha: 'f'.repeat(7),
        }),
      ),
    ).toBe('SNAPSHOT_MISMATCH');
  });

  it('accepts --room-sha none exactly when main does not exist', async () => {
    const empty = await makeRoom({ members: twoMembers() });
    const accepted = await signal({
      room: empty.id,
      agent: 'alice',
      type: 'PROPOSE_DONE',
      summary: 'done',
      roomSha: 'none',
    });
    expect(accepted.status).toBe('VERIFYING');
    expect(accepted.roomSha).toBeNull();
    expect(accepted.events[0]?.room_sha).toBeNull();
    expect((await stateOf(empty)).verify?.room_sha).toBe('none');

    // The NEXT hint the engine prints for a room without files is followable.
    const verified = await signal({
      room: empty.id,
      agent: 'bob',
      type: 'VERIFY_PASS',
      roomSha: 'none',
      summary: 'verified',
    });
    expect(verified.status).toBe('CLOSING');

    const unrecorded = await makeRoom({ members: twoMembers() });
    const git = await roomGit(unrecorded);
    const real = await git.commitTree({
      tree: await git.emptyTree(),
      parents: [],
      message: 'a commit that is not main',
      author: 'alice',
    });
    expect(
      await errorCode(
        signal({
          room: unrecorded.id,
          agent: 'alice',
          type: 'PROPOSE_DONE',
          summary: 'done',
          roomSha: real.slice(0, 7),
        }),
      ),
    ).toBe('SNAPSHOT_MISMATCH');

    const populated = await makeRoom({ members: twoMembers() });
    await addMain(await roomGit(populated));
    expect(
      await errorCode(
        signal({
          room: populated.id,
          agent: 'alice',
          type: 'PROPOSE_DONE',
          summary: 'done',
          roomSha: 'none',
        }),
      ),
    ).toBe('SNAPSHOT_MISMATCH');
  });

  it('answers a repeated pass with ALREADY_SIGNALED and no new event', async () => {
    const meta = await makeRoom({
      members: [
        ['bob', 'worker', false],
        ['carol', 'worker', false],
      ],
    });
    const git = await roomGit(meta);
    const main = await addMain(git);
    const sha = main.slice(0, 7);
    await signal({
      room: meta.id,
      agent: 'alice',
      type: 'PROPOSE_DONE',
      summary: 'done',
      roomSha: sha,
    });
    const first = await signal({
      room: meta.id,
      agent: 'bob',
      type: 'VERIFY_PASS',
      roomSha: sha,
      summary: 'looks good',
    });
    expect(first.status).toBe('VERIFYING');
    const again = await signal({
      room: meta.id,
      agent: 'bob',
      type: 'VERIFY_PASS',
      roomSha: sha,
      summary: 'looks good',
    });
    expect(again.message).toBe('ALREADY_SIGNALED');
    expect(again.events).toEqual([]);
    expect(again.passes).toEqual(['bob']);
    expect((await stateOf(meta)).verify?.passes).toEqual(['bob']);
  });

  it('answers a repeated ack with ALREADY_SIGNALED', async () => {
    const meta = await makeRoom({ members: twoMembers() });
    const git = await roomGit(meta);
    const main = await addMain(git);
    const sha = main.slice(0, 7);
    await signal({
      room: meta.id,
      agent: 'alice',
      type: 'PROPOSE_DONE',
      summary: 'done',
      roomSha: sha,
    });
    await signal({
      room: meta.id,
      agent: 'bob',
      type: 'VERIFY_PASS',
      roomSha: sha,
      summary: 'looks good',
    });
    await signal({ room: meta.id, agent: 'alice', type: 'ACK_STOP', summary: '' });
    const again = await signal({ room: meta.id, agent: 'alice', type: 'ACK_STOP', summary: '' });
    expect(again.message).toBe('ALREADY_SIGNALED');
    expect(again.events).toEqual([]);
    expect(again.status).toBe('CLOSING');
  });

  it('returns to ACTIVE on VERIFY_REJECT and clears the passes', async () => {
    const meta = await makeRoom({
      members: [
        ['bob', 'worker', false],
        ['carol', 'worker', false],
      ],
    });
    const git = await roomGit(meta);
    const main = await addMain(git);
    const sha = main.slice(0, 7);
    await signal({
      room: meta.id,
      agent: 'alice',
      type: 'PROPOSE_DONE',
      summary: 'done',
      roomSha: sha,
    });
    await signal({
      room: meta.id,
      agent: 'bob',
      type: 'VERIFY_PASS',
      roomSha: sha,
      summary: 'looks good',
    });
    const rejected = await signal({
      room: meta.id,
      agent: 'carol',
      type: 'VERIFY_REJECT',
      summary: 'broken',
      issue: 'iss_01JEC9W0A1',
    });
    expect(rejected.status).toBe('ACTIVE');
    expect(rejected.events).toHaveLength(1);
    expect(rejected.events[0].type).toBe('VERIFY_REJECT');
    expect(rejected.events[0].to).toBe('alice');
    const state = await stateOf(meta);
    expect(state.status).toBe('ACTIVE');
    expect(state.verify).toBeNull();
    expect(state.acks).toEqual([]);
    expect(
      await errorCode(
        signal({
          room: meta.id,
          agent: 'bob',
          type: 'VERIFY_PASS',
          roomSha: sha,
          summary: 'again',
        }),
      ),
    ).toBe('WRONG_STATE');
  });

  it('rejects a second PROPOSE_DONE while VERIFYING', async () => {
    const meta = await makeRoom({ members: twoMembers() });
    await signal({ room: meta.id, agent: 'alice', type: 'PROPOSE_DONE', summary: 'one' });
    expect(
      await errorCode(
        signal({ room: meta.id, agent: 'alice', type: 'PROPOSE_DONE', summary: 'two' }),
      ),
    ).toBe('WRONG_STATE');
  });

  it('invalidates a round whose room main moved', async () => {
    const meta = await makeRoom({ members: twoMembers() });
    const git = await roomGit(meta);
    const main = await addMain(git);
    const sha = main.slice(0, 7);
    await signal({
      room: meta.id,
      agent: 'alice',
      type: 'PROPOSE_DONE',
      summary: 'done',
      roomSha: sha,
    });
    expect((await stateOf(meta)).status).toBe('VERIFYING');

    await addMain(git, 'drift');
    const drifted = await stateOf(meta);
    expect(drifted.status).toBe('ACTIVE');
    expect(drifted.verify).toBeNull();

    const result = await signal({
      room: meta.id,
      agent: 'bob',
      type: 'VERIFY_PASS',
      roomSha: sha,
      summary: 'looks good',
    });
    expect(result.status).toBe('ACTIVE');
    expect(result.events.map((event) => event.type)).toEqual(['ROUND_INVALIDATED']);
    expect(result.events[0].from).toBe('engine');
    expect(result.events[0].to).toBe('alice');
    expect(result.events[0].reply).toBe(true);
    expect((await stateOf(meta)).status).toBe('ACTIVE');
  });

  it('keeps observers and kicked members out of the denominators', async () => {
    const meta = await makeRoom({
      members: [
        ['bob', 'worker', true],
        ['carol', 'worker', false],
        ['dave', 'worker', false],
      ],
    });
    const raw = await loadMeta(meta.id);
    raw.members.carol.kicked = true;
    await saveMeta(raw);

    const proposed = await signal({
      room: meta.id,
      agent: 'alice',
      type: 'PROPOSE_DONE',
      summary: 'done',
    });
    expect(proposed.needVerify).toEqual(['dave']);
    expect(proposed.needAck).toEqual([]);

    const state = await stateOf(meta);
    expect(requiredVerifiers(raw, state)).toEqual(['dave']);
    expect(requiredAcks(raw)).toEqual(['alice', 'dave']);

    expect(
      await errorCode(signal({ room: meta.id, agent: 'bob', type: 'VERIFY_PASS', summary: 'x' })),
    ).toBe('OBSERVER_READONLY');
    expect(
      await errorCode(signal({ room: meta.id, agent: 'carol', type: 'VERIFY_PASS', summary: 'x' })),
    ).toBe('KICKED');
  });

  it('lets a kick complete a closing round and wakes the kicked agent', async () => {
    const meta = await makeRoom({
      members: [
        ['bob', 'worker', false],
        ['carol', 'worker', false],
      ],
    });
    const git = await roomGit(meta);
    const main = await addMain(git);
    const sha = main.slice(0, 7);
    await signal({
      room: meta.id,
      agent: 'alice',
      type: 'PROPOSE_DONE',
      summary: 'done',
      roomSha: sha,
    });
    await signal({
      room: meta.id,
      agent: 'bob',
      type: 'VERIFY_PASS',
      roomSha: sha,
      summary: 'ok',
    });
    await signal({
      room: meta.id,
      agent: 'carol',
      type: 'VERIFY_PASS',
      roomSha: sha,
      summary: 'ok',
    });
    await signal({ room: meta.id, agent: 'alice', type: 'ACK_STOP', summary: '' });
    await signal({ room: meta.id, agent: 'carol', type: 'ACK_STOP', summary: '' });

    const result = await kick(meta.id, 'bob', 'human', 'no longer needed');
    expect(result.status).toBe('SEALED');
    expect(result.events.map((event) => event.type)).toEqual(['MEMBER_KICK', 'SEALED']);
    const kicked = result.events[0];
    expect(kicked.to).toBe('bob');
    expect(kicked.reply).toBe(true);
    expect(kicked.from).toBe('human');
    expect((await stateOf(meta)).status).toBe('SEALED');
  });

  it('rejects engine-only signal types', async () => {
    const meta = await makeRoom();
    for (const type of ['CLOSING', 'SEALED', 'ABORT', 'ROUND_INVALIDATED']) {
      expect(
        await errorCode(
          signal({
            room: meta.id,
            agent: 'alice',
            type: type as SignalInput['type'],
            summary: 'x',
          }),
        ),
      ).toBe('UNKNOWN_SIGNAL');
    }
  });
});

describe('workspace honesty', () => {
  it('reads the sha itself and refuses another one with WS_SHA_MISMATCH', async () => {
    const workspace = await businessRepo();
    const head = await wsHead(workspace);
    const meta = await makeRoom({ members: twoMembers(), workspace });

    expect(
      await errorCode(
        signal({
          room: meta.id,
          agent: 'alice',
          type: 'PROPOSE_DONE',
          summary: 'done',
          wsSha: '0'.repeat(40),
        }),
      ),
    ).toBe('WS_SHA_MISMATCH');

    const result = await signal({
      room: meta.id,
      agent: 'alice',
      type: 'PROPOSE_DONE',
      summary: 'done',
    });
    expect(result.wsSha).toBe(head);
    expect(result.status).toBe('VERIFYING');
  });

  it('refuses a dirty workspace and records the --ws-dirty mark', async () => {
    const workspace = await businessRepo();
    const meta = await makeRoom({ members: twoMembers(), workspace });
    const git = await roomGit(meta);
    await writeFile(path.join(workspace, 'uncommitted.txt'), 'dirty\n');

    expect(
      await errorCode(
        signal({ room: meta.id, agent: 'alice', type: 'PROPOSE_DONE', summary: 'done' }),
      ),
    ).toBe('WS_DIRTY');
    expect(
      await errorMessage(
        signal({ room: meta.id, agent: 'alice', type: 'PROPOSE_DONE', summary: 'done' }),
      ),
    ).toBe('the workspace has uncommitted changes; commit them or pass --ws-dirty (MCP: ws_dirty)');

    const result = await signal({
      room: meta.id,
      agent: 'alice',
      type: 'PROPOSE_DONE',
      summary: 'done',
      wsDirty: true,
    });
    expect(result.wsDirty).toBe(true);
    expect(result.status).toBe('VERIFYING');

    expect(await git.catFile(REFS.control)).toContain('Moot-Workspace-Dirty: true');
    const streamSha = await git.revParse(REFS.stream);
    if (streamSha === null) throw new Error('no stream event was appended');
    expect(await git.catFile(streamSha)).toContain('Moot-Workspace-Dirty: true');

    const state = await stateOf(meta);
    expect(state.verify?.ws_dirty).toBe(true);
    expect((await readEvents(git, 'ALL')).at(-1)?.ws_dirty).toBe(true);

    const wsSha = (result.wsSha ?? '').slice(0, 7);
    expect(
      await errorMessage(
        signal({
          room: meta.id,
          agent: 'bob',
          type: 'VERIFY_PASS',
          roomSha: 'none',
          wsSha,
          summary: 'checked',
        }),
      ),
    ).toBe(
      'the proposal was made with --ws-dirty; pass --ws-dirty as well to confirm you verified an inexact snapshot (MCP: ws_dirty)',
    );
    expect((await stateOf(meta)).status).toBe('VERIFYING');

    const confirmed = await signal({
      room: meta.id,
      agent: 'bob',
      type: 'VERIFY_PASS',
      roomSha: 'none',
      wsSha,
      wsDirty: true,
      summary: 'checked the working tree',
    });
    expect(confirmed.wsDirty).toBe(true);
    expect(confirmed.status).toBe('CLOSING');
    const passCommit = confirmed.events[0]?.commit;
    expect(passCommit).toBeDefined();
    if (passCommit === undefined) throw new Error('no VERIFY_PASS event');
    expect(confirmed.events[0]?.ws_dirty).toBe(true);
    expect(await git.catFile(passCommit)).toContain('Moot-Workspace-Dirty: true');
  });

  it('refuses a pass when the tree becomes dirty after a clean proposal', async () => {
    const workspace = await businessRepo();
    const meta = await makeRoom({ members: twoMembers(), workspace });
    const git = await roomGit(meta);
    const main = await addMain(git);
    const sha = main.slice(0, 7);
    const proposed = await signal({
      room: meta.id,
      agent: 'alice',
      type: 'PROPOSE_DONE',
      summary: 'done',
      roomSha: sha,
    });
    expect(proposed.wsDirty).toBe(false);
    expect((await stateOf(meta)).verify?.ws_dirty).toBe(false);
    const controlBefore = await git.revParse(REFS.control);

    await writeFile(path.join(workspace, 'late.txt'), 'late\n');

    expect(
      await errorMessage(
        signal({
          room: meta.id,
          agent: 'bob',
          type: 'VERIFY_PASS',
          roomSha: sha,
          wsSha: (proposed.wsSha ?? '').slice(0, 7),
          wsDirty: true,
          summary: 'verified',
        }),
      ),
    ).toBe(
      'the workspace has uncommitted changes since the proposal; commit or stash them, or VERIFY_REJECT and ask for a new PROPOSE_DONE with --ws-dirty (MCP: ws_dirty)',
    );
    expect(await git.revParse(REFS.control)).toBe(controlBefore);
    const state = await stateOf(meta);
    expect(state.status).toBe('VERIFYING');
    expect(state.verify?.passes).toEqual([]);
  });

  it('folds a proposal without Moot-Workspace-Dirty to ws_dirty false', async () => {
    const meta = await makeRoom({ members: twoMembers() });
    const git = await roomGit(meta);
    const message = formatCommit('an older proposal', {
      'Moot-Id': 'ctl_oldproposal00000000000',
      'Moot-Type': 'PROPOSE_DONE',
      'Moot-From': 'alice',
      'Moot-To': 'all',
      'Moot-Round': '1',
      'Moot-Room-SHA': '',
      'Moot-Ws-SHA': '',
      'Moot-Ws-Branch': '',
      'Moot-Ws-Target': '',
      'Moot-Issue': '',
      'Moot-At': '2026-12-06T00:00:00.000Z',
      'Moot-Status-After': 'VERIFYING',
    });
    const commit = await git.commitTree({
      tree: await git.emptyTree(),
      parents: [],
      message,
      author: 'alice',
    });
    await git.updateRef(REFS.control, commit, null);

    const state = await stateOf(meta);
    expect(state.status).toBe('VERIFYING');
    expect(state.verify?.ws_dirty).toBe(false);
  });

  it('invalidates a round whose workspace HEAD moved after the proposal', async () => {
    const workspace = await businessRepo();
    const meta = await makeRoom({ members: twoMembers(), workspace });
    const git = await roomGit(meta);
    const main = await addMain(git);
    const sha = main.slice(0, 7);
    const proposed = await signal({
      room: meta.id,
      agent: 'alice',
      type: 'PROPOSE_DONE',
      summary: 'done',
      roomSha: sha,
    });
    expect(proposed.status).toBe('VERIFYING');

    await wsMove(workspace);

    const result = await signal({
      room: meta.id,
      agent: 'bob',
      type: 'VERIFY_PASS',
      roomSha: sha,
      wsSha: (proposed.wsSha ?? '').slice(0, 7),
      summary: 'verified',
    });
    expect(result.status).toBe('ACTIVE');
    expect(result.events.map((event) => event.type)).toEqual(['ROUND_INVALIDATED']);
    expect((await stateOf(meta)).status).toBe('ACTIVE');
  });

  it('rejects a ws sha that does not match the proposal with SNAPSHOT_MISMATCH', async () => {
    const workspace = await businessRepo();
    const meta = await makeRoom({ members: twoMembers(), workspace });
    const git = await roomGit(meta);
    const main = await addMain(git);
    const sha = main.slice(0, 7);
    await signal({
      room: meta.id,
      agent: 'alice',
      type: 'PROPOSE_DONE',
      summary: 'done',
      roomSha: sha,
    });
    expect(
      await errorCode(
        signal({
          room: meta.id,
          agent: 'bob',
          type: 'VERIFY_PASS',
          roomSha: sha,
          wsSha: 'f'.repeat(40),
          summary: 'verified',
        }),
      ),
    ).toBe('SNAPSHOT_MISMATCH');
  });
});

describe('abort', () => {
  it('seals the room with an ABORT and a SEALED event', async () => {
    const meta = await makeRoom({ members: twoMembers(), archive: false });
    await register(meta);
    const result = await abortRoom(meta.id, 'alice', 'the plan changed');
    expect(result.status).toBe('SEALED');
    expect(result.sealed).toBe(true);
    expect(result.events.map((event) => event.type)).toEqual(['ABORT', 'SEALED']);
  });

  it('refuses to abort a sealed room', async () => {
    const meta = await makeRoom();
    await abortRoom(meta.id, 'alice', 'stop');
    expect(await errorCode(abortRoom(meta.id, 'alice', 'stop'))).toBe('ROOM_SEALED');
  });
});

describe('signal after SEALED', () => {
  it('refuses every write with ROOM_SEALED', async () => {
    const meta = await makeRoom();
    await abortRoom(meta.id, 'alice', 'stop');
    expect(
      await errorCode(
        signal({ room: meta.id, agent: 'alice', type: 'PROPOSE_DONE', summary: 'x' }),
      ),
    ).toBe('ROOM_SEALED');
    expect(
      await errorCode(signal({ room: meta.id, agent: 'alice', type: 'ACK_STOP', summary: '' })),
    ).toBe('ROOM_SEALED');
  });
});

describe('drifted round and kick edge cases', () => {
  it('invalidates a drifted round when kick removes a verifier', async () => {
    const ws = await businessRepo();
    const meta = await makeRoom({
      workspace: ws,
      members: [
        ['bob', 'worker', false],
        ['carol', 'reviewer', false],
      ],
    });
    const git = await roomGit(meta);
    await addMain(git);
    await register(meta);

    await signal({ room: meta.id, agent: 'alice', type: 'PROPOSE_DONE', summary: 'round 1' });
    await wsMove(ws);

    const result = await kick(meta.id, 'bob', 'alice', 'remove bob');
    expect(result.status).toBe('ACTIVE');
    expect(result.events.some((ev) => ev.type === 'ROUND_INVALIDATED')).toBe(true);
    expect(result.events.some((ev) => ev.type === 'MEMBER_KICK')).toBe(true);
    expect((await stateOf(meta)).status).toBe('ACTIVE');
  });

  it('invalidates instead of closing unverified when kicking the sole remaining verifier with zero passes', async () => {
    const meta = await makeRoom({ members: twoMembers() });
    const git = await roomGit(meta);
    await addMain(git);
    await register(meta);

    await signal({ room: meta.id, agent: 'alice', type: 'PROPOSE_DONE', summary: 'round 1' });
    const result = await kick(meta.id, 'bob', 'alice', 'bob left');
    expect(result.status).toBe('ACTIVE');
    expect(result.passes).toEqual([]);
    expect(result.events.some((ev) => ev.type === 'ROUND_INVALIDATED')).toBe(true);
    expect(result.events.some((ev) => ev.type === 'CLOSING')).toBe(false);
    expect((await stateOf(meta)).status).toBe('ACTIVE');
  });

  it('invalidates a drifted round atomically on PROPOSE_DONE and VERIFY_REJECT', async () => {
    const ws1 = await businessRepo();
    const meta1 = await makeRoom({ workspace: ws1, members: twoMembers() });
    await addMain(await roomGit(meta1));
    await register(meta1);

    await signal({ room: meta1.id, agent: 'alice', type: 'PROPOSE_DONE', summary: 'round 1' });
    await wsMove(ws1);

    const proposed = await signal({
      room: meta1.id,
      agent: 'alice',
      type: 'PROPOSE_DONE',
      summary: 'round 2',
    });
    expect(proposed.status).toBe('VERIFYING');
    expect(proposed.round).toBe(2);
    expect(proposed.events.map((ev) => ev.type)).toEqual(['ROUND_INVALIDATED', 'PROPOSE_DONE']);

    const ws2 = await businessRepo();
    const meta2 = await makeRoom({ workspace: ws2, members: twoMembers() });
    await addMain(await roomGit(meta2));
    await register(meta2);

    await signal({ room: meta2.id, agent: 'alice', type: 'PROPOSE_DONE', summary: 'round 1' });
    await wsMove(ws2);

    expect(
      await errorCode(
        signal({
          room: meta2.id,
          agent: 'bob',
          type: 'VERIFY_REJECT',
          summary: 'stale workspace',
        }),
      ),
    ).toBe('WRONG_STATE');
    const after = await stateOf(meta2);
    expect(after.status).toBe('ACTIVE');
    expect(after.verify).toBeNull();
  });
});
