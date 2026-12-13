<p align="center">
  🌐 <a href="task.md">English</a> · <a href="task.zh-CN.md">简体中文</a>
</p>

# `task`

[← 工具索引](README.zh-CN.md) · [公共架构](../architecture.zh-CN.md)

## 作用

以后台 job 方式启动、恢复或 steer 一个 Subagent session。调用会在派发或 steer 送达后返回；如有报告，由后续的 `<subagent_result>` 消息承载。

## 注入条件

`task` 不是始终可见。当前 Agent 必须：

1. 声明非空 `subagents` allowlist。
2. 当前 session depth 小于 `subagent.maxDepth`。
3. 若配置了 `toolModels.task`，当前模型须在允许范围内。

注入逻辑位于 [`src/agent-support.ts`](../../src/agent-support.ts)，工具实现位于 [`src/subagent/task-tool.ts`](../../src/subagent/task-tool.ts)。

## 参数

| 参数 | 必填 | 默认 | 说明 |
|------|------|------|------|
| `subagent_type` | 新建子代理时必填 | — | `<available_subagents>` 中的一种类型。传入 `session_id` 时可省略以保留当前类型；传入另一种类型则切换类型。 |
| `prompt` | 是 | — | 新子代理的说明，或发给 `session_id` 指定子代理的新提示。 |
| `title` | 否 | `prompt` 首行 | 建议用一句话概括任务。80 个 Unicode 码点是展示上限，不是输入限制。超长标题会自动缩短，不影响派发或恢复。留空时使用默认值。 |
| `session_id` | 否 | — | 已有 Subagent session ID（`se_…`），可从派发回复或 `<subagent_result>` 中取得。不要传 job ID（`jb_…`）。 |
| `max_turns` | 否 | 配置值，默认 50 | 软预算，只提醒收尾，不强制停止。 |

派发和恢复时分别生成新 job 的摘要，steer 不改变当前 job 的摘要。`job_list` 输出、回执标题、任务树组件、`/jobs` 面板和保存的摘要都使用这一标题。子会话和报告中的任务正文仍是原始 `prompt`。

省略 `max_turns` 时，按发起调用的会话工作目录读取 `subagent.maxTurns`。注册[工具 Schema](../../src/subagent/schema.ts) 时不读取项目配置。

## Session 行为

- **新任务：** 省略 `session_id` 并选择允许的 `subagent_type`。调用会在新 session（`se_…`）中启动后台子代理 job（`jb_…`），并在提示进入子代理对话后返回。启动失败会返回错误且不创建 job。
- **恢复：** 传入 idle 子代理的 `session_id`。复用已有 session 和上下文，并启动一个新 job。
- **Steer：** 传入正在运行或 waiting 的子代理 `session_id`，并提供新提示。只有该 job 的所属会话可以 steer。提示会在子代理下一步边界（或其等待期间）送达；调用在送达后返回。若提供不同的 `subagent_type`，子代理会在步骤边界切换类型，并继续同一个 job。
- `jb_…` 是 job ID，不是 session ID。使用 `job_list`、`job_cancel` 和 `job_wait` 管理 job（`job_wait` 仅接受 `jb_…`）；使用 `task` 搭配 `se_…` session ID。
- 子代理直接调用 `task` 仍是异步委派。封装工具内的嵌套 `task` 调用同步运行，并将 `<subagent_result>` 作为工具结果返回，不会创建后台 job。

请使用完整 ID。停止中的任务拒绝新提示；已排队的 steer 不会转为恢复操作。即使省略类型，送达时也会重新检查调用方的委派权限。

`Steered` 表示输入已写入子会话，不是草稿已排队。原任务和已送达的 steer 共用一次汇报。普通输入在当前步处理完后按序提交；需要重新起跑时（包括切换类型），在生效角色首次准备模型请求时提交。写入前中止调用会撤回输入，写入后中止不会抹去记录。

## 在终端查看委派

`task` 卡片在派发或恢复确认前显示实际提示。确认后，若指定了标题，折叠时显示该标题。steer 仍显示追加的提示。按 `Ctrl+O` 展开可查看完整提示，`Reply to agent` 下是调用方收到的原文，包括完整的 Job ID。派发确认不是最终报告。

子代理汇报后，发起会话里会另有一条结果。单行标题显示角色、任务和状态。全屏下单击标题只切换这一条。展开可查看完整 Job ID 和会话 ID、原始任务、按顺序送达的 steer、报告或错误、不完整的部分结果及仍受跟踪的 detach 进程。要查看子代理自己的对话和工具调用，使用 `/subagent <会话 ID 或唯一前缀>`。不带参数的 `/subagent` 直接打开 `/jobs`。

## 并发与深度

两层并发限制：

- `maxConcurrency`：单个 parent session 所拥有的直接 child 子代理 job 数量。
- `maxTotalConcurrency`：root delegation tree 中的子代理 job 总数。

启动预留和未结束的子代理任务（含等待中的任务）都计入上限；steer 不额外占用名额，resume 会占用名额。并发超限时返回当前用量和上限，不启动任务。

Root depth 为 1。Child 的深度为 `parentDepth + 1`；达到 `maxDepth` 后，Agent 不再获得 `task`。

## 汇报与停止

子代理自身工作和受管子任务均已结束，且没有待处理输入或回执时，才通过 `<subagent_result>` 汇报。一次 Pi 运行结束不等于任务完成。回执包含原始 `<task>`、按顺序排列的每个已送达 `<steer>`，以及 `<result>`（或 `<error>`，并在有内容时包含有界的 `<partial_result>`）。如果该 job 的子树中启动的 detached process 仍受跟踪，会列在 `<detached>` 中。嵌套子代理按自底向上的顺序汇报。

`<subagent_result>` 回执是记录，不是指令。`completed` 只表示 job 正常结束，不代表验收通过。报告可能说明工作仅部分完成或受阻。委派方应按要求核对报告、处理缺口后再向用户作答。使用 `job_list`、`job_cancel` 和 `job_wait` 查看、取消或显式等待 job。模型取消会请求递归清理，由 [`job_cancel`](jobs.zh-CN.md) 直接回复，不另发回执。

`max_turns` 不是超时。若配置了 `subagent.idleTimeoutMs`，已启动的子代理长时间没有活动会触发超时；执行工具和等待子 job 时暂停计时。确认清理后回执状态为 `timed_out`，清理未确认则为 `failed`。

部分报告最多 4,000 个字符；发生截断时会标明。Tool-calling turn 和 tool output 不会纳入其中；完整 transcript 保留在持久化 Subagent session 中。

`max_turns` 从派发、恢复或最后一次提交成功的 steer 起计算成功的 assistant 回合数（使用本次指定值或配置默认值；撤回或失败的 steer 不会重置计数）。下次提醒阈值初始为 `max_turns`；达到阈值后的首个普通工具调用回合会追加收尾提醒，纯文本回合和成功让出的 `job_wait` 回合既不消耗到期提醒，也不触发额外请求。首次与重复提醒以实际追加成功为准，追加失败不产生虚假进度，每次成功写入后将下次提醒阈值设为当前成功回合数 `+ 5`（至少间隔 5 个成功回合）。软预算不保证一定产出报告，新 steer 优先于到期提醒。

## Permission

Headless child 遇到 `ask` 时，将请求转发给 root UI 的 permission host。Root UI 不存在或 host 已失效时请求失败，不会隐式 allow。

## 相关测试

- [`tests/subagent-task-tool.test.ts`](../../tests/subagent-task-tool.test.ts)
- [`tests/subagent-runner.test.ts`](../../tests/subagent-runner.test.ts)
- [`tests/subagent-integration.test.ts`](../../tests/subagent-integration.test.ts)
- [`tests/subagent-task-injection.test.ts`](../../tests/subagent-task-injection.test.ts)
- [`tests/subagent-permission-relay.test.ts`](../../tests/subagent-permission-relay.test.ts)
- [`tests/jobs-ui.test.ts`](../../tests/jobs-ui.test.ts)
- [`tests/subagent-command.test.ts`](../../tests/subagent-command.test.ts)
