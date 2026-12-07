#!/usr/bin/env node
// Checks that package.json and .claude-plugin/plugin.json carry the same valid
// version, and that CHANGELOG.md matches the tag state at HEAD.
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const RELEASE_HEADING_PATTERN = /^## \[([^\]]+)\](?: - (.*))?$/;
const UNRELEASED_PATTERN = /^## \[Unreleased\]\s*$/;

/** True for a version that follows the Semantic Versioning 2.0 grammar. */
export function isValidSemver(version) {
  return typeof version === 'string' && SEMVER_PATTERN.test(version);
}

function parseSemver(version) {
  if (!isValidSemver(version)) {
    throw new Error(`not a valid semver version: ${version}`);
  }
  const match = SEMVER_PATTERN.exec(version);
  return {
    major: match[1],
    minor: match[2],
    patch: match[3],
    prerelease: match[4] === undefined ? [] : match[4].split('.'),
  };
}

// Semver numeric identifiers never carry leading zeros, so length then
// lexicographic order equals numeric order without losing precision.
function compareNumericText(a, b) {
  if (a.length !== b.length) return a.length < b.length ? -1 : 1;
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function comparePrerelease(a, b) {
  if (a.length === 0 && b.length === 0) return 0;
  if (a.length === 0) return 1;
  if (b.length === 0) return -1;
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i += 1) {
    const left = a[i];
    const right = b[i];
    if (left === undefined) return -1;
    if (right === undefined) return 1;
    const leftNumeric = /^\d+$/.test(left);
    const rightNumeric = /^\d+$/.test(right);
    if (leftNumeric && rightNumeric) {
      const order = compareNumericText(left, right);
      if (order !== 0) return order;
    } else if (leftNumeric) {
      return -1;
    } else if (rightNumeric) {
      return 1;
    } else if (left !== right) {
      return left < right ? -1 : 1;
    }
  }
  return 0;
}

/** Semantic Versioning 2.0 precedence, ignoring build metadata. */
export function compareSemver(a, b) {
  const left = parseSemver(a);
  const right = parseSemver(b);
  for (const key of ['major', 'minor', 'patch']) {
    const order = compareNumericText(left[key], right[key]);
    if (order !== 0) return order;
  }
  return comparePrerelease(left.prerelease, right.prerelease);
}

/** True when the changelog has a "## [Unreleased]" section. */
export function hasUnreleasedSection(changelog) {
  return changelog.split(/\r?\n/).some((line) => UNRELEASED_PATTERN.test(line));
}

/** The first released "## [version] - date" heading, or null when there is none. */
export function firstReleasedHeading(changelog) {
  for (const line of changelog.split(/\r?\n/)) {
    const match = RELEASE_HEADING_PATTERN.exec(line);
    if (match !== null && match[1] !== 'Unreleased') return line;
  }
  return null;
}

/**
 * Pure version check. `headTags` is the list of tags pointing at HEAD; an empty
 * list means HEAD is untagged (or the repository has no commits yet).
 */
export function checkVersion({ packageVersion, pluginVersion, changelog, headTags }) {
  const errors = [];
  if (!isValidSemver(packageVersion)) {
    errors.push(`package.json version "${packageVersion}" is not valid semver`);
  }
  if (!isValidSemver(pluginVersion)) {
    errors.push(`.claude-plugin/plugin.json version "${pluginVersion}" is not valid semver`);
  }
  if (packageVersion !== pluginVersion) {
    errors.push(
      `package.json version "${packageVersion}" does not match plugin.json version "${pluginVersion}"`,
    );
  }

  const tagged = typeof packageVersion === 'string' && headTags.includes(`v${packageVersion}`);
  if (tagged) {
    const expectedPrefix = `## [${packageVersion}] - `;
    const heading = firstReleasedHeading(changelog);
    const date = heading?.startsWith(expectedPrefix) ? heading.slice(expectedPrefix.length) : '';
    if (
      heading === null ||
      !heading.startsWith(expectedPrefix) ||
      !/^\d{4}-\d{2}-\d{2}$/.test(date)
    ) {
      errors.push(
        `HEAD is tagged v${packageVersion}, so the first released changelog section must be "## [${packageVersion}] - YYYY-MM-DD"`,
      );
    }
  } else if (!hasUnreleasedSection(changelog)) {
    errors.push(
      'CHANGELOG.md has no "## [Unreleased]" section and HEAD is not tagged with the current version',
    );
  }

  return errors;
}

async function readHeadTags() {
  try {
    await execFileAsync('git', ['rev-parse', '--verify', 'HEAD'], { cwd: root });
  } catch {
    return [];
  }
  const { stdout } = await execFileAsync('git', ['tag', '--points-at', 'HEAD'], {
    cwd: root,
    encoding: 'utf8',
  });
  return stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
}

async function main() {
  const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
  const plugin = JSON.parse(
    await readFile(path.join(root, '.claude-plugin', 'plugin.json'), 'utf8'),
  );
  const changelog = await readFile(path.join(root, 'CHANGELOG.md'), 'utf8');
  const headTags = await readHeadTags();

  const errors = checkVersion({
    packageVersion: pkg.version,
    pluginVersion: plugin.version,
    changelog,
    headTags,
  });
  if (errors.length > 0) {
    for (const error of errors) process.stderr.write(`version-check: ${error}\n`);
    process.exitCode = 1;
    return;
  }

  const state = headTags.includes(`v${pkg.version}`)
    ? `HEAD is tagged v${pkg.version}`
    : 'HEAD is not tagged';
  process.stdout.write(`version-check: ${pkg.version}, ${state}, changelog consistent\n`);
}

function isMain() {
  const entry = process.argv[1];
  return entry !== undefined && path.resolve(entry) === fileURLToPath(import.meta.url);
}

if (isMain()) {
  main().catch((error) => {
    process.stderr.write(
      `version-check: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  });
}
