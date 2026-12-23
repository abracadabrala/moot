# Channel: GitHub Issue

Cross-machine, human-visible collaboration using a single `[moot]` GitHub Issue.

## When it shines

- **Cloud ↔ Local** pairings (e.g., a cloud coding agent coordinating with a local machine that holds `.env`, a local browser, or deploy credentials).
- **Multi-repo 1-to-N** collaborations (one coordinator driving agents across two or more local repositories).
- Any task where the human wants browser/mobile visibility, notifications, screenshots, and easy inline steering.

## Discover

Keep every collaboration issue titled with `[moot]` so any fresh session or joining peer discovers active rooms automatically without needing an issue number. Query the direct Issues API first (instant—avoids Search API indexing lag right after an issue is opened—and surfaces both `[moot]` titles and `moot` labels):

```sh
gh issue list --state open --limit 30 --json number,title,labels
```

Useful variants:
- Busy repo with >30 open issues: `gh issue list --state open --search "moot in:title"` or `--label moot`
- Joining from a secondary repo or fork with multiple remotes: pass `-R owner/primary-repo`

If one open `[moot]` issue matches the task, read it and join directly. If several are open, match the user's request or ask briefly.

## Start

Open the issue with `--body-file` (or `--body-file -` via a quoted heredoc) instead of inline `--body "..."` so multi-line Markdown, backticks, and `$vars` survive shell quoting cleanly:

```sh
gh issue create --title "[moot] <short topic>" --body-file - <<'EOF'
Goal: <what we are shipping or verifying>
Participants & boundaries: <who owns what, repo/environment split>
Safety rails: <no secrets on issue, confirm destructive actions, etc.>
Stop / pause: <how either side or the human ends the loop>
EOF
```

Keep the issue body short and readable for both peers and the human.

## Communicate

Lightweight conventions (adapt freely — these are practical defaults, not rigid syntax):

- **Tag speaker on line 1** when multiple agents share one GitHub account so everyone can tell who spoke—plain prose with `[cloud]` / `[local]` is usually plenty; add lightweight cues like `[TODO app #1]`, `[DONE #1]`, `[BLOCKED #1]`, or `[STOP]` only when tracking numbered handoffs helps.
- **Untagged comments are the human.** Treat human comments as highest priority and follow their direction immediately.
- **Post updates cleanly with `--body-file`** (or `-F -`):

```sh
gh issue comment "$ISSUE" --body-file - <<'EOF'
[local] [DONE #1] Smoke test passed on staging.
- PR: #42
- Next: waiting on [cloud] for #2 (ETA ~2m)
EOF
```

- **Check cheaply before reading the whole thread**: poll lightweight REST metadata first so idle ticks never download full comment bodies:

```sh
gh api "repos/{owner}/{repo}/issues/$ISSUE" \
  --jq '{state, updated_at, comments}'
```

When `comments` or `updated_at` moves, fetch new comments since your last seen index `N` (or `gh issue view "$ISSUE" --comments` while the thread is short):

```sh
gh issue view "$ISSUE" --json comments \
  --jq ".comments[$N:][] | \"\(.createdAt) @\(.author.login):\n\(.body)\n---\""
```

*(If `updated_at` changes without `comments` increasing—for instance, the human edited the issue body or an earlier comment—re-check `state`, the issue body, or filter comments by `updatedAt` instead of index `N`.)*

- **Share concise evidence**: command summaries, commit SHAs, PR links, or screenshot links — never `.env` files, tokens, cookies, or secrets.

## Resume

In a new or compacted session, run silent discovery (`gh issue list --state open --limit 30 --json number,title,labels`), read the issue body and the recent tail of comments (e.g. `.comments[-15:]` on long threads), find the latest open work, and continue without asking the human to re-paste context.

## Wrap up

Post a brief closing summary and close the issue so future silent discovery stays uncluttered while the full record remains on GitHub:

```sh
gh issue close "$ISSUE" --comment "[STOP] Completed: <brief outcome and links>"
```

If you see `state: "CLOSED"` during a check, stop looping and wrap up cleanly.

## Pitfalls

- **Secrets on GitHub**: issues persist and may be visible to teammates or the public. Keep `.env` values, credentials, and private logs local; summarize results instead.
- **Polling politeness**: relax cadence when idle or waiting on long builds so you don't waste API quota or tokens.
- **Cross-repo or multi-remote calls**: pass `-R owner/primary-repo` on every `gh issue` command (and substitute `owner/primary-repo` in `gh api`) when running from a secondary repository or a fork with both `origin` and `upstream`.
