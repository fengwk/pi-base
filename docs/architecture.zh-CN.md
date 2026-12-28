<p align="center">
  🌐 <a href="architecture.md">English</a> · <a href="architecture.zh-CN.md">简体中文</a>
</p>

# 架构概览

## RPC 任务状态

仅当 `ctx.mode === "rpc"` 时，根会话通过 `ctx.ui.setStatus("pi-base:jobs", json)` 发布状态，宿主从 Pi 的 `extension_ui_request` / `setStatus` 事件接收：

```json
{"v":1,"jobs":[{"id":"jb_example","kind":"subagent","status":"running","turns":3,"toolCalls":7,"activity":"read","model":"provider/model"}]}
```

只包含根会话直接启动且仍在运行的受管任务。子代理启动的任务不发布：其结果只交给该子代理，宿主无法得知何时结束。detach 进程也不包含在内。`kind` 为 `shell` 或 `subagent`，计数、活动和模型字段可省略。活动沿用 widget 的实时工具名，单行且不超过 200 字符，不使用原始参数或监控器中可能过期的预览；shell 不提供活动字段。发布按内容去重、每秒最多一次。UTF-8 JSON 不超过 8 KiB，超限先移除活动，再从最新任务开始省略。全部结束时立即以 `undefined` 清除；会话关闭时清除状态、取消订阅并停止不阻止进程退出的定时器。TUI、print、json 及子 Agent 会话不发布此键。

## 扩展入口

包入口是 [`index.ts`](../index.ts)，实际初始化由 [`src/index-impl.ts`](../src/index-impl.ts) 中的 `piBaseExtension` 完成。

```text
Pi
  -> index.ts
  -> piBaseExtension(pi, options)
     -> 加载运行时配置
     -> 注册基础工具
     -> 注册 Agent / 后台任务支持 / Notify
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
   - `job_list`、`job_cancel`
   - `edit`
   - `write`
   - 三个 LSP 工具
5. 注册 Markdown Agent 和 `--agent` flag。
6. 注册后台任务支持（`src/jobs/index.ts`），再注册 LSP 关闭逻辑。
7. 注册 Notify 和 Subagent（MCP 工具由 Pi 内置 MCP 扩展通过 `~/.pi/agent/mcp.json` 原生提供）。
8. 注册 Permission guard、`/yolo`、`/resume-all`、`/jobs`、`/subagent`。
9. 注册 context compression、provider request 和统一 `tool_result` 钩子。

注册顺序受以下依赖约束：Permission 复用 Notify 的 permission 回调；Subagent 在 Agent catalog 可提供 allowlist 后注册。

## 模块

| 模块 | 职责 |
|------|------|
| [`src/index-impl.ts`](../src/index-impl.ts) | 扩展 wiring、工具注册和生命周期编排 |
| [`src/config.ts`](../src/config.ts) | 配置解析、校验、路径规范化与合并 |
| [`src/runtime-settings.ts`](../src/runtime-settings.ts) | 按 `(agentDir, globalSettingsPath, cwd)` 缓存运行时配置和 YOLO 状态 |
| [`src/agent-support.ts`](../src/agent-support.ts) | Markdown Agent 加载、切换、工具与 skill allowlist |
| [`src/subagent/`](../src/subagent/) | `task`、session 创建/恢复、并发、权限中继和 UI |
| [`src/jobs/`](../src/jobs/) | ID 与活动任务注册中心（`ids`、`registry`）、会话记录（`records`）、启停控制（`control`）、回执送达（`delivery`）、生命周期和提醒（`lifecycle`、`reminders`）、命令执行和进程清理（`shell-jobs`、`guardian`）、`job_list` / `job_cancel` 工具（`jobs-tool`） |
| [`src/jobs/ui/`](../src/jobs/ui/) | [任务树、面板与消息渲染](background-jobs-design.zh-CN.md#11-界面) |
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
- 恢复当前 Agent 和运行时状态。
- Pi 原生 MCP 在后台建立 per-session 连接。
- 恢复 Agent 策略，不会仅因 MCP 工具尚未就绪而发出警告。
- 注册根会话诊断回调。有 UI 时，根会话还负责处理子代理的权限请求并显示实时任务树。

Subagent session 携带自己的 depth、root session id 和 Agent state，不重复拥有 root UI 资源。

### `session_shutdown`

- session 先禁用自动唤醒并停止受管任务，再由根 session 关闭共享的 LSP client，避免迟到的回执在 LSP 关闭期间重新唤醒旧会话。
- 原生 MCP per-session 连接在 session 销毁时释放。
- 清理通知、权限 host、widget 和诊断 host。
- Reload 与 terminal shutdown 使用不同的清理路径；reload 不释放重载后继续复用的资源。

### `before_agent_start`

pi-base 决定普通会话的默认提示词，沿用 Pi 的结构化渲染。Agent 模块原地更新 `event.systemPromptOptions`，不返回整段 `systemPrompt`：

- 开场正文按顺序取当前 Agent 的 Markdown 正文、配置的提示词（`--system-prompt` 或 `SYSTEM.md`）、内置 [`prompts/default-system.md`](../prompts/default-system.md)。不再生成 Pi 的默认身份介绍、工具摘要、通用规则和文档链接。
- 每次运行时，读取 [`prompts/base.md`](../prompts/base.md)，去除首尾空白后追加到开场正文。文件本身用 `<runtime>` 标签标明各角色共用的 harness 和 Agent Loop 说明，加载器不创建独立段落。文件为空或不存在则不追加。个人全局追加请使用 Pi 原生 `APPEND_SYSTEM.md` 或 `globalAgentsFile`，因为 `pi update` 会重置受管的包目录。强制提示词不受影响。工具说明和参数在工具声明中，不再单独生成工具用法段。每次请求模型前，pi-base 根据最终工具声明和扩展提供的规则，刷新自己生成的 `<rules>` 和 `<subagents>`。其他扩展显式提供的段落和强制提示词不受影响。
- 只要可以使用 `task`，各层 Agent 的 `<subagents>` 就包含相同的[委派规则](../prompts/task-system.md)和当前角色的 `<available_subagents>`。不能委派的 Agent 没有 `<subagents>` 段。
- 任务等待指导写在 `shell` 和 `task` 的工具说明里；`<rules>` 动态加载内置工具使用指导（当 `shell` 与专用文件工具同时声明时优先使用对应文件工具，多文件批量修改除外，以及 `shell` 声明时从 [`prompts/shell-background.md`](../prompts/shell-background.md) 加载的后台运行策略：预计超过约 120 秒（前台默认超时）的命令使用 `background: true`）、按固定规范顺序/ASCII 序稳定排列的 `promptGuidelines`（避免前缀缓存抖动）、消息来源与信任规则（[`prompts/job-messages.md`](../prompts/job-messages.md)），并在子会话（`depth > 1`）中附带一条“仅最终消息作为任务报告交付”的机制说明（[`prompts/subagent-report.md`](../prompts/subagent-report.md)），不强加报告格式模板。收缩工具集后，只要请求仍包含任务回执或提醒，就保留来源与信任规则。
- pi-base 用[配置的全局规则](configuration.zh-CN.md#globalagentsfile)替换 Pi 的全局上下文文件。Pi 继续查找项目规则，并渲染合并后的上下文、追加指令和过滤后的 Skills。`<cwd>` 使用规范化并经过 XML 转义的路径。
- 当 [`systemPrompt.includeModel`](configuration.zh-CN.md#systemprompt) 设为 `false` 时，pi-base 会在 `context_with_system` 阶段剥离 Pi 自动生成的 `<model>` 段落（以及切模型产生的仅含 `model` 的中段补丁消息），同时保留其他扩展显式设置的 `sections.model` 与 `forceSystemPrompt`。

其他扩展仍可在本 hook 前后提供其他段落。显式的 `forceSystemPrompt` 仍可整体替换渲染后的文字。

`contextFiles` 保持原始共享输入，后置扩展可以继续检查和修改。Pi 将文件路径和正文原样放入标签，不做 XML 转义。

### `turn_start`

在 `before_agent_start` 和 `turn_start` 根据当前注册状态同步 Agent 工具选择，
而非依赖初次 MCP 连接完成回调。

### 后台任务

后台 Shell 和直接委派的 Subagent 由发起会话管理，可以跨越多次 Pi 运行。任务结束后，回执按送达条件与分支校验交给所属会话。中断根会话运行、在空闲主输入框按 Esc、空闲时调用 RPC `abort`，或在 `/jobs` 确认全部停止，都会暂停根会话自动唤醒，回执仍静默写入；其中全部停止会同时停止受管任务，中断运行则不停已派发任务。只有新送达的用户输入恢复自动唤醒。显式停止会递归清理受管子任务。detach 进程独立于任务树。

[后台任务架构设计](background-jobs-design.zh-CN.md)说明[子代理调度](background-jobs-design.zh-CN.md#6-子代理调度)、[回执送达与唤醒](background-jobs-design.zh-CN.md#7-回执送达与唤醒)、[停止与会话生命周期](background-jobs-design.zh-CN.md#8-停止与会话生命周期)和[分支对账与压缩](background-jobs-design.zh-CN.md#9-分支对账与压缩)。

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
| `/mcp` | 管理 Pi 原生 MCP server、查看工具、重连、OAuth 登录/退出以及切换 exposure | [MCP 动态工具](tools/mcp.zh-CN.md) |
| `/jobs` | 在 root TUI 中查看和停止后台任务或 detach 进程 | [任务面板](background-jobs-design.zh-CN.md#112-jobs) |
| `/subagent [id-or-prefix]` | 不带参数时打开 `/jobs`；指定 ID 或前缀时直接打开 Subagent session 视图 | [子代理会话视图](background-jobs-design.zh-CN.md#114-子代理会话视图) |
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
- `path` 和 `workdir` 开头的 `@` 是路径的一部分。目录 `@team` 直接写作 `@team`，无需写成 `@@team`。
- `~/`、`$HOME/`、`${HOME}/`。
- `file`、`filePath`、`file_path` 中单独提供的一个别名可映射到 `path`。

路径首尾的空格参与权限匹配。LSP 工具同时检查 `file://` URL 和解码后的本地路径，执行时使用同一个本地路径。

`edit` 和 `write` 通过按解析后路径区分的进程内文件变更队列串行执行读改写，不提供跨进程锁。不同硬链接名不共用队列；请统一使用同一路径，按顺序修改。已有目标使用共享替换式 decoder 解码：非法字节变为 U+FFFD (�)，二进制文件与不受支持的声明编码会被拒绝。声明本身以 ASCII 字节书写：会改写这些字节的标签（例如 UTF-7）不受支持，没有 BOM 的显式 UTF-16/32 字节序声明视为冲突。`edit` 不改变文件编码（会改变编码的修改直接拒绝），并保留 BOM 和行尾；`write` 保留已有的 BOM 与编码，`content` 中的声明可以转换没有 BOM 的文件。两者在校验通过后原地写入目标路径。符号链接会被跟随，解析后的文件保留原 inode，因此 hardlink、owner/group 与普通文件权限符合原地写入语义。校验失败不会写入；写入期间崩溃或磁盘写满可能留下部分内容。删除或移动文件请使用 `shell` 工具。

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
`task` 仍按自身条件注入。
名称、配置及调用链见[原生 MCP 工具](tools/mcp.zh-CN.md)。

### Subagent

`task` 需要有效的 `subagents` 白名单、可用的委派深度和模型授权。`/agent` 补全和选择器读取候选定义，切换成功才应用。`task` 校验委派时重新加载定义；当前 Agent 缺失或无效则拒绝委派，保留原有工具限制。`/tree` 按目标分支恢复 Agent 并重算工具集合。详见[工具选择与授权](background-jobs-design.zh-CN.md#4-工具选择与授权)。

子 session 按自身 settings 和注册状态解析原生工具，不复制父 session 的 active-tool 列表。子 Agent 的显式 allowlist 仍然生效；省略 `tools` 时保留当前默认策略。

历史工具卡片的 tool definition 已不可用时，使用 SDK 默认的可展开 renderer。

## 进程级与 Session 级状态

| 状态 | 作用域 |
|------|--------|
| 配置 cache | 进程内，按 `(agentDir, globalSettingsPath, cwd)` |
| LSP manager | 进程内 client pool |
| `JobRegistry` | 按所属会话和根任务树跟踪启动预留和活动任务，结束即移除。历史从会话分支读取。 |
| detach 进程 | 活句柄和原始归属在同一 Pi 进程内跨 reload 保留，重启后不恢复 |
| 任务启动和结束记录、压缩快照 | Session entries |
| Agent state | session entry |
| YOLO | 运行时 `(agentDir, globalSettingsPath, cwd)` 配置快照 |

进程级配置 cache、YOLO 快照和 LSP client pool 假设每个 Node.js 进程只有一个独立活跃的 root session。支持一个 root session 及其 Subagent delegation tree；目前不支持在同一 server/SDK 进程中同时运行多个彼此无关的 root session。

## 第三方边界

[`src/internal/pi-coding-agent-utils.ts`](../src/internal/pi-coding-agent-utils.ts) 包含从 `pi-coding-agent` 派生的内部 helper。来源和许可证见 [`THIRD_PARTY_NOTICES`](../THIRD_PARTY_NOTICES)。
