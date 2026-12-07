# 3. Toolchain and build

Part of the Moot design contract. Index: [docs/README.md](../README.md).

- Node >= 20 (developed on 26), TypeScript strict, pnpm. `pnpm-workspace.yaml` approves the
  `esbuild` build script through pnpm 12's `allowBuilds` setting. No runtime dependencies:
  `@modelcontextprotocol/sdk` is a build-time devDependency, like `typescript`, `esbuild`,
  `@types/node`, `vitest`, `@biomejs/biome`.
- `pnpm build` runs `scripts/build.mjs`: bundles `src/cli.ts` to `dist/moot.js` (ESM,
  `platform: node`, `target: node20`, shebang) and writes the launcher `bin/moot`, a portable
  `/bin/sh` script. The build enables esbuild's metafile, derives every bundled package from its
  `node_modules/` inputs, writes `THIRD_PARTY_NOTICES.md` at the repository root, and appends the
  same notices as one block comment at the end of the bundle. It has no external fallback: a
  bundle that needs `node_modules` cannot run from the plugin cache, so a failed bundle fails the
  build. The launcher resolves `$0` through symlinks, runs `<launcher dir>/../dist/moot.js`, and
  picks Node in this order: `MOOT_NODE` when set, else the `process.execPath` used at build time
  (embedded and shell-quoted), else `node` from `PATH`. A build-time path that is no longer
  executable falls through to `PATH`; with no usable Node it prints one line to stderr and exits
  127. `bin/` and `dist/` are git-ignored.
- The build also copies `dist/moot.js` byte for byte to `skills/moot/scripts/moot.mjs`, the engine the plugin ships. That copy is committed, so a plugin install needs no build step and no global command. `skills/moot/scripts/moot` is a committed POSIX launcher, not generated: it resolves `$0` through symlinks, runs `moot.mjs` beside itself, and picks Node from `MOOT_NODE` or `PATH` (there is no build-time path in it), exiting 127 with one line when neither works. The build prints each file it writes.
- Scripts: `build`, `prepack` (`pnpm build`, so `npm pack` and `npm install -g` ship the published package `@abracadabrala/moot` with `dist/`, `bin/` and the notices), `typecheck` (`tsc --noEmit`), `lint` (`biome check .`), `format` (`biome format --write .`), `check:version` (package/plugin/changelog/tag consistency), `test` (`pnpm build && vitest run`), `release` (`node scripts/release.mjs <version>`; it never pushes).
- `MOOT_HOME` (default `~/.moot`) overrides the data root; every test sets it to a temp dir.
