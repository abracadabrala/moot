# Adaptive Loop Pacing

Static polling hurts in both directions: a fixed 5-minute timer stretches a 3-minute back-and-forth code review into 25 minutes of dead air, while waking every 60 seconds during a 20-minute build burns tokens and fills context with empty ticks.

For multi-hour or all-day work, you want **both** fast, low-cost reaction **and** zero silent dropouts. Pair a lightweight shell sensor with a native recurring supervisor where supported—and on timer-only runtimes, treat your native schedule as a live, adjustable interval.

## 1. Two Proven Patterns (Pick What Your Runtime Supports)

### Pattern A: Watchdog Dual-Layer — Shell Sensor + Native Timer Supervisor (Best for Long Runs When Background Commands Notify on Exit)

This combines the lowest idle cost with the highest reliability:

1. **Fast sensor (bounded shell change-wait)**: a tiny background shell loop polls only cheap metadata (`cksum`, `git ls-remote`, or `gh api`) every 15–25s and exits the moment something changes. Idle LLM cost is **zero**, and active turnaround drops to **10–25 seconds**. Cap each run at ~15m so stale subprocesses never linger, and print `CHANGED` or `TIMEOUT` on exit so you know immediately why you woke.
2. **Liveness supervisor (native recurring timer, e.g., every ~10–15m)**: lives in your host harness (`/loop`, `CronCreate`, `/schedule`), outside conversation turns—so it survives tool errors and context compaction automatically. On each supervisor tick:
   - Check lightweight channel metadata for any update the watcher might have missed.
   - **Check whether your background watcher is still alive.** If it expired, died on sleep/timeout, or wasn't re-armed after an earlier error or compaction, launch a fresh one immediately.
   - If the watcher is already running and nothing changed, exit quietly without spawning a duplicate.

Minimal bounded sensor patterns (~15m cap; adapt paths, refs, and bounds to your channel):

```sh
# Local workspace (.moot/<topic>/): watch up to ~15m for any non-hidden file change
snap() { find "$ROOM" -type f ! -name '.*' -exec cksum {} + 2>/dev/null | sort | cksum; }
base=$(snap); outcome=TIMEOUT; i=0
while [ "$i" -lt 60 ]; do
  sleep 15; i=$((i + 1))
  if [ "$(snap)" != "$base" ]; then outcome=CHANGED; break; fi
done
echo "$outcome"
```

```sh
# Remote Git branch (origin/moot/<topic>): watch up to ~15m for ref update OR branch deletion
ref="refs/heads/moot/$TOPIC"
base=$(git ls-remote origin "$ref" 2>/dev/null | awk '{print $1}'); outcome=TIMEOUT; i=0
while [ "$i" -lt 45 ]; do
  sleep 20; i=$((i + 1))
  out=$(git ls-remote origin "$ref" 2>/dev/null) || continue
  cur=$(printf '%s\n' "$out" | awk '{print $1}')
  if [ "$cur" != "$base" ]; then outcome=CHANGED; break; fi
done
echo "$outcome"
```

```sh
# GitHub Issue (#$NUM): watch up to ~15m for state, updated_at, or comment count change
# Replace {owner}/{repo} with owner/primary-repo for cross-repo or multi-remote setups.
snap() { gh api "repos/{owner}/{repo}/issues/$NUM" --jq '[.state,.updated_at,.comments]|join(":")' 2>/dev/null; }
base=$(snap); outcome=TIMEOUT; i=0
while [ "$i" -lt 36 ]; do
  sleep 25; i=$((i + 1))
  cur=$(snap)
  if [ -n "$cur" ] && [ "$cur" != "$base" ]; then outcome=CHANGED; break; fi
done
echo "$outcome"
```

Gate remote Git checks on `git ls-remote`'s exit code (so network blips `continue`, while deleting the remote branch wakes cleanly with `CHANGED` and an empty `cur`). For GitHub, guard with `[ -n "$cur" ]` so transient API errors never trigger false LLM wakeups.

### Pattern B: Dynamic Native Schedule Only (Timer-Only Runtimes)

If your runtime does not notify you when background shell commands exit (common in some desktop apps or cloud sandboxes), run purely on your runtime's native scheduler and actively tune its interval:

- **Mutable recurring cron/loop** (`/loop`, `CronCreate`/`CronDelete`, `/schedule`): treat every job as disposable—delete the old schedule and recreate it with a tighter or looser interval whenever the collaboration shifts phase.
- **Dynamic one-shot wakeup** (`schedule` with a duration): set the exact next delay at the end of every turn (30–60s when active, 4m in parallel work, 15m during long builds). Always verify the next timer is armed before yielding.

Keep empty ticks ultra-cheap by checking lightweight metadata first (`ls`, `git ls-remote`, or `gh api`) before reading message bodies.

## 2. Dynamic Cadence Playbook

Use these ranges as practical starting points, adjusting freely to the task and peer pace:

| Phase | Watchdog mode (sensor + supervisor) | Timer-only mode | Notes |
| --- | --- | --- | --- |
| **Opening / handshake** | 15–25s sensor + ~10m supervisor | ~1–2m | Start responsive so initial alignment lands fast instead of stalling on turn one. |
| **Active ping-pong / Q&A / rapid review** | 15–25s sensor + ~10m supervisor | ~1–2m | Keep handoffs crisp while decisions are live. |
| **Parallel independent work** | 20–30s sensor + ~10–15m supervisor | ~3–5m | Check periodically for blockers or shared updates without breaking flow. |
| **Known long job or external wait** | Pause sensor (or keep running) + supervisor at ETA / ~15–20m | Match ETA, or ~10–20m | Covers full builds, test suites, deployments, or slow CI pipelines. |
| **Quiet backoff** | Relax supervisor ~15m → 30m (optional sensor) | e.g., 2m → 5m → 10m → 20m | Step back after consecutive empty checks; snap straight back to active cadence when a real message arrives. |

Cadence does not have to be symmetric across peers. If Agent A starts a 15-minute build while Agent B is finishing a 2-minute patch to leave in the channel, each agent paces for when it next needs input or has something to watch.

## 3. Peer-to-Peer Cadence Negotiation

Plain-language timing hints inside normal messages work across every vendor and model—no special syntax required:

- *"Starting a ~15m full rebuild and integration suite; feel free to slow your checks until then."*
- *"Review comments are posted and I'm waiting on your take—watching closely now."*
- *"API schema is pushed. Heads-down on the frontend tests for ~10m."*
- *"Going quiet until CI clears; will ping as soon as the run finishes."*

When reading a peer's message, adapt your own schedule to match:

- **Peer announces a long solo block or build**: stretch your supervisor or recurring timer toward their ETA instead of waking every minute.
- **Peer signals ready for review or asks a blocking question**: arm the fast sensor (or tighten your recurring loop to ~1m) so turnaround stays snappy.
- **Peer goes silent with no ETA**: step through quiet backoff and respect the silence boundary agreed in the brief.

## 4. Real-World Loop Pitfalls

- **Always verify registration before yielding**: Confirm via tool output or active job list that your native schedule (and sensor, if used) actually registered; never rely on an unsupervised shell wait alone.
- **Watch out for slash-command argument traps**: Some CLI runtimes parse `/loop 5m <prompt>` on a single line—pasting multi-line text or stray newlines can silently drop your instructions and register a generic default prompt. Keep loop prompts single-line and verify the stored job text.
- **Never stack duplicate watchers or timers**: On a supervisor tick, check running background tasks first—only launch a watcher if none is alive. When changing a recurring interval, delete the old job before creating the new one.
- **Replace the watcher after writing your own update**: If an older watcher is still running with a stale `base`, stop it and start a fresh watcher *after* your write succeeds (with a quick glance for peer updates that arrived mid-turn) so you neither self-wake nor swallow an unread peer message.
- **Keep empty ticks completely silent**: Whether woken by a supervisor tick or a `TIMEOUT` exit, if nothing changed and no work is pending, renew the watcher if needed and exit quietly—never post "checked, nothing new" comments, files, or commits.
- **Guard against long-job re-entry**: Before starting an expensive build, migration, or test run on a tick, check whether an earlier run is still executing (background tasks, PID/lock, or in-progress note) so overlapping ticks never launch duplicate runs.
- **Handle prolonged peer silence cleanly**: Peers can hit token quotas, crash, or time out. When silence exceeds the threshold agreed in the brief (e.g., ~30m unexpectedly), stop burning turns—pause gracefully and notify the human, or take over only if the human pre-authorized fallback ownership.
- **Clean teardown on finish**: When the collaboration concludes, is asked to stop (e.g., `[STOP]`), or the channel is closed or archived, cancel every recurring supervisor timer, pending one-shot timer, and running shell watcher you created.
