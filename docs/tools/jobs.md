<p align="center">
  🌐 <a href="jobs.md">English</a> · <a href="jobs.zh-CN.md">简体中文</a>
</p>

# `jobs`

[← Tool index](README.md) · [Shared architecture](../architecture.md)

`jobs` follows the final availability of [`shell`](shell.md) or [`task`](task.md). `permission.jobs` still applies. There is no wait action: managed results arrive automatically. Use `read` on the log path to inspect output without polling.

## Actions

- `jobs({ action: "list" })` shows this session's direct jobs (running, waiting for child jobs or stopping) and visible detached processes, including those started by its subagents. Shell rows include log paths.
- `jobs({ action: "cancel", ids: ["jb_…"] })` requests stops together. Replace the placeholder with a full job ID. A full `se_…` also resolves to that subagent's current job. Duplicate targets count once. Stopping a subagent includes its managed descendants, not detached processes. Its session remains resumable after release.

## Cancel output

Read each outcome in request order, even if the tool reports an error. A stop initiated by this call sends **no separate receipt**. If completion, failure or timeout won first, its own result still arrives. Repeating a cancellation does not send another result. A lost or unknown ID is not proof that a process exited.

If cleanup is **unconfirmed**, the process may still be running. Check the PID, command and log before restarting; never stop a process based only on a historical PID. A detached process with unconfirmed cleanup remains listed.

## User controls

**Inspect results.** `/jobs` lists active work and services. After a job ends, look in the transcript of the session that started it. The receipt previews the end of shell output or the beginning of a subagent report. Press `Ctrl+O` (the default expand key) to see the full receipt delivered to the Agent, without rereading a log or rerunning the job.

**Compaction and recovery.** The TUI shows relevant jobs for each event:

- **Jobs at compaction** lists direct jobs and visible detached services at that moment. Press `Ctrl+O` for the full snapshot; scroll up past a long summary if needed. Use `/jobs` for live status.
- After a fork, **not inherited** means the new session will not receive a result for that start record. On reopen, resume, reload, or `/tree`, **untracked** means no result is expected on this branch, not that a process has exited. A notice appears above the editor until the reminder is recorded in the transcript. Expand it for log paths or subagent session IDs.
- When you reopen a session after a normal quit, **stop requested on exit** identifies a shutdown request rather than a missing result. If you see **stop unconfirmed**, verify process state before restarting.

**Interrupt a run.** Esc in the root TUI or RPC `abort` interrupts the active root run, including foreground commands and unfinished launches. It withdraws queued subagent steers not yet written to the child session. Already dispatched shell and subagent jobs keep running under their original owners and timeout rules. Established detached processes also continue, with no timeout or receipt.

**After interruption**, queued and later receipts are recorded once without waking the root. The model sees those results with your next message, which also restores automatic wake-ups for future receipts. A plain message does **not** resume a paused Goal; `/goal resume` restores both the Goal and wake-ups. When the root is idle, neither Esc nor RPC `abort` changes jobs or wake-ups. After a normal run, receipts can still wake the root.

**Stop work explicitly.**

- Open `/jobs` or `/subagent` in the root TUI. Press `x` to stop the selected job and its managed descendants, or the selected detached process. `X` stops all managed jobs in the root tree, never detached processes. The model can request stops with `jobs({ action: "cancel", ids: ["jb_…"] })`.
- `/subagent <id-or-prefix>` opens a session by full ID or unique prefix, with or without `se_`.
- `/new`, `/resume`, `/fork` and `/reload` wait for managed cleanup or report failure in the old session. Quitting Pi may hand off termination without confirming exit. `/tree` stops only jobs whose start records are absent from the destination path. None of these actions stops detached processes.
