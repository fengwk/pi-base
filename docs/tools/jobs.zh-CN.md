<p align="center">
  🌐 <a href="jobs.md">English</a> · <a href="jobs.zh-CN.md">简体中文</a>
</p>

# `jobs`

[← 工具索引](README.zh-CN.md) · [公共架构](../architecture.zh-CN.md)

## 作用

列出并取消由 `shell` 和 `task` 启动的后台工作，也包括子代理启动的 detach 进程。最终工具集包含 `shell` 或 `task` 时，会自动提供此工具。

## 操作

| 操作 | 参数 | 行为 |
|------|------|------|
| `list` | — | 列出当前会话的运行中后台 job 和可见的 detach 进程。列表为空时返回 `No jobs are running.` |
| `cancel` | `ids: string[]` | 停止指定的 job ID（`jb_…`），并逐个返回结果。取消子代理 job 时也会停止它的后台 job，但不会停止它的 detach 进程；子代理会话仍保留，可用 `task` 恢复。 |

`cancel` 会容忍 `se_…` ID，将其作为取消该子代理运行中 job 的后备形式；通常应传入 `jb_…` job ID。`jobs` 不提供 `wait` 或轮询功能。结果会自动送达；若要查看 shell 当前输出，可用 `read` 读取启动回复或列表中显示的日志路径。

## List 输出

列表包含运行中的 job 和 detach 进程。子代理行可能显示它正在等待自己的 job；由其他会话启动的 detach 行会标明启动它的会话。

```text
Jobs:
- jb_… shell, running 4m: `npm run e2e`. Output: /tmp/pi-base-jobs/<session-id>/jb_….log
- jb_… subagent se_… (explorer), waiting for 1 job, 6m: "Trace the auth flow"
Detached processes:
- jb_… PID 41235, running 2h: `npm run dev`. Output: /tmp/pi-base-jobs/<session-id>/jb_….log
- jb_… PID 41377, running 5m: `npm run storybook`, started by subagent se_…. Output: /tmp/pi-base-jobs/<session-id>/jb_….log
```

## Cancel 输出

每个请求的 ID 都会得到一条结果。已结束 job 的结果会单独送达。如果 pi 重启或 fork 后 job 已不再跟踪，回复可能包含启动记录中的 PID；手动停止前请先检查对应进程。

```text
- jb_…: cancelled.
- jb_…: cancelled, with 1 background job its subagent started. The subagent keeps its session; resume it with task if needed.
- se_…: cancelled its running job jb_…. The subagent keeps its session; resume it with task if needed.
- jb_…: already finished; its result is delivered separately.
- jb_x: not found among your running jobs.
- jb_…: no longer tracked, because pi restarted or this session was forked after it started. It may still be running as PID 41235; check with `ps -p 41235` before stopping it.
```
