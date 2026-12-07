import { describe, expect, it, vi } from 'vitest';

const { execFileMock } = vi.hoisted(() => ({ execFileMock: vi.fn() }));

vi.mock('node:child_process', () => ({ execFile: execFileMock }));

import { procIdentity, selfLstart } from '../../src/core/proc';

type Callback = (error: unknown, stdout: string, stderr: string) => void;

/** `execFile` reports a spawn failure that is not a numeric exit code. */
function failWith(code: string): void {
  execFileMock.mockImplementation(
    (_file: string, _args: string[], _opts: unknown, callback: Callback) => {
      callback(Object.assign(new Error(`spawn ${code}`), { code }), '', '');
    },
  );
}

describe('procIdentity when ps cannot run', () => {
  it('resolves null on EPERM instead of rejecting', async () => {
    failWith('EPERM');
    await expect(procIdentity(4242)).resolves.toBeNull();
  });

  it('resolves null on ENOENT instead of rejecting', async () => {
    failWith('ENOENT');
    await expect(procIdentity(4242)).resolves.toBeNull();
  });

  it('resolves null when ps exits non-zero', async () => {
    execFileMock.mockImplementation(
      (_file: string, _args: string[], _opts: unknown, callback: Callback) => {
        callback(Object.assign(new Error('ps exited 1'), { code: 1 }), '', '');
      },
    );
    await expect(procIdentity(4242)).resolves.toBeNull();
  });

  it('resolves selfLstart to null when ps is unavailable', async () => {
    failWith('ENOENT');
    await expect(selfLstart()).resolves.toBeNull();
  });

  it('resolves selfLstart to null on EPERM with a fresh module cache', async () => {
    failWith('EPERM');
    vi.resetModules();
    const fresh = await import('../../src/core/proc');
    await expect(fresh.selfLstart()).resolves.toBeNull();
  });
});
