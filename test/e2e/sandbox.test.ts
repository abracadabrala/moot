import { type ChildProcess, spawn } from 'node:child_process';
import { accessSync, constants, existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { procIdentity } from '../../src/core/proc';
import { cli, useTempHome, waitFor } from '../helpers';

const TIMING = { MOOT_PURGE_GRACE_MS: '100' } as const;

useTempHome();

const temps: string[] = [];
const children: ChildProcess[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  for (const dir of temps.splice(0)) await rm(dir, { recursive: true, force: true });
});

function homeDir(): string {
  const home = process.env.MOOT_HOME;
  if (home === undefined || home === '') throw new Error('MOOT_HOME is not set');
  return home;
}

function findGit(): string {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (dir === '') continue;
    const candidate = path.join(dir, 'git');
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // try the next PATH entry
    }
  }
  throw new Error('git is not on PATH');
}

/** A PATH that finds git but no ps, the shape codex workspace-write produces. */
async function gitOnlyPath(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'moot-git-only-'));
  temps.push(dir);
  await symlink(findGit(), path.join(dir, 'git'));
  return dir;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

interface MetaShape {
  members: Record<string, unknown>;
  watchers: { pid: number; agent: string; kind: string; started_at: string; lstart: string }[];
}

describe('a sandbox without ps', () => {
  it('degrades: join, status and inspect work and the seal path kills nothing', async () => {
    const opened = await cli(
      [
        'open',
        '--name',
        'sandbox',
        '--topic',
        'sandbox topic',
        '--spec',
        'spec',
        '--agent',
        'alice',
      ],
      TIMING,
    );
    expect(opened.code, opened.stdout).toBe(0);
    const room = /^ROOM (\S+) ACTIVE$/m.exec(opened.stdout)?.[1];
    if (room === undefined) throw new Error(`unexpected open output:\n${opened.stdout}`);

    // A live process that looks exactly like a room watcher to the purge.
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)', 'moot', room], {
      stdio: 'ignore',
    });
    children.push(child);
    const pid = child.pid;
    if (pid === undefined) throw new Error('the dummy watcher has no pid');
    await waitFor(async () => (await procIdentity(pid)) !== null, {
      timeoutMs: 5000,
      what: 'the dummy watcher identity',
    });
    const identity = await procIdentity(pid);
    if (identity === null) throw new Error('cannot read the dummy watcher identity');

    const metaFile = path.join(homeDir(), 'rooms', room, 'meta.json');
    const meta = JSON.parse(await readFile(metaFile, 'utf8')) as MetaShape;
    // An observer keeps the room free of verifiers, so one ACK_STOP seals it.
    meta.members.bob = {
      role: 'observer',
      observer: true,
      kicked: false,
      joined_at: new Date().toISOString(),
    };
    meta.watchers = [
      ...meta.watchers.filter((watcher) => watcher.pid !== pid),
      {
        pid,
        agent: 'bob',
        kind: 'watch',
        started_at: new Date().toISOString(),
        lstart: identity.lstart,
      },
    ];
    await writeFile(metaFile, `${JSON.stringify(meta)}\n`);

    const env = { ...TIMING, PATH: await gitOnlyPath() };
    const moot = (args: string[]) => cli(args, env, { timeoutMs: 20_000 });

    const joined = await moot(['join', '--room', room, '--agent', 'alice']);
    expect(joined.code, joined.stdout).toBe(0);
    // Unknown identity counts as live, so bob is active rather than gone.
    expect(joined.stdout).toMatch(/bob\([^)]*active\)/);

    const status = await moot(['status']);
    expect(status.code, status.stdout).toBe(0);
    expect(status.stdout).toMatch(
      new RegExp(
        `^ROOM ${room} ACTIVE members=2 live=1 last=\\S+ dormant=no updated=\\S+ topic="sandbox topic"$`,
        'm',
      ),
    );

    const inspected = await moot(['inspect', room]);
    expect(inspected.code, inspected.stdout).toBe(0);
    expect(inspected.stdout).toMatch(/^ROOM \S+ ACTIVE$/m);
    expect(inspected.stdout).toMatch(/^bob\([^)]*active\)$/m);

    const proposed = await moot([
      'signal',
      '--room',
      room,
      '--agent',
      'alice',
      '--type',
      'PROPOSE_DONE',
      '--summary',
      'done',
      '--solo',
    ]);
    expect(proposed.code, proposed.stdout).toBe(0);
    expect(proposed.stdout).toMatch(/status=CLOSING/);

    const sealed = await moot(['signal', '--room', room, '--agent', 'alice', '--type', 'ACK_STOP']);
    expect(sealed.code, sealed.stdout).toBe(0);
    expect(sealed.stdout).toMatch(/^SEALED room=\S+ purged=true /m);
    expect(existsSync(path.join(homeDir(), 'rooms', room))).toBe(false);

    // The unknown identity never authorized a SIGTERM.
    expect(isAlive(pid)).toBe(true);
  });
});
