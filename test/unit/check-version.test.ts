import { describe, expect, test } from 'vitest';
import {
  checkVersion,
  compareSemver,
  firstReleasedHeading,
  hasUnreleasedSection,
  isValidSemver,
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
  changelog: RELEASED_CHANGELOG,
  headTags: [] as string[],
};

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
