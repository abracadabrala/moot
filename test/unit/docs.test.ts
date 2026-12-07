import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { expect, test } from 'vitest';
import { repoRootDir } from '../helpers';

const DESIGN_FILES = [
  '01-repository-rules.md',
  '02-layout.md',
  '03-toolchain-and-build.md',
  '04-conventions.md',
  '05-data-model.md',
  '06-core-modules.md',
  '07-state-machine.md',
  '08-wake-rules.md',
  '09-commands-and-output.md',
  '10-mcp-server.md',
  '11-static-texts.md',
  '12-security-rules.md',
  '13-tests-and-acceptance.md',
  '14-decisions.md',
] as const;

const TOP_LEVEL_FILES = [
  'README.md',
  'AGENTS.md',
  'CONTRIBUTING.md',
  'SECURITY.md',
  'CODE_OF_CONDUCT.md',
  'CHANGELOG.md',
];

const LINK = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;

function linkTargets(markdown: string): string[] {
  return [...markdown.matchAll(LINK)].map((match) => match[1] ?? '');
}

/** GitHub anchor: lowercase, drop punctuation except hyphens, spaces to hyphens. */
function anchorOf(heading: string): string {
  return heading
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/`/g, '')
    .toLowerCase()
    .replace(/[^\w\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-');
}

/** ATX headings outside fenced code blocks. */
function headings(markdown: string): string[] {
  const found: string[] = [];
  let inFence = false;
  for (const line of markdown.split(/\r?\n/)) {
    if (/^\s*(?:```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = /^#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (match !== null) found.push(match[1] ?? '');
  }
  return found;
}

/** Every anchor GitHub would generate, duplicates suffixed -1, -2, ... in order. */
function anchorsOf(markdown: string): Set<string> {
  const seen = new Map<string, number>();
  const anchors = new Set<string>();
  for (const heading of headings(markdown)) {
    const base = anchorOf(heading);
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    anchors.add(count === 0 ? base : `${base}-${count}`);
  }
  return anchors;
}

interface ResolvedLink {
  file: string;
  fragment: string | null;
}

/** Resolves a Markdown link target; null for an external one. */
function resolveLink(fromFile: string, target: string): ResolvedLink | null {
  if (/^(?:https?|mailto):/i.test(target)) return null;
  const hash = target.indexOf('#');
  const pathPart = hash < 0 ? target : target.slice(0, hash);
  const fragmentPart = hash < 0 ? null : target.slice(hash + 1);
  const unwrapped =
    pathPart.startsWith('<') && pathPart.endsWith('>') ? pathPart.slice(1, -1) : pathPart;
  let decoded = unwrapped;
  try {
    decoded = decodeURIComponent(unwrapped);
  } catch {
    // keep the raw target
  }
  const file = decoded === '' ? fromFile : path.resolve(path.dirname(fromFile), decoded);
  let fragment: string | null = null;
  if (fragmentPart !== null && fragmentPart !== '') {
    try {
      fragment = decodeURIComponent(fragmentPart);
    } catch {
      fragment = fragmentPart;
    }
  }
  return { file, fragment };
}

async function markdownFilesBelow(dir: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await markdownFilesBelow(full)));
      continue;
    }
    if (entry.isFile() && entry.name.endsWith('.md')) files.push(full);
  }
  return files;
}

test('every relative Markdown link in the documentation resolves to a file', async () => {
  const root = repoRootDir();
  const files = [
    ...TOP_LEVEL_FILES.map((relative) => path.join(root, relative)),
    ...(await markdownFilesBelow(path.join(root, 'docs'))),
    ...(await markdownFilesBelow(path.join(root, '.github'))),
  ];

  for (const file of files) {
    const markdown = await readFile(file, 'utf8');
    for (const target of linkTargets(markdown)) {
      const resolved = resolveLink(file, target);
      if (resolved === null) continue;
      const info = await stat(resolved.file).catch(() => null);
      expect(info?.isFile(), `${path.relative(root, file)}: ${target}`).toBe(true);
    }
  }
});

test('every fragment link into a file in this repository matches a heading anchor', async () => {
  const root = repoRootDir();
  const files = [
    ...TOP_LEVEL_FILES.map((relative) => path.join(root, relative)),
    ...(await markdownFilesBelow(path.join(root, 'docs'))),
    ...(await markdownFilesBelow(path.join(root, '.github'))),
  ];

  let checked = 0;
  for (const file of files) {
    const markdown = await readFile(file, 'utf8');
    for (const target of linkTargets(markdown)) {
      const resolved = resolveLink(file, target);
      if (resolved === null || resolved.fragment === null) continue;
      if (!resolved.file.endsWith('.md')) continue;
      const targetMarkdown = await readFile(resolved.file, 'utf8');
      expect(
        anchorsOf(targetMarkdown).has(resolved.fragment),
        `${path.relative(root, file)}: ${target} has no heading with the anchor #${resolved.fragment}`,
      ).toBe(true);
      checked += 1;
    }
  }
  // SECURITY.md's honest limit and the design files' section anchors keep this honest.
  expect(checked).toBeGreaterThan(0);
});

test('docs/README.md links every design file and docs/design holds no others', async () => {
  const root = repoRootDir();
  const designDir = path.join(root, 'docs', 'design');
  expect((await readdir(designDir)).sort()).toEqual([...DESIGN_FILES].sort());

  const index = await readFile(path.join(root, 'docs', 'README.md'), 'utf8');
  const targets = new Set(
    linkTargets(index)
      .map((target) => resolveLink(path.join(root, 'docs', 'README.md'), target))
      .filter((resolved): resolved is ResolvedLink => resolved !== null)
      .map((resolved) => path.relative(root, resolved.file).split(path.sep).join('/')),
  );

  for (const name of DESIGN_FILES) {
    expect(targets.has(`docs/design/${name}`), name).toBe(true);
    const info = await stat(path.join(designDir, name)).catch(() => null);
    expect(info?.isFile(), name).toBe(true);
  }
});

test('docs/DESIGN.md does not exist', async () => {
  const info = await stat(path.join(repoRootDir(), 'docs', 'DESIGN.md')).catch(() => null);
  expect(info).toBeNull();
});
