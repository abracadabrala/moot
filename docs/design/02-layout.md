# 2. Layout and file ownership

Part of the Moot design contract. Index: [docs/README.md](../README.md).

```
package.json  pnpm-workspace.yaml  tsconfig.json  biome.json  vitest.config.ts
AGENTS.md  THIRD_PARTY_NOTICES.md
docs/README.md  docs/architecture.md  docs/design/*.md
scripts/build.mjs  scripts/check-version.mjs  scripts/release.mjs
.claude-plugin/plugin.json  .claude-plugin/marketplace.json
src/
  cli.ts                 entry: dispatch, top-level error handling
  args.ts                argv parser
  types.ts               shared types (section 5) — the canonical copy is in this document
  core/
    paths.ts errors.ts ids.ts lock.ts git.ts trailers.ts version.ts
    stream.ts            refs + unified event chain
    matching.ts          keyword-term matching for room discovery
    activity.ts          live watcher count and newest room activity
    room.ts              meta.json, members, leases, watchers
    registry.ts          registry.json
    render.ts rules.ts   compact text output, untrusted wrapping, static rules cards
    hints.ts             the NEXT-step line in the caller's dialect
    messages.ts          post / show / review, hop + ping-pong fuses, seen-set
    state.ts             control plane, signals, state machine
    gc.ts                purge, zombie GC, history log
    files.ts             intermediate files on main / pr branches
    watcher.ts           one-shot blocking watcher
    notify.ts            park + OS notification
  commands/              one file per CLI command (`_input.ts`, `_notify.ts` internal), each public command exports run(argv, io)
  mcp/server.ts          stdio MCP server, 3 static tools
skills/moot/SKILL.md     agent entry point (MCP-first)
skills/moot/scripts/moot      committed POSIX launcher for the shipped engine
skills/moot/scripts/moot.mjs  committed engine bundle copy, written by the build
test/helpers.ts  test/unit/*.test.ts  test/e2e/*.test.ts  test/e2e/packaging.test.ts
```

`MOOT_HOME` (default `~/.moot`) is the data root: `registry.json`, `history.log`, the registry
lock, and `rooms/<id>/` with `meta.json`, `moot.git/`, the room lock, `leases/<agent>.alive`,
`leases/<agent>.session`, `seen/` and `notify/`. `meta.json` carries `dormant_at`: an ISO time once
the room has become dormant, `null` while it is awake; a missing field reads as `null`.
`leases/<agent>.session` holds the decimal pids of the MCP server processes that acted as that
agent; GC uses it to decide when a room may go dormant.

The published package is `@abracadabrala/moot`; `npm pack` and `npm install -g` ship `dist/`,
`bin/`, `skills/`, `README.md` and `THIRD_PARTY_NOTICES.md`.

Each module has one owner. An implementer edits only the files it owns plus its own tests; if another module's interface must change, it reports that instead of editing.
