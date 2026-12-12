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

- In the root TUI, open `/jobs` or `/subagent`. Select a detached process explicitly to stop it; `X` stops only managed work. `/subagent <id-or-prefix>` opens a session by full ID or unique prefix, with or without `se_`.
- Esc or RPC `abort` during an active root run also stops its managed job tree. Idle Esc leaves jobs alone. **On Pi 1.9.1, RPC `abort` with only background work left does not stop it.** Request explicit cancellation instead.
- `/new`, `/resume`, `/fork` and `/reload` wait for managed cleanup or report failure in the old session. Quitting Pi may hand off termination without confirming exit. `/tree` stops only jobs whose start records are absent from the destination path. None of these actions stops detached processes.
