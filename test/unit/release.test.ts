import { expect, test } from 'vitest';
import {
  compareSemver,
  formatLocalDate,
  REPOSITORY_URL,
  rewriteChangelog,
} from '../../scripts/release.mjs';

test('formats a local calendar date', () => {
  expect(formatLocalDate(new Date(2026, 0, 5))).toBe('2026-01-05');
  expect(formatLocalDate(new Date(2026, 11, 31))).toBe('2026-12-31');
});

test('compares release versions by SemVer precedence', () => {
  expect(compareSemver('0.1.0', '0.2.0')).toBe(-1);
  expect(compareSemver('1.0.0', '1.0.0-rc.1')).toBe(1);
});

test('rewrites Unreleased into a dated release section with a link', () => {
  const input = `# Changelog

Intro.

## [Unreleased]

### Added

- New.

### Fixed

- Old bug.

## [0.0.1] - 2026-01-01

### Added

- First.
`;
  const expected = `# Changelog

Intro.

## [Unreleased]

## [0.1.0] - 2026-12-07

### Added

- New.

### Fixed

- Old bug.

## [0.0.1] - 2026-01-01

### Added

- First.

[0.1.0]: ${REPOSITORY_URL}/releases/tag/v0.1.0
`;

  expect(rewriteChangelog(input, '0.1.0', '2026-12-07')).toBe(expected);
});

test('leaves an empty Unreleased section empty', () => {
  const expected = `## [Unreleased]

## [0.2.0] - 2026-02-03

[0.2.0]: ${REPOSITORY_URL}/releases/tag/v0.2.0
`;
  expect(rewriteChangelog('## [Unreleased]\n', '0.2.0', '2026-02-03')).toBe(expected);
});

test('refuses a changelog without an Unreleased section', () => {
  expect(() => rewriteChangelog('# Changelog\n', '0.1.0', '2026-12-07')).toThrow('Unreleased');
});
