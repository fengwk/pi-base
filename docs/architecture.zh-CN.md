<p align="center">
  🌐 <a href="architecture.md">English</a> · <a href="architecture.zh-CN.md">简体中文</a>
</p>

# 架构概览

## 扩展入口

包入口是 [`index.ts`](../index.ts)，实际初始化由 [`src/index-impl.ts`](../src/index-impl.ts) 中的 `piBaseExtension` 完成。

```text
Pi
  -> index.ts
  -> piBaseExtension(pi, options)
     -> 加载运行时配置
     -> 注册基础工具
     -> 注册 Agent / 后台任务支持 / Goal / Notify
     -> 注册 Subagent / Permission
     -> 注册生命周期钩子（与 Pi 原生 MCP 协同）
```

`package.json` 通过 `pi.extensions` 指向 `index.ts`。扩展在 Pi 进程内运行，能力挂载到当前 session。POSIX 上的后台 shell 任务可使用独立的守护进程。

## 初始化顺序

`piBaseExtension` 按以下顺序注册组件：

1. 注册 compaction model 支持。
2. 创建按工作目录加载配置的 LSP resolver factory。
3. 注册 session 启动与 reload 逻辑。
4. 注册基础工具：
   - `read`
   - `grep`
   - `find`
   - `shell`
   - `jobs`
   - `edit`
   - `write`
   - 三个 LSP 工具
5. 注册 Markdown Agent 和 `--agent` flag。
6. 注册后台任务支持（`src/jobs/index.ts`），再注册 LSP 关闭逻辑。
7. 注册 Goal、Notify 和 Subagent（MCP 工具由 Pi 内置 MCP 扩展通过 `~/.pi/agent/mcp.json` 原生提供）。
8. 注册 Permission guard、`/yolo`、`/resume-all`、`/jobs`、`/subagent`。
9. 注册 context compression、provider request 和统一 `tool_result` 钩子。

注册顺序受以下依赖约束：Goal 的 settled handler 先于 Notify；Permission 复用 Notify 的 permission 回调；Subagent 在 Agent catalog 可提供 allowlist 后注册。

## 模块

| 模块 | 职责 |
|------|------|
| [`src/index-impl.ts`](../src/index-impl.ts) | 扩展 wiring、工具注册和生命周期编排 |
| [`src/config.ts`](../src/config.ts) | 配置解析、校验、路径规范化与合并 |
| [`src/runtime-settings.ts`](../src/runtime-settings.ts) | 按 cwd 缓存运行时配置和 YOLO 状态 |
| [`src/agent-support.ts`](../src/agent-support.ts) | Markdown Agent 加载、切换、工具与 skill allowlist |
| [`src/subagent/`](../src/subagent/) | `task`、session 创建/恢复、并发、权限中继和 UI |
| [`src/jobs/`](../src/jobs/) | ID 与活动任务注册中心（`ids`、`registry`）、会话记录（`records`）、启停控制（`control`）、回执送达（`delivery`）、生命周期和提醒（`lifecycle`、`reminders`）、命令执行和进程清理（`shell-jobs`、`guardian`）、`jobs` 工具（`jobs-tool`） |
| [`src/jobs/ui/`](../src/jobs/ui/) | 任务树 widget、`/jobs` 面板、命令面板和任务消息渲染，见[设计 §11](background-jobs-design.zh-CN.md#11-界面) |
| [`src/goal/`](../src/goal/) | 持久化 Goal、预算、自动续跑和控制工具 |
| [`src/lsp/`](../src/lsp/) | LSP discovery、client pool 和工具实现 |
| [`src/permission.ts`](../src/permission.ts) | 工具调用权限匹配和确认 |
| [`src/context-compression.ts`](../src/context-compression.ts) | 旧工具结果压缩与文件锚点清理 |
| [`src/tool-output-core.ts`](../src/tool-output-core.ts) | 统一输出截断和完整结果落盘 |
| [`src/render.ts`](../src/render.ts) | 公共调用/结果渲染与折叠 |

## Session 生命周期

### `session_start`

根 session 启动或 reload 时会：

- 加载或失效 `pi-base.json` 缓存。
- 清理 LSP resolver cache；reload 时关闭已有 LSP client。
- 恢复当前 Agent、Goal 和运行时状态。
- Pi 原生 MCP 在后台建立 per-session 连接。
- 恢复 Agent 策略，不会仅因 MCP 工具尚未就绪而发出警告。
- 在 UI root session 注册 Subagent 权限 host、诊断 host 和实时树形 widget。

Subagent session 携带自己的 depth、root session id 和 Agent state，不重复拥有 root UI 资源。

### `session_shutdown`

- session 先禁用自动唤醒并停止受管任务，再由根 session 关闭共享的 LSP client，避免迟到的回执在 LSP 关闭期间重新唤醒旧会话。
- 原生 MCP per-session 连接在 session 销毁时释放。
- 清理通知、权限 host、widget 和诊断 host。
- Reload 与 terminal shutdown 使用不同的清理路径；reload 不释放重载后继续复用的资源。

### `before_agent_start`

pi-base 决定普通会话的默认提示词，沿用 Pi 的结构化渲染。Agent 模块原地更新 `event.systemPromptOptions`，不返回整段 `systemPrompt`：

- 开场正文按顺序取当前 Agent 的 Markdown 正文、配置的提示词（`--system-prompt` 或 `SYSTEM.md`）、内置 [`prompts/system.md`](../prompts/system.md)。不再生成 Pi 的默认身份介绍、工具摘要、通用规则和文档链接。
- `<tools>` 放使用指南，实际工具和参数单独声明。每次请求模型前，pi-base 根据最终工具声明和扩展提供的规则，刷新自己生成的 `<tools>`、`<rules>` 和 `<subagents>`。其他扩展显式提供的段落和强制提示词不受影响。
- `<subagents>` 包含委派说明和 `<available_subagents>`，仅当 Agent 和深度策略允许使用 `task` 时出现。
- pi-base 用[配置的全局规则](configuration.zh-CN.md#globalagentsfile)替换 Pi 的全局上下文文件。Pi 继续查找项目规则，并渲染合并后的上下文、追加指令和过滤后的 Skills。`<cwd>` 使用规范化并经过 XML 转义的路径。

其他扩展仍可在本 hook 前后提供其他段落。显式的 `forceSystemPrompt` 仍可整体替换渲染后的文字。

`contextFiles` 保持原始共享输入，后置扩展可以继续检查和修改。Pi 将文件路径和正文原样放入标签，不做 XML 转义。

### `turn_start`

在 `before_agent_start` 和 `turn_start` 根据当前注册状态同步 Agent 工具选择，
而非依赖初次 MCP 连接完成回调。

### 后台任务

- 每个 session 在 `session_start` 接入回执送达机制。送达前根据当前分支的启动记录校验回执。
- `turn_end` 把排队的回执追加到当前 turn，并可请求继续运行。`agent_before_settle` 可让 `print` 或 `json` 模式的 session 等待自己未结束的任务，包括以 `print` 模式运行的 Subagent session。在 TUI 和 RPC 中，正常运行结束后，待处理和后续到达的回执都可唤醒空闲的根会话。
- [中断根会话的本次运行](tools/jobs.zh-CN.md#用户操作)时，`agent_settled` 暂停回执对根会话的自动唤醒，不停止已派发的任务。已排队和后续到达的回执仍各写入分支一次。空闲时按 Esc 或调用 RPC `abort` 不改变这一状态。手动压缩前的中断不会触发此暂停。
- `user` 消息的 `message_end` 会恢复后续回执的自动唤醒，包括 Pi 的 `sendUserMessage()`，以及实际送达的 steer 和 follow-up。打开 `/jobs`、被拦截的输入和自定义触发均不生效。成功设置 Goal、编辑活动目标或恢复 Goal 也会恢复自动唤醒。普通消息不会恢复已暂停的 Goal；请用 `/goal resume`。
- 每次绑定独享一个发件箱。交出草稿不算送达，以分支实际写入为准。手动压缩或导航后，在空闲时重新核对绑定和分支。Goal 和 Notify 将待唤醒的回执计入未完成工作。
- 首个确认的终止原因生效，先停子任务再停父任务。切换、fork 或 reload 要等待受管任务清理，失败写入旧会话，不唤醒。只有真正退出 Pi 才能移交终止操作而不等待确认。`/tree` 停止在新路径上没有启动记录的任务。
- 模型直接取消时通过 `details.endedJobIds` 记录结束。Pi 不单独保存嵌套工具结果，因此嵌套取消在返回前追加模型不可见的 `pi-base-job-end` 自定义条目（`reason: "model"`、本会话所属的已结束 ID 和结果）。两种路径都不额外发回执。
- 启动 session 或执行 `/tree` 时，检查还有未结束记录、但运行时已不再跟踪的受管任务；下一次 `before_agent_start` 仍找不到这些任务时添加提醒。压缩时可保存任务和可见 detach 进程的快照；重建上下文时可在压缩摘要后插入对应提醒。

见[后台任务设计记录](background-jobs-design.zh-CN.md)（中文）。

### `tool_call`

pi-base Markdown Agent 执行 guard 在工具调用入口检查授权，包括封装工具内的
MCP 调用。这与 Permission guard 独立，也不是官方 SDK `tools` 选项的通用保证。
随后 Permission guard 在执行前应用操作规则：

```text
tool args
  -> 目标描述或 `shell` 命令分析
  -> global/tool-specific rules
  -> allow / ask / deny
  -> 可选 root UI 确认
```

YOLO 启用时跳过权限评估。

### `tool_result`

所有工具结果最终进入同一处理链：

```text
tool result
  -> 推断/修复 isError
  -> 识别上游截断
  -> 应用 2000 行 / 50 KiB 最终限制
  -> 必要时保存完整文本
```

实现位于 [`src/tool-result.ts`](../src/tool-result.ts)、[`src/tool-error-marker.ts`](../src/tool-error-marker.ts) 和 [`src/tool-output-core.ts`](../src/tool-output-core.ts)。

## 运行时命令

| 命令 | 作用 | 详细说明 |
|------|------|----------|
| `/agent [name]` | 选择或切换 Markdown Agent；`/agent default` 恢复内置默认 Agent | [Markdown Agent](agents.zh-CN.md) |
| `/goal ...` | 创建、查看、暂停、恢复或结束长期 Goal | [Goal tools](tools/goal-tools.zh-CN.md) |
| `/mcp` | 管理 Pi 原生 MCP server、查看工具、重连、OAuth 登录/退出以及切换 exposure | [MCP 动态工具](tools/mcp.zh-CN.md) |
| `/jobs` | 在 root TUI 中查看和停止后台任务或 detach 进程 | [设计 §11.2](background-jobs-design.zh-CN.md#112-jobs) |
| `/subagent [id-or-prefix]` | 不带参数时打开 `/jobs`；指定 ID 或前缀时直接打开 Subagent session 视图 | [设计 §11.2](background-jobs-design.zh-CN.md#112-jobs) |
| `/yolo` | 切换当前运行时的 Permission bypass，不写回配置 | [配置参考](configuration.zh-CN.md#yolo) |
| `/resume-all` | 在当前 Agent 目录下跨项目选择会话；显式指定扁平会话目录时只列该目录 | [`src/resume-all.ts`](../src/resume-all.ts) |

### 跨项目恢复会话

`/resume-all` 同时记录所选会话的 ID 和路径。[切换适配器](../src/resume-session.ts)在选择结束时核对 ID，在 Pi 执行完 `session_before_switch`、实际打开文件时再次核对。如果文件已移走、被其他会话替换，或前 1 MiB 内没有可验证的会话头，则保留当前会话。重新打开选择器即可刷新列表。

使用独立 SDK 配置目录时，后续新会话的存储位置由实际打开时的工作目录决定，包括原目录不存在时在 Pi 中选择的恢复目录。即使目标项目尚未创建存储目录，仍能找到导入的历史会话。显式指定的扁平会话目录不变。

## 工具公共结构

静态工具共享以下执行分层：

```text
schema
  -> register function
  -> prepareArguments
  -> renderCall
  -> execute
  -> renderResult
  -> error marker
  -> global tool_result hook
```

相关公共模块：

- Schema：[`src/schemas/`](../src/schemas/)
- Prompt：[`prompts/`](../prompts/)
- 路径：[`src/path-utils.ts`](../src/path-utils.ts)
- 参数别名：[`src/tool-arg-aliases.ts`](../src/tool-arg-aliases.ts)
- Runtime abort：[`src/runtime.ts`](../src/runtime.ts)
- Timeout：[`src/timeout.ts`](../src/timeout.ts)
- 文本编码：[`src/text-codec.ts`](../src/text-codec.ts)
- 行尾：[`src/line-endings.ts`](../src/line-endings.ts)

## 路径与文件写入

路径类工具支持：

- 相对路径，基于 `workdir` 或当前 session cwd。
- 绝对路径。
- `path` 和 `workdir` 支持一个可选的 `@` 前缀。目录名本身以 `@` 开头时，例如 `@team`，可写成 `./@team` 或 `@@team`。
- `~/`、`$HOME/`、`${HOME}/`。
- `filePath` 到 `path` 的兼容别名映射。

`edit` 和 `write` 使用文件变更队列串行化同一目标的读改写过程。已有目标使用共享替换式 decoder 解码：非法字节变为 U+FFFD (�)，二进制文件与不受支持的声明编码会被拒绝。声明本身以 ASCII 字节书写：会改写这些字节的标签（例如 UTF-7）不受支持，没有 BOM 的显式 UTF-16/32 字节序声明视为冲突。`edit` 不改变文件编码（会改变编码的修改直接拒绝），并保留 BOM 和行尾；`write` 保留已有的 BOM 与编码，`content` 中的声明可以转换没有 BOM 的文件。两者在校验通过后原地写入目标路径。符号链接会被跟随，解析后的文件保留原 inode，因此 hardlink、owner/group 与普通文件权限符合原地写入语义。校验失败不会写入；写入期间崩溃或磁盘写满可能留下部分内容。删除或移动文件请使用 `shell` 工具。

`permission` 是词法防误操作机制，不是文件系统沙箱。需要安全隔离时必须使用容器、受限账户或操作系统级边界。

## 动态工具

### 默认文件修改工具

所有模型默认使用 `edit` 和 `write` 作为文件修改工具。显式配置的 Agent tools 会按声明生效。删除或移动文件请使用 `shell` 工具。

### MCP

Pi 原生 MCP 为唯一 MCP 实现，通过全局 `~/.pi/agent/mcp.json` 或项目级 `<project>/.pi/mcp.json`（可信项目）进行配置。

pi-base 推荐显式 `direct` 暴露，与 `codemode` 注册独立。根与子 session 独立持有连接。
SDK 子 session 将公开的 `createMcpExtension()`、`createCodemodeExtension()` 和 `createToolSearchExtension()` factory 以 `builtin: true`、`replaceable: true` 条目提供给原生 resource loader，名称分别为 `mcp`、`codemode` 和 `tool-search`。Loader 遵循全局及可信项目 `settings.json` 的扩展启禁配置；pi-base 不强制激活这些工具，也不覆盖 `defaultTools`。`codemode` 的 `defaultActive=false`，见[原生 settings 示例](tools/mcp.zh-CN.md#原生发现配置)。
Markdown Agent 工具选择在 `before_agent_start` / `turn_start` 同步，
执行入口检查授权。`tools: []` 仅清空普通工具 allowlist，
已有 `task` 与 Goal runtime 注入 hook 仍按各自条件生效。
名称、配置及调用链见[原生 MCP 工具](tools/mcp.zh-CN.md)。

### Subagent

`task` 只在当前 Agent 声明非空 `subagents` 且 depth 未达到上限时注入。直接调用 `task` 时，启动或恢复的 Subagent 在后台运行；嵌套工具调用（如通过 code mode）会等待结果。最终工具集包含 `shell` 或 `task` 时自动加入 `jobs`。

子 session 按自身 settings 和注册状态解析原生工具，不复制父 session 的 active-tool 列表。子 Agent 的显式 allowlist 仍然生效；省略 `tools` 时保留当前默认策略。

历史工具卡片的 tool definition 已不可用时，使用 SDK 默认的可展开 renderer。

### Goal

根 session 可获得 `create_goal`；Goal active 后按 Agent 工具策略注入 `get_goal` 和 `update_goal`。Goal 工具不注入 Subagent。

Pi 1.2.0 中，用户提示和空闲时自定义消息的 `triggerTurn` 启动都会经过 `before_agent_start`，两者都执行 Agent system prompt 设置。起始消息已是 pi-base 针对当前 Goal 的有效控制消息时，不再重复添加目标指导；用户提示和无关自定义消息启动仍会收到指导。

## 进程级与 Session 级状态

| 状态 | 作用域 |
|------|--------|
| 配置 cache | 进程内，按 cwd |
| LSP manager | 进程内 client pool |
| `JobRegistry` | 按所属会话和根任务树跟踪启动预留和活动任务，结束即移除。历史从会话分支读取。 |
| detach 进程 | 活句柄和原始归属在同一 Pi 进程内跨 reload 保留，重启后不恢复 |
| 任务启动和结束记录、压缩快照 | Session entries |
| Agent state | session entry |
| Goal state | root session entry |
| YOLO | 运行时 cwd 配置快照 |

进程级配置 cache、YOLO 快照和 LSP client pool 假设每个 Node.js 进程只有一个独立活跃的 root session。支持一个 root session 及其 Subagent delegation tree；目前不支持在同一 server/SDK 进程中同时运行多个彼此无关的 root session。

## 第三方边界

[`src/internal/pi-coding-agent-utils.ts`](../src/internal/pi-coding-agent-utils.ts) 包含从 `pi-coding-agent` 派生的内部 helper。来源和许可证见 [`THIRD_PARTY_NOTICES`](../THIRD_PARTY_NOTICES)。
