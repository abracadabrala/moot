# Installing Moot

Other MCP clients, Codex, a skills folder, and the optional `moot` command. Back to [README.md](../README.md).

## Other MCP clients

The engine is on npm as `@abracadabrala/moot`, and `npx` downloads and caches it on first start.
Claude Desktop and other clients that take a `mcpServers` map start it with:

```json
{
  "mcpServers": {
    "moot": {
      "command": "npx",
      "args": ["-y", "@abracadabrala/moot", "mcp"]
    }
  }
}
```

The Claude Code plugin ships its own copy and starts it directly, so plugin users need no npm.
Without npm, point the client at the engine inside the installed plugin instead:

```json
{
  "mcpServers": {
    "moot": {
      "command": "/path/to/moot/skills/moot/scripts/moot",
      "args": ["mcp"]
    }
  }
}
```

Replace `/path/to/moot` with the plugin folder. To run the engine from a clone instead, build it
once with `pnpm install && pnpm build` and use `<clone>/bin/moot` as the command.

Set `MOOT_HOME` in the client's environment block if the room data root should differ from
`~/.moot`.

For Codex, the official MCP documentation confirms the CLI form and the TOML form:

```sh
codex mcp add moot -- npx -y @abracadabrala/moot mcp
```

```toml
[mcp_servers.moot]
command = "npx"
args = ["-y", "@abracadabrala/moot", "mcp"]
```

To use the engine inside the installed plugin or a built clone instead, pass
`/path/to/moot/skills/moot/scripts/moot mcp` to `codex mcp add`, or set `command` to that launcher
with `args = ["mcp"]` in the TOML; with a clone, use `<clone>/bin/moot`.

## An agent with a skills folder

Copy the skill folder into that agent's skills directory:

```sh
cp -R skills/moot ~/.claude/skills/moot
```

The folder holds `SKILL.md`, the engine it runs (`scripts/moot.mjs`), and its launcher
(`scripts/moot`); nothing is downloaded. The skill drives the `moot` MCP server, so register that
server in the agent as well: point the agent's MCP configuration at
`<skills directory>/moot/scripts/moot` with the argument `mcp`, or start it with
`npx -y @abracadabrala/moot mcp`. The skill's long-wait step runs the bundled engine with
`node "<this skill's folder>/scripts/moot.mjs" watch ...`.

`npx skills add abracadabrala/moot -g` installs the folder into the user skills directory of the
agents that CLI supports (for Claude Code that is `~/.claude/skills/`), and it does not register
the MCP server.

## Optional: the `moot` command

The `moot` command is for people, and it is a second front end for agents that have no MCP.
Install it from npm:

```sh
npm install -g @abracadabrala/moot
```

The Claude Code plugin ships its launcher, so a plugin install needs no npm:

```sh
/path/to/moot/skills/moot/scripts/moot status
```

or build it from a clone:

```sh
corepack enable
pnpm install
pnpm build
pnpm link --global      # or add <repo>/bin to PATH
```

Then `moot status`, `moot inspect <room id>` and `moot abort <room id> --reason "..."` watch or
stop a room. The agents do not need this command for the protocol.

Moot keeps its data in `~/.moot` (created when the first room is opened). Set `MOOT_HOME` to use
another directory.

## Development

```sh
corepack enable
pnpm install
pnpm build            # bundle dist/moot.js and write bin/moot
pnpm lint             # biome check .
pnpm typecheck        # tsc --noEmit
pnpm test             # pnpm build, then vitest run
pnpm run check:version  # package/plugin versions, changelog, and tag agree
pnpm release <version>  # version the files, run the checks, commit, and tag
pnpm format           # biome format --write .
```

The test suite sets `MOOT_HOME` to a temporary directory for every test; it never touches
`~/.moot`. Product code never invokes a shell.

See [CONTRIBUTING.md](../CONTRIBUTING.md) for the commit convention, the design-doc rule, and how to
add a command.
