<p align="center">
  🌐 <a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a>
</p>

# 配置示例

本目录提供可直接复制的 `pi-base.json` 和一组 Markdown Agent。`pi-base.json` 只包含不依赖本机可执行文件、服务地址、密钥或通知平台的配置。

## 复制到全局配置目录

Linux、macOS 或 WSL 在仓库根目录执行：

```bash
mkdir -p ~/.pi/agent/agents
cp examples/pi-base.json ~/.pi/agent/pi-base.json
cp examples/agents/*.md ~/.pi/agent/agents/
```

PowerShell：

```powershell
New-Item -ItemType Directory -Force "$HOME/.pi/agent/agents"
Copy-Item examples/pi-base.json "$HOME/.pi/agent/pi-base.json"
Copy-Item examples/agents/*.md "$HOME/.pi/agent/agents/"
```

这些文件组成一套可直接加载的全局配置。目标位置已有同名文件时，复制前先备份。Pi 已运行时，复制后执行 `/reload`。

| 示例文件 | 配置位置 |
|----------|----------|
| [`pi-base.json`](pi-base.json) | `~/.pi/agent/pi-base.json` 或项目的 `.pi/pi-base.json` |
| [`agents/*.md`](agents/) | `~/.pi/agent/agents/` |

## 已包含的配置

| 字段 | 示例值 | 行为 |
|------|--------|------|
| `defaultAgent` | `jiji` | 全新 session 没有持久化 Agent 且未通过 `--agent` 指定时选择 `jiji` |
| `permission` | 读取、搜索和 `job_list` / `job_cancel` 允许；文件修改询问；`shell` 默认询问 | Git 状态、diff、log 和 show 命令直接允许，其他 `shell` 命令进入权限确认 |
| `render` | 默认 10 行、`shell` 20 行、最多 4000 字符 | 控制折叠工具结果的可见范围 |
| `subagent.maxDepth` | `3` | root session depth 为 1，最大委派深度为 3 |
| `subagent.maxConcurrency` | `4` | 每个父 session 最多拥有 4 个运行中或等待中的直接 Subagent job |
| `subagent.maxTotalConcurrency` | `8` | 同一 root delegation tree 最多有 8 个运行中或等待中的 Subagent job |
| `subagent.idleTimeoutMs` | `120000` | Subagent 空闲 120 秒后终止；等待自己的 job 时暂停计时 |
| `subagent.modelMaxRetries` | `2` | delegated session 的模型调用最多重试两次，不改变 Main Agent 的重试上限 |
| `subagent.maxTurns` | `50` | 单次 `task` 未指定 `max_turns` 时使用 50 turn soft-stop 预算 |

## Agent 模型

Agent 示例使用以下模型：

| Agent | Model | Thinking level |
|-------|-------|----------------|
| `jiji` | `openai/gpt-5.6-sol` | `max` |
| `coder` | `deepseek/deepseek-v4-flash` | `max` |
| `explorer` | `deepseek/deepseek-v4-flash` | `high` |
| `executor` | `deepseek/deepseek-v4-flash` | `high` |

这些角色名只是示例，不是框架内置名称。`jiji` 和 `coder` 都可以把步骤明确的工作委派给 [`executor`](agents/executor.md)。角色改名时，请同步更新引用它的 `subagents` 列表。

在主会话选择角色时，能启用表中的模型就切换到该模型和思考档位，否则保留当前模型并警告。子代理仅在未指定模型时继承调用方会话的模型；显式指定的模型不存在或未配置认证时，拒绝启动。可以在各 Agent 文件的 frontmatter 中替换 `model` 和 `thinkingLevel`。

## 按需添加的配置

以下字段不写入可直接复制的 [`pi-base.json`](pi-base.json)：

| 字段 | 添加条件 |
|------|----------|
| `lsp` | 已安装对应 LSP server，并确认可执行文件路径、文件后缀和项目根标记 |
| `toolModels` | 需要将特定已注册工具限制在匹配的 `provider/model` 模式上可用（或用 `[]` 禁用） |
| `notify` | 运行环境是 Linux desktop 或 WSL，并需要权限或运行结束通知 |
| `contextCompression` | 长时间、工具调用密集的 session 已产生明确的上下文压力，并且可以接受旧工具输出被占位文本替换 |
| `compactionModel` / `compactionThinkingLevel` | 已配置用于 context compaction 的 provider 和 model |
| `systemPrompt` | 需要控制 `systemPrompt.includeModel`（是否向模型请求发送 Pi 生成的 `<model>` 身份段） |
| `globalAgentsFile` | 仅全局 `pi-base.json`：覆盖默认的 `~/.agents/AGENTS.md` 全局上下文文件路径，或设为 `null` 禁用 |
| `yolo` | 明确需要跳过 Permission guard；该配置会关闭操作确认 |

> **注意**：MCP 改在 `~/.pi/agent/mcp.json` 或 `.pi/mcp.json` 中使用 Pi 1.0 原生 MCP 进行配置，不再写入 `pi-base.json`。详见下文[原生 MCP](#原生-mcp)。

### LSP

`pi-base` 不内置 LSP server 表。`lsp.servers.<name>.command[0]` 必须是 `PATH` 中的命令或绝对可执行文件路径。命令不存在时配置文件仍可加载，但对应文件的 LSP 调用会返回 server 未安装错误。

以下模板覆盖 Java、TypeScript/JavaScript、Go 和 Python。只保留当前环境已经安装的 server，并根据项目结构调整 root markers：

```json
{
  "lsp": {
    "servers": {
      "jdtls": {
        "command": ["jdtls"],
        "extensions": [".java"],
        "rootMarkers": [
          "pom.xml",
          "build.gradle",
          "build.gradle.kts",
          "settings.gradle",
          "settings.gradle.kts"
        ],
        "firstMatchMarkers": [".git"],
        "requestTimeoutMs": 120000
      },
      "typescript-language-server": {
        "command": ["typescript-language-server", "--stdio"],
        "extensions": [
          ".ts",
          ".tsx",
          ".js",
          ".jsx",
          ".mjs",
          ".cjs",
          ".mts",
          ".cts"
        ],
        "firstMatchMarkers": [
          ".git",
          "package.json",
          "tsconfig.json",
          "jsconfig.json"
        ],
        "requestTimeoutMs": 90000
      },
      "gopls": {
        "command": ["gopls"],
        "extensions": [".go"],
        "firstMatchMarkers": [".git", "go.mod", "go.work"],
        "requestTimeoutMs": 90000
      },
      "pylsp": {
        "command": ["pylsp"],
        "extensions": [".py", ".pyi"],
        "firstMatchMarkers": [
          ".git",
          "pyproject.toml",
          "setup.py",
          "requirements.txt",
          "Pipfile"
        ],
        "requestTimeoutMs": 90000
      }
    }
  }
}
```

LSP 字段、workspace root 和 JDTLS workspace data 配置见[配置参考](../docs/configuration.zh-CN.md#lsp)。

### Notify

Linux desktop 或 WSL 可以添加：

```json
{
  "notify": {
    "permissionAsked": true,
    "agentEnd": true,
    "suppressCompletedAfterRejectionMs": 5000
  }
}
```

其他平台不启用桌面通知。

### 原生 MCP

MCP server 配置在 `~/.pi/agent/mcp.json`（全局）或 `<repo>/.pi/mcp.json`（项目级，仅受信任项目）中，不再配置于 `pi-base.json`。

`~/.pi/agent/mcp.json` 示例：

```json
{
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "."],
      "cwd": "~/work/project",
      "env": {
        "PROJECT_ROOT": "${PROJECT_ROOT}"
      },
      "timeout": 60,
      "exposure": "direct"
    },
    "docs": {
      "url": "https://example.com/mcp",
      "headers": {
        "Authorization": "Bearer ${DOCS_TOKEN}"
      },
      "timeout": 90,
      "exposure": "direct"
    }
  }
}
```

- 工具统一采用官方规范命名 `mcp__<server>__<tool>`。
- 可在会话内使用 `/mcp` 交互式管理，或使用 Shell CLI（`pi mcp list`、`pi mcp add` 等）。
- `exposure: "direct"` 与 `codemode` 注册独立。启用 Pi 1.0 `codemode` 并禁用 tool search 见[原生 `settings.json` 示例](../docs/tools/mcp.zh-CN.md#原生发现配置)；这些不是 `pi-base.json` 字段。
- 详见[原生 MCP 工具文档](../docs/tools/mcp.zh-CN.md)与 [MCP 迁移指南](../docs/mcp-migration.zh-CN.md)。

### Context compression

Context compression 默认关闭，不写入 [`pi-base.json`](pi-base.json)。它在向模型发送上下文前，用短占位文本替换符合条件的旧 `toolResult` 正文，从而减少请求中的历史工具输出；它不是对话摘要，也不会扩大模型的 context window。

支持两个独立机制：

- `anchorHygiene: true`：文件被后续成功修改后，替换同一路径上更早的成功 `read` 和 `edit` 结果。
- 非空 `tools`：对列出的工具执行 age compression。`retainedUserMessageRounds` 和 `retainedAssistantTurns` 共同定义结果进入压缩范围的年龄阈值，默认值分别为 `2` 和 `4`。

工具错误、user message、assistant message 和 tool call 参数不会被替换。启用后，模型需要旧输出细节时必须重新读取文件或重新执行工具；重新通过 `shell` 执行有副作用的命令可能不安全。因此只在长时间、工具输出较多且已出现上下文压力的 session 中开启。

可选配置：

```json
{
  "contextCompression": {
    "anchorHygiene": true,
    "tools": ["read", "grep", "find", "shell", "edit", "write"],
    "retainedUserMessageRounds": 2,
    "retainedAssistantTurns": 4,
    "enabledProviders": ["openai"]
  }
}
```

只需要清理失效文件上下文时，可以仅设置 `anchorHygiene: true`；需要按年龄压缩工具输出时再添加 `tools`。`enabledProviders`、`disabledProviders` 与字段语义见 [Context compression 配置参考](../docs/configuration.zh-CN.md#contextcompression)。

### Compaction model

需要独立 compaction model 时添加：

```json
{
  "compactionModel": "provider/model",
  "compactionThinkingLevel": "high"
}
```

`provider/model` 必须存在于 Pi 的模型配置中。

完整字段、默认值和合并规则见[配置参考](../docs/configuration.zh-CN.md)，Agent frontmatter 字段见[Markdown Agent](../docs/agents.zh-CN.md)。
