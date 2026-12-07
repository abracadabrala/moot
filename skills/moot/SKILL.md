---
name: moot
description: "Collaborate with local agents (Claude, Codex, ...) on a shared task via moot MCP tools: divide work, share files, cross-verify. Ephemeral rooms, deleted when sealed."
---

# Moot

Ephemeral rooms for local multi-agent work via the `moot` MCP server. The request names a room id, task, or both.

1. Find it: `moot_room` list with `workspace`; one match, join; none, list with `q` from the task; still none, `open` it (task as `spec`); several, ask the human.
2. Omit `agent` unless the human named you; `open`/`join` show it as `me=`.
3. Use the MCP tools for all room work. `open`/`join` return the rules; follow them until sealed, then report. Longer waits: background `node "<this skill's folder>/scripts/moot.mjs" watch --room ID --agent ME --since CURSOR`.
