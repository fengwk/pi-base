<p align="center">
  🌐 <a href="shell-migration.md">English</a> · <a href="shell-migration.zh-CN.md">简体中文</a>
</p>

# 从 `bash` 迁移到 `shell`

**安装新版 pi-base 时同步迁移配置。** 先完成手头工作并关闭使用旧版的会话，再改键名，否则旧版可能失去命令权限规则。备份[全局与项目配置](configuration.zh-CN.md#配置文件)和 Markdown Agent；回滚时一并恢复。

## 迁移清单

启动新版前，检查全局和项目的 `pi-base.json`。旧工具名不提供别名。保留原值和规则顺序；若新旧键同时存在，先核对冲突，不要直接覆盖。

| 迁移前 | 迁移后 |
|---|---|
| `permission.bash` | `permission.shell`，前台、后台和 detach 共用 |
| `toolModels.bash` | `toolModels.shell` |
| `render.collapsedToolResultLines.bash` | `render.collapsedToolResultLines.shell` |
| `render.collapsedToolResultMaxChars.bash` | `render.collapsedToolResultMaxChars.shell` |
| `contextCompression.tools` 中的 `"bash"` | 将该项改为 `"shell"` |
| Agent 文件头 `tools: [read, bash]` | `tools: [read, shell]` |

同步更新工具调用、提示词和宿主工具过滤列表。**不要**改 Bash 可执行文件名、命令匹配模式或启动文件。即使 Agent 有显式白名单，也要检查 `toolModels`：匹配的模型规则可以授予白名单未列出的普通工具。

## 升级后检查权限

- 最终可用工具中有 `shell` 或 `task` 时，runtime 会分别派生 `job_list` 和 `job_cancel`。单列它们不授予权限，Agent `tools:` 中的旧名 `"jobs"` 会触发迁移告警并被忽略。若此前在宿主 CLI 使用过 `--exclude-tools jobs`，请手工改为 `--exclude-tools job_list,job_cancel`。
- `permission.jobs` 会直接报错（不静默回落到 `allow`）。请将原规则复制到 `permission.job_list` 和 `permission.job_cancel`，并同步替换 `contextCompression.tools` 与 `render.collapsedToolResult*` 中的 `"jobs"`。
- `toolModels.jobs`、`toolModels.job_list` 和 `toolModels.job_cancel` 都会导致配置报错，即使值为 `[]`。按需将模型限制移至 `toolModels.shell` 或 `toolModels.task`。若只想限制调用而不隐藏工具，请使用 `permission.job_list` 和 `permission.job_cancel`。
- 重启 Pi，检查当前 Agent 和模型。试用 `pwd` 等无副作用的命令，确认权限判断符合预期。后续修改配置后执行 `/reload`。

无需修改会话文件。历史 `bash` 调用仍可渲染和识别错误，压缩时按 `shell` 规则处理。恢复会话或通过 `/tree` 导航不会重新启用 `bash`。

恢复未指定工具白名单的 Agent 时，若历史仍启用了 `bash`、未记录新版 `shell`，且宿主已启用 `shell`，pi-base 会保留新版命令工具。如果此前的兼容性问题已导致会话记录移除 `bash`，使用 `pi --session <会话 ID> --tools +shell` 重开一次以恢复命令工具。

另见 [shell 模式](tools/shell.zh-CN.md)、[任务管理](tools/jobs.zh-CN.md)和[子代理委派](tools/task.zh-CN.md)。
