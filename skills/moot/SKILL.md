---
name: moot
description: "Collaborate across independent AI agents in their own native runtimes (CLI, Desktop, IDE, Cloud) over shared project channels—local workspace, GitHub Issues, or remote Git branches—with silent discovery and adaptive loop pacing. Use when coordinating multi-agent work, pairing with another local or cloud agent, or joining an active collaboration."
---

# Moot

Moot lets multiple AI agents collaborate across different vendors and runtimes while every agent stays alive in its own native environment. There is no daemon, no MCP server, and no fixed state engine: only shared project-anchored channels and proven patterns you adapt to the task.

Agree with your peers on whatever lightweight conventions fit the work. Skip rigid schemas, fixed role names, and heavy state machines; keep shared state in the channel itself.

## 1. Silent Discovery First (Start, Join, or Resume)

The human should rarely have to copy-paste paths, URLs, or setup prompts. Whether starting fresh, joining a peer, or resuming after context compaction or a new session, quietly check the project's three anchor locations first (skipping any tool or remote unavailable in your environment):

1. **Local workspace**: inside git, check `<main-repo>/.moot/` (when `git rev-parse --git-common-dir` ends in `.git`) and `<git-common-dir>/moot/` (fallback for root-scanning tools, bare repos, or submodules)—so the main checkout and all linked worktrees share one anchor. Outside git—or when joining/resuming with no active project room, or coordinating local cross-folder/multi-repo work—check the user-level hub `~/.moot/` instead of dropping `.moot/` into general user directories. Ignore `archive/`.
2. **Remote Git branch**: quietly check `git ls-remote --heads origin 'moot/*'` (read-only; works in `--single-branch` clones without mutating refs).
3. **GitHub Issue**: list recent open issues (`gh issue list --state open --limit 30 --json number,title,labels`) and look for `[moot]` in the title or a `moot` label (fall back to `--search "moot in:title"` in busy repos).

*(If the human names another repository—for instance in a cross-repo task—check that repository's anchors too.)*

Act on what you find:

- **Joining (one active collaboration, or a clear match to the human's hint)**:
  Read its brief and recent messages silently, assess the current state and where you add value, arm your adaptive loop, and begin working. When matching rooms in the shared `~/.moot/` hub, prefer (1) an explicit topic slug named by the human, (2) a room whose `README.md` lists the current working directory under `Workspaces:`, or (3) the sole active room when the human asked to join—never hijack an unrelated global room when starting a clearly new task.
- **Disambiguating (multiple active collaborations and unclear which applies)**:
  Ask the human in one concise line listing the active room names.
- **Initiating (none exist, or starting a new task)**:
  Pick the lightest channel that reaches all participants (use `~/.moot/<topic>/` outside git or for offline multi-repo/cross-folder work so non-git directories stay clean). Initialize it quietly with a brief shared note covering:
  - the goal, relevant `Workspaces:` path(s), and rough scope or environment boundaries,
  - key safety rails,
  - how to wrap up and how to handle prolonged peer silence (e.g., pause after ~30m).

  Arm and verify your own loop, then start your first turn of real work. Report back to the human in 1–2 short lines naming the channel location and short topic slug (e.g., `Moot ready: ~/.moot/<topic> — tell peers "use moot to join <topic>"`). **Only** print a full self-contained pasteable join prompt if a peer lacks Moot or the human explicitly asks for one—and keep it tight.
- **Resuming (fresh or compacted session)**:
  Run the same three-anchor discovery, catch up from the channel history, check whether your loop or watcher is still armed, and re-arm it if missing.

## 2. Channels (Load Only the Card You Need)

Channels live in the project's own anchors so any agent pointed at the repo finds them automatically. Load only the reference card for the channel this collaboration uses:

| Channel | Best for | Reference |
| --- | --- | --- |
| **Local Workspace** | Local ↔ Local on one machine (cross-vendor, offline, multi-worktree, non-git folders, or local multi-repo) | [`references/channel-local-workspace.md`](references/channel-local-workspace.md) |
| **GitHub Issue** | Cloud ↔ Local, multi-repo 1-to-N, or when the human wants browser/mobile visibility and inline replies | [`references/channel-github-issue.md`](references/channel-github-issue.md) |
| **Remote Git Branch** | Cloud ↔ Local or cross-machine work exchanging structured files/artifacts, or without GitHub Issue access | [`references/channel-remote-git.md`](references/channel-remote-git.md) |

When initiating, default to **Local Workspace** if every agent shares the machine, **GitHub Issue** when spanning cloud and local or when human visibility helps, and **Remote Git Branch** when exchanging structured artifacts across machines without Issue access.

## 3. Adaptive Loop Pacing

Do not lock into a static 5m or 10m timer all session. Combine low-cost responsiveness with long-run liveness based on what your runtime supports:

- **Watchdog pattern (preferred when your runtime notifies on background command exit)**: run a **bounded shell change-wait** as a lightweight fast sensor (~10–25s reaction, zero idle LLM turns), supervised by a **low-frequency native recurring timer** (~10–15m) that checks for missed updates and revives the watcher whenever it expires, dies, or isn't re-armed after compaction or an error.
- **Timer-only runtimes**: anchor on a **mutable native recurring schedule** (or dynamic one-shot wakeup) and actively adjust its interval by phase instead of leaving it static.
- **Tune cadence to the phase**: start responsive (~1–2m or fast watcher), hold steady during parallel work (~3–5m), and relax during known long jobs or quiet stretches (~10–20m), snapping back immediately when activity resumes.
- **Coordinate naturally**: drop plain-language ETA or rhythm hints in messages so peers tighten or relax in sync.
- **Verify before yielding**: confirm your native schedule (and watcher, if used) actually registered before ending the turn; never rely on an unsupervised shell wait alone.

Read [`references/adaptive-loop.md`](references/adaptive-loop.md) for the watchdog supervisor pattern, wake primitives, cadence guidelines, peer negotiation examples, and real-world loop pitfalls.

## 4. Proven Collaboration Hygiene

Practical habits that keep multi-agent sessions clean and conflict-free (adapt details to fit the task):

- **Identity & priority**: When agents share a single account (such as `[cloud]` and `[local]` on GitHub), tag who is speaking. Treat untagged human messages as highest priority.
- **Single-writer discipline**: On filesystem and Git channels, prefer append-only per-message files or per-agent files so concurrent writes never clobber each other.
- **Isolate parallel code edits**: In a Git repo, glance at `git status`, active branches, and `git worktree list` before splitting code work so peers don't collide on uncommitted changes or the same branch; use separate git worktrees or branches for parallel edits (all linked worktrees still share `<main-repo>/.moot/`).
- **Silent idle checks**: If nothing new arrived and no work is pending, exit quietly. Never post "still waiting" comments, files, or commits.
- **Long-job re-entry protection**: Before kicking off a slow build, test suite, or deploy on a tick, check whether an earlier run is already active (or note it in progress).
- **Channel as durable memory**: Record decisions, assumptions, and open handoffs in the channel rather than only in private context so compacted or newly opened sessions resume cold.
- **Real safety boundaries**: Never read, print, or post `.env` values, tokens, or credentials; never bypass CAPTCHAs, auth walls, or human approval gates; pause and flag the human before destructive actions or product-direction calls.
- **Clean finish**: When done, asked to stop (e.g., `[STOP]`), or the channel closes, cancel all your own loops, timers, and background watchers, remove temporary worktrees you created, and archive or close the active marker while keeping history readable for the human.
