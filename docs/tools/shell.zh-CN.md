<p align="center">
  🌐 <a href="shell.md">English</a> · <a href="shell.zh-CN.md">简体中文</a>
</p>

# `shell`

[← 工具索引](README.zh-CN.md) · [公共架构](../architecture.zh-CN.md)

## 作用

在指定工作目录运行 shell 命令，并流式收集 stdout/stderr。

## 入口

- 注册：[`src/bash-renderer-register.ts`](../../src/bash-renderer-register.ts)
- 子进程适配：[`src/bash-operations.ts`](../../src/bash-operations.ts)
- 调用/结果渲染：[`src/bash-renderer-core.ts`](../../src/bash-renderer-core.ts)
- Schema：[`src/schemas/shell.ts`](../../src/schemas/shell.ts)
- Prompt：[`prompts/shell.md`](../../prompts/shell.md)

## 参数

| 参数 | 必填 | 默认 | 说明 |
|------|------|------|------|
| `command` | 是 | — | shell 命令 |
| `workdir` | 否 | session cwd | 命令执行目录 |
| `timeout_seconds` | 否 | 前台 `120` / 后台 `1800` | 最大运行秒数；到时请求终止。必须为正数，且不能与 `detach` 同用。 |
| `background` | 否 | `false` | 启动受管理的后台 job；立即返回 job ID，自然退出或超时后异步发送 `<shell_result>`。不能用于嵌套工具调用。 |
| `detach` | 否 | `false` | 启动一个在会话结束后仍运行的进程；返回 job ID、PID 和日志路径。无超时、无结果，不能与 `background` 同用。 |

## 执行链

```text
解析 workdir 并校验模式
  -> 取得 cwd-scoped `shell` tool
  -> getShellConfig
  -> 前台：spawn、流式输出、等待 exit / timeout / abort
  -> 后台：spawn 受管理 job、写入日志、退出后发送 `<shell_result>`
  -> detach：spawn 独立进程、写入日志、返回 PID 和日志路径
  -> `shell` renderer
```

注册层复用 `@earendil-works/pi-coding-agent` 的 Bash tool contract，但注入本地 `createGracefulBashOperations`，以统一进程树终止和 inherited stdio 处理。

## Shell 选择

Shell 配置由 Pi 的 `getShellConfig` 决定。

Linux/macOS 下，当 `$SHELL` 是 Bash 或 Zsh 时，renderer 会构造 host shell options，并加载以下 startup 文件：

- Bash：`.bash_profile`、`.bash_login`、`.profile`、`.bashrc`
- Zsh：`.zshenv`、`.zprofile`、`.zshrc`

Windows 使用平台默认 shell 配置。

本地 operations 遵循 `getShellConfig` 选择的命令传递方式：argv（默认）、stdin 或 env。Pi 1.8 对 Windows 原生 Bash 使用 env 方式：通过 Pi 指定的环境变量传递命令，不把命令追加到 shell 参数。

## 执行模式与子进程

- **前台（默认）：** 等待命令结束并返回输出。默认超时为 120 秒；超时后请求终止并报告实际时限，不会自动转入后台。
- **后台（`background: true`）：** 启动并登记后返回 `jb_` job ID 和日志路径。默认超时为 1800 秒。输出追加到系统临时目录中的 job 日志；完成或失败后异步发送 `<shell_result>` 回执。嵌套工具调用无法接收后续消息，因此不允许后台模式。
- **Detach（`detach: true`）：** 启动独立于会话的进程，等待约一秒后，如果仍在运行则返回 `jb_` ID、PID 和日志路径。这不代表服务已就绪。它没有超时，也不发送完成结果。使用 `job_cancel` 停止；不能与 `background` 或 `timeout_seconds` 同用。
- 嵌套调用可用 detach。若进程在启动观察期内退出，直接返回退出码与输出，不登记运行记录。非零退出、信号终止和启动失败均报错。
- 自然退出以 shell 主进程为准，普通 `&` 不会登记为服务。使用 `detach` 时让服务在自己的 shell 中前台运行；启动脚本提前退出可能留下无法管理的子进程。主动停止后台命令时请求终止进程组（Windows 为进程树），3 秒后升级为强制终止，总计最多等待 5 秒。清理未确认表示进程可能仍在运行。模型取消由 [`job_cancel`](jobs.zh-CN.md) 直接回复。
- 前台 shell 退出后，工具最多再等一秒接收剩余输出。如果后代进程仍持有管道，后续输出会被丢弃，但不会关闭管道，也不会阻止 Pi 退出。

切换会话或 `/reload` 不停止 detach 进程。在同一 Pi 进程内，回到启动会话或启动时的祖先会话仍可管理。fork 或后来的父会话不继承管理权。重启 Pi 后无法恢复管理句柄，但进程可能仍在运行。

前台实现依赖 [`src/process-termination.ts`](../../src/process-termination.ts) 与内部 `waitForChildProcess` helper。

## Permission

前台、`background` 与 `detach` 模式共用 `permission.shell` 及同一套权限判定。`shell` 工具不按路径匹配，也不对命令规则执行路径反斜杠替换或 `HOME` 展开，而是先经过 [`src/bash-command-analyzer.ts`](../../src/bash-command-analyzer.ts)。

Analyzer 在单遍词法扫描中统一处理续行、注释和引号，并按以下顶层分隔符拆分命令：

- `&&`
- `||`
- `|`
- `|&`
- `&`
- `;`
- 换行

Analyzer 识别常规引号、普通重定向和标准独立 heredoc。`builtin`、`command`、`env`、`exec`、`nohup`、`eval`、`source`、`.`、`sh`、`bash`、`dash`、`zsh`、`ksh`、`ksh93`、`mksh` 和 `fish` 标记为动态 wrapper。

动态命令头、命令替换、process substitution、算术展开/命令（`$((...))`、`((...))`）、双中括号条件（`[[...]]`）、未加引号的花括号（`{`/`}`）、特殊引号（`$'...'`、`$"..."`）、复杂参数展开（`${...}`）、带 FD 前缀/粘连或未闭合的 heredoc、控制流或其他无法保守分析的 shell 结构不会被当作已安全解析；存在限制性规则时，明确 `deny`（含已解析片段）优先，否则退回 `ask`。

对于可解析的命令片段：

- 精确 `allow` 规则只匹配完整片段，放行附加参数必须使用显式通配符（`*`）；剥离环境变量前缀、可执行文件路径/引号或尾部参数得到的候选不授予额外 `allow`。
- 限制性规则（`deny` / `ask`）继续匹配剥离和归一化后的兼容候选，不削弱既有约束。
- 多段复合命令按 `deny > ask > allow` 合并判定结果。

> **迁移说明：** 如果现有 `permission.shell` 配置曾依赖不带通配符的精确 `allow` 放行附加参数（例如用 `"git status": "allow"` 匹配 `git status --short`），或依赖 `"npm *": "allow"` 放行 `NODE_ENV=test npm test`、`/usr/bin/npm test`，请改为显式通配符（如 `"git status*"`）或显式前缀规则（如 `"NODE_ENV=test npm *"`）。完整规则说明见[配置参考中的 `permission`](../configuration.zh-CN.md#permission) 与[架构说明](../architecture.zh-CN.md#路径与文件写入)。

## 结果与渲染

`shell` renderer：

- 后台（`background`）调用在命令末尾标注 `⟳`，`detach` 调用标注 `⧉`，完整 job ID、PID 与日志路径保留在下方结果正文中。
- 流式状态显示 elapsed time。
- 完成状态显示 total duration。
- 成功结果折叠时优先保留尾部输出。
- 错误即使配置为零行也保留有限诊断。
- 上游结果已包含 `fullOutputPath` 或截断 footer 时，renderer 不再添加同类信息。

后台[回执](jobs.zh-CN.md)在发起会话中单独显示。折叠时一行显示命令和状态，不显示输出或诊断正文。全屏下单击标题，或使用整个视图的展开键（默认 `Ctrl+O`），可查看完整 Job ID、命令、已捕获的输出和可用的退出码、超时、停止状态或日志路径。展开不会补读省略的输出。

## Error

- 无效的模式组合、非正 timeout，以及嵌套后台调用会在执行前被拒绝。
- spawn 错误转换为 `Error: ...`。
- 前台 timeout 在 operations 内使用 `timeout:<seconds>` marker，由上游 Bash tool 转换为用户结果，并包含实际超时时限。
- 后台回执只读取有界的日志尾部（输出最多 2,000 行 / 50 KiB）。大日志给出路径，不估算总行数。日志不可读时单独提示，不改变退出状态。启动清理会跳过符号链接目录和当前 Pi 进程仍在跟踪的任务日志。Pi 重启后，仍在运行的 detach 服务若超过七天没有输出，日志也可能被清理。
- abort 使用 `aborted` marker。
- 非零前台命令退出由上游 Bash tool 返回退出码和输出。

## 相关测试

- [`tests/bash-index.test.ts`](../../tests/bash-index.test.ts)
- [`tests/bash-operations.test.ts`](../../tests/bash-operations.test.ts)
- [`tests/bash-renderer-behavior.test.ts`](../../tests/bash-renderer-behavior.test.ts)
- [`tests/bash-command-analyzer.test.ts`](../../tests/bash-command-analyzer.test.ts)
- [`tests/permission.test.ts`](../../tests/permission.test.ts)
- [`tests/process-termination.test.ts`](../../tests/process-termination.test.ts)
