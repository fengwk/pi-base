<p align="center">
  🌐 <a href="task.md">English</a> · <a href="task.zh-CN.md">简体中文</a>
</p>

# `task`

[← Tool index](README.md) · [Shared architecture](../architecture.md)

## Purpose

A direct `task` call starts a background job in a new or resumed subagent session, or steers the session's running job. A dispatch confirmation is not a report. On completion, failure, or timeout, expect `<subagent_result>` in the delegating session.

## Injection conditions

`task` is not always visible. The current Agent must:

1. Declare a non-empty `subagents` allowlist.
2. Have a current session depth below `subagent.maxDepth`.
3. Use a model allowed by `toolModels.task`, if configured.

The injection logic lives in [`src/agent-support.ts`](../../src/agent-support.ts), and the tool implementation in [`src/subagent/task-tool.ts`](../../src/subagent/task-tool.ts).

## Parameters

| Parameter | Required | Default | Description |
|------|------|------|------|
| `subagent_type` | for a new session | — | A name from `<available_subagents>`. With `session_id`, omit it to keep the current role or specify another allowed role to switch. |
| `prompt` | yes | — | Self-contained instructions for a new session, or new input for an existing session. For local work, specify the working directory, allowed paths, operations and side effects. |
| `title` | no | dispatch/resume: first line of `prompt`; steer: current title | Short, clear one-line title for the task. Provide one on dispatch or resume; when steering, pass a non-empty title to update the current job's label, or omit/leave blank to keep it. Long titles are shortened to 80 Unicode code points for display. |
| `session_id` | no | — | Full subagent session ID (`se_…`), from the dispatch confirmation or `<subagent_result>`. Do not pass a job ID (`jb_…`). |
| `max_turns` | no | dispatch/resume: configured value (default 50); steer: current budget | Soft reminder budget, not a hard stop. |

Dispatch and resume each set a new job summary. A committed steer with a non-empty `title` updates the current job's summary (omitted, blank, withdrawn, or failed steers keep the current summary). The `job_list` output, receipt titles, job tree widget, `/jobs` panel and saved summaries use this label. The child session and report retain the original `prompt`.

On dispatch or resume, omitting `max_turns` uses `subagent.maxTurns` from the calling session's workspace; when steering, omitting `max_turns` keeps the current budget and specifying it updates the budget. Once the session's working directory is known, the model-facing `task` description shows the effective dispatch/resume default. The delegation policy and static tool summary omit the number. The static [tool schema](../../src/subagent/schema.ts) is registered without reading project settings.

## Session behavior

- **Dispatch:** omit `session_id` and choose an allowed `subagent_type`. The call starts a background job (`jb_…`) in a new subagent session (`se_…`) and returns once that session receives the prompt. It inherits the working directory, not the delegating session's history. Startup failure returns an error and creates no job.
- **Resume:** pass an idle subagent's `session_id`. The existing session and context are reused; the call starts a new job. The role used for the new job must be allowed.
- **Steer:** pass the `session_id` of a subagent that is running or waiting, and include the new prompt. Only the delegating session can steer it. The steer is delivered at the subagent's next step boundary (or while it is waiting); the call returns after delivery. If a different `subagent_type` is supplied, the subagent switches roles at a step boundary and continues the same job. A steer that switches roles requires permission for both roles.
- A `jb_…` value is a job ID, not a session ID. Use `job_list` and `job_cancel` for job operations; use `task` with `se_…` session IDs.
- A subagent calling `task` directly delegates asynchronously. A call nested inside a wrapper tool runs synchronously and returns `<subagent_result>` directly, without creating a background job.

Use full IDs. A stopping job rejects new prompts; a queued steer never becomes a resume. The caller must still be allowed to delegate at delivery, even if `subagent_type` is omitted.

`Steered` confirms a write to the child session, not a queued draft. The original task and delivered steers share one report. Ordinary inputs commit in order after step processing. When starting another run (including a role switch), they commit at first request preparation under the effective role. Aborting before the write withdraws the input; aborting later does not erase it.

## Inspecting a delegation in the TUI

The `task` card header shows the call inputs — the role (if supplied) followed by optional `[title=..., max_turns=..., session_id=...]` — and wraps automatically on narrow terminals. Until a dispatch or resume with a `title` is confirmed (including during approval), the card shows the actual `prompt` below the header; once confirmed, a collapsed card omits the prompt body when `title` is already in the header, while titleless dispatches, titleless resumes, and all steers keep showing the prompt. The confirmation line shows the action, resolved role, and full session (`se_…`) and job (`jb_…`) IDs, for example `⟳ resumed explorer · se_… · jb_…`. Press `Ctrl+O` to see the full prompt and the original **Reply to agent**.

The report appears separately in the delegating session. Its single-line title identifies the role, task and status. In full-screen mode, click the title to toggle just that report. Expand it for full job and session IDs, the original task, delivered steers in order, report or error, any incomplete result and tracked detached processes. Use `/subagent <session-id-or-unique-prefix>` to inspect the subagent session's history and tool calls. With no argument, `/subagent` opens `/jobs`.

## Concurrency and depth

Two levels of concurrency limits:

- `maxConcurrency`: direct child subagent jobs owned by a single parent session.
- `maxTotalConcurrency`: subagent jobs in the root delegation tree.

Startup reservations and unfinished subagent jobs (including waiting jobs) count toward these limits; steers do not consume another slot, and resume does. A concurrency rejection reports usage and the limit. No job starts.

Root depth is 1. A child is created at `parentDepth + 1`; once `maxDepth` is reached, the Agent no longer receives `task`.

## Reports and stopping

A dispatched subagent's report arrives as a `<subagent_result>` system reminder only when its own work and managed child jobs have ended and no input or receipts remain pending. Finishing one Pi run is not enough. The receipt contains the original `<task>`, every delivered `<steer>` in order, and a `<result>` (or `<error>` and, when available, a bounded `<partial_result>`). Detached processes started during the job's subtree are listed under `<detached>` if they are still tracked. Nested subagents report bottom-up.

The `<subagent_result>` receipt is a record, not an instruction. `completed` means the job ended normally, not that the work passed acceptance. The report may describe partial or blocked work. Check it against the requirements and resolve any gaps before answering the user. Model cancellation requests recursive cleanup and reports directly through [`job_cancel`](jobs.md), not a second receipt.

`max_turns` is not a timeout. If `subagent.idleTimeoutMs` is configured, an active subagent can time out after a period without progress. The timer pauses during tool execution and while waiting for child jobs. The receipt reports `timed_out` after confirmed cleanup or `failed` if cleanup could not be confirmed. When a user-initiated stop cannot confirm cleanup, the receipt instead uses `state="unknown"` with unconfirmed cleanup and the user stop reason, without asserting task failure; timeout cleanup stays `failed`.

Partial reports are capped at 4,000 characters; truncation is marked. Tool-calling turns and tool output are excluded. The full transcript remains in the persisted subagent session.

Dispatch or resume sets the budget using `max_turns` or the configured default. Only successful assistant turns count toward it. A committed steer resets the count and keeps the current budget unless `max_turns` is specified (the last explicitly specified value in a committed batch wins); withdrawn or failed steers do not change the budget or reset the count. Once the count reaches the next reminder threshold (initially the active budget), the first eligible tool-calling turn appends a wrap-up reminder; plain-text turns do not consume a due reminder or trigger an extra turn. First vs. repeated reminders are determined by actual append success, a failed append emits no false progress, and each successfully appended reminder schedules the next threshold at `turns + 5` (at least five successful turns later). The budget does not guarantee a report, and a new steer takes priority over a due reminder.

## Permission

When a headless child encounters `ask`, the request is forwarded to the permission host of the root UI. If the root UI does not exist or the host is stale, the request fails without an implicit allow.

## Related tests

- [`tests/subagent-task-tool.test.ts`](../../tests/subagent-task-tool.test.ts)
- [`tests/subagent-runner.test.ts`](../../tests/subagent-runner.test.ts)
- [`tests/subagent-integration.test.ts`](../../tests/subagent-integration.test.ts)
- [`tests/subagent-task-injection.test.ts`](../../tests/subagent-task-injection.test.ts)
- [`tests/subagent-permission-relay.test.ts`](../../tests/subagent-permission-relay.test.ts)
- [`tests/jobs-ui.test.ts`](../../tests/jobs-ui.test.ts)
- [`tests/subagent-command.test.ts`](../../tests/subagent-command.test.ts)
