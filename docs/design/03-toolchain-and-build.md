# 3. Toolchain and build

Part of the Moot design contract. Index: [docs/README.md](../README.md).

- Node >= 20 (developed on 26), TypeScript strict, pnpm. `pnpm-workspace.yaml` approves the
  `esbuild` build script through pnpm 12's `allowBuilds` setting. `@modelcontextprotocol/sdk` is a
  runtime dependency, installed beside the engine like the official reference servers do;
  `typescript`, `esbuild`, `@types/node`, `vitest` and `@biomejs/biome` are build-time
  devDependencies.
- `pnpm build` runs `scripts/build.mjs`: bundles `src/cli.ts` to `dist/moot.js` (ESM,
  `platform: node`, `target: node20`, shebang) and writes the launcher `bin/moot`, a portable
  `/bin/sh` script. The MCP SDK stays external (`@modelcontextprotocol/sdk` and its subpaths), so
  npm installs it as a runtime dependency and no third-party code is inlined; there is no
  metafile, no notices file, and no copy into `skills/`. The launcher resolves `$0` through
  symlinks, runs `<launcher dir>/../dist/moot.js`, and picks Node in this order: `MOOT_NODE` when
  set, else `node` from `PATH`, else the `process.execPath` used at build time (embedded and
  shell-quoted) as a last resort. A published package therefore never prefers the publisher's
  build machine over the user's `PATH`; with no usable Node it prints one line to stderr and
  exits 127. `bin/` and `dist/` are git-ignored.
- The repository commits no generated engine: `skills/moot/` holds only `SKILL.md`. `prepack`
  (`pnpm build`) makes `npm pack`, `npm install -g` and `npm publish` ship `dist/`, `bin/` and
  `README.md`; npm adds `LICENSE` and `package.json` itself. The Claude Code plugin starts the
  published package with `npx`.
- Scripts: `build`, `prepack` (`pnpm build`), `typecheck` (`tsc --noEmit`), `lint`
  (`biome check .`), `format` (`biome format --write .`), `check:version` (package/plugin/every
  engine pin/changelog/tag consistency), `test` (`pnpm build && vitest run`), `release`
  (`node scripts/release.mjs <version>`; it never pushes or publishes).
- `MOOT_HOME` (default `~/.moot`) overrides the data root; every test sets it to a temp dir.
