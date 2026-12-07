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

const LINK = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;

function linkTargets(markdown: string): string[] {
  return [...markdown.matchAll(LINK)].map((match) => match[1] ?? '');
}

function relativeTarget(target: string): string | null {
  if (target.startsWith('#')) return null;
  if (/^(?:https?|mailto):/i.test(target)) return null;
  const withoutFragment = target.split('#')[0] ?? '';
  if (withoutFragment === '') return null;
  const unwrapped =
    withoutFragment.startsWith('<') && withoutFragment.endsWith('>')
      ? withoutFragment.slice(1, -1)
      : withoutFragment;
  try {
    return decodeURIComponent(unwrapped);
  } catch {
    return unwrapped;
  }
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
  const explicit = [
    'README.md',
    'AGENTS.md',
    'CONTRIBUTING.md',
    'SECURITY.md',
    'CODE_OF_CONDUCT.md',
    'CHANGELOG.md',
    'docs/README.md',
    'docs/architecture.md',
  ].map((relative) => path.join(root, relative));
  const designDir = path.join(root, 'docs', 'design');
  const design = (await readdir(designDir))
    .filter((name) => name.endsWith('.md'))
    .sort()
    .map((name) => path.join(designDir, name));
  const github = await markdownFilesBelow(path.join(root, '.github'));
  const files = [...explicit, ...design, ...github];

  for (const file of files) {
    const markdown = await readFile(file, 'utf8');
    for (const target of linkTargets(markdown)) {
      const relative = relativeTarget(target);
      if (relative === null) continue;
      const resolved = path.resolve(path.dirname(file), relative);
      const info = await stat(resolved).catch(() => null);
      expect(info?.isFile(), `${path.relative(root, file)}: ${target}`).toBe(true);
    }
  }
});

test('docs/README.md links every design file and docs/design holds no others', async () => {
  const root = repoRootDir();
  const designDir = path.join(root, 'docs', 'design');
  expect((await readdir(designDir)).sort()).toEqual([...DESIGN_FILES].sort());

  const index = await readFile(path.join(root, 'docs', 'README.md'), 'utf8');
  const targets = new Set(
    linkTargets(index)
      .map((target) => relativeTarget(target))
      .filter((target): target is string => target !== null),
  );

  for (const name of DESIGN_FILES) {
    expect(targets.has(`design/${name}`), name).toBe(true);
    const info = await stat(path.join(designDir, name)).catch(() => null);
    expect(info?.isFile(), name).toBe(true);
  }
});

test('docs/DESIGN.md does not exist', async () => {
  const info = await stat(path.join(repoRootDir(), 'docs', 'DESIGN.md')).catch(() => null);
  expect(info).toBeNull();
});
