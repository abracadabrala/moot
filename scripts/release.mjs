#!/usr/bin/env node
// Cuts a release: rewrites the version in package.json and
// .claude-plugin/plugin.json, moves the Unreleased changelog section into a
// dated release section, runs every check, then commits and tags. It never
// pushes.
import { execFile, spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { compareSemver, isValidSemver } from './check-version.mjs';

export { compareSemver };

const execFileAsync = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const REPOSITORY_URL = 'https://github.com/abracadabrala/moot';

const RELEASE_FILES = [
  'package.json',
  '.claude-plugin/plugin.json',
  'CHANGELOG.md',
  'skills/moot/scripts/moot.mjs',
  'THIRD_PARTY_NOTICES.md',
];
const RELEASE_UNRELEASED = /^## \[Unreleased\]\s*$/;
const RELEASE_SECTION = /^## \[/;

/** Local calendar date as YYYY-MM-DD. */
export function formatLocalDate(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * Moves everything under "## [Unreleased]" into a new
 * "## [version] - date" section, leaves Unreleased empty, and adds the
 * version's release link definition at the bottom.
 */
export function rewriteChangelog(changelog, version, date) {
  const lines = changelog.replaceAll('\r\n', '\n').split('\n');
  const unreleased = lines.findIndex((line) => RELEASE_UNRELEASED.test(line));
  if (unreleased < 0) {
    throw new Error('CHANGELOG.md has no "## [Unreleased]" section');
  }
  let next = lines.findIndex((line, index) => index > unreleased && RELEASE_SECTION.test(line));
  if (next < 0) next = lines.length;

  const before = lines
    .slice(0, unreleased + 1)
    .join('\n')
    .trimEnd();
  const body = lines
    .slice(unreleased + 1, next)
    .join('\n')
    .trim();
  const after = lines
    .slice(next)
    .filter((line) => !line.startsWith(`[${version}]: `))
    .join('\n')
    .trim();
  const link = `[${version}]: ${REPOSITORY_URL}/releases/tag/v${version}`;

  const parts = [before, '', `## [${version}] - ${date}`, ''];
  if (body !== '') parts.push(body, '');
  if (after !== '') parts.push(after, '');
  parts.push(link);
  return `${parts.join('\n')}\n`;
}

function setJsonVersion(text, version) {
  const pattern = /"version"\s*:\s*"[^"]*"/;
  if (!pattern.test(text)) throw new Error('file has no "version" field');
  return text.replace(pattern, `"version": "${version}"`);
}

async function git(args) {
  return execFileAsync('git', args, { cwd: root, encoding: 'utf8' });
}

function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: root, stdio: 'inherit' });
    child.on('error', reject);
    child.on('close', (code) => resolve(code ?? 1));
  });
}

async function restoreReleaseFiles() {
  await git(['checkout', '--', ...RELEASE_FILES]);
}

async function restoreAfterFailure() {
  try {
    await restoreReleaseFiles();
  } catch (error) {
    process.stderr.write(
      `release: could not restore release files: ${error instanceof Error ? error.message : String(error)}\n`,
    );
  }
}

async function main() {
  const version = process.argv[2];
  if (version === undefined || process.argv.length > 3) {
    throw new Error('usage: pnpm release <version>');
  }
  if (!isValidSemver(version)) {
    throw new Error(`"${version}" is not a valid semver version`);
  }

  const packagePath = path.join(root, 'package.json');
  const pluginPath = path.join(root, '.claude-plugin', 'plugin.json');
  const changelogPath = path.join(root, 'CHANGELOG.md');
  const packageText = await readFile(packagePath, 'utf8');
  const pluginText = await readFile(pluginPath, 'utf8');
  const changelog = await readFile(changelogPath, 'utf8');
  const pkg = JSON.parse(packageText);
  const plugin = JSON.parse(pluginText);
  const current = pkg.version;

  if (!isValidSemver(current)) {
    throw new Error(`the current package.json version "${current}" is not valid semver`);
  }
  if (plugin.version !== current) {
    throw new Error(
      `.claude-plugin/plugin.json version "${plugin.version}" does not match package.json version "${current}"`,
    );
  }
  if (compareSemver(version, current) < 0) {
    throw new Error(`version ${version} is lower than the current version ${current}`);
  }

  const tags = (await git(['tag', '--list', 'v*'])).stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
  if (tags.includes(`v${version}`)) {
    throw new Error(`tag v${version} already exists`);
  }
  if (version === current && tags.length > 0) {
    throw new Error(
      `version ${version} equals the current version and v* tags already exist; choose a new version`,
    );
  }

  const status = await git(['status', '--porcelain']);
  if (status.stdout.trim() !== '') {
    throw new Error('working tree is dirty; commit or stash changes before releasing');
  }

  const date = formatLocalDate(new Date());
  const nextChangelog = rewriteChangelog(changelog, version, date);
  try {
    await writeFile(packagePath, setJsonVersion(packageText, version));
    await writeFile(pluginPath, setJsonVersion(pluginText, version));
    await writeFile(changelogPath, nextChangelog);
    process.stdout.write(`release: prepared ${version} (${date})\n`);

    const checks = [
      ['pnpm', ['lint']],
      ['pnpm', ['typecheck']],
      ['pnpm', ['test']],
      ['pnpm', ['run', 'check:version']],
    ];
    for (const [command, args] of checks) {
      process.stdout.write(`release: ${command} ${args.join(' ')}\n`);
      const code = await run(command, args);
      if (code !== 0) {
        await restoreAfterFailure();
        process.stderr.write('release: checks failed; restored release and generated files\n');
        process.exitCode = 1;
        return;
      }
    }
  } catch (error) {
    await restoreAfterFailure();
    throw error;
  }

  await git(['add', ...RELEASE_FILES]);
  await git(['commit', '-m', `chore(release): v${version}`]);
  await git(['tag', '-a', `v${version}`, '-m', `Moot v${version}`]);
  const branch = (await git(['rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim();

  process.stdout.write(`release: committed and tagged v${version}\n`);
  process.stdout.write(`  git push origin ${branch}\n`);
  process.stdout.write(`  git push origin v${version}\n`);
}

function isMain() {
  const entry = process.argv[1];
  return entry !== undefined && path.resolve(entry) === fileURLToPath(import.meta.url);
}

if (isMain()) {
  main().catch((error) => {
    process.stderr.write(`release: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
