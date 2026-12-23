# Channel: Local Workspace

Fast, zero-network collaboration anchored in the project's shared `.moot/` folder.

## When it shines

- **Local ↔ Local** on the same machine — including cross-vendor pairs (e.g., Claude Code, Codex, Gemini CLI, desktop/IDE agents).
- Instant file visibility, offline-friendly, zero GitHub noise, and zero git repo pollution.
- Works seamlessly across multiple linked `git worktree` checkouts of the same repository, and in plain non-git directories.

## Resolve & discover

Always resolve the anchor from the repository's shared git directory so every subdirectory and linked worktree lands on the exact same `.moot/` root:

```sh
if COMMON_DIR=$(git rev-parse --git-common-dir 2>/dev/null); then
  COMMON_DIR=$(cd "$COMMON_DIR" && pwd -P)
  if [ "$(basename "$COMMON_DIR")" = ".git" ]; then
    MOOT_ROOT="$(dirname "$COMMON_DIR")/.moot"
  else
    MOOT_ROOT="$COMMON_DIR/moot"   # bare repo, submodule, or separate-git-dir
  fi
else
  MOOT_ROOT="$PWD/.moot"           # outside git: anchor at shared project root
fi
```

Silent discovery — scan both the primary `.moot/` root and the `$COMMON_DIR/moot` fallback (excluding `archive/`):

```sh
find "$MOOT_ROOT" ${COMMON_DIR:+"$COMMON_DIR/moot"} \
  -mindepth 1 -maxdepth 1 -type d ! -name archive 2>/dev/null | sort -u
```

*(Outside git, if invoked from a subdirectory, check parent folders up to the project root for an existing `.moot/`.)*

- One active directory: read its brief and latest messages, then join directly.
- Multiple active directories: match the user's current task, or ask briefly if genuinely ambiguous.
- None: start a new topic folder.

## Start

Hide `.moot/` from `git status` across the main checkout and every linked worktree **without** touching tracked `.gitignore`:

```sh
TOPIC="<short-slug>"
mkdir -p "$MOOT_ROOT/$TOPIC/messages" "$MOOT_ROOT/$TOPIC/state"
if [ -n "${COMMON_DIR:-}" ]; then
  mkdir -p "$COMMON_DIR/info"
  grep -qxF '.moot/' "$COMMON_DIR/info/exclude" 2>/dev/null \
    || printf '\n.moot/\n' >> "$COMMON_DIR/info/exclude"
fi
```

Write a short brief at `$MOOT_ROOT/$TOPIC/README.md` (goal, rough roles/boundaries, safety rails, and stop/pause convention).

> If a project's build, lint, or test tool walks hidden directories at the repo root and ignores `.git/info/exclude`, anchor at `"$COMMON_DIR/moot"` instead — still shared across worktrees, invisible to root scanners, and picked up automatically by the discovery snippet above.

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
- **Multi-repo local tasks**: anchor in the primary repo's `.moot/<topic>/` and point the secondary repo's agent to that path in one line — or switch to the GitHub Issue channel when spanning repos.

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
- **Editing shared files concurrently**: keep `messages/` append-only and `state/` per-agent so two local agents never clobber each other's writes.
