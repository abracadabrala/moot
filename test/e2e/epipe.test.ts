import { spawn } from 'node:child_process';
import { closeSync, existsSync, openSync } from 'node:fs';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { cli, cliEntryPath, useTempHome } from '../helpers';

useTempHome();

interface ClosedResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stderr: string;
  elapsedMs: number;
}

/** Spawns the CLI and closes the read end of its stdout before it writes. */
function runWithClosedStdout(
  args: string[],
  opts: { timeoutMs?: number } = {},
): Promise<ClosedResult> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const proc = spawn(process.execPath, [cliEntryPath(), ...args], {
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    proc.stderr?.setEncoding('utf8');
    proc.stderr?.on('data', (chunk: string) => {
      stderr += chunk;
    });
    proc.stdout?.on('error', () => {});
    proc.stdout?.destroy();

    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      reject(new Error(`timed out with a closed stdout: ${args.join(' ')}`));
    }, opts.timeoutMs ?? 15_000);
    proc.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    proc.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stderr, elapsedMs: Date.now() - started });
    });
  });
}

function homeDir(): string {
  const home = process.env.MOOT_HOME;
  if (home === undefined || home === '') throw new Error('MOOT_HOME is not set');
  return home;
}

/** Spawns the CLI with fd 1 pointing at a caller-supplied file descriptor. */
function runWithStdoutFd(
  fd: number,
  args: string[],
  opts: { timeoutMs?: number } = {},
): Promise<ClosedResult> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const proc = spawn(process.execPath, [cliEntryPath(), ...args], {
      env: { ...process.env },
      stdio: ['ignore', fd, 'pipe'],
    });
    let stderr = '';
    proc.stderr?.setEncoding('utf8');
    proc.stderr?.on('data', (chunk: string) => {
      stderr += chunk;
    });

    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      reject(new Error(`timed out with a bad stdout: ${args.join(' ')}`));
    }, opts.timeoutMs ?? 15_000);
    proc.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    proc.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stderr, elapsedMs: Date.now() - started });
    });
  });
}

describe('a closed stdout reader', () => {
  it('prints no stack trace and exits 0 instead of failing with EPIPE', async () => {
    const result = await runWithClosedStdout(['help']);
    expect(result.signal).toBeNull();
    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
  });

  it('does not turn a command error into a non-zero exit', async () => {
    const result = await runWithClosedStdout(['inspect', '20260101-missing']);
    expect(result.signal).toBeNull();
    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
  });

  it('lets list finish its GC before exiting', async () => {
    const orphan = path.join(homeDir(), 'rooms', '20260101-orphan');
    await mkdir(orphan, { recursive: true });
    const old = new Date(Date.now() - 120_000);
    await utimes(orphan, old, old);

    const result = await runWithClosedStdout(['list']);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
    expect(existsSync(orphan)).toBe(false);
  });

  it('reports a real stdout write failure once and exits 1', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'moot-stdout-fail-'));
    const file = path.join(dir, 'out.txt');
    await writeFile(file, '');
    const readOnly = openSync(file, 'r');
    try {
      const result = await runWithStdoutFd(readOnly, ['status']);
      expect(result.signal).toBeNull();
      expect(result.code).toBe(1);
      expect(result.stderr).toBe('moot: cannot write to stdout: EBADF\n');
      expect(result.stderr).not.toContain(' at ');
    } finally {
      closeSync(readOnly);
      await rm(dir, { recursive: true, force: true });
    }
  });

  // Linux's pipe_write returns 0 for a zero-length write before it looks at
  // the reader count (fs/pipe.c, "Null write succeeds"), so the empty-write
  // probe never reports EPIPE there. macOS raises EPIPE, and only darwin can
  // exercise a blocked watch noticing a vanished reader this way.
  it.skipIf(process.platform !== 'darwin')(
    'stops a long watch as soon as the pipe breaks',
    async () => {
      const opened = await cli(
        [
          'open',
          '--name',
          'epipe-watch',
          '--topic',
          'epipe topic',
          '--spec',
          'epipe spec',
          '--agent',
          'alice',
        ],
        {},
        { timeoutMs: 10_000 },
      );
      expect(opened.code, opened.stdout).toBe(0);
      const room = /^ROOM (\S+) ACTIVE$/m.exec(opened.stdout)?.[1];
      if (room === undefined) throw new Error(`unexpected open output:\n${opened.stdout}`);

      const result = await runWithClosedStdout(
        ['watch', '--room', room, '--agent', 'alice', '--since', 'none', '--timeout', '60'],
        { timeoutMs: 15_000 },
      );
      expect(result.signal).toBeNull();
      expect(result.code).toBe(0);
      expect(result.stderr).toBe('');
      // The 60 s timeout must not be the reason it exits.
      expect(result.elapsedMs).toBeLessThan(5000);
    },
  );
});
