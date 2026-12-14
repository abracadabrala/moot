import { readFileSync } from 'node:fs';

const PACKAGE_NAME = '@abracadabrala/moot';

/**
 * Returns the build-time injected version when running from the bundle, or
 * locates this package's own `package.json` when running unbundled from source.
 */
export function readPackageVersion(): string {
  if (typeof __MOOT_VERSION__ === 'string' && __MOOT_VERSION__ !== '') {
    return __MOOT_VERSION__;
  }
  for (const relative of ['../package.json', '../../package.json', '../../../package.json']) {
    try {
      const raw = readFileSync(new URL(relative, import.meta.url), 'utf8');
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== 'object' || parsed === null) continue;
      const manifest = parsed as { name?: unknown; version?: unknown };
      if (manifest.name !== PACKAGE_NAME) continue;
      if (typeof manifest.version === 'string' && manifest.version !== '') {
        return manifest.version;
      }
    } catch {
      // Try the next depth; source modules sit below the package root.
    }
  }
  return '0.0.0';
}
