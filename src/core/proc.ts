import { execFile } from 'node:child_process';

/** `lstart` is five whitespace-separated fields; the command line is the rest. */
const PS_LINE_RE = /^\s*(\S+\s+\S+\s+\S+\s+\S+\s+\S+)(?:\s+(.*))?$/;

/** Signal 0 only probes. A non-positive pid would address a process group. */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists but belongs to another user.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * `ps` may be missing, blocked by a sandbox (EPERM) or killed. Every such
 * outcome is `null`: the identity is unknown, not gone. The fixed environment
 * is what lets two calls compare one process verbatim.
 */
function runPs(args: string[]): Promise<string | null> {
  const env = { ...process.env, LC_ALL: 'C', TZ: 'UTC' };
  return new Promise((resolve) => {
    try {
      execFile('ps', args, { env, encoding: 'utf8', maxBuffer: 1 << 20 }, (err, stdout) => {
        // A non-zero exit (the pid is gone), a spawn error (EPERM, ENOENT,
        // EACCES, EAGAIN) and a killed child all mean "no identity".
        if (err !== null) {
          resolve(null);
          return;
        }
        resolve(typeof stdout === 'string' ? stdout : '');
      });
    } catch {
      resolve(null);
    }
  });
}

/**
 * The identity of a process, or `null` for an invalid pid, a vanished process,
 * unusable `ps` output, or a `ps` that cannot run at all. This function never
 * rejects: callers treat `null` as "unknown", which is never proof of death.
 *
 * `ps` prints `lstart` in the ambient locale and timezone, so a comparison
 * between two calls is only meaningful when both force the same environment.
 * The returned `lstart` is kept verbatim.
 */
export async function procIdentity(
  pid: number,
): Promise<{ lstart: string; command: string } | null> {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const stdout = await runPs(['-p', String(pid), '-o', 'lstart=,command=']);
  if (stdout === null) return null;
  const line = stdout.split('\n').find((candidate) => candidate.trim() !== '');
  if (line === undefined) return null;
  const match = PS_LINE_RE.exec(line);
  if (match === null) return null;
  return { lstart: match[1], command: (match[2] ?? '').trim() };
}

let selfLstartOnce: Promise<string | null> | null = null;

/**
 * The current process's `lstart`, resolved once per process. Every lock
 * acquisition records it in `owner.json`; spawning `ps` for every acquisition
 * would cost more than the critical section it protects. `null` means this
 * process's identity is unknown, which every reader treats as live.
 */
export function selfLstart(): Promise<string | null> {
  selfLstartOnce ??= procIdentity(process.pid).then((identity) => identity?.lstart ?? null);
  return selfLstartOnce;
}
