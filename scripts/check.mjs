#!/usr/bin/env node
// Zero-dependency repository checks for Moot:
// - .claude-plugin/plugin.json and .claude-plugin/marketplace.json validity
// - skills/moot/SKILL.md frontmatter, size budget, and reference coverage
// - relative Markdown links across docs and skill files
// - stale v0.2 engine artifacts
// - CHANGELOG.md consistency with .claude-plugin/plugin.json and git HEAD tags
import { execFile } from 'node:child_process';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const RELEASE_HEADING_PATTERN = /^## \[([^\]]+)\](?: - (.*))?$/;
const UNRELEASED_PATTERN = /^## \[Unreleased\]\s*$/;
const SCHEME_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

export const MAX_SKILL_LINES = 250;
export const MAX_SKILL_BYTES = 16384;

export const STALE_ARTIFACTS = [
  'moot_room',
  'moot_msg',
  'moot_file',
  'PROPOSE_DONE',
  'VERIFY_PASS',
  'VERIFY_REJECT',
  'ACK_STOP',
  'NEED_ACK',
  'PINGPONG_LIMIT',
  'CLAUDE_PLUGIN_ROOT',
  'moot.mjs',
  '@abracadabrala/moot',
  'docs/design/',
  'docs/architecture.md',
  'docs/usage.md',
  'docs/reference.md',
  'pnpm',
];

const ROOT_DOC_FILES = ['README.md', 'AGENTS.md', 'CONTRIBUTING.md', 'SECURITY.md'];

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
 * Pure version & changelog consistency check. `headTags` is the list of git
 * tags pointing at HEAD; an empty list means HEAD is untagged.
 */
export function checkVersion({ pluginVersion, changelog, headTags }) {
  const errors = [];
  if (!isValidSemver(pluginVersion)) {
    errors.push(`.claude-plugin/plugin.json version "${pluginVersion}" is not valid semver`);
  }

  const tagged = typeof pluginVersion === 'string' && headTags.includes(`v${pluginVersion}`);
  if (tagged) {
    const expectedPrefix = `## [${pluginVersion}] - `;
    const heading = firstReleasedHeading(changelog);
    const date = heading?.startsWith(expectedPrefix) ? heading.slice(expectedPrefix.length) : '';
    if (
      heading === null ||
      !heading.startsWith(expectedPrefix) ||
      !/^\d{4}-\d{2}-\d{2}$/.test(date)
    ) {
      errors.push(
        `HEAD is tagged v${pluginVersion}, so the first released changelog section must be "## [${pluginVersion}] - YYYY-MM-DD"`,
      );
    }
  } else if (!hasUnreleasedSection(changelog)) {
    errors.push(
      'CHANGELOG.md has no "## [Unreleased]" section and HEAD is not tagged with the current version',
    );
  }

  return errors;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Validates .claude-plugin/plugin.json fields and icon path. */
export function checkPluginManifest(plugin, { exists = () => true } = {}) {
  const errors = [];
  if (!isPlainObject(plugin)) {
    return ['.claude-plugin/plugin.json must be a JSON object'];
  }
  if (plugin.name !== 'moot') {
    errors.push(`.claude-plugin/plugin.json "name" must be "moot" (got ${JSON.stringify(plugin.name)})`);
  }
  if (!isValidSemver(plugin.version)) {
    errors.push(`.claude-plugin/plugin.json version "${plugin.version}" is not valid semver`);
  }
  if (typeof plugin.description !== 'string' || plugin.description.trim() === '') {
    errors.push('.claude-plugin/plugin.json must have a non-empty "description"');
  }
  if ('mcpServers' in plugin) {
    errors.push('.claude-plugin/plugin.json must not declare "mcpServers" (Moot is a pure skill)');
  }
  if (Array.isArray(plugin.keywords) && plugin.keywords.includes('mcp')) {
    errors.push('.claude-plugin/plugin.json "keywords" must not include "mcp"');
  }
  if (typeof plugin.icon !== 'string' || plugin.icon.trim() === '') {
    errors.push('.claude-plugin/plugin.json must declare a non-empty "icon" path');
  } else if (!exists(plugin.icon)) {
    errors.push(`.claude-plugin/plugin.json "icon" path does not exist: ${plugin.icon}`);
  }
  return errors;
}

/** Validates .claude-plugin/marketplace.json structure and moot plugin source. */
export function checkMarketplaceManifest(marketplace, { exists = () => true } = {}) {
  const errors = [];
  if (!isPlainObject(marketplace)) {
    return ['.claude-plugin/marketplace.json must be a JSON object'];
  }
  if (!Array.isArray(marketplace.plugins) || marketplace.plugins.length === 0) {
    return ['.claude-plugin/marketplace.json must declare a non-empty "plugins" array'];
  }
  const entry = marketplace.plugins.find((item) => isPlainObject(item) && item.name === 'moot');
  if (!entry) {
    errors.push('.claude-plugin/marketplace.json "plugins" must include an entry named "moot"');
    return errors;
  }
  if (typeof entry.source !== 'string' || entry.source.trim() === '') {
    errors.push('.claude-plugin/marketplace.json "moot" plugin must declare a non-empty "source"');
  } else if (!exists(entry.source)) {
    errors.push(`.claude-plugin/marketplace.json "moot" plugin source does not exist: ${entry.source}`);
  }
  return errors;
}

/** Validates skills/moot/SKILL.md YAML frontmatter and size limits. */
export function checkSkillFrontmatter(
  content,
  { maxLines = MAX_SKILL_LINES, maxBytes = MAX_SKILL_BYTES } = {},
) {
  const errors = [];
  const normalized = content.replaceAll('\r\n', '\n');
  const lineCount =
    normalized === ''
      ? 0
      : (normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized).split('\n').length;
  const byteLength = Buffer.byteLength(content, 'utf8');

  if (lineCount > maxLines) {
    errors.push(`skills/moot/SKILL.md has ${lineCount} lines (max ${maxLines})`);
  }
  if (byteLength > maxBytes) {
    errors.push(`skills/moot/SKILL.md is ${byteLength} bytes (max ${maxBytes})`);
  }

  const frontmatterMatch = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(normalized);
  if (frontmatterMatch === null) {
    errors.push('skills/moot/SKILL.md must start with YAML frontmatter delimited by "---"');
    return errors;
  }

  const frontmatter = frontmatterMatch[1];
  if (!/^name:\s*moot\s*$/m.test(frontmatter)) {
    errors.push('skills/moot/SKILL.md frontmatter must include "name: moot"');
  }

  const descMatch = /^description:(.*)$/m.exec(frontmatter);
  if (descMatch === null) {
    errors.push('skills/moot/SKILL.md frontmatter must include "description"');
  } else {
    const rawDesc = descMatch[1].trim();
    if (!/^"(?:[^"\\]|\\.)+"$/.test(rawDesc)) {
      errors.push(
        'skills/moot/SKILL.md frontmatter "description" must be a non-empty double-quoted string',
      );
    }
  }

  return errors;
}

/** Ensures every file in skills/moot/references/*.md is referenced by SKILL.md. */
export function checkSkillReferences(skillContent, referenceFiles) {
  const errors = [];
  if (referenceFiles.length === 0) {
    errors.push('skills/moot/references/ must contain at least one reference markdown file');
    return errors;
  }
  for (const filename of referenceFiles) {
    const escaped = filename.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(`references/${escaped}(?![A-Za-z0-9._-])`);
    if (!pattern.test(skillContent)) {
      errors.push(`skills/moot/references/${filename} is not referenced in skills/moot/SKILL.md`);
    }
  }
  return errors;
}

function findClosingTicks(line, start, count) {
  let i = start;
  while (i < line.length) {
    if (line[i] === '`') {
      let run = 0;
      while (i + run < line.length && line[i + run] === '`') run += 1;
      if (run === count) return i;
      i += run;
    } else {
      i += 1;
    }
  }
  return -1;
}

function stripInlineCode(line) {
  let out = '';
  let i = 0;
  while (i < line.length) {
    if (line[i] === '`') {
      let ticks = 0;
      while (i + ticks < line.length && line[i + ticks] === '`') ticks += 1;
      const close = findClosingTicks(line, i + ticks, ticks);
      if (close !== -1) {
        out += 'CODE';
        i = close + ticks;
        continue;
      }
      out += line.slice(i, i + ticks);
      i += ticks;
      continue;
    }
    out += line[i];
    i += 1;
  }
  return out;
}

function stripCodePreservingLines(markdown) {
  const lines = markdown.replaceAll('\r\n', '\n').split('\n');
  let fence = null;
  return lines.map((line) => {
    if (fence === null) {
      const open = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
      if (open !== null) {
        fence = { char: open[1][0], length: open[1].length };
        return '';
      }
      return stripInlineCode(line);
    }
    const closePattern = new RegExp(`^\\s{0,3}${fence.char}{${fence.length},}\\s*$`);
    if (closePattern.test(line)) {
      fence = null;
    }
    return '';
  });
}

function parseLinkTarget(raw) {
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  let target;
  if (trimmed.startsWith('<')) {
    const end = trimmed.indexOf('>');
    if (end === -1) return null;
    target = trimmed.slice(1, end).trim();
  } else {
    target = trimmed.split(/\s+/)[0];
  }
  if (target === '' || target.startsWith('#') || SCHEME_PATTERN.test(target)) {
    return null;
  }
  const withoutHash = target.split('#')[0].split('?')[0];
  if (withoutHash === '') return null;
  try {
    return decodeURIComponent(withoutHash);
  } catch {
    return withoutHash;
  }
}

/** Extracts relative Markdown link targets with 1-based line numbers. */
export function extractRelativeLinks(markdown) {
  const lines = stripCodePreservingLines(markdown);
  const links = [];
  const linkPattern = /!?\[(?:[^[\]]|\[[^\]]*\])*\]\(([^)\n]+)\)/g;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    linkPattern.lastIndex = 0;
    let match = linkPattern.exec(line);
    while (match !== null) {
      const rawTarget = match[1].trim();
      const targetPath = parseLinkTarget(rawTarget);
      if (targetPath !== null) {
        links.push({ line: index + 1, rawTarget, targetPath });
      }
      match = linkPattern.exec(line);
    }
  }
  return links;
}

function isInsideRoot(rootDir, targetPath) {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Validates relative Markdown links across the provided files. */
export function checkMarkdownLinks(files, { rootDir, exists }) {
  const errors = [];
  for (const file of files) {
    const fileDir = path.dirname(path.resolve(rootDir, file.path));
    for (const link of extractRelativeLinks(file.content)) {
      const resolved = path.resolve(fileDir, link.targetPath);
      if (!isInsideRoot(rootDir, resolved)) {
        errors.push(
          `${file.path}:${link.line}: relative link escapes repository root ("${link.rawTarget}")`,
        );
      } else if (!exists(resolved)) {
        errors.push(`${file.path}:${link.line}: broken relative link "${link.rawTarget}"`);
      }
    }
  }
  return errors;
}

/** Scans active files for stale v0.2 engine artifacts. */
export function checkStaleArtifacts(files, patterns = STALE_ARTIFACTS) {
  const errors = [];
  for (const file of files) {
    const lines = file.content.replaceAll('\r\n', '\n').split('\n');
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      for (const token of patterns) {
        if (line.includes(token)) {
          errors.push(`${file.path}:${index + 1}: stale v0.2 artifact "${token}"`);
        }
      }
    }
  }
  return errors;
}

async function pathExists(targetPath) {
  try {
    await stat(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function walkFiles(dir, { extension = null } = {}) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const results = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await walkFiles(full, { extension })));
    } else if (entry.isFile() && (extension === null || entry.name.endsWith(extension))) {
      results.push(full);
    }
  }
  return results.sort();
}

async function readHeadTags(rootDir) {
  try {
    await execFileAsync('git', ['rev-parse', '--verify', 'HEAD'], { cwd: rootDir });
  } catch {
    return [];
  }
  const { stdout } = await execFileAsync('git', ['tag', '--points-at', 'HEAD'], {
    cwd: rootDir,
    encoding: 'utf8',
  });
  return stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
}

async function readJsonFile(filePath, label, errors) {
  let text;
  try {
    text = await readFile(filePath, 'utf8');
  } catch {
    errors.push(`missing required file: ${label}`);
    return { text: null, data: null };
  }
  try {
    return { text, data: JSON.parse(text) };
  } catch (error) {
    errors.push(
      `${label} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
    return { text, data: null };
  }
}

/** Runs the full repository validation suite against rootDir. */
export async function runChecks(rootDir = root, options = {}) {
  const errors = [];
  const resolvedRoot = path.resolve(rootDir);

  const pluginRel = '.claude-plugin/plugin.json';
  const marketplaceRel = '.claude-plugin/marketplace.json';
  const pluginRead = await readJsonFile(path.join(resolvedRoot, pluginRel), pluginRel, errors);
  const marketplaceRead = await readJsonFile(
    path.join(resolvedRoot, marketplaceRel),
    marketplaceRel,
    errors,
  );

  // Pre-compute existence of referenced manifest paths asynchronously.
  const existingPaths = new Set();
  const probePath = async (rel) => {
    if (typeof rel !== 'string' || rel.trim() === '') return;
    const resolved = path.resolve(resolvedRoot, rel);
    if (isInsideRoot(resolvedRoot, resolved) && (await pathExists(resolved))) {
      existingPaths.add(rel);
    }
  };
  if (isPlainObject(pluginRead.data)) {
    await probePath(pluginRead.data.icon);
  }
  if (isPlainObject(marketplaceRead.data) && Array.isArray(marketplaceRead.data.plugins)) {
    for (const item of marketplaceRead.data.plugins) {
      if (isPlainObject(item) && item.name === 'moot') {
        await probePath(item.source);
      }
    }
  }

  if (pluginRead.data !== null) {
    errors.push(...checkPluginManifest(pluginRead.data, { exists: (p) => existingPaths.has(p) }));
  }
  if (marketplaceRead.data !== null) {
    errors.push(
      ...checkMarketplaceManifest(marketplaceRead.data, { exists: (p) => existingPaths.has(p) }),
    );
  }

  // Skill frontmatter and reference card coverage.
  const skillRel = 'skills/moot/SKILL.md';
  const skillFull = path.join(resolvedRoot, skillRel);
  let skillContent = null;
  try {
    skillContent = await readFile(skillFull, 'utf8');
    errors.push(...checkSkillFrontmatter(skillContent));
  } catch {
    errors.push(`missing required file: ${skillRel}`);
  }

  const refsDir = path.join(resolvedRoot, 'skills', 'moot', 'references');
  let referenceFiles = [];
  try {
    const entries = await readdir(refsDir, { withFileTypes: true });
    referenceFiles = entries
      .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
      .map((entry) => entry.name)
      .sort();
  } catch {
    // Handled below by checkSkillReferences.
  }
  if (skillContent !== null) {
    errors.push(...checkSkillReferences(skillContent, referenceFiles));
  }

  // Collect Markdown files for link checking.
  const markdownAbsPaths = new Set();
  for (const rel of ROOT_DOC_FILES) {
    const full = path.join(resolvedRoot, rel);
    if (await pathExists(full)) {
      markdownAbsPaths.add(full);
    } else {
      errors.push(`missing required file: ${rel}`);
    }
  }
  for (const full of await walkFiles(path.join(resolvedRoot, 'docs'), { extension: '.md' })) {
    markdownAbsPaths.add(full);
  }
  for (const full of await walkFiles(path.join(resolvedRoot, 'skills', 'moot'), {
    extension: '.md',
  })) {
    markdownAbsPaths.add(full);
  }

  const markdownFiles = [];
  for (const full of [...markdownAbsPaths].sort()) {
    const rel = path.relative(resolvedRoot, full).split(path.sep).join('/');
    markdownFiles.push({ path: rel, content: await readFile(full, 'utf8') });
  }

  // Pre-compute link target existence so checkMarkdownLinks stays synchronous and pure.
  const existingTargets = new Set();
  for (const file of markdownFiles) {
    const fileDir = path.dirname(path.resolve(resolvedRoot, file.path));
    for (const link of extractRelativeLinks(file.content)) {
      const resolved = path.resolve(fileDir, link.targetPath);
      if (isInsideRoot(resolvedRoot, resolved) && (await pathExists(resolved))) {
        existingTargets.add(resolved);
      }
    }
  }
  errors.push(
    ...checkMarkdownLinks(markdownFiles, {
      rootDir: resolvedRoot,
      exists: (resolved) => existingTargets.has(resolved),
    }),
  );

  // Collect active files for stale v0.2 artifact scan (excluding CHANGELOG.md and scripts/).
  const scanFiles = [...markdownFiles];
  if (pluginRead.text !== null) scanFiles.push({ path: pluginRel, content: pluginRead.text });
  if (marketplaceRead.text !== null) {
    scanFiles.push({ path: marketplaceRel, content: marketplaceRead.text });
  }
  for (const full of await walkFiles(path.join(resolvedRoot, '.github'))) {
    const rel = path.relative(resolvedRoot, full).split(path.sep).join('/');
    scanFiles.push({ path: rel, content: await readFile(full, 'utf8') });
  }
  errors.push(...checkStaleArtifacts(scanFiles));

  // Changelog and git tag consistency.
  const changelogPath = path.join(resolvedRoot, 'CHANGELOG.md');
  let changelog = null;
  try {
    changelog = await readFile(changelogPath, 'utf8');
  } catch {
    errors.push('missing required file: CHANGELOG.md');
  }
  const headTags = options.headTags ?? (await readHeadTags(resolvedRoot));
  if (changelog !== null && isPlainObject(pluginRead.data) && isValidSemver(pluginRead.data.version)) {
    errors.push(
      ...checkVersion({
        pluginVersion: pluginRead.data.version,
        changelog,
        headTags,
      }),
    );
  }

  return {
    errors,
    version: isPlainObject(pluginRead.data) ? pluginRead.data.version : null,
    checkedFiles: scanFiles.length,
    headTags,
  };
}

async function main() {
  const result = await runChecks(root);
  if (result.errors.length > 0) {
    for (const error of result.errors) {
      process.stderr.write(`check: ${error}\n`);
    }
    process.exitCode = 1;
    return;
  }

  const tagState =
    result.version !== null && result.headTags.includes(`v${result.version}`)
      ? `HEAD tagged v${result.version}`
      : 'HEAD untagged';
  process.stdout.write(
    `check: ok (version ${result.version}, ${tagState}, ${result.checkedFiles} files verified)\n`,
  );
}

function isMain() {
  const entry = process.argv[1];
  return entry !== undefined && path.resolve(entry) === fileURLToPath(import.meta.url);
}

if (isMain()) {
  main().catch((error) => {
    process.stderr.write(`check: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
