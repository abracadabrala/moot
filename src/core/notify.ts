import { execFile, spawn } from 'node:child_process';
import { mkdir, stat, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Parked, RoomMeta, StreamEvent } from '../types';
import { MootError } from './errors';
import { Git } from './git';
import { nowIso, short } from './ids';
import { notifyStampPath, roomGitDir } from './paths';
import { isPidAlive, procIdentity, selfLstart } from './proc';
import { formatAge } from './render';
import {
  assertAgentId,
  assertRoomId,
  isMember,
  loadMeta,
  registerWatcher,
  setParked,
} from './room';
import { readEvents, shouldWake, streamTip } from './stream';
import { watch } from './watcher';

const NOTIFY_STAMP_MS = 10_000;
const WATCHDOG_TIMEOUT_SEC = 6 * 60 * 60;
const LSTART_ATTEMPTS = 5;
const LSTART_RETRY_MS = 50;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function shellDoubleQuoteEscape(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\$/g, '\\$')
    .replace(/`/g, '\\`');
}

function resumeCommand(
  room: string,
  agent: string,
  cursor: string | null,
  engine?: string,
): string {
  const since = cursor === null ? '' : ` --since ${short(cursor)}`;
  if (engine !== undefined && engine !== '') {
    return `node "${shellDoubleQuoteEscape(engine)}" watch --room ${room} --agent ${agent}${since} --timeout 3600`;
  }
  return `moot watch --room ${room} --agent ${agent}${since} --timeout 3600`;
}

/** Never rejects: a missing notification tool is a `false`, not an error. */
function runFile(file: string, args: string[], input?: string): Promise<{ ok: boolean }> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof execFile>;
    try {
      child = execFile(file, args, { maxBuffer: 1 << 20, windowsHide: true }, (error) => {
        resolve({ ok: error === null });
      });
    } catch {
      resolve({ ok: false });
      return;
    }
    child.stdin?.on('error', () => {});
    child.stdin?.end(input ?? '');
  });
}

/** osascript on macOS, notify-send on Linux (DESIGN 6). */
export async function sendOsNotification(
  title: string,
  subtitle: string,
  body: string,
): Promise<boolean> {
  if (process.platform === 'darwin') {
    const script = [
      'on run argv',
      'display notification (item 3 of argv) with title (item 1 of argv) subtitle (item 2 of argv)',
      'end run',
    ].join('\n');
    // Arguments travel as argv: peer text can never be read as AppleScript code.
    return (await runFile('osascript', ['-e', script, '--', title, subtitle, body])).ok;
  }
  if (process.platform === 'linux') {
    return (await runFile('notify-send', [title, `${subtitle}\n${body}`])).ok;
  }
  return false;
}

/** pbcopy / wl-copy / xclip, the first tool that exists wins. */
export async function copyToClipboard(text: string): Promise<boolean> {
  if (process.platform === 'darwin') return (await runFile('pbcopy', [], text)).ok;
  if (process.platform === 'linux') {
    if ((await runFile('wl-copy', [], text)).ok) return true;
    return (await runFile('xclip', ['-selection', 'clipboard'], text)).ok;
  }
  return false;
}

async function stampedRecently(room: string, agent: string): Promise<boolean> {
  try {
    const info = await stat(notifyStampPath(room, agent));
    return Date.now() - info.mtimeMs < NOTIFY_STAMP_MS;
  } catch {
    return false;
  }
}

async function touchStamp(room: string, agent: string): Promise<void> {
  const file = notifyStampPath(room, agent);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, '');
  const now = new Date();
  await utimes(file, now, now);
}

/** The newest event in `events` that would wake this agent (DESIGN 6). */
function newestWaking(events: StreamEvent[], agent: string): StreamEvent | null {
  let newest: StreamEvent | null = null;
  for (const ev of events) {
    if (shouldWake(ev, agent)) newest = ev;
  }
  return newest;
}

/**
 * Called by writers once the room lock is released. `meta.parked` is read
 * without a lock; the stamp file keeps it to one notification per agent per
 * 10 s. Returns the agents actually notified.
 */
export async function notifyParked(room: string, events: StreamEvent[]): Promise<string[]> {
  assertRoomId(room);
  let meta: RoomMeta;
  try {
    meta = await loadMeta(room);
  } catch {
    return [];
  }
  if (meta.parked.length === 0 || events.length === 0) return [];

  const notified: string[] = [];
  for (const entry of meta.parked) {
    try {
      assertAgentId(entry.agent);
    } catch {
      continue;
    }
    const ev = newestWaking(events, entry.agent);
    if (ev === null) continue;
    if (await stampedRecently(room, entry.agent)) continue;

    const sent = await sendOsNotification(
      'Moot',
      `${room} · ${entry.agent}`,
      `${ev.summary} — ${ev.from} → ${ev.to}`,
    );
    if (entry.clipboard) await copyToClipboard(resumeCommand(room, entry.agent, entry.since));
    try {
      await touchStamp(room, entry.agent);
    } catch {
      // Sent already; a stamp that cannot be written only costs one repeat.
    }
    if (sent) notified.push(entry.agent);
  }
  return notified;
}

/**
 * DESIGN 6: park records the waiting agent and returns the RESUME command.
 * Nothing is spawned unless `watchdog` is asked for, and then it is one
 * detached `_notify` process.
 */
export async function park(input: {
  room: string;
  agent: string;
  since: string | null;
  clipboard?: boolean;
  watchdog?: boolean;
  engine?: string;
}): Promise<{ resume: string; watchdogPid: number | null }> {
  const { room, agent } = input;
  assertRoomId(room);
  assertAgentId(agent);

  const meta = await loadMeta(room);
  if (!isMember(meta, agent)) {
    throw new MootError('NOT_MEMBER', `${agent} is not a member of room ${room}`);
  }

  const git = new Git(roomGitDir(room));
  // An invalid cursor must fail here, not when the parked agent finally resumes.
  if (input.since !== null) await readEvents(git, input.since);
  const cursor = input.since ?? (await streamTip(git));
  const parked: Parked = {
    agent,
    since: cursor,
    at: nowIso(),
    clipboard: input.clipboard === true,
  };
  await setParked(room, parked);
  const resume = resumeCommand(room, agent, cursor, input.engine);

  if (input.watchdog !== true) return { resume, watchdogPid: null };

  const args = [process.argv[1] ?? '', '_notify', '--room', room, '--agent', agent];
  if (cursor !== null) args.push('--since', short(cursor));
  if (parked.clipboard) args.push('--clipboard');
  // Detached and stdio-ignored: the purge can reap it, a sandbox may kill it.
  const child = spawn(process.execPath, args, { detached: true, stdio: 'ignore' });
  let childExited = false;
  if (typeof child.on === 'function') {
    child.on('exit', () => {
      childExited = true;
    });
  }
  child.unref();
  const pid = child.pid ?? null;
  if (pid === null) return { resume, watchdogPid: null };

  let lstart = '';
  // The retry only makes sense while `ps` itself works; in a sandbox that
  // blocks it, every attempt is an unknown identity. Registering with an
  // empty lstart is the tolerated fallback: such a watcher is never killed by
  // guesswork, and it leaves when the room disappears.
  const psWorks = (await selfLstart()) !== null;
  for (let attempt = 0; attempt < LSTART_ATTEMPTS && lstart === ''; attempt++) {
    if (childExited) break;
    const identity = await procIdentity(pid);
    if (identity !== null) {
      lstart = identity.lstart;
      break;
    }
    if (!psWorks) break;
    await sleep(LSTART_RETRY_MS);
  }
  if (!childExited && (lstart === '' || isPidAlive(pid))) {
    await registerWatcher(room, { pid, agent, kind: 'park', started_at: nowIso(), lstart });
  }
  return { resume, watchdogPid: pid };
}

/** `_notify`: watch for STALLED only, notify once, and exit (DESIGN 6). */
export async function runWatchdog(input: {
  room: string;
  agent: string;
  since: string | null;
  clipboard?: boolean;
}): Promise<void> {
  const result = await watch({
    room: input.room,
    agent: input.agent,
    since: input.since,
    timeoutSec: WATCHDOG_TIMEOUT_SEC,
    kind: 'park',
  });
  if (result.reason !== 'STALLED') return;
  const first = result.stalled[0];
  if (first === undefined) return;
  await sendOsNotification(
    'Moot',
    `${input.room} · ${input.agent}`,
    `stalled: ${first.agent} eta=${first.eta} overdue=${formatAge(first.overdueSec)}`,
  );
  if (input.clipboard === true) {
    await copyToClipboard(resumeCommand(input.room, input.agent, result.cursor));
  }
}
