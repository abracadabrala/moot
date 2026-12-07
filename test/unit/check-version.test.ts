import { describe, expect, test } from 'vitest';
import {
  checkEnginePins,
  checkVersion,
  compareSemver,
  firstReleasedHeading,
  hasUnreleasedSection,
  isValidSemver,
  PINNED_ENGINE_FILES,
  pinnedEngineVersion,
  pinnedEngineVersions,
} from '../../scripts/check-version.mjs';

const RELEASED_CHANGELOG = `# Changelog

## [Unreleased]

## [0.1.0] - 2026-12-07

### Added

- Something.
`;

const BASE = {
  packageVersion: '0.1.0',
  pluginVersion: '0.1.0',
  engineVersion: '0.1.0',
  changelog: RELEASED_CHANGELOG,
  headTags: [] as string[],
};

describe('pinnedEngineVersion', () => {
  test('reads the engine version from the plugin MCP args', () => {
    expect(
      pinnedEngineVersion({
        mcpServers: { moot: { command: 'npx', args: ['-y', '@abracadabrala/moot@0.1.0', 'mcp'] } },
      }),
    ).toBe('0.1.0');
  });

  test('returns null when the args are missing or do not pin the package', () => {
    expect(pinnedEngineVersion({})).toBeNull();
    expect(pinnedEngineVersion({ mcpServers: { moot: { args: ['mcp'] } } })).toBeNull();
    expect(pinnedEngineVersion({ mcpServers: { moot: { args: ['@abracadabrala/moot'] } } })).toBe(
      null,
    );
    expect(
      pinnedEngineVersion({ mcpServers: { moot: { args: ['@abracadabrala/moot@'] } } }),
    ).toBeNull();
  });
});

describe('pinnedEngineVersions', () => {
  test('reads every pin in a text and ignores unpinned mentions', () => {
    expect(
      pinnedEngineVersions(
        '`npx -y @abracadabrala/moot@0.1.0 watch`\nnpx -y @abracadabrala/moot@0.2.0-rc.1 watch\nnpx -y @abracadabrala/moot status',
      ),
    ).toEqual(['0.1.0', '0.2.0-rc.1']);
  });

  test('is empty when the text pins nothing', () => {
    expect(pinnedEngineVersions('npx -y @abracadabrala/moot watch')).toEqual([]);
  });
});

describe('checkEnginePins', () => {
  const files = {
    'skills/moot/SKILL.md': 'Longer waits: `npx -y @abracadabrala/moot@0.1.0 watch`.',
    'docs/design/11-static-texts.md':
      '`npx -y @abracadabrala/moot@0.1.0 watch`\nnpx -y @abracadabrala/moot@0.1.0 watch --room {room}',
    'src/core/rules.ts': 'npx -y @abracadabrala/moot@0.1.0 watch --room {room}',
  };

  test('passes when every pin equals the package version', () => {
    expect(checkEnginePins({ packageVersion: '0.1.0', files })).toEqual([]);
  });

  test('names the file whose pin does not match', () => {
    const errors = checkEnginePins({
      packageVersion: '0.1.0',
      files: { ...files, 'src/core/rules.ts': 'npx -y @abracadabrala/moot@0.2.0 watch' },
    });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('src/core/rules.ts');
    expect(errors[0]).toContain('@abracadabrala/moot@0.2.0');
    expect(errors[0]).toContain('0.1.0');
  });

  test('reports every mismatching pin in a file', () => {
    const errors = checkEnginePins({
      packageVersion: '0.2.0',
      files: { 'docs/design/11-static-texts.md': files['docs/design/11-static-texts.md'] },
    });
    expect(errors).toHaveLength(2);
    expect(errors.every((error) => error.startsWith('docs/design/11-static-texts.md'))).toBe(true);
  });

  test('names the file that does not pin at all', () => {
    const errors = checkEnginePins({
      packageVersion: '0.1.0',
      files: { 'skills/moot/SKILL.md': 'npx -y @abracadabrala/moot watch' },
    });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('skills/moot/SKILL.md');
    expect(errors[0]).toContain('does not pin');
  });

  test('covers the skill, its design copy and the MCP rules card', () => {
    expect([...PINNED_ENGINE_FILES]).toEqual([
      'skills/moot/SKILL.md',
      'docs/design/11-static-texts.md',
      'src/core/rules.ts',
    ]);
  });
});

describe('semver', () => {
  test('accepts valid versions', () => {
    for (const version of [
      '0.1.0',
      '1.0.0',
      '0.2.0-rc.1',
      '1.2.3+build.5',
      '1.2.3-alpha.1+build',
    ]) {
      expect(isValidSemver(version), version).toBe(true);
    }
  });

  test('rejects invalid versions', () => {
    for (const version of ['', '1', '1.0', 'v1.0.0', '01.0.0', '1.0.0-', '1.0.0+']) {
      expect(isValidSemver(version), version).toBe(false);
    }
  });

  test('orders by SemVer precedence and ignores build metadata', () => {
    expect(compareSemver('1.0.0', '1.0.1')).toBe(-1);
    expect(compareSemver('1.10.0', '1.2.0')).toBe(1);
    expect(compareSemver('0.1.0-alpha', '0.1.0')).toBe(-1);
    expect(compareSemver('1.0.0-alpha.1', '1.0.0-alpha.beta')).toBe(-1);
    expect(compareSemver('1.0.0-alpha.1', '1.0.0-alpha.1+build.2')).toBe(0);
    expect(compareSemver('1.0.0+build.2', '1.0.0+build.1')).toBe(0);
    expect(compareSemver('1.0.0-99999999999999999999', '1.0.0-100000000000000000000')).toBe(-1);
    expect(compareSemver('99999999999999999999.0.0', '100000000000000000000.0.0')).toBe(-1);
  });
});

test('finds the Unreleased section and the first released heading', () => {
  expect(hasUnreleasedSection(RELEASED_CHANGELOG)).toBe(true);
  expect(hasUnreleasedSection('# Changelog\n\n## [0.1.0] - 2026-12-07\n')).toBe(false);
  expect(firstReleasedHeading(RELEASED_CHANGELOG)).toBe('## [0.1.0] - 2026-12-07');
  expect(firstReleasedHeading('# Changelog\n')).toBeNull();
});

describe('checkVersion', () => {
  test('passes an untagged tree with an Unreleased section', () => {
    expect(checkVersion(BASE)).toEqual([]);
  });

  test('fails when the manifests disagree', () => {
    const errors = checkVersion({ ...BASE, pluginVersion: '0.2.0' });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('does not match');
  });

  test('fails when the pinned engine version does not match the package', () => {
    const errors = checkVersion({ ...BASE, engineVersion: '0.2.0' });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('@abracadabrala/moot@0.2.0');
    expect(errors[0]).toContain('does not match');
  });

  test('fails when the plugin does not pin the engine', () => {
    const errors = checkVersion({ ...BASE, engineVersion: null });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('does not pin');
  });

  test('fails when the pinned engine version is not semver', () => {
    const errors = checkVersion({ ...BASE, engineVersion: 'next' });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('not valid semver');
  });

  test('fails when the version is not semver', () => {
    const errors = checkVersion({ ...BASE, packageVersion: '0.1', pluginVersion: '0.1' });
    expect(errors.some((error) => error.includes('not valid semver'))).toBe(true);
  });

  test('fails an untagged tree without an Unreleased section', () => {
    const errors = checkVersion({
      ...BASE,
      changelog: '# Changelog\n\n## [0.1.0] - 2026-12-07\n',
    });
    expect(errors.some((error) => error.includes('Unreleased'))).toBe(true);
  });

  test('passes when HEAD is tagged and the top released section matches', () => {
    expect(checkVersion({ ...BASE, headTags: ['v0.1.0'] })).toEqual([]);
  });

  test('fails when HEAD is tagged and the top released section is missing', () => {
    const errors = checkVersion({
      ...BASE,
      headTags: ['v0.1.0'],
      changelog: '# Changelog\n\n## [Unreleased]\n',
    });
    expect(errors.some((error) => error.includes('HEAD is tagged v0.1.0'))).toBe(true);
  });

  test('fails when HEAD is tagged and the released date is not YYYY-MM-DD', () => {
    const errors = checkVersion({
      ...BASE,
      headTags: ['v0.1.0'],
      changelog: '# Changelog\n\n## [0.1.0] - December 7, 2026\n',
    });
    expect(errors.some((error) => error.includes('YYYY-MM-DD'))).toBe(true);
  });

  test('ignores tags that do not match the current version', () => {
    expect(checkVersion({ ...BASE, headTags: ['v0.2.0'] })).toEqual([]);
  });
});
