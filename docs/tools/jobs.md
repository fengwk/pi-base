<p align="center">
  🌐 <a href="jobs.md">English</a> · <a href="jobs.zh-CN.md">简体中文</a>
</p>

# `job_list`, `job_cancel`, and `job_wait`

[← Tool index](README.md) · [Shared architecture](../architecture.md)

`job_list`, `job_cancel`, and `job_wait` are runtime-owned tools derived independently whenever [`shell`](shell.md) or [`task`](task.md) remains available after Agent, model, depth, and host/extension filtering. Each tool has its own permission rule (`permission.job_list`, `permission.job_cancel`, `permission.job_wait`). The legacy single `jobs` tool and `permission.jobs` are removed with no runtime alias. Use `read` on a shell job's log path to inspect output without polling.

## Tools

- `job_list({})` shows this session's direct jobs (running, waiting for child jobs, or stopping) and visible detached processes, including those started by its subagents. Shell rows include log paths. Takes no arguments.
- `job_cancel({ ids: ["jb_…"] })` requests stops together. Replace the placeholder with full job IDs. A full `se_…` also resolves to that subagent's current job. Duplicate targets count once. Stopping a subagent includes its managed descendants, not detached processes. Its session remains resumable after release.
- `job_wait({ ids: ["jb_…"] })` yields the current turn until **any one** specified direct managed background job ends or new input resumes the session. It is model-only (`exposure: "model-only"`), must be the **only tool call** in the assistant message (optional brief status text is allowed), accepts one or more full `jb_…` job IDs owned on the current branch (detached processes and `se_…` session IDs are not waitable), and deduplicates valid IDs in first-seen order.

## Explicit waiting semantics (`job_wait`)

- **Strict selection, any-one-ends, one-shot:** During an active wait, results for non-selected jobs are still recorded once without waking the session. When **any one** selected target ends, the wait is released and future receipts return to default delivery. An ordinary result wakes the session once (including any quiet results recorded in the meantime), but release is not itself a wake: a target stopped quietly through `/jobs` records its receipt without waking the root, and `job_cancel` on a target sends no separate receipt and starts no run. Later results can wake normally.
- **No blind blocking:** If a target has already ended before `job_wait` installs (including while waiting on a `permission.job_wait: "ask"` confirmation), `job_wait` returns that target's factual status immediately without pausing. Invalid batches (unknown, foreign, ancestor, grandchild, detached, `se_…`, or sibling tool calls in the same turn) fail the entire call without pausing or leaking foreign job state.
- **Results arrive via normal receipts:** `job_wait` never returns job output as a second tool reply. Results still arrive through `<shell_result>` / `<subagent_result>` receipts.
- **Input and interruption:** Delivered user input or a committed steer ends the wait. A rejected, withdrawn or rolled-back steer does not. Aborting an active run, navigating with `/tree`, reloading or closing the session also clears the wait. Aborting while idle or cancelling navigation leaves it intact.
- **Finite modes and subagents:** In `--print` and `--mode json`, the runtime holds the turn until a target ends, new input requires a turn, or the host is interrupted or shut down. In subagents, `job_wait` suppresses wake-ups from unread non-target results and defers `max_turns` reminders until the next ordinary tool call.

## New receipts and live jobs

Receipts pending at the same delivery boundary can share one wake-up. Normal results are saved separately per job. The runtime neither waits on a timer to collect results nor waits for the whole group to finish. Receipts that finish during automatic or manual compaction are committed before the first post-compaction working request so the model sees them without an extra turn.

When the model receives new receipts and this session still owns active jobs, the request includes one live snapshot: up to eight short labels plus a count of any omitted jobs. It covers direct managed commands and subagent jobs, including waiting and stopping jobs, but not grandchildren or detached processes. The snapshot is not saved, does not rewrite receipts and causes no extra wake-up.

## Cancel output (`job_cancel`)

Read each outcome in request order, even if the tool reports an error. A stop initiated by this call sends **no separate receipt**. If completion, failure or timeout won first, cancellation does not replace that outcome. For a past job, a **pending** receipt is queued, not guaranteed to arrive. A **recorded** outcome is already in the session history; no further receipt is expected. Repeating a cancellation does not resend results. A lost or unknown ID is not proof that a process exited.

If cleanup is **unconfirmed**, the process may still be running. `job_cancel` reports an error for any `stop unconfirmed` result, even when the receipt is queued or already recorded. A shutdown request on exit (`stop requested on exit`) is not itself a cleanup failure. A historical PID alone cannot establish process identity or status. A detached process with unconfirmed cleanup remains listed.

## User controls

**Inspect results.** `/jobs` lists active work and services. When the root session or a subagent has an active `job_wait` selection, the jobs widget indicates `waiting for any of N` and removes the hint once the wait clears. After a job ends, look in the transcript of the session that started it. Each receipt defaults to a single title line, even for failures and timeouts. A batch stop stays together, with unconfirmed stops counted separately. Expand for the saved details, including the source and individual outcomes. This does not read logs, change history or wake the model.

In full-screen mode, click a title to toggle just that item. Pi's `app.tools.expand` (default `Ctrl+O`) toggles the entire view, overriding individual choices. New items follow the view setting. The `/subagent` panel has its own setting. The keyboard works without a mouse.

**Compaction and recovery.** The TUI shows relevant jobs for each event:

- **Jobs at compaction** counts direct jobs and visible detached services separately at that moment. Expand for the full snapshot; scroll up past a long summary if needed. Use `/jobs` for live status.
- After a fork, **not inherited** means the new session will not receive a result for that start record. On reopen, resume, reload, or `/tree`, **untracked** means no result is expected on this branch, not that a process has exited. A notice appears above the editor until the reminder is recorded in the transcript. Expand it for log paths or subagent session IDs.
- When you reopen a session after a normal quit, **stop requested on exit** identifies a shutdown request rather than a missing result. **Stop unconfirmed** means cleanup could not be verified.

**Interrupt a run.** Esc in the root TUI or RPC `abort` interrupts the active root run, including foreground commands and unfinished launches. It withdraws queued subagent steers not yet written to the child session and releases an active `job_wait` selection. Already dispatched shell and subagent jobs keep running under their original owners and timeout rules. Established detached processes also continue, with no timeout or receipt.

**After interruption**, queued and later receipts are recorded once without waking the root. Only delivery of your next user message restores automatic wake-ups for future receipts. The model sees the recorded results with that message. When the root is idle, neither Esc nor RPC `abort` changes jobs, an active `job_wait` selection, or wake-ups. After a normal run, receipts can still wake the root.

**Stop work explicitly.**

- Open `/jobs` or `/subagent` in the root TUI. Press `x` to stop the selected job and its managed descendants, or the selected detached process. `X` stops all managed jobs in the root tree, never detached processes. The model can request stops with `job_cancel({ ids: ["jb_…"] })`.
- User stops go to the direct owner. Stopping only a descendant can wake its active subagent owner, not the root. Stopping the owner instead leaves a record in its session for each managed child stopped as a consequence, including the original trigger when known. These records do not wake the stopped owner.
- `/subagent <id-or-prefix>` opens a session by full ID or unique prefix, with or without `se_`.
- `/new`, `/resume`, `/fork` and `/reload` wait for managed cleanup or report failure in the old session. Quitting Pi may hand off termination without confirming exit. `/tree` stops only jobs whose start records are absent from the destination path. None of these actions stops detached processes.

**SDK hosts.** Use `await runtime.dispose()` on `AgentSessionRuntime` when you need in-flight runs to abort, shutdown handlers to finish, and stop receipts to be recorded. Do not treat synchronous `session.dispose()` as an equivalent substitute: it skips `session_shutdown`, cannot wait for an in-flight run, queued follow-ups, or later stop receipts, and defers mid-tool receipts through Pi's quiet queue to keep tool call/result ordering intact. Cleanup failures go to stderr.
