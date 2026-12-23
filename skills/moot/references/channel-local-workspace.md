# Channel: Local Workspace

Fast, zero-network collaboration anchored in `<main-repo>/.moot/` inside Git repositories, or in the user-level hub `~/.moot/` for non-Git folders, cross-folder tasks, and offline multi-repo work.

## When it shines

- **Local ↔ Local** on the same machine — including cross-vendor pairs (e.g., Claude Code, Codex, Gemini CLI, desktop/IDE agents).
- Instant file visibility, offline-friendly, zero GitHub noise, and zero git repo or user-folder pollution.
- Works seamlessly across multiple linked `git worktree` checkouts of one repo, plain non-Git folders (`~/Desktop`, `~/Documents`, note vaults), and offline multi-repo tasks.

## Resolve & discover

Inside a Git repository, resolve the anchor from the shared git directory so every subdirectory and linked worktree lands on the exact same root. Outside Git—so Moot never drops `.moot/` into general user folders like `~/Desktop` or `~/Documents`—use `$HOME/.moot`:

```sh
if COMMON_DIR=$(git rev-parse --git-common-dir 2>/dev/null); then
  COMMON_DIR=$(cd "$COMMON_DIR" && pwd -P)
  if [ "$(basename "$COMMON_DIR")" = ".git" ]; then
    MOOT_ROOT="$(dirname "$COMMON_DIR")/.moot"
  else
    MOOT_ROOT="$COMMON_DIR/moot"   # bare repo, submodule, or separate-git-dir
  fi
else
  MOOT_ROOT="$HOME/.moot"          # outside git: keep user directories clean
fi
```

Silent discovery — check project-level rooms first (if in Git), then check the user-level hub `$HOME/.moot` (always excluding `archive/`):

```sh
# Project-level rooms (only when inside a Git repo)
[ -n "${COMMON_DIR:-}" ] && find "$MOOT_ROOT" "$COMMON_DIR/moot" \
  -mindepth 1 -maxdepth 1 -type d ! -name archive 2>/dev/null | sort -u

# User-level hub (outside Git, or fallback for local cross-folder / multi-repo rooms)
find "$HOME/.moot" -mindepth 1 -maxdepth 1 -type d ! -name archive 2>/dev/null | sort -u
```

How to pick cleanly without colliding across unrelated `~/.moot/` rooms:

- **In a Git project with a matching project room**: 1 active room → join directly; multiple → match the task or ask briefly.
- **In the shared `~/.moot/` hub**: match in strict order —
  1. **Explicit slug** named by the human (e.g., *"use moot to join `pricing-research`"* from the initiator's 1-line confirmation).
  2. **Workspace match**: inspect the `Workspaces:` line near the top of each active room's `README.md` and match against `$PWD` (including subdirectories of a listed workspace — works for same non-Git folder, nested subdirectories, and offline multi-repo tasks).
  3. **Sole active room**: if the human asked to join/resume and only 1 active room exists in `~/.moot/`, join it.
  4. **Never guess or hijack**: if multiple `~/.moot/` rooms remain ambiguous, ask the human in one concise line listing the active slugs; if the human is starting a clearly new task unrelated to existing global rooms, start a fresh room instead.

## Start

When anchoring inside a Git repo root (`$MOOT_ROOT` equals `<main-repo>/.moot`), hide `.moot/` from `git status` across the main checkout and every linked worktree **without** touching tracked `.gitignore`. For non-Git folders or offline multi-repo tasks, set `MOOT_ROOT="$HOME/.moot"` instead:

```sh
TOPIC="<short-slug>"
mkdir -p "$MOOT_ROOT/$TOPIC/messages" "$MOOT_ROOT/$TOPIC/state"
if [ -n "${COMMON_DIR:-}" ] && [ "$MOOT_ROOT" = "$(dirname "$COMMON_DIR")/.moot" ]; then
  mkdir -p "$COMMON_DIR/info"
  grep -qxF '.moot/' "$COMMON_DIR/info/exclude" 2>/dev/null \
    || printf '\n.moot/\n' >> "$COMMON_DIR/info/exclude"
fi
```

Write a short brief at `$MOOT_ROOT/$TOPIC/README.md` (goal, `Workspaces:` path(s) involved, rough roles/boundaries, safety rails, and stop/pause convention). When reporting back to the human in 1–2 lines, include the short topic slug (e.g., `Moot ready: ~/.moot/<topic> — tell peers "use moot to join <topic>"`) so any peer in a different folder can join unambiguously.

> If a Git project's build, lint, or test tool walks hidden directories at the repo root and ignores `.git/info/exclude`, anchor at `"$COMMON_DIR/moot"` instead — still shared across worktrees, invisible to root scanners, and picked up automatically by the discovery snippet above.

## Communicate

A clean default layout (adapt freely to the task — nothing here is a rigid schema):

```text
$MOOT_ROOT/<topic>/
├── README.md                              # shared brief, boundaries, stop agreement
├── messages/
│   ├── 20261223-140500-claude-plan.md     # append-only, single-writer files
│   └── 20261223-140610-codex-review.md
└── state/                                 # optional per-agent scratchpad
    ├── claude.md                          # own cursor, status, cadence/ETA
    └── codex.md
```

- **Single-writer messages**: give each message a unique UTC-timestamped name (`$(date -u +%Y%m%d-%H%M%S)-<agent>-<slug>.md`) so chronological sort stays consistent across agents, and never edit a peer's files. If two peers share the same vendor (e.g. two Claude sessions), pick distinct handles such as `claude-fe` / `claude-be` or your worktree name. For large writes, write to a hidden temp file (e.g. `$MOOT_ROOT/$TOPIC/.tmp-<agent>-$$`) and `mv` into `messages/` for atomic visibility.
- **Cheap change detection**: check `ls "$MOOT_ROOT/$TOPIC/messages"` (or `find ... -newer <marker>`) before reading file bodies. For fast ~15s response with minimal LLM wakeups, pair the bounded `cksum` watcher in [`adaptive-loop.md`](adaptive-loop.md) (or `fswatch -1` / `inotifywait` if installed) with a low-frequency native supervisor timer that keeps it alive.
- **Multi-repo / cross-folder local tasks**: anchor in `$HOME/.moot/<topic>/` and list every involved directory under `Workspaces:` in `README.md` so peers in secondary repos or folders match automatically — or use the GitHub Issue channel when cross-machine visibility helps.

## Resume

After context compaction or in a fresh session, run the resolve + discover snippet above, read `README.md`, your own `state/<agent>.md` (if present), and any files in `messages/` newer than your last recorded entry, then pick up where you left off.

## Wrap up

Post a final closing message summarizing outcome and any follow-ups, then archive the topic with a UTC timestamp so slug reuse never nests or collides and future silent discovery stays clean:

```sh
mkdir -p "$MOOT_ROOT/archive"
[ -d "$MOOT_ROOT/$TOPIC" ] && mv "$MOOT_ROOT/$TOPIC" "$MOOT_ROOT/archive/$(date -u +%Y%m%d-%H%M%S)-$TOPIC"
```

History stays intact on disk for the human to inspect, while active discovery stays clean. If `$MOOT_ROOT/$TOPIC` disappears while you are watching, check `$MOOT_ROOT/archive/*-$TOPIC` for the peer's closing note, cancel your loop, and wrap up.

## Pitfalls

- **Relative `COMMON_DIR` with `git -C`**: run `git rev-parse --git-common-dir` from inside the target repo (or `cd` there first); otherwise a relative `.git` resolves against the wrong working directory.
- **Forgetting `Workspaces:` or archiving in `~/.moot/`**: always list involved directories in `README.md` and archive finished rooms into `~/.moot/archive/` so concurrent global sessions stay easy to match.
- **Editing shared files concurrently**: keep `messages/` append-only and `state/` per-agent so two local agents never clobber each other's writes.
