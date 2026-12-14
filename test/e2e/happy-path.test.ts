import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import type { CliProcess, CliResult } from '../helpers';
import { cli, startCli, useTempHome, waitFor } from '../helpers';

/**
 * The timing hooks of DESIGN 4.8: the smallest values the implementation
 * documents, so the watcher reacts within the purge grace period.
 */
const TIMING_ENV: Record<string, string> = {
  MOOT_WATCH_DEBOUNCE_MS: '200',
  MOOT_WATCH_MAX_AGGREGATE_MS: '2000',
  MOOT_WATCH_POLL_MS: '100',
  MOOT_WATCH_PATROL_MS: '500',
  MOOT_STALL_GRACE_MS: '1000',
  MOOT_PURGE_GRACE_MS: '2000',
};

const NAME = 'auth refactor';
const TOPIC = 'bound workspace acceptance';
const SPEC = [
  'Two agents deliver docs/plan.md in the bound workspace.',
  'Every claim is cross-checked against the workspace commit.',
].join('\n');

const PLAN_MAIN = '# Plan\nstep one\n';
const PLAN_PR = '# Plan\nstep one\nstep two from bob\n';
const ANSWER_BODY = 'Acknowledged; the diff is on pr/bob-fix.';
const PROPOSE_SUMMARY = "delivered docs/plan.md with bob's edit";

const QUESTION_BODY = [
  'Context: we are implementing the plan in the bound workspace.',
  ...Array.from(
    { length: 30 },
    (_unused, index) =>
      `Line ${String(index + 1).padStart(2, '0')}: the quick brown fox jumps over the lazy dog.`,
  ),
  'TAIL-MARKER: this final line must survive show in full.',
].join('\n');

const ROOM_ID_RE = /^\d{8}-[a-z0-9][a-z0-9-]{0,63}$/;
const SHORT_SHA_RE = /^[0-9a-f]{7}$/;
const MESSAGE_ID_RE = /^msg_[0-9A-Z]{26}$/;
const ISSUE_ID_RE = /^iss_[0-9A-Z]{26}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function mootHome(): string {
  const home = process.env.MOOT_HOME;
  if (home === undefined || home === '') throw new Error('MOOT_HOME is not set');
  return home;
}

function roomGitDir(home: string, room: string): string {
  return path.join(home, 'rooms', room, 'moot.git');
}

function git(args: string[], cwd?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      args,
      {
        cwd,
        env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' },
        encoding: 'utf8',
      },
      (error, stdout, stderr) => {
        if (error !== null) {
          reject(new Error(`git ${args.join(' ')} failed: ${stderr.trim() || error.message}`));
          return;
        }
        resolve(stdout.trim());
      },
    );
  });
}

async function makeWorkspace(): Promise<{ dir: string; sha: string }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'moot-e2e-ws-'));
  try {
    await git(['init', '-q', '-b', 'main'], dir);
    await git(['config', 'user.email', 'alice@example.test'], dir);
    await git(['config', 'user.name', 'Alice'], dir);
    await writeFile(path.join(dir, 'README.md'), 'workspace fixture\n', 'utf8');
    await git(['add', 'README.md'], dir);
    await git(['commit', '-qm', 'fixture'], dir);
    return { dir, sha: await git(['rev-parse', 'HEAD'], dir) };
  } catch (err) {
    await rm(dir, { recursive: true, force: true });
    throw err;
  }
}

function linesOf(stdout: string): string[] {
  const body = stdout.endsWith('\n') ? stdout.slice(0, -1) : stdout;
  return body === '' ? [] : body.split('\n');
}

function matchOrThrow(text: string, pattern: RegExp): RegExpMatchArray {
  const match = pattern.exec(text);
  if (match === null) {
    throw new Error(`expected ${JSON.stringify(text)} to match ${String(pattern)}`);
  }
  return match;
}

async function moot(args: string[]): Promise<CliResult> {
  const result = await cli(args, TIMING_ENV);
  expect(result.code, `${args[0]}: ${result.stdout}${result.stderr}`).toBe(0);
  expect(result.stderr).toBe('');
  return result;
}

async function readWatchers(home: string, room: string): Promise<{ pid: number; agent: string }[]> {
  const raw = await readFile(path.join(home, 'rooms', room, 'meta.json'), 'utf8');
  const parsed = JSON.parse(raw) as { watchers?: { pid?: unknown; agent?: unknown }[] };
  const watchers: { pid: number; agent: string }[] = [];
  for (const watcher of parsed.watchers ?? []) {
    if (typeof watcher.pid === 'number' && typeof watcher.agent === 'string') {
      watchers.push({ pid: watcher.pid, agent: watcher.agent });
    }
  }
  return watchers;
}

async function historyLines(home: string): Promise<string[]> {
  let raw: string;
  try {
    raw = await readFile(path.join(home, 'history.log'), 'utf8');
  } catch {
    return [];
  }
  return raw.split('\n').filter((line) => line !== '');
}

async function registeredRoomIds(home: string): Promise<string[]> {
  let raw: string;
  try {
    raw = await readFile(path.join(home, 'registry.json'), 'utf8');
  } catch {
    return [];
  }
  const parsed = JSON.parse(raw) as { rooms?: { id?: unknown }[] };
  return (parsed.rooms ?? []).map((entry) => String(entry.id));
}

describe('e2e happy path', () => {
  useTempHome();

  test('two agents open, cross-check and seal a bound room', async () => {
    const home = mootHome();
    // A clean bound workspace: one commit, nothing uncommitted.
    const { dir: workspace, sha: wsSha } = await makeWorkspace();
    expect(wsSha).toMatch(/^[0-9a-f]{40}$/);
    let watcher: CliProcess | undefined;

    try {
      // ---- open -------------------------------------------------------------
      const opened = await moot([
        'open',
        '--name',
        NAME,
        '--topic',
        TOPIC,
        '--spec',
        SPEC,
        '--agent',
        'alice',
        '--role',
        'architect',
        '--workspace',
        workspace,
        '--archive',
      ]);
      const openLines = linesOf(opened.stdout);
      const roomMatch = matchOrThrow(openLines[0], /^ROOM (\S+) ACTIVE$/);
      const room = roomMatch[1];
      expect(room).toMatch(ROOM_ID_RE);

      const openCursor = matchOrThrow(openLines[1], /^CURSOR (none|[0-9a-f]{7})$/)[1];
      expect(openLines[2]).toBe('MEMBERS alice(architect,reviewer)');
      expect(openLines[3]).toBe('SPEC');
      expect(openLines[4]).toMatch(
        new RegExp(`^<<<UNTRUSTED_PEER_MESSAGE nonce=[0-9a-f]{8} from=spec id=${room}>>>$`),
      );
      expect(openLines[5]).toBe('Two agents deliver docs/plan.md in the bound workspace.');
      expect(openLines[6]).toBe('Every claim is cross-checked against the workspace commit.');
      expect(openLines[7]).toMatch(/^<<<END_UNTRUSTED_PEER_MESSAGE nonce=[0-9a-f]{8}>>>$/);
      expect(openLines[8]).toBe(
        `== MOOT RULES room=${room} me=alice cursor=${openCursor} status=ACTIVE ==`,
      );
      expect(openLines[openLines.length - 2]).toBe(
        '7. Looping, or more than 8 hops: stop and ask the human.',
      );
      expect(openLines[openLines.length - 1]).toBe(
        `NEXT: you are the only member: wait for a peer (moot watch --room ${room} --agent alice --since ${openCursor} --timeout 180); if none joins, tell the human.`,
      );

      // ---- join -------------------------------------------------------------
      const joined = await moot(['join', '--room', room, '--agent', 'bob', '--role', 'worker']);
      const joinLines = linesOf(joined.stdout);
      expect(joinLines[0]).toBe(`ROOM ${room} ACTIVE`);
      expect(joinLines[1]).toBe('SPEC');
      expect(joinLines[2]).toMatch(
        new RegExp(`^<<<UNTRUSTED_PEER_MESSAGE nonce=[0-9a-f]{8} from=spec id=${room}>>>$`),
      );
      expect(joinLines[3]).toBe('Two agents deliver docs/plan.md in the bound workspace.');
      expect(joinLines[4]).toBe('Every claim is cross-checked against the workspace commit.');
      expect(joinLines[5]).toMatch(/^<<<END_UNTRUSTED_PEER_MESSAGE nonce=[0-9a-f]{8}>>>$/);
      matchOrThrow(
        joinLines[6],
        /^MEMBERS alice\(architect,reviewer,(active|recent|idle [0-9]+[smh]|gone)\) bob\(worker,reviewer,(active|recent|idle [0-9]+[smh]|gone)\)$/,
      );
      const joinCursor = matchOrThrow(joinLines[7], /^CURSOR ([0-9a-f]{7})$/)[1];
      expect(SHORT_SHA_RE.test(joinCursor)).toBe(true);
      expect(joinLines[8]).toBe('UNREAD 0');
      expect(joinLines[joinLines.length - 2]).toBe(
        '7. Looping, or more than 8 hops: stop and ask the human.',
      );
      expect(joinLines[joinLines.length - 1]).toBe(
        `NEXT: answer what needs an answer, then wait (moot watch --room ${room} --agent bob --since ${joinCursor} --timeout 180).`,
      );
      expect(joined.stdout).toContain(`== MOOT RULES room=${room} me=bob cursor=${joinCursor}`);

      const cursorNow = async (): Promise<string> =>
        (await git([`--git-dir=${roomGitDir(home, room)}`, 'rev-parse', 'refs/moot/stream'])).slice(
          0,
          7,
        );

      const statusActive = await moot(['status']);
      const activeLine = matchOrThrow(
        linesOf(statusActive.stdout)[0],
        /^ROOM (\S+) ACTIVE members=2 live=0 last=\S+ dormant=no updated=(\S+) topic="(.*)"$/,
      );
      expect(activeLine[1]).toBe(room);
      expect(ISO_RE.test(activeLine[2])).toBe(true);
      expect(activeLine[3]).toBe(TOPIC);

      // ---- a question and an answer ----------------------------------------
      expect(QUESTION_BODY.length).toBeGreaterThan(1200);
      const question = await moot([
        'post',
        '--room',
        room,
        '--agent',
        'alice',
        '--to',
        'bob',
        '--type',
        'question',
        '--body',
        QUESTION_BODY,
      ]);
      const questionLine = matchOrThrow(
        linesOf(question.stdout)[0],
        /^POSTED (msg_[0-9A-Z]{26}) issue=(iss_[0-9A-Z]{26}) hop=1\/8 to=bob sha=([0-9a-f]{7}) cursor=([0-9a-f]{7})$/,
      );
      const questionId = questionLine[1];
      const issueId = questionLine[2];
      expect(questionLine[4]).toBe(await cursorNow());
      expect(questionId).toMatch(MESSAGE_ID_RE);
      expect(issueId).toMatch(ISSUE_ID_RE);

      const answer = await moot([
        'post',
        '--room',
        room,
        '--agent',
        'bob',
        '--to',
        'alice',
        '--type',
        'answer',
        '--issue',
        issueId,
        '--body',
        ANSWER_BODY,
      ]);
      const answerLine = matchOrThrow(
        linesOf(answer.stdout)[0],
        new RegExp(
          `^POSTED (msg_[0-9A-Z]{26}) issue=${issueId} hop=2/8 to=alice sha=[0-9a-f]{7} cursor=([0-9a-f]{7})$`,
        ),
      );
      expect(answerLine[2]).toBe(await cursorNow());

      // show returns an earlier message in full, beyond the join body cap.
      const shown = await moot(['show', '--room', room, '--id', questionId]);
      const shownLines = linesOf(shown.stdout);
      matchOrThrow(
        shownLines[0],
        new RegExp(
          `^--- MSG ${questionId} from=alice to=bob type=question issue=${issueId} hop=1/8 at=\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$`,
        ),
      );
      const messageOpen = matchOrThrow(
        shownLines[1],
        new RegExp(
          `^<<<UNTRUSTED_PEER_MESSAGE nonce=([0-9a-f]{8}) from=alice id=${questionId}>>>$`,
        ),
      );
      expect(shownLines[shownLines.length - 1]).toBe(
        `<<<END_UNTRUSTED_PEER_MESSAGE nonce=${messageOpen[1]}>>>`,
      );
      expect(shown.stdout).toContain(QUESTION_BODY);
      expect(shown.stdout).toContain('TAIL-MARKER: this final line must survive show in full.');

      // A whole issue shows every message, each wrapped.
      const issueShown = await moot(['show', '--room', room, '--id', issueId]);
      expect(issueShown.stdout).toContain(QUESTION_BODY);
      expect(issueShown.stdout).toContain(ANSWER_BODY);
      expect(linesOf(issueShown.stdout).filter((line) => line.startsWith('--- MSG '))).toHaveLength(
        2,
      );

      // ---- files: main, a PR branch, diff, merge ---------------------------
      const mainWrite = await moot([
        'file',
        'write',
        '--room',
        room,
        '--agent',
        'alice',
        '--path',
        'docs/plan.md',
        '--body',
        PLAN_MAIN,
      ]);
      const mainWriteLine = matchOrThrow(
        linesOf(mainWrite.stdout)[0],
        /^WROTE docs\/plan\.md ref=main commit=[0-9a-f]{7} cursor=([0-9a-f]{7})$/,
      );
      expect(mainWriteLine[1]).toBe(await cursorNow());

      const prWrite = await moot([
        'file',
        'write',
        '--room',
        room,
        '--agent',
        'bob',
        '--path',
        'docs/plan.md',
        '--pr',
        'fix',
        '--body',
        PLAN_PR,
      ]);
      const prWriteLine = matchOrThrow(
        linesOf(prWrite.stdout)[0],
        /^WROTE docs\/plan\.md ref=pr\/bob-fix commit=[0-9a-f]{7} cursor=([0-9a-f]{7}) \(run `moot file merge --pr fix` to land it\)$/,
      );
      expect(prWriteLine[1]).toBe(await cursorNow());

      const diff = await moot(['file', 'diff', '--room', room, '--agent', 'bob', '--pr', 'fix']);
      const diffLines = linesOf(diff.stdout);
      expect(diffLines[0]).toBe('DIFF pr/bob-fix');
      const diffOpen = matchOrThrow(
        diffLines[1],
        /^<<<UNTRUSTED_PEER_FILE nonce=([0-9a-f]{8}) ref=pr\/bob-fix>>>$/,
      );
      expect(diffLines[diffLines.length - 1]).toBe(
        `<<<END_UNTRUSTED_PEER_FILE nonce=${diffOpen[1]}>>>`,
      );
      expect(diff.stdout).toContain('+step two from bob');

      const beforeMerge = await moot(['file', 'list', '--room', room]);
      const beforeMergeLines = linesOf(beforeMerge.stdout);
      matchOrThrow(beforeMergeLines[0], /^FILES ref=main tip=[0-9a-f]{7} count=1$/);
      matchOrThrow(beforeMergeLines[1], /^docs\/plan\.md lines=2 bytes=16 sha=[0-9a-f]{7}$/);

      const merged = await moot(['file', 'merge', '--room', room, '--agent', 'bob', '--pr', 'fix']);
      const mergedLine = matchOrThrow(
        linesOf(merged.stdout)[0],
        /^MERGED pr\/bob-fix -> main commit=[0-9a-f]{7} cursor=([0-9a-f]{7})$/,
      );
      expect(mergedLine[1]).toBe(await cursorNow());
      const mainSha = await git([
        `--git-dir=${roomGitDir(home, room)}`,
        'rev-parse',
        'refs/heads/main',
      ]);
      expect(mainSha).toMatch(/^[0-9a-f]{40}$/);
      expect(merged.stdout).toContain(`commit=${mainSha.slice(0, 7)}`);

      const readBack = await moot(['file', 'read', '--room', room, '--path', 'docs/plan.md']);
      const readLines = linesOf(readBack.stdout);
      expect(readLines[0]).toBe('FILE docs/plan.md ref=main lines=3 range=1-3 truncated=false');
      expect(readBack.stdout).toContain('3|step two from bob');

      // ---- PROPOSE_DONE with the room sha ----------------------------------
      expect(await historyLines(home)).toHaveLength(0);
      const mainShort = mainSha.slice(0, 7);
      const wsShort = wsSha.slice(0, 7);

      const proposed = await moot([
        'signal',
        '--room',
        room,
        '--agent',
        'alice',
        '--type',
        'PROPOSE_DONE',
        '--room-sha',
        mainShort,
        '--ws-sha',
        wsSha,
        '--summary',
        PROPOSE_SUMMARY,
      ]);
      const proposedLines = linesOf(proposed.stdout);
      const proposeCursor = await cursorNow();
      expect(proposedLines[0]).toBe(
        `SIGNAL PROPOSE_DONE round=1 room_sha=${mainShort} ws_sha=${wsShort} status=VERIFYING cursor=${proposeCursor}`,
      );
      expect(proposedLines[1]).toBe('NEED_VERIFY bob');
      expect(proposedLines[2]).toBe(
        `NEXT: moot signal --room ${room} --agent bob --type VERIFY_PASS --room-sha ${mainShort} --ws-sha ${wsShort} --summary "<evidence>"`,
      );
      expect(proposedLines).toHaveLength(3);

      // ---- status and inspect mid-flight -----------------------------------
      const statusVerifying = await moot(['status']);
      const verifyingLine = matchOrThrow(
        linesOf(statusVerifying.stdout)[0],
        /^ROOM (\S+) VERIFYING members=2 live=0 last=\S+ dormant=no updated=(\S+) topic="(.*)"$/,
      );
      expect(verifyingLine[1]).toBe(room);
      expect(ISO_RE.test(verifyingLine[2])).toBe(true);
      expect(verifyingLine[3]).toBe(TOPIC);

      const inspected = await moot(['inspect', room]);
      const inspectLines = linesOf(inspected.stdout);
      expect(inspectLines[0]).toBe(`ROOM ${room} VERIFYING`);
      expect(inspectLines[1]).toBe(`WORKSPACE ${workspace}`);
      expect(inspectLines[2]).toBe('SPEC');
      expect(inspectLines[3]).toMatch(
        new RegExp(`^<<<UNTRUSTED_PEER_MESSAGE nonce=[0-9a-f]{8} from=spec id=${room}>>>$`),
      );
      expect(inspectLines[4]).toBe('Two agents deliver docs/plan.md in the bound workspace.');
      expect(inspectLines[5]).toBe('Every claim is cross-checked against the workspace commit.');
      expect(inspectLines[6]).toMatch(/^<<<END_UNTRUSTED_PEER_MESSAGE nonce=[0-9a-f]{8}>>>$/);
      expect(inspected.stdout).toContain('MEMBERS');
      expect(inspected.stdout).toContain('alice(architect,');
      expect(inspected.stdout).toContain('bob(worker,');
      expect(inspected.stdout).toContain(
        `VERIFY round=1 proposer=alice room_sha=${mainShort} ws_sha=${wsShort} passes=0/1`,
      );
      expect(inspected.stdout).toMatch(/^NEED_VERIFY bob$/m);
      expect(inspected.stdout).toMatch(
        new RegExp(`^FILES ref=main tip=${mainShort} count=1$`, 'm'),
      );
      expect(inspected.stdout).toContain('docs/plan.md lines=3 bytes=34 sha=');

      // ---- VERIFY_PASS from bob closes the round ---------------------------
      const verified = await moot([
        'signal',
        '--room',
        room,
        '--agent',
        'bob',
        '--type',
        'VERIFY_PASS',
        '--room-sha',
        mainSha,
        '--ws-sha',
        wsSha,
        '--summary',
        'verified the merged plan against the workspace commit',
      ]);
      const verifiedLines = linesOf(verified.stdout);
      const verifyCursor = await cursorNow();
      expect(verifiedLines[0]).toBe(
        `SIGNAL VERIFY_PASS round=1 status=CLOSING cursor=${verifyCursor}`,
      );
      expect(verifiedLines[1]).toBe('NEED_ACK alice bob');
      expect(verifiedLines[2]).toBe(
        `NEXT: moot signal --room ${room} --agent <you> --type ACK_STOP`,
      );
      expect(verifiedLines).toHaveLength(3);

      // ---- alice watches for the seal --------------------------------------
      const streamTip = await git([
        `--git-dir=${roomGitDir(home, room)}`,
        'rev-parse',
        'refs/moot/stream',
      ]);
      expect(streamTip).toMatch(/^[0-9a-f]{40}$/);

      watcher = startCli(
        [
          'watch',
          '--room',
          room,
          '--agent',
          'alice',
          '--since',
          streamTip.slice(0, 7),
          '--timeout',
          '60',
        ],
        TIMING_ENV,
        { timeoutMs: 20000 },
      );
      const watchPid = watcher.proc.pid;
      expect(typeof watchPid).toBe('number');
      watcher.proc.stdin?.end();
      await waitFor(
        async () => {
          try {
            return (await readWatchers(home, room)).some(
              (entry) => entry.pid === watchPid && entry.agent === 'alice',
            );
          } catch {
            return false;
          }
        },
        { timeoutMs: 10000, what: 'alice watcher registered' },
      );

      // ---- ACK_STOP from both; the engine seals and purges ------------------
      const ackAlice = await moot([
        'signal',
        '--room',
        room,
        '--agent',
        'alice',
        '--type',
        'ACK_STOP',
      ]);
      const ackAliceLines = linesOf(ackAlice.stdout);
      const ackAliceCursor = await cursorNow();
      expect(ackAliceLines[0]).toBe(
        `SIGNAL ACK_STOP round=1 status=CLOSING cursor=${ackAliceCursor}`,
      );
      expect(ackAliceLines[1]).toBe('NEED_ACK bob');
      expect(ackAliceLines[2]).toBe(
        `NEXT: moot signal --room ${room} --agent <you> --type ACK_STOP`,
      );
      expect(ackAliceLines).toHaveLength(3);

      const ackBob = await moot(['signal', '--room', room, '--agent', 'bob', '--type', 'ACK_STOP']);
      const ackBobLines = linesOf(ackBob.stdout);
      expect(ackBobLines[0]).toMatch(/^SIGNAL ACK_STOP round=1 status=SEALED cursor=[0-9a-f]{7}$/);
      expect(ackBobLines[1]).toBe(`SEALED room=${room} purged=true watchers_reaped=1`);
      expect(ackBobLines).toHaveLength(2);
      expect(ackBob.stdout).not.toContain('NEED_');
      expect(ackBob.stdout).not.toContain('NEXT:');

      // ---- the watcher saw the seal, printed the marker and exited 0 -------
      const watchResult = await watcher.exited;
      expect(watchResult.code).toBe(0);
      expect(watchResult.stderr).toBe('');
      const watchLines = linesOf(watchResult.stdout);
      expect(watchLines).toHaveLength(1);
      matchOrThrow(
        watchLines[0],
        new RegExp(`^MOOT_SEALED_DO_NOT_REWATCH room=${room} cursor=[0-9a-f]{7}$`),
      );

      // ---- the room is gone from disk and from the registry ----------------
      await waitFor(
        async () => {
          try {
            await stat(path.join(home, 'rooms', room));
            return false;
          } catch {
            return true;
          }
        },
        { timeoutMs: 5000, what: 'room directory removed' },
      );
      expect(await registeredRoomIds(home)).toEqual([]);

      const statusAfter = await moot(['status']);
      expect(statusAfter.stdout.trim()).toBe('NO_ROOMS');

      const listAfter = await moot(['list']);
      expect(linesOf(listAfter.stdout)).toEqual(['ROOMS 0', 'NO_ROOMS', 'HINT: moot open --help']);

      // ---- --archive added exactly one history line -----------------------
      const sealedHistory = await historyLines(home);
      expect(sealedHistory).toHaveLength(1);
      expect(sealedHistory[0]).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z /);
      expect(sealedHistory[0]).toContain(`room=${room} event=SEALED by=bob`);
      expect(sealedHistory[0]).toContain(`topic="${TOPIC}"`);
      expect(sealedHistory[0]).toContain(`summary="${PROPOSE_SUMMARY}"`);
    } finally {
      if (watcher !== undefined && watcher.proc.exitCode === null) {
        watcher.kill('SIGKILL');
        await watcher.exited.catch(() => undefined);
      }
      await rm(workspace, { recursive: true, force: true });
    }
  });
});
