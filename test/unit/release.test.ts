import { expect, test } from 'vitest';
import {
  compareSemver,
  formatLocalDate,
  REPOSITORY_URL,
  rewriteChangelog,
  setPinnedEngineVersion,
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

test('rewrites the engine version pinned in the plugin MCP args', () => {
  const plugin = `{
  "version": "0.1.0",
  "mcpServers": {
    "moot": {
      "command": "npx",
      "args": ["-y", "@abracadabrala/moot@0.1.0", "mcp"]
    }
  }
}
`;
  const updated = setPinnedEngineVersion(plugin, '0.2.0');
  expect(updated).toContain('"@abracadabrala/moot@0.2.0"');
  expect(updated).not.toContain('"@abracadabrala/moot@0.1.0"');
});

test('rewrites every pin in a text, not only the quoted one', () => {
  const text = [
    'Longer waits: background `npx -y @abracadabrala/moot@0.1.0 watch --room ID`.',
    'Longer, background: npx -y @abracadabrala/moot@0.1.0 watch --room {room}.',
    'args = ["-y", "@abracadabrala/moot@0.1.0", "mcp"]',
    'An unpinned mention: npx -y @abracadabrala/moot status',
  ].join('\n');
  const updated = setPinnedEngineVersion(text, '0.2.0');
  expect(updated.match(/@abracadabrala\/moot@0\.2\.0/g)).toHaveLength(3);
  expect(updated).not.toContain('@abracadabrala/moot@0.1.0');
  expect(updated).toContain('npx -y @abracadabrala/moot status');
});

test('refuses a text without a pinned engine version', () => {
  expect(() => setPinnedEngineVersion('{"mcpServers":{"moot":{"args":["mcp"]}}}', '0.2.0')).toThrow(
    'no "@abracadabrala/moot@<version>" pin',
  );
  expect(() => setPinnedEngineVersion('npx -y @abracadabrala/moot watch', '0.2.0')).toThrow(
    'no "@abracadabrala/moot@<version>" pin',
  );
});
