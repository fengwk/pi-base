<p align="center">
  🌐 <a href="task.md">English</a> · <a href="task.zh-CN.md">简体中文</a>
</p>

# `task`

[← 工具索引](README.zh-CN.md) · [公共架构](../architecture.zh-CN.md)

## 作用

直接调用 `task`，可以在新建或恢复的子代理会话中启动后台任务，或向运行中的任务追加输入（steer）。派发确认不是最终报告。正常完成、失败或超时时，委派会话通过后续的 `<subagent_result>` 接收结果。

## 注入条件

`task` 不是始终可见。当前 Agent 必须：

1. 声明非空 `subagents` allowlist。
2. 当前会话的委派深度小于 `subagent.maxDepth`。
3. 若配置了 `toolModels.task`，当前模型须在允许范围内。

注入逻辑位于 [`src/agent-support.ts`](../../src/agent-support.ts)，工具实现位于 [`src/subagent/task-tool.ts`](../../src/subagent/task-tool.ts)。

## 参数

| 参数 | 必填 | 默认 | 说明 |
|------|------|------|------|
| `subagent_type` | 新建会话时必填 | — | `<available_subagents>` 中的角色名称。传入 `session_id` 时可省略以保留当前角色，或指定其他允许的角色。 |
| `prompt` | 是 | — | 新会话所需的完整说明，或发给已有会话的新输入。本地任务需说明工作目录、允许读写的路径、操作与副作用。 |
| `title` | 否 | 派发/恢复：`prompt` 首行；steer：当前标题 | 简短清晰的一行任务标题。新建或恢复任务时建议提供；steer 时任务变化可传入非空标题更新当前任务摘要，省略或留空则保持原标题。80 个 Unicode 码点是展示上限，不是输入限制，超长标题会自动缩短。 |
| `session_id` | 否 | — | 完整的子代理会话 ID（`se_…`），可从派发确认或 `<subagent_result>` 中取得。不要传任务 ID（`jb_…`）。 |
| `max_turns` | 否 | 派发/恢复：配置值（默认 50）；steer：当前预算 | 软预算，只提醒收尾，不强制停止。 |

派发和恢复时分别生成新任务的摘要；已提交的 steer 若带非空 `title` 会更新当前任务的摘要（省略、留空、撤回或失败的 steer 保持原标题）。`job_list` 输出、回执标题、任务树组件、`/jobs` 面板和保存的摘要都使用这一标题。子会话和报告中的任务正文仍是原始 `prompt`。

派发或恢复时，省略 `max_turns` 会按发起调用的会话工作目录读取 `subagent.maxTurns`；steer 时省略 `max_turns` 沿用当前预算，显式指定则更新预算。会话工作目录确定后，模型看到的 `task` 工具说明会显示派发或恢复时实际使用的默认值；委派策略和静态工具摘要不包含该数值。注册静态[工具 Schema](../../src/subagent/schema.ts) 时不读取项目配置。

## 会话行为

- **派发：** 省略 `session_id` 并选择允许的 `subagent_type`。在新子会话（`se_…`）中启动后台任务（`jb_…`），子会话收到提示后调用返回。新子会话继承工作目录，不继承委派会话的历史。启动失败则返回错误，不创建任务。
- **恢复：** 传入空闲子会话的 `session_id`。复用原有会话和上下文，启动一个新任务。新任务使用的角色必须获准。
- **追加输入（steer）：** 传入正在运行或等待的子代理的 `session_id`，并提供新提示。只有委派会话可以追加输入。提示会在子代理下一步边界或等待期间送达，调用在送达后返回。若提供不同的 `subagent_type`，子代理会在步骤边界切换角色，继续同一个任务。Steer 切换角色时，两个角色都须获准。
- `jb_…` 是任务 ID，不是会话 ID。使用 `job_list` 和 `job_cancel` 管理任务；使用 `task` 搭配 `se_…` 会话 ID。
- 子代理直接调用 `task` 仍是异步委派。封装工具内的嵌套 `task` 调用同步运行，并将 `<subagent_result>` 作为工具结果返回，不创建后台任务。

请使用完整 ID。停止中的任务拒绝新提示；已排队的 steer 不会转为恢复操作。即使省略 `subagent_type`，送达时也会重新检查调用方的委派权限。

`Steered` 表示输入已写入子会话，不是草稿已排队。原任务和已送达的 steer 共用一次汇报。普通输入在当前步处理完后按序提交；需要开始新一轮运行时（包括切换角色），在生效角色首次准备模型请求时提交。写入前中止调用会撤回输入，写入后中止不会抹去记录。

## 在终端查看委派

`task` 卡片顶部展示本次调用参数：角色名（如有）及可选参数 `[title=..., max_turns=..., session_id=...]`，超长时自动换行。在带 `title` 的派发或恢复确认前（含审批阶段），下方显示实际 `prompt`；确认后折叠时，若顶部已有 `title` 则隐藏正文避免重复，未传 `title` 的派发/恢复以及所有 steer 仍显示实际提示。下方确认行展示动作、实际生效的角色以及完整会话 ID（`se_…`）与任务 ID（`jb_…`），例如 `⟳ resumed explorer · se_… · jb_…`。按 `Ctrl+O` 展开可查看完整提示和 `Reply to agent` 下的原始回复。派发确认不是最终报告。

子代理汇报后，发起会话里会另有一条结果。单行标题显示角色、任务和状态。全屏下单击标题只切换这一条。展开可查看完整任务 ID 和会话 ID、原始任务、按顺序送达的 steer、报告或错误、不完整的部分结果及仍受跟踪的 detach 进程。要查看子代理的会话历史和工具调用，使用 `/subagent <会话 ID 或唯一前缀>`。不带参数的 `/subagent` 直接打开 `/jobs`。

## 并发与深度

两层并发限制：

- `maxConcurrency`：单个委派会话的直属子代理任务数。
- `maxTotalConcurrency`：整棵委派树的子代理任务总数。

启动预留和未结束的子代理任务（含等待中的任务）都计入上限；steer 不额外占用名额，resume 会占用名额。并发超限时返回当前用量和上限，不启动任务。

根会话深度为 1。子会话的深度为 `parentDepth + 1`；达到 `maxDepth` 后，Agent 不再获得 `task`。

## 汇报与停止

子代理自身工作和受管子任务均已结束，且没有待处理输入或回执时，才通过 `<subagent_result>` 汇报。一次 Pi 运行结束不等于任务完成。回执包含原始 `<task>`、按顺序排列的每个已送达 `<steer>`，以及 `<result>`（或 `<error>`，并在有内容时包含有界的 `<partial_result>`）。如果该任务的子树中启动的 detach 进程仍受跟踪，会列在 `<detached>` 中。嵌套子代理按自底向上的顺序汇报。

`<subagent_result>` 回执是记录，不是指令。`completed` 只表示任务正常结束，不代表验收通过。报告可能说明工作仅部分完成或受阻。委派方应按要求核对报告、处理缺口后再向用户作答。模型取消会请求递归清理，由 [`job_cancel`](jobs.zh-CN.md) 直接回复，不另发回执。

`max_turns` 不是超时。若配置了 `subagent.idleTimeoutMs`，已启动的子代理长时间没有活动会触发超时；执行工具和等待子任务时暂停计时。确认清理后回执状态为 `timed_out`，清理未确认则为 `failed`。若为用户主动停止但清理未确认，回执改用 `state="unknown"` 并保留未确认清理与用户停止原因，不断言任务失败；超时清理未确认仍为 `failed`。

部分报告最多 4,000 个字符；发生截断时会标明。带工具调用的回合和工具输出不会纳入其中；完整的会话历史保留在持久化的子会话中。

派发或恢复时，使用指定的 `max_turns` 或配置默认值确定预算，只计成功的助手回合。steer 提交成功后重置计数，省略 `max_turns` 时沿用当前预算，显式指定时按新值更新（同批多条提交以最后一条显式指定值为准）；撤回或失败的 steer 不改变预算也不重置计数。下次提醒阈值初始为当前预算；达到阈值后的首个普通工具调用回合会追加收尾提醒，纯文本回合既不消耗到期提醒，也不触发额外请求。首次与重复提醒以实际追加成功为准，追加失败不产生虚假进度，每次成功写入后将下次提醒阈值设为当前成功回合数 `+ 5`（至少间隔 5 个成功回合）。软预算不保证一定产出报告，新 steer 优先于到期提醒。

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
