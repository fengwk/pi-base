<p align="center">
  🌐 <a href="jobs.md">English</a> · <a href="jobs.zh-CN.md">简体中文</a>
</p>

# `job_list` and `job_cancel`

[← Tool index](README.md) · [Shared architecture](../architecture.md)

`job_list` and `job_cancel` are runtime-owned tools derived independently whenever [`shell`](shell.md) or [`task`](task.md) remains available after Agent, model, depth, and host/extension filtering. Each tool has its own permission rule (`permission.job_list` or `permission.job_cancel`). The legacy `jobs` tool has no alias; `permission.jobs` raises a [migration error](../configuration.md#permission). Existing history remains readable. Use `read` on a shell job's log path to inspect output without polling.

## Tools

- `job_list({})` shows this session's direct jobs (running, waiting for child jobs, or stopping) and visible detached processes, including those started by its subagents. Shell rows include log paths. Takes no arguments.
- `job_cancel({ ids: ["jb_…"] })` requests stops together. Replace the placeholder with full job IDs. A full `se_…` also resolves to that subagent's current job. Duplicate targets count once. Stopping a subagent includes its managed descendants, not detached processes. Its session remains resumable after release.

## New receipts and live jobs

The `shell` and `task` descriptions tell the agent to work only on tasks that do not depend on needed results while waiting, and to end the current turn without claiming completion if none remain, without polling, sleeping, or redoing in-flight work. Ordinary `<shell_result>` and `<subagent_result>` receipts are handled automatically at eligible boundaries and can wake the session. In `--print` and `--mode json`, the runtime waits for unfinished managed work before normal exit. Subagents likewise wait for their own managed work before reporting, not for detached processes.

Receipts pending at the same delivery boundary can share one wake-up. Normal results are saved separately per job. The runtime neither waits on a timer to collect results nor waits for the whole group to finish. New receipts eligible during automatic or manual compaction are submitted before the first post-compaction working request, without an extra turn. The first working request after compaction also gets a digest of up to 8 job results no longer visible on the current branch because of that compaction, with status and log paths or subagent session references. The digest deduplicates by job ID, skips IDs with visible receipts, and prioritizes cleanup risks, failures and timeouts. It can be included again after an error, interruption, or truncated response, but not after a successful response. The digest does not replay receipts, write additional history or trigger another wake-up, and does not guarantee the model processes the results.

Only summary requests made when `compactionModel` is configured (and differs in model or `compactionThinkingLevel`) shorten long receipts and label their source. Ordinary requests and Pi's native compaction fallback are unchanged.

When the model receives new receipts and this session still owns active jobs, the request includes one live snapshot: up to eight short labels plus a count of any omitted jobs. It covers direct managed commands and subagent jobs, including waiting and stopping jobs, but not grandchildren or detached processes. The snapshot is not saved, does not rewrite receipts and causes no extra wake-up.

## Cancel output (`job_cancel`)

Read each outcome in request order, even if the tool reports an error. A stop initiated by this call sends **no separate receipt**. If completion, failure or timeout won first, cancellation does not replace that outcome. For a past job, a **pending** receipt is queued, not guaranteed to arrive. A **recorded** outcome is already in the session history; no further receipt is expected. Repeating a cancellation does not resend results. A lost or unknown ID is not proof that a process exited.

If cleanup is **unconfirmed**, the process may still be running. `job_cancel` reports an error for any `stop unconfirmed` result, even when the receipt is queued or already recorded. A shutdown request on exit (`stop requested on exit`) is not itself a cleanup failure. A historical PID alone cannot establish process identity or status. A detached process with unconfirmed cleanup remains listed.

## User controls

**Inspect results.** `/jobs` lists active work and services. After a job ends, look in the transcript of the session that started it. Each receipt defaults to a single title line, even for failures and timeouts. A batch stop stays together, with unconfirmed stops counted separately. Expand for the saved details, including the source and individual outcomes. This does not read logs, change history or wake the model.

In full-screen mode, click a title to toggle just that item. Pi's `app.tools.expand` (default `Ctrl+O`) toggles the entire view, overriding individual choices. New items follow the view setting. The `/subagent` panel has its own setting. The keyboard works without a mouse.

**Compaction and recovery.** The TUI shows relevant jobs for each event:

- **Jobs at compaction** counts direct jobs and visible detached services separately at that moment. Expand for the full snapshot; scroll up past a long summary if needed. The snapshot is neither live status nor a delivery guarantee; use `/jobs` for live status.
- After a fork, **not inherited** means the new session will not receive a result for that start record. On reopen, resume, reload, or `/tree`, **untracked** means no result is expected on this branch, not that a process has exited. A notice appears above the editor until the reminder is recorded in the transcript. Expand it for log paths or subagent session IDs.
- When you reopen a session after a normal quit, **stop requested on exit** identifies a shutdown request rather than a missing result. **Stop unconfirmed** means cleanup could not be verified.

**Interrupt a run.** Esc in the root TUI or RPC `abort` interrupts the active root run, including foreground commands and unfinished launches. It withdraws queued subagent steers not yet written to the child session. Already dispatched shell and subagent jobs keep running under their original owners and timeout rules. Established detached processes also continue, with no timeout or receipt.

**After interruption or a stop-all**, eligible queued and later receipts are recorded once without waking the root. When the root is idle, Esc on the main editor or RPC `abort` also pauses automatic wake-ups without stopping jobs. Esc that closes a panel or dialog, cancels autocomplete, or leaves bash input mode is left to that UI action and does not change wake state. Manual compaction preserves the current wake state: it neither pauses automatic wake-ups nor re-arms them.

Only delivery of a new user message after the pause restores automatic wake-ups for future receipts; that request can use results already recorded on its branch. User input already queued when the pause began, custom extension messages, panel actions and compaction do not resume it. Without a pause, receipts after a normal run can still wake the root.

**Stop work explicitly.**

- Open `/jobs` or `/subagent` in the root TUI. Press `x` to stop the selected job and its managed descendants, or the selected detached process. `X` stops all managed jobs in the root tree, never detached processes; confirming `X` immediately pauses root automatic wake-ups while jobs stop. The model can request stops with `job_cancel({ ids: ["jb_…"] })`.
- User stop receipts go to the direct owner without waking the root. Stopping only a descendant can wake its active subagent owner. Stopping the owner instead leaves a record in its session for each managed child stopped as a consequence, including the original trigger when known. These records do not wake the stopped owner. Cancellation and natural completion race on one terminal claim: the first recorded outcome wins, and a late completion never adds a second result receipt.
- When a user cancellation's shutdown cannot be confirmed, the outcome is **`unknown`**, not `failed`: the cancellation was requested, but task completion was never observed. The record and its `<shell_result>` / `<subagent_result>` block keep `state="unknown"`, `cleanup: "unconfirmed"`, the `user` / `jobs_panel` stop reason and `Stop unconfirmed` details. The root still only records it without waking; a still-running direct subagent owner can process it, and history lookups report `stop unconfirmed`. Real timeout cleanup failures and model or lifecycle cleanup failures keep `failed` with unconfirmed cleanup. `unknown` is an outcome value only, never a stop action or natural completion kind.
- `/subagent <id-or-prefix>` opens a session by full ID or unique prefix, with or without `se_`.
- `/new`, `/resume`, `/fork` and `/reload` wait for managed cleanup or report failure in the old session. Quitting Pi may hand off termination without confirming exit. `/tree` stops only jobs whose start records are absent from the destination path. None of these actions stops detached processes.

**SDK hosts.** Call `await session.bindExtensions(...)` before starting a managed background shell job or a direct asynchronous `task`. Prefer `await runtime.dispose()` on `AgentSessionRuntime` to abort in-flight runs, finish shutdown handlers and record stop receipts. Synchronous `session.dispose()` explicitly blocks late tool calls, but skips `session_shutdown` and does not wait for in-flight runs, queued follow-ups or later stop receipts. Mid-tool receipts are deferred through Pi's quiet queue to preserve tool call/result order; before appending receipts during shutdown, the runtime checks which are already recorded. Cleanup failures go to stderr.
