import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MootError } from '../../src/core/errors';
import { withLock, withRegistryLock, withRoomLock } from '../../src/core/lock';
import { registryLockPath, roomLockPath, roomsDir } from '../../src/core/paths';
import { procIdentity } from '../../src/core/proc';
import { sleep, useTempHome } from '../helpers';

useTempHome();

let dir: string;

beforeAll(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'moot-lock-'));
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function exists(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

async function errorOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
    return null;
  } catch (err) {
    return err;
  }
}

/** A pid that belonged to a process which has already exited. */
function exitedPid(): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code === 0 && child.pid !== undefined) resolve(child.pid);
      else reject(new Error(`child exited with ${String(code)}`));
    });
  });
}

interface OwnerRecord {
  pid: number;
  at: string;
  lstart: string | null;
  token: string;
}

async function writeOwner(lock: string, owner: OwnerRecord): Promise<void> {
  await mkdir(lock, { recursive: true });
  await writeFile(path.join(lock, 'owner.json'), `${JSON.stringify(owner)}\n`);
}

async function selfIdentity(): Promise<string> {
  const identity = await procIdentity(process.pid);
  if (identity === null) throw new Error('cannot read this process identity');
  return identity.lstart;
}

describe('withLock', () => {
  it('grants the lock to one holder at a time', async () => {
    const lock = path.join(dir, 'mutual.lock');
    let active = 0;
    let peak = 0;
    const held: string[] = [];

    const task = (name: string): Promise<void> =>
      withLock(lock, async () => {
        active += 1;
        peak = Math.max(peak, active);
        held.push(name);
        await sleep(20);
        active -= 1;
      });

    await Promise.all([task('a'), task('b'), task('c')]);

    expect(peak).toBe(1);
    expect(held.sort()).toEqual(['a', 'b', 'c']);
    expect(await exists(lock)).toBe(false);
  });

  it('records the owner and releases the directory for the next holder', async () => {
    const lock = path.join(dir, 'release.lock');
    const owners: OwnerRecord[] = [];

    await withLock(lock, async () => {
      expect(await exists(lock)).toBe(true);
      owners.push(JSON.parse(await readFile(path.join(lock, 'owner.json'), 'utf8')) as OwnerRecord);
    });

    const owner = owners[0];
    if (owner === undefined) throw new Error('the lock did not record an owner');
    expect(owner.pid).toBe(process.pid);
    expect(typeof owner.at).toBe('string');
    expect(owner.token.length).toBeGreaterThan(0);
    expect(await exists(lock)).toBe(false);

    let second = false;
    await withLock(lock, async () => {
      second = true;
    });
    expect(second).toBe(true);
  });

  it('does not throw when the lock directory is gone at release time', async () => {
    const lock = path.join(dir, 'vanished.lock');
    await withLock(lock, async () => {
      await rm(lock, { recursive: true, force: true });
    });
    expect(await exists(lock)).toBe(false);
  });

  it('reclaims a stale lock whose owner pid is dead', async () => {
    const lock = path.join(dir, 'stale.lock');
    const pid = await exitedPid();
    await writeOwner(lock, {
      pid,
      at: new Date().toISOString(),
      lstart: null,
      token: 'dead-owner',
    });

    let ran = false;
    await withLock(lock, async () => {
      ran = true;
    });

    expect(ran).toBe(true);
    expect(await exists(lock)).toBe(false);
  });

  it('never steals a lock from a live holder, however old its recorded time', async () => {
    const lock = path.join(dir, 'live.lock');
    let entered = false;

    await withLock(lock, async () => {
      const owner = JSON.parse(
        await readFile(path.join(lock, 'owner.json'), 'utf8'),
      ) as OwnerRecord;
      const ancient = new Date(Date.now() - 86_400_000).toISOString();
      await writeFile(
        path.join(lock, 'owner.json'),
        `${JSON.stringify({ ...owner, at: ancient })}\n`,
      );

      const err = await errorOf(
        withLock(
          lock,
          async () => {
            entered = true;
          },
          { timeoutMs: 250 },
        ),
      );

      expect(err).toBeInstanceOf(MootError);
      expect((err as MootError).code).toBe('LOCK_TIMEOUT');
      expect(entered).toBe(false);
      // The contender saw a live owner and left the holder's record untouched.
      expect(JSON.parse(await readFile(path.join(lock, 'owner.json'), 'utf8'))).toMatchObject({
        token: owner.token,
        at: ancient,
      });
    });

    expect(await exists(lock)).toBe(false);
  });

  it('does not steal a young live-owner lock, even when the recorded lstart differs', async () => {
    const lock = path.join(dir, 'young-live.lock');
    await writeOwner(lock, {
      pid: process.pid,
      at: new Date().toISOString(),
      // A ps comparison would see this mismatch; the 60 s trust window skips it.
      lstart: 'Thu Jan  1 00:00:00 1970',
      token: 'young-owner',
    });

    let entered = false;
    const err = await errorOf(
      withLock(
        lock,
        async () => {
          entered = true;
        },
        { timeoutMs: 250 },
      ),
    );

    expect(err).toBeInstanceOf(MootError);
    expect((err as MootError).code).toBe('LOCK_TIMEOUT');
    expect(entered).toBe(false);
    // The contender trusted the live owner and left its record untouched.
    expect(JSON.parse(await readFile(path.join(lock, 'owner.json'), 'utf8'))).toMatchObject({
      token: 'young-owner',
    });
    await rm(lock, { recursive: true, force: true });
  });

  it('reclaims an old lock whose live pid has a mismatched recorded lstart', async () => {
    const lock = path.join(dir, 'old-recycled.lock');
    await writeOwner(lock, {
      pid: process.pid,
      at: new Date(Date.now() - 2 * 60_000).toISOString(),
      // A different lstart proves the pid now belongs to another process.
      lstart: 'Thu Jan  1 00:00:00 1970',
      token: 'previous-process',
    });

    let ran = false;
    await withLock(
      lock,
      async () => {
        ran = true;
      },
      { timeoutMs: 3000 },
    );

    expect(ran).toBe(true);
    expect(await exists(lock)).toBe(false);
  });

  it('reclaims a lock whose live pid was recycled: the recorded lstart differs from ps', async () => {
    const lock = path.join(dir, 'recycled.lock');
    await writeOwner(lock, {
      pid: process.pid,
      // A different lstart proves the pid now belongs to another process.
      lstart: 'Thu Jan  1 00:00:00 1970',
      // An unparseable `at` falls back to the ps comparison.
      at: 'not-a-timestamp',
      token: 'previous-process',
    });

    let ran = false;
    await withLock(
      lock,
      async () => {
        ran = true;
      },
      { timeoutMs: 3000 },
    );

    expect(ran).toBe(true);
    expect(await exists(lock)).toBe(false);
  });

  it('reclaims an ownerless directory older than five seconds', async () => {
    const lock = path.join(dir, 'ownerless-old.lock');
    await mkdir(lock);
    const old = new Date(Date.now() - 6000);
    await utimes(lock, old, old);

    let ran = false;
    await withLock(
      lock,
      async () => {
        ran = true;
      },
      { timeoutMs: 3000 },
    );

    expect(ran).toBe(true);
    expect(await exists(lock)).toBe(false);
  });

  it('keeps an ownerless directory that is younger than the grace period', async () => {
    const lock = path.join(dir, 'ownerless.lock');
    await withLock(lock, async () => {
      await rm(path.join(lock, 'owner.json'), { force: true });
      const err = await errorOf(withLock(lock, async () => {}, { timeoutMs: 150 }));
      expect(err).toBeInstanceOf(MootError);
      expect((err as MootError).code).toBe('LOCK_TIMEOUT');
    });
  });

  it('lets exactly one of two contenders steal a dead owner lock, without losing exclusion', async () => {
    const lock = path.join(dir, 'race.lock');
    const pid = await exitedPid();
    await writeOwner(lock, {
      pid,
      at: new Date().toISOString(),
      lstart: null,
      token: 'dead-owner',
    });

    let active = 0;
    let peak = 0;
    const entered: string[] = [];
    const task = (name: string): Promise<void> =>
      withLock(
        lock,
        async () => {
          active += 1;
          peak = Math.max(peak, active);
          entered.push(name);
          await sleep(40);
          active -= 1;
        },
        { timeoutMs: 5000 },
      );

    await Promise.all([task('a'), task('b')]);

    expect(peak).toBe(1);
    expect(entered.sort()).toEqual(['a', 'b']);
    expect(await exists(lock)).toBe(false);
  });

  it('does not release a lock whose owner.json carries another token', async () => {
    const lock = path.join(dir, 'foreign.lock');
    await withLock(lock, async () => {
      await writeFile(
        path.join(lock, 'owner.json'),
        `${JSON.stringify({
          pid: process.pid,
          at: new Date().toISOString(),
          lstart: await selfIdentity(),
          token: 'foreign-token',
        })}\n`,
      );
    });

    expect(await exists(lock)).toBe(true);
    expect(JSON.parse(await readFile(path.join(lock, 'owner.json'), 'utf8'))).toMatchObject({
      token: 'foreign-token',
    });
    await rm(lock, { recursive: true, force: true });
  });

  it('raises LOCK_TIMEOUT instead of waiting forever', async () => {
    const lock = path.join(dir, 'timeout.lock');
    await withLock(lock, async () => {
      let entered = false;
      const started = Date.now();
      const err = await errorOf(
        withLock(
          lock,
          async () => {
            entered = true;
          },
          { timeoutMs: 120 },
        ),
      );

      expect(err).toBeInstanceOf(MootError);
      expect((err as MootError).code).toBe('LOCK_TIMEOUT');
      expect(entered).toBe(false);
      expect(Date.now() - started).toBeLessThan(5000);
    });
  });
});

describe('room and registry locks', () => {
  it('takes the room lock inside the room directory', async () => {
    const roomId = '20261206-lock-test';
    await mkdir(path.join(roomsDir(), roomId), { recursive: true });

    let locked = false;
    await withRoomLock(roomId, async () => {
      locked = await exists(roomLockPath(roomId));
    });

    expect(locked).toBe(true);
    expect(await exists(roomLockPath(roomId))).toBe(false);
  });

  it('takes the registry lock under MOOT_HOME', async () => {
    let locked = false;
    await withRegistryLock(async () => {
      locked = await exists(registryLockPath());
    });

    expect(locked).toBe(true);
    expect(await exists(registryLockPath())).toBe(false);
  });

  it('rejects a room id that would leave the rooms directory', async () => {
    const err = await errorOf(withRoomLock('../escape', async () => {}));
    expect(err).toBeInstanceOf(MootError);
    expect((err as MootError).code).toBe('BAD_ROOM_ID');
  });

  it('rejects a room id that does not have the room shape', async () => {
    for (const bad of ['not-a-room', '20261206-Auth', '']) {
      const err = await errorOf(withRoomLock(bad, async () => {}));
      expect(err, bad).toBeInstanceOf(MootError);
      expect((err as MootError).code, bad).toBe('BAD_ROOM_ID');
    }
  });

  it('answers ROOM_NOT_FOUND when the room directory is absent', async () => {
    const err = await errorOf(withRoomLock('20261206-gone', async () => {}));
    expect(err).toBeInstanceOf(MootError);
    expect((err as MootError).code).toBe('ROOM_NOT_FOUND');
  });

  it('throws ROOM_NOT_FOUND without creating missing parent when createParent is false', async () => {
    const missingParent = `${roomsDir()}/20261206-missing-parent`;
    const lock = `${missingParent}/lock`;
    const err = await errorOf(withLock(lock, async () => {}, { createParent: false }));
    expect(err).toBeInstanceOf(MootError);
    expect((err as MootError).code).toBe('ROOM_NOT_FOUND');
    expect(await exists(missingParent)).toBe(false);
  });

  it('respects a live steal guard and atomically reclaims a stale steal guard', async () => {
    const lock = roomLockPath('20261206-steal-guard');
    await mkdir(lock, { recursive: true });
    const oldAt = new Date(Date.now() - 120_000);
    await writeFile(
      `${lock}/owner.json`,
      `${JSON.stringify({ pid: await exitedPid(), at: oldAt.toISOString(), lstart: null, token: 'old-owner' })}\n`,
    );

    const guard = `${lock}.steal`;
    await writeFile(
      guard,
      `${JSON.stringify({ pid: process.pid, lstart: null, token: 'live-guard' })}\n`,
    );
    const blocked = await errorOf(withLock(lock, async () => {}, { timeoutMs: 80 }));
    expect(blocked).toBeInstanceOf(MootError);
    expect((blocked as MootError).code).toBe('LOCK_TIMEOUT');

    await writeFile(
      guard,
      `${JSON.stringify({ pid: await exitedPid(), lstart: null, token: 'stale-guard' })}\n`,
    );
    let entered = false;
    await withLock(lock, async () => {
      entered = true;
    });
    expect(entered).toBe(true);
    expect(await exists(guard)).toBe(false);
  });
});
