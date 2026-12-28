<p align="center">
  🌐 <a href="configuration.md">English</a> · <a href="configuration.zh-CN.md">简体中文</a>
</p>

# 配置参考

完整示例见 [`examples/pi-base.json`](../examples/pi-base.json)。

> **升级提示：** 安装新版时请按 [`bash` → `shell` 迁移清单](shell-migration.zh-CN.md)同步修改配置，不提供别名。

## 配置文件

| 作用域 | 路径 |
|--------|------|
| 全局 | Pi 配置目录下的 `pi-base.json`，默认为 `~/.pi/agent/pi-base.json` |
| 项目 | 从 cwd 向上查找最近的 `<repo>/.pi/pi-base.json` |

全局 `pi-base.json` 的路径优先级如下（适用于权限、YOLO、工具模型、通知、压缩、子代理与 `globalAgentsFile` 等全部运行时配置）：

1. 显式环境变量 `PI_BASE_GLOBAL_SETTINGS_PATH`（最高优先级，覆盖其他来源）；
2. 当前会话的 `agentDir/pi-base.json`：使用 Pi 默认 `DefaultResourceLoader` 时自动识别；使用自定义 `ResourceLoader`（Pi 公共 `ResourceLoader` 接口不保证暴露 `agentDir`）时，需通过扩展选项传入 `piBaseExtension(pi, { contextFilePolicy: { agentDir, noContextFiles } })`；
3. 进程级回退：未识别到会话 `agentDir` 时，跟随 Pi 的 `--agent-dir`（Pi 1.7 起）或 `PI_CODING_AGENT_DIR`，默认为 `~/.pi/agent/pi-base.json`。

若自定义目录以前依赖 `~/.pi/agent/pi-base.json`，请将该文件复制到自定义目录，或设置 `PI_BASE_GLOBAL_SETTINGS_PATH` 显式共享原文件。使用终端自动恢复时，优先将文件放在自定义目录中：恢复命令会保留 `--agent-dir`，但不会重放临时环境变量。

运行时配置按 `(agentDir, globalSettingsPath, cwd)` 作用域缓存在进程内；修改后执行 `/reload`。`globalAgentsFile` 遵循相同的路径解析优先级，并在每轮用户请求开始时单独读取其内容。

项目 `pi-base.json` 被视为可信运行时配置，不受 Pi project trust 状态限制。它可以定义可执行的 LSP 命令，因此只应在可信仓库中使用项目配置。（MCP server 改在 `.pi/mcp.json` 或 `~/.pi/agent/mcp.json` 中配置，遵循 Pi 原生可信项目安全模型）。

## 校验

配置必须是 JSON object。顶层只允许：

- `lsp`
- `permission`
- `toolModels`
- `render`
- `notify`
- `yolo`
- `compactionModel`
- `compactionThinkingLevel`
- `contextCompression`
- `subagent`
- `systemPrompt`
- `defaultAgent`
- `globalAgentsFile`（仅全局）

未知字段会报错，不会静默忽略。

## 合并规则

项目配置与全局配置按字段合并：

| 字段 | 规则 |
|------|------|
| `lsp.servers` | 项目声明 `servers` 时整体替换全局 server map |
| `permission` | 按 tool 合并规则数组，项目规则追加在全局规则之后 |
| `toolModels` | 对项目配置中列出的每个工具，项目白名单整体替换全局白名单 |
| `render` | 合并默认值和逐工具映射 |
| `notify` | 浅合并，项目字段覆盖全局字段 |
| `yolo` | 项目值覆盖 |
| `compactionModel` | 项目值覆盖 |
| `compactionThinkingLevel` | 项目值覆盖 |
| `contextCompression` | 标量逐项覆盖，数组整体替换 |
| `subagent` | 各字段逐项覆盖 |
| `systemPrompt` | 浅合并，项目字段覆盖全局字段 |
| `defaultAgent` | 项目值覆盖 |
| `globalAgentsFile` | 仅全局可设置，写入项目配置会报错 |

> **注意**：MCP 已不再在 `pi-base.json` 中配置。Pi 原生 MCP 使用 `~/.pi/agent/mcp.json` 或 `.pi/mcp.json`（标准 `mcpServers` 格式）。已有配置迁移见 [MCP 迁移指南](mcp-migration.zh-CN.md)。

## `globalAgentsFile`

pi-base 默认在主会话和子 Agent 的 `<project_context>` 中加入 `~/.agents/AGENTS.md`，替代 Pi 从会话 Agent 目录加载的全局规则，即使该目录同时是工作目录的上级目录。其他项目及上级目录的规则文件保留原有顺序。默认文件不存在时跳过全局规则，不回退到 `~/.pi/agent/AGENTS.md`。

在会话的 `agentDir/pi-base.json` 中配置 `globalAgentsFile`。若已设置 `PI_BASE_GLOBAL_SETTINGS_PATH`，则优先使用它指定的配置文件：

```json
{
  "globalAgentsFile": "~/dotfiles/AGENTS.md"
}
```

支持绝对路径和 `~/`、`$HOME/` 或 `${HOME}/` 开头的路径。设为 `null` 只禁用全局规则，不影响项目规则。命令行 `--no-context-files` 和 SDK 的 `DefaultResourceLoader({ noContextFiles: true })` 都会跳过全局和项目规则，子 Agent 也遵循该设置。使用自定义 resource loader 的 SDK 宿主可以通过 pi-base 扩展选项传入 `contextFilePolicy: { agentDir, noContextFiles }`。显式设置 `noContextFiles: true` 只清空 pi-base 钩子执行时已有的上下文文件，不影响提示词的其他部分。未提供 policy 时，pi-base 保留该 loader 的上下文，不自行注入全局规则。

## `toolModels`

```json
{
  "toolModels": {
    "web_search": ["xai/grok-4.7", "google/gemini-4-*"],
    "url_context": []
  }
}
```

键是 Pi 中注册的工具名，必须精确匹配。未列出的工具不受影响，空数组对所有模型禁用该工具。数组中的模式按大小写匹配当前模型的完整 `provider/model` 标识；`*` 匹配零个或多个字符。

模型匹配时，pi-base 会直接添加已注册的 `direct` 和 `model-only` 工具，无需在 Agent 的 `tools:` 里重复填写。不匹配时，工具不会显示，且即使已列在 `tools:` 或开启 YOLO 模式也不能调用。切换模型和 Subagent 会话同样适用。

这项配置不会安装工具、探测服务商是否支持、自动加载 `codemode` 或 `deferred` 工具，也不绕过权限规则。`task` 等由 runtime 管理的工具仍有自己的启用条件，模型规则只能进一步限制它们。

`toolModels.jobs`、`toolModels.job_list` 和 `toolModels.job_cancel` 都会导致配置报错。这两个任务工具跟随过滤后可用的 `shell` 或 `task`。可按模型限制来源工具，或用 `permission.job_list` 和 `permission.job_cancel` 分别控制调用。

## `lsp`

```json
{
  "lsp": {
    "servers": {
      "typescript": {
        "command": ["typescript-language-server", "--stdio"],
        "extensions": [".ts", ".tsx", ".js", ".jsx"],
        "firstMatchMarkers": [".git", "package.json", "tsconfig.json"],
        "requestTimeoutMs": 60000
      }
    }
  }
}
```

Server 字段：

| 字段 | 必填 | 说明 |
|------|------|------|
| `command` | 是 | 可执行文件和参数；首项必须在 PATH 或为绝对路径 |
| `extensions` | 是 | 负责的文件后缀 |
| `rootMarkers` | 否 | 多模块项目根标记，最顶层匹配优先 |
| `firstMatchMarkers` | 否 | 向上查找时首次匹配优先 |
| `requestTimeoutMs` | 否 | 每次请求超时，默认 60000 |
| `workspaceData` | 否 | jdtls workspace data 配置 |

`workspaceData`：

```json
{
  "mode": "stable",
  "baseDir": "/absolute/path/to/jdtls-workspaces"
}
```

- `stable`：同一项目使用稳定 hash 目录。
- `process`：目录名额外包含 PID。
- `disabled`：不自动添加 `-data`。

命令路径支持 `~/`、`$HOME/`、`${HOME}/`。其他环境变量不会插值。

## `permission`

支持 `allow`、`ask`、`deny`。

```json
{
  "permission": {
    "*": "allow",
    "edit": "ask",
    "write": "ask",
    "shell": {
      "*": "ask",
      "git status*": "allow"
    }
  }
}
```

规则可以是字符串，也可以是 `pattern -> action` object。先评估全局规则（`*`），再评估具体工具规则，按顺序覆盖，最后一次匹配生效。目标可判定且无规则命中时保持默认 `allow`；单写若干 `allow` 不会形成白名单，需要限制其他目标时须在前面显式配置 `"*": "ask"` 或 `"*": "deny"`。

路径工具复用工具本身的路径解析（按字面保留 `@`、`~`/`$HOME`/`${HOME}`、空格、平台分隔符以及 LSP 的 `file://` URL）。`workdir` 只影响文件定位，不改变可信授权根；可信授权根取已加载的项目 `.pi/pi-base.json` 所在项目根，未配置项目文件时取会话 `cwd`：

- **`allow` 规则**只匹配规范化后的真实目标（已有目标经异步 `realpath` 解析后的绝对路径，新建目标取最近存在父目录的真实路径加剩余路径）：仅全局 `"*"` 匹配任意已解析目标，绝对路径规则（以 `/`、`~`/`$HOME`/`${HOME}` 或 Windows 盘符 `[A-Za-z]:/`、UNC 前缀开头）仅匹配规范绝对路径，相对路径规则（包括 `"*.md"`、`"*/docs/*.md"` 等前导通配符）仅匹配严格位于可信根内的规范相对路径。跨盘、UNC 共享、上级目录（`..`）、根外 `workdir` 别名和符号链接逃逸均不能命中相对 `allow` 规则；要放行根外目标，请编写明确的绝对路径规则。
- **限制性规则（`deny` / `ask`）**同时匹配规范真实目标与旧的原始输入 / `workdir` 相对路径 / 词法别名（含 LSP 原始 `file://` URL），避免已有 `deny`/`ask` 规则静默降级。非可信别名既不授予 `allow`，也不会在无限制规则命中时额外触发 `ask`。
- **无法可靠判定的目标**（断链、符号链接环、无权访问目录、非目录父路径、非法 `workdir` 或非法 `file://` URL）在存在限制性规则时，保留明确 `deny` 优先，否则退回 `ask`（无交互 UI 且无法中继时阻止）。

路径首尾的空格参与匹配，通配符也能匹配文件名中的换行符。

> **路径规则迁移说明：** 相对 `allow` 规则（如 `"src/*.ts": "allow"`）不再自动匹配通过 `workdir` 指向其他目录的调用、`src/../secret.ts` 等上级跳转拼写，或指向可信根之外的符号链接。请按可信根编写相对规则（如 `"repo/src/*.ts": "allow"`），或对根外目标使用显式绝对规则。既有的 `deny` 与 `ask` 规则保持兼容。

`shell` 工具在前台、`background` 和 `detach` 模式下使用同一套静态命令分析。Shell 规则只去除首尾空白并按大小写精确匹配，不复用路径的反斜杠替换或 `HOME` 展开：

- **`allow` 规则**只匹配完整的规范命令片段。允许附加参数必须写显式通配符（例如 `"git status*"` 或 `"git *"`，而非不带通配符的 `"git status"`）；剥离环境变量前缀、可执行文件路径/引号或尾部参数得到的候选不会授予额外 `allow`。
- **限制性规则（`deny` / `ask`）**仍同时匹配完整片段以及剥离前缀、路径/引号和前缀截断后的兼容候选，确保既有 `deny` / `ask` 规则不会静默降级。
- 复合命令的各段按 `deny > ask > allow` 合并。无法保守分析的命令（如 `$((...))`、`((...))`、`[[...]]`、未加引号的 `{`/`}`、`$'...'`/`$"..."`、复杂 `${...}`、`builtin`/动态 wrapper、带 FD 前缀或未闭合的 heredoc、命令/进程替换等）在存在限制性规则时，优先保留明确 `deny`（含已解析片段命中），否则退回 `ask`。

> **Shell 规则迁移说明：** 不带 `*` 的精确 `allow` 规则（如 `"git status": "allow"`）现在只匹配精确命令，不再放行附加参数；`"npm *": "allow"` 需要空格及参数，也不再自动放行 `NODE_ENV=test npm test` 或 `/usr/bin/npm test`；`$((...))`、`((...))`、`[[...]]`、未加引号的 `{...}`、`builtin` 等语法会保守退回 `ask`（除非已明确 deny）。如需放行带参数或带环境变量前缀的命令，请改用显式通配符（如 `"git status*"`）或显式前缀规则（如 `"NODE_ENV=test npm *"`）。既有的 `deny` 与 `ask` 规则保持兼容。

> **任务工具迁移说明（`jobs` → `job_list`、`job_cancel`）：** 全局或项目任一层出现旧键 `permission.jobs`（含与新键混用）都会直接报错，防止旧限制静默落回默认 `allow`。请将原 `permission.jobs` 规则分别复制到 `permission.job_list` 和 `permission.job_cancel`（两者均按通用目标 `"*"` 匹配，可再按需细分）。同样需要更新 `contextCompression.tools`、`render.collapsedToolResultLines`、`render.collapsedToolResultMaxChars` 以及宿主 CLI 过滤参数（例如将 `--exclude-tools jobs` 改为 `--exclude-tools job_list,job_cancel`）。

Permission 用于防误操作，不是安全沙箱。

## `render`

```json
{
  "render": {
    "collapsedToolResultLines": {
      "*": 20,
      "read": 10,
      "grep": 15,
      "lsp_*": 5
    },
    "collapsedToolResultMaxChars": {
      "*": 10000,
      "shell": 4000
    }
  }
}
```

- 数字值表示全局默认。
- Object 支持精确工具名、通配符和 `*`。
- 匹配优先级：精确名 > 通配符 > `*`。
- 行数设为 0 会隐藏成功正文；错误仍保留有限诊断预览。
- 这些限制作用于工具调用，不影响[后台回执](tools/jobs.zh-CN.md)和压缩快照。后两者折叠时始终只显示一行。

已知展示选项的值无效时，Pi 会告警并忽略该文件的整个 `render` 段。项目会继承有效的全局展示设置；没有则使用内置默认值。同一文件中其他有效设置仍然生效。JSON 格式错误、`render` 不是对象、未知配置项和其他配置值无效仍会被拒绝。`loadPiBaseSettings` API 也仍会拒绝无效的展示选项值。

## `notify`

```json
{
  "notify": {
    "permissionAsked": true,
    "agentEnd": true,
    "suppressCompletedAfterRejectionMs": 5000
  }
}
```

| 字段 | 默认 | 说明 |
|------|------|------|
| `permissionAsked` | `false` | 权限确认前通知 |
| `agentEnd` | `false` | 会话完成或最终失败时通知一次。等待重试和取消运行时不通知。 |
| `suppressCompletedAfterRejectionMs` | `5000` | 拒绝权限后抑制 completed 通知 |

桌面通知支持 Linux 和 WSL。tmux 跳转使用稳定 ID，按 session → window → pane 比较所选 client 的当前状态，只切换不同的层级。失败时停止，成功前核对同一个 client 实际显示的内容。tmux 的窗口和 pane 选择是共享的，同一个 session 或显示同一个链接窗口的其他 client 也可能看到变化，但不会被切换到另一个 session。

### GNOME Wayland

安装并启用适合当前 GNOME Shell 版本的 [Activate Window By Title](https://extensions.gnome.org/extension/5021/activate-window-by-title/)（`activate-window-by-title@lucaswerkmeister.de`）。聚焦动作需要 `tmux`、`gdbus` 和带 PyGObject 的 `python3`（Ubuntu 上的 `python3-gi`）；Linux 通知还需要 `notify-send`。在**宿主 tmux** 配置中添加：

```tmux
set -g set-titles on
set -g set-titles-string '#S:#I:#W [pi-tmux:#{pid}:#{client_pid}]'
```

终端必须把 `[pi-tmux:<server>:<client>]` 后缀保留在 GNOME 窗口标题的**末尾**。点击通知正文即可跳转。脚本用同一个 D-Bus 连接发送通知并等待点击，以接收 GNOME 发回给通知发送方的动作信号。通知关闭或等待超过 `PI_NOTIFY_ACTION_TIMEOUT_SEC` 秒（默认 `600`）后，点击不会再跳转。缺少 PyGObject、通知服务不支持动作，或没有安全的 tmux 目标时，只发送普通通知。

发通知时，Pi 记录来源 server、pane、session 和候选 client。优先选正在查看来源 pane 的 client，其次选来源 session 的其他 client，同级按数字 PID 排序。如果当时只有一个 client 在来源 session 之外，才把它作为回退。已记录的 client 换了 session 仍可跳回；之后才附着或复用旧 tty 的 client 不参与。来源 pane 必须唯一属于原 session，但可以在该 session 内移动到另一个窗口。

点击后，扩展必须匹配候选窗口的精确标题后缀，脚本才会切换 tmux。没有本地窗口的 SSH client 会被跳过。跳转后脚本再次请求激活终端；扩展匹配只表示已请求激活，不等于确认了焦点。目标过期、找不到窗口、激活失败或 tmux 切换失败时，脚本会向 stderr 报告失败阶段。

在 Alacritty 中运行 `python3 scripts/test-gnome-focus.py --run` 可以做聚焦冒烟验证。它在独立 tmux server 上打开临时窗口，检查实际焦点和选中的 pane；它不测试桌面通知点击。

回滚时移除 tmux 配置中的两行，并**在运行中的 tmux server 上恢复原来的 `set-titles` 和 `set-titles-string` 值**。仅重载配置不会清除旧值。禁用扩展后仍可接收普通通知。

### WSL 和其他 Linux 桌面

WSL 使用 Windows 通知；其他 Linux 桌面继续通过 `notify-send` 提供 Jump 动作，不需要 PyGObject。跳转在记录的 tmux server 上按 pane ID 查找来源，窗口重编号或 pane 移动后仍可定位。若 pane 同时链接到多个 session、却已不在原 session 中，脚本会停止而不是猜测。优先使用记录的终端，其次选目标 session 的 client；否则只在剩一个终端 client 时回退，不在多个无关终端中猜测。旧 Windows 通知携带的 `session:window.pane` 仍可使用，前提是名称和序号没有变化。

## `yolo`

Boolean，默认 `false`。启用后跳过 Permission guard。

`/yolo` 只切换当前进程内的运行时状态，不写回 JSON。

## `mcp`（原生 MCP）

MCP 单独配置在 `~/.pi/agent/mcp.json` 中，可信项目也可使用 `.pi/mcp.json`。
项目条目会替换同名全局条目。它不再是 `pi-base.json` 字段，
应使用显式 `direct` 暴露：

```json
{
  "mcpServers": {
    "local-server": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "."],
      "exposure": "direct"
    },
    "remote-server": {
      "url": "https://example.com/mcp",
      "headers": {
        "Authorization": "Bearer ${DOCS_TOKEN}"
      },
      "timeout": 60,
      "exposure": "direct"
    }
  }
}
```

`command` 和 `args` 配置 stdio，`url` 配置 streamable HTTP。
`timeout` 单位为秒。不要将明文凭证提交到配置文件中。
`exposure: "direct"` 与 `codemode` 注册或激活独立。
原生发现扩展及 `defaultTools` 在 Pi 的 `settings.json` 中配置，
不是新增的 `pi-base.json` 字段；启用 `codemode` 并禁用 tool search
见 [Pi 1.0 settings 示例](tools/mcp.zh-CN.md#原生发现配置)。
Agent 策略和 session 行为见[原生 MCP 工具](tools/mcp.zh-CN.md)，
一次性迁移 CLI 与安全规则见[迁移指南](mcp-migration.zh-CN.md)。

## `subagent`

```json
{
  "subagent": {
    "maxDepth": 2,
    "maxConcurrency": 10,
    "maxTotalConcurrency": 20,
    "idleTimeoutMs": 300000,
    "modelMaxRetries": 2,
    "maxTurns": 50
  }
}
```

| 字段 | 默认 | 说明 |
|------|------|------|
| `maxDepth` | `2` | root depth 为 1；达到上限不注入 `task` |
| `maxConcurrency` | `10` | 单个父 session 直接拥有的 Subagent 启动预留与未结束 job 的总数上限 |
| `maxTotalConcurrency` | 未启用 | 整棵 root delegation tree 中 Subagent 启动预留与未结束 job 的总数上限 |
| `idleTimeoutMs` | 未启用 | 无 session 活动时的超时；执行工具、等待子任务和停止期间暂停计时 |
| `modelMaxRetries` | 继承 Pi `retry.maxRetries` | 每个 delegated session 的模型调用自动重试上限；设为 `0` 可禁用 |
| `maxTurns` | `50` | 派发或恢复时使用的默认回合预算，用于提醒子代理提交阶段报告，不强制停止。steer 送达后重置计数；省略 `max_turns` 时沿用当前预算，显式指定时按新值更新。 |

## `contextCompression`

默认关闭。未配置 `contextCompression` 时，不会替换任何历史工具结果。该功能在 provider request 前投影消息，用短占位文本替换符合条件的旧 `toolResult` 正文，以减少发送给模型的历史工具输出；它不生成对话摘要，也不扩大模型的 context window。

有两种独立的启用方式：

- `anchorHygiene: true`：文件被后续成功修改后，替换同一路径上更早的成功 `read` 和 `edit` 结果。失败结果和 `write` acknowledgement 不在此机制中替换。
- `tools` 使用非空数组：对列出的工具执行 age compression。只有同时满足保留窗口之外和工具名匹配的成功结果才会替换；skill 文件的 `read` 结果保留。

两项都未启用时，`contextCompression` 不生效。压缩只替换发送给模型的工具结果正文，不替换 user message、assistant message、tool call 参数或工具错误。占位符只表示正文已省略，不重复执行操作，也不授权重试。选择要压缩的工具时需考虑副作用和成本。

只在长时间、工具调用密集且已产生明确上下文压力的 session 中开启。短 session、仍需完整调试输出或不能安全重放命令的任务保持关闭。

```json
{
  "contextCompression": {
    "anchorHygiene": true,
    "tools": ["read", "grep", "find", "shell", "edit", "write"],
    "retainedUserMessageRounds": 2,
    "retainedAssistantTurns": 4,
    "enabledProviders": ["openai"],
    "disabledProviders": ["xai"]
  }
}
```

- `anchorHygiene`：启用失效文件上下文清理；默认 `false`。
- `tools`：允许做 age compression 的工具名；缺失或空数组时关闭 age compression。
- `retainedUserMessageRounds` / `retainedAssistantTurns`：共同定义结果进入 age compression 范围的年龄阈值；启用 age compression 后默认值分别为 `2` 和 `4`。
- `enabledProviders`：仅列出的 provider 生效；空数组表示全部关闭。
- `disabledProviders`：明确排除 provider，不能是空数组。

## `compactionModel`

```json
{
  "compactionModel": "google/gemini-2.5-flash",
  "compactionThinkingLevel": "high"
}
```

`compactionModel` 必须使用 `provider/model` 格式。`compactionThinkingLevel` 仅在同时配置了 `compactionModel` 时生效。

自定义压缩通过当前 session 的 model registry 发起流式请求，保留 provider 的请求时鉴权和配置的 endpoint/header，不会把已解析的 OAuth token 作为显式 API key 再次传入。模型不可用或请求失败时，pi-base 会告警并回退到 Pi 当前模型的压缩路径。

Thinking level 可选值：

- `off`
- `minimal`
- `low`
- `medium`
- `high`
- `xhigh`
- `max`

## `defaultAgent`

```json
{
  "defaultAgent": "reviewer"
}
```

Session 启动时的 Agent 选择优先级：

```text
当前 session 已持久化 Agent
  > --agent
  > defaultAgent
  > built-in default
```

第一项只在恢复或继承了 Agent state 的 session 中存在；全新 session 从 `--agent` 开始判断。

## `systemPrompt`

```json
{
  "systemPrompt": {
    "includeModel": false
  }
}
```

| 字段 | 默认 | 说明 |
|------|------|------|
| `includeModel` | `true` | 控制是否在发给模型的请求中保留 Pi 自动生成的 `<model>` 身份段落 |

设为 `false` 时，主会话和子代理发给模型的请求不再包含 Pi 自动生成的 `<model>` 身份说明。切换模型后，仅更新这段说明的空消息会被省略。Pi 没有自动生成该段落时，此设置不增加任何内容。

这只影响请求，不改会话记录、模型选择、工具声明或其他扩展显式设置的 `sections.model` 和 `forceSystemPrompt`。旧记录没有段落来源，按 Pi 的标准身份文本格式识别；不扫描用户消息或其他提示正文。修改后使用 `/reload` 生效。
