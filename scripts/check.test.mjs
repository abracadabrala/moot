import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import {
  checkMarkdownLinks,
  checkMarketplaceManifest,
  checkPluginManifest,
  checkSkillFrontmatter,
  checkSkillReferences,
  checkStaleArtifacts,
  checkVersion,
  compareSemver,
  extractRelativeLinks,
  firstReleasedHeading,
  hasUnreleasedSection,
  isValidSemver,
  runChecks,
  STALE_ARTIFACTS,
} from './check.mjs';
import {
  formatLocalDate,
  REPOSITORY_URL,
  rewriteChangelog,
  setJsonVersion,
} from './release.mjs';

const RELEASED_CHANGELOG = `# Changelog

## [Unreleased]

## [0.3.0] - 2026-12-23

### Changed

- Pure Agent Skill redesign.
`;

describe('semver', () => {
  test('accepts valid SemVer 2.0 versions', () => {
    for (const version of [
      '0.1.0',
      '0.3.0',
      '1.0.0',
      '0.4.0-rc.1',
      '1.2.3+build.5',
      '1.2.3-alpha.1+build',
    ]) {
      assert.equal(isValidSemver(version), true, version);
    }
  });

  test('rejects invalid versions', () => {
    for (const version of ['', '1', '1.0', 'v1.0.0', '01.0.0', '1.0.0-', '1.0.0+', null, 123]) {
      assert.equal(isValidSemver(version), false, String(version));
    }
  });

  test('orders by SemVer precedence and ignores build metadata', () => {
    assert.equal(compareSemver('0.2.0', '0.3.0'), -1);
    assert.equal(compareSemver('1.10.0', '1.2.0'), 1);
    assert.equal(compareSemver('0.3.0-alpha', '0.3.0'), -1);
    assert.equal(compareSemver('1.0.0-alpha.1', '1.0.0-alpha.beta'), -1);
    assert.equal(compareSemver('1.0.0-alpha.1', '1.0.0-alpha.1+build.2'), 0);
    assert.equal(compareSemver('1.0.0+build.2', '1.0.0+build.1'), 0);
    assert.equal(compareSemver('1.0.0-99999999999999999999', '1.0.0-100000000000000000000'), -1);
    assert.equal(compareSemver('99999999999999999999.0.0', '100000000000000000000.0.0'), -1);
  });
});

describe('checkVersion & changelog parsing', () => {
  test('finds the Unreleased section and first released heading', () => {
    assert.equal(hasUnreleasedSection(RELEASED_CHANGELOG), true);
    assert.equal(hasUnreleasedSection('# Changelog\n\n## [0.3.0] - 2026-12-23\n'), false);
    assert.equal(firstReleasedHeading(RELEASED_CHANGELOG), '## [0.3.0] - 2026-12-23');
    assert.equal(firstReleasedHeading('# Changelog\n'), null);
  });

  test('passes an untagged tree with an Unreleased section even ahead of release tag', () => {
    const errors = checkVersion({
      pluginVersion: '0.3.0',
      changelog: '# Changelog\n\n## [Unreleased]\n\n## [0.2.0] - 2026-12-14\n',
      headTags: [],
    });
    assert.deepEqual(errors, []);
  });

  test('fails when plugin version is not valid semver', () => {
    const errors = checkVersion({
      pluginVersion: '0.3',
      changelog: RELEASED_CHANGELOG,
      headTags: [],
    });
    assert.ok(errors.some((error) => error.includes('not valid semver')));
  });

  test('fails an untagged tree without an Unreleased section', () => {
    const errors = checkVersion({
      pluginVersion: '0.3.0',
      changelog: '# Changelog\n\n## [0.3.0] - 2026-12-23\n',
      headTags: [],
    });
    assert.ok(errors.some((error) => error.includes('Unreleased')));
  });

  test('passes when HEAD is tagged and top released heading matches', () => {
    const errors = checkVersion({
      pluginVersion: '0.3.0',
      changelog: RELEASED_CHANGELOG,
      headTags: ['v0.3.0'],
    });
    assert.deepEqual(errors, []);
  });

  test('fails when HEAD is tagged and matching released heading is missing', () => {
    const errors = checkVersion({
      pluginVersion: '0.3.0',
      changelog: '# Changelog\n\n## [Unreleased]\n\n## [0.2.0] - 2026-12-14\n',
      headTags: ['v0.3.0'],
    });
    assert.ok(errors.some((error) => error.includes('HEAD is tagged v0.3.0')));
  });

  test('fails when HEAD is tagged and date is not YYYY-MM-DD', () => {
    const errors = checkVersion({
      pluginVersion: '0.3.0',
      changelog: '# Changelog\n\n## [0.3.0] - Dec 23, 2026\n',
      headTags: ['v0.3.0'],
    });
    assert.ok(errors.some((error) => error.includes('YYYY-MM-DD')));
  });

  test('ignores unrelated tags on HEAD', () => {
    const errors = checkVersion({
      pluginVersion: '0.3.0',
      changelog: '# Changelog\n\n## [Unreleased]\n',
      headTags: ['v0.2.0'],
    });
    assert.deepEqual(errors, []);
  });
});

describe('manifest validation', () => {
  const validPlugin = {
    name: 'moot',
    version: '0.3.0',
    description: 'Pure skill for multi-agent collaboration.',
    icon: './assets/brand/icon-light-512.png',
    keywords: ['multi-agent', 'collaboration', 'skill', 'git', 'github'],
  };

  test('accepts a valid pure-skill plugin manifest', () => {
    assert.deepEqual(checkPluginManifest(validPlugin, { exists: () => true }), []);
  });

  test('rejects mcpServers, mcp keyword, bad name, and missing icon', () => {
    const errors = checkPluginManifest(
      {
        ...validPlugin,
        name: 'other',
        mcpServers: { moot: { command: 'moot' } },
        keywords: ['skill', 'mcp'],
      },
      { exists: () => false },
    );
    assert.ok(errors.some((e) => e.includes('"name" must be "moot"')));
    assert.ok(errors.some((e) => e.includes('mcpServers')));
    assert.ok(errors.some((e) => e.includes('"mcp"')));
    assert.ok(errors.some((e) => e.includes('"icon" path does not exist')));
  });

  test('validates marketplace manifest', () => {
    const valid = {
      name: 'moot',
      plugins: [{ name: 'moot', source: './', description: 'Skill plugin.' }],
    };
    assert.deepEqual(checkMarketplaceManifest(valid, { exists: () => true }), []);

    const missingPlugin = checkMarketplaceManifest({ name: 'moot', plugins: [{ name: 'x' }] });
    assert.ok(missingPlugin.some((e) => e.includes('entry named "moot"')));

    const missingSource = checkMarketplaceManifest(valid, { exists: () => false });
    assert.ok(missingSource.some((e) => e.includes('source does not exist')));
  });
});

describe('SKILL.md frontmatter & reference coverage', () => {
  const validSkill = `---
name: moot
description: "Lightweight multi-agent collaboration: local, GitHub Issues, or remote Git."
---

# Moot

See [local](references/channel-local-workspace.md) and [loop](references/adaptive-loop.md).
`;

  test('accepts valid frontmatter with double-quoted description', () => {
    assert.deepEqual(checkSkillFrontmatter(validSkill), []);
  });

  test('rejects missing frontmatter, wrong name, or unquoted/single-quoted description', () => {
    assert.ok(
      checkSkillFrontmatter('# No frontmatter\n').some((e) => e.includes('YAML frontmatter')),
    );
    assert.ok(
      checkSkillFrontmatter('---\nname: other\ndescription: "ok"\n---\n').some((e) =>
        e.includes('name: moot'),
      ),
    );
    assert.ok(
      checkSkillFrontmatter('---\nname: moot\ndescription: unquoted: value\n---\n').some((e) =>
        e.includes('double-quoted'),
      ),
    );
    assert.ok(
      checkSkillFrontmatter("---\nname: moot\ndescription: 'single quoted'\n---\n").some((e) =>
        e.includes('double-quoted'),
      ),
    );
  });

  test('enforces line and byte budgets', () => {
    const tooLong = `${validSkill}${'line\n'.repeat(300)}`;
    assert.ok(
      checkSkillFrontmatter(tooLong, { maxLines: 250 }).some((e) => e.includes('max 250')),
    );
    assert.ok(
      checkSkillFrontmatter(validSkill, { maxBytes: 50 }).some((e) => e.includes('max 50')),
    );
  });

  test('detects unreferenced reference cards', () => {
    assert.deepEqual(
      checkSkillReferences(validSkill, ['channel-local-workspace.md', 'adaptive-loop.md']),
      [],
    );
    const errors = checkSkillReferences(validSkill, [
      'channel-local-workspace.md',
      'orphan-card.md',
    ]);
    assert.equal(errors.length, 1);
    assert.ok(errors[0].includes('orphan-card.md'));
    assert.ok(checkSkillReferences(validSkill, []).some((e) => e.includes('at least one')));
  });
});

describe('markdown link validation', () => {
  test('extracts relative links while ignoring external URLs, anchors, and code blocks', () => {
    const md = `# Title

Read [install](docs/install.md#claude-code "Guide") and [\`[moot]\`](docs/examples.md).
Ignore [web](https://example.com), [mail](mailto:a@b.com), [anchor](#title).
Ignore inline code \`[fake](nope.md)\` and \`\`[fake2](nope2.md)\`\`.

\`\`\`markdown
[fenced](missing-fenced.md)
\`\`\`

See [angle](<docs/install.md>).
`;
    const links = extractRelativeLinks(md);
    assert.deepEqual(
      links.map((l) => ({ line: l.line, targetPath: l.targetPath })),
      [
        { line: 3, targetPath: 'docs/install.md' },
        { line: 3, targetPath: 'docs/examples.md' },
        { line: 11, targetPath: 'docs/install.md' },
      ],
    );
  });

  test('reports broken links and links escaping repo root', () => {
    const rootDir = '/repo';
    const existing = new Set(['/repo/docs/install.md', '/repo/README.md']);
    const errors = checkMarkdownLinks(
      [
        {
          path: 'docs/examples.md',
          content:
            'Ok [back](../README.md) and [install](install.md).\nBroken [nope](missing.md).\nEscape [out](../../etc/passwd).\n',
        },
      ],
      { rootDir, exists: (p) => existing.has(p) },
    );
    assert.equal(errors.length, 2);
    assert.ok(errors[0].includes('docs/examples.md:2'));
    assert.ok(errors[0].includes('missing.md'));
    assert.ok(errors[1].includes('escapes repository root'));
  });
});

describe('stale v0.2 artifact scan', () => {
  test('detects every retired v0.2 artifact with file and line number', () => {
    const files = [
      {
        path: 'README.md',
        content: STALE_ARTIFACTS.map((token) => `old ref ${token} here`).join('\n'),
      },
      {
        path: 'docs/clean.md',
        content: 'Pure skill guidance with zero legacy references.\n',
      },
    ];
    const errors = checkStaleArtifacts(files);
    assert.equal(errors.length, STALE_ARTIFACTS.length);
    for (let i = 0; i < STALE_ARTIFACTS.length; i += 1) {
      assert.ok(errors[i].includes(`README.md:${i + 1}`));
      assert.ok(errors[i].includes(STALE_ARTIFACTS[i]));
    }
  });
});

describe('release helpers', () => {
  test('formats a local calendar date', () => {
    assert.equal(formatLocalDate(new Date(2026, 0, 5)), '2026-01-05');
    assert.equal(formatLocalDate(new Date(2026, 11, 31)), '2026-12-31');
  });

  test('rewrites Unreleased into a dated release section with link', () => {
    const input = `# Changelog

Intro.

## [Unreleased]

### Added

- New.

### Fixed

- Old bug.

## [0.2.0] - 2026-12-14

### Added

- Previous.
`;
    const expected = `# Changelog

Intro.

## [Unreleased]

## [0.3.0] - 2026-12-23

### Added

- New.

### Fixed

- Old bug.

## [0.2.0] - 2026-12-14

### Added

- Previous.

[0.3.0]: ${REPOSITORY_URL}/releases/tag/v0.3.0
`;
    assert.equal(rewriteChangelog(input, '0.3.0', '2026-12-23'), expected);
  });

  test('leaves an empty Unreleased section empty', () => {
    const expected = `## [Unreleased]

## [0.3.0] - 2026-12-23

[0.3.0]: ${REPOSITORY_URL}/releases/tag/v0.3.0
`;
    assert.equal(rewriteChangelog('## [Unreleased]\n', '0.3.0', '2026-12-23'), expected);
  });

  test('refuses a changelog without an Unreleased section', () => {
    assert.throws(() => rewriteChangelog('# Changelog\n', '0.3.0', '2026-12-23'), /Unreleased/);
  });

  test('updates only the top-level JSON version field in place', () => {
    const input = '{\n  "name": "moot",\n  "description": "mention \\"version\\": \\"0.0.1\\" inside text",\n  "version": "0.2.0"\n}\n';
    const updated = setJsonVersion(input, '0.3.0');
    assert.equal(
      updated,
      '{\n  "name": "moot",\n  "description": "mention \\"version\\": \\"0.0.1\\" inside text",\n  "version": "0.3.0"\n}\n',
    );
    assert.throws(() => setJsonVersion('{"name":"moot"}', '0.3.0'), /version/);
  });
});

describe('runChecks end-to-end on fixture repository', () => {
  test('passes on a minimal valid pure-skill repository', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'moot-check-'));
    try {
      await mkdir(path.join(tmp, '.claude-plugin'), { recursive: true });
      await mkdir(path.join(tmp, 'assets', 'brand'), { recursive: true });
      await mkdir(path.join(tmp, 'docs'), { recursive: true });
      await mkdir(path.join(tmp, 'skills', 'moot', 'references'), { recursive: true });
      await mkdir(path.join(tmp, '.github', 'workflows'), { recursive: true });

      await writeFile(path.join(tmp, 'assets', 'brand', 'icon.png'), 'png');
      await writeFile(
        path.join(tmp, '.claude-plugin', 'plugin.json'),
        JSON.stringify(
          {
            name: 'moot',
            version: '0.3.0',
            description: 'Pure skill.',
            icon: './assets/brand/icon.png',
            keywords: ['skill'],
          },
          null,
          2,
        ),
      );
      await writeFile(
        path.join(tmp, '.claude-plugin', 'marketplace.json'),
        JSON.stringify(
          {
            name: 'moot',
            plugins: [{ name: 'moot', source: './' }],
          },
          null,
          2,
        ),
      );
      await writeFile(
        path.join(tmp, 'skills', 'moot', 'SKILL.md'),
        '---\nname: moot\ndescription: "Pure skill."\n---\n\nSee [loop](references/adaptive-loop.md).\n',
      );
      await writeFile(
        path.join(tmp, 'skills', 'moot', 'references', 'adaptive-loop.md'),
        '# Loop\n',
      );
      await writeFile(path.join(tmp, 'README.md'), 'See [install](docs/install.md).\n');
      await writeFile(path.join(tmp, 'AGENTS.md'), 'See [README](README.md).\n');
      await writeFile(path.join(tmp, 'CONTRIBUTING.md'), 'See [SECURITY](SECURITY.md).\n');
      await writeFile(path.join(tmp, 'SECURITY.md'), '# Security\n');
      await writeFile(path.join(tmp, 'docs', 'install.md'), 'Back to [README](../README.md).\n');
      await writeFile(
        path.join(tmp, 'CHANGELOG.md'),
        '# Changelog\n\n## [Unreleased]\n\n- Old mention of moot_room is allowed in changelog.\n',
      );

      const res = await runChecks(tmp, { headTags: [] });
      assert.deepEqual(res.errors, []);
      assert.equal(res.version, '0.3.0');
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
