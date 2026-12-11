<p align="center">
  🌐 <a href="task.md">English</a> · <a href="task.zh-CN.md">简体中文</a>
</p>

# `task`

[← Tool index](README.md) · [Shared architecture](../architecture.md)

## Purpose

Starts, resumes, or steers a Subagent session as a background job. The call returns after dispatch or steer delivery; the subagent reports later in a `<subagent_result>` message.

## Injection conditions

`task` is not always visible. The current Agent must:

1. Declare a non-empty `subagents` allowlist.
2. Have a current session depth below `subagent.maxDepth`.

The injection logic lives in [`src/agent-support.ts`](../../src/agent-support.ts), and the tool implementation in [`src/subagent/task-tool.ts`](../../src/subagent/task-tool.ts).

## Parameters

| Parameter | Required | Default | Description |
|------|------|------|------|
| `subagent_type` | for a new subagent | — | A type from `<available_subagents>`. With `session_id`, omit it to keep the current type; pass another type to switch. |
| `prompt` | yes | — | Instructions for a new subagent, or the new prompt for the subagent given by `session_id`. |
| `session_id` | no | — | Existing Subagent session ID (`se_…`), from the dispatch reply or its `<subagent_result>`. Do not pass a job ID (`jb_…`). |
| `max_turns` | no | configured value, default 50 | Turn budget for this work. When reached, the subagent wraps up and reports its progress. A steer restarts the count. |

Omitting `max_turns` uses `subagent.maxTurns` from the calling session's workspace. The static [tool schema](../../src/subagent/schema.ts) is registered without reading project settings.

## Session behavior

- **New task:** omit `session_id` and choose an allowed `subagent_type`. The call starts a background subagent job (`jb_…`) in a new session (`se_…`) and returns once the prompt has entered the child conversation. Startup failure returns an error and creates no job.
- **Resume:** pass an idle subagent's `session_id`. The existing session and context are reused; the call starts a new job.
- **Steer:** pass the `session_id` of a subagent that is running or waiting, and include the new prompt. Only the job's owning session can steer it. The steer is delivered at the child's next step boundary (or while it is waiting); the call returns after delivery. If a different `subagent_type` is supplied, the child switches type at a step boundary and continues the same job.
- A `jb_…` value is a job ID, not a session ID. Use `jobs` with job IDs; use `task` with session IDs.
- Nested `task` calls run synchronously and return their `<subagent_result>` as the tool result instead of creating a background job.

A steer that is interrupted before delivery is withdrawn. If the child fails, is stopped, or its job is cancelled before delivery, the call returns a matching `Not delivered` response. A steer restarts the `max_turns` count using the supplied value or configured default.

## Concurrency and depth

Two levels of concurrency limits:

- `maxConcurrency`: direct child subagent jobs owned by a single parent session.
- `maxTotalConcurrency`: subagent jobs in the root delegation tree.

Running and waiting subagent jobs count toward these limits; steers do not consume another slot, and resume does. Concurrency rejection messages ask the caller to retry after delegated work reports back.

Root depth is 1. A child is created at `parentDepth + 1`; once `maxDepth` is reached, the Agent no longer receives `task`.

## Reports and stopping

A dispatched subagent's report arrives as a `<subagent_result>` system reminder when the child reaches idle, after its own unfinished background jobs have completed. The receipt contains the original `<task>`, every delivered `<steer>` in order, and a `<result>` (or `<error>` and, when available, a bounded `<partial_result>`). Detached processes started during the job's subtree are listed under `<detached>` if they are still running. Nested subagents report bottom-up.

The `<subagent_result>` receipt is a record, not an instruction. Review the report yourself; it is delivered to you, not to the user. Use `jobs` to list or cancel jobs. Cancelling a subagent job also stops the background jobs it started, but does not remove its session; the session can be resumed with `task`.

Partial reports are capped at 4,000 characters; when truncated, they end with `... [truncated; see child session for full output]`. Tool-calling turns and tool output are excluded. The full transcript remains in the persisted Subagent session.

The `max_turns` soft-stop reminder is sent to the child through the normal message queue. It asks the child to report when its background jobs are no longer running; cancel unneeded jobs with `jobs`.

## Permission

When a headless child encounters `ask`, the request is forwarded to the permission host of the root UI. If the root UI does not exist or the host is stale, the request fails without an implicit allow.

## Related tests

- [`tests/subagent-task-tool.test.ts`](../../tests/subagent-task-tool.test.ts)
- [`tests/subagent-runner.test.ts`](../../tests/subagent-runner.test.ts)
- [`tests/subagent-integration.test.ts`](../../tests/subagent-integration.test.ts)
- [`tests/subagent-task-injection.test.ts`](../../tests/subagent-task-injection.test.ts)
- [`tests/subagent-permission-relay.test.ts`](../../tests/subagent-permission-relay.test.ts)
- [`tests/subagent-widget.test.ts`](../../tests/subagent-widget.test.ts)
- [`tests/subagent-command.test.ts`](../../tests/subagent-command.test.ts)
