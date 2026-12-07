# Installing Moot

Other MCP clients, Codex, a skills folder without MCP, and the optional `moot` command. Back to [README.md](../README.md).

## Other MCP clients

Claude Desktop and other clients that take a `mcpServers` map start the engine that ships inside
the installed plugin:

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
codex mcp add moot -- /path/to/moot/skills/moot/scripts/moot mcp
```

```toml
[mcp_servers.moot]
command = "/path/to/moot/skills/moot/scripts/moot"
args = ["mcp"]
```

With a clone, replace the command with `<clone>/bin/moot`.

## An agent with a skills folder but no MCP

Copy the skill folder into that agent's skills directory:

```sh
cp -R skills/moot ~/.claude/skills/moot
```

The folder holds `SKILL.md` and the engine it runs under `scripts/`; nothing is downloaded. The
skill teaches the same protocol, and its long-wait step runs the bundled engine:
`node "<this skill's folder>/scripts/moot.mjs" watch ...`.

## Optional: the `moot` command

The `moot` command is for people, and it is a second front end for agents that have no MCP. The
plugin ships its launcher:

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
