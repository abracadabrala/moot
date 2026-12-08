import { readFileSync } from 'node:fs';
import * as notifyCmd from './commands/_notify';
import * as abortCmd from './commands/abort';
import * as fileCmd from './commands/file';
import * as helpCmd from './commands/help';
import * as inspectCmd from './commands/inspect';
import * as joinCmd from './commands/join';
import * as kickCmd from './commands/kick';
import * as listCmd from './commands/list';
import * as mcpCmd from './commands/mcp';
import * as openCmd from './commands/open';
import * as parkCmd from './commands/park';
import * as postCmd from './commands/post';
import * as reviewCmd from './commands/review';
import * as showCmd from './commands/show';
import * as signalCmd from './commands/signal';
import * as statusCmd from './commands/status';
import * as watchCmd from './commands/watch';
import * as whoamiCmd from './commands/whoami';
import { classifyStdoutError, isMootError } from './core/errors';
import type { CommandRun, Io } from './types';

const COMMANDS: Record<string, CommandRun> = {
  abort: abortCmd.run,
  file: fileCmd.run,
  help: helpCmd.run,
  inspect: inspectCmd.run,
  join: joinCmd.run,
  kick: kickCmd.run,
  list: listCmd.run,
  mcp: mcpCmd.run,
  open: openCmd.run,
  park: parkCmd.run,
  post: postCmd.run,
  review: reviewCmd.run,
  show: showCmd.run,
  signal: signalCmd.run,
  status: statusCmd.run,
  watch: watchCmd.run,
  whoami: whoamiCmd.run,
  _notify: notifyCmd.run,
};

/** Public command order for the help listing; `_notify` stays internal. */
const PUBLIC_COMMANDS: [string, string][] = [
  ['list', 'find rooms by workspace or keyword'],
  ['open', 'create a room'],
  ['join', 'join a room and read what you missed'],
  ['post', 'send a message or a control signal'],
  ['show', 'print one message or a whole issue'],
  ['review', 'attach a review note to a commit'],
  ['file', 'room files: list read write diff merge export'],
  ['signal', 'PROPOSE_DONE VERIFY_PASS VERIFY_REJECT ACK_STOP'],
  ['watch', 'block until the next event that concerns you'],
  ['park', 'register a parked agent for the next relevant event'],
  ['status', 'one line per room'],
  ['inspect', 'room details'],
  ['abort', 'abort a room (human)'],
  ['kick', 'remove a member from a room (human)'],
  ['whoami', 'print the detected agent id'],
  ['mcp', 'run the stdio MCP server'],
  ['help', 'show this help, or the help of one command'],
];

const COMMAND_HELP: Record<string, string[]> = {
  list: [
    'USAGE moot list [--workspace PATH] [--q KEYWORD] [--dormant] [--agent ID] [--no-gc]',
    'Matches rooms by workspace path or by keyword in name, topic or spec.',
    'Rooms whose sessions have ended are dormant and hidden unless --dormant is given.',
    'Zombie rooms are collected first unless --no-gc is given.',
  ],
  open: [
    'USAGE moot open --name NAME --topic TOPIC (--spec TEXT | --spec - | --spec-file PATH | --spec-file -) [--agent ID] [--role ROLE] [--workspace PATH] [--observer] [--archive] [--force] [--no-gc]',
    'Creates a room, registers it and prints the spec plus the rules card.',
    'Zombie rooms are collected first unless --no-gc is given.',
    '--spec - and --spec-file - read the spec from stdin; --force reuses a name that is still open.',
  ],
  join: [
    'USAGE moot join --room ID [--agent ID] [--role ROLE] [--observer] [--force] [--n 8] [--no-gc]',
    'Joins a room and prints the last --n unread messages in full.',
    'Zombie rooms are collected first unless --no-gc is given.',
    'A room that is already verifying or closing admits new members as observers.',
  ],
  post: [
    'USAGE moot post --room ID [--agent ID] --to TARGET|all --type TYPE [--issue ID] (--body TEXT | --body - | --body-file PATH | --body-file -) [--eta 10m] [--reply true|false] [--ws PATH] [--ws-branch B] [--ws-sha SHA] [--ws-dirty] [--id ID]',
    'TYPE is info, question, answer, request, blocked, ack, or PROPOSE_DONE, VERIFY_PASS, VERIFY_REJECT, ACK_STOP.',
    'A control type delegates to signal with the body as the summary.',
    '--ws-dirty is forwarded to signal for PROPOSE_DONE and ignored for message types.',
  ],
  show: ['USAGE moot show --room ID [--agent ID] --id msg_ID|iss_ID'],
  review: [
    'USAGE moot review --room ID [--agent ID] --sha SHA --verdict PASS|COMMENT (--body TEXT | --body - | --body-file PATH | --body-file -) [--reply true|false]',
    'Appends a review note to the commit and wakes its author when a reply is due.',
  ],
  file: [
    'USAGE moot file list --room ID [--agent ID] [--ref R]',
    'USAGE moot file read --room ID [--agent ID] --path P [--start N] [--end M] [--ref R]',
    'USAGE moot file write --room ID [--agent ID] --path P (--body TEXT | --body - | --from PATH | --body-file PATH | --body-file -) [--pr SLUG] [--message TEXT]',
    'USAGE moot file diff --room ID [--agent ID] --pr SLUG',
    'USAGE moot file merge --room ID [--agent ID] --pr SLUG [--message TEXT]',
    'USAGE moot file export --room ID [--agent ID] --path P --out PATH [--ref R] [--force]',
    'Writes to main are allowed only while the room is ACTIVE; --pr writes are not.',
  ],
  signal: [
    'USAGE moot signal --room ID [--agent ID] --type T [--room-sha SHA] [--ws-sha SHA] [--ws-dirty] [--solo] [--summary TEXT] [--issue ID]',
    'T is PROPOSE_DONE, VERIFY_PASS, VERIFY_REJECT or ACK_STOP.',
    'PROPOSE_DONE fails with NO_VERIFIER when no other active member can verify it; --solo closes such a room without verification.',
    'The engine seals and deletes the room once every required ACK_STOP is in.',
  ],
  watch: [
    'USAGE moot watch --room ID [--agent ID] --since CURSOR|none [--timeout SEC] [--force]',
    'CURSOR is the 7+ hex stream commit printed by open, join and every write; none means the whole stream.',
    'Blocks until an event concerns this agent; default timeout 600 seconds.',
    'Always exits 0, including on timeout, MOOT_SEALED and MOOT_ROOM_GONE.',
  ],
  park: [
    'USAGE moot park --room ID [--agent ID] --since CURSOR|none [--clipboard] [--watchdog]',
    'Records the agent and prints the RESUME command; the next writer notifies it.',
    'Only --watchdog spawns a detached stall notifier.',
  ],
  status: [
    'USAGE moot status [--no-gc]',
    'One line per room, or NO_ROOMS.',
    'Zombie rooms are collected first unless --no-gc is given.',
  ],
  inspect: [
    'USAGE moot inspect ID|--room ID',
    'Id, status, workspace, spec, members, pending signals, recent events, files.',
  ],
  abort: [
    'USAGE moot abort ID --reason TEXT [--yes]',
    'Without a TTY on stdin, --yes is required.',
  ],
  kick: [
    'USAGE moot kick --room ID --agent ID --reason TEXT [--yes]',
    'Without a TTY on stdin, --yes is required.',
  ],
  whoami: ['USAGE moot whoami', 'Prints the agent id this shell would use.'],
  mcp: ['USAGE moot mcp', 'Serves the stdio MCP server; only protocol frames reach stdout.'],
  _notify: ['USAGE moot _notify --room ID --agent ID --since CURSOR [--clipboard]', 'Internal.'],
  help: ['USAGE moot help [command]'],
};

function readVersion(): string {
  for (const relative of ['../package.json', '../../package.json', '../../../package.json']) {
    try {
      const raw = readFileSync(new URL(relative, import.meta.url), 'utf8');
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed === 'object' && parsed !== null && 'version' in parsed) {
        const version = (parsed as { version: unknown }).version;
        if (typeof version === 'string' && version !== '') return version;
      }
    } catch {
      // try the next location; the bundle and the shipped engine sit at
      // different depths
    }
  }
  return '0.0.0';
}

const VERSION = readVersion();

function isCommand(name: string): boolean {
  return Object.hasOwn(COMMANDS, name);
}

function printGeneralHelp(io: Io): void {
  io.out(`moot ${VERSION}`);
  io.out('USAGE moot <command> [args]');
  io.out('USAGE moot help [command]');
  for (const [name, summary] of PUBLIC_COMMANDS) io.out(`COMMAND ${name} ${summary}`);
  io.out('OPTION --help show the help of a command');
  io.out('OPTION --version print the version');
  io.out('HINT: moot help <command>');
}

function printCommandHelp(io: Io, name: string): void {
  const lines = COMMAND_HELP[name] ?? [`USAGE moot ${name}`];
  for (const line of lines) io.out(line);
  io.out(`HINT: moot ${name} --help`);
}

async function main(argv: string[], io: Io): Promise<number> {
  const [name, ...rest] = argv;

  if (name === undefined) {
    io.out('ERR USAGE missing command (run: moot help)');
    return 2;
  }

  if (name === '--version') {
    io.out(VERSION);
    return 0;
  }

  if (name === '--help' || name === '-h') {
    printGeneralHelp(io);
    return 0;
  }

  if (name === 'help') {
    const target = rest[0];
    if (target === undefined) {
      printGeneralHelp(io);
      return 0;
    }
    if (target !== '--help' && target !== '-h' && !isCommand(target)) {
      io.out(`ERR USAGE unknown command: ${target} (run: moot help)`);
      return 2;
    }
    if (rest.length > 1) {
      const shown = (rest[1] ?? '').replace(/\r\n|\n|\r/g, ' ');
      io.out(`ERR USAGE unexpected argument: ${shown}`);
      return 2;
    }
    if (target === '--help' || target === '-h') {
      printGeneralHelp(io);
      return 0;
    }
    printCommandHelp(io, target);
    return 0;
  }

  if (!isCommand(name)) {
    io.out(`ERR USAGE unknown command: ${name} (run: moot help)`);
    return 2;
  }

  if (rest.includes('--help')) {
    printCommandHelp(io, name);
    return 0;
  }

  // `watch` produces no output while it waits. A zero-length write sends no
  // bytes but still reaches the pipe: macOS answers EPIPE when the reader is
  // gone. Linux's pipe_write returns 0 for a null write before it looks at the
  // reader count, so there a blocked watch notices only at its next real
  // write or at the timeout. The probe is harmless everywhere and keeps the
  // macOS early-exit behaviour.
  const pipeProbe =
    name === 'watch'
      ? setInterval(() => {
          if (stdoutState !== 'ok') return;
          try {
            process.stdout.write('');
          } catch (err) {
            handleStdoutError(err);
          }
        }, 250)
      : null;
  pipeProbe?.unref();
  try {
    return await COMMANDS[name](rest, io);
  } finally {
    if (pipeProbe !== null) clearInterval(pipeProbe);
  }
}

function reportError(io: Io, err: unknown): number {
  // A broken stdout has already decided the outcome; the failure line (if
  // any) was written when the error was classified.
  if (stdoutState === 'gone') return 0;
  if (stdoutState === 'failed') return 1;
  const debug = process.env.MOOT_DEBUG === '1';
  if (isMootError(err)) {
    io.out(`ERR ${err.code} ${err.message}`);
    if (debug) process.stderr.write(`${err.stack ?? `${err.name}: ${err.message}`}\n`);
    return err.code === 'USAGE' ? 2 : 1;
  }
  const message = err instanceof Error ? err.message : String(err);
  io.out(`ERR INTERNAL ${message}`);
  if (debug && err instanceof Error) process.stderr.write(`${err.stack ?? ''}\n`);
  return 1;
}

/**
 * A stdout failure must not turn the CLI into a stack trace. EPIPE and
 * ECONNRESET mean the reader is gone: output is suppressed and the exit code
 * is 0. Any other code is a real write failure: output is suppressed, one
 * `moot: cannot write to stdout: <CODE>` line goes to stderr, and the exit is
 * 1 even when the command itself succeeded. Mutations and GC still run to
 * completion; `watch` aborts its wait through `pipeAbort` instead of blocking
 * until its timeout. A blocked watch can only *notice* a vanished reader
 * through the empty-write probe on macOS; Linux's null write always succeeds,
 * so there it notices at its next real write or at the timeout.
 */
const pipeAbort = new AbortController();
let stdoutState: 'ok' | 'gone' | 'failed' = 'ok';

function handleStdoutError(err: unknown): void {
  if (stdoutState !== 'ok') return;
  const { kind, code } = classifyStdoutError(err);
  stdoutState = kind === 'reader-gone' ? 'gone' : 'failed';
  if (kind === 'reader-gone') {
    process.exitCode = 0;
  } else {
    try {
      process.stderr.write(`moot: cannot write to stdout: ${code}\n`);
    } catch {
      // stderr may be broken too; the exit code still reports the failure.
    }
    process.exitCode = 1;
  }
  pipeAbort.abort();
}

process.stdout.on('error', handleStdoutError);

function finalExitCode(commandCode: number): number {
  if (stdoutState === 'gone') return 0;
  if (stdoutState === 'failed') return 1;
  return commandCode;
}

const io: Io = {
  signal: pipeAbort.signal,
  out(line: string): void {
    if (stdoutState !== 'ok') return;
    try {
      process.stdout.write(`${line}\n`);
    } catch (err) {
      handleStdoutError(err);
    }
  },
};

try {
  const code = await main(process.argv.slice(2), io);
  process.exitCode = finalExitCode(code);
} catch (err) {
  process.exitCode = finalExitCode(reportError(io, err));
}
