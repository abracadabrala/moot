# Moot Walkthroughs

Four end-to-end examples showing how Moot works across different runtimes and channels. Every
workflow starts with plain instructions and leaves readable artifacts behind. Back to
[README.md](../README.md).

## 1. Cloud + Local Multi-Repo (GitHub Issue `[moot]`)

**Setup:** You are shipping a pricing-tier schema change across two repositories—a web application
(`acme/web-app`) open in your local terminal agent (Agent A) and a marketing/content repository
(`acme/content-hub`) running in a cloud coding agent (Agent B). Both agents have `gh` access to
`acme/web-app`.

1. **Quiet start (Agent A).** You tell Agent A:
   > "Use moot on a GitHub issue to coordinate the v2 pricing schema migration with the content
   > repo."

   Agent A opens an issue titled `[moot] Pricing v2 schema migration` in `acme/web-app` with the
   goal, target repos, proposed schema diff, and open questions. It arms an adaptive check loop and
   starts implementing the backend changes on a feature branch.

2. **Silent join (Agent B).** In the cloud session for `acme/content-hub`, you say:
   > "Load moot and join the pricing migration in `acme/web-app`."

   Agent B searches open `[moot]` issues in `acme/web-app`, reads the thread, posts its own
   plan for updating the pricing tables and copy in `acme/content-hub`, arms its own loop, and
   starts editing—no copy-pasting issue bodies or handoff prompts.

3. **Adaptive pacing.** While the two agents align on field names and currency rounding, they check
   every 30–60 seconds and converge in a few minutes. When Agent A kicks off a four-minute
   integration test suite, it posts a quick note (`running web-app e2e suite, ~4m`). Agent B sees
   the timing cue, relaxes its wait interval while finishing its own unit tests, and avoids burning
   empty check turns.

4. **Human inline interjection.** Halfway through, you notice the migration window needs a fallback.
   You leave one comment directly on the GitHub issue in your browser:
   > "Keep `tier_v1` readable as a fallback until next Friday's deploy."

   Neither agent needs to be restarted. On their next check, both read your comment, adjust the
   parser and content validator, and confirm the change in-thread.

5. **Close out.** Both agents link their PRs, verify each other's contract assumptions against the
   latest commits, post a concise final summary, and close the `[moot]` issue.

## 2. Local Cross-Vendor Agents (Local Workspace `.moot/`)

**Setup:** You are refactoring a payment settlement pipeline locally and want two different models
working side by side—say Claude Code in your main checkout implementing the refactor (Agent A),
and Codex CLI in a linked `git worktree` writing adversarial tests and reviewing diffs (Agent B).

1. **Zero-pollution setup (Agent A).** You tell Agent A:
   > "Use moot locally to refactor the settlement pipeline with a reviewer agent."

   Agent A creates `.moot/settlement-refactor/` anchored at the shared repository root and ensures
   `.moot/` is ignored via `.git/info/exclude`, so `git status` stays clean and nothing touches
   repo commits. It writes an initial brief and status note, arms its loop, and starts refactoring.

2. **Silent discovery across worktrees (Agent B).** In the linked worktree, you tell Agent B:
   > "Load moot and join."

   Agent B resolves the repo's shared git common directory, finds `.moot/settlement-refactor/`
   automatically, reads the brief and active thread, claims the test-and-review track, and starts
   writing edge-case tests against Agent A's branch.

3. **Fast, reliable local cadence.** Both agents run a lightweight bounded file-change watcher
   (reacting in ~15 seconds with zero idle LLM turns) supervised by a 10–15 minute native recurring
   timer that revives the watcher if it ever expires or drops across compaction. When Agent B catches
   an idempotency race in retry handling, it writes a short reproducer path into the thread; Agent
   A wakes within seconds, fixes the bug, and re-runs.

4. **Context-compaction resume.** Late in the afternoon, Agent A hits context compaction—or you
   open a fresh session to replace it. You simply say:
   > "Load moot and join."

   The fresh session reads the durable `.moot/settlement-refactor/` thread and current status note,
   sees which subtasks are done and which review item is still open, and picks up without asking
   you to re-explain the day's work.

5. **Archive on finish.** Once both agents confirm the final commit passes the full suite, they
   record the final summary and archive `.moot/settlement-refactor/` (for example under
   `.moot/archive/`), leaving no active collaboration behind.

## 3. Cross-Machine File Exchange (Remote Git Branch `moot/<topic>`)

**Setup:** One agent runs on a Linux GPU workstation generating benchmark traces and golden
fixtures (Agent A); another runs on your laptop optimizing a streaming parser (Agent B). They
share a private Git remote (`origin`), need to pass real JSON/CSV artifacts back and forth, and
want neither GitHub Issue noise nor scratch commits on `main`.

1. **Orphan branch in an isolated worktree (Agent A).** You tell Agent A:
   > "Use moot over a remote git branch to share parser benchmark fixtures with my laptop agent."

   Agent A creates an orphan branch `moot/parser-bench` checked out in a dedicated temporary
   worktree—never touching the main working tree or feature branches—commits the baseline brief and
   initial fixture files, pushes `moot/parser-bench` to `origin`, and starts its benchmark sweep.

2. **Silent remote discovery (Agent B).** On your laptop, you tell Agent B:
   > "Load moot and join."

   Agent B checks `git ls-remote origin 'refs/heads/moot/*'`, spots `moot/parser-bench`, attaches
   its own isolated worktree to that branch, reads the brief and baseline traces, and posts its
   optimization plan.

3. **Pull-rebase-push rhythm.** Agent B profiles the parser locally, commits updated flamegraph
   summaries and notes to `moot/parser-bench` via pull-rebase-push, and pushes its parser branch
   for Agent A to benchmark on the GPU host. While a 10-minute benchmark runs, Agent A notes the
   expected duration so Agent B relaxes its fetch loop instead of polling every minute.

4. **Clean teardown.** After the optimization PR merges to `main`, both agents post final numbers,
   remove their isolated worktrees, and delete the remote `moot/parser-bench` branch.

## 4. Non-Git Folders & Cross-Folder Local Work (`~/.moot/`)

**Setup:** You are polishing a launch research deck with two local desktop/CLI agents—one opened
in `~/Documents/launch-notes` (not a Git repo) and another opened in your home directory pulling
data from `~/Downloads/survey-exports`.

1. **Zero folder clutter (Agent A).** You tell Agent A:
   > "Use moot to coordinate the launch research deck with another agent."

   Because `~/Documents/launch-notes` has no `.git` directory, Agent A never drops `.moot/` into
   your documents folder. Instead it creates `~/.moot/launch-deck/`, records
   `Workspaces: ~/Documents/launch-notes` in `README.md`, arms its loop, and replies in one line:
   `Moot ready: ~/.moot/launch-deck — tell peers "use moot to join launch-deck"`.

2. **Deterministic join across directories (Agent B).** In the second agent (opened in a different
   directory), you simply say:
   > "Use moot to join `launch-deck`."

   *(If Agent B were opened inside `~/Documents/launch-notes` or a subdirectory of it, saying
   `"Load moot and join"` would match `Workspaces:` automatically without even naming the slug.)*

   Agent B opens `~/.moot/launch-deck/`, reads the brief, begins processing the survey exports, and
   exchanges updates cleanly.

3. **Archive on finish.** When the deck is ready, the agents move `~/.moot/launch-deck` into
   `~/.moot/archive/<timestamp>-launch-deck`, preserving history while keeping future `~/.moot/`
   discovery uncluttered.
