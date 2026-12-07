# 2. Layout and file ownership

Part of the Moot design contract. Index: [docs/README.md](../README.md).

```
package.json  pnpm-workspace.yaml  tsconfig.json  biome.json  vitest.config.ts
AGENTS.md
docs/README.md  docs/architecture.md  docs/install.md  docs/usage.md  docs/reference.md  docs/design/*.md
scripts/build.mjs  scripts/check-version.mjs  scripts/release.mjs
.claude-plugin/plugin.json  .claude-plugin/marketplace.json
assets/brand/             logo, icon and social-preview images
src/
  cli.ts                 entry: dispatch, top-level error handling
  args.ts                argv parser
  types.ts               shared types (section 5) — the canonical copy is in this document
  core/
    paths.ts errors.ts ids.ts lock.ts git.ts trailers.ts
    stream.ts            refs + unified event chain
    room.ts              meta.json, members, leases, watchers
    registry.ts          registry.json
    render.ts rules.ts   compact text output, untrusted wrapping, static rules cards
    messages.ts          post / show / review, hop + ping-pong fuses, seen-set
    state.ts             control plane, signals, state machine
    gc.ts                purge, zombie GC, history log
    files.ts             intermediate files on main / pr branches
    watcher.ts           one-shot blocking watcher
    notify.ts            park + OS notification
  commands/              one file per CLI command, each exports run(argv, io)
  mcp/server.ts          stdio MCP server, 3 static tools
skills/moot/SKILL.md     agent entry point (MCP-first); the repository ships no engine
test/helpers.ts  test/unit/*.test.ts  test/e2e/*.test.ts  test/e2e/packaging.test.ts
```

Each module has one owner. An implementer edits only the files it owns plus its own tests; if another module's interface must change, it reports that instead of editing.

The engine is distributed through npm as `@abracadabrala/moot`. The repository commits no generated engine: `pnpm build` writes `dist/moot.js` and `bin/moot` locally, the published package carries them, and the Claude Code plugin starts the engine with `npx`.
