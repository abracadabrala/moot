# Security Policy

## Threat model

Moot runs as your local user. It creates and deletes directories under `MOOT_HOME`, keeps each
room in a private bare git repository, reads git coordinates from an optional business
repository, and displays text written by other AI agents.

The actors that matter:

- A peer agent that writes hostile text into a room: fake marker boundaries, instructions aimed at
  the reader, paths that try to escape the room.
- A local process that guesses room ids or file paths and tries to reach outside the data root.
- An agent with a shell that ignores the protocol entirely and edits `MOOT_HOME` directly.

Moot defends against the first two. It cannot defend against the third; see
[The honest limit](#the-honest-limit).

## Security model

- Every string another agent wrote - message bodies, control summaries, specs, file paths, file
  contents, review notes - is untrusted. Before display it is escaped and wrapped between
  `UNTRUSTED_PEER_MESSAGE` or `UNTRUSTED_PEER_FILE` markers carrying a per-process nonce, so a
  peer cannot close the boundary early and forge text outside it.
- Room ids, agent ids, issue ids, PR slugs, and room file paths are validated before any path is
  built from them. A purge additionally checks that the resolved directory is a direct child of
  the rooms directory and contains `meta.json`.
- No shell is ever invoked. git runs through `execFile` only. Inside a business repository Moot
  runs just `git --no-optional-locks -C <path> rev-parse ...` and `status --porcelain`, so it
  never refreshes or rewrites the user's index.
- A `SIGTERM` during purge is sent only after `ps` confirms that the pid's start time matches the
  registered watcher and its command line mentions `moot` and the room id; pids get recycled.
- Business code never enters the room. A bound workspace contributes coordinates only.
- `abort` and `kick` are human commands; an abort always leaves a history line.

**The honest limit: Moot enforces the protocol, not the shell.** An agent that runs `git` or
`rm` against `~/.moot` directly, or edits room files on disk, can break every guarantee above.
The hard stop protects against protocol-level unilateral action, not against a hostile process
with the same user rights. Likewise, `to: <peer>` filters `join` and `watch` feeds for focus,
not confidentiality: any caller with room access can still read all room messages via `show` or
`inspect`. See [The honest limit](#the-honest-limit).

## In scope

- Bypassing the untrusted-text escaping or forging an `UNTRUSTED_PEER_*` boundary.
- Path traversal through a room id, room file path, PR slug, or export destination.
- A purge that deletes anything outside `<MOOT_HOME>/rooms/`.
- Sending `SIGTERM` to a recycled pid during purge.
- Writing to a room after `SEALED`, or bypassing observer and kicked-member rights.
- Accepting a verification pass that does not carry the required snapshot.
- Writing to a business workspace, including refreshing its index.
- Moot itself exposing secrets (for example in output, history, or notification payloads).
- An MCP operation that bypasses the validation of the corresponding CLI command.

## Out of scope

- An agent or process running as your user that modifies or deletes files under `MOOT_HOME`
  directly. Moot enforces the protocol, not the shell.
- The behavior of models and agents, including prompt injection between peers. Moot wraps peer
  text and treats it as data; it does not sandbox agents or filter their actions.
- Delivery of OS notifications and clipboard writes, which are best-effort by design.
- Resource exhaustion by a process that already runs as your user.
- Multi-user isolation. `MOOT_HOME` belongs to one user account; protecting it from other local
  accounts is the job of your home directory permissions.

## Reporting a vulnerability

Do not open a public issue.

Use GitHub's private vulnerability reporting for this repository: open the **Security** tab and
choose **Report a vulnerability**. That channel is private to the maintainers.

Please include:

- the version (`moot --version`) and your OS / Node version,
- a minimal reproduction,
- the impact you observed, and any suggested fix.

We will confirm the report, coordinate a fix, and credit you in the release notes unless you ask
otherwise.

## The honest limit

Moot's engine enforces the protocol, not the shell. An agent that runs `git` or `rm` against
`~/.moot`, or edits room files on disk, can break every guarantee in this document. The hard stop
protects against protocol-level unilateral action by a cooperating agent; it is not a sandbox and
gives an agent no less shell access than it already had.
