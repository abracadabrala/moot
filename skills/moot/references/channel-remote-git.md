# Channel: Remote Git Branch

Cross-machine collaboration over an isolated orphan branch (`moot/<topic>`) synced through your Git remote.

## When it shines

- **Cloud ↔ Local** or cross-machine work where peers want versioned, structured files and artifacts in Git.
- Non-GitHub remotes (GitLab, Gitea, Forgejo, Bitbucket, self-hosted) or private repos where GitHub Issues aren't available or wanted.

## Discover

Query the remote directly (read-only, zero branch-fetch overhead, works in `--single-branch` and shallow clones, and never surfaces already-deleted branches):

```sh
git ls-remote --heads origin 'moot/*'
```

Each `refs/heads/moot/<topic>` entry is an active room (skip any whose `README.md` starts with `CLOSED`). Match the user's current task if more than one exists.

## Start or join (isolated from your code tree)

Always use an **orphan branch** (`moot/<topic>`) with zero shared history with `main`, mounted in a **separate worktree** (or lightweight separate clone). **Never** `git switch` to `moot/<topic>` inside your active code working tree.

Namespace your local worktree path and local branch name per agent so even two local agents on the same repository never collide on worktree locks while sharing the same remote `moot/<topic>` branch:

```sh
TOPIC="<short-slug>"
AGENT="<short-handle>"   # e.g., cloud, local, claude-be
COMMON_DIR=$(cd "$(git rev-parse --git-common-dir)" && pwd -P)
WT_DIR="$COMMON_DIR/moot-wt/${TOPIC}-${AGENT}"
LOCAL_BRANCH="moot/${TOPIC}-${AGENT}"
```

**Start a new room** (Git 2.42+), write a short `README.md` (goal, boundaries, safety rails, stop agreement), and push:

```sh
git worktree add --orphan -b "$LOCAL_BRANCH" "$WT_DIR"
# Write $WT_DIR/README.md, then:
git -C "$WT_DIR" add README.md
git -C "$WT_DIR" commit -m "moot: init $TOPIC"
git -C "$WT_DIR" push -u origin "HEAD:refs/heads/moot/${TOPIC}"
```

*Git < 2.42 fallback* (still never touches your code working tree; a separate temp clone with `git checkout --orphan` also works):

```sh
EMPTY_TREE=$(git mktree </dev/null)
ROOT_SHA=$(printf 'moot: init %s\n' "$TOPIC" | git commit-tree "$EMPTY_TREE")
git branch "$LOCAL_BRANCH" "$ROOT_SHA"
git worktree add "$WT_DIR" "$LOCAL_BRANCH"
```

**Join an existing room** discovered via `git ls-remote` (explicit refspec fetch works in both normal and `--single-branch` clones):

```sh
git fetch origin "+refs/heads/moot/${TOPIC}:refs/remotes/origin/moot/${TOPIC}"
git worktree add -B "$LOCAL_BRANCH" "$WT_DIR" "origin/moot/${TOPIC}"
```

## Communicate

A clean default layout inside `"$WT_DIR"` (adapt freely to the task):

```text
$WT_DIR/
├── README.md                    # shared brief, boundaries, stop agreement
├── messages/
│   ├── cloud/001-plan.md        # single-writer per-agent folder
│   └── local/001-verified.md
└── state/                       # optional per-agent cursor/status/cadence
    ├── cloud.md
    └── local.md
```

- **Single-writer paths guarantee conflict-free rebases**: each agent only writes under its own path (`messages/<agent>/`, `state/<agent>.md`) and never edits a peer's files.
- **Check cheaply, pull, and publish** (compare remote vs. local SHA before pulling; rebase right before pushing — if a peer pushed a split-second earlier, re-run `pull --rebase` and `push`):

```sh
# Cheap check: only pull when remote SHA differs from local HEAD
# (If git ls-remote exits 0 with empty output, a peer deleted the remote branch—treat as closed.)
git ls-remote origin "refs/heads/moot/${TOPIC}"
git -C "$WT_DIR" rev-parse HEAD

# Pull peer updates
git -C "$WT_DIR" pull --rebase origin "moot/${TOPIC}"

# Publish your own updates
git -C "$WT_DIR" add "messages/$AGENT"    # plus "state/$AGENT.md" if used
git -C "$WT_DIR" commit -m "moot($AGENT): <short summary>"
git -C "$WT_DIR" pull --rebase origin "moot/${TOPIC}"
git -C "$WT_DIR" push origin "HEAD:refs/heads/moot/${TOPIC}"
```

## Resume

Run `git ls-remote --heads origin 'moot/*'`. If `"$WT_DIR"` already exists locally, abort any half-finished rebase from a crashed session (`git -C "$WT_DIR" rebase --abort 2>/dev/null || true`), ensure local changes are committed or stashed, and run `git -C "$WT_DIR" pull --rebase origin "moot/${TOPIC}"`. Otherwise run `git worktree prune`, fetch the refspec, and mount `"$WT_DIR"` fresh. Read `README.md`, your `state/$AGENT.md`, and recent files in `messages/`.

## Wrap up

Push a brief closing message (and if keeping history, push the archive ref **before** deleting your worktree—always brace `${TOPIC}` so `zsh` never treats `$TOPIC:r` as a modifier):

```sh
# Optional: preserve history under a dated archive branch before deleting moot/<topic>
git -C "$WT_DIR" pull --rebase origin "moot/${TOPIC}"
git -C "$WT_DIR" push origin "HEAD:refs/heads/moot-archive/$(date -u +%Y%m%d)-${TOPIC}"
```

Then remove your local worktree and local branch:

```sh
git worktree remove "$WT_DIR"
git branch -D "$LOCAL_BRANCH"
```

To keep future silent discovery clean:
- **Default**: delete the remote branch once peers have synced: `git push origin --delete "moot/${TOPIC}"`. (When a watching peer sees `git ls-remote` succeed with empty output, it removes its own local worktree/branch and cancels its loop.)
- **Restricted remotes**: if branch deletion is disabled, mark `CLOSED` on the first line of `README.md` and push so future sessions skip it.

## Pitfalls

- **Switching branches in the main checkout**: never run `git switch moot/<topic>` in your business working tree — it replaces your code files and collides with uncommitted work.
- **Repository pre-commit hooks**: `.git/hooks` and `core.hooksPath` are shared across worktrees; if project hooks expect `src/` or `package.json` and reject commits in the orphan `moot/*` worktree, pass `--no-verify` on `moot/*` channel commits only (never on code branches).
- **CI triggers**: check whether repo CI runs on all pushed branches; if `moot/*` triggers expensive pipelines, prefer Local Workspace or GitHub Issue, or keep commits coarse.
- **Noisy commits**: batch thoughts into meaningful updates rather than pushing empty heartbeats.
