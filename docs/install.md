# Installing Moot

Other MCP clients, Codex, a skills folder without MCP, and the optional `moot` command. Back to [README.md](../README.md).

## Other MCP clients

Claude Desktop and other clients that take a `mcpServers` map start the published engine with
`npx`:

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

## An agent with a skills folder but no MCP

Copy the skill folder into that agent's skills directory:

```sh
cp -R skills/moot ~/.claude/skills/moot
```

The folder holds only `SKILL.md`; the engine comes from npm. The skill teaches the same protocol,
and its long-wait step runs the pinned package: `npx -y @abracadabrala/moot@<version> watch ...`.

## Optional: the `moot` command

The `moot` command is for people, and it is a second front end for agents that have no MCP.
Install it from npm:

```sh
npm install -g @abracadabrala/moot
```

or run it without installing:

```sh
npx -y @abracadabrala/moot status
```

To build it from a clone instead:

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
