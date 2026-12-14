import { spawn } from 'node:child_process';
import { chmod, cp, mkdtemp, readFile, rm, stat, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { build } from 'esbuild';
import { afterEach, expect, test } from 'vitest';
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
  publishConfig?: { access?: unknown };
  bin?: Record<string, unknown>;
  files?: string[];
  scripts?: Record<string, unknown>;
  dependencies?: Record<string, unknown>;
  devDependencies?: Record<string, unknown>;
}

async function readJson<T>(file: string): Promise<T> {
  return JSON.parse(await readFile(file, 'utf8')) as T;
}

function packageNameFromInput(input: string): string | undefined {
  const marker = input.lastIndexOf('node_modules/');
  if (marker < 0) return undefined;
  const segments = input.slice(marker + 'node_modules/'.length).split('/');
  const first = segments[0];
  if (first === undefined) return undefined;
  if (!first.startsWith('@')) return first;
  const second = segments[1];
  return second === undefined ? undefined : `${first}/${second}`;
}

async function bundledPackageNames(): Promise<string[]> {
  const root = repoRootDir();
  const result = await build({
    entryPoints: [path.join(root, 'src', 'cli.ts')],
    absWorkingDir: root,
    bundle: true,
    write: false,
    metafile: true,
    platform: 'node',
    target: 'node20',
    format: 'esm',
    legalComments: 'none',
    logLevel: 'silent',
    loader: { '.md': 'text' },
  });
  const names = new Set<string>();
  for (const input of Object.keys(result.metafile?.inputs ?? {})) {
    const name = packageNameFromInput(input);
    if (name !== undefined) names.add(name);
  }
  return [...names].sort();
}

function skillName(markdown: string): string | undefined {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown);
  const line = frontmatter?.[1]?.split(/\r?\n/).find((entry) => entry.startsWith('name:'));
  return line?.slice('name:'.length).trim();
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
  // biome-ignore lint/suspicious/noTemplateCurlyInString: the plugin root placeholder is literal
  expect(mcp?.command).toBe('${CLAUDE_PLUGIN_ROOT}/skills/moot/scripts/moot');
  expect(mcp?.args).toEqual(['mcp']);

  const launcher = path.join(root, 'skills', 'moot', 'scripts', 'moot');
  const launcherStat = await stat(launcher);
  expect(launcherStat.isFile()).toBe(true);
  expect(launcherStat.mode & 0o111).not.toBe(0);

  const skill = await readFile(path.join(root, 'skills', 'moot', 'SKILL.md'), 'utf8');
  expect(skillName(skill)).toBe('moot');

  const authorName = plugin.author?.name;
  const ownerName = marketplace.owner?.name;
  expect(typeof authorName).toBe('string');
  expect(authorName).not.toBe('');
  expect(authorName).toBe(ownerName);

  const entries = marketplace.plugins ?? [];
  expect(entries).toHaveLength(1);
  expect(entries[0]?.name).toBe(plugin.name);
  expect(entries[0]?.source).toBe('./');
});

test('package.json ships the built CLI and the skill', async () => {
  const pkg = await readJson<PackageManifest>(path.join(repoRootDir(), 'package.json'));

  expect(pkg.name).toBe('@abracadabrala/moot');
  expect(pkg.publishConfig?.access).toBe('public');
  expect(pkg.bin?.moot).toBeTruthy();
  expect(pkg.files).toEqual(
    expect.arrayContaining(['dist', 'bin', 'skills', 'THIRD_PARTY_NOTICES.md']),
  );
  expect(pkg.files).not.toContain('skill');
  expect(pkg.scripts?.prepack).toBe('pnpm build');
});

test('package.json declares no runtime dependencies', async () => {
  const pkg = await readJson<PackageManifest>(path.join(repoRootDir(), 'package.json'));

  expect(pkg).not.toHaveProperty('dependencies');
  expect(pkg.devDependencies?.['@modelcontextprotocol/sdk']).toBeTruthy();
});

test('the shipped engine imports only node builtins', async () => {
  const root = repoRootDir();
  const result = await build({
    entryPoints: [path.join(root, 'skills', 'moot', 'scripts', 'moot.mjs')],
    absWorkingDir: root,
    bundle: true,
    write: false,
    metafile: true,
    packages: 'external',
    platform: 'node',
    target: 'node20',
    format: 'esm',
    logLevel: 'silent',
  });
  const outputs = Object.values(result.metafile?.outputs ?? {});
  expect(outputs).toHaveLength(1);
  const imports = outputs[0]?.imports ?? [];
  expect(imports.length).toBeGreaterThan(0);
  expect(imports.filter((entry) => !entry.path.startsWith('node:'))).toEqual([]);
});

test('third-party notices cover every bundled package', async () => {
  const root = repoRootDir();
  const notices = await readFile(path.join(root, 'THIRD_PARTY_NOTICES.md'), 'utf8');
  const bundle = await readFile(path.join(root, 'skills', 'moot', 'scripts', 'moot.mjs'), 'utf8');
  const names = await bundledPackageNames();
  expect(names.length).toBeGreaterThan(0);

  for (const name of names) {
    expect(notices).toContain(`## ${name} `);
    expect(bundle).toContain(`## ${name} `);
  }
  for (const devTool of ['@biomejs/biome', 'esbuild', 'typescript', 'vitest']) {
    expect(notices).not.toContain(`## ${devTool} `);
  }
  expect(bundle).toContain('\n/*\nTHIRD-PARTY NOTICES\n');
});

test('the shipped engine is a byte-identical copy of the build', async () => {
  const root = repoRootDir();
  const built = await readFile(path.join(root, 'dist', 'moot.js'));
  const shipped = await readFile(path.join(root, 'skills', 'moot', 'scripts', 'moot.mjs'));
  expect(shipped.equals(built)).toBe(true);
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

test('the committed launcher runs the shipped engine from any location and node source', async () => {
  const root = repoRootDir();
  const launcher = path.join(root, 'skills', 'moot', 'scripts', 'moot');
  const version = (await readJson<PackageManifest>(path.join(root, 'package.json'))).version;
  expect(typeof version).toBe('string');

  const direct = await runLauncher(launcher, envWithoutMootNode());
  expect(direct.code, direct.stderr).toBe(0);
  expect(direct.stdout.trim()).toBe(version);

  const linkDir = await scratchDir('moot-skill-link-');
  const link = path.join(linkDir, 'moot');
  await symlink(launcher, link);
  const linked = await runLauncher(link, envWithoutMootNode());
  expect(linked.code, linked.stderr).toBe(0);
  expect(linked.stdout.trim()).toBe(version);

  const emptyPath = await scratchDir('moot-skill-empty-path-');
  const viaEnv = await runLauncher(launcher, {
    ...envWithoutMootNode(),
    MOOT_NODE: process.execPath,
    PATH: emptyPath,
  });
  expect(viaEnv.code, viaEnv.stderr).toBe(0);
  expect(viaEnv.stdout.trim()).toBe(version);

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

test('the launcher runs from any location and node source', async () => {
  const root = repoRootDir();
  const layout = await scratchDir('moot-launcher-');
  await cp(path.join(root, 'bin'), path.join(layout, 'bin'), { recursive: true });
  await cp(path.join(root, 'dist'), path.join(layout, 'dist'), { recursive: true });
  // moot --version reads package.json beside dist/, so ship it like npm does.
  await cp(path.join(root, 'package.json'), path.join(layout, 'package.json'));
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

test('bin/moot has no embedded build-machine node path and bundled --version works standalone', async () => {
  const root = repoRootDir();
  const launcherText = await readFile(path.join(root, 'bin', 'moot'), 'utf8');
  expect(launcherText).not.toContain('built_node');
  expect(launcherText).not.toContain(os.homedir());

  const isolated = await scratchDir('moot-standalone-');
  const standalone = path.join(isolated, 'moot.mjs');
  await cp(path.join(root, 'skills', 'moot', 'scripts', 'moot.mjs'), standalone);
  const pkgVersion = (await readJson<PackageManifest>(path.join(root, 'package.json'))).version;

  const res = await new Promise<RunResult>((resolve, reject) => {
    const child = spawn(process.execPath, [standalone, '--version'], {
      env: envWithoutMootNode(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (c: string) => {
      stdout += c;
    });
    child.stderr?.on('data', (c: string) => {
      stderr += c;
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
  expect(res.code, res.stderr).toBe(0);
  expect(res.stdout.trim()).toBe(pkgVersion);
});
