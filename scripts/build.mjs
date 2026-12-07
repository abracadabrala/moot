#!/usr/bin/env node
// Bundles src/cli.ts into dist/moot.js, keeps the MCP SDK external so npm
// installs it as a runtime dependency, and writes the portable bin/moot
// launcher. The launcher prefers MOOT_NODE, then `node` from PATH, then the
// node binary used at build time as a last resort.
import { chmod, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distDir = path.join(root, 'dist');
const binDir = path.join(root, 'bin');
const outfile = path.join(distDir, 'moot.js');
const launcher = path.join(binDir, 'moot');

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
  banner: { js: '#!/usr/bin/env node' },
  external: ['@modelcontextprotocol/sdk', '@modelcontextprotocol/sdk/*'],
};

await mkdir(distDir, { recursive: true });
await mkdir(binDir, { recursive: true });
await build(options);

const quoteForShell = (value) => `'${value.replaceAll("'", "'\\''")}'`;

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
  '# Node choice: MOOT_NODE, then node from PATH, then the build-time binary.',
  `built_node=${quoteForShell(process.execPath)}`,
  'if [ -n "$MOOT_NODE" ]; then',
  '  node_bin=$MOOT_NODE',
  'else',
  '  node_bin=$(command -v node 2>/dev/null) || node_bin=',
  '  if [ -z "$node_bin" ] && [ -f "$built_node" ] && [ -x "$built_node" ]; then',
  '    node_bin=$built_node',
  '  fi',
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

process.stdout.write(
  `built ${path.relative(root, outfile)} and ${path.relative(root, launcher)}\n`,
);
