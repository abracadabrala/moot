import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach } from 'vitest';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cliEntry = path.join(repoRoot, 'dist', 'moot.js');

let fallbackHome: string | undefined;

export function repoRootDir(): string {
  return repoRoot;
}

export function cliEntryPath(): string {
  return cliEntry;
}

/** A fresh MOOT_HOME; the caller removes it with `removeHome`. */
export async function newTempHome(): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), 'moot-home-'));
}

export async function removeHome(home: string): Promise<void> {
  await rm(home, { recursive: true, force: true });
}

/**
 * Vitest hook: every test in the current file or describe block gets its own
 * MOOT_HOME, exported through `process.env.MOOT_HOME` so spawned CLIs inherit it.
 */
export function useTempHome(): void {
  beforeEach(async () => {
    process.env.MOOT_HOME = await newTempHome();
  });
  afterEach(async () => {
    const home = process.env.MOOT_HOME;
    delete process.env.MOOT_HOME;
    if (home !== undefined) await removeHome(home);
  });
}

/** A test can never reach the real `~/.moot`: an unset MOOT_HOME gets a temp dir. */
function withHome(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (env.MOOT_HOME === undefined || env.MOOT_HOME === '') {
    if (fallbackHome === undefined) {
      fallbackHome = mkdtempSync(path.join(os.tmpdir(), 'moot-home-'));
      process.on('exit', () => {
        if (fallbackHome !== undefined) rmSync(fallbackHome, { recursive: true, force: true });
      });
    }
    env.MOOT_HOME = fallbackHome;
  }
  return env;
}

function childEnv(overrides: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return withHome(env);
}

export interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface CliOptions {
  /** Written to stdin and closed; omit for an immediately closed stdin. */
  input?: string;
  cwd?: string;
  /** Kills the child with SIGKILL after this long. */
  timeoutMs?: number;
}

export interface CliProcess {
  proc: ChildProcess;
  /** Everything the child has written so far. */
  stdout: string;
  stderr: string;
  exited: Promise<CliResult>;
  sendInput(text: string): void;
  kill(signal?: NodeJS.Signals): void;
}

function attach(proc: ChildProcess, opts: CliOptions, closeStdin: boolean): CliProcess {
  const handle: CliProcess = {
    proc,
    stdout: '',
    stderr: '',
    exited: new Promise<CliResult>((resolve, reject) => {
      proc.stdout?.setEncoding('utf8');
      proc.stderr?.setEncoding('utf8');
      proc.stdout?.on('data', (chunk: string) => {
        handle.stdout += chunk;
      });
      proc.stderr?.on('data', (chunk: string) => {
        handle.stderr += chunk;
      });
      proc.on('error', reject);
      proc.on('close', (code) => {
        clearTimeout(timer);
        resolve({ code, stdout: handle.stdout, stderr: handle.stderr });
      });
    }),
    sendInput(text: string): void {
      proc.stdin?.write(text);
    },
    kill(signal: NodeJS.Signals = 'SIGTERM'): void {
      proc.kill(signal);
    },
  };

  const timer =
    opts.timeoutMs === undefined
      ? undefined
      : setTimeout(() => {
          proc.kill('SIGKILL');
        }, opts.timeoutMs);

  if (opts.input !== undefined) proc.stdin?.end(opts.input);
  else if (closeStdin) proc.stdin?.end();

  return handle;
}

/** Runs the built CLI to completion: `process.execPath dist/moot.js <args>`. */
export async function cli(
  args: string[],
  env: Record<string, string | undefined> = {},
  opts: CliOptions = {},
): Promise<CliResult> {
  const proc = spawn(process.execPath, [cliEntry, ...args], {
    env: childEnv(env),
    cwd: opts.cwd ?? repoRoot,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return attach(proc, opts, true).exited;
}

/** Same as `cli`, but returns immediately and leaves stdin open for `sendInput`. */
export function startCli(
  args: string[],
  env: Record<string, string | undefined> = {},
  opts: CliOptions = {},
): CliProcess {
  const proc = spawn(process.execPath, [cliEntry, ...args], {
    env: childEnv(env),
    cwd: opts.cwd ?? repoRoot,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return attach(proc, opts, false);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  opts: { timeoutMs?: number; intervalMs?: number; what?: string } = {},
): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? 10000;
  const intervalMs = opts.intervalMs ?? 50;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() >= deadline) {
      throw new Error(`waitFor timed out after ${timeoutMs}ms${opts.what ? `: ${opts.what}` : ''}`);
    }
    await sleep(intervalMs);
  }
}
