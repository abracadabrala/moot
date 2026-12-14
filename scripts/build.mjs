#!/usr/bin/env node
// Bundles src/cli.ts into dist/moot.js, writes the portable bin/moot launcher,
// copies the bundle to the engine the skill package ships, and writes the
// third-party notices for every package bundled into the engine.
// The launcher prefers MOOT_NODE, then `node` from PATH, so no build-machine
// path is ever embedded in published artifacts.
import { chmod, copyFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distDir = path.join(root, 'dist');
const binDir = path.join(root, 'bin');
const outfile = path.join(distDir, 'moot.js');
const launcher = path.join(binDir, 'moot');
const skillEngine = path.join(root, 'skills', 'moot', 'scripts', 'moot.mjs');
const noticesPath = path.join(root, 'THIRD_PARTY_NOTICES.md');
const NOTICE_MARKER = 'THIRD-PARTY NOTICES';

const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
if (typeof pkg.version !== 'string' || pkg.version === '') {
  throw new Error('package.json has no version');
}

const options = {
  absWorkingDir: root,
  entryPoints: [path.join(root, 'src', 'cli.ts')],
  outfile,
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'esm',
  sourcemap: false,
  legalComments: 'none',
  logLevel: 'warning',
  loader: { '.md': 'text' },
  define: { __MOOT_VERSION__: JSON.stringify(pkg.version) },
  banner: { js: '#!/usr/bin/env node' },
  metafile: true,
  write: false,
};

function packageFromInput(input) {
  const resolved = path.resolve(root, input);
  const parts = resolved.split(path.sep);
  let index = -1;
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    if (parts[i] === 'node_modules') {
      index = i;
      break;
    }
  }
  if (index < 0) return undefined;
  const first = parts[index + 1];
  if (first === undefined) return undefined;
  const nameParts = first.startsWith('@') ? [first, parts[index + 2]] : [first];
  if (nameParts.some((part) => part === undefined)) return undefined;
  return {
    name: nameParts.join('/'),
    dir: parts.slice(0, index + 1 + nameParts.length).join(path.sep),
  };
}

function licenseName(manifest, name) {
  if (typeof manifest.license === 'string' && manifest.license.trim() !== '') {
    return manifest.license.trim();
  }
  if (manifest.license && typeof manifest.license === 'object') {
    if (typeof manifest.license.type === 'string' && manifest.license.type !== '') {
      return manifest.license.type;
    }
  }
  if (Array.isArray(manifest.licenses)) {
    const names = manifest.licenses
      .map((entry) => (typeof entry === 'string' ? entry : entry?.type))
      .filter((entry) => typeof entry === 'string' && entry !== '');
    if (names.length > 0) return names.join(' OR ');
  }
  throw new Error(`bundled package ${name} has no license field`);
}

async function readLicenseText(dir, name) {
  const entries = await readdir(dir);
  const preferred = [
    'LICENSE',
    'LICENSE.md',
    'LICENSE.txt',
    'LICENCE',
    'LICENCE.md',
    'LICENCE.txt',
    'COPYING',
    'COPYING.md',
    'COPYING.txt',
  ];
  let fileName;
  for (const candidate of preferred) {
    fileName = entries.find((entry) => entry.toLowerCase() === candidate.toLowerCase());
    if (fileName !== undefined) break;
  }
  if (fileName === undefined) {
    fileName = entries.find((entry) => /^(licen[cs]e|copying)(\.|$)/i.test(entry));
  }
  if (fileName === undefined) {
    throw new Error(`bundled package ${name} has no LICENSE file`);
  }
  const text = (await readFile(path.join(dir, fileName), 'utf8')).replaceAll('\r\n', '\n').trim();
  if (text === '') {
    throw new Error(`bundled package ${name} has an empty ${fileName}`);
  }
  if (text.includes('*/')) {
    throw new Error(`bundled package ${name} has a license text with a block-comment terminator`);
  }
  return text;
}

async function collectNotices(metafile) {
  const cache = new Map();
  const packages = new Map();
  for (const input of Object.keys(metafile.inputs)) {
    const found = packageFromInput(input);
    if (found === undefined) continue;
    let info = cache.get(found.dir);
    if (info === undefined) {
      const manifest = JSON.parse(await readFile(path.join(found.dir, 'package.json'), 'utf8'));
      info = {
        name: manifest.name,
        version: manifest.version,
        license: licenseName(manifest, found.name),
        text: await readLicenseText(found.dir, found.name),
      };
      cache.set(found.dir, info);
    }
    packages.set(`${info.name}@${info.version}`, info);
  }
  if (packages.size === 0) {
    throw new Error('no bundled packages found in the esbuild metafile');
  }
  return [...packages.values()].sort(
    (a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version),
  );
}

function renderNotices(packages) {
  const sections = packages.map((pkg) =>
    [
      `## ${pkg.name} ${pkg.version}`,
      '',
      `License: ${pkg.license}`,
      '',
      '```text',
      pkg.text,
      '```',
    ].join('\n'),
  );
  return [
    '# Third-Party Notices',
    '',
    'Moot bundles the following third-party packages into the engine it ships.',
    'Each section names the package version, its license, and the license text',
    'distributed with that version.',
    '',
    sections.join('\n\n'),
    '',
  ].join('\n');
}

function renderNoticeComment(markdown) {
  return `/*\n${NOTICE_MARKER}\n\n${markdown}*/\n`;
}

await mkdir(distDir, { recursive: true });
await mkdir(binDir, { recursive: true });
await mkdir(path.dirname(skillEngine), { recursive: true });

// A bundle that needs node_modules cannot run from the plugin cache, so a
// failed bundle fails the build. There is deliberately no external fallback.
const result = await build(options);
const output = result.outputFiles?.find((file) => file.path === outfile);
if (output === undefined) {
  throw new Error(`esbuild did not produce ${path.relative(root, outfile)}`);
}

const packages = await collectNotices(result.metafile);
const notices = renderNotices(packages);
await writeFile(noticesPath, notices);
const bundle = `${output.text.endsWith('\n') ? output.text : `${output.text}\n`}${renderNoticeComment(notices)}`;
await writeFile(outfile, bundle);

// Portable POSIX shell: no dirname/readlink in the common path, so the
// launcher still works when PATH holds no tools at all. `readlink` is only
// needed when the launcher is invoked through a symlink.
const script = [
  '#!/bin/sh',
  '# Portable launcher for the moot CLI: resolve this script through symlinks,',
  '# then run dist/moot.js beside it.',
  'self=$0',
  'while [ -L "$self" ]; do',
  '  target=$(readlink "$self") || break',
  '  case $target in',
  '    /*) self=$target ;;',
  '    *)',
  '      case $self in',
  // biome-ignore lint/suspicious/noTemplateCurlyInString: POSIX parameter expansion
  '        */*) self=${self%/*}/$target ;;',
  '        *) self=$target ;;',
  '      esac',
  '      ;;',
  '  esac',
  'done',
  'case $self in',
  // biome-ignore lint/suspicious/noTemplateCurlyInString: POSIX parameter expansion
  '  */*) here=${self%/*} ;;',
  '  *) here=. ;;',
  'esac',
  'here=$(CDPATH= cd "$here" && pwd -P) || exit 1',
  '',
  '# Node choice: MOOT_NODE, then PATH. Never embed a build-machine path.',
  'if [ -n "$MOOT_NODE" ]; then',
  '  node_bin=$MOOT_NODE',
  'else',
  '  node_bin=$(command -v node 2>/dev/null) || node_bin=',
  'fi',
  '',
  'if [ -z "$node_bin" ] || [ ! -f "$node_bin" ] || [ ! -x "$node_bin" ]; then',
  "  printf '%s\\n' 'moot: node not found; install Node 20 or newer or set MOOT_NODE' >&2",
  '  exit 127',
  'fi',
  '',
  'exec "$node_bin" "$here/../dist/moot.js" "$@"',
  '',
].join('\n');
await writeFile(launcher, script);
await chmod(launcher, 0o755);

// The plugin ships this copy of the engine beside the committed launcher, so
// installing the skill needs no build step and no global command.
await copyFile(outfile, skillEngine);

process.stdout.write(
  `built ${path.relative(root, outfile)} and ${path.relative(root, launcher)}\n` +
    `wrote ${path.relative(root, skillEngine)}\n` +
    `wrote ${path.relative(root, noticesPath)} (${packages.length} bundled package(s))\n`,
);
