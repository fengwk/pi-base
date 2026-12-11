<p align="center">
  🌐 <a href="task.md">English</a> · <a href="task.zh-CN.md">简体中文</a>
</p>

# `task`

[← 工具索引](README.zh-CN.md) · [公共架构](../architecture.zh-CN.md)

## 作用

以后台 job 方式启动、恢复或 steer 一个 Subagent session。调用会在派发或 steer 送达后返回；子代理稍后通过 `<subagent_result>` 消息汇报。

## 注入条件

`task` 不是始终可见。当前 Agent 必须：

1. 声明非空 `subagents` allowlist。
2. 当前 session depth 小于 `subagent.maxDepth`。

注入逻辑位于 [`src/agent-support.ts`](../../src/agent-support.ts)，工具实现位于 [`src/subagent/task-tool.ts`](../../src/subagent/task-tool.ts)。

## 参数

| 参数 | 必填 | 默认 | 说明 |
|------|------|------|------|
| `subagent_type` | 新建子代理时必填 | — | `<available_subagents>` 中的一种类型。传入 `session_id` 时可省略以保留当前类型；传入另一种类型则切换类型。 |
| `prompt` | 是 | — | 新子代理的说明，或发给 `session_id` 指定子代理的新提示。 |
| `session_id` | 否 | — | 已有 Subagent session ID（`se_…`），可从派发回复或 `<subagent_result>` 中取得。不要传 job ID（`jb_…`）。 |
| `max_turns` | 否 | 配置值，默认 50 | 本次工作的回合预算。达到后，子代理会收尾并汇报进度。收到 steer 后重新计数。 |

省略 `max_turns` 时，按发起调用的会话工作目录读取 `subagent.maxTurns`。注册[工具 Schema](../../src/subagent/schema.ts) 时不读取项目配置。

## Session 行为

- **新任务：** 省略 `session_id` 并选择允许的 `subagent_type`。调用会在新 session（`se_…`）中启动后台子代理 job（`jb_…`），并在提示进入子代理对话后返回。启动失败会返回错误且不创建 job。
- **恢复：** 传入 idle 子代理的 `session_id`。复用已有 session 和上下文，并启动一个新 job。
- **Steer：** 传入正在运行或 waiting 的子代理 `session_id`，并提供新提示。只有该 job 的所属会话可以 steer。提示会在子代理下一步边界（或其等待期间）送达；调用在送达后返回。若提供不同的 `subagent_type`，子代理会在步骤边界切换类型，并继续同一个 job。
- `jb_…` 是 job ID，不是 session ID。使用 `jobs` 操作 job ID；使用 `task` 和 session ID。
- 嵌套 `task` 调用会同步运行，并将 `<subagent_result>` 作为工具结果返回，不会创建后台 job。

如果父代理的调用在送达前被中止，未送达的 steer 会撤回。如果子代理在送达前失败、被停止或 job 被取消，调用会返回相应的 `Not delivered` 回复。Steer 会按本次提供的值或配置默认值重新开始计算 `max_turns`。

## 并发与深度

两层并发限制：

- `maxConcurrency`：单个 parent session 所拥有的直接 child 子代理 job 数量。
- `maxTotalConcurrency`：root delegation tree 中的子代理 job 总数。

Running 和 waiting 的子代理 job 都计入上限；steer 不额外占用名额，resume 会占用名额。并发拒绝消息会要求调用方等委派工作汇报后重试。

Root depth 为 1。Child 的深度为 `parentDepth + 1`；达到 `maxDepth` 后，Agent 不再获得 `task`。

## 汇报与停止

派发的子代理在 child 进入 idle 时，通过 `<subagent_result>` system reminder 汇报，此时它自己的未结束后台 job 均已完成。回执包含原始 `<task>`、按顺序排列的每个已送达 `<steer>`，以及 `<result>`（或 `<error>`，并在有内容时包含有界的 `<partial_result>`）。如果该 job 的子树中启动的 detached process 仍在运行，会列在 `<detached>` 中。嵌套子代理按自底向上的顺序汇报。

`<subagent_result>` 回执是记录，不是指令。请自行检查报告；报告发给你，而不是用户。使用 `jobs` 列出或取消 job。取消子代理 job 时，它启动的后台 job 也会停止，但 session 会保留；可用 `task` 恢复该 session。

部分报告最多 4,000 个字符；发生截断时以 `... [truncated; see child session for full output]` 结尾。Tool-calling turn 和 tool output 不会纳入其中；完整 transcript 保留在持久化 Subagent session 中。

`max_turns` 软上限提醒会通过常规消息队列发送给 child。提醒要求 child 在其后台 job 全部停止后汇报；使用 `jobs` 取消不再需要的 job。

## Permission

Headless child 遇到 `ask` 时，将请求转发给 root UI 的 permission host。Root UI 不存在或 host 已失效时请求失败，不会隐式 allow。

## 相关测试

- [`tests/subagent-task-tool.test.ts`](../../tests/subagent-task-tool.test.ts)
- [`tests/subagent-runner.test.ts`](../../tests/subagent-runner.test.ts)
- [`tests/subagent-integration.test.ts`](../../tests/subagent-integration.test.ts)
- [`tests/subagent-task-injection.test.ts`](../../tests/subagent-task-injection.test.ts)
- [`tests/subagent-permission-relay.test.ts`](../../tests/subagent-permission-relay.test.ts)
- [`tests/subagent-widget.test.ts`](../../tests/subagent-widget.test.ts)
- [`tests/subagent-command.test.ts`](../../tests/subagent-command.test.ts)
