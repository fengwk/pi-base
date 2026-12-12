<p align="center">
  🌐 <a href="jobs.md">English</a> · <a href="jobs.zh-CN.md">简体中文</a>
</p>

# `jobs`

[← 工具索引](README.zh-CN.md) · [公共架构](../architecture.zh-CN.md)

最终工具集包含 [`shell`](shell.zh-CN.md) 或 [`task`](task.zh-CN.md) 时自动提供 `jobs`，调用仍受 `permission.jobs` 限制。没有等待操作，受管任务结果会自动送达。需要查看当前输出时用 `read` 读取日志，无需轮询。

## 操作

- `jobs({ action: "list" })` 列出本会话的直属任务（运行中、等待子任务或停止中）和可见的 detach 进程，包括子代理启动的服务。命令行条目包含日志路径。
- `jobs({ action: "cancel", ids: ["jb_…"] })` 同时请求停止各项。请将占位符换成完整任务 ID。完整的 `se_…` 也可指向该子代理当前的任务。重复目标只处理一次。停止子代理会递归停止受管子任务，不影响 detach 进程。旧实例释放后可恢复会话。

## Cancel 输出

即使工具报错，也要按请求顺序逐项查看结果。由本次调用发起的停止**不另发回执**。若完成、失败或超时先发生，原结果仍会送达。重复取消不会再发结果。任务丢失或 ID 未找到不代表进程已退出。

**清理未确认**表示进程可能仍在运行。重启前请核对 PID、命令和日志，不要仅凭历史 PID 停止进程。清理未确认的 detach 进程仍保留在列表中。

## 用户操作

- 在根会话 TUI 打开 `/jobs` 或 `/subagent`。停止 detach 进程须显式选中它；`X` 只停止受管任务。`/subagent <id-or-prefix>` 可用完整会话 ID 或无歧义前缀打开会话，`se_` 可省略。
- 根会话正在运行时，Esc 或 RPC `abort` 也会停止其受管任务树。空闲时按 Esc 不影响任务。**Pi 1.9.1 仅剩后台工作时，RPC `abort` 不会停止这些任务。** 请明确请求取消。
- `/new`、`/resume`、`/fork` 和 `/reload` 等待受管任务清理，失败时在旧会话报告。退出 Pi 时可能移交终止操作，不等待退出确认。`/tree` 只停止目标路径上没有启动记录的任务。这些操作均不停止 detach 进程。
