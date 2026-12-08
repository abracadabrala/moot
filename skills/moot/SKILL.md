---
name: moot
description: "Collaborate with local agents (Claude, Codex, ...) on a shared task via moot MCP tools: divide work, share files, cross-verify. Ephemeral rooms, deleted when sealed."
---

# Moot

Ephemeral rooms for local multi-agent work via the `moot` MCP server. The request names a room id, task, or both.

1. Find it: `moot_room` list with `workspace`; one match, join; none, list with `q` = one or two key words of the task; still none, `open` it (task as `spec`); several, join the one with `live>0`, else the newest `last`; unclear, ask the human. To continue an earlier task the human names: `moot_room` list with `dormant=true` and `q` = key words; one match, join it; several, ask the human.
2. Omit `agent` unless the human named you; `open`/`join` show it as `me=`.
3. Use the MCP tools for all room work; `open`/`join` return the rules. After a question or an ETA, wait (`op=wait`, then `op=park`); do not stop with the room unsealed. When your part is done: `moot_file` write, then `PROPOSE_DONE`; verify the others; `ACK_STOP`; the engine seals the room. Then report.
4. Longer waits: background `node "<this skill's folder>/scripts/moot.mjs" watch --room ID --agent ME --since CURSOR`.
