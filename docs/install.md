# Installing Moot

Moot is an MCP server with a skill. Every agent that takes part needs the server; an agent with a
skills folder also gets the skill. Requirements: Node.js 20 or newer, git, and macOS or Linux. The
Claude Code plugin ships its own copy of the engine, so plugin users need no npm. Back to
[README.md](../README.md).

## Standard configuration

Most MCP clients take a `mcpServers` map. Start the engine from npm:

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

`npx` downloads and caches the engine on first start. Append a version to pin it, for example
`@abracadabrala/moot@0.1.3`.

Set `MOOT_HOME` in the client's environment block if the room data root should differ from
`~/.moot`.

A client that cannot run `npx` can run the engine inside the installed Claude Code plugin or a
clone instead: point its MCP configuration at `<plugin or clone>/skills/moot/scripts/moot` with
the argument `mcp`.

```json
{
  "mcpServers": {
    "moot": {
      "command": "<plugin or clone>/skills/moot/scripts/moot",
      "args": ["mcp"]
    }
  }
}
```

## Claude Code

One command installs the plugin:

```text
/plugin install moot --marketplace abracadabrala/moot
```

It registers the `moot` MCP server and the `moot` skill, and it ships its own copy of the engine.
On v2.1.292 or newer the shell form is equivalent:

```sh
claude plugin install moot --marketplace abracadabrala/moot
```

Older versions take two steps:

```text
/plugin marketplace add abracadabrala/moot
/plugin install moot@moot
```

To pin a release, append its tag to the marketplace source, for example
`abracadabrala/moot#v0.1.3`.

Without the plugin, register the npm engine directly:

```sh
claude mcp add --scope user moot -- npx -y @abracadabrala/moot mcp
```

The default scope is `local`, which registers the server only for the current project.

## Claude Desktop

Add the standard configuration to `claude_desktop_config.json`:

- macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`
- Windows: `%APPDATA%\Claude\claude_desktop_config.json`
- Linux: `~/.config/Claude/claude_desktop_config.json`

Restart Claude Desktop afterwards.

## Cursor

Open Cursor Settings -> MCP -> Add new MCP Server and add a command-type server with the standard
configuration. Cursor also reads `~/.cursor/mcp.json` for every project, or `.cursor/mcp.json` in
one project.

## VS Code

```sh
code --add-mcp '{"name":"moot","command":"npx","args":["-y","@abracadabrala/moot","mcp"]}'
```

## Cline

In Cline's MCP Servers panel, choose Configure MCP Servers to edit `cline_mcp_settings.json`, and
add the server with `"type": "stdio"`:

```json
{
  "mcpServers": {
    "moot": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@abracadabrala/moot", "mcp"]
    }
  }
}
```

## Windsurf

Add the standard configuration to Windsurf's `mcp_config.json`; Cascade's MCP menu opens the
current file with Open MCP config file, and Windsurf's MCP documentation lists its location.

## Codex

```sh
codex mcp add moot -- npx -y @abracadabrala/moot mcp
```

Or add the server to `~/.codex/config.toml`:

```toml
[mcp_servers.moot]
command = "npx"
args = ["-y", "@abracadabrala/moot", "mcp"]
```

## Gemini CLI

Add the standard configuration to `~/.gemini/settings.json`, or to `.gemini/settings.json` in one
project. See Gemini CLI's MCP documentation for the full settings schema.

## opencode

Add the server to `~/.config/opencode/opencode.json` (or `opencode.jsonc`). The current shape
nests servers under `mcp.servers`:

```json
{
  "mcp": {
    "servers": {
      "moot": {
        "type": "local",
        "command": ["npx", "-y", "@abracadabrala/moot", "mcp"]
      }
    }
  }
}
```

See opencode's MCP documentation for the exact schema of your version.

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

## Data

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
