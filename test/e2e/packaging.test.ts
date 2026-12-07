import { spawn } from 'node:child_process';
import {
  chmod,
  cp,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { checkEnginePins, PINNED_ENGINE_FILES } from '../../scripts/check-version.mjs';
import { repoRootDir, useTempHome } from '../helpers';

useTempHome();

const scratchDirs: string[] = [];

afterEach(async () => {
  const dirs = scratchDirs.splice(0);
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function scratchDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  scratchDirs.push(dir);
  return dir;
}

interface PluginManifest {
  name?: unknown;
  version?: unknown;
  author?: { name?: unknown };
  icon?: unknown;
  skills?: unknown;
  mcpServers?: Record<string, { command?: unknown; args?: unknown }>;
}

interface MarketplaceManifest {
  name?: unknown;
  owner?: { name?: unknown };
  plugins?: { name?: unknown; source?: unknown }[];
}

interface PackageManifest {
  name?: string;
  version?: string;
  bin?: Record<string, unknown>;
  files?: string[];
  scripts?: Record<string, unknown>;
  dependencies?: Record<string, unknown>;
  devDependencies?: Record<string, unknown>;
  publishConfig?: { access?: unknown };
  repository?: { type?: unknown; url?: unknown };
  homepage?: unknown;
  bugs?: { url?: unknown };
}

async function readJson<T>(file: string): Promise<T> {
  return JSON.parse(await readFile(file, 'utf8')) as T;
}

function skillName(markdown: string): string | undefined {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown);
  const line = frontmatter?.[1]?.split(/\r?\n/).find((entry) => entry.startsWith('name:'));
  return line?.slice('name:'.length).trim();
}

/** Every `from "..."` specifier in the built bundle. */
function moduleSpecifiers(bundle: string): string[] {
  return [
    ...new Set([...bundle.matchAll(/from\s+"([^"]+)"/g)].map((match) => match[1] ?? '')),
  ].sort();
}

test('plugin and marketplace manifests describe the moot skill and MCP server', async () => {
  const root = repoRootDir();
  const plugin = await readJson<PluginManifest>(path.join(root, '.claude-plugin', 'plugin.json'));
  const marketplace = await readJson<MarketplaceManifest>(
    path.join(root, '.claude-plugin', 'marketplace.json'),
  );
  const pkg = await readJson<PackageManifest>(path.join(root, 'package.json'));

  expect(plugin.name).toBe('moot');
  expect(marketplace.name).toBe('moot');
  expect(plugin.version).toBe(pkg.version);
  expect(plugin).not.toHaveProperty('skills');

  const mcp = plugin.mcpServers?.moot;
  expect(mcp?.command).toBe('npx');
  expect(mcp?.args).toEqual(['-y', `@abracadabrala/moot@${pkg.version}`, 'mcp']);

  const skill = await readFile(path.join(root, 'skills', 'moot', 'SKILL.md'), 'utf8');
  expect(skillName(skill)).toBe('moot');

  const authorName = plugin.author?.name;
  const ownerName = marketplace.owner?.name;
  expect(typeof authorName).toBe('string');
  expect(authorName).not.toBe('');
  expect(authorName).toBe(ownerName);
  expect(marketplace.name).toBe(plugin.name);

  const entries = marketplace.plugins ?? [];
  expect(entries).toHaveLength(1);
  expect(entries[0]?.name).toBe(plugin.name);
  expect(entries[0]?.source).toBe('./');
});

test('package.json publishes the built engine and the skill text to npm', async () => {
  const pkg = await readJson<PackageManifest>(path.join(repoRootDir(), 'package.json'));

  expect(pkg.name).toBe('@abracadabrala/moot');
  expect(pkg.publishConfig?.access).toBe('public');
  expect(pkg.repository).toEqual({
    type: 'git',
    url: 'git+https://github.com/abracadabrala/moot.git',
  });
  expect(pkg.homepage).toBe('https://github.com/abracadabrala/moot#readme');
  expect(pkg.bugs?.url).toBe('https://github.com/abracadabrala/moot/issues');
  expect(pkg.bin?.moot).toBeTruthy();
  expect(pkg.files).toEqual(['dist', 'bin', 'README.md']);
  expect(pkg.files).not.toContain('skills');
  expect(pkg.files).not.toContain('THIRD_PARTY_NOTICES.md');
  expect(pkg.scripts?.prepack).toBe('pnpm build');
});

test('@modelcontextprotocol/sdk is a runtime dependency, not a dev dependency', async () => {
  const pkg = await readJson<PackageManifest>(path.join(repoRootDir(), 'package.json'));

  expect(pkg.dependencies?.['@modelcontextprotocol/sdk']).toBeTruthy();
  expect(pkg.devDependencies?.['@modelcontextprotocol/sdk']).toBeUndefined();
});

test('the repository ships no generated engine and no notices file', async () => {
  const root = repoRootDir();

  expect((await readdir(path.join(root, 'skills', 'moot'))).sort()).toEqual(['SKILL.md']);
  expect(await stat(path.join(root, 'THIRD_PARTY_NOTICES.md')).catch(() => null)).toBeNull();
});

test('dist/moot.js keeps the MCP SDK as external imports and carries no notices', async () => {
  const bundle = await readFile(path.join(repoRootDir(), 'dist', 'moot.js'), 'utf8');
  const specifiers = moduleSpecifiers(bundle);

  const sdk = specifiers.filter((specifier) => specifier.startsWith('@modelcontextprotocol/sdk'));
  expect(sdk).toEqual([
    '@modelcontextprotocol/sdk/server/index.js',
    '@modelcontextprotocol/sdk/server/stdio.js',
    '@modelcontextprotocol/sdk/types.js',
  ]);
  expect(specifiers.filter((specifier) => !specifier.startsWith('node:')).sort()).toEqual(sdk);
  expect(bundle).not.toContain('THIRD-PARTY NOTICES');
});

test('every engine start the plugin or the skill triggers pins the package version', async () => {
  const root = repoRootDir();
  const pkg = await readJson<PackageManifest>(path.join(root, 'package.json'));
  expect(typeof pkg.version).toBe('string');

  const files: Record<string, string> = {};
  for (const relative of PINNED_ENGINE_FILES) {
    files[relative] = await readFile(path.join(root, relative), 'utf8');
  }
  expect(checkEnginePins({ packageVersion: pkg.version ?? '', files })).toEqual([]);
});

test('assets/brand holds the six brand files and the plugin icon exists', async () => {
  const root = repoRootDir();
  const plugin = await readJson<PluginManifest>(path.join(root, '.claude-plugin', 'plugin.json'));
  const marketplace = await readJson<MarketplaceManifest>(
    path.join(root, '.claude-plugin', 'marketplace.json'),
  );

  expect((await readdir(path.join(root, 'assets', 'brand'))).sort()).toEqual([
    'icon-light-512.png',
    'logo-dark-1200.png',
    'logo-dark.svg',
    'logo-light-1200.png',
    'logo-light.svg',
    'social-preview.png',
  ]);

  expect(plugin.icon).toBe('./assets/brand/icon-light-512.png');
  const icon = await stat(path.resolve(root, String(plugin.icon)));
  expect(icon.isFile()).toBe(true);
  expect(icon.size).toBeGreaterThan(0);
  // The validator reports an icon in marketplace.json as an unknown field.
  expect(marketplace).not.toHaveProperty('icon');
});

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runLauncher(file: string, env: NodeJS.ProcessEnv): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, ['--version'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 15000);
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

function envWithoutMootNode(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.MOOT_NODE;
  return env;
}

/** A `node` on PATH that is clearly not the build-time binary. */
async function fakeNode(dir: string): Promise<void> {
  const file = path.join(dir, 'node');
  await writeFile(file, '#!/bin/sh\nexit 42\n', 'utf8');
  await chmod(file, 0o755);
}

test('the launcher runs from the package layout and picks node in order', async () => {
  const root = repoRootDir();
  const layout = await scratchDir('moot-launcher-');
  await cp(path.join(root, 'bin'), path.join(layout, 'bin'), { recursive: true });
  await cp(path.join(root, 'dist'), path.join(layout, 'dist'), { recursive: true });
  // moot --version reads package.json beside dist/, so ship it like npm does.
  await cp(path.join(root, 'package.json'), path.join(layout, 'package.json'));
  // npm installs the runtime dependency beside the package.
  await symlink(path.join(root, 'node_modules'), path.join(layout, 'node_modules'), 'dir');
  const launcher = path.join(layout, 'bin', 'moot');
  await chmod(launcher, 0o755);
  const version = (await readJson<PackageManifest>(path.join(root, 'package.json'))).version;
  expect(typeof version).toBe('string');

  const direct = await runLauncher(launcher, envWithoutMootNode());
  expect(direct.code, direct.stderr).toBe(0);
  expect(direct.stdout.trim()).toBe(version);

  const linkDir = await scratchDir('moot-link-');
  const link = path.join(linkDir, 'moot');
  await symlink(launcher, link);
  const linked = await runLauncher(link, envWithoutMootNode());
  expect(linked.code, linked.stderr).toBe(0);
  expect(linked.stdout.trim()).toBe(version);

  const emptyPath = await scratchDir('moot-empty-path-');
  const viaEnv = await runLauncher(launcher, {
    ...envWithoutMootNode(),
    MOOT_NODE: process.execPath,
    PATH: emptyPath,
  });
  expect(viaEnv.code, viaEnv.stderr).toBe(0);
  expect(viaEnv.stdout.trim()).toBe(version);

  // PATH wins over the build-time binary: the fake node runs instead.
  const fakeDir = await scratchDir('moot-fake-node-');
  await fakeNode(fakeDir);
  const viaPath = await runLauncher(launcher, {
    ...envWithoutMootNode(),
    PATH: fakeDir,
  });
  expect(viaPath.code).toBe(42);
  expect(viaPath.stdout).toBe('');

  const missing = await runLauncher(launcher, {
    ...envWithoutMootNode(),
    MOOT_NODE: '/nonexistent/node',
    PATH: emptyPath,
  });
  expect(missing.code).toBe(127);
  expect(missing.stderr.trim()).toBe(
    'moot: node not found; install Node 20 or newer or set MOOT_NODE',
  );
  expect(missing.stderr.trim().split('\n')).toHaveLength(1);
});
