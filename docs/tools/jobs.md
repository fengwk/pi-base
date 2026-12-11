<p align="center">
  🌐 <a href="jobs.md">English</a> · <a href="jobs.zh-CN.md">简体中文</a>
</p>

# `jobs`

[← Tool index](README.md) · [Shared architecture](../architecture.md)

## Purpose

Lists and cancels background work started by `shell` and `task`, including detached processes started by your subagents. The tool is automatically available when the final tool set contains `shell` or `task`.

## Actions

| Action | Parameters | Behavior |
|--------|------------|----------|
| `list` | — | Lists your running background jobs and visible detached processes. An empty list is reported as `No jobs are running.` |
| `cancel` | `ids: string[]` | Stops the specified job IDs (`jb_…`) and reports an outcome for each ID. Cancelling a subagent job also stops its background jobs, but not its detached processes; the subagent session remains available to resume with `task`. |

`se_…` IDs are tolerated by `cancel` as a fallback to cancel that subagent's running job; normally pass the `jb_…` job ID. `jobs` does not provide `wait` or polling. Results are delivered automatically, and shell output so far can be inspected with `read` using the log path shown in the start reply or list.

## List output

A list includes running jobs and detached processes. Subagent rows can indicate that the subagent is waiting for its own jobs; detached rows started by another session identify that session.

```text
Jobs:
- jb_… shell, running 4m: `npm run e2e`. Output: /tmp/pi-base-jobs/<session-id>/jb_….log
- jb_… subagent se_… (explorer), waiting for 1 job, 6m: "Trace the auth flow"
Detached processes:
- jb_… PID 41235, running 2h: `npm run dev`. Output: /tmp/pi-base-jobs/<session-id>/jb_….log
- jb_… PID 41377, running 5m: `npm run storybook`, started by subagent se_…. Output: /tmp/pi-base-jobs/<session-id>/jb_….log
```

## Cancel output

Each requested ID receives one outcome. A previously finished job's result is delivered separately. If a job is no longer tracked after a restart or fork, the reply may include the PID from its start record; check the process before stopping it manually.

```text
- jb_…: cancelled.
- jb_…: cancelled, with 1 background job its subagent started. The subagent keeps its session; resume it with task if needed.
- se_…: cancelled its running job jb_…. The subagent keeps its session; resume it with task if needed.
- jb_…: already finished; its result is delivered separately.
- jb_x: not found among your running jobs.
- jb_…: no longer tracked, because pi restarted or this session was forked after it started. It may still be running as PID 41235; check with `ps -p 41235` before stopping it.
```
